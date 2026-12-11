/**
 * Access for the routes of threads that run directly on the hosted agent
 * runtime (plans/runtime-threads-direct.md §4.1): the session, then one
 * OrgDO call that checks the user may use the thread (member, full workspace
 * access, thread in workspace) and returns its runtime row.
 */
import type { AppLoadContext } from "react-router";
import type { OrgRole } from "@/types";
import { requestTabWorkspace, resolveTabWorkspace } from "./tab-workspace.server";
import { getWorkspaceOrgId } from "./workspace-org.server";
import { isOrgMember, orgSsoRequiredResponse, orgSsoRequirementDenial } from "./org-entry.server";
import { requireSession } from "@/lib/auth.server";
import { getEnv } from "@/lib/cloudflare.server";
import { getAuthEnv } from "@/lib/auth-helpers";
import type { ChatContextState, ChatEnv } from "../../workers/main/src/chat-thread/types";
import type { OrgChatWebSocketAccessResult, ThreadRuntimeRecord } from "../../workers/main/src/identity/org-do";
import {
  ensureLegacyThreadPromotedToV2,
  mintRuntimeBrowserToken,
  pinNewThreadToRuntime,
  runtimeHistoryPage,
  prewarmThreadAgent,
  type RuntimeThreadSender,
} from "../../workers/main/src/agent-runtime/thread-runtime";
import type { ThreadGoal } from "@/lib/thread-goal";
import type { RuntimeThreadSeed } from "@/lib/use-runtime-thread";
import { recordRuntimeMigration, recordRuntimePromotionFailure, recordRuntimeTokenMintFailure, recordRuntimeSeedHistoryFailure } from "../../workers/main/src/agent-runtime/runtime-thread-telemetry";
import { classifyMove, migrateThreadToRuntime, type UnmovableReason } from "../../workers/main/src/agent-runtime/thread-migration";
import type { ChatThreadReadOnlyHistory } from "../../workers/main/src/chat-thread-do";
import { normalizePreviewTabs } from "../../workers/main/src/chat-thread/preview-state";
import { goalModeEnabled, requireSameOriginJson, runtimeReadProxyBase, startErrorStillCurrent } from "@/lib/agent-runtime-shared";
import { v2HistoryPage } from "../../workers/main/src/agent-runtime/v2-thread-read";
import { ENTERPRISE_OIDC_AUTH_SOURCE } from "../../workers/main/src/signed-session";

export interface RuntimeThreadAccess {
  role?: OrgRole;
  env: ChatEnv;
  context: ChatContextState;
  sender: RuntimeThreadSender;
  ssoSessionExpiresAt?: number;
  /** Null for a thread still on ChatThreadDO (not moved to the runtime yet). */
  row: ThreadRuntimeRecord | null;
}

function json(error: string, status: number): Response {
  return Response.json({ error }, { status });
}

/**
 * The caller's access to `threadId` in `workspaceId` (default: the session's
 * workspace). Throws a JSON Response (400/403/404) when there is none.
 */
export async function requireRuntimeThreadAccess(
  request: Request,
  loadContext: AppLoadContext,
  threadId: string | undefined,
  workspaceId?: string | null,
): Promise<RuntimeThreadAccess> {
  requireSameOriginJson(request);
  const { session: cookie, sessionId } = await requireSession(request, loadContext, { cookieOnly: true });
  const env = getEnv(loadContext);
  const authEnv = getAuthEnv(env);
  const id = threadId?.trim();
  if (!id) throw json("Thread ID required", 400);
  const validate = async (orgId: string, workspace: string): Promise<OrgChatWebSocketAccessResult> => {
    const access = await authEnv.ORG.get(authEnv.ORG.idFromName(orgId))
      .validateChatWebSocketAccess(cookie.user_id, workspace, id, cookie);
    if (!access.ok && access.reason === "sso_required") {
      throw orgSsoRequiredResponse(request, access.orgSlug);
    }
    return access;
  };
  const pin = requestTabWorkspace(request);
  const requestedWorkspace = workspaceId?.trim();
  // A successful thread check also authorizes a matching cookie pin. On a
  // refusal, resolve the pin normally to preserve stale-write and GET fallback
  // behavior. The local bypass still goes through the pin's ban check.
  const pinMatchesCookie = pin?.orgId === cookie.org_id && pin.workspaceId === cookie.workspace_id;
  const pinTargetsThread = !requestedWorkspace || requestedWorkspace === cookie.workspace_id;
  const cookiePinAccess = sessionId !== "local-dev" && cookie.workspace_id && pinMatchesCookie && pinTargetsThread
    ? await validate(cookie.org_id, cookie.workspace_id) : null;
  const session = cookiePinAccess?.ok ? cookie : await resolveTabWorkspace(request, env, cookie);
  let orgId = session.org_id;
  const workspace = requestedWorkspace || session.workspace_id;
  if (!orgId || !workspace) throw json("No workspace selected", 400);
  // Native file links and private-runtime reads carry their workspace in the
  // URL. A different org's cookie still has to authorize that target.
  if (request.method === "GET" && workspaceId && workspaceId !== session.workspace_id && !pin) {
    const targetOrg = await getWorkspaceOrgId(env, workspaceId);
    // Validation below covers only the target. A native cross-org link also
    // requires entry to the original session org.
    if (targetOrg !== orgId && session === cookie && !await isOrgMember(env, cookie.user_id, orgId)) {
      throw json("Organization unavailable", 403);
    }
    const effective = await resolveTabWorkspace(request, env, session, { orgId: targetOrg, workspaceId });
    orgId = effective.org_id;
  }
  const access = cookiePinAccess ?? await validate(orgId, workspace);
  if (!access.ok) {
    if (access.reason === "forbidden") throw json("Forbidden", 403);
    throw json(access.reason === "thread_not_found" ? "Thread not found" : "Workspace not found", 404);
  }
  // An OrgDO on the previous version did not check the browser credential.
  if (!access.ssoRequirementChecked) {
    const denial = await orgSsoRequirementDenial(request, env, cookie, access.orgId);
    if (denial) throw denial;
  }
  return {
    env: env as unknown as ChatEnv,
    role: access.role,
    context: {
      threadId: id,
      workspaceId: access.workspaceId,
      orgId: access.orgId,
      userId: session.user_id,
      userName: session.user_name ?? null,
      userEmail: session.user_email ?? null,
    },
    sender: {
      userId: session.user_id,
      userName: session.user_name ?? null,
      userEmail: session.user_email ?? null,
    },
    ssoSessionExpiresAt: cookie.auth_source === ENTERPRISE_OIDC_AUTH_SOURCE ? cookie.expires_at ?? undefined : undefined,
    row: access.runtime ?? null,
  };
}

/** As requireRuntimeThreadAccess, for a thread that must run on the runtime (409 otherwise). */
export async function requireRuntimeThread(
  request: Request,
  loadContext: AppLoadContext,
  threadId: string | undefined,
  workspaceId?: string | null,
): Promise<RuntimeThreadAccess & { row: ThreadRuntimeRecord }> {
  const access = await requireRuntimeThreadAccess(request, loadContext, threadId, workspaceId);
  if (!access.row) throw json("This thread does not run on the agent runtime", 409);
  return access as RuntimeThreadAccess & { row: ThreadRuntimeRecord };
}

/** A route's workspace: `workspaceId` from the query or JSON body, when the tab's workspace is not the session's. */
export function requestWorkspaceId(request: Request, body?: unknown): string | null {
  const fromQuery = new URL(request.url).searchParams.get("workspaceId");
  if (fromQuery?.trim()) return fromQuery.trim();
  const fromBody = body && typeof body === "object" ? (body as { workspaceId?: unknown }).workspaceId : undefined;
  return typeof fromBody === "string" && fromBody.trim() ? fromBody.trim() : null;
}

const SEED_REQUEST_TIMEOUT_MS = 8_000;
const SEED_HISTORY_BUDGET_MS = 12_000;

/**
 * What a runtime thread's page loads server-side for first paint, with no
 * DO: its saved preview tabs, and (once it has an agent) a browser token and
 * the newest page of history, read in parallel.
 */
export async function loadRuntimeThreadSeed(
  env: ChatEnv,
  input: { orgId: string; workspaceId: string; threadId: string; userId: string; row: ThreadRuntimeRecord },
): Promise<{ seed: RuntimeThreadSeed; error: string | null }> {
  const org = env.ORG.get(env.ORG.idFromName(input.orgId)) as unknown as {
    getThreadGoal(threadId: string): Promise<ThreadGoal | null>;
    getThreadUiState(threadId: string): Promise<{ preview: Record<string, unknown> | null; previewVersion: number } | null>;
  };
  const row = input.row.runtimeVersion === "v2" || !input.row.agentId || typeof ensureLegacyThreadPromotedToV2 !== "function"
    ? input.row
    : (await ensureLegacyThreadPromotedToV2(
        env,
        {
          threadId: input.threadId,
          workspaceId: input.workspaceId,
          orgId: input.orgId,
          userId: input.userId,
          userName: null,
          userEmail: null,
        },
        input.row,
        input.userId,
      ).catch((error: unknown) => {
        // The page still seeds from the v1 row; a silent catch here left the
        // follow-on token mint's `not_configured` as the only visible symptom.
        recordRuntimePromotionFailure(env, input, error);
        return input.row;
      })) ?? input.row;
  const agentId = row.agentId;
  const [uiState, reads, startError, goal] = await Promise.all([
    org.getThreadUiState(input.threadId).catch(() => null),
    agentId
      ? Promise.all([
          mintRuntimeBrowserToken(env, { ...row, agentId }, input.userId, runtimeReadProxyBase(input.threadId, input.workspaceId), AbortSignal.timeout(SEED_REQUEST_TIMEOUT_MS)).then(
            (token) => ({ token, error: null }),
            (error: unknown) => {
              recordRuntimeTokenMintFailure(env, input, "page_seed", { error });
              return { token: null, error: "Can't reach the agent service. Try again in a moment." };
            },
          ),
          loadSeedHistory(env, agentId, input, row.runtimeVersion),
        ]).then(([tokenResult, page]) => ({ ...tokenResult, page }))
      : Promise.resolve({ token: null, page: null, error: null }),
    runtimeStartError(org, input.threadId),
    // The goal bar refetches on its own; a failed read must not fail the page.
    row.goalId && goalModeEnabled(env) ? org.getThreadGoal(input.threadId).catch((error: unknown) => {
      console.warn("[runtime-thread] could not read the thread's goal for the page seed", error);
      return null;
    }) : null,
  ]);
  const { tabs: previewTabs, activeTabId } = normalizePreviewTabs(
    uiState?.preview?.tabs,
    uiState?.preview?.activeTabId,
    input.workspaceId,
    input.threadId,
  );
  return {
    seed: {
      goal,
      agentId,
      token: reads.token?.token ?? null,
      expiresAt: reads.token?.expiresAt ?? null,
      url: reads.token?.url ?? null,
      page: reads.page ? { entries: reads.page.entries, next: reads.page.next } : null,
      previewTabs,
      activeTabId,
      previewVersion: uiState?.previewVersion ?? 0,
      startError: startErrorStillCurrent(startError, reads.page?.entries ?? []),
    },
    error: reads.error,
  };
}

/** One timeout retry, using only what remains of the seed's 12-second budget. */
async function loadSeedHistory(
  env: ChatEnv,
  agentId: string,
  context: { orgId: string; workspaceId: string; threadId: string; userId: string },
  version?: "v2",
): Promise<Awaited<ReturnType<typeof runtimeHistoryPage>> | null> {
  const deadline = Date.now() + SEED_HISTORY_BUDGET_MS;
  for (let attempt = 0; attempt < 2; attempt++) {
    const signal = AbortSignal.timeout(Math.min(SEED_REQUEST_TIMEOUT_MS, deadline - Date.now()));
    try {
      // ~256 KB first paint; older pages load from the browser. Runtimes before maxBytes ignore it.
      return version === "v2"
        ? await v2HistoryPage(env, agentId, { limit: 50, signal })
        : await runtimeHistoryPage(env, agentId, { limit: 50, maxBytes: 262_144, signal });
    } catch (error) {
      recordRuntimeSeedHistoryFailure(env, context, signal.aborted ? signal.reason : error);
      if (!signal.aborted || attempt > 0 || deadline - Date.now() < 1_000) return null;
    }
  }
  return null;
}

/** Why a runtime thread's first message was refused, as an earlier release recorded it on the thread, or null. */
async function runtimeStartError(
  org: unknown,
  threadId: string,
): Promise<{ id: string; error: string; at: number } | null> {
  const thread = await (org as { getThread(id: string): Promise<{ last_chat_error_at?: number | null; last_chat_error_message?: string | null } | null> })
    .getThread(threadId)
    .catch(() => null);
  const message = thread?.last_chat_error_message?.trim();
  if (!message) return null;
  const at = thread?.last_chat_error_at ?? 0;
  return { id: `rt-start:${at}`, error: message, at };
}

/** How long opening a thread waits for its move to the runtime before the page shows it moving. */
const MIGRATE_ON_OPEN_WAIT_MS = 8_000;

/**
 * A thread still on ChatThreadDO, as its page finds it when opened:
 *
 *   runtime   moved now, or already: open it there;
 *   moving    the move is under way: the page waits and polls;
 *   retrying  it failed for now: the page says when it is tried again
 *             (`retryAt`, null: now, if asked) and offers to retry;
 *   blocked   it cannot move until something is set up (`message`);
 *   readonly  it never will (`reason`): the page shows its history read-only.
 */
export type UnmovedThreadOpen =
  | { state: "runtime"; row: ThreadRuntimeRecord }
  | { state: "moving" }
  | { state: "retrying"; retryAt: number | null }
  | { state: "blocked"; message: string }
  | { state: "readonly"; reason: UnmovableReason | "gone" };

/**
 * Move a thread still on ChatThreadDO to the runtime as it is opened, waiting
 * at most `waitMs` for the move (it finishes in the background otherwise, and
 * the page's poll finds it moved). A person opening it, or pressing retry
 * (`retryBackoff`), ends a backoff after a transient failure: the move is
 * tried at once rather than when the timer says.
 */
export async function openUnmovedThread(
  loadContext: AppLoadContext,
  context: ChatContextState,
  waitUntil: (promise: Promise<unknown>) => void,
  waitMs = MIGRATE_ON_OPEN_WAIT_MS,
  options: { retryBackoff?: boolean } = { retryBackoff: true },
): Promise<UnmovedThreadOpen> {
  const env = getEnv(loadContext) as unknown as ChatEnv;
  const move = migrateThreadToRuntime(env, context, { retryBackoff: options.retryBackoff }).then(async (result): Promise<UnmovedThreadOpen> => {
    recordRuntimeMigration(env, context, result);
    const outcome = classifyMove(result);
    switch (outcome.state) {
      case "runtime":
        return { state: "runtime", row: outcome.row };
      case "moving":
        return { state: "moving" };
      case "retrying":
        return { state: "retrying", retryAt: outcome.retryAt };
      case "blocked":
        return { state: "blocked", message: outcome.message };
      case "readonly":
        return { state: "readonly", reason: outcome.reason };
      case "gone": {
        // "moved" read between the row read and the DO's answer: the row is there now.
        const row = await (env.ORG.get(env.ORG.idFromName(context.orgId)) as unknown as {
          getThreadRuntime(threadId: string): Promise<ThreadRuntimeRecord | null>;
        }).getThreadRuntime(context.threadId);
        if (row) return { state: "runtime", row };
        return outcome.reason === "moved" ? { state: "moving" } : { state: "readonly", reason: "gone" };
      }
    }
  }, (error: unknown): UnmovedThreadOpen => {
    recordRuntimeMigration(env, context, { status: "failed", error: error instanceof Error ? error.message : String(error) });
    return { state: "retrying", retryAt: null };
  });
  waitUntil(move);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<UnmovedThreadOpen>((resolve) => { timer = setTimeout(() => resolve({ state: "moving" }), waitMs); });
  try {
    return await Promise.race([move, wait]);
  } finally {
    clearTimeout(timer);
  }
}

/** The history of a thread that cannot move, read-only from ChatThreadDO (bounded: its newest part). */
export async function readOnlyThreadHistory(
  loadContext: AppLoadContext,
  threadId: string,
): Promise<ChatThreadReadOnlyHistory> {
  const env = getEnv(loadContext);
  return await env.CHAT_THREAD.get(env.CHAT_THREAD.idFromName(threadId)).readOnlyHistory(threadId);
}

/**
 * A new web thread, just created: pinned to the runtime (its model must have
 * a runtime route), with the first message its page sends. Null: it cannot run.
 */
export async function pinNewWebThread(
  loadContext: AppLoadContext,
  context: ChatContextState,
  options: { pendingFirstMessage?: string | null } = {},
): Promise<ThreadRuntimeRecord | null> {
  return await pinNewThreadToRuntime(getEnv(loadContext) as unknown as ChatEnv, context, options);
}

/**
 * Create a new web thread's agent in the background, as its page loads, so
 * its first send does not wait on the runtime to make it.
 */
export function prewarmNewWebThreadAgent(
  loadContext: AppLoadContext,
  context: ChatContextState,
  waitUntil: (promise: Promise<unknown>) => void,
): void {
  waitUntil(prewarmThreadAgent(getEnv(loadContext) as unknown as ChatEnv, context, context.userId));
}
