import { chatGroupHref } from "@/lib/workspace-location";
import { staleScopeResponse } from "@/lib/settings-scope";
import { goalModeEnabled } from "@/lib/agent-runtime-shared";
import { useComposerPrefill } from "@/hooks/use-composer-prefill";
import { Suspense } from "react";
import {
  Await,
  redirect,
  useActionData,
  useLoaderData,
  useLocation,
  useNavigate,
  useRevalidator,
} from "react-router";
import type { Route } from "./+types/_app.chat._index";
import {
  requireAuthContext,
  requireSessionWorkspaceAccess,
} from "@/lib/auth.server";
import { APP_BUILD_ID } from "@/lib/app-build-id";
import { getEnv } from "@/lib/cloudflare.server";
import { getAppUrlContext } from "@/lib/app-url.server";
import { getOrgBillingOverview } from "@/lib/billing.server";
import { loadUserProfileSummaries } from "@/lib/user-profiles.server";
import {
  applyDevBillingCreditStatusOverride,
  buildBillingCreditStatus,
  getDevBillingCreditStatus,
  getDevChatInitialError,
} from "@/lib/chat-credit-status";
import { waitUntil } from "@/lib/wait-until";
import { getAuthEnv } from "@/lib/auth-helpers";
import type { MentionableProject } from "@/lib/mentions";
import { getWorkerScript } from "@/lib/auth-do";
import { listWorkspaceSkillMenuItems } from "@/lib/workspace-agent-guidance.server";
import { loadWorkspaceMentionSources } from "@/lib/mention-sources.server";
import {
  getDefaultLlmModel,
  getStoredCustomLlmProviderApi,
  getStoredCustomLlmProviderModelId,
  getStoredBedrockAwsRegion,
  getVisibleLlmModelOptions,
} from "@/lib/llm-provider-config";
import { getEffectiveLlmProviderConfig } from "@/lib/selfhost-ai-provider";
import { isSelfhostRuntime } from "@/lib/selfhost-runtime";
import { modelCatalogEntriesForIds } from "@/lib/model-catalog";
import * as chatDO from "@/lib/chat-do.server";
import {
  addThreadToExistingGroup,
  addThreadToExistingGroupLightweight,
  createGroupForNewThread,
  createGroupForNewThreadLightweight,
  getGroupForWorkspace,
  listGroupsForMove,
} from "@/lib/chat-groups.server";
import {
  consumeSalesPrompt,
  getPromptKeyFromUrl,
  sanitizeSalesPrompt,
} from "@/lib/sales-prompt.server";
import {
  saveChatGroupRename,
  type ChatGroupRenameInput,
} from "@/lib/chat-group-rename.client";
import { ENTERPRISE_OIDC_AUTH_SOURCE } from "../../workers/main/src/signed-session";
import { saveChatGroupPinned } from "@/lib/chat-group-pin.client";
import { extractGroupNewChatRecentItems } from "@/lib/group-new-chat-recent-items";
import Chat from "@/components/Chat";
import { ChatTabBar } from "@/components/chat-tab-bar";
import { NoWorkspacesError } from "@/components/no-workspaces-error";
import { AppMainSkeleton } from "@/components/ui/app-main-skeleton";
import { SidebarTrigger } from "@/components/ui/sidebar";
import type {
  ChatGroupView,
  GroupNewChatRecentItems,
  GroupNewChatPayload,
  Integration,
  Thread,
  WorkerScriptWithCreator,
} from "@/types";
import {
  getCloseGroupRedirect,
  useChatGroups,
} from "@/hooks/use-chat-groups";
import {
  createRequestObservabilityContext,
  normalizePathForObservability,
  recordErrorEvent,
  recordObservabilityEvent,
} from "../../workers/main/src/observability";

const GROUP_NEW_CHAT_TRANSCRIPT_CARD_LIMIT = 8;

const EMPTY_GROUP_NEW_CHAT_RECENT_ITEMS: GroupNewChatRecentItems = {
  recentlyUsed: {
    projectIds: [],
    connectionIds: [],
  },
  attachmentCards: [],
};

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as Promise<T>).then === "function";
}

function getGroupNewChatCandidateThreads(group: ChatGroupView | null) {
  if (!group) return [];
  return [...group.open_threads]
    .filter((thread) => {
      if (thread.last_assistant_completed_at === null) return false;
      return Boolean(
        thread.first_user_message?.trim() ||
          thread.latest_user_message?.trim() ||
          thread.last_assistant_summary?.trim() ||
          thread.title?.trim(),
      );
    })
    .sort((left, right) => right.last_active_at - left.last_active_at)
    .slice(0, GROUP_NEW_CHAT_TRANSCRIPT_CARD_LIMIT);
}

function buildGroupNewChatPayload(
  group: ChatGroupView,
  recentItems: GroupNewChatRecentItems | Promise<GroupNewChatRecentItems>,
): GroupNewChatPayload {
  const immediateRecentItems =
    isPromiseLike(recentItems) ? EMPTY_GROUP_NEW_CHAT_RECENT_ITEMS : recentItems;
  const candidateThreads = getGroupNewChatCandidateThreads(group);
  const pendingAttachmentPaths = new Set<string>();
  for (const thread of candidateThreads) {
    for (const path of thread.upload_ref_paths ?? []) {
      pendingAttachmentPaths.add(path);
    }
  }
  const pendingAttachmentCount = isPromiseLike(recentItems)
    ? Math.min(pendingAttachmentPaths.size, 8)
    : 0;
  const transcriptCards = candidateThreads.map((thread) => ({
    threadId: thread.id,
    title: thread.title || "Untitled Chat",
    openingLine:
      thread.first_user_message?.trim() ||
      thread.latest_user_message?.trim() ||
      thread.last_assistant_summary?.trim() ||
      thread.title ||
      "Untitled Chat",
    status: thread.status,
    lastActiveAt: thread.last_active_at,
    lastAssistantCompletedAt: thread.last_assistant_completed_at ?? 0,
  }));

  return {
    id: group.id,
    name: group.name,
    avatar: group.avatar ?? null,
    transcriptCards,
    recentlyUsed: immediateRecentItems.recentlyUsed,
    attachmentCards: immediateRecentItems.attachmentCards,
    recentItems,
    pendingAttachmentCount,
  };
}

async function loadGroupNewChatRecentItems(
  context: Route.LoaderArgs["context"],
  orgId: string,
  group: ChatGroupView | null,
  connections: Integration[],
  projects: MentionableProject[],
): Promise<GroupNewChatRecentItems> {
  const candidateThreads = getGroupNewChatCandidateThreads(group);
  if (candidateThreads.length === 0) {
    return EMPTY_GROUP_NEW_CHAT_RECENT_ITEMS;
  }

  const threadMessages = await Promise.all(
    candidateThreads.map(async (thread) => {
      try {
        const source = await chatDO.getGroupNewChatRecentSource(context, {
          orgId,
          threadId: thread.id,
        });
        return {
          threadId: thread.id,
          title: thread.title || "Untitled Chat",
          messages: source.messages,
          projectActivity: source.projectActivity,
        };
      } catch (error) {
        console.error("Failed to load group thread recent-items source:", error);
        return {
          threadId: thread.id,
          title: thread.title || "Untitled Chat",
          messages: [],
          projectActivity: [],
        };
      }
    }),
  );

  return extractGroupNewChatRecentItems({
    threads: threadMessages,
    connections,
    projects,
  });
}

/**
 * Skip loader revalidation after createThread — the user is navigating away
 * immediately, so re-fetching the welcome screen data is wasted work.
 */
export function shouldRevalidate({
  formData,
  defaultShouldRevalidate,
}: {
  formData?: FormData;
  defaultShouldRevalidate: boolean;
}) {
  const intent = formData?.get("intent");
  if (intent === "createThread" || intent === "createThreadAndStart") {
    return false;
  }
  return defaultShouldRevalidate;
}

export function meta() {
  return [
    { title: "New Chat - camelAI" },
    { name: "description", content: "Start a new AI chat" },
  ];
}

function formStringValue(formData: FormData, key: string): string | null {
  const value = formData.get(key);
  return typeof value === "string" && value.trim() ? value : null;
}

type ChatCreateThreadTraceContext = {
  requestId: string;
  sampleIndex: string;
  method: string;
  path: string;
  route: string;
};

type ChatCreateThreadTraceIds = {
  orgId?: string | null;
  workspaceId?: string | null;
  userId?: string | null;
  threadId?: string | null;
};

type ChatCreateThreadTraceExtra = {
  status?: string;
  statusCode?: number;
  count?: number;
  size?: number;
  provider?: string | null;
  model?: string | null;
};

function createChatCreateThreadTraceContext(
  request: Request,
): ChatCreateThreadTraceContext {
  const requestContext = createRequestObservabilityContext(request);
  const url = new URL(request.url);
  return {
    requestId: requestContext.requestId,
    sampleIndex: requestContext.colo,
    method: request.method,
    path: normalizePathForObservability(url.pathname),
    route: "routes/_app.chat._index.action",
  };
}

function recordChatCreateThreadStage(
  env: ReturnType<typeof getEnv>,
  trace: ChatCreateThreadTraceContext,
  ids: ChatCreateThreadTraceIds,
  operation: string,
  startedAt: number,
  extra: ChatCreateThreadTraceExtra = {},
): void {
  recordObservabilityEvent(env, {
    event: "chat_create_thread_stage",
    severity: extra.status === "error" ? "error" : "info",
    component: "react_router_action",
    operation,
    status: extra.status ?? "ok",
    route: trace.route,
    method: trace.method,
    path: trace.path,
    orgId: ids.orgId,
    workspaceId: ids.workspaceId,
    userId: ids.userId,
    threadId: ids.threadId,
    requestId: trace.requestId,
    provider: extra.provider,
    model: extra.model,
    durationMs: Date.now() - startedAt,
    statusCode: extra.statusCode,
    count: extra.count,
    size: extra.size,
    sampleIndex: trace.sampleIndex,
  });
}

function recordChatCreateThreadError(
  env: ReturnType<typeof getEnv>,
  trace: ChatCreateThreadTraceContext,
  ids: ChatCreateThreadTraceIds,
  operation: string,
  startedAt: number,
  error: unknown,
  extra: ChatCreateThreadTraceExtra = {},
): void {
  recordErrorEvent(env, {
    event: "chat_create_thread_stage",
    component: "react_router_action",
    operation,
    status: extra.status ?? "exception",
    route: trace.route,
    method: trace.method,
    path: trace.path,
    orgId: ids.orgId,
    workspaceId: ids.workspaceId,
    userId: ids.userId,
    threadId: ids.threadId,
    requestId: trace.requestId,
    provider: extra.provider,
    model: extra.model,
    durationMs: Date.now() - startedAt,
    statusCode: extra.statusCode,
    count: extra.count,
    size: extra.size,
    sampleIndex: trace.sampleIndex,
    error,
  });
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const authContext = await requireAuthContext(request, context);
  const env = getEnv(context);
  const authEnv = getAuthEnv(env);
  const url = new URL(request.url);
  const promptKey = getPromptKeyFromUrl(url);
  const hostname = getAppUrlContext(env, request);
  const workspaceId = authContext.currentWorkspace?.id;
  const groupId = url.searchParams.get("group")?.trim() || null;
  const userId = authContext.user?.id ?? null;
  const userName = authContext.user?.name ?? null;
  const renderedAt = Date.now();

  // Sales prompt consumption is deferred (it issues a USER DO RPC + KV read)
  // so it does not block the initial shell. It only feeds the welcome
  // composer's initial input, which is part of the streamed interactive UI.
  const salesPromptPromise: Promise<string | null> = (async () => {
    let salesPrompt: string | null = null;
    // Only consume the KV entry if the user has completed onboarding.
    // For new users, _app.tsx redirects to /onboarding in parallel with this
    // loader — consuming here would delete the KV entry before the onboarding
    // flow can use it.
    if (promptKey && authContext.onboarding?.completed_at) {
      try {
        salesPrompt = await consumeSalesPrompt(env.APP_KV, promptKey);
      } catch (error) {
        console.error(
          "Failed to consume sales prompt for welcome screen:",
          error,
        );
      }
    }

    if (
      authContext.onboarding?.completed_at &&
      !salesPrompt &&
      authContext.user?.id &&
      authContext.session?.auth_source !== ENTERPRISE_OIDC_AUTH_SOURCE
    ) {
      try {
        const pendingPrompt = await authEnv.USER.get(
          authEnv.USER.idFromName(authContext.user.id),
        ).consumePendingSalesPrompt();
        salesPrompt = pendingPrompt ? sanitizeSalesPrompt(pendingPrompt) : null;
      } catch (error) {
        console.error("Failed to consume pending sales prompt:", error);
      }
    }
    return salesPrompt;
  })();

  const allAppsPromise: Promise<WorkerScriptWithCreator[]> =
    workspaceId && authContext.currentOrg?.id
      ? (async () => {
          const scripts = await authEnv.ORG.get(
            authEnv.ORG.idFromName(authContext.currentOrg.id),
          ).listWorkerScripts();

          const filteredScripts = scripts
            .filter((script) => script.workspace_id === workspaceId)
            .sort((a, b) => b.updated_at - a.updated_at);

          const creatorMap = await loadUserProfileSummaries(
            authEnv,
            filteredScripts.map((script) => script.created_by),
            { request, preloadedUsers: [authContext.user] },
          );

          return filteredScripts.map((script) => {
            const creator = creatorMap.get(script.created_by);
            return {
              org_id: authContext.currentOrg.id,
              script_name: script.script_name,
              workspace_id: script.workspace_id,
              created_by: script.created_by,
              created_at: script.created_at,
              updated_at: script.updated_at,
              is_public: script.is_public,
              preview_key: script.preview_key,
              preview_updated_at: script.preview_updated_at,
              preview_status: script.preview_status,
              preview_error: script.preview_error,
              config_path: script.config_path,
              project_id: script.project_id,
              custom_domain_hostname: script.custom_domain_hostname,
              custom_domain_cf_hostname_id: script.custom_domain_cf_hostname_id,
              custom_domain_status: script.custom_domain_status,
              custom_domain_ssl_status: script.custom_domain_ssl_status,
              custom_domain_error: script.custom_domain_error,
              custom_domain_updated_at: script.custom_domain_updated_at,
              creator: creator
                ? {
                    id: creator.id,
                    name: creator.name,
                    email: creator.email,
                    avatar: creator.avatar,
                  }
                : undefined,
            };
          });
        })().catch((error) => {
          console.error("Failed to load workspace apps:", error);
          return [];
        })
      : Promise.resolve([]);

  const recentThreadsPromise: Promise<Thread[]> = workspaceId
    ? chatDO
        .getRecentThreads(context, workspaceId, 6, userId ?? undefined, {
          orgId: authContext.currentOrg.id,
        })
        .catch((error) => {
          console.error("Failed to load recent threads:", error);
          return [];
        })
    : Promise.resolve([]);

  const workspaceSkills = workspaceId
    ? listWorkspaceSkillMenuItems(env, authContext.currentOrg.id, workspaceId).catch((error) => {
        console.error("Failed to load workspace skills:", error);
        return [];
      })
    : Promise.resolve([]);
  const mentionSourcesPromise = workspaceId
    ? loadWorkspaceMentionSources(env, workspaceId)
    : Promise.resolve({ connections: [], projects: [] });
  const connectionsPromise: Promise<Integration[]> = mentionSourcesPromise.then(
    ({ connections }) => connections,
  );
  const projectsPromise: Promise<MentionableProject[]> = mentionSourcesPromise.then(
    ({ projects }) => projects,
  );

  const activeChatGroupPromise =
    workspaceId && userId && groupId
      ? getGroupForWorkspace(context, {
          userId,
          orgId: authContext.currentOrg.id,
          workspaceId,
          groupId,
        }).catch((error) => {
          console.error("Failed to load chat group for welcome screen:", error);
          return null;
        })
      : Promise.resolve(null);
  const activeGroupRecentItemsPromise: Promise<GroupNewChatRecentItems> =
    activeChatGroupPromise
      .then(async (activeChatGroup) => {
        if (!activeChatGroup) return EMPTY_GROUP_NEW_CHAT_RECENT_ITEMS;
        const mentionSources = await mentionSourcesPromise;
        return loadGroupNewChatRecentItems(
          context,
          authContext.currentOrg.id,
          activeChatGroup,
          mentionSources.connections,
          mentionSources.projects,
        );
      })
      .catch((error) => {
        console.error("Failed to load group new-chat recent items:", error);
        return EMPTY_GROUP_NEW_CHAT_RECENT_ITEMS;
      });
  const moveChatGroupsPromise =
    workspaceId && userId
      ? listGroupsForMove(context, {
          userId,
          orgId: authContext.currentOrg.id,
          workspaceId,
        }).catch(() => [])
      : Promise.resolve([]);
  const pickerStatePromise = workspaceId
    ? chatDO.getWorkspaceModelPickerState(context, workspaceId, {
        orgId: authContext.currentOrg.id,
        orgBillingState: authContext.currentOrg,
        llmProviderConfig: authContext.currentOrgLlmProviderConfig,
      }).catch(
        (error) => {
          console.error("Failed to load model picker state:", error);
          return null;
        },
      )
    : Promise.resolve(null);
  // Do not convert a failed hosted billing read to null: null bypasses the
  // credit pause and would expose models the Worker may reject.
  const billingOverviewPromise =
    !isSelfhostRuntime(env) && authContext.currentOrg
      ? getOrgBillingOverview(env, authContext.currentOrg)
      : Promise.resolve(null);
  // Interactive bundle: model picker, billing, chat-group, and sales-prompt
  // data all depend on Durable Object RPC. Bundling them into one deferred
  // promise lets the loader return immediately after auth so the welcome
  // skeleton streams right away; the real composer renders once this resolves.
  const interactive = (async () => {
    const [activeChatGroup, moveChatGroups, pickerState, billingOverview] =
      await Promise.all([
        activeChatGroupPromise,
        moveChatGroupsPromise,
        pickerStatePromise,
        billingOverviewPromise,
      ]);
    const devCreditStatus = getDevBillingCreditStatus(url.searchParams);
    const pausedPickerState = pickerState
      ? chatDO.applyHostedCreditPause(
          pickerState,
          billingOverview
            ? {
                billingStatus: billingOverview.billing_status,
                availableCreditsCents:
                  devCreditStatus?.availableCreditsCents ??
                  billingOverview.available_credits_cents,
              }
            : null,
        )
      : null;
    const effectiveLlmProviderConfig = getEffectiveLlmProviderConfig(
      env,
      authContext.currentOrgLlmProviderConfig,
    );
    const llmProvider =
      pausedPickerState?.llmProvider ??
      ((effectiveLlmProviderConfig?.provider ?? null) as
        | import("@/types").LlmProvider
        | null);
    const allowOpenAiSubscription =
      pausedPickerState?.allowOpenAiSubscription ?? false;
    const customApi = getStoredCustomLlmProviderApi(effectiveLlmProviderConfig);
    const customModelId = getStoredCustomLlmProviderModelId(
      effectiveLlmProviderConfig,
    );
    const awsRegion = getStoredBedrockAwsRegion(effectiveLlmProviderConfig);
    const fallbackThreadModel = getDefaultLlmModel(
      effectiveLlmProviderConfig?.provider,
      {
        customApi,
        customModelId,
        awsRegion,
      },
    );
    const fallbackAllowedThreadModels = getVisibleLlmModelOptions(
      fallbackThreadModel,
      {
        orgProvider: effectiveLlmProviderConfig?.provider,
        customApi,
        customModelId,
        awsRegion,
        allowOpenAiSubscription,
        allowCamelCode: !isSelfhostRuntime(env),
      },
    ).map((option) => option.value);
    const hasModelFallback = Boolean(workspaceId);
    const threadModel =
      pausedPickerState?.defaultModel ??
      (hasModelFallback ? fallbackThreadModel : null);

    return {
      threadModel,
      modelOptions:
        pausedPickerState?.modelOptions ??
        modelCatalogEntriesForIds(
          hasModelFallback ? fallbackAllowedThreadModels : [],
        ),
      allowedThreadModels:
        pausedPickerState?.allowedThreadModels ??
        (hasModelFallback ? fallbackAllowedThreadModels : []),
      effectivePickerDefaultModel:
        pausedPickerState?.effectivePickerDefaultModel ?? null,
      hasEffectivePickerDefault:
        pausedPickerState?.hasEffectivePickerDefault ?? false,
      billingAccessMode: pausedPickerState?.billingAccessMode ?? null,
      canUnlockPremiumModels:
        pausedPickerState?.canUnlockPremiumModels ?? false,
      hostedCreditsPaused: pausedPickerState?.hostedCreditsPaused ?? null,
      modelPickerSettingsHref:
        pausedPickerState?.modelPickerSettingsHref ??
        "/settings/organization/models",
      allowOpenAiSubscription,
      billingCreditStatus: applyDevBillingCreditStatusOverride(
        buildBillingCreditStatus(billingOverview, llmProvider, threadModel),
        url.searchParams,
      ),
      llmProvider,
      salesPrompt: await salesPromptPromise,
      activeChatGroup,
      moveChatGroups,
    };
  })();

  return {
    goalModeEnabled: goalModeEnabled(env),
    workspaceId: workspaceId ?? null,
    orgSlug: authContext.currentOrg.slug,
    initialChatError: getDevChatInitialError(url.searchParams),
    isOrgAdmin: authContext.orgs.some(
      (org) =>
        org.org_id === authContext.currentOrg.id &&
        (org.role === "owner" || org.role === "admin"),
    ),
    recentModelScope:
      workspaceId && authContext.currentOrg?.id
        ? { orgId: authContext.currentOrg.id, workspaceId }
        : null,
    hostname,
    userId,
    userName,
    allApps: allAppsPromise,
    connections: connectionsPromise,
    projects: projectsPromise,
    workspaceSkills,
    recentThreads: recentThreadsPromise,
    renderedAt,
    activeGroupId: groupId,
    activeGroupRecentItems: activeGroupRecentItemsPromise,
    interactive,
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  const env = getEnv(context);
  const traceContext = createChatCreateThreadTraceContext(request);
  const actionStartedAt = Date.now();
  const traceIds: ChatCreateThreadTraceIds = {};
  let selectedTraceModel: string | null = null;

  // The body is read alongside the access checks (it decides nothing until
  // they pass).
  const formStartedAt = Date.now();
  const formDataPromise = request.formData();
  formDataPromise.catch(() => {});

  // Security-critical write path: validate current workspace membership/access
  // without loading full auth context.
  const accessStartedAt = Date.now();
  const accessTimings: { session?: number; access?: number } = {};
  let access;
  try {
    access = await requireSessionWorkspaceAccess(request, context, undefined, {
      requireWrite: true,
      timings: accessTimings,
    });
  } catch (error) {
    if (error instanceof Response && error.status === 409) {
      const body = await error.clone().json<{ code?: string }>().catch(() => null);
      // Keep the composer mounted so it can restore the submitted draft.
      if (body?.code === "tab_user_changed") return error;
    }
    throw error;
  }
  const { orgId, workspaceId, userId, session } = access;
  traceIds.orgId = orgId;
  traceIds.workspaceId = workspaceId;
  traceIds.userId = userId;
  if (accessTimings.session !== undefined) {
    recordChatCreateThreadStage(
      env,
      traceContext,
      traceIds,
      "session_validated",
      Date.now() - accessTimings.session,
    );
  }
  recordChatCreateThreadStage(
    env,
    traceContext,
    traceIds,
    "workspace_access_validated",
    accessStartedAt,
  );

  const authEnv = getAuthEnv(env);

  const formData = await formDataPromise;
  const intent = formData.get("intent");
  const creatingThread = intent === "createThread" || intent === "createThreadAndStart";
  if (formData.has("scopeOrgId") || formData.has("scopeWorkspaceId")) {
    const stale = staleScopeResponse(formData, { orgId, workspaceId });
    if (stale) return Response.json(stale.data, stale.init ?? undefined);
  } else if (creatingThread) {
    return Response.json({
      error: "Not sent. This page is out of date. Copy your message, then reload and try again.",
      code: "stale_scope",
    }, { status: 409 });
  }
  recordChatCreateThreadStage(
    env,
    traceContext,
    traceIds,
    "form_parsed",
    formStartedAt,
  );

  if (creatingThread) {
    try {
      const shouldStartAndRedirect = intent === "createThreadAndStart";
      const initialTitle = formStringValue(formData, "initialTitle");
      const firstMessage = formStringValue(formData, "firstMessage");
      const clientBuildId = formStringValue(formData, "clientBuildId");
      const previewAppsRaw = formStringValue(formData, "previewApps");
      const rawModel = formData.get("model");
      const model = typeof rawModel === "string" ? rawModel : null;
      selectedTraceModel = model;
      const rawGroupId = formData.get("groupId");
      const groupId =
        typeof rawGroupId === "string" && rawGroupId.trim()
          ? rawGroupId.trim()
          : null;

      if (!clientBuildId || clientBuildId !== APP_BUILD_ID) {
        recordChatCreateThreadStage(
          env,
          traceContext,
          traceIds,
          "client_build_validated",
          actionStartedAt,
          {
            status: "client_build_mismatch_ignored",
            model: selectedTraceModel,
            size: firstMessage?.length ?? 0,
          },
        );
      } else {
        recordChatCreateThreadStage(
          env,
          traceContext,
          traceIds,
          "client_build_validated",
          actionStartedAt,
          {
            model: selectedTraceModel,
            size: firstMessage?.length ?? 0,
          },
        );
      }

      const createThreadStartedAt = Date.now();
      const thread = shouldStartAndRedirect
        ? await chatDO.createThreadWithValidatedAccess(
            context,
            orgId,
            workspaceId,
            initialTitle || undefined,
            userId,
            firstMessage || undefined,
            model ?? undefined,
          )
        : await chatDO.createThread(
            context,
            workspaceId,
            initialTitle || undefined,
            userId,
            firstMessage || undefined,
            model ?? undefined,
          );
      traceIds.threadId = thread.id;
      selectedTraceModel = thread.model;
      recordChatCreateThreadStage(
        env,
        traceContext,
        traceIds,
        "thread_created",
        createThreadStartedAt,
        {
          model: thread.model,
          size: firstMessage?.length ?? 0,
        },
      );

      // The thread runs on the hosted agent runtime; a model the runtime has
      // no route for cannot start one.
      const runtimeThreads = await import("@/lib/runtime-threads.server");
      const threadContext = {
        threadId: thread.id,
        workspaceId,
        orgId,
        userId,
        userName: session.user_name ?? null,
        userEmail: session.user_email ?? null,
      };
      const pinStartedAt = Date.now();
      // The first message is kept on the thread's runtime row, and the thread's
      // page sends it through the normal send path (idempotent by its
      // clientMessageId): the redirect never waits on the runtime, a failed
      // send shows on the page with the message restored, and a tab closed
      // before it sent leaves the message there to send when the thread opens.
      const runtimeRow = await runtimeThreads
        .pinNewWebThread(context, threadContext, {
          pendingFirstMessage: shouldStartAndRedirect ? firstMessage : null,
        })
        .catch((error: unknown) => {
          console.error("Failed to pin a new thread to the agent runtime:", error);
          return null;
        });
      recordChatCreateThreadStage(
        env,
        traceContext,
        traceIds,
        "runtime_pinned",
        pinStartedAt,
        { status: runtimeRow ? "ok" : "unavailable", model: thread.model },
      );
      if (!runtimeRow) {
        await chatDO.deleteThread(context, thread.id, workspaceId, { orgId }).catch(() => {});
        throw new Error("This chat's model is not available right now. Pick another model and try again.");
      }
      if (shouldStartAndRedirect) {
        // The thread's agent is made now, in the background, while the rest
        // of the action and the redirect run: the page's first send finds it.
        runtimeThreads.prewarmNewWebThreadAgent(context, threadContext, waitUntil);
      }

      // Set preview apps if provided (for "chat with this app" flow)
      if (previewAppsRaw) {
        const previewStartedAt = Date.now();
        const previewApps = previewAppsRaw.split(",").filter(Boolean);
        if (previewApps.length > 0) {
          const scriptName = previewApps[0];
          const script = await getWorkerScript(authEnv, orgId, scriptName);
          const target = {
            kind: "app" as const,
            scriptName,
            isPublic: script?.is_public ?? false,
          };
          await chatDO.setThreadPreviewTarget(context, orgId, thread.id, target);
        }
        recordChatCreateThreadStage(
          env,
          traceContext,
          traceIds,
          "preview_target_set",
          previewStartedAt,
          {
            count: previewApps.length,
            model: thread.model,
          },
        );
      }

      // The thread's first send on the runtime generates its title.

      const groupStartedAt = Date.now();
      const group = await (async () => {
        try {
          if (shouldStartAndRedirect) {
            return groupId
              ? await addThreadToExistingGroupLightweight(context, {
                  userId,
                  orgId,
                  workspaceId,
                  groupId,
                  threadId: thread.id,
                })
              : await createGroupForNewThreadLightweight(context, {
                  userId,
                  orgId,
                  workspaceId,
                  threadId: thread.id,
                  initialThreadTitle: initialTitle,
                });
          }
          return groupId
            ? await addThreadToExistingGroup(context, {
                userId,
                orgId,
                workspaceId,
                groupId,
                threadId: thread.id,
              })
            : await createGroupForNewThread(context, {
                userId,
                orgId,
                workspaceId,
                threadId: thread.id,
                initialThreadTitle: initialTitle,
              });
        } catch (groupError) {
          await chatDO
            .deleteThread(context, thread.id, workspaceId)
            .catch(() => {});
          const message =
            groupError instanceof Error ? groupError.message : "";
          if (
            groupId &&
            (message === "Chat group not found" ||
              message === "Thread not found")
          ) {
            throw Response.json({ error: message }, { status: 404 });
          }
          throw groupError;
        }
      })();
      recordChatCreateThreadStage(
        env,
        traceContext,
        traceIds,
        "group_linked",
        groupStartedAt,
        {
          status: groupId ? "existing_group" : "new_group",
          model: thread.model,
          count: group.member_count,
        },
      );

      if (shouldStartAndRedirect) {
        recordChatCreateThreadStage(
          env,
          traceContext,
          traceIds,
          "redirect_ready",
          actionStartedAt,
          {
            model: thread.model,
            size: firstMessage?.length ?? 0,
            statusCode: 302,
          },
        );
        return redirect(chatGroupHref(thread.id, group.id, workspaceId));
      }

      recordChatCreateThreadStage(
        env,
        traceContext,
        traceIds,
        "json_response_ready",
        actionStartedAt,
        {
          model: thread.model,
          size: firstMessage?.length ?? 0,
          statusCode: 200,
        },
      );
      return Response.json({ thread, groupId: group.id, group });
    } catch (error) {
      if (error instanceof Response) return error;
      console.error("Failed to create thread:", error);
      const message =
        error instanceof Error ? error.message : "Failed to create thread";
      const status =
        message === "Invalid thread model" || message === "No models are available"
          ? 400
          : 500;
      recordChatCreateThreadError(
        env,
        traceContext,
        traceIds,
        "create_thread_action",
        actionStartedAt,
        error,
        {
          model: selectedTraceModel,
          statusCode: status,
        },
      );
      return Response.json(
        { error: message || "Failed to create thread" },
        { status },
      );
    }
  }

  recordChatCreateThreadStage(
    env,
    traceContext,
    traceIds,
    "unknown_intent",
    actionStartedAt,
    { status: "client_error", statusCode: 400 },
  );
  return Response.json({ error: "Unknown intent" }, { status: 400 });
}

type ChatInteractiveData = Awaited<
  Awaited<ReturnType<typeof loader>>["interactive"]
>;

export default function NewChatPage() {
  const { workspaceId, activeGroupId, interactive } =
    useLoaderData<typeof loader>();

  if (!workspaceId) {
    return <NoWorkspacesError />;
  }

  // The interactive bundle (model picker, billing, chat groups, sales prompt)
  // is deferred, so render the welcome skeleton until it streams in. The
  // group id comes synchronously from the URL, so the skeleton can match the
  // group new-chat layout before the group itself resolves.
  return (
    <Suspense
      fallback={
        <AppMainSkeleton variant={activeGroupId ? "group" : "welcome"} />
      }
    >
      <Await resolve={interactive}>
        {(resolvedInteractive) => (
          <ChatWelcomeContent interactive={resolvedInteractive} />
        )}
      </Await>
    </Suspense>
  );
}

function ChatWelcomeContent({
  interactive,
}: {
  interactive: ChatInteractiveData;
}) {
  const actionData = useActionData() as
    | { error?: string }
    | undefined;
  const {
    workspaceId,
    orgSlug,
    initialChatError,
    goalModeEnabled: goalsEnabled,
    hostname,
    userId,
    userName,
    allApps,
    connections,
    projects,
    workspaceSkills,
    recentThreads,
    renderedAt,
    activeGroupId,
    activeGroupRecentItems,
    isOrgAdmin,
    recentModelScope,
  } = useLoaderData<typeof loader>();
  const {
    llmProvider,
    threadModel,
    allowedThreadModels,
    modelOptions,
    effectivePickerDefaultModel,
    hasEffectivePickerDefault,
    billingAccessMode,
    canUnlockPremiumModels,
    hostedCreditsPaused,
    modelPickerSettingsHref,
    allowOpenAiSubscription,
    billingCreditStatus,
    salesPrompt,
    activeChatGroup,
    moveChatGroups,
  } = interactive;
  const navigate = useNavigate();
  const location = useLocation();
  const composerPrefill = useComposerPrefill(workspaceId, location.key);
  const revalidator = useRevalidator();
  const { groups: liveChatGroups } = useChatGroups();
  const actionError =
    actionData && "error" in actionData && typeof actionData.error === "string"
      ? actionData.error
      : null;

  if (!workspaceId) {
    return <NoWorkspacesError />;
  }

  const resolvedActiveGroupId = activeGroupId ?? activeChatGroup?.id ?? null;
  const liveActiveChatGroup = resolvedActiveGroupId
    ? liveChatGroups.find((group) => group.id === resolvedActiveGroupId) ??
      activeChatGroup
    : activeChatGroup;
  const liveChatGroupById = new Map(
    liveChatGroups.map((group) => [group.id, group]),
  );
  const availableMoveGroups = moveChatGroups.map((group) => {
    const liveGroup = liveChatGroupById.get(group.id);
    return liveGroup && liveGroup.avatar !== group.avatar
      ? { ...group, avatar: liveGroup.avatar }
      : group;
  });
  const groupWelcomeData = liveActiveChatGroup
    ? buildGroupNewChatPayload(
        liveActiveChatGroup,
        activeGroupRecentItems ?? EMPTY_GROUP_NEW_CHAT_RECENT_ITEMS,
      )
    : undefined;

  const openTabs =
    liveActiveChatGroup?.open_threads.map((thread) => ({
      threadId: thread.id,
      title: thread.title,
      model: thread.model,
      status: thread.status,
    })) ?? [];
  const closedTabs =
    liveActiveChatGroup?.closed_threads.map((thread) => ({
      threadId: thread.id,
      title: thread.title,
      model: thread.model,
      status: thread.status,
    })) ?? [];
  const refresh = () => revalidator.revalidate();
  const closeTab = async (threadId: string) => {
    const groupId = liveActiveChatGroup?.id ?? resolvedActiveGroupId;
    if (!groupId) return;
    await fetch(
      `/api/chat-groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(threadId)}`,
      { method: "DELETE" },
    );
    refresh();
  };
  const reopenTab = async (threadId: string) => {
    const groupId = liveActiveChatGroup?.id ?? resolvedActiveGroupId;
    if (!groupId) return;
    await fetch(
      `/api/chat-groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(threadId)}/reopen`,
      { method: "POST" },
    );
    refresh();
    navigate(chatGroupHref(threadId, groupId, workspaceId));
  };
  const renameTab = async (threadId: string, name: string) => {
    await fetch(`/api/threads/${encodeURIComponent(threadId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: name }),
    });
    refresh();
  };
  const renameGroup = async (next: ChatGroupRenameInput) => {
    const groupId = liveActiveChatGroup?.id ?? resolvedActiveGroupId;
    await saveChatGroupRename(groupId, next, { revalidate: refresh });
  };
  const toggleGroupPin = async () => {
    if (!liveActiveChatGroup) return;
    await saveChatGroupPinned({
      groupId: liveActiveChatGroup.id,
      workspaceId,
      pinned: liveActiveChatGroup.pinned_at === null,
      currentPinnedAt: liveActiveChatGroup.pinned_at,
      currentPinnedCount: liveChatGroups.filter(
        (group) => group.pinned_at !== null,
      ).length,
      revalidate: refresh,
    });
  };
  const closeGroup = async () => {
    const group = liveActiveChatGroup;
    if (!group) return;
    const redirect = getCloseGroupRedirect(
      liveChatGroups,
      group.id,
      group.id,
    );
    if (redirect) navigate(redirect, { replace: true });
    await fetch(`/api/chat-groups/${encodeURIComponent(group.id)}`, {
      method: "DELETE",
    });
    refresh();
  };
  const reorderTabs = async (orderedThreadIds: string[]) => {
    const groupId = liveActiveChatGroup?.id ?? resolvedActiveGroupId;
    if (!groupId) return;
    await fetch(
      `/api/chat-groups/${encodeURIComponent(groupId)}/reorder-tabs`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderedThreadIds }),
      },
    );
    refresh();
  };
  const moveTabToGroup = async (
    threadId: string,
    targetGroupId: string | "new",
  ) => {
    const response = await fetch("/api/chat-groups/move-thread", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threadId, targetGroupId }),
    });
    if (response.ok) {
      refresh();
      const { group } = await response.json<{ group: ChatGroupView }>();
      navigate(chatGroupHref(threadId, group.id, group.workspace_id));
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {liveActiveChatGroup ? (
        <ChatTabBar
          groupId={liveActiveChatGroup.id}
          groupName={liveActiveChatGroup.name}
          groupAvatar={liveActiveChatGroup.avatar}
          groupPinnedAt={liveActiveChatGroup.pinned_at}
          groupMemberCount={liveActiveChatGroup.member_count}
          openTabs={openTabs}
          closedTabs={closedTabs}
          activeThreadId={null}
          onSelectTab={(threadId) => navigate(chatGroupHref(threadId, liveActiveChatGroup.id, workspaceId), { preventScrollReset: true })}
          moveGroups={availableMoveGroups}
          onCloseTab={closeTab}
          onRenameTab={renameTab}
          onReorderTabs={reorderTabs}
          onNewTab={() =>
            navigate(chatGroupHref(null, liveActiveChatGroup.id, workspaceId))
          }
          onReopenClosedTab={reopenTab}
          onRenameGroup={renameGroup}
          onTogglePin={toggleGroupPin}
          onCloseGroup={closeGroup}
          onMoveTabToGroup={moveTabToGroup}
        />
      ) : (
        <div className="flex h-11 shrink-0 items-center border-b bg-muted/20 px-2 md:hidden">
          <SidebarTrigger />
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        <Chat
          goalModeEnabled={goalsEnabled}
          workspaceSkills={workspaceSkills}
          workspaceId={workspaceId}
          hostname={hostname}
          orgSlug={orgSlug}
          chatGroupId={liveActiveChatGroup?.id ?? resolvedActiveGroupId}
          welcomeData={{
            userId,
            userName,
            allApps,
            connections,
            projects,
            recentThreads,
            renderedAt,
            group: groupWelcomeData,
          }}
          llmProvider={llmProvider}
          threadModel={threadModel}
          allowedThreadModels={allowedThreadModels}
          modelOptions={modelOptions}
          effectivePickerDefaultModel={effectivePickerDefaultModel}
          hasEffectivePickerDefault={hasEffectivePickerDefault}
          billingAccessMode={billingAccessMode}
          canUnlockPremiumModels={canUnlockPremiumModels}
          hostedCreditsPaused={hostedCreditsPaused}
          modelPickerSettingsHref={modelPickerSettingsHref}
          allowOpenAiSubscription={allowOpenAiSubscription}
          isOrgAdmin={isOrgAdmin}
          recentModelScope={recentModelScope}
          billingCreditStatus={billingCreditStatus}
          initialError={actionError ?? initialChatError}
          newChatActionError={actionError}
          initialWelcomeInput={salesPrompt ?? composerPrefill}
        />
      </div>
    </div>
  );
}
