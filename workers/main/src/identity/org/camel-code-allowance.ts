import type { Organization } from "../../../../../src/types";
import {
  camelCodeAllowanceSnapshot,
  type CamelCodeAllowanceSnapshot,
} from "../../../../../src/lib/camel-code-allowance";
import { utcDayKey } from "../../../../../src/lib/capability-allowances";

const DAY_MS = 24 * 60 * 60 * 1000;

interface CamelCodeAllowanceContext {
  sql: SqlStorage;
  org(): Organization;
  transactionSync<T>(callback: () => T): T;
}

export interface ReserveCamelCodeDailyMessageInput {
  threadId: string;
  clientMessageId: string;
  observe?: boolean;
  nowMs?: number;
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
  }

  get(nowMs = Date.now()): CamelCodeAllowanceSnapshot {
    const org = this.context.org();
    const row = this.context.sql.exec<{ used: number }>(
      "SELECT used FROM camel_code_daily_usage WHERE day_key = ?",
      utcDayKey(nowMs),
    ).toArray()[0];
    return camelCodeAllowanceSnapshot(org, row?.used ?? 0, nowMs);
  }

  reserve(input: ReserveCamelCodeDailyMessageInput): CamelCodeDailyMessageReservation {
    if (!input.threadId || !input.clientMessageId) {
      throw new Error("camelCode admission requires a thread and client message ID");
    }
    const nowMs = input.nowMs ?? Date.now();
    return this.context.transactionSync(() => {
      const dayKey = utcDayKey(nowMs);
      const oldestDay = utcDayKey(nowMs - 7 * DAY_MS);
      // Runtime idempotency outlives the display window. Keep message receipts
      // until the thread is deleted, even after pruning its daily counter.
      this.context.sql.exec("DELETE FROM camel_code_daily_usage WHERE day_key < ?", oldestDay);

      const snapshot = this.get(nowMs);
      if (snapshot.limit === null) {
        return { ...snapshot, allowed: true, alreadyCounted: false, wouldBlock: false, reservationId: null };
      }
      const receipt = this.context.sql.exec<ReceiptRow>(
        `SELECT reservation_id, day_key, accepted FROM camel_code_message_receipts
         WHERE thread_id = ? AND client_message_id = ?`,
        input.threadId, input.clientMessageId,
      ).toArray()[0];
      if (receipt) {
        // A retry remains accepted across midnight and plan/limit changes.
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
      return { ...this.get(nowMs), allowed: true, alreadyCounted: false, wouldBlock, reservationId };
    });
  }

  settle(input: SettleCamelCodeDailyMessageInput): void {
    if (!input.accepted) {
      if (input.reservationId) this.release(input.reservationId);
      return;
    }
    this.context.transactionSync(() => {
      // Any successful attempt commits the shared count. Earlier failed
      // attempts cannot undo it, and stale settlement tokens become no-ops.
      this.context.sql.exec(
        `DELETE FROM camel_code_message_attempts WHERE receipt_id IN (
           SELECT reservation_id FROM camel_code_message_receipts
           WHERE thread_id = ? AND client_message_id = ?
         )`, input.threadId, input.clientMessageId,
      );
      this.context.sql.exec(
        `UPDATE camel_code_message_receipts SET accepted = 1
         WHERE thread_id = ? AND client_message_id = ?`,
        input.threadId, input.clientMessageId,
      );
    });
  }

  deleteThread(threadId: string): void {
    this.context.transactionSync(() => {
      this.context.sql.exec(
        `DELETE FROM camel_code_message_attempts WHERE receipt_id IN (
           SELECT reservation_id FROM camel_code_message_receipts WHERE thread_id = ?
         )`, threadId,
      );
      this.context.sql.exec("DELETE FROM camel_code_message_receipts WHERE thread_id = ?", threadId);
    });
  }

  private release(reservationId: string): void {
    this.context.transactionSync(() => {
      const receipt = this.context.sql.exec<ReceiptRow>(
        `SELECT receipts.reservation_id, receipts.day_key, receipts.accepted
         FROM camel_code_message_receipts receipts
         JOIN camel_code_message_attempts attempts ON attempts.receipt_id = receipts.reservation_id
         WHERE attempts.reservation_id = ?`, reservationId,
      ).toArray()[0];
      if (!receipt || receipt.accepted) return;
      this.context.sql.exec("DELETE FROM camel_code_message_attempts WHERE reservation_id = ?", reservationId);
      const pending = this.context.sql.exec(
        "SELECT 1 FROM camel_code_message_attempts WHERE receipt_id = ? LIMIT 1", receipt.reservation_id,
      ).toArray();
      if (pending.length) return;
      this.context.sql.exec("DELETE FROM camel_code_message_receipts WHERE reservation_id = ?", receipt.reservation_id);
      this.context.sql.exec(
        "UPDATE camel_code_daily_usage SET used = MAX(used - 1, 0) WHERE day_key = ?",
        receipt.day_key,
      );
    });
  }
}
