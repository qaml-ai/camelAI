import {
  GOAL_BLOCK_REASON_MAX_CHARS,
  GOAL_RESUME_EXTRA_ITERATIONS,
  GOAL_SUMMARY_MAX_CHARS,
  type ThreadGoal,
  type ThreadGoalReason,
  type ThreadGoalStatus,
} from "../../../../../src/lib/thread-goal";

type GoalKey = { threadId: string; goalId: string };
type GoalRow = { [K in keyof ThreadGoal]: ThreadGoal[K] };
type RunRow = {
  goal_id: string;
  run_id: string;
  created_at: number;
  decision: "continue" | "capped" | "not_active";
  iteration: number | null;
  continuation_key: string | null;
  turn_status: "pending" | "accepted" | "refused" | null;
};
type Claim =
  | { action: "replay"; goal: ThreadGoal; row: RunRow }
  | { action: "not_active"; goal: ThreadGoal | null }
  | { action: "capped"; goal: ThreadGoal }
  | { action: "continue"; goal: ThreadGoal; iteration: number; continuationKey: string };

export class OrgThreadGoals {
  constructor(private readonly storage: DurableObjectStorage) {}

  private get sql() { return this.storage.sql; }

  static ensureSchema(sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS thread_goals (
      thread_id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, objective TEXT NOT NULL, status TEXT NOT NULL,
      reason TEXT, detail TEXT, summary TEXT, started_by TEXT NOT NULL, start_message_id TEXT NOT NULL,
      iterations INTEGER NOT NULL DEFAULT 0, max_iterations INTEGER NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS thread_goal_runs (
      goal_id TEXT NOT NULL, run_id TEXT NOT NULL, decision TEXT NOT NULL, iteration INTEGER,
      continuation_key TEXT, turn_status TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (goal_id, run_id)
    )`);
  }

  get(threadId: string): ThreadGoal | null {
    return this.sql.exec<GoalRow>(`SELECT thread_id AS threadId, goal_id AS id, objective, status,
      reason, detail, summary, started_by AS startedBy, iterations, max_iterations AS maxIterations,
      created_at AS createdAt, updated_at AS updatedAt, completed_at AS completedAt
      FROM thread_goals WHERE thread_id = ?`, threadId).toArray()[0] ?? null;
  }

  start(input: { threadId: string; objective: string; startedBy: string; startMessageId: string; maxIterations: number; now: number }) {
    const { threadId, startMessageId, objective, startedBy, maxIterations, now } = input;
    return this.storage.transactionSync(() => {
      const current = this.sql.exec<{ goal_id: string; start_message_id: string }>(
        "SELECT goal_id, start_message_id FROM thread_goals WHERE thread_id = ?", threadId,
      ).toArray()[0];
      if (current?.start_message_id === startMessageId) return { goal: this.get(threadId)!, created: false };
      // Access was checked before this RPC. Deletion can win that race.
      if (!this.sql.exec("SELECT 1 FROM threads WHERE id = ?", threadId).toArray().length) {
        throw new Error("Thread not found");
      }
      if (current) this.sql.exec("DELETE FROM thread_goal_runs WHERE goal_id = ?", current.goal_id);
      this.sql.exec(`INSERT OR REPLACE INTO thread_goals
        (thread_id, goal_id, objective, status, started_by, start_message_id, max_iterations, created_at, updated_at)
        VALUES (?, lower(hex(randomblob(8))), ?, 'active', ?, ?, ?, ?, ?)`,
        threadId, objective, startedBy, startMessageId, maxIterations, now, now);
      return { goal: this.get(threadId)!, created: true };
    });
  }

  setStatus(input: GoalKey & { from: ThreadGoalStatus[]; status: ThreadGoalStatus; reason: ThreadGoalReason | null;
    detail?: string | null; now: number; fromReason?: ThreadGoalReason | null; fromUpdatedAt?: number }) {
    return this.storage.transactionSync(() => {
      const goal = this.get(input.threadId);
      if (goal?.id !== input.goalId || !input.from.includes(goal.status) ||
          (input.fromReason !== undefined && input.fromReason !== goal.reason) ||
          (input.fromUpdatedAt !== undefined && input.fromUpdatedAt !== goal.updatedAt)) return null;
      const active = input.status === "active";
      this.sql.exec("UPDATE thread_goals SET status = ?, reason = ?, detail = ?, updated_at = ? WHERE thread_id = ?",
        input.status, active ? null : input.reason, active ? null : input.detail === undefined ? goal.detail : input.detail,
        input.now, input.threadId);
      return this.get(input.threadId);
    });
  }

  complete({ threadId, summary, now }: { threadId: string; summary: string; now: number }) {
    return this.storage.transactionSync(() => {
      const goal = this.get(threadId);
      if (!goal) return null;
      if (goal.status === "completed") return { goal, changed: false };
      this.sql.exec(`UPDATE thread_goals SET status = 'completed', reason = NULL, detail = NULL,
        summary = ?, completed_at = ?, updated_at = ? WHERE thread_id = ?`,
        summary.trim().slice(0, GOAL_SUMMARY_MAX_CHARS), now, now, threadId);
      return { goal: this.get(threadId)!, changed: true };
    });
  }

  block({ threadId, reason, now }: { threadId: string; reason: string; now: number }) {
    return this.storage.transactionSync(() => {
      const goal = this.get(threadId);
      if (!goal || goal.status === "completed" || (goal.status === "blocked" && goal.reason !== "agent")) return null;
      this.sql.exec(`UPDATE thread_goals SET status = 'blocked', reason = 'agent', detail = ?, updated_at = ?
        WHERE thread_id = ?`, reason.trim().slice(0, GOAL_BLOCK_REASON_MAX_CHARS), now, threadId);
      return { goal: this.get(threadId)!, changed: goal.status !== "blocked" };
    });
  }

  resume({ threadId, goalId, now }: GoalKey & { now: number }) {
    return this.storage.transactionSync(() => {
      const previous = this.get(threadId);
      if (previous?.id !== goalId || (previous.status !== "paused" && previous.status !== "blocked")) return null;
      this.sql.exec(`UPDATE thread_goals SET status = 'active', reason = NULL, detail = NULL,
        max_iterations = max_iterations + ?, updated_at = ? WHERE thread_id = ?`,
        previous.reason === "cap" ? GOAL_RESUME_EXTRA_ITERATIONS : 0, now, threadId);
      return { goal: this.get(threadId)!, previous };
    });
  }

  end({ threadId, goalId }: { threadId: string; goalId?: string }) {
    return this.storage.transactionSync(() => {
      const goal = this.get(threadId);
      if (!goal || (goalId !== undefined && goal.id !== goalId)) return null;
      this.sql.exec("DELETE FROM thread_goal_runs WHERE goal_id = ?", goal.id);
      this.sql.exec("DELETE FROM thread_goals WHERE thread_id = ?", threadId);
      return goal;
    });
  }

  purge() {
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM thread_goal_runs");
      this.sql.exec("DELETE FROM thread_goals");
    });
  }

  claim({ threadId, goalId, runId, now }: GoalKey & { runId: string; now: number }): Claim {
    return this.storage.transactionSync(() => {
      const goal = this.get(threadId);
      if (!goal || goal.id !== goalId) return { action: "not_active", goal };
      const row = this.sql.exec<RunRow>(`SELECT goal_id, run_id, created_at, decision, iteration, continuation_key, turn_status
        FROM thread_goal_runs WHERE goal_id = ? AND run_id = ?`, goalId, runId).toArray()[0];
      if (row) return { action: "replay", goal, row };
      if (goal.status !== "active") {
        this.sql.exec("INSERT INTO thread_goal_runs (goal_id, run_id, decision, created_at) VALUES (?, ?, 'not_active', ?)", goalId, runId, now);
        return { action: "not_active", goal };
      }
      if (goal.iterations >= goal.maxIterations) {
        this.sql.exec("UPDATE thread_goals SET status = 'paused', reason = 'cap', detail = NULL, updated_at = ? WHERE thread_id = ?", now, threadId);
        this.sql.exec("INSERT INTO thread_goal_runs (goal_id, run_id, decision, created_at) VALUES (?, ?, 'capped', ?)", goalId, runId, now);
        return { action: "capped", goal: this.get(threadId)! };
      }
      const iteration = goal.iterations + 1;
      const continuationKey = `goal_${goal.id}_${iteration}`;
      this.sql.exec("UPDATE thread_goals SET iterations = ?, updated_at = ? WHERE thread_id = ?", iteration, now, threadId);
      this.sql.exec(`INSERT INTO thread_goal_runs (goal_id, run_id, decision, iteration, continuation_key, turn_status, created_at)
        VALUES (?, ?, 'continue', ?, ?, 'pending', ?)`, goalId, runId, iteration, continuationKey, now);
      return { action: "continue", goal: this.get(threadId)!, iteration, continuationKey };
    });
  }

  mark(input: {
    goalId: string;
    runId: string;
    turnStatus: "accepted" | "refused";
    refusal?: { threadId: string; detail: string; now: number };
  }) {
    return this.storage.transactionSync(() => {
      const changed = this.sql.exec(
        "UPDATE thread_goal_runs SET turn_status = ? WHERE goal_id = ? AND run_id = ? AND turn_status = 'pending'",
        input.turnStatus, input.goalId, input.runId,
      ).rowsWritten > 0;
      // Both writes must survive together. A paused goal skips the claim on redelivery.
      if (changed && input.turnStatus === "refused" && input.refusal) {
        const { threadId, detail, now } = input.refusal;
        this.sql.exec(`UPDATE thread_goals SET status = 'paused', reason = 'refused', detail = ?, updated_at = ?
          WHERE thread_id = ? AND goal_id = ? AND status = 'active'`, detail, now, threadId, input.goalId);
      }
      return changed;
    });
  }
}
