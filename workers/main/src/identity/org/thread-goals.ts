import {
  GOAL_BLOCK_REASON_MAX_CHARS,
  GOAL_RESUME_EXTRA_ITERATIONS,
  GOAL_SUMMARY_MAX_CHARS,
  type goalConcurrencyLimits,
  type ThreadGoal,
  type ThreadGoalReason,
  type ThreadGoalStatus,
} from "../../../../../src/lib/thread-goal";

type GoalKey = { threadId: string; goalId: string; epoch: number };
type GoalRow = { [K in keyof ThreadGoal]: ThreadGoal[K] } & { userSeq: number };
export function goalSupersededBy(goal: GoalRow | null, expected: GoalKey & { userSeq: number }) {
  if (goal?.id !== expected.goalId) return "goal";
  if (goal.epoch !== expected.epoch) return "epoch";
  if (goal.status !== "active") return "goal";
  return goal.userSeq !== expected.userSeq ? "user_message" : null;
}

type TurnKind = "start" | "continue" | "resume" | "reminder";
export type GoalEndOutcome = "completed" | "failed" | "cancelled";
type TurnEnd = { endOutcome?: GoalEndOutcome };
type Limits = ReturnType<typeof goalConcurrencyLimits>;
const GOAL_START_PENDING = "The previous goal is still starting. Try again in a moment.";
const GOAL_LIMIT_DETAIL = "Too many goals were running at once. Resume this one when another finishes.";
export const GOAL_OWNER_ACCESS_ERROR = "The person who set this goal no longer has access to this chat.";
export const GOAL_REPLACEMENT_TIMEOUT_MS = 120_000;
export const GOAL_STALL_MS = 180_000;
/** How long an unrecorded owner-actor run in a channel thread waits for a goal receipt before it counts as another sender's. */
export const GOAL_RECEIPT_GRACE_MS = 60_000;
type RunRow = {
  goal_id: string;
  run_id: string;
  epoch: number;
  user_seq: number;
  attempt: number;
  decision: "continue" | "capped" | "not_active" | "goal_limit" | "access" | "other_sender";
  iteration: number | null;
  continuation_key: string | null;
  turn_status: "pending" | "accepted" | "refused" | "superseded" | null;
};
type Claim =
  | { action: "replay"; goal: GoalRow; row: RunRow }
  | { action: "not_active"; goal: GoalRow | null }
  | { action: "capped"; goal: GoalRow }
  | { action: "refused"; goal: GoalRow; code: "goal_limit" | "access" }
  | { action: "continue"; goal: GoalRow; iteration: number; continuationKey: string };

const goalColumns = ["thread_id", "goal_id", "objective", "status", "reason", "detail", "summary",
  "started_by", "start_message_id", "iterations", "max_iterations", "created_at", "updated_at",
  "completed_at", "epoch", "user_seq", "replaced_goal_json", "replacement_started_at", "pending_resume_key"] as const;

export class OrgThreadGoals {
  constructor(private readonly storage: DurableObjectStorage) {}

  private get sql() { return this.storage.sql; }

  static ensureSchema(sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS thread_goals (
      thread_id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, objective TEXT NOT NULL, status TEXT NOT NULL,
      reason TEXT, detail TEXT, summary TEXT, started_by TEXT NOT NULL, start_message_id TEXT NOT NULL,
      iterations INTEGER NOT NULL DEFAULT 0, max_iterations INTEGER NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER,
      epoch INTEGER NOT NULL DEFAULT 1, user_seq INTEGER NOT NULL DEFAULT 0, replaced_goal_json TEXT,
      replacement_started_at INTEGER, pending_resume_key TEXT
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS thread_goal_runs (
      goal_id TEXT NOT NULL, run_id TEXT NOT NULL, epoch INTEGER NOT NULL, user_seq INTEGER NOT NULL,
      decision TEXT NOT NULL, attempt INTEGER NOT NULL, iteration INTEGER, continuation_key TEXT, turn_status TEXT,
      created_at INTEGER NOT NULL, PRIMARY KEY (goal_id, run_id)
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS thread_goal_turns (
      goal_id TEXT NOT NULL, run_id TEXT NOT NULL, epoch INTEGER NOT NULL, kind TEXT NOT NULL,
      created_at INTEGER NOT NULL, cancelled_at INTEGER, end_pending INTEGER NOT NULL DEFAULT 0, end_outcome TEXT,
      PRIMARY KEY (goal_id, run_id)
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS thread_goal_starts (
      thread_id TEXT NOT NULL, start_message_id TEXT NOT NULL, goal_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, start_message_id)
    )`);
  }

  get(threadId: string): GoalRow | null {
    return this.sql.exec<GoalRow>(`SELECT thread_id AS threadId, goal_id AS id, objective, status,
      reason, detail, summary, started_by AS startedBy, iterations, max_iterations AS maxIterations,
      created_at AS createdAt, updated_at AS updatedAt, completed_at AS completedAt, epoch, user_seq AS userSeq
      FROM thread_goals WHERE thread_id = ?`, threadId).toArray()[0] ?? null;
  }

  private eligibleOwner(userId: string) {
    return this.sql.exec("SELECT 1 FROM members WHERE user_id = ? AND role != 'viewer'", userId).toArray().length > 0;
  }

  private confirmedStartTurn(goalId: string) {
    return this.sql.exec<{ run_id: string }>(
      "SELECT run_id FROM thread_goal_turns WHERE goal_id = ? AND kind = 'start' AND cancelled_at IS NULL LIMIT 1", goalId,
    ).toArray()[0];
  }

  private limitError(threadId: string, owner: string, now: number, limits: Limits) {
    const counts = this.sql.exec<{ org: number; user: number }>(`SELECT COUNT(*) AS org,
      COUNT(*) FILTER (WHERE g.started_by = ?) AS user FROM thread_goals g
      JOIN threads t ON t.id = g.thread_id JOIN workspaces w ON w.id = t.workspace_id
      WHERE g.thread_id != ? AND g.status = 'active' AND w.archived = 0 AND g.updated_at >= ?
        AND (g.updated_at >= ? OR EXISTS (SELECT 1 FROM thread_goal_turns
          WHERE goal_id = g.goal_id AND cancelled_at IS NULL))`, owner, threadId, now - 86_400_000, now - 10 * 60_000).one();
    if (counts.user >= limits.user) return `You already have ${limits.user} goals running. Pause or finish one, then try again.`;
    if (counts.org >= limits.org) return `This organization already has ${limits.org} goals running. Pause or finish one, then try again.`;
    return null;
  }

  start(input: { threadId: string; objective: string; startedBy: string; startMessageId: string; maxIterations: number; now: number },
    limits: Limits, expireReplacements: () => void) {
    const { threadId, startMessageId, objective, startedBy, maxIterations, now } = input;
    return this.storage.transactionSync(() => {
      if (!this.eligibleOwner(startedBy)) return { goal: null, created: false, error: "Viewers can't start goals." };
      const used = this.sql.exec<{ goal_id: string }>(
        "SELECT goal_id FROM thread_goal_starts WHERE thread_id = ? AND start_message_id = ?", threadId, startMessageId,
      ).toArray()[0];
      if (used) {
        const goal = this.get(threadId);
        if (goal?.id !== used.goal_id) return { goal: null, created: false };
        const startTurn = this.confirmedStartTurn(goal.id);
        if (startTurn) return { goal, created: false, runId: startTurn.run_id };
      }
      if (!this.sql.exec("SELECT 1 FROM threads WHERE id = ?", threadId).toArray().length) throw new Error("Thread not found");
      const error = this.limitError(threadId, startedBy, now, limits);
      if (error) return { goal: null, created: false, code: "goal_limit", error };
      expireReplacements();
      const previous = this.sql.exec<{
        goal_id: string; created_at: number; started_by: string; start_message_id: string; replaced_goal_json: string | null;
      }>("SELECT * FROM thread_goals WHERE thread_id = ?", threadId).toArray()[0];
      // Expiration may have restored the preceding goal during this retry.
      if (used && previous?.goal_id !== used.goal_id) return { goal: null, created: false };
      if (previous?.start_message_id === startMessageId && previous.started_by === startedBy) {
        this.sql.exec("UPDATE thread_goals SET updated_at = ? WHERE thread_id = ?", now, threadId);
        return { goal: this.get(threadId)!, created: false };
      }
      if (previous?.replaced_goal_json != null || previous?.start_message_id === startMessageId ||
          (previous && previous.created_at > now - GOAL_REPLACEMENT_TIMEOUT_MS && !this.confirmedStartTurn(previous.goal_id))) {
        return { goal: null, created: false, error: GOAL_START_PENDING };
      }
      this.sql.exec(`INSERT OR REPLACE INTO thread_goals
        (thread_id, goal_id, objective, status, started_by, start_message_id, max_iterations, created_at, updated_at, replaced_goal_json, replacement_started_at)
        VALUES (?, lower(hex(randomblob(8))), ?, 'active', ?, ?, ?, ?, ?, ?, ?)`,
        threadId, objective, startedBy, startMessageId, maxIterations, now, now, previous ? JSON.stringify(previous) : null, previous ? now : null);
      const goal = this.get(threadId)!;
      if (!this.sql.exec("UPDATE thread_runtime SET goal_id = ? WHERE thread_id = ?", goal.id, threadId).rowsWritten)
        throw new Error("Missing thread runtime");
      this.sql.exec("INSERT INTO thread_goal_starts VALUES (?, ?, ?, ?)", threadId, startMessageId, goal.id, now);
      return { goal, created: true };
    });
  }

  private rollbackStart(threadId: string, goalId: string, snapshot: string | null, now: number, pause?: "stopped" | "user" | "other_sender") {
    this.sql.exec("DELETE FROM thread_goals WHERE thread_id = ?", threadId);
    this.sql.exec("DELETE FROM thread_goal_runs WHERE goal_id = ?", goalId);
    this.sql.exec("DELETE FROM thread_goal_turns WHERE goal_id = ? AND cancelled_at IS NULL", goalId);
    const previous = snapshot ? JSON.parse(snapshot) : null;
    this.sql.exec("UPDATE thread_runtime SET goal_id = ? WHERE thread_id = ?", previous?.goal_id ?? null, threadId);
    if (previous) {
      if (pause) {
        previous.status = "paused";
        previous.reason = pause;
        previous.detail = null;
        previous.epoch++;
        previous.updated_at = now;
      }
      this.sql.exec(`INSERT INTO thread_goals (${goalColumns.join(",")}) VALUES (${goalColumns.map(() => "?").join(",")})`,
        ...goalColumns.map(column => previous[column] ?? null));
    }
  }

  expireReplacements(threadId: string, now: number) {
    // Legacy snapshots can contain nested unconfirmed replacements.
    const expired: string[] = [];
    for (;;) {
      const row = this.sql.exec<{ goal_id: string; replaced_goal_json: string; reason: ThreadGoalReason | null }>(
        `SELECT goal_id, replaced_goal_json, reason FROM thread_goals WHERE thread_id = ? AND replaced_goal_json IS NOT NULL
         AND COALESCE(replacement_started_at, created_at) < ?`, threadId, now - GOAL_REPLACEMENT_TIMEOUT_MS).toArray()[0];
      if (!row) return expired;
      this.storage.transactionSync(() => this.rollbackStart(threadId, row.goal_id, row.replaced_goal_json, now,
        row.reason === "other_sender" ? "other_sender" : "user"));
      expired.push(row.goal_id);
    }
  }

  finishStart(key: GoalKey & TurnEnd & { runId: string | null; now: number; startMessageId?: string; dropReceiptOnRollback?: boolean }) {
    return this.storage.transactionSync(() => {
      const { threadId, goalId, epoch, runId } = key;
      const row = this.sql.exec<{ status: ThreadGoalStatus; epoch: number; reason: ThreadGoalReason | null; replaced_goal_json: string | null }>(
        "SELECT status, epoch, reason, replaced_goal_json FROM thread_goals WHERE thread_id = ? AND goal_id = ?", threadId, goalId,
      ).toArray()[0];
      const current = row?.status === "active" && row.epoch === epoch;
      if (runId && current) {
        this.recordTurn({ ...key, runId, kind: "start" });
        if (row.replaced_goal_json) this.confirmReplacement(threadId, goalId);
        return true;
      }
      if (runId) {
        // A concurrent refusal may have rolled back the receipt before this POST was acknowledged.
        if (!row && key.startMessageId) this.sql.exec(`INSERT OR IGNORE INTO thread_goal_starts
          SELECT id, ?, ?, ? FROM threads WHERE id = ?`, key.startMessageId, goalId, key.now, threadId);
        this.recordCancellation({ ...key, runId, kind: "start" });
      }
      if (row && (current || (row.status === "paused" && row.replaced_goal_json)) &&
          !this.confirmedStartTurn(goalId)) {
        const pause = row.reason === "other_sender" ? "other_sender" : "stopped";
        if (runId === null && key.dropReceiptOnRollback) this.sql.exec(`DELETE FROM thread_goal_starts WHERE thread_id = ? AND goal_id = ?
          AND NOT EXISTS (SELECT 1 FROM thread_goal_turns WHERE goal_id = ?)`, threadId, goalId, goalId);
        this.rollbackStart(threadId, goalId, row.replaced_goal_json, key.now, current ? undefined : pause);
      }
      return false;
    });
  }

  private confirmReplacement(threadId: string, goalId: string) {
    const cleared = this.sql.exec(`UPDATE thread_goals SET replaced_goal_json = NULL, replacement_started_at = NULL
      WHERE thread_id = ? AND goal_id = ? AND replaced_goal_json IS NOT NULL`, threadId, goalId);
    if (cleared.rowsWritten) this.clearHistory(threadId, goalId);
  }

  recordTurn(input: GoalKey & TurnEnd & { runId: string; kind: TurnKind; now: number }) {
    // A late POST response must not recreate the history of a deleted goal.
    this.sql.exec(`INSERT INTO thread_goal_turns (goal_id, run_id, epoch, kind, created_at)
      SELECT goal_id, ?, ?, ?, ? FROM thread_goals WHERE thread_id = ? AND goal_id = ?
      ON CONFLICT(goal_id, run_id) DO UPDATE SET epoch = excluded.epoch, kind = excluded.kind,
        created_at = excluded.created_at, cancelled_at = NULL, end_outcome = NULL, end_pending = 0
      WHERE excluded.epoch > epoch`,
      input.runId, input.epoch, input.kind, input.now, input.threadId, input.goalId);
    // A duplicate POST can be the first receipt to report a terminal outcome.
    if (input.endOutcome) {
      this.sql.exec(`UPDATE thread_goal_turns SET end_outcome = ?, end_pending = 1
        WHERE goal_id = ? AND epoch = ? AND run_id = ? AND end_outcome IS NULL AND cancelled_at IS NULL`,
        input.endOutcome, input.goalId, input.epoch, input.runId);
    }
  }

  private recordCancellation(input: GoalKey & { runId: string; kind: TurnKind; now: number }) {
    // A replacement may already have removed this goal's history. Keep the cancellation
    // identifiable while camelRun can still return this queued run as the thread's lastRun.
    this.sql.exec(`INSERT INTO thread_goal_turns (goal_id, run_id, epoch, kind, created_at, cancelled_at)
      SELECT goal_id, ?, ?, ?, ?, ? FROM thread_goal_starts WHERE thread_id = ? AND goal_id = ?
      ON CONFLICT(goal_id, run_id) DO UPDATE SET cancelled_at = excluded.cancelled_at, end_pending = 0
      WHERE epoch <= excluded.epoch`, input.runId, input.epoch, input.kind, input.now, input.now, input.threadId, input.goalId);
  }

  wasCancelled(threadId: string, runId: string) {
    return !!this.sql.exec(`SELECT 1 FROM thread_goal_turns t JOIN thread_goal_starts s USING (goal_id)
      WHERE s.thread_id = ? AND t.run_id = ? AND t.cancelled_at IS NOT NULL LIMIT 1`, threadId, runId).toArray().length;
  }

  continuationRuns({ threadId, goalId, epoch }: GoalKey) {
    // A continuation turn gets its runtime run ID only after its POST is accepted.
    return this.sql.exec<{ runId: string }>(`SELECT t.run_id AS runId
      FROM thread_goal_turns t JOIN thread_goal_starts s USING (goal_id)
      WHERE s.thread_id = ? AND t.goal_id = ? AND t.epoch = ? AND t.kind = 'continue' AND t.cancelled_at IS NULL`,
      threadId, goalId, epoch).toArray();
  }

  confirmCancellation(input: GoalKey & { runId: string; now: number; kind?: TurnKind }) {
    this.recordCancellation({ ...input, kind: input.kind ?? "continue" });
    // A cancelled turn has no other end outcome to keep: the marker needs no schema change.
    this.sql.exec("UPDATE thread_goal_turns SET end_outcome = 'cancel_confirmed' WHERE goal_id = ? AND run_id = ? AND epoch = ? AND cancelled_at IS NOT NULL",
      input.goalId, input.runId, input.epoch);
  }

  cancellationConfirmed(threadId: string, runId: string) {
    return this.sql.exec(`SELECT 1 FROM thread_goal_turns t JOIN thread_goal_starts s USING (goal_id)
      WHERE s.thread_id = ? AND t.run_id = ? AND t.end_outcome = 'cancel_confirmed' LIMIT 1`, threadId, runId).toArray().length > 0;
  }

  pendingEnds({ threadId, goalId, epoch }: GoalKey) {
    return this.sql.exec<{ runId: string; outcome: GoalEndOutcome }>(`SELECT t.run_id AS runId, t.end_outcome AS outcome
      FROM thread_goal_turns t JOIN thread_goals g USING (goal_id, epoch)
      WHERE g.thread_id = ? AND g.goal_id = ? AND g.epoch = ? AND t.end_pending = 1 ORDER BY t.created_at, t.rowid`,
      threadId, goalId, epoch).toArray();
  }

  finishEnd(key: GoalKey & { runId: string }) {
    this.sql.exec("UPDATE thread_goal_turns SET end_pending = 0 WHERE goal_id = ? AND epoch = ? AND run_id = ? AND end_pending = 1",
      key.goalId, key.epoch, key.runId);
  }

  view(threadId: string, now: number) {
    const goal = this.get(threadId);
    const cutoff = now - GOAL_STALL_MS;
    const stale = goal?.status === "active" && goal.updatedAt < cutoff && !!this.sql.exec(
      `SELECT 1 FROM thread_goals g WHERE thread_id = ? AND replaced_goal_json IS NULL
       AND NOT EXISTS (SELECT 1 FROM thread_goal_turns WHERE goal_id = g.goal_id AND created_at >= ?)
       AND NOT EXISTS (SELECT 1 FROM thread_goal_runs WHERE goal_id = g.goal_id AND created_at >= ?)`,
      threadId, cutoff, cutoff).toArray().length;
    return { goal, stale };
  }

  hasTurn(goalId: string, epoch: number, runId: string) {
    return !!this.sql.exec("SELECT 1 FROM thread_goal_turns WHERE goal_id = ? AND run_id = ? AND epoch = ? AND cancelled_at IS NULL",
      goalId, runId, epoch).toArray().length;
  }

  private replacingTurn(threadId: string, runId: string) {
    return !!this.sql.exec(`SELECT 1 FROM thread_goals g JOIN thread_goal_turns t
      ON t.goal_id = json_extract(g.replaced_goal_json, '$.goal_id')
      AND t.epoch = json_extract(g.replaced_goal_json, '$.epoch')
      WHERE g.thread_id = ? AND t.run_id = ? AND t.cancelled_at IS NULL`, threadId, runId).toArray().length;
  }

  private checkReplacement(threadId: string, runId: string) {
    if (this.replacingTurn(threadId, runId)) throw new Error("This goal is being replaced. Try again in a moment.");
  }

  getForEvent(threadId: string, runId: string) {
    const goal = this.get(threadId);
    if (!goal) return null;
    if (this.replacingTurn(threadId, runId)) return { ...goal, replacingTurn: true as const };
    // Redelivery can arrive after a failed submission was superseded by a control or a reply.
    this.sql.exec(`UPDATE thread_goal_runs SET turn_status = 'superseded'
      WHERE goal_id = ? AND run_id = ? AND turn_status = 'pending' AND (epoch != ? OR user_seq != ? OR ? != 'active')`,
      goal.id, runId, goal.epoch, goal.userSeq, goal.status);
    const turn = this.sql.exec<{ continuation_key: string; turn_status: string | null; cancelled_at: number | null }>(
      `SELECT r.continuation_key, r.turn_status, t.cancelled_at FROM thread_goal_turns t
      LEFT JOIN thread_goal_runs r ON r.goal_id = t.goal_id AND r.run_id = t.run_id
      WHERE t.goal_id = ? AND t.epoch = ? AND t.run_id = ?`, goal.id, goal.epoch, runId).toArray()[0];
    if (turn?.cancelled_at != null) return null;
    if (!turn) return null;
    return { ...goal, acceptedContinuation: turn.turn_status === "accepted",
      pendingContinuationKey: turn.turn_status === "pending" ? turn.continuation_key : undefined };
  }

  beginReply(threadId: string, now: number, senderId: string) {
    return this.storage.transactionSync(() => {
      const previous = this.get(threadId);
      if (!previous || (previous.status !== "active" && previous.status !== "blocked")) return null;
      if (previous.startedBy !== senderId || !this.eligibleOwner(senderId)) return null;
      if (previous.status === "active") return { goal: previous, previous };
      this.sql.exec(`UPDATE thread_goals SET epoch = epoch + ?,
        status = 'active', reason = NULL, detail = NULL, updated_at = ? WHERE thread_id = ?`,
        previous.reason === "agent" ? 1 : 0, now, threadId);
      return { goal: this.get(threadId)!, previous };
    });
  }

  pauseForOtherSenderRun(input: { threadId: string; runId: string; userId: string; channel: boolean; createdAt: number; now: number }) {
    const { threadId, runId, userId, channel, createdAt, now } = input;
    return this.storage.transactionSync(() => {
      const goal = this.get(threadId);
      if (!goal || createdAt < goal.createdAt || (goal.status !== "active" && goal.status !== "blocked")) return null;
      const owner = goal.startedBy === userId;
      if (owner && !channel) return null;
      // A goal run (any goal, epoch or owner of this thread) is never another sender's.
      const recorded = this.sql.exec(`SELECT 1
        FROM thread_goal_starts s JOIN thread_goal_turns t USING (goal_id)
        WHERE s.thread_id = ? AND t.run_id = ? LIMIT 1`, threadId, runId).toArray();
      if (recorded.length) return null;
      // Channel actors identify the installer. An owner-actor run there may be a goal run whose
      // receipt has not landed yet: ask for a redelivery before treating it as another sender's.
      if (owner && now - createdAt < GOAL_RECEIPT_GRACE_MS) return { retry: true as const };
      // A run with a decision has already been handled, including a redelivery after Resume.
      const decision = this.sql.exec(`INSERT INTO thread_goal_runs
        (goal_id, run_id, epoch, user_seq, attempt, decision, created_at) VALUES (?, ?, ?, ?, 0, 'other_sender', ?)
        ON CONFLICT(goal_id, run_id) DO NOTHING`,
        goal.id, runId, goal.epoch, goal.userSeq, now);
      if (!decision.rowsWritten) return null;
      this.sql.exec(`UPDATE thread_goals SET status = 'paused', reason = 'other_sender', detail = NULL,
        epoch = epoch + 1, updated_at = ? WHERE thread_id = ?`, now, threadId);
      return { paused: goal };
    });
  }

  finishReply(input: GoalKey & TurnEnd & { runId: string; now: number }) {
    return this.storage.transactionSync(() => {
      const recorded = this.sql.exec<{ turn_status: RunRow["turn_status"] }>(`SELECT r.turn_status
        FROM thread_goal_turns t LEFT JOIN thread_goal_runs r ON r.goal_id = t.goal_id AND r.run_id = t.run_id AND r.epoch = ?
        WHERE t.goal_id = ? AND t.run_id = ?`, input.epoch, input.goalId, input.runId).toArray()[0];
      this.recordTurn({ ...input, kind: "reminder" });
      if (!recorded) {
        this.sql.exec(`UPDATE thread_goals SET user_seq = user_seq + 1, updated_at = ?
          WHERE thread_id = ? AND goal_id = ? AND epoch = ?`, input.now, input.threadId, input.goalId, input.epoch);
      }
      // A duplicate receipt can arrive while its completion is already admitting a continuation.
      // Leave the saved end for that claimant or its recovery.
      return !!input.endOutcome && !(input.endOutcome === "completed" && recorded?.turn_status === "pending");
    });
  }

  setStatus(input: GoalKey & { from: ThreadGoalStatus[]; status: ThreadGoalStatus; reason: ThreadGoalReason | null;
    detail?: string | null; now: number; fromReason?: ThreadGoalReason | null; fromUpdatedAt?: number; userSeq?: number; eventRunId?: string }) {
    return this.storage.transactionSync(() => {
      const goal = this.get(input.threadId);
      if (goal?.id !== input.goalId && input.eventRunId) this.checkReplacement(input.threadId, input.eventRunId);
      if (goal?.id !== input.goalId || goal.epoch !== input.epoch || !input.from.includes(goal.status) ||
          (input.fromReason !== undefined && input.fromReason !== goal.reason) ||
          (input.userSeq !== undefined && input.userSeq !== goal.userSeq) ||
          (input.fromUpdatedAt !== undefined && input.fromUpdatedAt !== goal.updatedAt)) return null;
      const active = input.status === "active";
      this.sql.exec("UPDATE thread_goals SET status = ?, reason = ?, detail = ?, updated_at = ?, epoch = epoch + ? WHERE thread_id = ?",
        input.status, active ? null : input.reason, active ? null : input.detail === undefined ? goal.detail : input.detail,
        input.now, input.status === "paused" ? 1 : 0, input.threadId);
      return this.get(input.threadId);
    });
  }

  complete({ threadId, runId, summary, now }: { threadId: string; runId: string; summary: string; now: number }) {
    return this.storage.transactionSync(() => {
      this.checkReplacement(threadId, runId);
      const goal = this.get(threadId);
      if (!goal || !this.hasTurn(goal.id, goal.epoch, runId) || goal.status === "paused") return null;
      if (goal.status === "completed") return { goal, changed: false };
      this.sql.exec(`UPDATE thread_goals SET status = 'completed', reason = NULL, detail = NULL,
        summary = ?, completed_at = ?, updated_at = ? WHERE thread_id = ?`,
        summary.trim().slice(0, GOAL_SUMMARY_MAX_CHARS), now, now, threadId);
      return { goal: this.get(threadId)!, changed: true };
    });
  }

  block({ threadId, runId, reason, now }: { threadId: string; runId: string; reason: string; now: number }) {
    return this.storage.transactionSync(() => {
      this.checkReplacement(threadId, runId);
      const goal = this.get(threadId);
      if (!goal || !this.hasTurn(goal.id, goal.epoch, runId) ||
          !(goal.status === "active" || (goal.status === "blocked" && goal.reason === "agent"))) return null;
      this.sql.exec(`UPDATE thread_goals SET status = 'blocked', reason = 'agent', detail = ?, updated_at = ?
        WHERE thread_id = ?`, reason.trim().slice(0, GOAL_BLOCK_REASON_MAX_CHARS), now, threadId);
      return { goal: this.get(threadId)!, changed: goal.status !== "blocked" };
    });
  }

  resume({ threadId, goalId, epoch, startedBy, now }: GoalKey & { startedBy: string; now: number }, limits: Limits) {
    return this.storage.transactionSync(() => {
      const previous = this.get(threadId);
      if (previous?.id !== goalId || previous.epoch !== epoch || previous.status === "completed") return null;
      if (!this.eligibleOwner(startedBy)) return { goal: previous, error: "Viewers can't change goals.", code: "access" };
      const error = this.limitError(threadId, startedBy, now, limits);
      if (error) return { goal: previous, error, code: "goal_limit" };
      const { pendingResumeKey } = this.sql.exec<{ pendingResumeKey: string | null }>(
        `UPDATE thread_goals SET status = 'active', reason = NULL, detail = NULL, started_by = ?, epoch = epoch + 1,
         pending_resume_key = CASE WHEN started_by = ? THEN pending_resume_key END,
         max_iterations = max_iterations + ?, updated_at = ? WHERE thread_id = ? RETURNING pending_resume_key AS pendingResumeKey`,
        startedBy, startedBy, previous.reason === "cap" ? GOAL_RESUME_EXTRA_ITERATIONS : 0, now, threadId).one();
      return { goal: this.get(threadId)!, previous, pendingResumeKey };
    });
  }

  finishResume(input: GoalKey & { userSeq: number; requestId: string; now: number } &
    ({ runId: string } & TurnEnd | { detail: string; unconfirmed?: boolean })) {
    return this.storage.transactionSync(() => {
      let stale = false;
      if ("runId" in input) {
        const goal = this.get(input.threadId);
        stale = !!goalSupersededBy(goal, input);
        if (stale) this.recordCancellation({ ...input, kind: "resume" });
        else {
          this.recordTurn({ ...input, kind: "resume" });
          this.confirmReplacement(input.threadId, input.goalId);
        }
      } else {
        const paused = this.sql.exec(`UPDATE thread_goals SET status = 'paused', reason = 'refused', detail = ?,
          pending_resume_key = ?, updated_at = ?, epoch = epoch + 1
          WHERE thread_id = ? AND goal_id = ? AND epoch = ? AND user_seq = ? AND status = 'active'`,
          input.detail, input.unconfirmed ? input.requestId : null, input.now,
          input.threadId, input.goalId, input.epoch, input.userSeq).rowsWritten > 0;
        if (paused || input.unconfirmed) return { paused, stale };
      }
      // A definite response resolves this request even if the goal was paused again during the POST.
      this.sql.exec(`UPDATE thread_goals SET pending_resume_key = NULL
        WHERE thread_id = ? AND goal_id = ? AND pending_resume_key = ?`, input.threadId, input.goalId, input.requestId);
      return { paused: false, stale };
    });
  }

  private clearHistory(threadId: string, keepGoalId = "") {
    for (const table of ["thread_goal_runs", "thread_goal_turns"]) {
      this.sql.exec(`DELETE FROM ${table} WHERE goal_id IN
        (SELECT goal_id FROM thread_goal_starts WHERE thread_id = ? AND goal_id != ?)
        ${keepGoalId && table === "thread_goal_turns" ? "AND cancelled_at IS NULL" : ""}`, threadId, keepGoalId);
    }
  }

  end({ threadId, goalId, epoch }: GoalKey) {
    return this.storage.transactionSync(() => {
      const goal = this.get(threadId);
      if (goal?.id !== goalId || goal.epoch !== epoch) return null;
      this.clearHistory(threadId);
      this.sql.exec("DELETE FROM thread_goals WHERE thread_id = ?", threadId);
      this.sql.exec("UPDATE thread_runtime SET goal_id = NULL WHERE thread_id = ?", threadId);
      return goal;
    });
  }

  control(input: GoalKey & { action: "pause" | "end"; userId: string; now: number }) {
    return this.storage.transactionSync(() => {
      if (!this.eligibleOwner(input.userId)) return { status: "forbidden" as const };
      const previous = this.get(input.threadId);
      if (previous?.id !== input.goalId || previous.epoch !== input.epoch) return { status: "conflict" as const, goal: previous };
      if (input.action === "end") {
        this.end(input);
        return { status: "changed" as const, previous, goal: null };
      }
      if (previous.status === "paused" || previous.status === "completed") return { status: "unchanged" as const, goal: previous };
      const goal = this.setStatus({ ...input, from: [previous.status], status: "paused", reason: "user", detail: null });
      return { status: "changed" as const, previous, goal };
    });
  }

  deleteThread(threadId: string) {
    this.storage.transactionSync(() => {
      this.clearHistory(threadId);
      this.sql.exec("DELETE FROM thread_goal_starts WHERE thread_id = ?", threadId);
      this.sql.exec("DELETE FROM thread_goals WHERE thread_id = ?", threadId);
      this.sql.exec("UPDATE thread_runtime SET goal_id = NULL WHERE thread_id = ?", threadId);
    });
  }

  purge() {
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM thread_goal_turns");
      this.sql.exec("DELETE FROM thread_goal_runs");
      this.sql.exec("DELETE FROM thread_goal_starts");
      this.sql.exec("DELETE FROM thread_goals");
    });
  }

  private pauseRefused(threadId: string, detail: string, now: number) {
    this.sql.exec(`UPDATE thread_goals SET status = 'paused', reason = 'refused', detail = ?, updated_at = ?,
      epoch = epoch + 1 WHERE thread_id = ?`, detail, now, threadId);
    return this.get(threadId)!;
  }

  claim({ threadId, goalId, epoch, userSeq, runId, now }: GoalKey & { userSeq: number; runId: string; now: number }, limits: Limits): Claim {
    return this.storage.transactionSync(() => {
      const goal = this.get(threadId);
      if (!goal || goal.id !== goalId) {
        this.checkReplacement(threadId, runId);
        return { action: "not_active", goal };
      }
      const row = this.sql.exec<RunRow>("SELECT * FROM thread_goal_runs WHERE goal_id = ? AND run_id = ?", goalId, runId).toArray()[0];
      if (row) {
        if (row.turn_status === "pending" && (row.epoch !== goal.epoch || row.user_seq !== goal.userSeq || goal.status !== "active")) {
          this.sql.exec("UPDATE thread_goal_runs SET turn_status = 'superseded' WHERE goal_id = ? AND run_id = ?", goalId, runId);
          row.turn_status = "superseded";
        }
        if (row.turn_status !== "pending") return { action: "replay", goal, row };
      }
      if (goal.status !== "active" || goal.epoch !== epoch || goal.userSeq !== userSeq || !this.hasTurn(goalId, epoch, runId))
        return { action: "not_active", goal };
      const attempt = row?.attempt ?? this.sql.exec<{ attempt: number }>(
        "SELECT COUNT(*) + 1 AS attempt FROM thread_goal_runs WHERE goal_id = ?", goalId).one().attempt;
      const code = !this.eligibleOwner(goal.startedBy) ? "access"
        : this.limitError(threadId, goal.startedBy, now, limits) ? "goal_limit" : null;
      if (code) {
        const paused = this.pauseRefused(threadId, code === "access" ? GOAL_OWNER_ACCESS_ERROR : GOAL_LIMIT_DETAIL, now);
        this.sql.exec(`INSERT OR REPLACE INTO thread_goal_runs (goal_id, run_id, epoch, user_seq, attempt, decision, turn_status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 'refused', ?)`, goalId, runId, epoch, userSeq, attempt, code, now);
        return { action: "refused", code, goal: paused };
      }
      // Reserve this active slot before another dormant goal can claim the same headroom.
      this.sql.exec("UPDATE thread_goals SET updated_at = ? WHERE thread_id = ?", now, threadId);
      goal.updatedAt = now;
      if (row) return { action: "replay", goal, row };
      // Only live reservations can consume a slot; controls and accepted replies invalidate older claims.
      const reserved = this.sql.exec<{ iteration: number; continuation_key: string }>(
        `WITH slots AS (SELECT iterations + (SELECT COUNT(*) FROM thread_goal_runs
            WHERE goal_id = g.goal_id AND epoch = g.epoch AND user_seq = g.user_seq AND turn_status = 'pending') AS used,
            max_iterations FROM thread_goals g WHERE goal_id = ?)
         INSERT INTO thread_goal_runs (goal_id, run_id, epoch, user_seq, attempt, decision, iteration, continuation_key, turn_status, created_at)
         SELECT ?, ?, ?, ?, ?, 'continue', used + 1, ? || (used + 1) || '_' || ?, 'pending', ? FROM slots WHERE used < max_iterations
         RETURNING iteration, continuation_key`, goalId, goalId, runId, epoch, userSeq, attempt, `goal_${goalId}_${epoch}_`, String(attempt), now,
      ).toArray()[0];
      if (!reserved) {
        this.sql.exec("UPDATE thread_goals SET status = 'paused', reason = 'cap', detail = NULL, updated_at = ?, epoch = epoch + 1 WHERE thread_id = ?", now, threadId);
        this.sql.exec(`INSERT INTO thread_goal_runs (goal_id, run_id, epoch, user_seq, attempt, decision, created_at)
          VALUES (?, ?, ?, ?, ?, 'capped', ?)`, goalId, runId, epoch, userSeq, attempt, now);
        return { action: "capped", goal: this.get(threadId)! };
      }
      const { iteration, continuation_key: continuationKey } = reserved;
      return { action: "continue", goal, iteration, continuationKey };
    });
  }

  mark(input: GoalKey & TurnEnd & { userSeq: number; runId: string; acceptedRunId?: string; turnStatus: "accepted" | "refused" | "superseded"; detail?: string; now: number }) {
    return this.storage.transactionSync(() => {
      const goal = this.get(input.threadId);
      if (goal?.id !== input.goalId) this.checkReplacement(input.threadId, input.runId);
      if (input.acceptedRunId) this.recordTurn({ ...input, runId: input.acceptedRunId, kind: "continue" });
      const stale = goalSupersededBy(goal, input);
      if (stale && input.turnStatus === "accepted") {
        // A concurrent delivery may have marked the same acceptance before the user replied.
        // Only the first decision determines whether to cancel and release the allowance.
        const alreadyAccepted = this.sql.exec(`SELECT 1 FROM thread_goal_runs
          WHERE goal_id = ? AND run_id = ? AND turn_status = 'accepted'`, input.goalId, input.runId).toArray().length > 0;
        const cancel = !alreadyAccepted;
        if (cancel && input.acceptedRunId) {
          this.recordCancellation({ ...input, runId: input.acceptedRunId, kind: "continue" });
        }
        return { changed: false, stale: alreadyAccepted ? null : stale, cancel };
      }
      const status = stale ? "superseded" : input.turnStatus;
      const changed = this.sql.exec(
        "UPDATE thread_goal_runs SET turn_status = ? WHERE goal_id = ? AND run_id = ? AND epoch = ? AND user_seq = ? AND turn_status = 'pending'",
        status, input.goalId, input.runId, input.epoch, input.userSeq,
      ).rowsWritten > 0;
      if (changed && status === "accepted") {
        this.sql.exec("UPDATE thread_goals SET iterations = iterations + 1, updated_at = ? WHERE thread_id = ?", input.now, input.threadId);
      } else if (changed && status === "refused") {
        this.sql.exec(`UPDATE thread_goals SET status = 'paused', reason = 'refused', detail = ?, updated_at = ?,
          epoch = epoch + 1 WHERE thread_id = ?`, input.detail ?? null, input.now, input.threadId);
      }
      return { changed, stale, cancel: false };
    });
  }
}
