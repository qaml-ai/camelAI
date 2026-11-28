/**
 * Admin API: moving ChatThreadDO threads to the agent runtime.
 *
 *   POST /api/admin/runtime-migration/reconcile-orphans   {"dry_run"?, "limit"?, "after"?}:
 *        delete (or list) runtime agents a move made that neither their
 *        thread's move nor its runtime row holds (agent-runtime/thread-migration.ts),
 *        a page at a time; pass the answer's `next` as `after` for the next page.
 *   POST /api/admin/runtime-migration/dry-run   {"org_id", "thread_id"}: what moving
 *        the thread would import (stats, lossy, bytes), without moving it: no
 *        lease, no agent, and the thread keeps running where it does. Its model's
 *        route and key scope are resolved (and the scope synced) as for a move.
 *   POST /api/admin/runtime-migration/clear-backoff   {"org_id", "thread_id"}: end a
 *        failed move's backoff, so the thread's next open or send tries again.
 *   POST /api/admin/runtime-migration/repair-promoted   {"org_id", "thread_id"?, "dry_run"?, "limit"?, "after"?}:
 *        seed the v2 agent of a thread promoted from v1 with an EMPTY agent
 *        from the history ChatThreadDO holds (agent-runtime/v2-promotion-repair.ts),
 *        one thread or a page of the org's promoted threads; idempotent. A dry
 *        run only says which agents are empty.
 */

import { Hono } from "hono";
import { openApi } from "hono-zod-openapi";
import { z } from "zod";
import type { Env } from "../../types.js";
import type { ChatEnv } from "../../chat-thread/types.js";
import type { OrgThread } from "../../identity/org-do.js";
import { migrateThreadToRuntime, reconcileRuntimeMigrationOrphans } from "../../agent-runtime/thread-migration.js";
import { repairPromotedThreadHistory, repairPromotedThreads } from "../../agent-runtime/v2-promotion-repair.js";
import type { ThreadRuntimeRecord } from "../../identity/org-do.js";
import { getOrgStub } from "./helpers.js";

type HonoEnv = { Bindings: Env };

export const runtimeMigrationRoutes = new Hono<HonoEnv>();

runtimeMigrationRoutes.post(
  "/runtime-migration/reconcile-orphans",
  openApi({
    summary: "Delete (or, on a dry run, list) runtime agents a thread move made and lost track of",
    request: {
      json: z.object({
        dry_run: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        after: z.string().min(1).optional(),
      }),
    },
    responses: { 200: z.record(z.string(), z.unknown()) },
  }),
  async (c) => {
    const { dry_run, limit, after } = c.req.valid("json");
    return c.json(await reconcileRuntimeMigrationOrphans(c.env as unknown as ChatEnv, { dryRun: dry_run, limit, after }));
  },
);

runtimeMigrationRoutes.post(
  "/runtime-migration/dry-run",
  openApi({
    summary: "What moving a thread to the agent runtime would import, without moving it",
    request: { json: z.object({ org_id: z.string().min(1), thread_id: z.string().min(1) }) },
    responses: { 200: z.record(z.string(), z.unknown()), 404: z.record(z.string(), z.unknown()) },
  }),
  async (c) => {
    const { org_id: orgId, thread_id: threadId } = c.req.valid("json");
    const thread = await (getOrgStub(c.env, orgId) as unknown as { getThread(id: string): Promise<OrgThread | null> }).getThread(threadId);
    if (!thread) return c.json({ error: "Thread not found" }, 404);
    const result = await migrateThreadToRuntime(c.env as unknown as ChatEnv, {
      orgId,
      workspaceId: thread.workspace_id,
      threadId,
      userId: thread.created_by || null,
      userName: null,
      userEmail: null,
    }, { dryRun: true });
    return c.json({
      thread: { id: thread.id, title: thread.title, source: thread.source, channel_kind: thread.channel_kind, created_at: thread.created_at, user_message_count: thread.user_message_count },
      result,
    });
  },
);

runtimeMigrationRoutes.post(
  "/runtime-migration/clear-backoff",
  openApi({
    summary: "End a thread's failed-move backoff, so its next open or send tries the move again",
    request: { json: z.object({ org_id: z.string().min(1), thread_id: z.string().min(1) }) },
    responses: { 200: z.record(z.string(), z.unknown()), 404: z.record(z.string(), z.unknown()) },
  }),
  async (c) => {
    const { org_id: orgId, thread_id: threadId } = c.req.valid("json");
    const thread = await (getOrgStub(c.env, orgId) as unknown as { getThread(id: string): Promise<OrgThread | null> }).getThread(threadId);
    if (!thread) return c.json({ error: "Thread not found" }, 404);
    const chat = c.env.CHAT_THREAD.get(c.env.CHAT_THREAD.idFromName(threadId)) as unknown as {
      clearRuntimeMigrationBackoff(): Promise<boolean>;
      runtimeMigrationStatus(): Promise<{ state: string | null; retryAt?: number }>;
    };
    const cleared = await chat.clearRuntimeMigrationBackoff();
    return c.json({ thread_id: threadId, cleared, status: await chat.runtimeMigrationStatus() });
  },
);

runtimeMigrationRoutes.post(
  "/runtime-migration/repair-promoted",
  openApi({
    summary: "Seed the empty v2 agents of threads promoted from v1 with the history ChatThreadDO holds (one thread, or a page of the org's)",
    request: {
      json: z.object({
        org_id: z.string().min(1),
        thread_id: z.string().min(1).optional(),
        dry_run: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        after: z.string().min(1).optional(),
      }),
    },
    responses: { 200: z.record(z.string(), z.unknown()), 404: z.record(z.string(), z.unknown()) },
  }),
  async (c) => {
    const { org_id: orgId, thread_id: threadId, dry_run, limit, after } = c.req.valid("json");
    const env = c.env as unknown as ChatEnv;
    if (threadId) {
      const row = await (getOrgStub(c.env, orgId) as unknown as { getThreadRuntime(id: string): Promise<ThreadRuntimeRecord | null> }).getThreadRuntime(threadId);
      if (!row) return c.json({ error: "Thread has no runtime row" }, 404);
      return c.json({ thread_id: threadId, agent_id: row.agentId, outcome: await repairPromotedThreadHistory(env, orgId, row, { dryRun: dry_run }) });
    }
    return c.json(await repairPromotedThreads(env, orgId, { dryRun: dry_run, limit, after }));
  },
);
