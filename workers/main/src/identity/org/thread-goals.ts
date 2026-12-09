import {
  GOAL_BLOCK_REASON_MAX_CHARS,
  GOAL_RESUME_EXTRA_ITERATIONS,
  GOAL_SUMMARY_MAX_CHARS,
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

type TurnKind = "start" | "continue" | "resume" | "reminder" | "input_resume";
type RunRow = {
  goal_id: string;
  run_id: string;
  epoch: number;
  user_seq: number;
  attempt: number;
  decision: "continue" | "capped" | "not_active";
  iteration: number | null;
  continuation_key: string | null;
  turn_status: "pending" | "accepted" | "refused" | "superseded" | null;
};
type Claim =
  | { action: "replay"; goal: GoalRow; row: RunRow }
  | { action: "not_active"; goal: GoalRow | null }
  | { action: "capped"; goal: GoalRow }
  | { action: "continue"; goal: GoalRow; iteration: number; continuationKey: string };

const goalColumns = ["thread_id", "goal_id", "objective", "status", "reason", "detail", "summary",
  "started_by", "start_message_id", "iterations", "max_iterations", "created_at", "updated_at",
  "completed_at", "epoch", "user_seq", "replaced_goal_json", "pending_resume_key"] as const;

export class OrgThreadGoals {
  constructor(private readonly storage: DurableObjectStorage) {}

  private get sql() { return this.storage.sql; }

  static ensureSchema(sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS thread_goals (
      thread_id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, objective TEXT NOT NULL, status TEXT NOT NULL,
      reason TEXT, detail TEXT, summary TEXT, started_by TEXT NOT NULL, start_message_id TEXT NOT NULL,
      iterations INTEGER NOT NULL DEFAULT 0, max_iterations INTEGER NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER,
      epoch INTEGER NOT NULL DEFAULT 1, user_seq INTEGER NOT NULL DEFAULT 0, replaced_goal_json TEXT, pending_resume_key TEXT
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS thread_goal_runs (
      goal_id TEXT NOT NULL, run_id TEXT NOT NULL, epoch INTEGER NOT NULL, user_seq INTEGER NOT NULL,
      decision TEXT NOT NULL, attempt INTEGER NOT NULL, iteration INTEGER, continuation_key TEXT, turn_status TEXT,
      created_at INTEGER NOT NULL, PRIMARY KEY (goal_id, run_id)
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS thread_goal_turns (
      goal_id TEXT NOT NULL, run_id TEXT NOT NULL, epoch INTEGER NOT NULL, kind TEXT NOT NULL,
      created_at INTEGER NOT NULL, PRIMARY KEY (goal_id, run_id)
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

  start(input: { threadId: string; objective: string; startedBy: string; startMessageId: string; maxIterations: number; now: number }) {
    const { threadId, startMessageId, objective, startedBy, maxIterations, now } = input;
    return this.storage.transactionSync(() => {
      const used = this.sql.exec<{ goal_id: string }>(
        "SELECT goal_id FROM thread_goal_starts WHERE thread_id = ? AND start_message_id = ?", threadId, startMessageId,
      ).toArray()[0];
      if (used) {
        const goal = this.get(threadId);
        if (goal?.id !== used.goal_id) return { goal: null, created: false };
        const startTurn = this.sql.exec<{ run_id: string }>(
          "SELECT run_id FROM thread_goal_turns WHERE goal_id = ? AND kind = 'start' LIMIT 1", goal.id,
        ).toArray()[0];
        return { goal, created: false, runId: startTurn?.run_id };
      }
      if (!this.sql.exec("SELECT 1 FROM threads WHERE id = ?", threadId).toArray().length) throw new Error("Thread not found");
      const previous = this.sql.exec("SELECT * FROM thread_goals WHERE thread_id = ?", threadId).toArray()[0];
      this.sql.exec(`INSERT OR REPLACE INTO thread_goals
        (thread_id, goal_id, objective, status, started_by, start_message_id, max_iterations, created_at, updated_at, replaced_goal_json)
        VALUES (?, lower(hex(randomblob(8))), ?, 'active', ?, ?, ?, ?, ?, ?)`,
        threadId, objective, startedBy, startMessageId, maxIterations, now, now, previous ? JSON.stringify(previous) : null);
      const goal = this.get(threadId)!;
      this.sql.exec("INSERT INTO thread_goal_starts VALUES (?, ?, ?, ?)", threadId, startMessageId, goal.id, now);
      return { goal, created: true };
    });
  }

  finishStart(key: GoalKey & { runId: string | null; now: number }) {
    return this.storage.transactionSync(() => {
      const { threadId, goalId, epoch, runId, now } = key;
      const row = this.sql.exec<{ replaced_goal_json: string | null }>(
        "SELECT replaced_goal_json FROM thread_goals WHERE thread_id = ? AND goal_id = ?", threadId, goalId,
      ).toArray()[0];
      if (!row) return;
      if (runId) {
        this.recordTurn({ threadId, goalId, epoch, runId, kind: "start", now });
        if (row.replaced_goal_json) {
          this.clearHistory(threadId, goalId);
          this.sql.exec("UPDATE thread_goals SET replaced_goal_json = NULL WHERE thread_id = ?", threadId);
        }
      } else {
        if (this.get(threadId)?.epoch !== epoch ||
            this.sql.exec("SELECT 1 FROM thread_goal_turns WHERE goal_id = ? AND kind = 'start'", goalId).toArray().length) return;
        this.sql.exec("DELETE FROM thread_goals WHERE thread_id = ?", threadId);
        this.sql.exec("DELETE FROM thread_goal_runs WHERE goal_id = ?", goalId);
        this.sql.exec("DELETE FROM thread_goal_turns WHERE goal_id = ?", goalId);
        if (row.replaced_goal_json) {
          const previous = JSON.parse(row.replaced_goal_json);
          this.sql.exec(`INSERT INTO thread_goals (${goalColumns.join(",")}) VALUES (${goalColumns.map(() => "?").join(",")})`,
            ...goalColumns.map(column => previous[column]));
        }
      }
    });
  }

  recordTurn(input: GoalKey & { runId: string; kind: TurnKind; now: number }) {
    // A late POST response must not recreate the history of a deleted goal or
    // downgrade a v1 run a newer steer has already associated with this goal.
    this.sql.exec(`INSERT INTO thread_goal_turns (goal_id, run_id, epoch, kind, created_at)
      SELECT goal_id, ?, ?, ?, ? FROM thread_goals WHERE thread_id = ? AND goal_id = ?
      ON CONFLICT(goal_id, run_id) DO UPDATE SET epoch = excluded.epoch, kind = excluded.kind
      WHERE excluded.epoch > thread_goal_turns.epoch`,
      input.runId, input.epoch, input.kind, input.now, input.threadId, input.goalId);
  }

  hasTurn(goalId: string, epoch: number, runId: string) {
    return !!this.sql.exec("SELECT 1 FROM thread_goal_turns WHERE goal_id = ? AND run_id = ? AND epoch = ?",
      goalId, runId, epoch).toArray().length;
  }

  private replacingTurn(threadId: string, runId: string) {
    return !!this.sql.exec(`SELECT 1 FROM thread_goals g JOIN thread_goal_turns t
      ON t.goal_id = json_extract(g.replaced_goal_json, '$.goal_id')
      AND t.epoch = json_extract(g.replaced_goal_json, '$.epoch')
      WHERE g.thread_id = ? AND t.run_id = ?`, threadId, runId).toArray().length;
  }

  private checkReplacement(threadId: string, runId: string) {
    if (this.replacingTurn(threadId, runId)) throw new Error("This goal is being replaced. Try again in a moment.");
  }

  getForEvent(threadId: string, run: { id: string; v1Started: boolean }) {
    const goal = this.get(threadId);
    if (!goal) return null;
    if (this.replacingTurn(threadId, run.id)) return { ...goal, replacingTurn: true as const };
    // Redelivery can arrive after a failed submission was superseded by a control or a reply.
    this.sql.exec(`UPDATE thread_goal_runs SET turn_status = 'superseded'
      WHERE goal_id = ? AND run_id = ? AND turn_status = 'pending' AND (epoch != ? OR user_seq != ? OR ? != 'active')`,
      goal.id, run.id, goal.epoch, goal.userSeq, goal.status);
    if (run.v1Started && goal.status === "blocked" && goal.reason === "input") return goal;
    const turn = this.sql.exec<{ pendingKey: string | null }>(`SELECT r.continuation_key AS pendingKey FROM thread_goal_turns t
      LEFT JOIN thread_goal_runs r ON r.goal_id = t.goal_id AND r.run_id = t.run_id AND r.turn_status = 'pending'
      WHERE t.goal_id = ? AND t.epoch = ? AND t.run_id = ?`, goal.id, goal.epoch, run.id).toArray()[0];
    if (!turn) return null;
    return turn.pendingKey ? { ...goal, pendingContinuationKey: turn.pendingKey } : goal;
  }

  beginReply(threadId: string, now: number) {
    return this.storage.transactionSync(() => {
      const previous = this.get(threadId);
      if (!previous || (previous.status !== "active" && previous.status !== "blocked")) return null;
      if (previous.status === "active") return { goal: previous, previous };
      this.sql.exec(`UPDATE thread_goals SET epoch = epoch + ?,
        status = 'active', reason = NULL, detail = NULL, updated_at = ? WHERE thread_id = ?`,
        previous.reason === "agent" ? 1 : 0, now, threadId);
      return { goal: this.get(threadId)!, previous };
    });
  }

  finishReply(input: GoalKey & { runId: string; now: number }) {
    this.storage.transactionSync(() => {
      this.recordTurn({ ...input, kind: "reminder" });
      this.sql.exec(`UPDATE thread_goals SET user_seq = user_seq + 1, updated_at = ?
        WHERE thread_id = ? AND goal_id = ? AND epoch = ?`, input.now, input.threadId, input.goalId, input.epoch);
    });
  }

  setStatus(input: GoalKey & { from: ThreadGoalStatus[]; status: ThreadGoalStatus; reason: ThreadGoalReason | null;
    detail?: string | null; now: number; fromReason?: ThreadGoalReason | null; fromUpdatedAt?: number; userSeq?: number; inputResumeRunId?: string; eventRunId?: string }) {
    return this.storage.transactionSync(() => {
      const goal = this.get(input.threadId);
      if (goal?.id !== input.goalId && input.eventRunId) this.checkReplacement(input.threadId, input.eventRunId);
      if (goal?.id !== input.goalId || goal.epoch !== input.epoch || !input.from.includes(goal.status) ||
          (input.fromReason !== undefined && input.fromReason !== goal.reason) ||
          (input.userSeq !== undefined && input.userSeq !== goal.userSeq) ||
          (input.fromUpdatedAt !== undefined && input.fromUpdatedAt !== goal.updatedAt)) return null;
      if (input.inputResumeRunId) {
        this.recordTurn({ ...input, kind: "input_resume", runId: input.inputResumeRunId });
      }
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

  resume({ threadId, goalId, epoch, startedBy, now }: GoalKey & { startedBy: string; now: number }) {
    return this.storage.transactionSync(() => {
      const previous = this.get(threadId);
      if (previous?.id !== goalId || previous.epoch !== epoch || (previous.status !== "paused" && previous.status !== "blocked")) return null;
      const { pendingResumeKey } = this.sql.exec<{ pendingResumeKey: string | null }>(
        `UPDATE thread_goals SET status = 'active', reason = NULL, detail = NULL, started_by = ?, epoch = epoch + 1,
         max_iterations = max_iterations + ?, updated_at = ? WHERE thread_id = ? RETURNING pending_resume_key AS pendingResumeKey`,
        startedBy, previous.reason === "cap" ? GOAL_RESUME_EXTRA_ITERATIONS : 0, now, threadId).one();
      return { goal: this.get(threadId)!, previous, pendingResumeKey };
    });
  }

  finishResume(input: GoalKey & { userSeq: number; requestId: string; now: number } &
    ({ runId: string } | { detail: string; unconfirmed?: boolean })) {
    return this.storage.transactionSync(() => {
      if ("runId" in input) {
        this.recordTurn({ ...input, kind: "resume" });
      } else {
        const paused = this.sql.exec(`UPDATE thread_goals SET status = 'paused', reason = 'refused', detail = ?,
          pending_resume_key = ?, updated_at = ?, epoch = epoch + 1
          WHERE thread_id = ? AND goal_id = ? AND epoch = ? AND user_seq = ? AND status = 'active'`,
          input.detail, input.unconfirmed ? input.requestId : null, input.now,
          input.threadId, input.goalId, input.epoch, input.userSeq).rowsWritten > 0;
        if (paused || input.unconfirmed) return paused;
      }
      // A definite response resolves this request even if the goal was paused again during the POST.
      this.sql.exec(`UPDATE thread_goals SET pending_resume_key = NULL
        WHERE thread_id = ? AND goal_id = ? AND pending_resume_key = ?`, input.threadId, input.goalId, input.requestId);
      return "runId" in input;
    });
  }

  private clearHistory(threadId: string, keepGoalId = "") {
    for (const table of ["thread_goal_runs", "thread_goal_turns"]) {
      this.sql.exec(`DELETE FROM ${table} WHERE goal_id IN
        (SELECT goal_id FROM thread_goal_starts WHERE thread_id = ? AND goal_id != ?)`, threadId, keepGoalId);
    }
  }

  end({ threadId, goalId, epoch }: GoalKey) {
    return this.storage.transactionSync(() => {
      const goal = this.get(threadId);
      if (goal?.id !== goalId || goal.epoch !== epoch) return null;
      this.clearHistory(threadId);
      this.sql.exec("DELETE FROM thread_goals WHERE thread_id = ?", threadId);
      return goal;
    });
  }

  deleteThread(threadId: string) {
    this.storage.transactionSync(() => {
      this.clearHistory(threadId);
      this.sql.exec("DELETE FROM thread_goal_starts WHERE thread_id = ?", threadId);
      this.sql.exec("DELETE FROM thread_goals WHERE thread_id = ?", threadId);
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

  claim({ threadId, goalId, epoch, userSeq, runId, now }: GoalKey & { userSeq: number; runId: string; now: number }): Claim {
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
        return { action: "replay", goal, row };
      }
      if (goal.status !== "active" || goal.epoch !== epoch || goal.userSeq !== userSeq || !this.hasTurn(goalId, epoch, runId))
        return { action: "not_active", goal };
      const { attempt } = this.sql.exec<{ attempt: number }>(
        "SELECT COUNT(*) + 1 AS attempt FROM thread_goal_runs WHERE goal_id = ?", goalId).one();
      if (goal.iterations >= goal.maxIterations) {
        this.sql.exec("UPDATE thread_goals SET status = 'paused', reason = 'cap', detail = NULL, updated_at = ?, epoch = epoch + 1 WHERE thread_id = ?", now, threadId);
        this.sql.exec(`INSERT INTO thread_goal_runs (goal_id, run_id, epoch, user_seq, attempt, decision, created_at)
          VALUES (?, ?, ?, ?, ?, 'capped', ?)`, goalId, runId, epoch, userSeq, attempt, now);
        return { action: "capped", goal: this.get(threadId)! };
      }
      const iteration = goal.iterations + 1;
      const continuationKey = `goal_${goal.id}_${epoch}_${iteration}_${attempt}`;
      this.sql.exec(`INSERT INTO thread_goal_runs (goal_id, run_id, epoch, user_seq, attempt, decision, iteration, continuation_key, turn_status, created_at)
        VALUES (?, ?, ?, ?, ?, 'continue', ?, ?, 'pending', ?)`, goalId, runId, epoch, userSeq, attempt, iteration, continuationKey, now);
      return { action: "continue", goal, iteration, continuationKey };
    });
  }

  mark(input: GoalKey & { userSeq: number; runId: string; acceptedRunId?: string; turnStatus: "accepted" | "refused" | "superseded"; detail?: string; now: number }) {
    return this.storage.transactionSync(() => {
      const goal = this.get(input.threadId);
      if (goal?.id !== input.goalId) this.checkReplacement(input.threadId, input.runId);
      if (input.acceptedRunId) this.recordTurn({ ...input, runId: input.acceptedRunId, kind: "continue" });
      const stale = goalSupersededBy(goal, input);
      const changedEpochOrGoal = goal?.id !== input.goalId || goal.epoch !== input.epoch;
      if (stale && input.turnStatus === "accepted") {
        // A concurrent delivery may have marked the same acceptance before the user replied.
        // Only the first decision determines whether to cancel and release the allowance.
        const alreadyAccepted = this.sql.exec(`SELECT 1 FROM thread_goal_runs
          WHERE goal_id = ? AND run_id = ? AND turn_status = 'accepted'`, input.goalId, input.runId).toArray().length > 0;
        return { changed: false, stale: alreadyAccepted ? null : stale, changedEpochOrGoal };
      }
      const status = stale ? "superseded" : input.turnStatus;
      const changed = this.sql.exec(
        "UPDATE thread_goal_runs SET turn_status = ? WHERE goal_id = ? AND run_id = ? AND epoch = ? AND user_seq = ? AND turn_status = 'pending'",
        status, input.goalId, input.runId, input.epoch, input.userSeq,
      ).rowsWritten > 0;
      if (changed && status === "accepted") {
        // Concurrent deliveries of different run ends can reserve the same iteration.
        this.sql.exec(`UPDATE thread_goals SET iterations = MAX(iterations,
          (SELECT iteration FROM thread_goal_runs WHERE goal_id = ? AND run_id = ?)), updated_at = ? WHERE thread_id = ?`,
          input.goalId, input.runId, input.now, input.threadId);
      } else if (changed && status === "refused") {
        this.sql.exec(`UPDATE thread_goals SET status = 'paused', reason = 'refused', detail = ?, updated_at = ?,
          epoch = epoch + 1 WHERE thread_id = ?`, input.detail ?? null, input.now, input.threadId);
      }
      return { changed, stale, changedEpochOrGoal };
    });
  }
}
