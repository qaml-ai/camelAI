import { mintDoRpcCapability } from "../../../src/lib/do-rpc-capability";
import { DurableObject } from "cloudflare:workers";
import { readExportSqlPage } from "./org-export.js";
import { wrapWorkflowBinding } from "@cloudflare/dynamic-workflows";
import type { OrgDO, OrgThread } from "./auth";
import type { ChatThreadDO } from "./chat-thread-do";
import {
  getCronMinimumIntervalMs,
  getNextCronRunAt,
  parseCronExpression,
} from "./cron-schedule";
import {
  findAutomationWorkflowExportSpan,
  findForbiddenAutomationImports,
} from "./deterministic-automation-workflow";
import type { WorkspaceDO } from "./workspace";
import type { WorkspaceFilesystemDO } from "./workspace-filesystem-do";
import type { ProjectBuildContainer } from "./project-build-container";
import {
  getDefaultLlmModel,
  getStoredBedrockAwsRegion,
  getVerifiedClaudeModels,
  getStoredCustomLlmProviderApi,
  getStoredCustomLlmProviderModelId,
} from "../../../src/lib/llm-provider-config";
import { resolveModelPickerCatalog } from "../../../src/lib/model-catalog";
import {
  resolveDefaultModelForChat,
  resolveEffectivePickerConfig,
} from "../../../src/lib/model-picker-config";
import { retryTransientDurableObjectRead } from "../../../src/lib/do-rpc-retry.server";
import { getEffectiveLlmProviderConfig } from "../../../src/lib/selfhost-ai-provider";
import { isSelfhostRuntime } from "../../../src/lib/selfhost-runtime";
import {
  getBillingPlanLimits,
  type BillingPlanLimits,
} from "../../../src/lib/billing-plans";
import type { LlmModel } from "../../../src/types";
import type { ChatEnv } from "./chat-thread/types";
import { startScheduledRuntimeTurn } from "./agent-runtime/scheduled-turns";
import { rehomedThreadNote } from "./channels";
import { pinNewThreadToRuntime, runtimeDirectThreadsEnabled } from "./agent-runtime/thread-runtime";
import {
  readOrgModelPickerConfig,
  readWorkspaceModelPickerConfig,
} from "./model-picker-config-reader";

const MAX_DUE_JOBS_PER_ALARM = 20;
/** Avoid hot-looping schedules that remain blocked by a billing-policy mismatch. */
const BILLING_BLOCK_RECHECK_MS = 6 * 60 * 60 * 1000;
const WORKSPACE_ID_KEY = "workspaceId";
const AUTOMATION_WORKFLOW_BINDING = "DETERMINISTIC_AUTOMATION_WORKFLOWS";
const SCHEDULE_BLOCKED_BY_BILLING_PREFIX =
  "Schedule blocked by billing plan:";

function formatInterval(ms: number): string {
  if (ms % (24 * 60 * 60 * 1000) === 0) {
    const days = ms / (24 * 60 * 60 * 1000);
    return `${days} day${days === 1 ? "" : "s"}`;
  }
  if (ms % (60 * 60 * 1000) === 0) {
    const hours = ms / (60 * 60 * 1000);
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }
  const minutes = Math.round(ms / (60 * 1000));
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

type RunStatus = "success" | "busy" | "question" | "error";
type DeterministicAutomationRunStatus = "started" | "success" | "error";
type AutomationRunKind = "scheduled_prompt" | "deterministic_automation";
type AutomationRunStatus = "started" | "success" | "error" | "question" | "busy";
type AutomationRunTrigger = "schedule" | "manual";

/**
 * Max run-history rows retained per automation. Older rows are trimmed on
 * insert. Keep this bounded to the current product cap; pagination only pages
 * through retained history.
 */
const AUTOMATION_RUN_RETENTION = 20;
/** Default/maximum page size for {@link WorkspaceCronDO.listAutomationRunsPage}. */
const AUTOMATION_RUNS_PAGE_SIZE = 20;
const AUTOMATION_RUNS_PAGE_MAX = 50;

export interface AutomationRunCursor {
  startedAt: number;
  id: string;
}

interface ScheduledPromptRow {
  id: string;
  name: string;
  prompt: string;
  cron_expression: string;
  thread_id: string;
  scheduled_by_thread_id: string | null;
  enabled: number;
  created_by: string;
  created_at: number;
  updated_at: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_run_id: string | null;
  last_run_status: string | null;
  last_run_error: string | null;
  run_count: number;
}

interface DeterministicAutomationRow {
  id: string;
  name: string;
  description: string | null;
  source: string;
  source_version: number;
  cron_expression: string;
  enabled: number;
  created_by: string;
  created_at: number;
  updated_at: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_run_status: string | null;
  last_run_error: string | null;
  last_instance_id: string | null;
  run_count: number;
}

interface DeterministicAutomationVersionRow {
  automation_id: string;
  workspace_id: string;
  source_version: number;
  source: string;
  created_by: string;
  created_at: number;
}

interface AutomationRunRow {
  id: string;
  kind: AutomationRunKind;
  automation_id: string;
  trigger: AutomationRunTrigger;
  status: AutomationRunStatus;
  started_at: number;
  completed_at: number | null;
  message: string | null;
  thread_id: string | null;
  instance_id: string | null;
  created_at: number;
  reported_status?: string | null;
  reported_summary?: string | null;
}

interface WorkspaceInfo {
  id: string;
  org_id: string;
  archived: boolean;
}

interface EnabledAutomationLimitRow {
  kind: AutomationRunKind;
  id: string;
  created_by: string;
  created_at: number;
}

export interface WorkspaceAutomationInfo {
  id: string;
  org_id: string;
}

interface DispatchResult {
  status: RunStatus;
  error?: string;
  threadId: string;
  accepted?: boolean;
}

interface DeterministicAutomationDispatchResult {
  status: DeterministicAutomationRunStatus;
  instanceId?: string;
  error?: string;
}

export interface RecordDeterministicAutomationRunResultInput {
  workspaceId: string;
  automationId: string;
  instanceId: string;
  status: "success" | "error";
  error?: string | null;
}

export interface RecordScheduledPromptRunResultInput {
  workspaceId: string;
  promptId: string;
  runId: string;
  status: "success" | "error" | "question" | "busy";
  message?: string | null;
  completedAt?: number | null;
}

export type ScheduledRunOutcomeStatus = "success" | "failed" | "partial" | "needs_attention";

export interface ReportScheduledRunOutcomeInput {
  workspaceId: string;
  threadId: string;
  status: ScheduledRunOutcomeStatus;
  summary: string;
}

export interface FinishScheduledRunInput {
  workspaceId: string;
  runId: string;
  threadId?: string;
  /** The run's error when it failed; null when it completed. */
  error?: string | null;
  completedAt?: number | null;
}

export interface AutomationRunRecord {
  id: string;
  kind: AutomationRunKind;
  automation_id: string;
  trigger: AutomationRunTrigger;
  status: AutomationRunStatus;
  started_at: number;
  completed_at: number | null;
  message: string | null;
  thread_id: string | null;
  instance_id: string | null;
  created_at: number;
}

export interface WorkspaceScheduledPrompt {
  id: string;
  name: string;
  prompt: string;
  cron_expression: string;
  thread_id: string;
  scheduled_by_thread_id: string | null;
  enabled: boolean;
  created_by: string;
  created_at: number;
  updated_at: number;
  next_run_at: number | null;
  last_run_at: number | null;
  /** `started` while this run is being dispatched (the schedule has already advanced). */
  last_run_status: RunStatus | "started" | null;
  last_run_error: string | null;
  run_count: number;
}

export interface WorkspaceDeterministicAutomation {
  id: string;
  name: string;
  description: string;
  source: string;
  source_version: number;
  cron_expression: string;
  enabled: boolean;
  created_by: string;
  created_at: number;
  updated_at: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_run_status: DeterministicAutomationRunStatus | null;
  last_run_error: string | null;
  last_instance_id: string | null;
  run_count: number;
}

export interface CreateScheduledPromptInput {
  workspaceId: string;
  name: string;
  prompt: string;
  cronExpression: string;
  createdBy: string;
  scheduledByThreadId?: string | null;
  enabled?: boolean;
}

export interface CreateDeterministicAutomationInput {
  workspaceId: string;
  name: string;
  source: string;
  cronExpression: string;
  createdBy: string;
  description: string;
  enabled?: boolean;
}

export interface UpdateScheduledPromptInput {
  workspaceId: string;
  id: string;
  name?: string;
  prompt?: string;
  cronExpression?: string;
  enabled?: boolean;
}

export interface UpdateDeterministicAutomationInput {
  workspaceId: string;
  id: string;
  name?: string;
  description?: string;
  source?: string;
  cronExpression?: string;
  enabled?: boolean;
  /** Reject the update if another writer changed the automation source first. */
  expectedSourceVersion?: number;
}

export interface RunScheduledPromptNowResult {
  prompt: WorkspaceScheduledPrompt;
  dispatch: {
    status: RunStatus;
    thread_id: string;
    error?: string;
      };
}

export interface RunDeterministicAutomationNowResult {
  automation: WorkspaceDeterministicAutomation;
  dispatch: {
    status: DeterministicAutomationRunStatus;
    instance_id?: string;
    error?: string;
  };
}

export interface DeterministicAutomationSourceSnapshot {
  automation_id: string;
  workspace_id: string;
  source_version: number;
  source: string;
  created_by: string;
}

export interface ValidateDeterministicAutomationResult {
  valid: boolean;
  errors: string[];
}


export interface WorkspaceCronEnv {
  ORG: DurableObjectNamespace<OrgDO>;
  DO_RPC_CAPABILITY_KEY?: string;
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
  WORKSPACE_FS: DurableObjectNamespace<WorkspaceFilesystemDO>;
  R2_BUCKET: R2Bucket;
  CHAT_THREAD: DurableObjectNamespace<ChatThreadDO>;
  PROJECT_BUILD_SANDBOX?: DurableObjectNamespace<ProjectBuildContainer>;
  CODE_MODE_LOADER?: WorkerLoader;
  DETERMINISTIC_AUTOMATION_WORKFLOWS?: Workflow;
  CF_ACCOUNT_ID?: string;
  CF_DISPATCH_NAMESPACE?: string;
  SELFHOST_AI_PROVIDER?: string;
  SELFHOST_AI_API_KEY?: string;
  SELFHOST_AI_BASE_URL?: string;
  SELFHOST_AI_MODEL?: string;
  SELFHOST_AI_NAME?: string;
  SELFHOST_AI_AUTH_TYPE?: string;
  SELFHOST_AI_API?: string;
  SELFHOST_AI_AWS_REGION?: string;
  WORKER_BASE_URL?: string;
}

/**
 * One run id per (prompt, slot). The runtime dedupes a turn on it
 * (scheduled-turns.ts passes it as the clientMessageId / idempotency key), so
 * a slot dispatched twice (an alarm retried after a crash, an overlapping
 * wake) starts one turn, not two. UUID-shaped, like every other run id.
 */
export async function scheduledPromptRunId(promptId: string, scheduledForMs: number): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`scheduled_prompt:${promptId}:${scheduledForMs}`)),
  );
  const hex = Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export class WorkspaceCronDO extends DurableObject<WorkspaceCronEnv> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: WorkspaceCronEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;

    ctx.blockConcurrencyWhile(async () => {
      this.migrate();
    });
  }

  private migrate(): void {
    const version = this.ctx.storage.kv.get<number>("schemaVersion") ?? 0;
    if (version < 1) {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS scheduled_prompts (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          prompt TEXT NOT NULL,
          cron_expression TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          scheduled_by_thread_id TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          next_run_at INTEGER,
          last_run_at INTEGER,
          last_run_status TEXT,
          last_run_error TEXT,
          run_count INTEGER NOT NULL DEFAULT 0
        )
      `);
      this.sql.exec(
        "CREATE INDEX IF NOT EXISTS idx_scheduled_prompts_next_run ON scheduled_prompts(enabled, next_run_at)",
      );
    }

    if (version >= 1 && version < 2) {
      this.sql.exec(
        "ALTER TABLE scheduled_prompts ADD COLUMN scheduled_by_thread_id TEXT",
      );
    }

    if (version < 2) {
      this.ctx.storage.kv.put("schemaVersion", 2);
    }

    if (version < 3) {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS deterministic_automations (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL,
          source TEXT NOT NULL,
          source_version INTEGER NOT NULL DEFAULT 1,
          cron_expression TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          next_run_at INTEGER,
          last_run_at INTEGER,
          last_run_status TEXT,
          last_run_error TEXT,
          last_instance_id TEXT,
          run_count INTEGER NOT NULL DEFAULT 0
        )
      `);
      this.sql.exec(
        `CREATE TABLE IF NOT EXISTS deterministic_automation_versions (
          automation_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          source_version INTEGER NOT NULL,
          source TEXT NOT NULL,
          created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (automation_id, source_version)
        )`,
      );
      this.sql.exec(
        "CREATE INDEX IF NOT EXISTS idx_deterministic_automations_next_run ON deterministic_automations(enabled, next_run_at)",
      );
      this.ctx.storage.kv.put("schemaVersion", 3);
    }

    if (version < 4) {
      this.sql.exec(
        "UPDATE deterministic_automations SET description = name WHERE description IS NULL OR trim(description) = ''",
      );
      this.ctx.storage.kv.put("schemaVersion", 4);
    }

    if (version < 5) {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS automation_runs (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          automation_id TEXT NOT NULL,
          trigger TEXT NOT NULL,
          status TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          completed_at INTEGER,
          message TEXT,
          thread_id TEXT,
          instance_id TEXT,
          created_at INTEGER NOT NULL
        )
      `);
      this.sql.exec(
        `CREATE INDEX IF NOT EXISTS idx_automation_runs_lookup
         ON automation_runs(kind, automation_id, started_at DESC, id DESC)`,
      );
      this.sql.exec(
        `CREATE INDEX IF NOT EXISTS idx_automation_runs_instance
         ON automation_runs(kind, automation_id, instance_id)
         WHERE instance_id IS NOT NULL`,
      );
      this.ctx.storage.kv.put("schemaVersion", 5);
    } else {
      this.sql.exec(
        `CREATE INDEX IF NOT EXISTS idx_automation_runs_lookup_v2
         ON automation_runs(kind, automation_id, started_at DESC, id DESC)`,
      );
    }

    if (version < 6) {
      this.sql.exec(
        "ALTER TABLE scheduled_prompts ADD COLUMN last_run_id TEXT",
      );
      this.ctx.storage.kv.put("schemaVersion", 6);
    }

    // The outcome a runtime thread's run reports (report_automation_outcome).
    if (version < 7) {
      this.sql.exec("ALTER TABLE automation_runs ADD COLUMN reported_status TEXT");
      this.sql.exec("ALTER TABLE automation_runs ADD COLUMN reported_summary TEXT");
      this.ctx.storage.kv.put("schemaVersion", 7);
    }
  }

  private normalizeWorkspaceId(workspaceId: string): string {
    const normalized = workspaceId.trim();
    if (!normalized) {
      throw new Error("workspaceId is required");
    }
    return normalized;
  }

  private assertWorkspaceIdentity(workspaceId: string): string {
    const normalized = this.normalizeWorkspaceId(workspaceId);
    const storedWorkspaceId = this.ctx.storage.kv.get<string>(WORKSPACE_ID_KEY);
    if (!storedWorkspaceId) {
      this.ctx.storage.kv.put(WORKSPACE_ID_KEY, normalized);
      return normalized;
    }
    if (storedWorkspaceId !== normalized) {
      throw new Error("Workspace scheduler context mismatch");
    }
    return normalized;
  }

  private getStoredWorkspaceId(): string | null {
    const workspaceId = this.ctx.storage.kv.get<string>(WORKSPACE_ID_KEY);
    if (!workspaceId || !workspaceId.trim()) return null;
    return workspaceId.trim();
  }

  private toPrompt(row: ScheduledPromptRow): WorkspaceScheduledPrompt {
    return {
      id: row.id,
      name: row.name,
      prompt: row.prompt,
      cron_expression: row.cron_expression,
      thread_id: row.thread_id,
      scheduled_by_thread_id: row.scheduled_by_thread_id,
      enabled: row.enabled === 1,
      created_by: row.created_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
      next_run_at: row.next_run_at,
      last_run_at: row.last_run_at,
      last_run_status: (row.last_run_status as RunStatus | null) ?? null,
      last_run_error: row.last_run_error,
      run_count: row.run_count,
    };
  }

  private toAutomation(
    row: DeterministicAutomationRow,
  ): WorkspaceDeterministicAutomation {
    return {
      id: row.id,
      name: row.name,
      description: this.parseDescription(row.description ?? row.name),
      source: row.source,
      source_version: row.source_version,
      cron_expression: row.cron_expression,
      enabled: row.enabled === 1,
      created_by: row.created_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
      next_run_at: row.next_run_at,
      last_run_at: row.last_run_at,
      last_run_status:
        (row.last_run_status as DeterministicAutomationRunStatus | null) ??
        null,
      last_run_error: row.last_run_error,
      last_instance_id: row.last_instance_id,
      run_count: row.run_count,
    };
  }

  private toAutomationRun(row: AutomationRunRow): AutomationRunRecord {
    return {
      id: row.id,
      kind: row.kind,
      automation_id: row.automation_id,
      trigger: row.trigger,
      status: row.status,
      started_at: row.started_at,
      completed_at: row.completed_at,
      message: row.message,
      thread_id: row.thread_id,
      instance_id: row.instance_id,
      created_at: row.created_at,
    };
  }

  private parseName(value: string): string {
    const trimmed = value.trim();
    if (!trimmed) {
      throw new Error("name is required");
    }
    if (trimmed.length > 120) {
      throw new Error("name must be 120 characters or fewer");
    }
    return trimmed;
  }

  private parsePrompt(value: string): string {
    const trimmed = value.trim();
    if (!trimmed) {
      throw new Error("prompt is required");
    }
    if (trimmed.length > 20_000) {
      throw new Error("prompt must be 20000 characters or fewer");
    }
    return trimmed;
  }

  private parseDescription(value: string | null | undefined): string {
    if (typeof value !== "string") {
      throw new Error("description is required");
    }
    const trimmed = value.trim();
    if (!trimmed) {
      throw new Error("description is required");
    }
    if (trimmed.length > 500) {
      throw new Error("description must be 500 characters or fewer");
    }
    return trimmed;
  }

  private parseAutomationSource(value: string): string {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error("source is required");
    }
    if (value.length > 100_000) {
      throw new Error("source must be 100000 characters or fewer");
    }
    return value;
  }

  private parseOptionalThreadId(
    value: string | null | undefined,
  ): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }

  private normalizeCronExpression(value: string): string {
    const trimmed = value.trim().replace(/\s+/g, " ");
    if (!trimmed) {
      throw new Error("cronExpression is required");
    }
    if (trimmed.length > 100) {
      throw new Error("cronExpression must be 100 characters or fewer");
    }
    parseCronExpression(trimmed);
    return trimmed;
  }

  private getPromptRow(id: string): ScheduledPromptRow | null {
    const rows = this.sql
      .exec("SELECT * FROM scheduled_prompts WHERE id = ?", id)
      .toArray() as unknown as ScheduledPromptRow[];
    return rows[0] ?? null;
  }

  private getAutomationRow(id: string): DeterministicAutomationRow | null {
    const rows = this.sql
      .exec("SELECT * FROM deterministic_automations WHERE id = ?", id)
      .toArray() as unknown as DeterministicAutomationRow[];
    return rows[0] ?? null;
  }

  private getAutomationRunRow(
    kind: AutomationRunKind,
    automationId: string,
    id: string,
  ): AutomationRunRow | null {
    const rows = this.sql
      .exec(
        `SELECT * FROM automation_runs
         WHERE id = ? AND kind = ? AND automation_id = ?`,
        id,
        kind,
        automationId,
      )
      .toArray() as unknown as AutomationRunRow[];
    return rows[0] ?? null;
  }

  private insertAutomationRun(input: {
    id: string;
    kind: AutomationRunKind;
    automationId: string;
    trigger: AutomationRunTrigger;
    status: AutomationRunStatus;
    startedAt: number;
    completedAt?: number | null;
    message?: string | null;
    threadId?: string | null;
    instanceId?: string | null;
  }): void {
    this.sql.exec(
      `INSERT INTO automation_runs
       (id, kind, automation_id, trigger, status, started_at, completed_at, message, thread_id, instance_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.kind,
      input.automationId,
      input.trigger,
      input.status,
      input.startedAt,
      input.completedAt ?? null,
      input.message ?? null,
      input.threadId ?? null,
      input.instanceId ?? null,
      Date.now(),
    );
    this.trimAutomationRuns(input.kind, input.automationId);
  }

  private trimAutomationRuns(
    kind: AutomationRunKind,
    automationId: string,
  ): void {
    this.sql.exec(
      `DELETE FROM automation_runs
       WHERE kind = ? AND automation_id = ?
         AND id NOT IN (
           SELECT id FROM automation_runs
           WHERE kind = ? AND automation_id = ?
           ORDER BY started_at DESC, id DESC
           LIMIT ?
         )`,
      kind,
      automationId,
      kind,
      automationId,
      AUTOMATION_RUN_RETENTION,
    );
  }

  private updateAutomationRunById(input: {
    id: string;
    kind: AutomationRunKind;
    automationId: string;
    status: AutomationRunStatus;
    message?: string | null;
    completedAt?: number | null;
  }): boolean {
    const completedAt =
      input.completedAt === null
        ? null
        : typeof input.completedAt === "number" && Number.isFinite(input.completedAt)
          ? input.completedAt
          : input.status === "started" || input.status === "question"
            ? null
            : Date.now();
    const result = this.sql.exec(
      `UPDATE automation_runs
       SET status = ?, message = ?, completed_at = ?
       WHERE id = ? AND kind = ? AND automation_id = ?`,
      input.status,
      input.message ?? null,
      completedAt,
      input.id,
      input.kind,
      input.automationId,
    );
    return result.rowsWritten > 0;
  }

  private updateDeterministicRunByInstance(input: {
    automationId: string;
    instanceId: string;
    status: "success" | "error";
    message?: string | null;
    completedAt?: number | null;
  }): boolean {
    const completedAt =
      typeof input.completedAt === "number" && Number.isFinite(input.completedAt)
        ? input.completedAt
        : Date.now();
    const result = this.sql.exec(
      `UPDATE automation_runs
       SET status = ?, message = ?, completed_at = ?
       WHERE kind = 'deterministic_automation'
         AND automation_id = ?
         AND instance_id = ?`,
      input.status,
      input.message ?? null,
      completedAt,
      input.automationId,
      input.instanceId,
    );
    return result.rowsWritten > 0;
  }

  private insertAutomationVersion(
    workspaceId: string,
    automationId: string,
    sourceVersion: number,
    source: string,
    createdBy: string,
    createdAt: number,
  ): void {
    this.sql.exec(
      `INSERT OR REPLACE INTO deterministic_automation_versions
       (automation_id, workspace_id, source_version, source, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      automationId,
      workspaceId,
      sourceVersion,
      source,
      createdBy,
      createdAt,
    );
  }

  private async getWorkspaceInfo(workspaceId: string): Promise<WorkspaceInfo> {
    const workspaceStub = this.env.WORKSPACE.get(
      this.env.WORKSPACE.idFromName(workspaceId),
    ) as DurableObjectStub<WorkspaceDO>;
    const info = await workspaceStub.getInfo();
    if (!info || info.archived) {
      throw new Error("Workspace not found or archived");
    }
    return {
      id: info.id,
      org_id: info.org_id,
      archived: info.archived,
    };
  }

  async getWorkspaceInfoForAutomation(
    workspaceId: string,
  ): Promise<WorkspaceAutomationInfo> {
    this.assertWorkspaceIdentity(workspaceId);
    const workspace = await this.getWorkspaceInfo(workspaceId);
    return {
      id: workspace.id,
      org_id: workspace.org_id,
    };
  }

  private getOrgStub(orgId: string): DurableObjectStub<OrgDO> {
    return this.env.ORG.get(
      this.env.ORG.idFromName(orgId),
    ) as DurableObjectStub<OrgDO>;
  }

  private async getWorkspaceBillingLimits(
    workspace: WorkspaceInfo,
  ): Promise<BillingPlanLimits> {
    if (isSelfhostRuntime(this.env)) {
      return getBillingPlanLimits("enterprise", "enterprise");
    }

    const org = await this.getOrgStub(workspace.org_id).getInfo();
    return getBillingPlanLimits(org?.billing_plan, org?.billing_status);
  }

  private formatAutomationCountLimitMessage(
    limit: number,
    scope: "user" | "workspace",
    style: "assert" | "runtime",
  ): string {
    const subject =
      style === "assert" ? "Your current billing plan" : "your current plan";
    return `${subject} allows ${limit} automation${limit === 1 ? "" : "s"} per ${scope}.`;
  }

  private getCronBillingIntervalViolation(
    cronExpression: string,
    limits: BillingPlanLimits,
    style: "assert" | "runtime" = "assert",
  ): string | null {
    const minIntervalMs = limits.minCronIntervalMs;
    if (minIntervalMs === null) return null;

    const actualIntervalMs = getCronMinimumIntervalMs(cronExpression);
    if (actualIntervalMs !== null && actualIntervalMs < minIntervalMs) {
      const subject =
        style === "assert" ? "Your current billing plan" : "your current plan";
      return `${subject} allows automations no more frequent than every ${formatInterval(minIntervalMs)}.`;
    }
    return null;
  }

  private getEnabledAutomationLimitRows(
    createdBy: string | null,
  ): EnabledAutomationLimitRow[] {
    if (createdBy !== null) {
      return this.sql
        .exec(
          `SELECT 'scheduled_prompt' AS kind, id, created_by, created_at
           FROM scheduled_prompts
           WHERE enabled = 1 AND created_by = ?
           UNION ALL
           SELECT 'deterministic_automation' AS kind, id, created_by, created_at
           FROM deterministic_automations
           WHERE enabled = 1 AND created_by = ?
           ORDER BY created_at ASC, id ASC`,
          createdBy,
          createdBy,
        )
        .toArray() as unknown as EnabledAutomationLimitRow[];
    }

    return this.sql
      .exec(
        `SELECT 'scheduled_prompt' AS kind, id, created_by, created_at
         FROM scheduled_prompts
         WHERE enabled = 1
         UNION ALL
         SELECT 'deterministic_automation' AS kind, id, created_by, created_at
         FROM deterministic_automations
         WHERE enabled = 1
         ORDER BY created_at ASC, id ASC`,
      )
      .toArray() as unknown as EnabledAutomationLimitRow[];
  }

  private getAutomationCountViolation(
    kind: AutomationRunKind,
    automationId: string,
    createdBy: string,
    limits: BillingPlanLimits,
  ): string | null {
    const userLimit = limits.maxCronJobsPerUser;
    if (userLimit !== null) {
      const rows = this.getEnabledAutomationLimitRows(createdBy);
      if (rows.length <= userLimit) return null;
      const index = rows.findIndex(
        (row) => row.kind === kind && row.id === automationId,
      );
      if (index >= 0 && index < userLimit) return null;
      return this.formatAutomationCountLimitMessage(
        userLimit,
        "user",
        "runtime",
      );
    }

    const workspaceLimit = limits.maxCronJobsPerWorkspace;
    if (workspaceLimit !== null) {
      const rows = this.getEnabledAutomationLimitRows(null);
      if (rows.length <= workspaceLimit) return null;
      const index = rows.findIndex(
        (row) => row.kind === kind && row.id === automationId,
      );
      if (index >= 0 && index < workspaceLimit) return null;
      return this.formatAutomationCountLimitMessage(
        workspaceLimit,
        "workspace",
        "runtime",
      );
    }

    return null;
  }

  private getRuntimeBillingViolation(
    kind: AutomationRunKind,
    automationId: string,
    cronExpression: string,
    createdBy: string,
    limits: BillingPlanLimits,
  ): string | null {
    return (
      this.getCronBillingIntervalViolation(cronExpression, limits, "runtime") ??
      this.getAutomationCountViolation(kind, automationId, createdBy, limits)
    );
  }

  private formatScheduleBlockedByBillingMessage(message: string): string {
    return `${SCHEDULE_BLOCKED_BY_BILLING_PREFIX} ${message}`;
  }

  private isScheduleBlockedByBillingMessage(
    message: string | null | undefined,
  ): boolean {
    return Boolean(message?.startsWith(SCHEDULE_BLOCKED_BY_BILLING_PREFIX));
  }

  private async resolveDefaultThreadModel(
    workspace: WorkspaceInfo,
  ): Promise<LlmModel> {
    const orgStub = this.getOrgStub(workspace.org_id);
    const workspaceStub = this.env.WORKSPACE.get(
      this.env.WORKSPACE.idFromName(workspace.id),
    ) as DurableObjectStub<WorkspaceDO>;
    const [
      llmProviderConfig,
      orgPickerConfig,
      workspacePickerConfig,
    ] = await Promise.all([
      retryTransientDurableObjectRead("OrgDO.getLlmProviderConfig", async () =>
        orgStub.getLlmProviderConfig(await mintDoRpcCapability(this.env, "OrgDO.getLlmProviderConfig")),
      ),
      readOrgModelPickerConfig(orgStub),
      readWorkspaceModelPickerConfig(workspaceStub),
    ]);
    const effectiveLlmProviderConfig = getEffectiveLlmProviderConfig(
      this.env,
      llmProviderConfig,
    );
    const customApi = getStoredCustomLlmProviderApi(effectiveLlmProviderConfig);
    const customModelId = getStoredCustomLlmProviderModelId(effectiveLlmProviderConfig);
    const awsRegion = getStoredBedrockAwsRegion(effectiveLlmProviderConfig);
    const effectiveConfig = resolveEffectivePickerConfig(
      orgPickerConfig,
      workspacePickerConfig,
    );
    const visibleCatalog = resolveModelPickerCatalog({
      effectiveConfig,
      orgProvider: effectiveLlmProviderConfig?.provider,
      customApi,
      customModelId,
      awsRegion,
      allowCamelCode: !isSelfhostRuntime(this.env),
      verifiedClaudeModels: getVerifiedClaudeModels(effectiveLlmProviderConfig),
    });
    const model = resolveDefaultModelForChat({
      effectiveDefaultModel: effectiveConfig.default_model,
      pickerDefault: effectiveConfig.pickerDefault,
      fallbackModel: getDefaultLlmModel(effectiveLlmProviderConfig?.provider, {
        customApi,
        customModelId,
        awsRegion,
      }),
      visibleCatalog,
    });
    if (!model) {
      throw new Error("No models are available");
    }
    return model;
  }

  private async assertCronWithinBillingLimits(
    workspace: WorkspaceInfo,
    cronExpression: string,
    createdBy: string,
    existingPromptId?: string,
  ): Promise<void> {
    const limits = await this.getWorkspaceBillingLimits(workspace);
    const intervalViolation = this.getCronBillingIntervalViolation(
      cronExpression,
      limits,
    );
    if (intervalViolation) {
      throw new Error(intervalViolation);
    }

    if (limits.maxCronJobsPerUser !== null) {
      const scheduledPromptCount =
        this.sql
          .exec<{ count: number }>(
            `SELECT COUNT(*) AS count FROM scheduled_prompts
           WHERE created_by = ? AND enabled = 1 AND id != ?`,
            createdBy,
            existingPromptId ?? "",
          )
          .toArray()[0]?.count ?? 0;
      const automationCount =
        this.sql
          .exec<{ count: number }>(
            `SELECT COUNT(*) AS count FROM deterministic_automations
           WHERE created_by = ? AND enabled = 1 AND id != ?`,
            createdBy,
            existingPromptId ?? "",
          )
          .toArray()[0]?.count ?? 0;
      const count = scheduledPromptCount + automationCount;
      if (count >= limits.maxCronJobsPerUser) {
        throw new Error(
          this.formatAutomationCountLimitMessage(
            limits.maxCronJobsPerUser,
            "user",
            "assert",
          ),
        );
      }
      return;
    }

    if (limits.maxCronJobsPerWorkspace !== null) {
      const scheduledPromptCount =
        this.sql
          .exec<{
            count: number;
          }>(
            "SELECT COUNT(*) AS count FROM scheduled_prompts WHERE enabled = 1 AND id != ?",
            existingPromptId ?? "",
          )
          .toArray()[0]?.count ?? 0;
      const automationCount =
        this.sql
          .exec<{
            count: number;
          }>(
            "SELECT COUNT(*) AS count FROM deterministic_automations WHERE enabled = 1 AND id != ?",
            existingPromptId ?? "",
          )
          .toArray()[0]?.count ?? 0;
      const count = scheduledPromptCount + automationCount;
      if (count >= limits.maxCronJobsPerWorkspace) {
        throw new Error(
          this.formatAutomationCountLimitMessage(
            limits.maxCronJobsPerWorkspace,
            "workspace",
            "assert",
          ),
        );
      }
    }
  }

  private async createInitialThreadForPrompt(
    workspace: WorkspaceInfo,
    name: string,
    prompt: string,
    createdBy: string,
  ): Promise<string> {
    const orgStub = this.getOrgStub(workspace.org_id);
    const model = await this.resolveDefaultThreadModel(workspace);
    const created = (await orgStub.createThread(
      workspace.id,
      `Scheduled: ${name}`,
      createdBy || "system",
      prompt.slice(0, 500),
      model,
      { source: "scheduled" },
    )) as OrgThread;
    await this.pinScheduledThread(workspace, created.id);
    return created.id;
  }

  /**
   * Who a scheduled run acts for on the runtime: the prompt's creator, or
   * for a "system" prompt the org's owner. Null when there is no one.
   */
  private async scheduledRunActor(prompt: WorkspaceScheduledPrompt, workspace: WorkspaceInfo): Promise<string | null> {
    const creator = prompt.created_by?.trim();
    if (creator && creator !== "system") return creator;
    if (!runtimeDirectThreadsEnabled(this.env as unknown as ChatEnv)) return null;
    const members = await this.getOrgStub(workspace.org_id).getMembers();
    return members.find((member) => member.role === "owner")?.user_id ?? null;
  }

  /** A new prompt thread runs directly on the runtime where new threads do. */
  private async pinScheduledThread(workspace: WorkspaceInfo, threadId: string): Promise<void> {
    await pinNewThreadToRuntime(this.env as unknown as ChatEnv, {
      orgId: workspace.org_id,
      workspaceId: workspace.id,
      threadId,
      userId: null,
      userName: null,
      userEmail: null,
    }).catch(
      (error) => console.warn("[WorkspaceCronDO] could not pin a new prompt thread to the agent runtime", error),
    );
  }

  private async ensureRunnableThread(
    prompt: WorkspaceScheduledPrompt,
    workspace: WorkspaceInfo,
  ): Promise<string> {
    const orgStub = this.getOrgStub(workspace.org_id);
    const existing = (await orgStub.getThread(
      prompt.thread_id,
    )) as OrgThread | null;
    if (existing && existing.workspace_id === workspace.id) {
      return prompt.thread_id;
    }
    return await this.newPromptThread(prompt, workspace);
  }

  /** A new thread for a scheduled prompt (pinned to the runtime), which the prompt runs in from now on. */
  private async newPromptThread(
    prompt: WorkspaceScheduledPrompt,
    workspace: WorkspaceInfo,
  ): Promise<string> {
    const orgStub = this.getOrgStub(workspace.org_id);
    const model = await this.resolveDefaultThreadModel(workspace);
    const created = (await orgStub.createThread(
      workspace.id,
      `Scheduled: ${prompt.name}`,
      prompt.created_by || "system",
      prompt.prompt.slice(0, 500),
      model,
      { source: "scheduled" },
    )) as OrgThread;
    await this.pinScheduledThread(workspace, created.id);

    this.sql.exec(
      "UPDATE scheduled_prompts SET thread_id = ?, updated_at = ? WHERE id = ?",
      created.id,
      Date.now(),
      prompt.id,
    );
    return created.id;
  }

  private buildScheduledMessage(
    prompt: WorkspaceScheduledPrompt,
    scheduledForMs: number,
  ): string {
    const scheduledForIso = new Date(scheduledForMs).toISOString();
    const originThreadId = prompt.scheduled_by_thread_id ?? "unknown";
    return [
      `<camelai system message>Scheduled prompt "${prompt.name}" fired at ${scheduledForIso} UTC. Origin scheduler thread/session id: ${originThreadId}. Use this id to search prior context from when this cron was created.</camelai system message>`,
      prompt.prompt,
    ].join("\n\n");
  }

  private async dispatchPrompt(
    prompt: WorkspaceScheduledPrompt,
    workspace: WorkspaceInfo,
    scheduledForMs: number,
    trigger: AutomationRunTrigger,
    runId: string,
  ): Promise<DispatchResult> {
    let threadId = await this.ensureRunnableThread(prompt, workspace);
    this.insertAutomationRun({
      id: runId,
      kind: "scheduled_prompt",
      automationId: prompt.id,
      trigger,
      status: "started",
      startedAt: scheduledForMs,
      threadId,
    });
    try {
      const actor = await this.scheduledRunActor(prompt, workspace);
      if (!actor) return { status: "error", error: "No workspace member to run this scheduled prompt as", threadId };
      const run = (runThreadId: string, note?: string) => startScheduledRuntimeTurn(this.env as unknown as ChatEnv, {
        orgId: workspace.org_id,
        workspaceId: workspace.id,
        threadId: runThreadId,
        userId: actor,
        runId,
        trigger,
        invocationText: prompt.prompt,
        message: note ? `${note}\n\n${this.buildScheduledMessage(prompt, scheduledForMs)}` : this.buildScheduledMessage(prompt, scheduledForMs),
      });
      let direct = await run(threadId);
      if (direct?.status === "unmovable") {
        // The prompt's thread can never move to the runtime (too large, a
        // history it refuses, a model it cannot run): the prompt continues in
        // a new thread, and the old one stays readable, read-only.
        const oldThreadId = threadId;
        const oldTitle = ((await this.getOrgStub(workspace.org_id).getThread(oldThreadId)) as OrgThread | null)?.title || `Scheduled: ${prompt.name}`;
        threadId = await this.newPromptThread(prompt, workspace);
        this.sql.exec("UPDATE automation_runs SET thread_id = ? WHERE id = ?", threadId, runId);
        direct = await run(threadId, rehomedThreadNote(oldThreadId, oldTitle, direct.reason));
      }
      if (!direct || direct.status === "unmovable") {
        return { status: "error", error: "The scheduled prompt's thread could not move to the agent runtime", threadId };
      }
      if (direct.status === "accepted") return { status: "success", threadId, accepted: true };
      return {
        status: direct.status,
        error: direct.error ?? (direct.status === "busy" ? "Thread is busy with another run" : "Unknown chat error"),
        threadId,
      };
    } catch (error) {
      return { status: "error", error: error instanceof Error ? error.message : String(error), threadId };
    }
  }

  async validateDeterministicAutomationSource(
    source: string,
  ): Promise<ValidateDeterministicAutomationResult> {
    const errors: string[] = [];
    const normalized = this.parseAutomationSource(source);
    if (!findAutomationWorkflowExportSpan(normalized)) {
      errors.push(
        "source must export `class AutomationWorkflow extends WorkflowEntrypoint`",
      );
    }
    errors.push(...findForbiddenAutomationImports(normalized));

    const loader = this.env.CODE_MODE_LOADER as
      | (WorkerLoader & { load?: (code: WorkerLoaderWorkerCode) => WorkerStub })
      | undefined;
    if (loader) {
      try {
        const workerCode: WorkerLoaderWorkerCode = {
          compatibilityDate: "2026-05-18",
          mainModule: "index.js",
          modules: {
            "index.js": { js: normalized },
          },
          env: {},
          globalOutbound: null,
        };
        const worker =
          typeof loader.load === "function"
            ? loader.load(workerCode)
            : loader.get(`automation-validate-${crypto.randomUUID()}`, () => workerCode);
        worker.getEntrypoint("AutomationWorkflow");
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }

    return { valid: errors.length === 0, errors };
  }

  private async assertValidDeterministicAutomationSource(
    source: string,
  ): Promise<void> {
    const result = await this.validateDeterministicAutomationSource(source);
    if (!result.valid) {
      throw new Error(`Invalid deterministic automation source: ${result.errors.join("; ")}`);
    }
  }

  private async dispatchDeterministicAutomation(
    automation: WorkspaceDeterministicAutomation,
    workspace: WorkspaceInfo,
    scheduledForMs: number,
    trigger: "schedule" | "manual",
    instanceId: string,
  ): Promise<DeterministicAutomationDispatchResult> {
    if (!this.env.DETERMINISTIC_AUTOMATION_WORKFLOWS) {
      return {
        status: "error",
        error: "Deterministic automation workflow binding is not configured",
      };
    }

    try {
      const workflow = wrapWorkflowBinding(
        {
          workspaceId: workspace.id,
          automationId: automation.id,
          sourceVersion: automation.source_version,
        },
        { bindingName: AUTOMATION_WORKFLOW_BINDING },
      ) as Workflow;
      await workflow.create({
        id: instanceId,
        params: {
          workspaceId: workspace.id,
          workflowId: automation.id,
          workflowName: automation.name,
          automationId: automation.id,
          automationName: automation.name,
          scheduledFor: new Date(scheduledForMs).toISOString(),
          triggeredAt: new Date().toISOString(),
          trigger,
        },
      });
      return {
        status: "started",
        instanceId,
      };
    } catch (error) {
      return {
        status: "error",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async scheduleNextAlarm(): Promise<void> {
    const rows = this.sql
      .exec(
        `SELECT MIN(next_run_at) AS next_run_at
         FROM (
           SELECT next_run_at
           FROM scheduled_prompts
           WHERE enabled = 1 AND next_run_at IS NOT NULL
           UNION ALL
           SELECT next_run_at
           FROM deterministic_automations
           WHERE enabled = 1 AND next_run_at IS NOT NULL
         )`,
      )
      .toArray() as Array<{ next_run_at: number | null }>;

    const nextRunAt = rows[0]?.next_run_at ?? null;
    if (!nextRunAt) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    const now = Date.now();
    // Floor at now+1s so a just-due or slightly-past next_run_at cannot arm a
    // tight 0-delay loop if the handler returns without advancing schedules.
    await this.ctx.storage.setAlarm(Math.max(now + 1000, nextRunAt));
  }

  /** Read existing schedules without binding an uninitialized scheduler to a workspace. */
  readOrgExportAutomations(kind: "prompts" | "automations" | "versions", cursor?: string | null, limit?: number) {
    const table = kind === "prompts" ? "scheduled_prompts" : kind === "automations" ? "deterministic_automations" : "deterministic_automation_versions";
    const fields = kind === "versions" ? "automation_id workspace_id source_version source created_by created_at"
      : "id name description prompt source source_version cron_expression thread_id scheduled_by_thread_id enabled created_by created_at updated_at next_run_at last_run_at last_run_status run_count";
    return readExportSqlPage(this.ctx.storage.sql, table, fields, kind, cursor, limit);
  }

  async listScheduledPrompts(
    workspaceId: string,
  ): Promise<WorkspaceScheduledPrompt[]> {
    this.assertWorkspaceIdentity(workspaceId);
    const rows = this.sql
      .exec("SELECT * FROM scheduled_prompts ORDER BY created_at DESC")
      .toArray() as unknown as ScheduledPromptRow[];
    return rows.map((row) => this.toPrompt(row));
  }

  async listDeterministicAutomations(
    workspaceId: string,
  ): Promise<WorkspaceDeterministicAutomation[]> {
    this.assertWorkspaceIdentity(workspaceId);
    const rows = this.sql
      .exec("SELECT * FROM deterministic_automations ORDER BY created_at DESC")
      .toArray() as unknown as DeterministicAutomationRow[];
    return rows.map((row) => this.toAutomation(row));
  }

  async listAutomationRuns(
    workspaceId: string,
    input: { limitPerAutomation?: number } = {},
  ): Promise<Record<`${AutomationRunKind}:${string}`, AutomationRunRecord[]>> {
    this.assertWorkspaceIdentity(workspaceId);
    const limitPerAutomation = Math.max(
      1,
      Math.min(20, Math.floor(input.limitPerAutomation ?? 5)),
    );
    const rows = this.sql
      .exec(
        `SELECT *
         FROM automation_runs
         ORDER BY kind ASC, automation_id ASC, started_at DESC, id DESC`,
      )
      .toArray() as unknown as AutomationRunRow[];
    const result: Record<`${AutomationRunKind}:${string}`, AutomationRunRecord[]> = {};
    for (const row of rows) {
      const key = `${row.kind}:${row.automation_id}` as const;
      const existing = result[key] ?? [];
      if (existing.length >= limitPerAutomation) continue;
      existing.push(this.toAutomationRun(row));
      result[key] = existing;
    }
    return result;
  }

  /**
   * Keyset-paginated run history for a single automation, newest first.
   * Pages by (started_at DESC, id DESC) so results are stable as new runs
   * arrive. Returns `nextCursor = null` once the history is exhausted.
   */
  async listAutomationRunsPage(
    workspaceId: string,
    input: {
      kind: AutomationRunKind;
      automationId: string;
      limit?: number;
      cursor?: AutomationRunCursor | null;
    },
  ): Promise<{ runs: AutomationRunRecord[]; nextCursor: AutomationRunCursor | null }> {
    this.assertWorkspaceIdentity(workspaceId);
    const automationId = input.automationId.trim();
    if (!automationId) {
      throw new Error("automationId is required");
    }
    const limit = Math.max(
      1,
      Math.min(
        AUTOMATION_RUNS_PAGE_MAX,
        Math.floor(input.limit ?? AUTOMATION_RUNS_PAGE_SIZE),
      ),
    );
    const cursor = input.cursor ?? null;
    // Fetch one extra row to detect whether another page exists.
    const rows = (
      cursor
        ? this.sql.exec(
            `SELECT * FROM automation_runs
             WHERE kind = ? AND automation_id = ?
               AND (started_at < ? OR (started_at = ? AND id < ?))
             ORDER BY started_at DESC, id DESC
             LIMIT ?`,
            input.kind,
            automationId,
            cursor.startedAt,
            cursor.startedAt,
            cursor.id,
            limit + 1,
          )
        : this.sql.exec(
            `SELECT * FROM automation_runs
             WHERE kind = ? AND automation_id = ?
             ORDER BY started_at DESC, id DESC
             LIMIT ?`,
            input.kind,
            automationId,
            limit + 1,
          )
    ).toArray() as unknown as AutomationRunRow[];

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const runs = pageRows.map((row) => this.toAutomationRun(row));
    const last = pageRows.at(-1);
    const nextCursor =
      hasMore && last ? { startedAt: last.started_at, id: last.id } : null;
    return { runs, nextCursor };
  }

  async getDeterministicAutomationSource(
    workspaceId: string,
    automationId: string,
    sourceVersion?: number | null,
  ): Promise<DeterministicAutomationSourceSnapshot | null> {
    this.assertWorkspaceIdentity(workspaceId);
    const trimmedId = automationId.trim();
    if (!trimmedId) {
      throw new Error("automationId is required");
    }

    if (typeof sourceVersion === "number" && Number.isFinite(sourceVersion)) {
      const rows = this.sql
        .exec(
          `SELECT automation_id, workspace_id, source_version, source, created_by, created_at
           FROM deterministic_automation_versions
           WHERE automation_id = ? AND source_version = ? AND workspace_id = ?`,
          trimmedId,
          Math.floor(sourceVersion),
          workspaceId,
        )
        .toArray() as unknown as DeterministicAutomationVersionRow[];
      const row = rows[0];
      if (!row) return null;
      return {
        automation_id: row.automation_id,
        workspace_id: row.workspace_id,
        source_version: row.source_version,
        source: row.source,
        created_by: row.created_by,
      };
    }

    const row = this.getAutomationRow(trimmedId);
    if (!row) return null;
    return {
      automation_id: row.id,
      workspace_id: workspaceId,
      source_version: row.source_version,
      source: row.source,
      created_by: row.created_by,
    };
  }

  async createScheduledPrompt(
    input: CreateScheduledPromptInput,
  ): Promise<WorkspaceScheduledPrompt> {
    const workspaceId = this.assertWorkspaceIdentity(input.workspaceId);
    const workspace = await this.getWorkspaceInfo(workspaceId);
    const name = this.parseName(input.name);
    const prompt = this.parsePrompt(input.prompt);
    const cronExpression = this.normalizeCronExpression(input.cronExpression);
    const createdBy = input.createdBy?.trim() || "system";
    const scheduledByThreadId = this.parseOptionalThreadId(
      input.scheduledByThreadId,
    );
    const enabled = input.enabled ?? true;
    if (enabled) {
      await this.assertCronWithinBillingLimits(
        workspace,
        cronExpression,
        createdBy,
      );
    }

    const now = Date.now();
    const nextRunAt = enabled ? getNextCronRunAt(cronExpression, now) : null;
    if (enabled && !nextRunAt) {
      throw new Error(
        "Unable to compute next run time for this cron expression",
      );
    }
    const threadId = await this.createInitialThreadForPrompt(
      workspace,
      name,
      prompt,
      createdBy,
    );

    const id = crypto.randomUUID();
    this.sql.exec(
      `INSERT INTO scheduled_prompts
       (id, name, prompt, cron_expression, thread_id, scheduled_by_thread_id, enabled, created_by, created_at, updated_at, next_run_at, last_run_at, last_run_status, last_run_error, run_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0)`,
      id,
      name,
      prompt,
      cronExpression,
      threadId,
      scheduledByThreadId,
      enabled ? 1 : 0,
      createdBy,
      now,
      now,
      nextRunAt,
    );

    await this.scheduleNextAlarm();
    const created = this.getPromptRow(id);
    if (!created) {
      throw new Error("Failed to create scheduled prompt");
    }
    return this.toPrompt(created);
  }

  async createDeterministicAutomation(
    input: CreateDeterministicAutomationInput,
  ): Promise<WorkspaceDeterministicAutomation> {
    const workspaceId = this.assertWorkspaceIdentity(input.workspaceId);
    const workspace = await this.getWorkspaceInfo(workspaceId);
    const name = this.parseName(input.name);
    const description = this.parseDescription(input.description);
    const source = this.parseAutomationSource(input.source);
    await this.assertValidDeterministicAutomationSource(source);
    const cronExpression = this.normalizeCronExpression(input.cronExpression);
    const createdBy = input.createdBy?.trim() || "system";
    const enabled = input.enabled ?? true;
    if (enabled) {
      await this.assertCronWithinBillingLimits(
        workspace,
        cronExpression,
        createdBy,
      );
    }

    const now = Date.now();
    const nextRunAt = enabled ? getNextCronRunAt(cronExpression, now) : null;
    if (enabled && !nextRunAt) {
      throw new Error(
        "Unable to compute next run time for this cron expression",
      );
    }

    const id = crypto.randomUUID();
    const sourceVersion = 1;
    this.sql.exec(
      `INSERT INTO deterministic_automations
       (id, name, description, source, source_version, cron_expression, enabled, created_by, created_at, updated_at, next_run_at, last_run_at, last_run_status, last_run_error, last_instance_id, run_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 0)`,
      id,
      name,
      description,
      source,
      sourceVersion,
      cronExpression,
      enabled ? 1 : 0,
      createdBy,
      now,
      now,
      nextRunAt,
    );
    this.insertAutomationVersion(
      workspaceId,
      id,
      sourceVersion,
      source,
      createdBy,
      now,
    );

    await this.scheduleNextAlarm();
    const created = this.getAutomationRow(id);
    if (!created) {
      throw new Error("Failed to create deterministic automation");
    }
    return this.toAutomation(created);
  }

  async updateScheduledPrompt(
    input: UpdateScheduledPromptInput,
  ): Promise<WorkspaceScheduledPrompt | null> {
    this.assertWorkspaceIdentity(input.workspaceId);
    const existing = this.getPromptRow(input.id);
    if (!existing) return null;

    const workspace = await this.getWorkspaceInfo(input.workspaceId);
    const existingPrompt = this.toPrompt(existing);
    const name =
      input.name !== undefined
        ? this.parseName(input.name)
        : existingPrompt.name;
    const prompt =
      input.prompt !== undefined
        ? this.parsePrompt(input.prompt)
        : existingPrompt.prompt;
    const cronExpression =
      input.cronExpression !== undefined
        ? this.normalizeCronExpression(input.cronExpression)
        : existingPrompt.cron_expression;
    const enabled =
      input.enabled !== undefined ? input.enabled : existingPrompt.enabled;
    if (enabled) {
      await this.assertCronWithinBillingLimits(
        workspace,
        cronExpression,
        existingPrompt.created_by,
        existingPrompt.id,
      );
    }

    const now = Date.now();
    let nextRunAt: number | null;
    if (!enabled) {
      nextRunAt = null;
    } else {
      const cronChanged = cronExpression !== existingPrompt.cron_expression;
      const needsRecompute =
        !existingPrompt.enabled ||
        cronChanged ||
        existingPrompt.next_run_at === null;
      nextRunAt = needsRecompute
        ? getNextCronRunAt(cronExpression, now)
        : existingPrompt.next_run_at;
      if (!nextRunAt) {
        throw new Error(
          "Unable to compute next run time for this cron expression",
        );
      }
    }

    this.sql.exec(
      `UPDATE scheduled_prompts
       SET name = ?, prompt = ?, cron_expression = ?, enabled = ?, updated_at = ?, next_run_at = ?
       WHERE id = ?`,
      name,
      prompt,
      cronExpression,
      enabled ? 1 : 0,
      now,
      nextRunAt,
      existingPrompt.id,
    );

    await this.scheduleNextAlarm();
    const updated = this.getPromptRow(existingPrompt.id);
    return updated ? this.toPrompt(updated) : null;
  }

  async updateDeterministicAutomation(
    input: UpdateDeterministicAutomationInput,
  ): Promise<WorkspaceDeterministicAutomation | null> {
    const workspaceId = this.assertWorkspaceIdentity(input.workspaceId);
    const existing = this.getAutomationRow(input.id);
    if (!existing) return null;

    const workspace = await this.getWorkspaceInfo(workspaceId);
    const existingAutomation = this.toAutomation(existing);
    if (
      input.expectedSourceVersion !== undefined &&
      input.expectedSourceVersion !== existingAutomation.source_version
    ) {
      throw new Error(
        `Automation edit conflict: expected source version ${input.expectedSourceVersion}, ` +
        `found ${existingAutomation.source_version}. Read it again and retry.`,
      );
    }
    const name =
      input.name !== undefined
        ? this.parseName(input.name)
        : existingAutomation.name;
    const description =
      input.description !== undefined
        ? this.parseDescription(input.description)
        : existingAutomation.description;
    const source =
      input.source !== undefined
        ? this.parseAutomationSource(input.source)
        : existingAutomation.source;
    if (input.source !== undefined && source !== existingAutomation.source) {
      await this.assertValidDeterministicAutomationSource(source);
    }
    const cronExpression =
      input.cronExpression !== undefined
        ? this.normalizeCronExpression(input.cronExpression)
        : existingAutomation.cron_expression;
    const enabled =
      input.enabled !== undefined ? input.enabled : existingAutomation.enabled;
    if (enabled) {
      await this.assertCronWithinBillingLimits(
        workspace,
        cronExpression,
        existingAutomation.created_by,
        existingAutomation.id,
      );
    }

    const now = Date.now();
    const sourceChanged = source !== existingAutomation.source;
    const sourceVersion = sourceChanged
      ? existingAutomation.source_version + 1
      : existingAutomation.source_version;
    let nextRunAt: number | null;
    if (!enabled) {
      nextRunAt = null;
    } else {
      const cronChanged =
        cronExpression !== existingAutomation.cron_expression;
      const needsRecompute =
        !existingAutomation.enabled ||
        cronChanged ||
        existingAutomation.next_run_at === null;
      nextRunAt = needsRecompute
        ? getNextCronRunAt(cronExpression, now)
        : existingAutomation.next_run_at;
      if (!nextRunAt) {
        throw new Error(
          "Unable to compute next run time for this cron expression",
        );
      }
    }

    const updateResult = input.expectedSourceVersion === undefined
      ? this.sql.exec(
          `UPDATE deterministic_automations
           SET name = ?, description = ?, source = ?, source_version = ?, cron_expression = ?, enabled = ?, updated_at = ?, next_run_at = ?
           WHERE id = ?`,
          name,
          description,
          source,
          sourceVersion,
          cronExpression,
          enabled ? 1 : 0,
          now,
          nextRunAt,
          existingAutomation.id,
        )
      : this.sql.exec(
          `UPDATE deterministic_automations
           SET name = ?, description = ?, source = ?, source_version = ?, cron_expression = ?, enabled = ?, updated_at = ?, next_run_at = ?
           WHERE id = ? AND source_version = ?`,
          name,
          description,
          source,
          sourceVersion,
          cronExpression,
          enabled ? 1 : 0,
          now,
          nextRunAt,
          existingAutomation.id,
          input.expectedSourceVersion,
        );
    if (updateResult.rowsWritten === 0 && input.expectedSourceVersion !== undefined) {
      throw new Error(
        `Automation edit conflict: source version ${input.expectedSourceVersion} changed while the edit was running. ` +
        "Read it again and retry.",
      );
    }
    if (sourceChanged) {
      this.insertAutomationVersion(
        workspaceId,
        existingAutomation.id,
        sourceVersion,
        source,
        existingAutomation.created_by,
        now,
      );
    }

    await this.scheduleNextAlarm();
    const updated = this.getAutomationRow(existingAutomation.id);
    return updated ? this.toAutomation(updated) : null;
  }

  async deleteScheduledPrompt(
    workspaceId: string,
    id: string,
  ): Promise<boolean> {
    this.assertWorkspaceIdentity(workspaceId);
    const existing = this.getPromptRow(id);
    if (!existing) return false;
    this.sql.exec("DELETE FROM scheduled_prompts WHERE id = ?", id);
    this.sql.exec(
      "DELETE FROM automation_runs WHERE kind = 'scheduled_prompt' AND automation_id = ?",
      id,
    );
    await this.scheduleNextAlarm();
    return true;
  }

  async deleteDeterministicAutomation(
    workspaceId: string,
    id: string,
  ): Promise<boolean> {
    this.assertWorkspaceIdentity(workspaceId);
    const existing = this.getAutomationRow(id);
    if (!existing) return false;
    this.sql.exec("DELETE FROM deterministic_automations WHERE id = ?", id);
    this.sql.exec(
      "DELETE FROM automation_runs WHERE kind = 'deterministic_automation' AND automation_id = ?",
      id,
    );
    await this.scheduleNextAlarm();
    return true;
  }

  /**
   * Explicit workspace teardown only. Runtime/dispatch failures must never call
   * this method: `enabled` records owner intent and may only be cleared by an
   * owner edit or an explicit workspace archive/delete path.
   */
  async disableAllScheduledPrompts(
    workspaceId: string,
    reason = "disabled",
  ): Promise<void> {
    this.assertWorkspaceIdentity(workspaceId);
    const now = Date.now();
    this.sql.exec(
      `UPDATE scheduled_prompts
       SET enabled = 0, next_run_at = NULL, updated_at = ?, last_run_error = ?
       WHERE enabled = 1`,
      now,
      reason,
    );
    this.sql.exec(
      `UPDATE deterministic_automations
       SET enabled = 0, next_run_at = NULL, updated_at = ?, last_run_error = ?
       WHERE enabled = 1`,
      now,
      reason,
    );
    await this.ctx.storage.deleteAlarm();
  }

  async runScheduledPromptNow(
    workspaceId: string,
    id: string,
  ): Promise<RunScheduledPromptNowResult | null> {
    this.assertWorkspaceIdentity(workspaceId);
    const existingRow = this.getPromptRow(id);
    if (!existingRow) return null;
    const existing = this.toPrompt(existingRow);
    const workspace = await this.getWorkspaceInfo(workspaceId);
    const limits = await this.getWorkspaceBillingLimits(workspace);
    const runStartedAt = Date.now();
    const runId = crypto.randomUUID();
    const dispatch = await this.dispatchPrompt(
      existing,
      workspace,
      runStartedAt,
      "manual",
      runId,
    );
    if (!dispatch.accepted) {
      this.updateAutomationRunById({
        id: runId,
        kind: "scheduled_prompt",
        automationId: existing.id,
        status: dispatch.status,
        message: dispatch.error ?? null,
      });
    }

    const scheduleDisableReason = existing.enabled
      ? this.getRuntimeBillingViolation(
          "scheduled_prompt",
          existing.id,
          existing.cron_expression,
          existing.created_by,
          limits,
        )
      : null;
    let nextRunAt = existing.next_run_at;
    if (
      existing.enabled &&
      !scheduleDisableReason &&
      (!nextRunAt || nextRunAt <= runStartedAt)
    ) {
      nextRunAt = getNextCronRunAt(existing.cron_expression, runStartedAt);
    }
    const enabledAfterRun = existing.enabled;
    const billingDisabledMessage = scheduleDisableReason
      ? this.formatScheduleBlockedByBillingMessage(scheduleDisableReason)
      : null;
    if (existing.enabled && scheduleDisableReason) {
      nextRunAt = getNextCronRunAt(
        existing.cron_expression,
        runStartedAt + BILLING_BLOCK_RECHECK_MS,
      );
    }

    this.sql.exec(
      `UPDATE scheduled_prompts
       SET thread_id = ?, updated_at = ?, enabled = ?, next_run_at = ?, last_run_at = ?, last_run_id = ?, last_run_status = ?, last_run_error = ?, run_count = run_count + 1
       WHERE id = ?`,
      dispatch.threadId,
      Date.now(),
      enabledAfterRun ? 1 : 0,
      enabledAfterRun ? nextRunAt : null,
      runStartedAt,
      runId,
      billingDisabledMessage ? "error" : dispatch.status,
      billingDisabledMessage ?? dispatch.error ?? null,
      existing.id,
    );

    await this.scheduleNextAlarm();
    const updated = this.getPromptRow(existing.id);
    if (!updated) return null;
    return {
      prompt: this.toPrompt(updated),
      dispatch: {
        status: dispatch.status,
        thread_id: dispatch.threadId,
        error: dispatch.error,
      },
    };
  }

  async runDeterministicAutomationNow(
    workspaceId: string,
    id: string,
  ): Promise<RunDeterministicAutomationNowResult | null> {
    this.assertWorkspaceIdentity(workspaceId);
    const existingRow = this.getAutomationRow(id);
    if (!existingRow) return null;
    const existing = this.toAutomation(existingRow);
    const workspace = await this.getWorkspaceInfo(workspaceId);
    const limits = await this.getWorkspaceBillingLimits(workspace);
    const runStartedAt = Date.now();

    const scheduleDisableReason = existing.enabled
      ? this.getRuntimeBillingViolation(
          "deterministic_automation",
          existing.id,
          existing.cron_expression,
          existing.created_by,
          limits,
        )
      : null;
    let nextRunAt = existing.next_run_at;
    if (
      existing.enabled &&
      !scheduleDisableReason &&
      (!nextRunAt || nextRunAt <= runStartedAt)
    ) {
      nextRunAt = getNextCronRunAt(existing.cron_expression, runStartedAt);
    }
    const enabledAfterRun = existing.enabled;
    const billingDisabledMessage = scheduleDisableReason
      ? this.formatScheduleBlockedByBillingMessage(scheduleDisableReason)
      : null;
    if (existing.enabled && scheduleDisableReason) {
      nextRunAt = getNextCronRunAt(
        existing.cron_expression,
        runStartedAt + BILLING_BLOCK_RECHECK_MS,
      );
    }

    let dispatch: DeterministicAutomationDispatchResult;
    if (!this.env.DETERMINISTIC_AUTOMATION_WORKFLOWS) {
      dispatch = {
        status: "error",
        error: "Deterministic automation workflow binding is not configured",
      };
      this.insertAutomationRun({
        id: crypto.randomUUID(),
        kind: "deterministic_automation",
        automationId: existing.id,
        trigger: "manual",
        status: "error",
        startedAt: runStartedAt,
        completedAt: Date.now(),
        message: dispatch.error,
      });
      this.sql.exec(
        `UPDATE deterministic_automations
         SET updated_at = ?, enabled = ?, next_run_at = ?, last_run_at = ?, last_run_status = ?, last_run_error = ?, last_instance_id = ?, run_count = run_count + 1
         WHERE id = ?`,
        Date.now(),
        enabledAfterRun ? 1 : 0,
        enabledAfterRun ? nextRunAt : null,
        runStartedAt,
        dispatch.status,
        billingDisabledMessage ?? dispatch.error ?? null,
        null,
        existing.id,
      );
    } else {
      const instanceId = crypto.randomUUID();
      this.insertAutomationRun({
        id: crypto.randomUUID(),
        kind: "deterministic_automation",
        automationId: existing.id,
        trigger: "manual",
        status: "started",
        startedAt: runStartedAt,
        instanceId,
      });
      this.sql.exec(
        `UPDATE deterministic_automations
         SET updated_at = ?, enabled = ?, next_run_at = ?, last_run_at = ?, last_run_status = ?, last_run_error = ?, last_instance_id = ?, run_count = run_count + 1
         WHERE id = ?`,
        Date.now(),
        enabledAfterRun ? 1 : 0,
        enabledAfterRun ? nextRunAt : null,
        runStartedAt,
        billingDisabledMessage ? "error" : "started",
        billingDisabledMessage,
        instanceId,
        existing.id,
      );
      dispatch = await this.dispatchDeterministicAutomation(
        existing,
        workspace,
        runStartedAt,
        "manual",
        instanceId,
      );
      if (dispatch.status === "error") {
        this.updateDeterministicRunByInstance({
          automationId: existing.id,
          instanceId,
          status: "error",
          message: dispatch.error ?? "Workflow start failed",
        });
        if (billingDisabledMessage) {
          this.sql.exec(
            `UPDATE deterministic_automations
             SET updated_at = ?, last_instance_id = NULL
             WHERE id = ? AND last_instance_id = ?`,
            Date.now(),
            existing.id,
            instanceId,
          );
        } else {
          this.sql.exec(
            `UPDATE deterministic_automations
             SET updated_at = ?, last_run_status = ?, last_run_error = ?, last_instance_id = NULL
             WHERE id = ? AND last_instance_id = ? AND last_run_status = 'started'`,
            Date.now(),
            dispatch.status,
            dispatch.error ?? "Workflow start failed",
            existing.id,
            instanceId,
          );
        }
      }
    }

    await this.scheduleNextAlarm();
    const updated = this.getAutomationRow(existing.id);
    if (!updated) return null;
    return {
      automation: this.toAutomation(updated),
      dispatch: {
        status: dispatch.status,
        instance_id: dispatch.instanceId,
        error: dispatch.error,
      },
    };
  }

  /**
   * The outcome a direct runtime thread's scheduled run reports
   * (report_automation_outcome), kept on the thread's run in progress until
   * its run.completed / run.failed webhook finishes it (finishScheduledRun).
   */
  async reportScheduledRunOutcome(input: ReportScheduledRunOutcomeInput): Promise<{ status: ScheduledRunOutcomeStatus; text: string }> {
    this.assertWorkspaceIdentity(input.workspaceId);
    if (!["success", "failed", "partial", "needs_attention"].includes(input.status)) {
      throw new Error("status must be one of success, failed, partial, needs_attention");
    }
    const summary = typeof input.summary === "string" ? input.summary.trim() : "";
    if (!summary) throw new Error("Automation outcome summary is required");
    const run = (this.sql
      .exec(
        `SELECT * FROM automation_runs
         WHERE kind = 'scheduled_prompt' AND thread_id = ? AND status = 'started'
         ORDER BY started_at DESC, id DESC LIMIT 1`,
        input.threadId,
      )
      .toArray() as unknown as AutomationRunRow[])[0];
    if (!run) throw new Error("No scheduled automation run is active");
    if (run.reported_status) throw new Error("Automation outcome was already reported for this run");
    this.sql.exec(
      "UPDATE automation_runs SET reported_status = ?, reported_summary = ? WHERE id = ?",
      input.status,
      summary,
      run.id,
    );
    return { status: input.status, text: `Automation outcome recorded: ${input.status}` };
  }

  /**
   * Finish a direct runtime thread's scheduled run from its run.completed /
   * run.failed webhook, as ChatThreadDO finishes one at its turn's end:
   * success only when the run reported success. False when `runId` is no
   * scheduled run in progress (another message's run on the thread).
   */
  async finishScheduledRun(input: FinishScheduledRunInput): Promise<boolean> {
    this.assertWorkspaceIdentity(input.workspaceId);
    const run = (this.sql
      .exec(
        "SELECT * FROM automation_runs WHERE id = ? AND kind = 'scheduled_prompt' AND status = 'started'",
        input.runId,
      )
      .toArray() as unknown as AutomationRunRow[])[0];
    if (!run || (input.threadId !== undefined && input.threadId !== run.thread_id)) return false;
    const reported = run.reported_status && run.reported_summary
      ? { status: run.reported_status, summary: run.reported_summary }
      : null;
    const failure = input.error?.trim() || null;
    const status = !failure && reported?.status === "success" ? "success" : "error";
    const message = failure
      ? failure
      : reported
        ? reported.status === "success" ? reported.summary : `[${reported.status}] ${reported.summary}`
        : "Automation completed without explicitly reporting an outcome";
    return await this.recordScheduledPromptRunResult({
      workspaceId: input.workspaceId,
      promptId: run.automation_id,
      runId: run.id,
      status,
      message,
      completedAt: input.completedAt ?? Date.now(),
    });
  }

  async recordScheduledPromptRunResult(
    input: RecordScheduledPromptRunResultInput,
  ): Promise<boolean> {
    this.assertWorkspaceIdentity(input.workspaceId);
    const promptId = input.promptId.trim();
    const runId = input.runId.trim();
    if (!promptId) {
      throw new Error("promptId is required");
    }
    if (!runId) {
      throw new Error("runId is required");
    }
    if (
      input.status !== "success" &&
      input.status !== "error" &&
      input.status !== "question" &&
      input.status !== "busy"
    ) {
      throw new Error("status must be success, error, question, or busy");
    }

    const message = input.message?.trim() || null;
    const runUpdated = this.updateAutomationRunById({
      id: runId,
      kind: "scheduled_prompt",
      automationId: promptId,
      status: input.status,
      message,
      completedAt:
        input.completedAt === undefined && input.status === "question"
          ? null
          : input.completedAt,
    });
    if (!runUpdated) return false;
    const runRow = this.getAutomationRunRow("scheduled_prompt", promptId, runId);
    if (!runRow) return true;

    const now = Date.now();
    const currentPrompt = this.getPromptRow(promptId);
    const preserveBillingDisabledSummary =
      input.status === "success" &&
      currentPrompt?.last_run_status === "error" &&
      this.isScheduleBlockedByBillingMessage(currentPrompt.last_run_error);
    if (preserveBillingDisabledSummary) {
      this.sql.exec(
        `UPDATE scheduled_prompts
         SET updated_at = ?
         WHERE id = ?
           AND (
             last_run_id = ?
             OR (last_run_id IS NULL AND last_run_at = ?)
           )`,
        now,
        promptId,
        runId,
        runRow.started_at,
      );
      return true;
    }

    this.sql.exec(
      `UPDATE scheduled_prompts
       SET updated_at = ?, last_run_status = ?, last_run_error = ?
       WHERE id = ?
         AND (
           last_run_id = ?
           OR (last_run_id IS NULL AND last_run_at = ?)
         )`,
      now,
      input.status,
      input.status === "error" || input.status === "busy" ? message : null,
      promptId,
      runId,
      runRow.started_at,
    );
    return true;
  }

  async recordDeterministicAutomationRunResult(
    input: RecordDeterministicAutomationRunResultInput,
  ): Promise<boolean> {
    this.assertWorkspaceIdentity(input.workspaceId);
    const automationId = input.automationId.trim();
    const instanceId = input.instanceId.trim();
    if (!automationId) {
      throw new Error("automationId is required");
    }
    if (!instanceId) {
      throw new Error("instanceId is required");
    }
    if (input.status !== "success" && input.status !== "error") {
      throw new Error("status must be success or error");
    }

    const runUpdated = this.updateDeterministicRunByInstance({
      automationId,
      instanceId,
      status: input.status,
      message: input.status === "error" ? input.error ?? "Workflow failed" : null,
    });

    const now = Date.now();
    const currentAutomation = this.getAutomationRow(automationId);
    const preserveBillingDisabledSummary =
      input.status === "success" &&
      currentAutomation?.last_run_status === "error" &&
      this.isScheduleBlockedByBillingMessage(
        currentAutomation.last_run_error,
      );

    if (preserveBillingDisabledSummary) {
      this.sql.exec(
        `UPDATE deterministic_automations
         SET updated_at = ?
         WHERE id = ? AND last_instance_id = ?`,
        now,
        automationId,
        instanceId,
      );
    } else {
      this.sql.exec(
        `UPDATE deterministic_automations
         SET updated_at = ?, last_run_status = ?, last_run_error = ?
         WHERE id = ? AND last_instance_id = ?`,
        now,
        input.status,
        input.status === "error" ? input.error ?? "Workflow failed" : null,
        automationId,
        instanceId,
      );
    }

    return runUpdated;
  }

  async runDueAutomationsForTest(workspaceId: string): Promise<void> {
    this.assertWorkspaceIdentity(workspaceId);
    await this.alarm();
  }

  /**
   * Whether any scheduled prompt or deterministic automation is actually due as
   * of `now`. Used so a spurious early alarm (or race after another writer
   * advanced next_run_at) does not record a failed run before its due time.
   */
  private hasDueScheduledWork(now: number): boolean {
    const row = this.sql
      .exec(
        `SELECT
           (SELECT COUNT(*) FROM scheduled_prompts
             WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?)
         + (SELECT COUNT(*) FROM deterministic_automations
             WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?) AS due_count`,
        now,
        now,
      )
      .toArray()[0] as { due_count: number } | undefined;
    return (row?.due_count ?? 0) > 0;
  }

  /**
   * Record one failed attempt for every currently-due job while preserving the
   * owner's enabled state. Advancing each cron is essential: leaving a due
   * `next_run_at` behind would re-arm the DO alarm every second and turn one
   * transient WorkspaceDO lookup failure into a hot loop.
   */
  private async recordDueWorkspaceUnavailable(
    now: number,
    message = "workspace_unavailable",
  ): Promise<void> {
    const duePrompts = this.sql
      .exec(
        `SELECT * FROM scheduled_prompts
         WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC
         LIMIT ?`,
        now,
        MAX_DUE_JOBS_PER_ALARM,
      )
      .toArray() as unknown as ScheduledPromptRow[];
    for (const row of duePrompts) {
      const runId = crypto.randomUUID();
      const scheduledFor = row.next_run_at ?? now;
      const nextRunAt = getNextCronRunAt(row.cron_expression, now);
      this.insertAutomationRun({
        id: runId,
        kind: "scheduled_prompt",
        automationId: row.id,
        trigger: "schedule",
        status: "error",
        startedAt: scheduledFor,
        completedAt: now,
        message,
        threadId: row.thread_id,
      });
      this.sql.exec(
        `UPDATE scheduled_prompts
         SET updated_at = ?, next_run_at = ?, last_run_at = ?, last_run_id = ?,
             last_run_status = 'error', last_run_error = ?, run_count = run_count + 1
         WHERE id = ? AND enabled = 1`,
        now,
        nextRunAt,
        now,
        runId,
        message,
        row.id,
      );
    }

    const dueAutomations = this.sql
      .exec(
        `SELECT * FROM deterministic_automations
         WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC
         LIMIT ?`,
        now,
        MAX_DUE_JOBS_PER_ALARM,
      )
      .toArray() as unknown as DeterministicAutomationRow[];
    for (const row of dueAutomations) {
      const scheduledFor = row.next_run_at ?? now;
      const nextRunAt = getNextCronRunAt(row.cron_expression, now);
      this.insertAutomationRun({
        id: crypto.randomUUID(),
        kind: "deterministic_automation",
        automationId: row.id,
        trigger: "schedule",
        status: "error",
        startedAt: scheduledFor,
        completedAt: now,
        message,
      });
      this.sql.exec(
        `UPDATE deterministic_automations
         SET updated_at = ?, next_run_at = ?, last_run_at = ?, last_run_status = 'error',
             last_run_error = ?, last_instance_id = NULL, run_count = run_count + 1
         WHERE id = ? AND enabled = 1`,
        now,
        nextRunAt,
        now,
        message,
        row.id,
      );
    }

    await this.scheduleNextAlarm();
  }

  async alarm(): Promise<void> {
    const workspaceId = this.getStoredWorkspaceId();
    if (!workspaceId) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    const now = Date.now();
    // Only a wake with actually-due work should record a failed attempt;
    // a spurious early alarm must not change future schedules.
    const hasDueWork = this.hasDueScheduledWork(now);

    let workspace: WorkspaceInfo;
    try {
      workspace = await this.getWorkspaceInfo(workspaceId);
    } catch (error) {
      console.warn("[WorkspaceCronDO] workspace unavailable", {
        workspaceId,
        hasDueWork,
        error: error instanceof Error ? error.message : String(error),
      });
      if (hasDueWork) {
        await this.recordDueWorkspaceUnavailable(now);
        return;
      }
      // Nothing due yet: re-arm so the real run time gets its own attempt.
      await this.scheduleNextAlarm();
      return;
    }

    if (!hasDueWork) {
      // Spurious/early wake: nothing is due. Re-arm for the next real run.
      await this.scheduleNextAlarm();
      return;
    }

    // Whatever the due work does, the alarm is re-armed. A throw used to
    // escape alarm(): once the platform's retries ran out the alarm was
    // gone for good, since nothing re-arms a WorkspaceCronDO but its own alarm.
    try {
      await this.runDueWork(workspace, now);
    } finally {
      await this.scheduleNextAlarm();
    }
  }

  /** Run every due scheduled prompt and deterministic automation; one row's failure is recorded on that row only. */
  private async runDueWork(workspace: WorkspaceInfo, now: number): Promise<void> {
    let limits: BillingPlanLimits;
    try {
      limits = await this.getWorkspaceBillingLimits(workspace);
    } catch (error) {
      // The org's plan is unreadable (an OrgDO call failed): like an
      // unavailable workspace, the due rows record a failed attempt and
      // advance, so the alarm neither spins nor dies.
      console.warn("[WorkspaceCronDO] billing limits unavailable", {
        workspaceId: workspace.id,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.recordDueWorkspaceUnavailable(now, "billing_limits_unavailable");
      return;
    }
    const dueRows = this.sql
      .exec(
        `SELECT * FROM scheduled_prompts
         WHERE enabled = 1
           AND next_run_at IS NOT NULL
           AND next_run_at <= ?
         ORDER BY next_run_at ASC
         LIMIT ?`,
        now,
        MAX_DUE_JOBS_PER_ALARM,
      )
      .toArray() as unknown as ScheduledPromptRow[];

    for (const row of dueRows) {
      const prompt = this.toPrompt(row);
      const runStartedAt = Date.now();
      const scheduledFor = prompt.next_run_at ?? runStartedAt;
      const runId = await scheduledPromptRunId(prompt.id, scheduledFor);
      try {
        await this.runDueScheduledPrompt(prompt, workspace, limits, { runId, runStartedAt, scheduledFor });
      } catch (error) {
        this.recordScheduledPromptRunFailure(prompt, { runId, runStartedAt, scheduledFor }, error);
      }
    }

    const dueAutomationRows = this.sql
      .exec(
        `SELECT * FROM deterministic_automations
         WHERE enabled = 1
           AND next_run_at IS NOT NULL
           AND next_run_at <= ?
         ORDER BY next_run_at ASC
         LIMIT ?`,
        now,
        MAX_DUE_JOBS_PER_ALARM,
      )
      .toArray() as unknown as DeterministicAutomationRow[];

    for (const row of dueAutomationRows) {
      const automation = this.toAutomation(row);
      try {
        await this.runDueDeterministicAutomation(automation, workspace, limits);
      } catch (error) {
        console.error("[WorkspaceCronDO] deterministic automation run failed", {
          automationId: automation.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private async runDueScheduledPrompt(
    prompt: WorkspaceScheduledPrompt,
    workspace: WorkspaceInfo,
    limits: BillingPlanLimits,
    run: { runId: string; runStartedAt: number; scheduledFor: number },
  ): Promise<void> {
    const { runId, runStartedAt, scheduledFor } = run;
    const billingViolation = this.getRuntimeBillingViolation(
      "scheduled_prompt",
      prompt.id,
      prompt.cron_expression,
      prompt.created_by,
      limits,
    );
    if (billingViolation) {
      const errorMessage = `Blocked by billing plan: ${billingViolation}`;
      const nextRunAt = getNextCronRunAt(
        prompt.cron_expression,
        runStartedAt + BILLING_BLOCK_RECHECK_MS,
      );
      this.insertAutomationRun({
        id: runId,
        kind: "scheduled_prompt",
        automationId: prompt.id,
        trigger: "schedule",
        status: "error",
        startedAt: scheduledFor,
        completedAt: Date.now(),
        message: errorMessage,
      });
      this.sql.exec(
        `UPDATE scheduled_prompts
         SET updated_at = ?, next_run_at = ?, last_run_at = ?, last_run_id = ?, last_run_status = ?, last_run_error = ?, run_count = run_count + 1
         WHERE id = ?`,
        Date.now(),
        nextRunAt,
        runStartedAt,
        runId,
        "error",
        errorMessage,
        prompt.id,
      );
      return;
    }

    // Advance first: the schedule moves to its next slot, and the row shows
    // this run as started, before anything that can fail or take long. The
    // slot can then never be dispatched twice: a re-run of this alarm (a
    // retry after a crash, an overlapping wake) finds the row not due. The
    // deterministic automations below have always worked this way.
    const nextRunAt = getNextCronRunAt(prompt.cron_expression, runStartedAt);
    const enabledAfterRun = Boolean(nextRunAt);
    this.sql.exec(
      `UPDATE scheduled_prompts
       SET updated_at = ?, enabled = ?, next_run_at = ?, last_run_at = ?, last_run_id = ?, last_run_status = 'started', last_run_error = ?, run_count = run_count + 1
       WHERE id = ?`,
      Date.now(),
      enabledAfterRun ? 1 : 0,
      nextRunAt,
      runStartedAt,
      runId,
      !enabledAfterRun ? "No future run found" : null,
      prompt.id,
    );

    const dispatch = await this.dispatchPrompt(
      prompt,
      workspace,
      scheduledFor,
      "schedule",
      runId,
    );
    if (!dispatch.accepted) {
      this.updateAutomationRunById({
        id: runId,
        kind: "scheduled_prompt",
        automationId: prompt.id,
        status: dispatch.status,
        message: dispatch.error ?? null,
      });
    }
    // Settle this run only: a manual run that interleaved owns the row now.
    this.sql.exec(
      `UPDATE scheduled_prompts
       SET thread_id = ?, updated_at = ?, last_run_status = ?, last_run_error = ?
       WHERE id = ? AND last_run_id = ?`,
      dispatch.threadId,
      Date.now(),
      dispatch.status,
      dispatch.error ?? (!enabledAfterRun ? "No future run found" : null),
      prompt.id,
      runId,
    );
  }

  /**
   * A due prompt whose run threw (an OrgDO call, typically): the attempt is
   * recorded as an error and the schedule advances like any other finished
   * run, so the other due rows and the alarm are unaffected.
   */
  private recordScheduledPromptRunFailure(
    prompt: WorkspaceScheduledPrompt,
    run: { runId: string; runStartedAt: number; scheduledFor: number },
    error: unknown,
  ): void {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[WorkspaceCronDO] scheduled prompt run failed", { promptId: prompt.id, runId: run.runId, error: message });
    const recorded = this.updateAutomationRunById({
      id: run.runId,
      kind: "scheduled_prompt",
      automationId: prompt.id,
      status: "error",
      message,
    });
    if (!recorded) {
      this.insertAutomationRun({
        id: run.runId,
        kind: "scheduled_prompt",
        automationId: prompt.id,
        trigger: "schedule",
        status: "error",
        startedAt: run.scheduledFor,
        completedAt: Date.now(),
        message,
      });
    }
    // The row normally advanced (and took this run id) before the throw; then
    // only its outcome is missing. A throw before the advance advances it here.
    const settled = this.sql.exec(
      `UPDATE scheduled_prompts
       SET updated_at = ?, last_run_status = 'error', last_run_error = ?
       WHERE id = ? AND last_run_id = ?`,
      Date.now(),
      message,
      prompt.id,
      run.runId,
    );
    if (settled.rowsWritten > 0) return;
    const nextRunAt = getNextCronRunAt(prompt.cron_expression, run.runStartedAt);
    this.sql.exec(
      `UPDATE scheduled_prompts
       SET updated_at = ?, enabled = ?, next_run_at = ?, last_run_at = ?, last_run_id = ?, last_run_status = 'error', last_run_error = ?, run_count = run_count + 1
       WHERE id = ?`,
      Date.now(),
      nextRunAt ? 1 : 0,
      nextRunAt,
      run.runStartedAt,
      run.runId,
      message,
      prompt.id,
    );
  }

  private async runDueDeterministicAutomation(
    automation: WorkspaceDeterministicAutomation,
    workspace: WorkspaceInfo,
    limits: BillingPlanLimits,
  ): Promise<void> {
    const runStartedAt = Date.now();
    const scheduledFor = automation.next_run_at ?? runStartedAt;
    const billingViolation = this.getRuntimeBillingViolation(
      "deterministic_automation",
      automation.id,
      automation.cron_expression,
      automation.created_by,
      limits,
    );

    if (billingViolation) {
      const errorMessage = `Blocked by billing plan: ${billingViolation}`;
      const nextRunAt = getNextCronRunAt(
        automation.cron_expression,
        runStartedAt + BILLING_BLOCK_RECHECK_MS,
      );
      this.insertAutomationRun({
        id: crypto.randomUUID(),
        kind: "deterministic_automation",
        automationId: automation.id,
        trigger: "schedule",
        status: "error",
        startedAt: scheduledFor,
        completedAt: Date.now(),
        message: errorMessage,
      });
      this.sql.exec(
        `UPDATE deterministic_automations
         SET updated_at = ?, next_run_at = ?, last_run_at = ?, last_run_status = ?, last_run_error = ?, last_instance_id = NULL, run_count = run_count + 1
         WHERE id = ?`,
        Date.now(),
        nextRunAt,
        runStartedAt,
        "error",
        errorMessage,
        automation.id,
      );
      return;
    }

    const nextRunAt = getNextCronRunAt(
      automation.cron_expression,
      runStartedAt,
    );
    const enabledAfterRun = Boolean(nextRunAt);

    if (!this.env.DETERMINISTIC_AUTOMATION_WORKFLOWS) {
      this.insertAutomationRun({
        id: crypto.randomUUID(),
        kind: "deterministic_automation",
        automationId: automation.id,
        trigger: "schedule",
        status: "error",
        startedAt: scheduledFor,
        completedAt: Date.now(),
        message:
          "Deterministic automation workflow binding is not configured",
      });
      this.sql.exec(
        `UPDATE deterministic_automations
         SET updated_at = ?, enabled = ?, next_run_at = ?, last_run_at = ?, last_run_status = ?, last_run_error = ?, last_instance_id = ?, run_count = run_count + 1
         WHERE id = ?`,
        Date.now(),
        enabledAfterRun ? 1 : 0,
        nextRunAt,
        runStartedAt,
        "error",
        "Deterministic automation workflow binding is not configured",
        null,
        automation.id,
      );
    } else {
      const instanceId = crypto.randomUUID();
      this.insertAutomationRun({
        id: crypto.randomUUID(),
        kind: "deterministic_automation",
        automationId: automation.id,
        trigger: "schedule",
        status: "started",
        startedAt: scheduledFor,
        message: !enabledAfterRun ? "No future run found" : null,
        instanceId,
      });
      this.sql.exec(
        `UPDATE deterministic_automations
         SET updated_at = ?, enabled = ?, next_run_at = ?, last_run_at = ?, last_run_status = ?, last_run_error = ?, last_instance_id = ?, run_count = run_count + 1
         WHERE id = ?`,
        Date.now(),
        enabledAfterRun ? 1 : 0,
        nextRunAt,
        runStartedAt,
        "started",
        !enabledAfterRun ? "No future run found" : null,
        instanceId,
        automation.id,
      );
      // A throw here (an OrgDO or Workflows call) leaves the run "started"
      // for good unless it is recorded like a refused start.
      const dispatch = await this.dispatchDeterministicAutomation(
        automation,
        workspace,
        scheduledFor,
        "schedule",
        instanceId,
      ).catch((error: unknown): DeterministicAutomationDispatchResult => ({
        status: "error",
        error: error instanceof Error ? error.message : String(error),
      }));
      if (dispatch.status === "error") {
        this.updateDeterministicRunByInstance({
          automationId: automation.id,
          instanceId,
          status: "error",
          message: dispatch.error ?? "Workflow start failed",
        });
        this.sql.exec(
          `UPDATE deterministic_automations
           SET updated_at = ?, last_run_status = ?, last_run_error = ?, last_instance_id = NULL
           WHERE id = ? AND last_instance_id = ? AND last_run_status = 'started'`,
          Date.now(),
          dispatch.status,
          dispatch.error ?? "Workflow start failed",
          automation.id,
          instanceId,
        );
      }
    }
  }
}
