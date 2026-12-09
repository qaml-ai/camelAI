import type { Organization } from "../../../../../src/types";
import {
  camelCodeAllowanceSnapshot,
  type CamelCodeAllowanceSnapshot,
  type CamelCodeAllowanceRecovery,
} from "../../../../../src/lib/camel-code-allowance";
import { utcDayKey } from "../../../../../src/lib/capability-allowances";

const DAY_MS = 24 * 60 * 60 * 1000;

interface CamelCodeAllowanceContext {
  sql: SqlStorage;
  org(): Organization;
  transactionSync<T>(callback: () => T): T;
}

export interface CamelCodeDailyAllowanceInput {
  /** Internal, already-read org snapshot from turn preparation. */
  orgInfo?: Organization | null;
  userId?: string;
  workspaceId?: string;
  observe?: boolean;
  nowMs?: number;
}

export interface CamelCodeAllowanceState {
  org: Organization;
  exempt: boolean;
  recovery: CamelCodeAllowanceRecovery;
}

export interface ReserveCamelCodeDailyMessageInput extends CamelCodeDailyAllowanceInput {
  threadId: string;
  clientMessageId: string;
}

export interface CamelCodeDailyMessageReservation extends CamelCodeAllowanceSnapshot {
  allowed: boolean;
  alreadyCounted: boolean;
  wouldBlock: boolean;
  /** Identifies this in-flight attempt; all attempts share one message count. */
  reservationId: string | null;
}

export interface SettleCamelCodeDailyMessageInput {
  threadId: string;
  clientMessageId: string;
  reservationId: string | null;
  accepted: boolean;
  nowMs?: number;
}

export interface ClaimCamelCodeLimitNoticeInput {
  kind: string;
  workspaceId: string;
  messageId: string;
  nowMs?: number;
}

interface ReceiptRow extends Record<string, SqlStorageValue> {
  reservation_id: string;
  day_key: string;
  accepted: number;
}

/** OrgDO owns this counter; every admission and receipt change is synchronous. */
export class OrgCamelCodeAllowance {
  constructor(private readonly context: CamelCodeAllowanceContext) {}

  static ensureSchema(sql: SqlStorage): void {
    sql.exec(`CREATE TABLE IF NOT EXISTS camel_code_daily_usage (
      day_key TEXT PRIMARY KEY,
      used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0)
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS camel_code_message_receipts (
      thread_id TEXT NOT NULL,
      client_message_id TEXT NOT NULL,
      reservation_id TEXT NOT NULL UNIQUE,
      day_key TEXT NOT NULL,
      accepted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (thread_id, client_message_id)
    )`);
    sql.exec(`CREATE INDEX IF NOT EXISTS idx_camel_code_message_receipts_day
      ON camel_code_message_receipts(day_key)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS camel_code_message_attempts (
      reservation_id TEXT PRIMARY KEY,
      receipt_id TEXT NOT NULL,
      day_key TEXT NOT NULL
    )`);
    sql.exec(`CREATE INDEX IF NOT EXISTS idx_camel_code_message_attempts_receipt
      ON camel_code_message_attempts(receipt_id)`);
    sql.exec(`CREATE INDEX IF NOT EXISTS idx_camel_code_message_attempts_day
      ON camel_code_message_attempts(day_key)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS camel_code_limit_notices (
      channel_kind TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (channel_kind, workspace_id, message_id)
    )`);
    sql.exec(`CREATE INDEX IF NOT EXISTS idx_camel_code_limit_notices_created
      ON camel_code_limit_notices(created_at)`);
  }

  get(nowMs = Date.now(), state?: CamelCodeAllowanceState): CamelCodeAllowanceSnapshot {
    const org = state?.org ?? this.context.org();
    const row = this.context.sql.exec<{ used: number }>(
      "SELECT used FROM camel_code_daily_usage WHERE day_key = ?",
      utcDayKey(nowMs),
    ).toArray()[0];
    const snapshot = camelCodeAllowanceSnapshot(org, row?.used ?? 0, nowMs);
    return {
      ...snapshot,
      ...(state?.exempt ? { limit: null, remaining: null } : {}),
      ...(state ? { recovery: state.recovery } : {}),
    };
  }

  reserve(input: ReserveCamelCodeDailyMessageInput, state?: CamelCodeAllowanceState): CamelCodeDailyMessageReservation {
    if (!input.threadId || !input.clientMessageId) {
      throw new Error("camelCode admission requires a thread and client message ID");
    }
    const nowMs = input.nowMs ?? Date.now();
    return this.context.transactionSync(() => {
      const dayKey = utcDayKey(nowMs);
      this.prune(nowMs);
      const snapshot = this.get(nowMs, state);
      if (snapshot.limit === null) {
        return { ...snapshot, allowed: true, alreadyCounted: false, wouldBlock: false, reservationId: null };
      }
      const receipt = this.context.sql.exec<ReceiptRow>(
        `SELECT reservation_id, day_key, accepted FROM camel_code_message_receipts
         WHERE thread_id = ? AND client_message_id = ?`,
        input.threadId, input.clientMessageId,
      ).toArray()[0];
      if (receipt?.day_key === dayKey) {
        // Retries share their count only within the same UTC allowance day.
        const reservationId = receipt.accepted ? null : crypto.randomUUID();
        if (reservationId) {
          this.context.sql.exec(
            "INSERT INTO camel_code_message_attempts (reservation_id, receipt_id, day_key) VALUES (?, ?, ?)",
            reservationId, receipt.reservation_id, receipt.day_key,
          );
        }
        return { ...snapshot, allowed: true, alreadyCounted: true, wouldBlock: false, reservationId };
      }
      const wouldBlock = snapshot.count >= snapshot.limit;
      if (wouldBlock && !input.observe) {
        return { ...snapshot, allowed: false, alreadyCounted: false, wouldBlock: true, reservationId: null };
      }
      // A client ID replayed on another day is a new admission. Invalidate
      // its old attempt tokens so delayed settlement cannot change this day.
      if (receipt) {
        this.context.sql.exec("DELETE FROM camel_code_message_attempts WHERE receipt_id = ?", receipt.reservation_id);
        this.context.sql.exec("DELETE FROM camel_code_message_receipts WHERE reservation_id = ?", receipt.reservation_id);
      }
      const reservationId = crypto.randomUUID();
      this.context.sql.exec(
        `INSERT INTO camel_code_message_receipts
          (thread_id, client_message_id, reservation_id, day_key, accepted)
         VALUES (?, ?, ?, ?, 0)`,
        input.threadId, input.clientMessageId, reservationId, dayKey,
      );
      this.context.sql.exec(
        "INSERT INTO camel_code_message_attempts (reservation_id, receipt_id, day_key) VALUES (?, ?, ?)",
        reservationId, reservationId, dayKey,
      );
      this.context.sql.exec(
        `INSERT INTO camel_code_daily_usage (day_key, used) VALUES (?, 1)
         ON CONFLICT(day_key) DO UPDATE SET used = used + 1`,
        dayKey,
      );
      return { ...this.get(nowMs, state), allowed: true, alreadyCounted: false, wouldBlock, reservationId };
    });
  }

  settle(input: SettleCamelCodeDailyMessageInput): void {
    this.context.transactionSync(() => {
      this.prune(input.nowMs ?? Date.now());
      if (!input.reservationId) return;
      if (!input.accepted) {
        this.release(input);
        return;
      }
      // Authenticate settlement with this attempt's receipt, not just the
      // reusable client ID. Yesterday's delayed success cannot accept today's
      // reservation, and accepted replays (which have no token) need no write.
      const receipt = this.context.sql.exec<ReceiptRow>(
        `SELECT receipts.reservation_id, receipts.day_key, receipts.accepted
         FROM camel_code_message_receipts receipts
         JOIN camel_code_message_attempts attempts ON attempts.receipt_id = receipts.reservation_id
         WHERE attempts.reservation_id = ? AND receipts.thread_id = ? AND receipts.client_message_id = ?`,
        input.reservationId, input.threadId, input.clientMessageId,
      ).toArray()[0];
      if (!receipt) return;
      this.context.sql.exec(
        "DELETE FROM camel_code_message_attempts WHERE receipt_id = ?", receipt.reservation_id,
      );
      this.context.sql.exec(
        "UPDATE camel_code_message_receipts SET accepted = 1 WHERE reservation_id = ?", receipt.reservation_id,
      );
    });
  }

  refundAccepted(input: Pick<SettleCamelCodeDailyMessageInput, "threadId" | "clientMessageId" | "nowMs">): boolean {
    return this.context.transactionSync(() => {
      const receipt = this.context.sql.exec<{ day_key: string }>(
        `DELETE FROM camel_code_message_receipts WHERE thread_id = ? AND client_message_id = ? AND accepted = 1
         RETURNING day_key`, input.threadId, input.clientMessageId,
      ).toArray()[0];
      if (!receipt) return false;
      this.decrementUsage(receipt.day_key);
      this.prune(input.nowMs ?? Date.now());
      return true;
    });
  }

  deleteThread(threadId: string): void {
    this.context.transactionSync(() => {
      ignoreMissingAllowanceTable(() => this.context.sql.exec(
        `DELETE FROM camel_code_message_attempts WHERE receipt_id IN (
           SELECT reservation_id FROM camel_code_message_receipts WHERE thread_id = ?
         )`, threadId,
      ));
      ignoreMissingAllowanceTable(() => this.context.sql.exec(
        "DELETE FROM camel_code_message_receipts WHERE thread_id = ?", threadId,
      ));
    });
  }

  hasLimitNotice(input: ClaimCamelCodeLimitNoticeInput): boolean {
    return this.context.sql.exec(
      `SELECT 1 FROM camel_code_limit_notices
       WHERE channel_kind = ? AND workspace_id = ? AND message_id = ? AND created_at >= ?`,
      input.kind, input.workspaceId, input.messageId, (input.nowMs ?? Date.now()) - 7 * DAY_MS,
    ).toArray().length > 0;
  }

  claimLimitNotice(input: ClaimCamelCodeLimitNoticeInput): boolean {
    if (!input.kind || !input.workspaceId || !input.messageId) {
      throw new Error("camelCode limit notice requires a channel, workspace and message ID");
    }
    const nowMs = input.nowMs ?? Date.now();
    return this.context.transactionSync(() => {
      this.context.sql.exec("DELETE FROM camel_code_limit_notices WHERE created_at < ?", nowMs - 7 * DAY_MS);
      return this.context.sql.exec(
        `INSERT OR IGNORE INTO camel_code_limit_notices
         (channel_kind, workspace_id, message_id, created_at) VALUES (?, ?, ?, ?)`,
        input.kind, input.workspaceId, input.messageId, nowMs,
      ).rowsWritten > 0;
    });
  }

  /** Receipts bound retries, not lifetime history; counters keep seven days. */
  private prune(nowMs: number): void {
    const oldestReceiptDay = utcDayKey(nowMs - 2 * DAY_MS);
    this.context.sql.exec("DELETE FROM camel_code_message_attempts WHERE day_key < ?", oldestReceiptDay);
    this.context.sql.exec("DELETE FROM camel_code_message_receipts WHERE day_key < ?", oldestReceiptDay);
    this.context.sql.exec("DELETE FROM camel_code_daily_usage WHERE day_key < ?", utcDayKey(nowMs - 7 * DAY_MS));
  }

  /** Called inside settle's transaction. */
  private release(input: SettleCamelCodeDailyMessageInput): void {
    const receipt = this.context.sql.exec<ReceiptRow>(
      `SELECT receipts.reservation_id, receipts.day_key, receipts.accepted
       FROM camel_code_message_receipts receipts
       JOIN camel_code_message_attempts attempts ON attempts.receipt_id = receipts.reservation_id
       WHERE attempts.reservation_id = ? AND receipts.thread_id = ? AND receipts.client_message_id = ?`,
      input.reservationId, input.threadId, input.clientMessageId,
    ).toArray()[0];
    if (!receipt || receipt.accepted) return;
    this.context.sql.exec("DELETE FROM camel_code_message_attempts WHERE reservation_id = ?", input.reservationId);
    const pending = this.context.sql.exec(
      "SELECT 1 FROM camel_code_message_attempts WHERE receipt_id = ? LIMIT 1", receipt.reservation_id,
    ).toArray();
    if (pending.length) return;
    this.context.sql.exec("DELETE FROM camel_code_message_receipts WHERE reservation_id = ?", receipt.reservation_id);
    this.decrementUsage(receipt.day_key);
  }

  private decrementUsage(dayKey: string): void {
    this.context.sql.exec(
      "UPDATE camel_code_daily_usage SET used = MAX(used - 1, 0) WHERE day_key = ?",
      dayKey,
    );
  }
}

/** Optional V55 data must never prevent deleting an otherwise healthy org. */
export function ignoreMissingAllowanceTable(action: () => unknown): void {
  try {
    action();
  } catch (error) {
    if (!(error instanceof Error) || !/no such table/i.test(error.message)) throw error;
  }
}
