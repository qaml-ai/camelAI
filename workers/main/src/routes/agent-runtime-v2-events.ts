import { waitUntil } from "cloudflare:workers";
import { goalModeEnabled } from "../../../../src/lib/agent-runtime-shared";
import { handleGoalRunEvent, type GoalRunEvent } from "../agent-runtime/goal-mode";
import { HOSTED_KEY_SCOPE } from "../agent-runtime/key-scopes.js";
import { RuntimeApiError } from "../agent-runtime/runtime-api.js";
import { RUNTIME_FUNDING_ERROR_CODES } from "../../../../src/lib/runtime-funding-errors";
import { userFacingRunError } from "../agent-runtime/runtime-funding.js";
import { v2AgentPath, v2Json, type V2Run } from "../agent-runtime/runtime-v2.js";
import { runtimeThreadMetadata } from "../agent-runtime/thread-metadata.js";
import { recordObservabilityEvent } from "../observability.js";
import { recordRuntimeToolUsage, recordRuntimeUsage, type AppUsageSource, type ToolUsagePayer } from "../agent-runtime/usage.js";
import { verifyV2Webhook } from "../agent-runtime/webhooks.js";
import { parseAppAgentContextApp } from "../camelrun-app-routes.js";
import { awaitRpc } from "../rpc-result.js";
import { recordWorkspaceThreadStreaming } from "../thread-status.js";
import type { ThreadRuntimeRecord } from "../identity/org-do.js";
import type { RouteContext } from "../types.js";

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const tokenCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// 2026-12-24T06:45:00Z (12:45 AM CST). A cold org can first wake on delivery,
// so the boundary for previously rejected cost sources must be independent of OrgDO startup.
const V2_MODEL_COSTS_SINCE_MS = 1_798_094_700_000;

async function declineUnattendedInput(env: RouteContext["env"], path: string, run: V2Run, actor: string) {
  for (const input of run.inputs) {
    if (input.status !== "pending") continue;
    try {
      await v2Json(env, `${path}/inputs/${encodeURIComponent(input.id)}`, {
        method: "POST", body: { actor, approved: false, wait: false },
      });
    } catch (error) {
      if (!(error instanceof RuntimeApiError) || !["input_already_resolved", "input_expired"].includes(error.code ?? "")) {
        throw error;
      }
    }
  }
}

interface RuntimeEvent {
  id?: unknown;
  type?: unknown;
  tenantId?: unknown;
  createdAt?: unknown;
  data?: {
    agentId?: unknown;
    runId?: unknown;
    actor?: unknown;
    model?: unknown;
    provider?: unknown;
    kind?: unknown;
    billingMode?: unknown;
    costUsd?: unknown;
    cacheRead?: unknown;
    input?: unknown;
    output?: unknown;
    text?: unknown;
    error?: { message?: unknown; code?: unknown };
    cost?: { usd?: unknown; source?: unknown };
    context?: { org?: unknown; workspace?: unknown; thread?: unknown; app?: unknown; billing?: unknown };
  };
}

function releasesAppRunSlot(type: unknown) {
  return type === "run.completed" || type === "run.failed" || type === "run.cancelled" || type === "run.input_required";
}

async function handleAppEvent(env: RouteContext["env"], event: RuntimeEvent) {
  const data = event.data;
  const { appId } = parseAppAgentContextApp(text(data?.context?.app));
  const orgId = text(data?.context?.org);
  if (event.type !== "usage.recorded" && event.type !== "usage.tool_recorded") {
    const runId = text(data?.runId);
    if (releasesAppRunSlot(event.type) && appId && orgId && runId) {
      try {
        const org = env.ORG.get(env.ORG.idFromName(orgId));
        await awaitRpc(org.releaseAppAgentRunSlot({ runId }));
      } catch {
        console.error("[app_agents] Failed to release run slot", { orgId, runId });
      }
    }
    return new Response(null, { status: 204 });
  }
  const workspaceId = text(data?.context?.workspace);
  const billing = data?.context?.billing;
  if (!appId || !orgId || !workspaceId || (billing !== "hosted" && billing !== "byok") ||
      !text(event.id) || !text(data?.actor) || !text(data?.agentId) || !tokenCount(event.createdAt) || !event.createdAt) {
    return Response.json({ error: "Invalid v2 app usage event" }, { status: 400 });
  }
  const org = env.ORG.get(env.ORG.idFromName(orgId));
  const info = await org.getInfo();
  // The binding receives the dispatch name; OrgDO stores the bare script name.
  const suffix = `--${info?.slug}`;
  const script = info?.id === orgId && appId.endsWith(suffix)
    ? await org.getWorkerScript(appId.slice(0, -suffix.length)) : null;
  if (!script || script.workspace_id !== workspaceId) {
    recordObservabilityEvent(env, { event: "app_agent_usage_mismatch", component: "app_agents",
      operation: event.type, status: "refused", severity: "warn", orgId, workspaceId, statusCode: 409 });
    return Response.json({ error: "Event does not match an app in this organization and workspace" }, { status: 409 });
  }
  const app = { appId, billing } satisfies AppUsageSource;
  if (event.type === "usage.tool_recorded") return recordToolUsageEvent(env, event, { app });
  return recordUsageEvent(env, event, null, app);
}

async function recordToolUsageEvent(env: RouteContext["env"], event: RuntimeEvent, payer: ToolUsagePayer) {
  const data = event.data;
  const kind = text(data?.kind);
  const model = text(data?.model);
  const provider = text(data?.provider);
  if (!kind || !model || !provider || (data?.billingMode !== "platform" && data?.billingMode !== "byok") ||
      typeof data.costUsd !== "number" || !Number.isFinite(data.costUsd) || data.costUsd < 0) {
    return Response.json({ error: "Invalid v2 tool usage event" }, { status: 400 });
  }
  await recordRuntimeToolUsage(env, `v2:${text(event.id)}`, {
    agentId: text(data.agentId), actor: text(data.actor), context: data.context,
    kind, model, provider, billingMode: data.billingMode, costUsd: data.costUsd, at: Number(event.createdAt),
  }, payer);
  return new Response(null, { status: 204 });
}

async function recordUsageEvent(env: RouteContext["env"], event: RuntimeEvent, keyScope: string | null, app?: AppUsageSource) {
  const usage = event.data;
  const modelRoute = text(usage?.model);
  const separator = modelRoute.indexOf("/");
  if (
    separator < 1 || separator === modelRoute.length - 1 ||
    (usage?.kind !== "response" && usage?.kind !== "compaction") ||
    !tokenCount(usage.input) || !tokenCount(usage.output) ||
    (usage.cost?.source !== "catalog" && usage.cost?.source !== "openrouter" && usage.cost?.source !== "estimate") ||
    typeof usage.cost.usd !== "number" ||
    !Number.isFinite(usage.cost.usd) || usage.cost.usd < 0
  ) {
    return Response.json({ error: "Invalid v2 usage event" }, { status: 400 });
  }
  // Only catalog events were previously accepted. Acknowledge the backlog
  // by original event time, never by the timestamp of the signed redelivery.
  if (usage.cost.source !== "catalog" && Number(event.createdAt) < V2_MODEL_COSTS_SINCE_MS) {
    return new Response(null, { status: 204 });
  }
  const orgId = text(usage.context?.org);
  const agentId = text(usage.agentId);
  const org = env.ORG.get(env.ORG.idFromName(orgId));
  const billing = await org.getV2ModelUsageBilling(agentId, text(usage.runId));
  await recordRuntimeUsage(env, `v2:${text(event.id)}`, {
    agentId,
    actor: text(usage.actor),
    context: usage.context,
    // App billing comes from signed context. A thread event may beat the
    // run-start reply, in which case its agent's current scope still applies.
    keyScope: billing.keyScope ?? keyScope,
    provider: modelRoute.slice(0, separator),
    model: modelRoute.slice(separator + 1),
    kind: usage.kind,
    input: usage.input,
    output: usage.output,
    cost: { usd: usage.cost.usd, source: usage.cost.source },
    ...(app && tokenCount(usage.cacheRead) ? { cacheRead: usage.cacheRead } : {}),
    at: Number(event.createdAt),
  }, app, billing);
  if (app) {
    waitUntil(awaitRpc(org.refreshAppAgentRunSlots(agentId)).catch(() =>
      console.error("[app_agents] Failed to refresh run slots", { orgId, agentId })));
  }
  return new Response(null, { status: 204 });
}

/** Receives model usage, tool fees and run lifecycle events from Chiridion's dedicated hosted v2 tenant. */
export async function handleAgentRuntimeV2Events({ req, env, ctx }: Pick<RouteContext, "req" | "env"> & Partial<Pick<RouteContext, "ctx">>): Promise<Response> {
  const secret = env.AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET?.trim();
  const tenant = env.AGENT_RUNTIME_V2_TENANT?.trim();
  if (!secret || !tenant) return Response.json({ error: "Runtime v2 events webhook is not configured" }, { status: 503 });
  const body = await req.text();
  if (!await verifyV2Webhook(secret, req.headers, body)) {
    return Response.json({ error: "Invalid webhook signature" }, { status: 401 });
  }

  let event: RuntimeEvent | null;
  try {
    event = JSON.parse(body);
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (event?.tenantId !== tenant) {
    return Response.json({ error: "Unexpected runtime tenant" }, { status: 403 });
  }
  if (event.data?.context && Object.hasOwn(event.data.context, "app")) return handleAppEvent(env, event);
  // A signed run event without context identifies neither an app org nor a thread.
  if (!event.data?.context && text(event.type).startsWith("run.")) return new Response(null, { status: 204 });
  const id = text(event.id);
  const usage = event.data;
  const agentId = text(usage?.agentId);
  const actor = text(usage?.actor);
  const orgId = text(usage?.context?.org);
  const workspaceId = text(usage?.context?.workspace);
  const threadId = text(usage?.context?.thread);
  if (
    !id || !agentId || !actor || !orgId || !workspaceId || !threadId ||
    !tokenCount(event.createdAt) || event.createdAt === 0
  ) {
    return Response.json({ error: "Invalid v2 thread event" }, { status: 400 });
  }
  const org = env.ORG.get(env.ORG.idFromName(orgId));
  const [thread, runtime] = await Promise.all([
    org.getThread(threadId), org.getThreadRuntime(threadId) as Promise<ThreadRuntimeRecord | null>,
  ]);
  if (thread?.workspace_id !== workspaceId || runtime?.agentId !== agentId ||
      runtime.runtimeVersion !== "v2") {
    return Response.json({ error: "Event does not match a v2 thread" }, { status: 409 });
  }
  if (event.type === "usage.tool_recorded") {
    return recordToolUsageEvent(env, event, { thread: { keyScope: runtime.keyScope ?? HOSTED_KEY_SCOPE, model: runtime.model } });
  }
  if (event.type !== "usage.recorded") {
    const scheduled = thread.source === "scheduled";
    const terminal = event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled";
    const unattendedInput = (scheduled || thread.source === "channel") && event.type === "run.input_required";
    if (unattendedInput || (scheduled && terminal && env.WORKSPACE_CRON)) {
      const runId = text(usage?.runId);
      if (!runId) return Response.json({ error: "Run event is missing its run id" }, { status: 400 });
      const path = v2AgentPath(agentId);
      const run = await v2Json<V2Run>(env, `${path}/runs/${encodeURIComponent(runId)}`);
      if (run.id !== runId || run.actor !== actor) {
        return Response.json({ error: "Event does not match a hosted v2 run" }, { status: 409 });
      }
      if (unattendedInput) {
        await declineUnattendedInput(env, path, run, actor);
      } else if (run.idempotencyKey && env.WORKSPACE_CRON) {
        const error = event.type === "run.failed"
          ? userFacingRunError(env, usage?.error, "The scheduled run failed", { operation: "v2_scheduled_run_failed", orgId, workspaceId, threadId }, false)
          : event.type === "run.cancelled" ? "The scheduled run was cancelled" : null;
        const cron = env.WORKSPACE_CRON.get(env.WORKSPACE_CRON.idFromName(workspaceId));
        await cron.finishScheduledRun({ workspaceId, threadId, runId: run.idempotencyKey, error, completedAt: event.createdAt });
      }
    }
    const completedAt = thread.last_assistant_completed_at ?? 0;
    const code = text(usage?.error?.code);
    const failedDetail = event.type === "run.failed"
      ? userFacingRunError(env, usage?.error, "The v2 run failed", { operation: "v2_run_failed", orgId, workspaceId, threadId, userId: actor }, completedAt < event.createdAt)
      : undefined;
    if (completedAt < event.createdAt) {
      if (event.type === "run.started" || event.type === "run.resumed") {
        await recordWorkspaceThreadStreaming(env, workspaceId, threadId, true, { startedAt: event.createdAt });
      } else if (event.type === "run.input_required" || event.type === "run.cancelled") {
        await recordWorkspaceThreadStreaming(env, workspaceId, threadId, false, {
          clearOnlyIfRunning: true, clearRunningStartedAtOrBefore: event.createdAt,
        });
      } else if (event.type === "run.completed" || event.type === "run.failed") {
        if (failedDetail) {
          await org.recordThreadError(threadId, {
            message: failedDetail,
            source: "agent_runtime", errorKind: "run_failed", createdAt: event.createdAt,
          });
        }
        const context = { orgId, workspaceId, threadId, userId: actor, userName: null, userEmail: null };
        await runtimeThreadMetadata(env, context, (promise) => ctx?.waitUntil(promise))
          .recordThreadAssistantCompletion(context, event.createdAt, text(usage?.text) || null);
      } else {
        return Response.json({ error: "Unsupported v2 thread event" }, { status: 400 });
      }
    }
    if (runtime.goalId && goalModeEnabled(env)) {
      // A previous delivery can finish bookkeeping and then fail to start the continuation.
      const outcomes: Record<string, GoalRunEvent["outcome"] | undefined> = {
        "run.started": "started", "run.resumed": "resumed", "run.completed": "completed",
        "run.failed": code === "run_spend_limit_exceeded" || code === "spend_limit_exceeded" || RUNTIME_FUNDING_ERROR_CODES.has(code)
          ? "spend_limit" : "failed",
        "run.cancelled": "cancelled", "run.input_required": "input_required",
      };
      const outcome = outcomes[text(event.type)];
      if (outcome) await handleGoalRunEvent(env, { orgId, workspaceId, threadId, agentId, userId: actor, channel: thread.source === "channel",
        runId: text(usage?.runId), createdAt: event.createdAt, outcome, code, detail: outcome === "spend_limit" ? failedDetail : undefined });
    }
    return new Response(null, { status: 204 });
  }
  return recordUsageEvent(env, event, runtime.keyScope ?? HOSTED_KEY_SCOPE);
}
