/**
 * Repair for threads promoted from a retired v1 agent to camelRun v2 with an
 * EMPTY v2 agent (ensureLegacyThreadPromotedToV2 before it seeded history):
 * the history ChatThreadDO still holds (the thread up to its move to v1) is
 * imported into the v2 agent, once. Idempotent: a row whose seed is recorded
 * is skipped, an agent that has messages is left as it is (and recorded),
 * and v2's import never doubles a history. Turns made on v1 after the move
 * are not recoverable (they went with v1). One-shot, run by an operator
 * (routes/admin/runtime-migration-routes.ts); nothing calls it on its own.
 */
import type { ChatContextState, ChatEnv } from "../chat-thread/types.js";
import type { ThreadRuntimeRecord } from "../identity/org-do.js";
import { seedV2AgentHistory } from "./thread-runtime.js";
import { v2AgentMessageCount, type HistorySeedRecord } from "./v2-history.js";

export type PromotedRepairOutcome =
  /** Not a v2 row with an agent: nothing to repair here. */
  | { status: "not_v2" }
  /** The row records what its agent was seeded with (or that there was nothing): done before. */
  | { status: "seeded_before"; seed: HistorySeedRecord }
  /** The agent has messages already (a seed this row did not record, or the thread's own turns): recorded, left alone. */
  | { status: "has_history"; messageCount: number }
  /** A dry run: the agent is empty and the DO would be asked for the history. */
  | { status: "would_seed" }
  | { status: "seeded" | "empty" | "already" | "failed"; seed: HistorySeedRecord };

function orgStub(env: ChatEnv, orgId: string) {
  return env.ORG.get(env.ORG.idFromName(orgId)) as unknown as {
    getThread(id: string): Promise<{ workspace_id: string; created_by?: string | null } | null>;
    getThreadRuntime(threadId: string): Promise<ThreadRuntimeRecord | null>;
    listPromotedV2Threads(after: string | null, limit: number): Promise<ThreadRuntimeRecord[]>;
    setThreadRuntimeAgent(threadId: string, update: {
      agentId: string;
      model: string | null;
      keyScope: string | null;
      configured?: Record<string, unknown> | null;
      runtimeVersion?: "v1" | "v2";
    }): Promise<ThreadRuntimeRecord | null>;
  };
}

const SETTLED: ReadonlySet<string> = new Set(["seeded", "already", "empty"]);

function recordedSeed(row: ThreadRuntimeRecord): HistorySeedRecord | null {
  const seed = row.configured?.historySeed;
  return seed && typeof seed === "object" && typeof (seed as { status?: unknown }).status === "string" ? seed as HistorySeedRecord : null;
}

/** Repair one thread's row (see the module comment). */
export async function repairPromotedThreadHistory(
  env: ChatEnv,
  orgId: string,
  row: ThreadRuntimeRecord,
  options: { dryRun?: boolean } = {},
): Promise<PromotedRepairOutcome> {
  if (row.runtimeVersion !== "v2" || !row.agentId) return { status: "not_v2" };
  const recorded = recordedSeed(row);
  if (recorded && SETTLED.has(recorded.status)) return { status: "seeded_before", seed: recorded };
  const org = orgStub(env, orgId);
  const stamp = async (historySeed: HistorySeedRecord) => {
    await org.setThreadRuntimeAgent(row.threadId, {
      agentId: row.agentId!,
      model: row.model,
      keyScope: row.keyScope,
      configured: { ...(row.configured ?? {}), historySeed },
      runtimeVersion: "v2",
    });
  };
  const messageCount = await v2AgentMessageCount(env, row.agentId);
  if (messageCount > 0) {
    if (!options.dryRun) await stamp({ status: "already", messageCount, at: Date.now() });
    return { status: "has_history", messageCount };
  }
  if (options.dryRun) return { status: "would_seed" };
  const thread = await org.getThread(row.threadId);
  if (!thread) return { status: "not_v2" };
  const context: ChatContextState = {
    orgId,
    workspaceId: thread.workspace_id,
    threadId: row.threadId,
    userId: thread.created_by?.trim() || null,
    userName: null,
    userEmail: null,
  };
  const seed = await seedV2AgentHistory(env, context, row.agentId, "repair");
  await stamp(seed);
  return { status: seed.status, seed };
}

export interface PromotedRepairReport {
  scanned: number;
  outcomes: Record<PromotedRepairOutcome["status"], number>;
  threads: Array<{ threadId: string; agentId: string | null; outcome: PromotedRepairOutcome }>;
  /** Pass as `after` for the next page; null when this was the last. */
  next: string | null;
}

/** A page of the org's promoted threads, each repaired (or, on a dry run, inspected). */
export async function repairPromotedThreads(
  env: ChatEnv,
  orgId: string,
  options: { dryRun?: boolean; limit?: number; after?: string | null } = {},
): Promise<PromotedRepairReport> {
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  const rows = await orgStub(env, orgId).listPromotedV2Threads(options.after ?? null, limit);
  const report: PromotedRepairReport = {
    scanned: 0,
    outcomes: { not_v2: 0, seeded_before: 0, has_history: 0, would_seed: 0, seeded: 0, empty: 0, already: 0, failed: 0 },
    threads: [],
    next: rows.length === limit ? rows[rows.length - 1].threadId : null,
  };
  for (const row of rows) {
    report.scanned++;
    let outcome: PromotedRepairOutcome;
    try {
      outcome = await repairPromotedThreadHistory(env, orgId, row, options);
    } catch (error) {
      outcome = { status: "failed", seed: { status: "failed", error: error instanceof Error ? error.message : String(error), at: Date.now() } };
    }
    report.outcomes[outcome.status]++;
    report.threads.push({ threadId: row.threadId, agentId: row.agentId, outcome });
  }
  return report;
}
