import { DurableObject } from 'cloudflare:workers';
import { generateDefaultAvatar, validateAvatarContent } from '../../../src/lib/avatar';
import type {
  ThreadCompletionSummaryStatus,
  Workspace,
  WorkspaceModelPickerConfig,
} from '../../../src/types';
import type { OrgDO } from './auth';
import { decryptCredentials, encryptCredentials, prepareIntegrationKeys } from '../../../src/lib/integration-crypto';
import {
  assertResealTarget,
  newResealResult,
  resealIntegrationsTable,
  sqlTableExists,
  type IntegrationResealResult,
} from './identity/org/integration-reseal';
import { assertDoRpcCapability, type DoRpcCapability } from '../../../src/lib/do-rpc-capability';
import { mintBigQueryAccessTokenFromServiceAccount, ServiceAccountTokenError } from './google-service-account';
import type { WorkspaceCronDO } from './workspace-cron';
import { generateEmailHandle } from '../../../src/lib/workspace-email';
import type { EmailHandleDO } from './email-handle-registry';
import {
  defaultWorkspaceModelPickerConfig,
  parseWorkspaceModelPickerConfig,
} from '../../../src/lib/model-picker-config';
import { refreshRemoteMcpOAuthToken, RemoteMcpOAuthError } from './remote-mcp-oauth';
import { recordErrorEvent, recordObservabilityEvent } from './observability';
import { tokenExpiryForRetryAt } from './integration-token-refresh';

// Buffer time before token expiry to trigger refresh (10 minutes)
const TOKEN_REFRESH_BUFFER_MS = 10 * 60 * 1000;
// When refreshing, also refresh tokens expiring within this window (15 minutes)
const TOKEN_BATCH_WINDOW_MS = 15 * 60 * 1000;
// Fallback alarm delay if the alarm handler fails catastrophically (1 hour)
const TOKEN_REFRESH_FALLBACK_MS = 60 * 60 * 1000;
// Retry delay for transient token refresh failures (15 minutes)
const TOKEN_REFRESH_RETRY_MS = 15 * 60 * 1000;
// Minimum retry delay to avoid tight loops on malformed retry hints
const TOKEN_REFRESH_RETRY_MIN_MS = 30 * 1000;
// Maximum retry delay to avoid effectively disabling refresh for too long
const TOKEN_REFRESH_RETRY_MAX_MS = 60 * 60 * 1000;
// Fallback when rate-limited but provider omits Retry-After
const TOKEN_REFRESH_RATE_LIMIT_DEFAULT_MS = 2 * 60 * 1000;
// Liveness lease for running-turn rows. ChatThreadDO refreshes the row every
// WORKSPACE_STREAMING_LEASE_REFRESH_MS (~1min heartbeat) while a turn is
// actually executing, so a row whose updated_at is older than this lease
// belongs to a dead turn — a deploy/eviction/crash killed the DO before it
// could record isStreaming=false. Sweeping it promptly (delete + idle
// broadcast, driven by the DO alarm) keeps sidebars and open chats from
// pinning "running" on a turn that no longer exists. Several missed
// heartbeats wide so a transiently slow turn does not flicker idle.
const THREAD_STREAMING_LEASE_TTL_MS = 5 * 60 * 1000;
// Fire the lease-sweep alarm just past the earliest possible expiry.
const THREAD_STREAMING_LEASE_ALARM_SLACK_MS = 1000;
// Older versions close this tag on their next fetch/broadcast. Include it on
// internal bridge sockets too so rollback reconnects them to the old transport.
const WORKSPACE_STATUS_SOCKET_TAG = 'status';
// Internal Worker bridge sockets are separate from the retired browser route.
const WORKSPACE_STATUS_BRIDGE_TAG = 'status-sse';
const WORKSPACE_STATUS_BRIDGE_ATTACHMENT = 'worker-status-sse-v1';
// 1012 (service restart) is the honest reason and is non-terminal, which is
// what we want: the stale client reconnects, gets a 404, and is counted.
const WORKSPACE_STATUS_SOCKET_RETIRED_CLOSE_CODE = 1012;
// Compatibility for older front Workers during version overlap. The current
// Worker always requests a hibernatable socket; only legacy GETs use this
// direct SSE registry and its heartbeat until their viewers reconnect.
const WORKSPACE_STATUS_HEARTBEAT_MS = 25 * 1000;
const WORKSPACE_STATUS_SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  // Self-hosted deployments can sit behind a buffering proxy, which would make
  // the sidebar look frozen until the response completed.
  'x-accel-buffering': 'no',
} as const;
// A write that has not drained in this long belongs to a viewer that is gone.
const WORKSPACE_STATUS_STREAM_STALL_MS = 30 * 1000;
const workspaceStatusEncoder = new TextEncoder();

interface WorkspaceStatusStream {
  writer: WritableStreamDefaultWriter<Uint8Array>;
  pending: number;
  pendingSince: number;
}
type BroadcastThreadStatus = 'running' | 'idle' | 'unread';

export interface WorkspaceRunningThreadStatus {
  threadId: string;
  startedAt: number;
  updatedAt: number;
  latestActivityText: string | null;
  latestActivityAt: number | null;
}

function normalizeRunningActivityText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  return normalized.length > 240 ? `${normalized.slice(0, 237)}...` : normalized;
}

/**
 * Thrown when a token refresh fails permanently (e.g. revoked token, invalid_grant).
 * The integration's token_expires_at should be cleared so the alarm stops retrying.
 */
class PermanentRefreshError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentRefreshError';
  }
}

/**
 * Thrown when a refresh failure is transient and provides a specific retry timestamp.
 * Alarm handling can use retryAtMs to avoid both tight loops and overly long backoffs.
 */
class RetryableRefreshError extends Error {
  retryAtMs: number;

  constructor(message: string, retryAtMs: number) {
    super(message);
    this.name = 'RetryableRefreshError';
    this.retryAtMs = retryAtMs;
  }
}

function parseRetryAfterToRetryAtMs(retryAfterHeader: string | null, nowMs: number): number | null {
  if (!retryAfterHeader) return null;
  const trimmed = retryAfterHeader.trim();
  if (!trimmed) return null;

  // RFC 9110: Retry-After can be delay-seconds or HTTP-date.
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return nowMs + Math.floor(seconds * 1000);
  }

  const absolute = Date.parse(trimmed);
  if (Number.isFinite(absolute)) {
    return absolute;
  }

  return null;
}

function clampRetryAtMs(retryAtMs: number, nowMs: number): number {
  const min = nowMs + TOKEN_REFRESH_RETRY_MIN_MS;
  const max = nowMs + TOKEN_REFRESH_RETRY_MAX_MS;
  return Math.max(min, Math.min(max, Math.floor(retryAtMs)));
}
const BIGQUERY_INTEGRATION_TYPE = 'bigquery';
const WORKSPACE_MODEL_PICKER_CONFIG_KEY = 'model_picker_config';

export type WorkspaceAccessLevel = 'full' | 'none';
export type WorkspaceIntegrationAuthStatus =
  | 'connected'
  | 'needs_reauth'
  | 'missing_scopes'
  | 'setup_incomplete'
  | 'provider_error';

export interface WorkspaceMember {
  user_id: string;
  access_level: WorkspaceAccessLevel;
  granted_by: string;
  granted_at: number;
}

export interface WorkspaceIntegrationRecord {
  id: string;
  integration_type: string;
  name: string;
  category: string;
  auth_method: string;
  config: string;
  credentials_encrypted: string;
  created_by: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  token_expires_at: number | null;
  auth_status: WorkspaceIntegrationAuthStatus | null;
  auth_error_code: string | null;
  auth_error_message: string | null;
  auth_checked_at: number | null;
  reauth_required_at: number | null;
  verification_status?: string | null;
  verification_message?: string | null;
  verification_checked_at?: number | null;
  verification_live?: number | null;
  verification_strategy?: string | null;
  definition_id?: string | null;
  /** Joined definition payload. Credentials remain on the connection record. */
  definition?: string | null;
}

export interface WorkspaceAuditLogEntry {
  id: string;
  action: string;
  actor_id: string;
  target_id: string | null;
  details: string | null;
  created_at: number;
}

export type ChatThreadAccessResult =
  | {
      ok: true;
      orgId: string;
      orgSlug: string;
      workspaceId: string;
      threadId: string;
    }
  | {
      ok: false;
      reason:
        | 'workspace_not_found'
        | 'workspace_org_mismatch'
        | 'org_not_found'
        | 'forbidden'
        | 'thread_not_found';
    };

export interface WorkspaceEnv {
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
  ORG: DurableObjectNamespace<OrgDO>;
  INTEGRATION_SECRET_KEY: string;
  // Integration key ring (src/lib/integration-crypto.ts): JSON kid->key secret + write kid var.
  INTEGRATION_KEYRING?: string;
  INTEGRATION_KEY_PRIMARY?: string;
  DO_RPC_CAPABILITY_KEY?: string;
  // OAuth credentials for token refresh
  NOTION_CLIENT_ID?: string;
  NOTION_CLIENT_SECRET?: string;
  SLACK_CLIENT_ID?: string;
  SLACK_CLIENT_SECRET?: string;
  CF_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  CF_DISPATCH_NAMESPACE?: string;
  APP_KV?: KVNamespace;
  EMAIL_HANDLE?: DurableObjectNamespace<EmailHandleDO>;
  EMAIL_TO_USER?: KVNamespace;
  CHAT_THREAD?: DurableObjectNamespace;
  WORKSPACE_CRON?: DurableObjectNamespace<WorkspaceCronDO>;
  TOKEN_SIGNING_SECRET?: string;
  OBSERVABILITY_EVENTS?: AnalyticsEngineDataset;
}

/**
 * Workspace Durable Object - one per workspace.
 */
export class WorkspaceDO extends DurableObject<WorkspaceEnv> {
  private sql: SqlStorage;
  private lastThreadStatusBroadcasts = new Map<string, string>();
  /**
   * The completion time each thread's running row was last cleared through (in
   * memory: the race it guards spans seconds). See WorkspaceThreadStreamingOptions.eventAt.
   */
  private runningClearedThrough = new Map<string, number>();
  private statusStreams = new Set<WorkspaceStatusStream>();
  private statusHeartbeat: ReturnType<typeof setInterval> | null = null;

  constructor(ctx: DurableObjectState, env: WorkspaceEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;

    ctx.blockConcurrencyWhile(async () => {
      await this.#migrate();
    });
  }

  async #migrate() {
    // Read version from sync KV, falling back to legacy SQL table for existing DOs.
    let version = this.ctx.storage.kv.get<number>('schemaVersion') ?? null;
    if (version === null) {
      try {
        const rows = this.sql.exec<{ version: number }>('SELECT MAX(version) AS version FROM _schema_version').toArray();
        version = rows[0]?.version ?? 0;
      } catch {
        version = 0;
      }
    }

    if (version < 1) {
      this.sql.exec('DROP TABLE IF EXISTS workspace_info');
      this.sql.exec('DROP TABLE IF EXISTS members');
      this.sql.exec('DROP TABLE IF EXISTS integrations');
      this.sql.exec('DROP TABLE IF EXISTS audit_log');

      this.sql.exec(`
        CREATE TABLE workspace_info (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )
      `);
      this.sql.exec(`
        CREATE TABLE members (
          user_id TEXT PRIMARY KEY,
          access_level TEXT NOT NULL,
          granted_by TEXT NOT NULL,
          granted_at INTEGER NOT NULL
        )
      `);
      this.sql.exec(`
        CREATE TABLE integrations (
          id TEXT PRIMARY KEY,
          integration_type TEXT NOT NULL,
          name TEXT NOT NULL,
          category TEXT NOT NULL,
          auth_method TEXT NOT NULL,
          config TEXT NOT NULL,
          credentials_encrypted TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted_at INTEGER
        )
      `);
      this.sql.exec(`
        CREATE TABLE audit_log (
          id TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          target_id TEXT,
          details TEXT,
          created_at INTEGER NOT NULL
        )
      `);
    }

    if (version < 2) {
      // V2: Ensure audit_log table exists (fix for DOs that may have been created with incomplete V1)
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS audit_log (
          id TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          target_id TEXT,
          details TEXT,
          created_at INTEGER NOT NULL
        )
      `);
    }

    if (version < 3) {
      // V3: Add token_expires_at column for OAuth token refresh scheduling
      this.sql.exec('ALTER TABLE integrations ADD COLUMN token_expires_at INTEGER');
      this.sql.exec('CREATE INDEX IF NOT EXISTS idx_integrations_token_expires ON integrations(token_expires_at) WHERE token_expires_at IS NOT NULL AND deleted_at IS NULL');
    }

    if (version < 4) {
      // V4: Backfill workspace members from org membership.
      // Previously setMemberAccess('full') deleted the row, so full-access
      // members were implicit. Now all members are stored explicitly.
      const rows = this.sql.exec('SELECT value FROM workspace_info WHERE key = ?', 'data').toArray();
      if (rows.length > 0) {
        const info = JSON.parse((rows[0] as { value: string }).value) as { org_id: string };
        const orgStub = this.env.ORG.get(this.env.ORG.idFromName(info.org_id)) as unknown as OrgDO;
        const orgMembers = await orgStub.getMembers();
        const now = Date.now();
        for (const m of orgMembers) {
          this.sql.exec(
            'INSERT OR IGNORE INTO members (user_id, access_level, granted_by, granted_at) VALUES (?, ?, ?, ?)',
            m.user_id,
            'full',
            'system-migration',
            now
          );
        }
      }
    }

    if (version < 5) {
      // V5: Persist low-volume chat streaming state for workspace-level status.
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS thread_streaming_status (
          thread_id TEXT PRIMARY KEY,
          started_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      this.sql.exec(
        'CREATE INDEX IF NOT EXISTS idx_thread_streaming_updated_at ON thread_streaming_status(updated_at)',
      );
    }

    if (version < 6) {
      // V6: Track integration auth health so stale OAuth/API credentials can
      // be surfaced to users and sandbox runtimes with a clear reauth path.
      this.sql.exec("ALTER TABLE integrations ADD COLUMN auth_status TEXT DEFAULT 'connected'");
      this.sql.exec('ALTER TABLE integrations ADD COLUMN auth_error_code TEXT');
      this.sql.exec('ALTER TABLE integrations ADD COLUMN auth_error_message TEXT');
      this.sql.exec('ALTER TABLE integrations ADD COLUMN auth_checked_at INTEGER');
      this.sql.exec('ALTER TABLE integrations ADD COLUMN reauth_required_at INTEGER');
      this.sql.exec("CREATE INDEX IF NOT EXISTS idx_integrations_auth_status ON integrations(auth_status) WHERE auth_status != 'connected' AND deleted_at IS NULL");
    }

    if (version < 7) {
      // V7: Track ephemeral running activity text for workspace status sockets.
      this.sql.exec('ALTER TABLE thread_streaming_status ADD COLUMN latest_activity_text TEXT');
      this.sql.exec('ALTER TABLE thread_streaming_status ADD COLUMN latest_activity_at INTEGER');
    }

    const CURRENT_SCHEMA_VERSION = 7;
    if (version < CURRENT_SCHEMA_VERSION) {
      this.ctx.storage.kv.put('schemaVersion', CURRENT_SCHEMA_VERSION);
    }
  }

  #pruneStaleStreamingRows(now = Date.now()): void {
    const staleRows = this.sql
      .exec<{ thread_id: string; updated_at: number }>(
        'SELECT thread_id, updated_at FROM thread_streaming_status WHERE updated_at < ?',
        now - THREAD_STREAMING_LEASE_TTL_MS,
      )
      .toArray();
    if (staleRows.length === 0) return;
    this.sql.exec(
      'DELETE FROM thread_streaming_status WHERE updated_at < ?',
      now - THREAD_STREAMING_LEASE_TTL_MS,
    );
    for (const row of staleRows) {
      // A running turn whose heartbeats stopped: its owner died, or (a direct
      // runtime thread) nothing renewed the lease within it. The row does not
      // say which backend ran the turn, hence `any_backend`.
      recordObservabilityEvent(this.env, {
        event: 'thread_running_lease_expired',
        severity: 'warn',
        component: 'workspace_do',
        operation: 'lease_sweep',
        status: 'any_backend',
        threadId: row.thread_id,
        durationMs: now - row.updated_at,
      });
      this.lastThreadStatusBroadcasts.delete(row.thread_id);
      // The turn died without a terminal isStreaming=false (its heartbeats
      // stopped). Tell connected status sockets it is over — an expired lease
      // pruned silently would leave every viewer's spinner running until the
      // next snapshot happened to omit it.
      this.broadcastThreadStatus(row.thread_id, 'idle');
    }
  }

  async recordThreadStreaming(
    threadId: string,
    isStreaming: boolean,
    options?: {
      completedAt?: number;
      summaryStatus?: ThreadCompletionSummaryStatus | null;
      summary?: string | null;
      activityText?: string | null;
      activityAt?: number | null;
      refresh?: boolean;
      source?: string;
      clearOnlyIfRunning?: boolean;
      clearRunningStartedAtOrBefore?: number | null;
      clearRunningStartedAt?: number;
      startedAt?: number;
      eventAt?: number;
    },
  ): Promise<void> {
    const normalizedThreadId = threadId.trim();
    if (!normalizedThreadId) return;
    const now = Date.now();
    const completedAt =
      typeof options?.completedAt === 'number' && Number.isFinite(options.completedAt)
        ? options.completedAt
        : null;
    const hasExplicitRunningClearGuard =
      options !== undefined &&
      Object.prototype.hasOwnProperty.call(options, 'clearRunningStartedAtOrBefore');
    const runningClearGuard = hasExplicitRunningClearGuard
      ? options?.clearRunningStartedAtOrBefore === null
        ? null
        : typeof options?.clearRunningStartedAtOrBefore === 'number' &&
            Number.isFinite(options.clearRunningStartedAtOrBefore)
          ? options.clearRunningStartedAtOrBefore
          : completedAt
      : completedAt;
    const summaryStatus =
      options?.summaryStatus === 'pending' ||
      options?.summaryStatus === 'ready' ||
      options?.summaryStatus === 'failed'
        ? options.summaryStatus
        : null;
    const summary =
      typeof options?.summary === 'string' && options.summary.trim()
        ? options.summary.trim()
        : null;
    const hasActivityTextUpdate =
      options !== undefined &&
      Object.prototype.hasOwnProperty.call(options, 'activityText');
    const activityText = hasActivityTextUpdate
      ? normalizeRunningActivityText(options?.activityText)
      : undefined;
    const activityAt =
      hasActivityTextUpdate && activityText !== null
        ? typeof options?.activityAt === 'number' && Number.isFinite(options.activityAt)
          ? Math.floor(options.activityAt)
          : now
        : null;
    this.#pruneStaleStreamingRows(now);
    if (isStreaming) {
      if (options?.refresh === true) {
        // Liveness-lease heartbeat from ChatThreadDO while a turn executes.
        // Update-only and broadcast-free: nothing user-visible changes, and a
        // late tick racing the terminal isStreaming=false must not resurrect
        // the cleared row.
        const renewed = this.sql.exec(
          'UPDATE thread_streaming_status SET updated_at = ? WHERE thread_id = ?',
          now,
          normalizedThreadId,
        ).rowsWritten;
        if (renewed === 0) {
          // No running row to renew: the turn already ended (a late tick), or
          // its lease expired while it was still running.
          recordObservabilityEvent(this.env, {
            event: 'thread_running_lease_refresh_missed',
            severity: 'info',
            component: 'workspace_do',
            operation: 'lease_refresh',
            status: options.source ?? 'unspecified',
            threadId: normalizedThreadId,
          });
        }
        return;
      }
      if (hasActivityTextUpdate) {
        // Activity-carrying updates ride a trailing debounce (and RPC retries)
        // in ChatThreadDO, so one can land AFTER the turn's terminal
        // isStreaming=false already deleted the row. Update-only: a late flush
        // must not resurrect a cleared turn as a phantom "running" row (it
        // would persist for the full TTL and pin sidebar/status UIs). Only the
        // un-debounced turn-start transition may create the row.
        const updated = this.sql.exec(
          `UPDATE thread_streaming_status SET
             updated_at = ?,
             latest_activity_text = ?,
             latest_activity_at = ?
           WHERE thread_id = ?`,
          now,
          activityText,
          activityAt,
          normalizedThreadId,
        ).rowsWritten;
        if (updated === 0) {
          return;
        }
      } else {
        const eventAt = options?.eventAt;
        const clearedThrough = this.runningClearedThrough.get(normalizedThreadId);
        if (typeof eventAt === 'number' && clearedThrough !== undefined && eventAt <= clearedThrough) {
          // An event of a turn that already ended (its completion cleared the
          // row first): renew a row a newer turn holds, never create one.
          const renewed = this.sql.exec(
            'UPDATE thread_streaming_status SET updated_at = ? WHERE thread_id = ?',
            now,
            normalizedThreadId,
          ).rowsWritten;
          if (renewed === 0) {
            recordObservabilityEvent(this.env, {
              event: 'thread_running_late_event_ignored',
              severity: 'info',
              component: 'workspace_do',
              operation: 'lease_create',
              status: options?.source ?? 'unspecified',
              threadId: normalizedThreadId,
            });
          }
          return;
        }
        this.sql.exec(
          `INSERT INTO thread_streaming_status (
             thread_id,
             started_at,
             updated_at,
             latest_activity_text,
             latest_activity_at
           )
           VALUES (?, ?, ?, NULL, NULL)
           ON CONFLICT(thread_id) DO UPDATE SET updated_at = excluded.updated_at`,
          normalizedThreadId,
          // A new row starts when the sender took the message, when it says.
          typeof options?.startedAt === 'number' && Number.isFinite(options.startedAt)
            ? Math.floor(options.startedAt)
            : now,
          now,
        );
        // A running row now exists; make sure the lease-sweep alarm is armed
        // so the row cannot outlive its lease if the owning turn dies without
        // a terminal transition.
        await this.#scheduleNextAlarm();
      }
    } else {
      const currentRunning = this.sql
        .exec<{ started_at: number }>(
          'SELECT started_at FROM thread_streaming_status WHERE thread_id = ?',
          normalizedThreadId,
        )
        .toArray()[0] ?? null;
      if (options?.clearOnlyIfRunning === true && currentRunning === null) {
        return;
      }
      if (
        options?.clearRunningStartedAt !== undefined &&
        currentRunning?.started_at !== options.clearRunningStartedAt
      ) {
        return;
      }
      // Metadata-only completion/summary update. It may refresh unread details
      // when idle, but must never terminate whatever turn currently owns the row.
      if (
        hasExplicitRunningClearGuard &&
        options?.clearRunningStartedAtOrBefore === null &&
        currentRunning !== null
      ) {
        return;
      }
      if (
        runningClearGuard !== null &&
        currentRunning !== null &&
        currentRunning.started_at > runningClearGuard
      ) {
        return;
      }
      this.sql.exec(
        'DELETE FROM thread_streaming_status WHERE thread_id = ?',
        normalizedThreadId,
      );
      this.lastThreadStatusBroadcasts.delete(normalizedThreadId);
      if (completedAt !== null) {
        const through = this.runningClearedThrough.get(normalizedThreadId);
        if (through === undefined || completedAt > through) this.runningClearedThrough.set(normalizedThreadId, completedAt);
        // Bounded: only the recent race matters.
        if (this.runningClearedThrough.size > 1000) {
          const oldest = this.runningClearedThrough.keys().next().value;
          if (oldest !== undefined) this.runningClearedThrough.delete(oldest);
        }
      }
    }
    const runningActivity = isStreaming
      ? this.sql
          .exec<{
            started_at: number;
            latest_activity_text: string | null;
            latest_activity_at: number | null;
          }>(
            `SELECT started_at, latest_activity_text, latest_activity_at
             FROM thread_streaming_status
             WHERE thread_id = ?`,
            normalizedThreadId,
          )
          .toArray()[0] ?? null
      : null;
    this.broadcastThreadStatus(
      normalizedThreadId,
      isStreaming ? 'running' : completedAt === null ? 'idle' : 'unread',
      completedAt,
      summaryStatus,
      summary,
      runningActivity?.latest_activity_text ?? null,
      runningActivity?.latest_activity_at ?? null,
      runningActivity?.started_at ?? null,
    );
  }

  listStreamingThreadStatuses(): WorkspaceRunningThreadStatus[] {
    this.#pruneStaleStreamingRows();
    return this.sql
      .exec<{
        thread_id: string;
        started_at: number;
        updated_at: number;
        latest_activity_text: string | null;
        latest_activity_at: number | null;
      }>(
        `SELECT
           thread_id,
           started_at,
           updated_at,
           latest_activity_text,
           latest_activity_at
         FROM thread_streaming_status
         ORDER BY updated_at DESC`,
      )
      .toArray()
      .map((row) => ({
        threadId: row.thread_id,
        startedAt: row.started_at,
        updatedAt: row.updated_at,
        latestActivityText: row.latest_activity_text ?? null,
        latestActivityAt: row.latest_activity_at ?? null,
      }));
  }

  listStreamingThreadIds(): string[] {
    return this.listStreamingThreadStatuses().map((row) => row.threadId);
  }

  // TS-private (not #): tests spy on it; only fans status out to this
  // workspace's own status streams.
  private broadcastThreadStatus(
    threadId: string,
    status: BroadcastThreadStatus,
    completedAt: number | null = null,
    summaryStatus: ThreadCompletionSummaryStatus | null = null,
    summary: string | null = null,
    runningActivityText: string | null = null,
    runningActivityAt: number | null = null,
    runningStartedAt: number | null = null,
  ): void {
    const dedupeKey = JSON.stringify([
      status,
      completedAt,
      summaryStatus,
      summary,
      runningActivityText,
      runningActivityAt,
      runningStartedAt,
    ]);
    if (this.lastThreadStatusBroadcasts.get(threadId) === dedupeKey) {
      return;
    }
    if (status === 'running') {
      this.lastThreadStatusBroadcasts.set(threadId, dedupeKey);
    } else {
      this.lastThreadStatusBroadcasts.delete(threadId);
    }
    const payload = JSON.stringify({
      type: 'thread_status',
      threadId,
      status,
      ...(completedAt === null ? {} : { completedAt }),
      ...(summaryStatus === null ? {} : { summaryStatus }),
      ...(summary === null ? {} : { summary }),
      runningActivityText,
      runningActivityAt,
      runningStartedAt,
    });
    this.#publishThreadStatusEvent(`data: ${payload}\n\n`);
    this.#retireLegacyStatusSockets();
  }

  /**
   * The '/status' upgrade branch is gone, but a hibernatable socket accepted by
   * a previous release can be restored onto this instance after the deploy.
   * Nothing writes to it any more, so leaving it OPEN would strand a stale tab
   * with frozen indicators and no close event to react to — a silent failure,
   * strictly worse than the visible reconnect path. Close it instead: the
   * client's reconnect attempt gets the plain 404 the route table now returns
   * and heals on reload.
   *
   * Deliberately unguarded: `getWebSockets` is O(0) once the sweep has run (a
   * closing socket is skipped by the readyState check and drops out of the tag
   * shortly after), and a per-instance boolean would silently skip sockets
   * restored after the first call.
   */
  #retireLegacyStatusSockets(): void {
    for (const socket of this.ctx.getWebSockets(WORKSPACE_STATUS_SOCKET_TAG)) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      let bridge = false;
      try { bridge = socket.deserializeAttachment()?.transport === WORKSPACE_STATUS_BRIDGE_ATTACHMENT; } catch {}
      if (bridge) continue;
      try {
        // Only this server can set attachments. Missing/malformed attachments
        // are old browser sockets; the current internal bridge stays attached.
        socket.close(WORKSPACE_STATUS_SOCKET_RETIRED_CLOSE_CODE, 'status transport retired');
      } catch {}
    }
  }

  // The internal bridge never sends data. A frame from the retired browser
  // transport still gets its restart close, including after hibernation.
  webSocketMessage(socket: WebSocket): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.close(WORKSPACE_STATUS_SOCKET_RETIRED_CLOSE_CODE, 'status transport retired');
    } catch {}
  }

  webSocketClose(socket: WebSocket, code: number, reason: string): void {
    try {
      if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
        socket.close(code, reason);
      } else socket.close();
    } catch {}
  }

  webSocketError(socket: WebSocket): void {
    try { socket.close(1011, 'Status transport failed'); } catch {}
  }

  #threadStatusSnapshotPayload(): string {
    const runningThreads = this.listStreamingThreadStatuses();
    return JSON.stringify({
      type: 'thread_status_snapshot',
      runningThreadIds: runningThreads.map((thread) => thread.threadId),
      runningThreads: runningThreads.map((thread) => ({
        threadId: thread.threadId,
        startedAt: thread.startedAt,
        updatedAt: thread.updatedAt,
        runningActivityText: thread.latestActivityText,
        runningActivityAt: thread.latestActivityAt,
        latestActivityText: thread.latestActivityText,
        latestActivityAt: thread.latestActivityAt,
      })),
    });
  }

  #publishThreadStatusEvent(event: string): void {
    if (this.statusStreams.size > 0) {
      const chunk = workspaceStatusEncoder.encode(event);
      for (const stream of this.statusStreams) this.#writeThreadStatusEvent(stream, chunk);
    }
    // The runtime restores these sockets after hibernation; an in-memory
    // subscriber registry would lose the still-connected sidebar viewers.
    for (const socket of this.ctx.getWebSockets(WORKSPACE_STATUS_BRIDGE_TAG)) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      try {
        socket.send(event);
      } catch {
        try { socket.close(1011, 'Status transport failed'); } catch {}
      }
    }
  }

  #writeThreadStatusEvent(
    stream: WorkspaceStatusStream,
    chunk: Uint8Array,
  ): void {
    try {
      stream.pending += 1;
      if (stream.pending === 1) stream.pendingSince = Date.now();
      // Writes queue in call order, so the snapshot cannot be overtaken.
      // A rejection means the viewer is gone: drop the stream, never throw.
      void stream.writer.write(chunk).then(
        () => {
          stream.pending -= 1;
          if (stream.pending === 0) stream.pendingSince = 0;
        },
        () => {
          this.#removeThreadStatusStream(stream);
        },
      );
    } catch {
      this.#removeThreadStatusStream(stream);
    }
  }

  #removeThreadStatusStream(stream: WorkspaceStatusStream): void {
    if (!this.statusStreams.delete(stream)) return;
    try {
      void stream.writer.close().catch(() => {});
    } catch {}
    if (this.statusStreams.size === 0 && this.statusHeartbeat !== null) {
      clearInterval(this.statusHeartbeat);
      this.statusHeartbeat = null;
    }
  }

  #sweepStalledThreadStatusStreams(): void {
    const now = Date.now();
    for (const stream of this.statusStreams) {
      if (
        stream.pending > 0 &&
        now - stream.pendingSince >= WORKSPACE_STATUS_STREAM_STALL_MS
      ) {
        this.#removeThreadStatusStream(stream);
      }
    }
  }

  #openThreadStatusStream(): Response {
    const snapshot = this.#threadStatusSnapshotPayload();
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const stream: WorkspaceStatusStream = {
      writer: writable.getWriter(),
      pending: 0,
      pendingSince: 0,
    };
    this.statusStreams.add(stream);
    stream.writer.closed.catch(() => {
      this.#removeThreadStatusStream(stream);
    });
    // The snapshot is the only resync mechanism on this seam: it has to be
    // queued before the response escapes, never deferred to a later task, or an
    // incremental frame can land ahead of it.
    this.#writeThreadStatusEvent(
      stream,
      workspaceStatusEncoder.encode(`data: ${snapshot}\n\n`),
    );
    if (this.statusHeartbeat === null) {
      this.statusHeartbeat = setInterval(() => {
        // A viewer that disappears without cancelling the body leaves its
        // writes pending forever (the runtime does not always propagate the
        // cancel into the DO), so the heartbeat doubles as the liveness probe.
        this.#sweepStalledThreadStatusStreams();
        const heartbeat = workspaceStatusEncoder.encode(':hb\n\n');
        for (const stream of this.statusStreams) this.#writeThreadStatusEvent(stream, heartbeat);
      }, WORKSPACE_STATUS_HEARTBEAT_MS);
    }
    return new Response(readable, { headers: WORKSPACE_STATUS_SSE_HEADERS });
  }

  #openThreadStatusSocket(): Response {
    // Reading the snapshot can prune an expired lease and broadcast idle to
    // existing viewers. Do that before attaching this viewer, so its first
    // frame remains the authoritative snapshot even on that cleanup path.
    const snapshot = this.#threadStatusSnapshotPayload();
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [WORKSPACE_STATUS_BRIDGE_TAG, WORKSPACE_STATUS_SOCKET_TAG]);
    server.serializeAttachment({ transport: WORKSPACE_STATUS_BRIDGE_ATTACHMENT });
    // No await between attach, snapshot and response: every connection starts
    // with the authoritative running snapshot before any incremental frame.
    // Reconnecting clients resync the same way as the former SSE transport.
    server.send(`data: ${snapshot}\n\n`);
    return new Response(null, { status: 101, webSocket: client });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    this.#retireLegacyStatusSockets();
    if (url.pathname === '/status/stream' && request.method === 'GET') {
      // Older Workers forward browser headers to the fixed queryless URL.
      // Only our current bridge chooses this internal transport explicitly.
      return url.searchParams.get('transport') === 'socket' &&
        request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
        ? this.#openThreadStatusSocket()
        : this.#openThreadStatusStream();
    }
    // The retired public '/status' WebSocket route remains absent.
    return new Response('Not found', { status: 404 });
  }

  #log(
    action: string,
    actorId: string,
    targetId?: string,
    details?: Record<string, unknown>
  ): void {
    const id = crypto.randomUUID();
    const now = Date.now();
    this.sql.exec(
      'INSERT INTO audit_log (id, action, actor_id, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      action,
      actorId,
      targetId ?? null,
      details ? JSON.stringify(details) : null,
      now
    );
  }

  async #disableScheduledPromptsForWorkspace(workspaceId: string, reason: string): Promise<void> {
    if (!this.env.WORKSPACE_CRON) return;
    try {
      const schedulerStub = this.env.WORKSPACE_CRON.get(
        this.env.WORKSPACE_CRON.idFromName(workspaceId)
      ) as DurableObjectStub<WorkspaceCronDO>;
      await schedulerStub.disableAllScheduledPrompts(workspaceId, reason);
    } catch (error) {
      console.warn('[WorkspaceDO] Failed to disable workspace scheduled prompts', {
        workspaceId,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  async getInfo(): Promise<Workspace | null> {
    return await this.#getStoredInfo();
  }

  async #getStoredInfo(): Promise<Workspace | null> {
    const rows = this.sql.exec('SELECT value FROM workspace_info WHERE key = ?', 'data').toArray();
    if (rows.length === 0) return null;
    const info = JSON.parse((rows[0] as { value: string }).value) as Workspace;
    let changed = false;

    // Normalize avatar for old data that may not have it
    if (!info.avatar) {
      info.avatar = generateDefaultAvatar(info.name);
      changed = true;
    }
    // Normalize compute_tier for old data
    if (!info.compute_tier) {
      info.compute_tier = 'standard';
      changed = true;
    }
    // Lazy migration: generate email handle if missing
    if (!info.email_handle) {
      info.email_handle = await this.#claimEmailHandle(info.id);
      changed = true;
    }

    if (changed) {
      await this.#setInfo(info);
    }
    return info;
  }

  async #claimEmailHandle(workspaceId: string): Promise<string> {
    const registry = this.env.EMAIL_HANDLE;
    for (let attempt = 0; attempt < 20; attempt++) {
      const handle = generateEmailHandle();
      if (registry) {
        const stub = registry.get(registry.idFromName(handle)) as unknown as EmailHandleDO;
        const result = await stub.claim(workspaceId);
        if (!result.ok) continue;
      }
      return handle;
    }
    // Fallback: append workspace ID fragment to guarantee uniqueness
    const suffix = workspaceId.replace(/-/g, '').slice(0, 12);
    const handle = `${generateEmailHandle()}-${suffix}`;
    if (registry) {
      const stub = registry.get(registry.idFromName(handle)) as unknown as EmailHandleDO;
      await stub.claim(workspaceId);
    }
    return handle;
  }

  // JS-private: a raw info write would bypass the gated billing/ownership writers.
  async #setInfo(info: Workspace): Promise<void> {
    this.sql.exec(
      'INSERT OR REPLACE INTO workspace_info (key, value) VALUES (?, ?)',
      'data',
      JSON.stringify(info)
    );
    const orgStub = this.env.ORG.get(
      this.env.ORG.idFromName(info.org_id)
    ) as unknown as OrgDO;
    // OrgDO owns the mirrored D1 workspaces row; upsertWorkspaceInfo mirrors it.
    await orgStub.upsertWorkspaceInfo(info);
  }

  async syncWorkspaceInfoFromOrg(info: Workspace): Promise<void> {
    this.sql.exec(
      'INSERT OR REPLACE INTO workspace_info (key, value) VALUES (?, ?)',
      'data',
      JSON.stringify(info)
    );
  }

  async getModelPickerConfig(): Promise<WorkspaceModelPickerConfig> {
    const raw = this.ctx.storage.kv.get<unknown>(
      WORKSPACE_MODEL_PICKER_CONFIG_KEY
    );
    if (!raw) {
      return defaultWorkspaceModelPickerConfig();
    }
    return parseWorkspaceModelPickerConfig(raw);
  }

  async setModelPickerConfig(
    config: WorkspaceModelPickerConfig,
    audit?: {
      actorId?: string;
      action?: string;
      details?: Record<string, unknown>;
    }
  ): Promise<WorkspaceModelPickerConfig> {
    const previous = await this.getModelPickerConfig();
    const next = parseWorkspaceModelPickerConfig(config);

    this.ctx.storage.kv.put(WORKSPACE_MODEL_PICKER_CONFIG_KEY, next);

    if (audit?.actorId) {
      this.#log(audit.action ?? 'model_picker_config_updated', audit.actorId, undefined, {
        ...audit.details,
        previous_use_org_defaults: previous.use_org_defaults,
        next_use_org_defaults: next.use_org_defaults,
        previous_default_model: previous.default_model,
        next_default_model: next.default_model,
        previous_model_count: previous.models.length,
        next_model_count: next.models.length,
      });
    }

    return next;
  }

  async createWorkspace(
    id: string,
    orgId: string,
    name: string,
    createdBy: string,
    description?: string | null
  ): Promise<Workspace> {
    const now = Date.now();

    // Register with the org first — this checks name uniqueness and throws
    // on duplicate names, preventing orphan workspace state + email handles.
    const orgStub = this.env.ORG.get(
      this.env.ORG.idFromName(orgId)
    ) as unknown as OrgDO;
    await orgStub.addWorkspace(id, name, now, createdBy);

    const avatar = generateDefaultAvatar(name);
    const info: Workspace = {
      id,
      org_id: orgId,
      name,
      description: description ?? null,
      created_by: createdBy,
      created_at: now,
      avatar,
      archived: false,
      archived_at: null,
      archived_by: null,
      compute_tier: 'standard',
      email_handle: await this.#claimEmailHandle(id),
    };
    await this.#setInfo(info);
    this.#log('workspace_created', createdBy, undefined, { workspace_id: id, name });

    return info;
  }

  async updateWorkspace(
    updates: {
      name?: string;
      description?: string | null;
      avatar?: { color?: string; content?: string };
    },
    actorId: string
  ): Promise<Workspace | null> {
    const info = await this.getInfo();
    if (!info) return null;

    const changes: Record<string, [unknown, unknown]> = {};

    if (typeof updates.name === 'string' && updates.name.trim() && updates.name !== info.name) {
      // Check case-insensitive uniqueness within the org
      const orgStub = this.env.ORG.get(
        this.env.ORG.idFromName(info.org_id)
      ) as unknown as OrgDO;
      await orgStub.updateWorkspaceName(info.id, updates.name);
      changes.name = [info.name, updates.name];
      info.name = updates.name;
    }
    if (updates.description !== undefined && updates.description !== info.description) {
      changes.description = [info.description, updates.description];
      info.description = updates.description ?? null;
    }
    if (updates.avatar?.color && updates.avatar.color !== info.avatar.color) {
      changes.avatar_color = [info.avatar.color, updates.avatar.color];
      info.avatar.color = updates.avatar.color;
    }
    if (updates.avatar?.content && updates.avatar.content !== info.avatar.content) {
      if (!validateAvatarContent(updates.avatar.content)) {
        throw new Error('Invalid avatar content');
      }
      changes.avatar_content = [info.avatar.content, updates.avatar.content];
      info.avatar.content = updates.avatar.content;
    }

    await this.#setInfo(info);
    if (Object.keys(changes).length > 0) {
      this.#log('workspace_updated', actorId, undefined, { changes });
    }
    return info;
  }

  async archive(archivedBy: string): Promise<Workspace | null> {
    const info = await this.getInfo();
    if (!info) return null;
    if (info.archived) return info;
    info.archived = true;
    info.archived_at = Date.now();
    info.archived_by = archivedBy;
    await this.#setInfo(info);
    await this.#disableScheduledPromptsForWorkspace(info.id, 'workspace_archived');
    this.#log('workspace_archived', archivedBy, undefined, { workspace_id: info.id, name: info.name });
    return info;
  }

  /**
   * Permanently delete all workspace-scoped data from this Durable Object.
   * Used by superuser org reset tooling for test account cleanup.
   */
  async hardDeleteWorkspace(actorId: string): Promise<void> {
    const info = await this.getInfo();

    if (info) {
      await this.#disableScheduledPromptsForWorkspace(info.id, 'workspace_deleted');
    }

    // Stop any pending token refresh alarms before clearing tables.
    await this.ctx.storage.deleteAlarm();

    this.sql.exec('DELETE FROM workspace_info WHERE key = ?', 'data');
    this.sql.exec('DELETE FROM members');
    this.sql.exec('DELETE FROM integrations');
    this.sql.exec('DELETE FROM audit_log');

    if (info) {
      // Write a best-effort trail to worker logs before data is gone.
      console.log('[WorkspaceDO] hard deleted workspace', {
        workspaceId: info.id,
        orgId: info.org_id,
        actorId,
      });
    }
  }

  async getMemberAccess(userId: string): Promise<WorkspaceMember | null> {
    const rows = this.sql.exec(
      'SELECT user_id, access_level, granted_by, granted_at FROM members WHERE user_id = ?',
      userId
    ).toArray() as unknown as WorkspaceMember[];
    return rows[0] || null;
  }

  async getInfoAndMemberAccess(userId: string): Promise<{
    info: Workspace | null;
    memberAccess: WorkspaceMember | null;
  }> {
    const [info, memberAccess] = await Promise.all([
      this.getInfo(),
      this.getMemberAccess(userId),
    ]);
    return { info, memberAccess };
  }

  /**
   * Returns only members with explicit workspace-level access overrides
   * (e.g. access_level = 'none'). Members with default 'full' access are
   * NOT stored in this table and won't appear here.
   */
  async listRestrictedMembers(): Promise<WorkspaceMember[]> {
    return this.sql.exec(
      "SELECT user_id, access_level, granted_by, granted_at FROM members WHERE access_level != 'full' ORDER BY granted_at ASC"
    ).toArray() as unknown as WorkspaceMember[];
  }

  /**
   * Returns all workspace members with their effective access level.
   */
  async listMembers(): Promise<Array<{ user_id: string; access_level: WorkspaceAccessLevel }>> {
    return this.sql.exec(
      'SELECT user_id, access_level FROM members ORDER BY granted_at ASC'
    ).toArray() as unknown as Array<{ user_id: string; access_level: WorkspaceAccessLevel }>;
  }

  async validateChatThreadAccess(
    userId: string,
    expectedOrgId: string,
    threadId: string
  ): Promise<ChatThreadAccessResult> {
    const info = await this.getInfo();
    if (!info || info.archived) {
      return { ok: false, reason: 'workspace_not_found' };
    }

    if (info.org_id !== expectedOrgId) {
      return { ok: false, reason: 'workspace_org_mismatch' };
    }

    const orgStub = this.env.ORG.get(this.env.ORG.idFromName(info.org_id)) as unknown as OrgDO;
    const [workspaceAccess, orgValidation] = await Promise.all([
      orgStub.getWorkspaceAccess(info.id, userId),
      orgStub.validateChatThreadAccess(userId, info.id, threadId),
    ]);

    if (!orgValidation.ok) {
      switch (orgValidation.reason) {
        case 'org_not_found':
          return { ok: false, reason: 'org_not_found' };
        case 'thread_not_found':
          return { ok: false, reason: 'thread_not_found' };
        case 'forbidden':
        default:
          return { ok: false, reason: 'forbidden' };
      }
    }

    if (workspaceAccess !== 'full') {
      return { ok: false, reason: 'forbidden' };
    }

    return {
      ok: true,
      orgId: orgValidation.orgId,
      orgSlug: orgValidation.orgSlug,
      workspaceId: info.id,
      threadId: orgValidation.threadId,
    };
  }

  async setMemberAccess(
    userId: string,
    accessLevel: WorkspaceAccessLevel,
    actorId: string,
    capability: DoRpcCapability,
  ): Promise<void> {
    await assertDoRpcCapability(this.env, "WorkspaceDO.setMemberAccess", capability);
    const existing = await this.getMemberAccess(userId);
    const now = Date.now();

    if (!existing) {
      this.sql.exec(
        'INSERT INTO members (user_id, access_level, granted_by, granted_at) VALUES (?, ?, ?, ?)',
        userId,
        accessLevel,
        actorId,
        now
      );
      this.#log('access_granted', actorId, userId, { access_level: accessLevel });
      return;
    }

    if (existing.access_level !== accessLevel) {
      this.sql.exec(
        'UPDATE members SET access_level = ?, granted_by = ?, granted_at = ? WHERE user_id = ?',
        accessLevel,
        actorId,
        now,
        userId
      );
      this.#log('access_changed', actorId, userId, {
        old_level: existing.access_level,
        new_level: accessLevel,
      });
    }
  }

  async removeMember(userId: string, actorId: string, capability: DoRpcCapability): Promise<void> {
    await assertDoRpcCapability(this.env, "WorkspaceDO.removeMember", capability);
    const existing = await this.getMemberAccess(userId);
    if (existing) {
      this.sql.exec('DELETE FROM members WHERE user_id = ?', userId);
      this.#log('member_removed', actorId, userId, { previous_level: existing.access_level });
    }
  }

  /** Returns encrypted credential blobs: capability-gated (src/lib/do-rpc-capability.ts). */
  async getIntegrations(capability: DoRpcCapability): Promise<WorkspaceIntegrationRecord[]> {
    await assertDoRpcCapability(this.env, 'WorkspaceDO.getIntegrations', capability);
    return this.sql
      .exec(
        `SELECT id, integration_type, name, category, auth_method, config,
                credentials_encrypted, created_by, created_at, updated_at, deleted_at, token_expires_at,
                auth_status, auth_error_code, auth_error_message, auth_checked_at, reauth_required_at
         FROM integrations
         WHERE deleted_at IS NULL
         ORDER BY created_at DESC`
      )
      .toArray() as unknown as WorkspaceIntegrationRecord[];
  }

  /**
   * Re-seal this WorkspaceDO's legacy `integrations` copies (soft-deleted
   * included) under INTEGRATION_KEY_PRIMARY. Once OrgDO has hydrated them they
   * are dead copies; re-sealing instead of deleting keeps this reversible.
   * CAS on the old blob; nothing else on the row changes. `dryRun` (the
   * default) only counts. See identity/org/integration-reseal.ts.
   */
  async resealLegacyIntegrations(
    options: { dryRun?: boolean },
    capability: DoRpcCapability,
  ): Promise<IntegrationResealResult> {
    await assertDoRpcCapability(this.env, 'WorkspaceDO.resealLegacyIntegrations', capability);
    const dryRun = options?.dryRun !== false;
    const keys = prepareIntegrationKeys(this.env);
    if (!dryRun) assertResealTarget(keys);
    const result = newResealResult(dryRun, keys);
    if (sqlTableExists(this.sql, 'integrations')) {
      await resealIntegrationsTable({
        sql: this.sql,
        result,
        keys,
        store: 'workspace_integrations',
        scopedByWorkspace: false,
      });
    }
    return result;
  }

  /** Returns an encrypted credential blob: capability-gated. */
  async getIntegration(id: string, capability: DoRpcCapability): Promise<WorkspaceIntegrationRecord | null> {
    await assertDoRpcCapability(this.env, 'WorkspaceDO.getIntegration', capability);
    return this.#readIntegration(id);
  }

  async #readIntegration(id: string): Promise<WorkspaceIntegrationRecord | null> {
    const rows = this.sql
      .exec(
        `SELECT id, integration_type, name, category, auth_method, config,
                credentials_encrypted, created_by, created_at, updated_at, deleted_at, token_expires_at,
                auth_status, auth_error_code, auth_error_message, auth_checked_at, reauth_required_at
         FROM integrations WHERE id = ? AND deleted_at IS NULL`,
        id
      )
      .toArray() as unknown as WorkspaceIntegrationRecord[];
    return rows[0] || null;
  }

  /**
   * Check if an integration name already exists for a given type.
   * Names must be unique within the same integration type to avoid env var conflicts.
   */
  async integrationNameExists(integrationType: string, name: string, excludeId?: string): Promise<boolean> {
    const query = excludeId
      ? `SELECT 1 FROM integrations WHERE integration_type = ? AND name = ? AND deleted_at IS NULL AND id != ? LIMIT 1`
      : `SELECT 1 FROM integrations WHERE integration_type = ? AND name = ? AND deleted_at IS NULL LIMIT 1`;
    const args = excludeId ? [integrationType, name, excludeId] : [integrationType, name];
    const rows = this.sql.exec(query, ...args).toArray();
    return rows.length > 0;
  }

  /**
   * BigQuery integrations are configured with service account JSON, but runtime
   * should receive short-lived access tokens instead of raw private key JSON.
   */
  async #hydrateBigQueryCredentials(
    credentialsEncrypted: string
  ): Promise<{ credentialsEncrypted: string; tokenExpiresAt: number }> {
    const credentials = await decryptCredentials(credentialsEncrypted, this.env);
    const serviceAccountJson = credentials.service_account_json;
    if (typeof serviceAccountJson !== 'string' || serviceAccountJson.trim().length === 0) {
      throw new Error('BigQuery integration requires service_account_json');
    }

    const token = await mintBigQueryAccessTokenFromServiceAccount(serviceAccountJson);
    const hydratedCredentials: Record<string, unknown> = {
      ...credentials,
      access_token: token.accessToken,
      token_type: token.tokenType,
      expires_at: token.expiresAt,
    };

    const encrypted = await encryptCredentials(hydratedCredentials, this.env);
    return { credentialsEncrypted: encrypted, tokenExpiresAt: token.expiresAt };
  }

  async createIntegration(
    id: string,
    integrationType: string,
    name: string,
    category: string,
    authMethod: string,
    config: string,
    credentialsEncrypted: string,
    createdBy: string,
    tokenExpiresAt: number | null | undefined,
    capability: DoRpcCapability,
  ): Promise<void> {
    await assertDoRpcCapability(this.env, "WorkspaceDO.createIntegration", capability);
    // Check for duplicate name within the same integration type
    if (await this.integrationNameExists(integrationType, name)) {
      throw new Error(`An integration named "${name}" already exists for type "${integrationType}". Please choose a different name.`);
    }

    let resolvedCredentialsEncrypted = credentialsEncrypted;
    let resolvedTokenExpiresAt = tokenExpiresAt ?? null;

    if (integrationType === BIGQUERY_INTEGRATION_TYPE) {
      const hydrated = await this.#hydrateBigQueryCredentials(credentialsEncrypted);
      resolvedCredentialsEncrypted = hydrated.credentialsEncrypted;
      resolvedTokenExpiresAt = hydrated.tokenExpiresAt;
    }

    const now = Date.now();
    const initialAuthStatus: WorkspaceIntegrationAuthStatus = resolvedCredentialsEncrypted
      ? 'connected'
      : 'setup_incomplete';
    const initialAuthErrorCode = initialAuthStatus === 'connected'
      ? null
      : 'AUTH_SETUP_INCOMPLETE';
    const initialAuthErrorMessage = initialAuthStatus === 'connected'
      ? null
      : 'Connection setup is incomplete; credentials are required before tools can be used.';
    this.sql.exec(
      `INSERT INTO integrations
       (id, integration_type, name, category, auth_method, config, credentials_encrypted, created_by, created_at, updated_at, deleted_at, token_expires_at,
        auth_status, auth_error_code, auth_error_message, auth_checked_at, reauth_required_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      id,
      integrationType,
      name,
      category,
      authMethod,
      config,
      resolvedCredentialsEncrypted,
      createdBy,
      now,
      now,
      resolvedTokenExpiresAt,
      initialAuthStatus,
      initialAuthErrorCode,
      initialAuthErrorMessage,
      now,
      initialAuthStatus === 'connected' ? null : now
    );
    this.#log('integration_created', createdBy, id, { integration_type: integrationType, name });

    // Schedule token refresh alarm when this integration has token expiry.
    if (resolvedTokenExpiresAt) {
      await this.#scheduleNextAlarm();
    }
  }

  async updateIntegration(
    id: string,
    updates: {
      name?: string;
      config?: string;
      credentialsEncrypted?: string;
      tokenExpiresAt?: number | null;
    },
    actorId: string,
    capability: DoRpcCapability,
  ): Promise<void> {
    await assertDoRpcCapability(this.env, "WorkspaceDO.updateIntegration", capability);
    const existing = await this.#readIntegration(id);

    // If renaming, check for duplicate name within the same integration type
    if (updates.name !== undefined) {
      if (existing && await this.integrationNameExists(existing.integration_type, updates.name, id)) {
        throw new Error(`An integration named "${updates.name}" already exists for type "${existing.integration_type}". Please choose a different name.`);
      }
    }

    if (
      updates.credentialsEncrypted !== undefined &&
      existing?.integration_type === BIGQUERY_INTEGRATION_TYPE
    ) {
      const hydrated = await this.#hydrateBigQueryCredentials(updates.credentialsEncrypted);
      updates.credentialsEncrypted = hydrated.credentialsEncrypted;
      updates.tokenExpiresAt = hydrated.tokenExpiresAt;
    }

    const now = Date.now();
    const setClauses: string[] = ['updated_at = ?'];
    const params: (string | number | null)[] = [now];

    if (updates.name !== undefined) {
      setClauses.push('name = ?');
      params.push(updates.name);
    }
    if (updates.config !== undefined) {
      setClauses.push('config = ?');
      params.push(updates.config);
    }
    if (updates.credentialsEncrypted !== undefined) {
      setClauses.push('credentials_encrypted = ?');
      params.push(updates.credentialsEncrypted);
      setClauses.push(
        "auth_status = 'connected'",
        'auth_error_code = NULL',
        'auth_error_message = NULL',
        'auth_checked_at = ?',
        'reauth_required_at = NULL'
      );
      params.push(now);
    }
    if (updates.tokenExpiresAt !== undefined) {
      setClauses.push('token_expires_at = ?');
      params.push(updates.tokenExpiresAt);
    }

    params.push(id);
    this.sql.exec(`UPDATE integrations SET ${setClauses.join(', ')} WHERE id = ?`, ...params);
    this.#log('integration_updated', actorId, id, { changes: Object.keys(updates) });

    // Reschedule token refresh alarm if expiry changed
    if (updates.tokenExpiresAt !== undefined) {
      await this.#scheduleNextAlarm();
    }
  }

  async updateIntegrationAuthStatus(
    id: string,
    authStatus: WorkspaceIntegrationAuthStatus,
    errorCode: string | null | undefined,
    errorMessage: string | null | undefined,
    actorId = 'system',
    capability: DoRpcCapability,
  ): Promise<void> {
    await assertDoRpcCapability(this.env, "WorkspaceDO.updateIntegrationAuthStatus", capability);
    const now = Date.now();
    const requiresReauth = authStatus === 'needs_reauth'
      || authStatus === 'missing_scopes'
      || authStatus === 'setup_incomplete';
    this.sql.exec(
      `UPDATE integrations
       SET auth_status = ?,
           auth_error_code = ?,
           auth_error_message = ?,
           auth_checked_at = ?,
           reauth_required_at = ?,
           updated_at = ?
       WHERE id = ? AND deleted_at IS NULL`,
      authStatus,
      authStatus === 'connected' ? null : (errorCode ?? null),
      authStatus === 'connected' ? null : (errorMessage ?? null),
      now,
      requiresReauth ? now : null,
      now,
      id
    );
    this.#log('integration_auth_status_updated', actorId, id, {
      auth_status: authStatus,
      error_code: authStatus === 'connected' ? null : (errorCode ?? null),
    });
  }

  async deleteIntegration(id: string, actorId: string, capability: DoRpcCapability): Promise<void> {
    await assertDoRpcCapability(this.env, "WorkspaceDO.deleteIntegration", capability);
    const now = Date.now();
    this.sql.exec('UPDATE integrations SET deleted_at = ?, updated_at = ? WHERE id = ?', now, now, id);
    this.#log('integration_deleted', actorId, id);
  }

  async getAuditLog(limit = 100, offset = 0): Promise<WorkspaceAuditLogEntry[]> {
    const resolvedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const resolvedOffset = Math.max(0, Math.floor(offset));
    return this.sql.exec(
      'SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ? OFFSET ?',
      resolvedLimit,
      resolvedOffset
    ).toArray() as unknown as WorkspaceAuditLogEntry[];
  }

  // =============================================================================
  // Integration Token Refresh
  // =============================================================================

  /**
   * When the next managed integration token needs refreshing, or null when no
   * managed token has an expiry.
   */
  #getNextTokenRefreshAlarmTime(): number | null {
    // Find the earliest expiring managed integration token
    const rows = this.sql.exec(
      `SELECT MIN(token_expires_at) as token_expires_at
       FROM integrations
       WHERE token_expires_at IS NOT NULL
         AND deleted_at IS NULL
         AND (auth_method = 'oauth2' OR integration_type = ? OR integration_type = 'remote_mcp')`,
      BIGQUERY_INTEGRATION_TYPE
    ).toArray() as { token_expires_at: number | null }[];

    const nextExpiry = rows[0]?.token_expires_at ?? null;
    if (!nextExpiry) return null;

    // Refresh 10 minutes before expiry
    return nextExpiry - TOKEN_REFRESH_BUFFER_MS;
  }

  /**
   * When the earliest running-turn lease can expire, or null when no turn is
   * running. Sweeping on this schedule is what guarantees a dead turn's row
   * (heartbeats stopped, no terminal transition) gets pruned and broadcast
   * idle even if nothing else ever touches this DO.
   */
  #getNextStreamingLeaseAlarmTime(): number | null {
    const rows = this.sql
      .exec<{ oldest: number | null }>(
        'SELECT MIN(updated_at) AS oldest FROM thread_streaming_status',
      )
      .toArray();
    const oldest = rows[0]?.oldest ?? null;
    if (oldest === null) return null;
    return oldest + THREAD_STREAMING_LEASE_TTL_MS + THREAD_STREAMING_LEASE_ALARM_SLACK_MS;
  }

  /**
   * Single-alarm multiplexer: the DO alarm serves both token refresh and the
   * running-turn lease sweep, so every (re)schedule computes the earliest of
   * both concerns. The alarm handler runs whatever is due and reschedules.
   */
  async #scheduleNextAlarm(): Promise<void> {
    const candidates = [
      this.#getNextTokenRefreshAlarmTime(),
      this.#getNextStreamingLeaseAlarmTime(),
    ].filter((time): time is number => time !== null);

    if (candidates.length === 0) {
      // Nothing pending for either concern; clear any existing alarm
      await this.ctx.storage.deleteAlarm();
      return;
    }

    // If already past the alarm time, trigger nearly immediately
    const now = Date.now();
    await this.ctx.storage.setAlarm(Math.max(now + 1000, Math.min(...candidates)));
  }

  /**
   * Durable Object alarm handler - refreshes expiring managed tokens
   *
   * Uses a "dead man's switch" pattern: immediately schedules a fallback alarm
   * before doing any work. If everything succeeds, the fallback is overwritten
   * with the correct next alarm time. If anything fails catastrophically,
   * we'll retry in 1 hour.
   */
  async alarm(): Promise<void> {
    const now = Date.now();

    // Dead man's switch: schedule fallback alarm immediately
    // This ensures we retry even if the handler throws unexpectedly
    await this.ctx.storage.setAlarm(now + TOKEN_REFRESH_FALLBACK_MS);

    // Sweep expired running-turn leases first: it is cheap local SQL plus a
    // socket broadcast, and it must not be starved by token-refresh failures.
    try {
      this.#pruneStaleStreamingRows(now);
    } catch (err) {
      console.error('[WorkspaceDO] Streaming lease sweep failed:', err);
    }

    try {
      const batchCutoff = now + TOKEN_BATCH_WINDOW_MS;
      // Find all integration tokens expiring within the batch window
      const expiringIntegrations = this.sql.exec(
        `SELECT id, integration_type, name, category, auth_method, config,
                credentials_encrypted, created_by, created_at, updated_at, deleted_at, token_expires_at,
                auth_status, auth_error_code, auth_error_message, auth_checked_at, reauth_required_at
         FROM integrations
         WHERE token_expires_at IS NOT NULL
           AND token_expires_at <= ?
           AND deleted_at IS NULL
           AND (auth_method = 'oauth2' OR integration_type = ? OR integration_type = 'remote_mcp')
         ORDER BY token_expires_at ASC`,
        batchCutoff,
        BIGQUERY_INTEGRATION_TYPE
      ).toArray() as unknown as WorkspaceIntegrationRecord[];

      if (expiringIntegrations.length > 0 && await this.#releaseTokenRefreshToOrg()) {
        // OrgDO owns these integrations now (see releaseTokenRefreshToOrg);
        // nothing is due here any more.
      } else if (expiringIntegrations.length > 0) {
        console.log(`[WorkspaceDO] Refreshing ${expiringIntegrations.length} expiring integration tokens`);

        for (const integration of expiringIntegrations) {
          try {
            await this.refreshIntegrationToken(integration.id);
          } catch (err) {
            console.error(`[WorkspaceDO] Failed to refresh token for ${integration.integration_type}:`, err);
            recordErrorEvent(this.env, {
              event: 'integration_token_refresh_failed',
              component: 'WorkspaceDO',
              operation: 'alarm',
              status: err instanceof PermanentRefreshError ? 'permanent' : 'retry',
              sampleIndex: integration.id,
              provider: integration.integration_type,
              error: err,
            });
            if (err instanceof PermanentRefreshError) {
              // Permanently invalid (e.g. revoked token) — stop retrying this integration
              const failureAt = Date.now();
              this.sql.exec(
                `UPDATE integrations
                 SET token_expires_at = NULL,
                     auth_status = 'needs_reauth',
                     auth_error_code = 'AUTH_REAUTH_REQUIRED',
                     auth_error_message = ?,
                     auth_checked_at = ?,
                     reauth_required_at = ?,
                     updated_at = ?
                 WHERE id = ?`,
                err.message,
                failureAt,
                failureAt,
                failureAt,
                integration.id
              );
              console.warn(`[WorkspaceDO] Disabled token refresh for ${integration.integration_type} integration ${integration.id} (permanent failure). User must re-authorize.`);
            } else {
              // Transient failure — push retry into the future to avoid tight loops.
              // The alarm fires at expiry − buffer, so the retry time is stored
              // through tokenExpiryForRetryAt or it would fire ten minutes early.
              const retryAtMs = err instanceof RetryableRefreshError
                ? clampRetryAtMs(err.retryAtMs, now)
                : now + TOKEN_REFRESH_RETRY_MS;
              this.sql.exec(
                `UPDATE integrations SET token_expires_at = ?, updated_at = ? WHERE id = ?`,
                tokenExpiryForRetryAt(retryAtMs),
                Date.now(),
                integration.id
              );
              const retryDelaySec = Math.round((retryAtMs - now) / 1000);
              console.warn(`[WorkspaceDO] Will retry ${integration.integration_type} integration ${integration.id} in ${retryDelaySec}s`);
            }
          }
        }
      }

    } catch (err) {
      // Log the error but don't rethrow - fallback alarm is already set
      console.error('[WorkspaceDO] Alarm handler failed, will retry in 1 hour:', err);
    } finally {
      // Schedule the next alarm across both concerns (overwrites fallback).
      // In the finally so a token-refresh failure cannot delay the next lease
      // sweep to the 1h fallback while turns are running.
      try {
        await this.#scheduleNextAlarm();
      } catch (err) {
        console.error('[WorkspaceDO] Failed to reschedule alarm:', err);
      }
    }
  }

  /**
   * Stop refreshing tokens once OrgDO owns this workspace's integrations.
   *
   * Integrations moved to OrgDO (identity/org-do.ts, one-way copy); every
   * reader uses OrgDO's rows, so the copy here is dead data — but its alarm
   * kept POSTing the same refresh token as OrgDO. With refresh-token rotation
   * whichever DO refreshed second got `invalid_grant` and marked a working
   * connection `needs_reauth`. Clears every expiry here (the alarm then has
   * nothing to do) and returns true when OrgDO owns them. If OrgDO cannot be
   * asked, the refresh proceeds as before and the failure is recorded.
   */
  async #releaseTokenRefreshToOrg(): Promise<boolean> {
    const info = await this.#getStoredInfo();
    if (!info?.org_id) return false;
    let owned: boolean;
    try {
      const orgStub = this.env.ORG.get(this.env.ORG.idFromName(info.org_id)) as unknown as OrgDO;
      owned = await orgStub.ownsWorkspaceIntegrations(info.id);
    } catch (error) {
      recordErrorEvent(this.env, {
        event: 'integration_token_refresh_ownership_check_failed',
        component: 'WorkspaceDO',
        operation: 'alarm',
        status: 'failed',
        workspaceId: info.id,
        orgId: info.org_id,
        error,
      });
      return false;
    }
    if (!owned) return false;
    const released = this.sql.exec(
      `UPDATE integrations SET token_expires_at = NULL, updated_at = ?
       WHERE token_expires_at IS NOT NULL AND deleted_at IS NULL`,
      Date.now(),
    ).rowsWritten;
    this.#log('token_refresh_released_to_org', 'system', undefined, { released });
    recordObservabilityEvent(this.env, {
      event: 'integration_token_refresh_released',
      component: 'WorkspaceDO',
      operation: 'alarm',
      status: 'released',
      workspaceId: info.id,
      orgId: info.org_id,
      count: released,
    });
    return true;
  }

  /**
   * Alarm seam (tests spy on it). TS-private methods are still reachable over
   * DO RPC, so it takes only an id and re-reads the stored record: a foreign
   * caller cannot hand in a crafted record and have it written back.
   */
  private async refreshIntegrationToken(integrationId: string): Promise<void> {
    const integration = await this.#readIntegration(integrationId);
    if (!integration) return;
    await this.#refreshIntegrationTokenRecord(integration);
  }

  /**
   * Refresh managed token for a specific integration
   */
  async #refreshIntegrationTokenRecord(integration: WorkspaceIntegrationRecord): Promise<void> {
    const credentials = await decryptCredentials(
      integration.credentials_encrypted,
      this.env
    );

    let newCredentials: Record<string, unknown>;
    let newExpiresAt: number;

    switch (integration.integration_type) {
      case 'notion': {
        const refreshToken = credentials.refresh_token as string | undefined;
        if (!refreshToken) {
          throw new PermanentRefreshError(
            `No refresh token for Notion integration ${integration.id}`
          );
        }
        ({ credentials: newCredentials, expiresAt: newExpiresAt } = await this.#refreshNotionToken(refreshToken));
        break;
      }

      case BIGQUERY_INTEGRATION_TYPE: {
        const serviceAccountJson = credentials.service_account_json;
        if (typeof serviceAccountJson !== 'string' || serviceAccountJson.trim().length === 0) {
          throw new PermanentRefreshError(
            `Missing service_account_json for BigQuery integration ${integration.id}`
          );
        }

        let token: Awaited<ReturnType<typeof mintBigQueryAccessTokenFromServiceAccount>>;
        try {
          token = await mintBigQueryAccessTokenFromServiceAccount(serviceAccountJson);
        } catch (err) {
          if (err instanceof ServiceAccountTokenError && err.permanent) {
            throw new PermanentRefreshError(err.message);
          }
          throw err;
        }
        newCredentials = {
          ...credentials,
          access_token: token.accessToken,
          token_type: token.tokenType,
          expires_at: token.expiresAt,
        };
        newExpiresAt = token.expiresAt;
        break;
      }

      case 'remote_mcp': {
        if ((credentials.auth_type as string | undefined) && credentials.auth_type !== 'oauth') {
          this.sql.exec(
            `UPDATE integrations SET token_expires_at = NULL, updated_at = ? WHERE id = ?`,
            Date.now(),
            integration.id
          );
          return;
        }
        try {
          ({ credentials: newCredentials, expiresAt: newExpiresAt } = await refreshRemoteMcpOAuthToken(credentials));
        } catch (err) {
          if (err instanceof RemoteMcpOAuthError) {
            if (err.permanent) {
              throw new PermanentRefreshError(err.message);
            }
            if (err.status === 429) {
              const now = Date.now();
              const retryAfter = parseRetryAfterToRetryAtMs(err.retryAfterHeader ?? null, now);
              throw new RetryableRefreshError(
                err.message,
                clampRetryAtMs(retryAfter ?? (now + TOKEN_REFRESH_RATE_LIMIT_DEFAULT_MS), now)
              );
            }
          }
          throw err;
        }
        break;
      }

      // Add other OAuth providers here as needed
      // case 'slack':
      //   Slack bot tokens don't expire, so no refresh needed
      //   break;

      default:
        console.warn(`[WorkspaceDO] Unknown integration type for token refresh: ${integration.integration_type}`);
        this.sql.exec(
          `UPDATE integrations SET token_expires_at = NULL, updated_at = ? WHERE id = ?`,
          Date.now(),
          integration.id
        );
        return;
    }

    // Encrypt and save new credentials
    const encrypted = await encryptCredentials(newCredentials, this.env);
    const now = Date.now();

    this.sql.exec(
      `UPDATE integrations
       SET credentials_encrypted = ?,
           token_expires_at = ?,
           auth_status = 'connected',
           auth_error_code = NULL,
           auth_error_message = NULL,
           auth_checked_at = ?,
           reauth_required_at = NULL,
           updated_at = ?
       WHERE id = ?`,
      encrypted,
      newExpiresAt,
      now,
      now,
      integration.id
    );

    this.#log('token_refreshed', 'system', integration.id, { integration_type: integration.integration_type });
    console.log(`[WorkspaceDO] Refreshed token for ${integration.integration_type} integration ${integration.id}`);
  }

  /**
   * Refresh Notion OAuth token
   */
  async #refreshNotionToken(refreshToken: string): Promise<{
    credentials: Record<string, unknown>;
    expiresAt: number;
  }> {
    if (!this.env.NOTION_CLIENT_ID || !this.env.NOTION_CLIENT_SECRET) {
      throw new Error('Notion OAuth credentials not configured');
    }

    const basicAuth = btoa(`${this.env.NOTION_CLIENT_ID}:${this.env.NOTION_CLIENT_SECRET}`);
    const response = await fetch('https://api.notion.com/v1/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${basicAuth}`,
      },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      const now = Date.now();
      const errorText = await response.text();
      const message = `Notion token refresh failed: ${response.status} ${errorText}`;
      // Most 4xx are permanent (invalid_grant, revoked token, bad credentials).
      // 429 is rate limiting and should be retried as transient.
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        throw new PermanentRefreshError(message);
      }
      if (response.status === 429) {
        const retryAfter = parseRetryAfterToRetryAtMs(response.headers.get('Retry-After'), now);
        const retryAtMs = clampRetryAtMs(
          retryAfter ?? (now + TOKEN_REFRESH_RATE_LIMIT_DEFAULT_MS),
          now
        );
        throw new RetryableRefreshError(message, retryAtMs);
      }
      throw new Error(message);
    }

    const data = (await response.json()) as {
      access_token: string;
      expires_in: number;
      refresh_token?: string;
      token_type: string;
      bot_id?: string;
      workspace_id?: string;
      workspace_name?: string;
      owner?: {
        type: string;
        user?: {
          id: string;
          name?: string;
          person?: { email?: string };
        };
      };
    };

    const expiresAt = Date.now() + data.expires_in * 1000;

    return {
      credentials: {
        access_token: data.access_token,
        // Use new refresh token if provided, otherwise keep the old one
        refresh_token: data.refresh_token || refreshToken,
        expires_at: expiresAt,
        token_type: data.token_type,
        bot_id: data.bot_id,
        notion_workspace_id: data.workspace_id,
        notion_workspace_name: data.workspace_name,
        owner_user_id: data.owner?.user?.id,
        owner_user_name: data.owner?.user?.name,
        owner_user_email: data.owner?.user?.person?.email,
      },
      expiresAt,
    };
  }

}
