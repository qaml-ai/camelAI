"use client";

import { chatGroupHref } from "@/lib/workspace-location";
import { readCodeCheckout } from "@/lib/code-checkout-return";
import { useSettledFetcherResult } from "@/hooks/use-settled-fetcher-result";

import {
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
  useLayoutEffect,
} from "react";
import type { CSSProperties } from "react";
import {
  useNavigate,
  useFetcher,
  useLocation,
  useNavigation,
  useRevalidator,
  useSubmit,
} from "react-router";
import { AlertTriangle, ArrowDown, Sparkles, X } from "lucide-react";
import { toast } from "sonner";
import type {
  AtMentionEntity,
  Message,
  LlmModel,
  LlmProvider,
  Thread,
  WorkerScriptWithCreator,
  Integration,
  PreviewTarget,
  PreviewTab,
  ChatGroupView,
  CondensedTranscript,
  GroupNewChatAttachmentCard,
  GroupNewChatPayload,
  GroupNewChatTranscriptCard,
} from "@/types";
import { useAuthData } from "@/hooks/use-auth-data";
import {
  useBillingCreditStatus,
  type BillingCreditStatusResourceData,
} from "@/hooks/use-billing-credit-status";
import { useOptionalChatGroups } from "@/hooks/use-chat-groups";
import { useThreadModelChannel } from "@/hooks/use-thread-model-channel";
import { useChatCompaction } from "@/hooks/use-chat-compaction";
import { useThreadGoal } from "@/hooks/use-thread-goal";
import { GoalBar } from "@/components/goal-bar";
import {
  useChatTranscriptProjection,
  useInitialChatTranscript,
} from "@/hooks/use-chat-transcript";
import { useCheckoutStatus } from "@/hooks/use-checkout-status";
import { useCompletedTurns } from "@/hooks/use-completed-turns";
import { useFreeTierUpgradePrompt } from "@/hooks/use-free-tier-upgrade-prompt";
import { useBillingDialogPresence } from "@/hooks/use-billing-dialog-presence";
import { useIsMobile } from "@/hooks/use-mobile";
import { useCamelCodeAllowance } from "@/hooks/use-camel-code-allowance";
import { APP_BUILD_ID } from "@/lib/app-build-id";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PromptInput, type PromptInputAutocompleteConfig } from "@/components/prompt-input";
import { ComposerSlashCommandsContext } from "@/components/slash-command-menu";
import { useChatAutocomplete } from "@/hooks/use-chat-autocomplete";
import {
  buildAutocompleteAdditionalContext,
  CAMELAI_AUTOCOMPLETE_SYSTEM_PROMPT,
} from "@/lib/autocomplete-context";
import { buildAutocompleteMessages } from "@/lib/autocomplete-messages";
import { FloatingTodoList, type TodoItem } from "@/components/floating-todo";
import {
  AskUserQuestion,
  type AskUserQuestionData,
} from "@/components/ask-user-question";
import {
  ConnectionSetupPrompt,
  type ConnectionSetupPromptData,
} from "@/components/connection-setup-prompt";
import { AppSecretsPromptDialog } from "@/components/app-secrets-prompt-dialog";
import type { RuntimeAppSecretsPrompt } from "@/lib/agent-runtime-shared";
import type { Attachment } from "@/components/attachment-list";
import { Button } from "@/components/ui/button";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import type { WorkspaceSkillMenuItem } from "@/lib/workspace-skills";
import { useResolvedList } from "@/components/welcome-screen/use-resolved-list";
import { WelcomeScreen } from "@/components/welcome-screen";
import { BillingCreditNotice } from "@/components/chat-billing-credit-notice";
import {
  TopUpDialog,
  type TopUpDialogPack,
} from "@/components/billing/top-up-dialog";
import { UnlockPremiumModal } from "@/components/billing/unlock-premium-modal";
import {
  PlanUpgradeDialog,
  type PlanUpgradeDialogReason,
} from "@/components/billing/plan-upgrade-dialog";
import { OpenAiSignInDialog } from "@/components/billing/openai-sign-in-dialog";
import { ByokKeyDialog } from "@/components/onboarding/byok-key-dialog";
import { CamelCodeWelcomeDialog } from "@/components/camel-code-welcome-dialog";
import { CamelCodePickerAlert } from "@/components/camel-code-picker-alert";
import { CamelCodeAllowanceIndicator } from "@/components/camel-code-allowance-indicator";
import { ModelFallbackBanner } from "@/components/model-fallback-banner";
import { ChatErrorNotice } from "@/components/chat-error-notice";
import { ChatMessagesView } from "@/components/chat-messages-view";
import { ChatTranscriptErrorBoundary } from "@/components/chat-transcript-error-boundary";
import { ShareStatusButton } from "@/components/chat-share-status-button";
import {
  isImageFile,
  type NotebookPreviewLoadState,
} from "@/components/chat-file-preview";
import { ChatPreviewProvider } from "@/components/chat-preview/preview-context";
import {
  DEFAULT_NOTEBOOK_PREVIEW_STATE,
  MobileViewSwitcher,
  PreviewPanelShell,
} from "@/components/chat-preview/chat-preview-shell";
import { useConnectionSetupResponse } from "@/components/chat-preview/use-connection-setup-response";
import { mergeDeployRequestIntoDraft } from "@/lib/project-code";
import { ProjectCodeLeaveGuardProvider, useProjectCodeLeaveGuard } from "@/components/project-code/lazy";
import { useChatPreviewRenderState } from "@/components/chat-preview/use-chat-preview-render-state";
import { changedPreviewTargets } from "@/components/chat-preview/preview-session-compare";
import { useThreadPreview } from "@/components/chat-preview/use-thread-preview";
import { normalizePreviewTabs } from "../../workers/main/src/chat-thread/preview-state";
import {
  getPreviewTabId,
  shouldAutoRefreshFilePreview,
  supportsProjectCodeView,
} from "@/components/preview-panel/preview-utils";
import { cn } from "@/lib/utils";
import { CAMEL_CODE_LLM_MODEL } from "@/lib/llm-provider-config";
import { resolveMessageAuthorDisplayName } from "@/lib/message-author";
import { buildSlugMap, type MentionableProject } from "@/lib/mentions";
import { isFileDrag } from "@/lib/file-drag";
import {
  deriveIsAwaitingAssistant,
  deriveShowGlobalAssistantIndicator,
  deriveTurnSettled,
} from "@/lib/chat-working-indicator";
import {
  shouldShowModelFallbackNotice,
  type ChatAgentModelFallbackNotice,
  type ChatAgentStatePayload,
} from "@/lib/chat-agent-state";
import {
  checkForVersionSkew,
  isReloadSafeNow,
  registerReloadSafetyGuard,
  type VersionSkewTrigger,
} from "@/lib/version-skew";
import {
  recordCamelCodeWelcomeDismissal,
  shouldShowCamelCodeWelcome,
} from "@/lib/camel-code-welcome";
import {
  getBillingDialogIdentityKey,
  getWelcomeAutoOpenState,
  hasActiveBillingDialog,
  shouldNavigateToBillingForPausedModel,
  transitionBillingDialogState,
  type BillingDialogState,
} from "@/lib/billing-dialog-state";
import {
  SEND_ACK_TIMEOUT_MS,
  trackChatReconnectFlush,
  trackChatSendDispatched,
  trackChatSendQueuedOffline,
  trackChatStreamOpen,
} from "@/lib/chat-sse-telemetry";
import {
  CLIENT_OPEN,
  useRuntimeThread,
  type RuntimeThreadCallbacks,
  type RuntimeThreadSeed,
} from "@/lib/use-runtime-thread";
import { type AppUrlInput, getAppUrl, getAppIframeUrl } from "@/lib/app-url";
import {
  collectProjectReferencesFromMessages,
  collectProjectReferencesFromPreviewTabs,
  formatCopyFilePath,
  normalizeProjectCopyLookupKey,
  resolveProjectMentionSlug,
  type CopyFilePathTarget,
} from "@/lib/file-path-copy";
import { uploadWorkspaceFile } from "@/lib/workspace-upload.client";
import { optimizeImageForUpload } from "@/lib/image-upload-resize.client";
import { isManualCompactCommand } from "@/lib/slash-commands";
import { parseGoalCommand, parseGoalMessage } from "@/lib/thread-goal";
import { buildAppThreadFallbackTitle } from "@/lib/thread-title";
import { buildAppWorkSystemMessage } from "@/lib/app-chat-context";
import { normalizeThreadPreviewUserMessage } from "@/lib/thread-preview";
import {
  clearNewChatSubmitted,
  markNewChatSubmitted,
  newChatStartedAt,
  trackNewChatStage,
} from "@/lib/new-chat-timing";
import { NewChatPending } from "@/components/chat/new-chat-pending";
import { trackNewCamelActivationAfterAcceptedMessage } from "@/lib/marketing-attribution.client";
import {
  getDefaultLlmModel,
  getVisibleLlmModelOptions,
  isLlmModel,
} from "@/lib/llm-provider-config";
import {
  type ChatApiErrorContext,
  type ChatApiErrorPresentation,
  getChatApiErrorPresentation,
  isChatBillingOrCreditError,
} from "@/lib/chat-api-errors";
import {
  parseByokProvider,
  type OnboardingByokProvider,
} from "@/lib/byok-providers";
import {
  EMPTY_BYOK_CREDENTIAL,
  resolveOrgScopedByokApiKey,
  type OrgScopedByokCredential,
} from "@/lib/byok-credential-state";
import { modelCatalogEntriesForIds } from "@/lib/model-catalog";
import {
  deriveHostedCreditPause,
  findCheapestSelectableModel,
  shouldPromptToAddCamelCode,
  type HostedCreditPauseBilling,
  type ModelPausedReason,
  type ModelPickerOption,
} from "@/lib/model-picker-access";
import { resolveDefaultModelForChat } from "@/lib/model-picker-config";
import { getRecentModel, type RecentModelScope } from "@/lib/recent-model";
import {
  resolveDisplayedBillingCreditStatus,
  resolveRefreshedThreadModel,
  shouldSwitchExhaustedThreadModel,
  type BillingCreditStatus,
} from "@/lib/chat-credit-status";
import {
  draftsMatch,
  isComposerVisiblyEmpty,
  loadOwnDeliveryDraft,
  loadDraft,
  markDeliveryDraftAccepted,
  removeDeliveryDraft,
  rememberDeliverySend,
  replaceSubmittedDraft,
  useDraftPersistence,
  writeDeliveryDraft,
  writeDraft,
  type DeliveryDraftData,
} from "@/hooks/use-draft-persistence";
import { useBufferedState } from "@/hooks/use-buffered-state";
import {
  appendAttachmentReferences,
  isUserUploadMountPath,
} from "@/lib/chat-attachment-refs";
import { condensedTranscriptToMarkdown } from "@/lib/condensed-transcript";

export { ChatErrorNotice } from "@/components/chat-error-notice";
export { BillingCreditNotice } from "@/components/chat-billing-credit-notice";

// Agent-state payload from ChatThreadDO. Structure is the shared source of truth;
// the client fills the generic sub-types with its own component types and treats
// every field as optional (a partial state update may omit any of them).
type ChatAgentState = Partial<
  ChatAgentStatePayload<
    PreviewTarget,
    AskUserQuestionData,
    ConnectionSetupPromptData,
    LlmModel,
    RuntimeAppSecretsPrompt
  >
>;

type ChatAgentClient = {
  readyState: number;
  readonly transport: "websocket" | "poll";
  send(data: string): void;
  reconnect(): void;
  call<T = unknown>(
    method: string,
    args?: unknown[],
    options?: { timeout?: number },
  ): Promise<T>;
};

type SendMessageResult = {
  status: "accepted" | "busy" | "error";
  error?: string;
  code?: string;
  details?: unknown;
};

type ChatBillingAccessMode =
  | "enterprise"
  | "subscription"
  | "byok"
  | "credits"
  | "selfhost"
  | "camel_free";

export function isModelVisibleForChatRuntime(
  model: LlmModel,
  billingAccessMode: ChatBillingAccessMode | null,
  allowCamelCode = true,
): boolean {
  return model !== CAMEL_CODE_LLM_MODEL || (allowCamelCode && billingAccessMode !== "selfhost");
}

function sameJson(left: unknown, right: unknown): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

function getThreadRunningState(
  groups: readonly ChatGroupView[] | undefined,
  threadId: string | null,
  listedAsRunning: boolean,
) {
  for (const group of groups ?? []) {
    const thread = group.open_threads.find(item => item.id === threadId)
      ?? group.closed_threads.find(item => item.id === threadId);
    if (thread) return {
      isRunning: thread.status === "running",
      startedAt: thread.running_started_at,
      lastActiveAt: thread.last_active_at,
      activityAt: Math.max(thread.latest_user_message_at ?? 0, thread.last_user_message_at ?? 0, thread.last_assistant_completed_at ?? 0,
        thread.running_activity_at ?? 0, thread.running_started_at ?? 0),
    };
  }

  return { isRunning: listedAsRunning, startedAt: null, activityAt: 0 };
}

interface ChatBaseProps {
  threadId?: string;
  workspaceId: string;
  /**
   * A transcript to paint: a read-only view's whole history (the admin
   * viewer, a thread that could not move to the runtime), or the client
   * snapshot cache's while a runtime thread's view loads.
   */
  initialMessages?: Message[];
  initialTodos?: TodoItem[];
  threadModel?: LlmModel | null;
  llmProvider?: LlmProvider | null;
  allowedThreadModels?: LlmModel[] | null;
  modelOptions?: ReadonlyArray<ModelPickerOption> | null;
  effectivePickerDefaultModel?: LlmModel | null;
  hasEffectivePickerDefault?: boolean;
  allowCamelCode?: boolean;
  billingAccessMode?: ChatBillingAccessMode | null;
  canUnlockPremiumModels?: boolean;
  hostedCreditsPaused?: { reason: ModelPausedReason } | null;
  modelPickerSettingsHref?: string;
  allowOpenAiSubscription?: boolean;
  isOrgAdmin?: boolean;
  recentModelScope?: RecentModelScope | null;
  billingCreditStatus?: BillingCreditStatus | null;
  initialError?: string | null;
  newChatActionError?: string | null;
  initialPreviewTabs?: PreviewTarget[];
  initialActiveTabId?: string | null;
  /** Hostname from server for consistent URL generation (avoids hydration mismatch) */
  hostname?: AppUrlInput;
  /** True when messages are still loading (deferred data) */
  isLoadingMessages?: boolean;
  /** No composer or live connection: the admin viewer, or a thread that could not move to the runtime. */
  readOnly?: boolean;
  /** What the read-only view says above the transcript (default: the admin viewer's note). */
  readOnlyNotice?: string | null;
  chatGroupId?: string | null;
  initialWelcomeInput?: string | null;
  connections?: Integration[] | Promise<Integration[]>;
  projects?: MentionableProject[] | Promise<MentionableProject[]>;
  workspaceSkills?: WorkspaceSkillMenuItem[] | Promise<WorkspaceSkillMenuItem[]>;
  onSnapshotChange?: (snapshot: {
    messages: Message[];
    streamingMessageId: string | null;
    todos: TodoItem[];
  }) => void;
  /**
   * "runtime" reads the thread from the hosted agent runtime; "pending" waits,
   * unconnected, until the loader says the thread is there.
   */
  backend?: "runtime" | "pending";
  goalModeEnabled?: boolean;
  /** A runtime thread's first-paint data from the loader. */
  runtimeSeed?: RuntimeThreadSeed | null;
  /**
   * A new thread's first message, not yet accepted: this page sends it as
   * its creator, through the normal send path under this clientMessageId
   * (idempotent, so a reload or a second tab resends the same request).
   */
  initialSend?: { clientMessageId: string; text: string } | null;
}

interface ChatWelcomeData {
  userId: string | null;
  userName: string | null;
  allApps: WorkerScriptWithCreator[] | Promise<WorkerScriptWithCreator[]>;
  connections: Integration[] | Promise<Integration[]>;
  projects: MentionableProject[] | Promise<MentionableProject[]>;
  recentThreads: Thread[] | Promise<Thread[]>;
  renderedAt: number;
  group?: GroupNewChatPayload;
}

type ChatProps = ChatBaseProps &
  (
    | {
        /** New-chat app actions require the slug to build their app URL. */
        welcomeData: ChatWelcomeData;
        orgSlug: string;
      }
    | {
        welcomeData?: undefined;
        /** Existing/admin thread views may not have an owning org anymore. */
        orgSlug?: string;
      }
  );

interface CreditPacksResourceData {
  packs: TopUpDialogPack[];
  canTopUp: boolean;
  unavailableReason?: string | null;
}

function isPromiseLike<T>(
  value: T | Promise<T> | undefined,
): value is Promise<T> {
  return typeof (value as Promise<T> | undefined)?.then === "function";
}

const EMPTY_WORKER_APPS: WorkerScriptWithCreator[] = [];
const EMPTY_INTEGRATIONS: Integration[] = [];
const EMPTY_WORKSPACE_SKILLS: WorkspaceSkillMenuItem[] = [];
const EMPTY_MENTION_PROJECTS: MentionableProject[] = [];
const EMPTY_RECENT_THREADS: Thread[] = [];
const EMPTY_AUTOCOMPLETE_MESSAGES: ReadonlyArray<{
  role: "user" | "assistant";
  content: string;
}> = [];

export function resolveSelectedThreadModel(args: {
  threadId?: string;
  threadModel?: LlmModel | null;
  allowedThreadModels?: LlmModel[] | null;
  llmProvider?: LlmProvider | null;
  availableThreadModels: ReadonlyArray<ModelPickerOption>;
  effectivePickerDefaultModel: LlmModel | null;
  hasEffectivePickerDefault: boolean;
  recentModel?: LlmModel | null;
}): LlmModel {
  const availableModelIds = new Set(
    args.availableThreadModels.map((entry) => entry.id),
  );
  const selectableModels = args.availableThreadModels.filter(
    (entry) => !entry.locked,
  );
  const threadModelIsAvailable =
    Boolean(args.threadModel) && availableModelIds.has(args.threadModel!);

  // Existing threads keep their explicit model even if an admin later removes
  // it from the picker or free-mode billing now presents it as locked. The
  // server can still roll inaccessible hosted models over to camelCode.
  if (args.threadId && args.threadModel) {
    return args.threadModel;
  }

  const resolvedModel = resolveDefaultModelForChat({
    effectiveDefaultModel: args.hasEffectivePickerDefault
      ? args.effectivePickerDefaultModel
      : null,
    recentModel: args.recentModel,
    fallbackModel: args.threadModel ?? getDefaultLlmModel(args.llmProvider),
    visibleCatalog: selectableModels,
  });

  return (
    resolvedModel ??
    (threadModelIsAvailable ? args.threadModel : null) ??
    args.allowedThreadModels?.[0] ??
    getDefaultLlmModel(args.llmProvider)
  );
}

export function resolveAgentFallbackOptimisticModel(args: {
  threadId: string | null | undefined;
  model: unknown;
  notice: ChatAgentModelFallbackNotice | null | undefined;
  now?: number;
}): { threadId: string; model: LlmModel } | null {
  if (
    !args.threadId ||
    !isLlmModel(args.model) ||
    !shouldShowModelFallbackNotice(args.notice, args.model)
  ) {
    return null;
  }
  return { threadId: args.threadId, model: args.model };
}

export function shouldIgnoreStaleThreadModelResult(args: {
  threadId: string | null | undefined;
  nextModel: LlmModel;
  optimistic: { threadId: string; model: LlmModel } | null;
}): boolean {
  return Boolean(
    args.threadId &&
      args.optimistic?.threadId === args.threadId &&
      args.optimistic.model !== args.nextModel,
  );
}

type AuthoritativeThreadModel = {
  threadId: string;
  model: LlmModel;
  updatedAt: number;
};

export function shouldIgnoreOlderThreadModelUpdate(args: {
  threadId: string | null | undefined;
  nextModel: LlmModel;
  nextUpdatedAt: number | null | undefined;
  authoritative: AuthoritativeThreadModel | null;
}): boolean {
  const current = args.authoritative;
  if (
    !args.threadId ||
    current?.threadId !== args.threadId ||
    current.model === args.nextModel
  ) {
    return false;
  }
  return (
    typeof args.nextUpdatedAt !== "number" ||
    !Number.isFinite(args.nextUpdatedAt) ||
    args.nextUpdatedAt <= current.updatedAt
  );
}

function dispatchLocalThreadStatus(
  threadId: string | null | undefined,
  status: "idle" | "running",
  options: {
    latestUserMessage?: string | null;
    latestUserMessageAt?: number | null;
    firstUserMessage?: string | null;
    runningActivityText?: string | null;
    runningActivityAt?: number | null;
    runningStartedAt?: number | null;
  } = {},
): void {
  if (typeof window === "undefined" || !threadId) return;
  window.dispatchEvent(
    new CustomEvent("camelai:thread-status", {
      detail: { threadId, status, ...options },
    }),
  );
}

function dispatchLocalThreadSummaryUpdate(
  threadId: string | null | undefined,
  patch: {
    title?: string;
    model?: LlmModel;
    updatedAt?: number;
  },
): void {
  if (typeof window === "undefined" || !threadId) return;
  const updatedAt =
    typeof patch.updatedAt === "number" && Number.isFinite(patch.updatedAt)
      ? patch.updatedAt
      : Date.now();
  window.dispatchEvent(
    new CustomEvent("camelai:thread-status", {
      detail: { threadId, ...patch, updatedAt },
    }),
  );
}

interface PendingDeliveryDraft {
  workspaceId: string;
  threadId: string | null;
  clientMessageId: string;
  text: string;
  attachments: Attachment[];
  acceptedAt: number | null;
}

function pendingDeliveryDraftFromStored(
  workspaceId: string,
  threadId: string | null,
  draft: DeliveryDraftData,
): PendingDeliveryDraft {
  return {
    workspaceId,
    threadId,
    clientMessageId: draft.clientMessageId,
    text: draft.text,
    attachments: draft.attachments,
    acceptedAt: draft.acceptedAt,
  };
}

function getCompletedAttachments(attachments: Attachment[]): Attachment[] {
  return attachments.filter((attachment) => attachment.status === "complete");
}

function buildMessageContent(text: string, attachments: Attachment[]): string {
  return appendAttachmentReferences(
    text,
    getCompletedAttachments(attachments).map((attachment) => ({
      path: attachment.path,
      kind:
        attachment.kind === "transcript"
          ? "generated_transcript"
          : "user_upload",
      sourceThreadId: attachment.sourceThreadId,
      sourceTitle: attachment.sourceTitle,
    })),
  );
}

function sanitizeGeneratedFilename(value: string): string {
  const basename = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return basename || "chat";
}

const STREAM_MESSAGE_RENDER_THROTTLE_MS = 50;

const CHAT_SCROLL_CONTAINER_STYLE = {
  overflowAnchor: "none",
} as CSSProperties;

export default function Chat(props: ChatProps) {
  const auth = useAuthData();
  // Drop the in-memory composer and pending submissions when the account changes.
  return (
    <ProjectCodeLeaveGuardProvider>
      <ChatBody key={auth.user?.id} auth={auth} {...props} />
    </ProjectCodeLeaveGuardProvider>
  );
}

function ChatBody({
  auth,
  threadId,
  workspaceId,
  initialMessages,
  initialTodos = [],
  threadModel: providedThreadModel,
  llmProvider,
  allowedThreadModels: providedAllowedThreadModels,
  modelOptions: providedModelOptions,
  effectivePickerDefaultModel = null,
  hasEffectivePickerDefault = false,
  allowCamelCode = true,
  billingAccessMode = null,
  canUnlockPremiumModels = false,
  hostedCreditsPaused = null,
  modelPickerSettingsHref = "/settings/organization/models",
  allowOpenAiSubscription = false,
  isOrgAdmin = false,
  recentModelScope,
  billingCreditStatus,
  initialError,
  newChatActionError,
  initialPreviewTabs,
  initialActiveTabId,
  hostname,
  orgSlug,
  isLoadingMessages = false,
  readOnly = false,
  readOnlyNotice = null,
  chatGroupId = null,
  initialWelcomeInput,
  connections,
  projects,
  workspaceSkills,
  onSnapshotChange,
  backend = "runtime",
  goalModeEnabled = false,
  // No default: `undefined` (no seed at all) means "use the display props" below.
  runtimeSeed,
  initialSend = null,
  welcomeData,
}: ChatProps & { auth: ReturnType<typeof useAuthData> }) {
  const threadModel =
    providedThreadModel &&
    !isModelVisibleForChatRuntime(providedThreadModel, billingAccessMode)
      ? getDefaultLlmModel(llmProvider)
      : providedThreadModel;
  const allowedThreadModels = useMemo(
    () =>
      providedAllowedThreadModels?.filter((model) =>
        isModelVisibleForChatRuntime(model, billingAccessMode, allowCamelCode),
      ),
    [allowCamelCode, billingAccessMode, providedAllowedThreadModels],
  );
  const modelOptions = useMemo(
    () =>
      providedModelOptions?.filter((entry) =>
        isModelVisibleForChatRuntime(entry.id, billingAccessMode, allowCamelCode),
      ),
    [allowCamelCode, billingAccessMode, providedModelOptions],
  );
  const navigate = useNavigate();
  const location = useLocation();
  const { confirmLeave } = useProjectCodeLeaveGuard();
  const locationPathname = location.pathname;
  const locationSearch = location.search;
  const locationHash = location.hash;
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const submit = useSubmit();
  const chatGroupsContext = useOptionalChatGroups();
  const updateThreadModelFetcher = useFetcher<{
    thread?: {
      id: string;
      model: LlmModel;
      updated_at: number;
    };
    error?: string;
  }>();
  const creditPacksFetcher = useFetcher<CreditPacksResourceData>();
  const providerFetcher = useFetcher<{
    success?: boolean;
    error?: string;
  }>();
  const billingStatusFetcher = useFetcher<BillingCreditStatusResourceData>();
  const mentionSourcesFetcher = useFetcher<{
    connections?: Integration[];
    projects?: MentionableProject[];
    error?: string;
  }>();
  const { user, currentWorkspace, currentOrg, orgs } = auth;
  // Route data is authoritative, while auth context is a safe fallback during
  // client transitions and for older cached route payloads.
  const resolvedOrgSlug = orgSlug ?? currentOrg?.slug;
  const { isSidebarBillingDialogOpen } = useBillingDialogPresence();
  const isMobile = useIsMobile();
  const resolvedWorkspaceId = readOnly
    ? workspaceId
    : (currentWorkspace?.id ?? workspaceId);
  const isSubmittingNewThread =
    navigation.state !== "idle" &&
    navigation.formData?.get("intent") === "createThreadAndStart";
  const { parsedInitialMessages } = useInitialChatTranscript({ initialMessages });
  // The warm loader and thread-switch cache may also contain an optimistic bubble.
  const [abortedInitialIds, setAbortedInitialIds] = useState<ReadonlySet<string>>(() => new Set());
  const initialTranscript = useMemo(() => abortedInitialIds.size
    ? parsedInitialMessages.filter(message => !abortedInitialIds.has(message.clientMessageId ?? message.id))
    : parsedInitialMessages, [parsedInitialMessages, abortedInitialIds]);
  const previewWorkspaceId = workspaceId ?? resolvedWorkspaceId ?? "";
  const [checkoutTab] = useState(() => readCodeCheckout(location, user?.id, previewWorkspaceId)?.tabId);
  const previewSeed = useMemo(() => {
    // On an instant thread switch the route withholds the runtime seed until
    // the new thread loads. Its display props may still be the previous thread's.
    const useDisplayProps = runtimeSeed === undefined || readOnly;
    const tabs = runtimeSeed?.previewTabs ?? (useDisplayProps ? initialPreviewTabs : undefined);
    const active = runtimeSeed ? runtimeSeed.activeTabId : useDisplayProps ? initialActiveTabId : null;
    return {
      preview: normalizePreviewTabs(tabs, active, previewWorkspaceId, threadId),
      previewVersion: runtimeSeed ? runtimeSeed.previewVersion ?? -1 : 0,
    };
  }, [runtimeSeed, readOnly, initialPreviewTabs, initialActiveTabId, previewWorkspaceId, threadId]);

  // ai-chat owns the durable render history now. `messages` here holds only
  // optimistic pending user bubbles (the just-sent message before its persisted
  // skeleton echoes back through the hook); the transcript itself lives in the
  // stream hook below and is reconciled by id/clientMessageId at render time.
  const {
    state: messages,
    stateRef: messagesRef,
    setImmediate: setMessages,
  } = useBufferedState<Message[]>([], STREAM_MESSAGE_RENDER_THROTTLE_MS);
  const [loading, setLoading] = useState(false);
  const [billingDialog, setBillingDialog] = useState<BillingDialogState>({
    kind: "none",
  });
  const billingDialogRef = useRef(billingDialog);
  billingDialogRef.current = billingDialog;
  const billingIdentityKey = getBillingDialogIdentityKey(
    user?.id,
    currentOrg?.id,
  );
  const previousBillingIdentityKeyRef = useRef(billingIdentityKey);
  const autoOpenedWelcomeIdentityKeysRef = useRef(new Set<string>());
  const openWelcomeIdentityRef = useRef<{
    userId: string;
    orgId: string;
  } | null>(null);
  const [selectedProvider, setSelectedProvider] =
    useState<OnboardingByokProvider>("openrouter");
  const [providerCredential, setProviderCredential] =
    useState<OrgScopedByokCredential>(EMPTY_BYOK_CREDENTIAL);
  const providerApiKey = resolveOrgScopedByokApiKey(
    providerCredential,
    currentOrg?.id,
  );
  const [awsRegion, setAwsRegion] = useState("us-east-1");
  const [providerError, setProviderError] = useState<string | null>(null);
  const resetByokForm = useCallback(() => {
    setProviderCredential(EMPTY_BYOK_CREDENTIAL);
    setProviderError(null);
  }, []);
  const [modelFallbackNotice, setModelFallbackNotice] =
    useState<ChatAgentModelFallbackNotice | null>(null);
  const [pendingMessages, setPendingMessagesState] = useState<Message[]>([]);
  const [currentTodos, setCurrentTodos] = useState<TodoItem[]>(initialTodos);

  const agentEnabled =
    !readOnly && backend === "runtime" && Boolean(threadId && resolvedWorkspaceId);
  const activeThreadRunningState = useMemo(
    () => getThreadRunningState(chatGroupsContext?.groups, threadId ?? null, !!threadId && !!chatGroupsContext?.runningThreadIds?.has(threadId)),
    [chatGroupsContext?.groups, chatGroupsContext?.runningThreadIds, threadId],
  );
  // The runtime connection's lifecycle callbacks reference many callbacks
  // defined later in the component; stable wrappers read them from a ref so
  // the connection can mount here.
  const agentCallbacksRef = useRef<{
    onOpen: () => void;
    onStateUpdate: (state: ChatAgentState) => void;
    onPreviewOpen?: (target: PreviewTarget) => void;
    onSendAborted?: (clientMessageId: string, text: string) => void;
  }>({
    onOpen: () => {},
    onStateUpdate: () => {},
  });
  // The runtime thread answers Chat's two seams: the connection's calls and
  // the transcript stream, from the runtime's watcher.
  const runtimeThread = useRuntimeThread({
    threadId,
    workspaceId: resolvedWorkspaceId,
    seed: runtimeSeed,
    enabled: agentEnabled,
    activity: activeThreadRunningState,
    callbacks: agentCallbacksRef as unknown as {
      current: RuntimeThreadCallbacks;
    },
  });
  const piChat = runtimeThread.chat;
  const runtimeLoadOlder = runtimeThread.loadOlder;
  // The watcher pages older history itself; this says whether there is more.
  const hasOlderMessages = runtimeThread.hasOlder;
  const [isLoadingOlderMessages, setIsLoadingOlderMessages] = useState(false);
  const [olderMessagesError, setOlderMessagesError] = useState<string | null>(
    null,
  );
  const isStreaming = piChat.isStreaming;
  // A new chat's first streamed output (its reasoning, or its reply).
  useEffect(() => {
    if (piChat.status === "streaming") trackNewChatStage(threadId, "first_output");
  }, [piChat.status, threadId]);
  const isStreamingRef = useRef(false);
  isStreamingRef.current = isStreaming;

  // Snapshot the rendered transcript for instant paint on thread switch. Keyed
  // on the hook history + optimistic bubbles; `displayMessagesRef` holds the
  // merged view (defined below, read at effect time).
  useEffect(() => {
    if (!threadId || readOnly) return;
    onSnapshotChange?.({
      messages: displayMessagesRef.current,
      streamingMessageId: piChat.streamingMessageId,
      todos: currentTodos,
    });
  }, [
    currentTodos,
    piChat.messages,
    piChat.streamingMessageId,
    messages,
    onSnapshotChange,
    readOnly,
    threadId,
  ]);
  const [pendingQuestion, setPendingQuestion] =
    useState<AskUserQuestionData | null>(null);
  const optimisticallyAnsweredQuestionIdRef = useRef<string | null>(null);
  const [pendingAppSecretsPrompt, setPendingAppSecretsPrompt] =
    useState<RuntimeAppSecretsPrompt | null>(null);
  const optimisticallyResolvedAppSecretsInputIdRef = useRef<string | null>(null);
  const currentChatPath = useMemo(
    () => `${locationPathname}${locationSearch}${locationHash}`,
    [locationHash, locationPathname, locationSearch],
  );
  const transitionBillingDialog = useCallback(
    (next: BillingDialogState) => {
      const previous = billingDialogRef.current;
      const transition = transitionBillingDialogState(
        previous,
        next,
      );
      if (previous.kind === "byok" && next.kind !== "byok") {
        resetByokForm();
      }
      if (transition.shouldRecordWelcomeDismissal) {
        const welcomeIdentity = openWelcomeIdentityRef.current;
        try {
          if (welcomeIdentity) {
            recordCamelCodeWelcomeDismissal(
              window.localStorage,
              welcomeIdentity.userId,
              welcomeIdentity.orgId,
            );
          }
        } catch {
          // Storage is optional. Closing the dialog must always succeed.
        }
        openWelcomeIdentityRef.current = null;
      }
      billingDialogRef.current = transition.state;
      setBillingDialog(transition.state);
    },
    [resetByokForm],
  );
  const handleBillingDialogOpenChange = useCallback(
    (open: boolean) => {
      if (!open) transitionBillingDialog({ kind: "none" });
    },
    [transitionBillingDialog],
  );
  useEffect(() => {
    if (previousBillingIdentityKeyRef.current === billingIdentityKey) return;
    previousBillingIdentityKeyRef.current = billingIdentityKey;
    resetByokForm();
    transitionBillingDialog({ kind: "none" });
  }, [billingIdentityKey, resetByokForm, transitionBillingDialog]);
  useEffect(() => {
    if (
      !allowCamelCode ||
      billingDialog.kind !== "none" ||
      !billingIdentityKey
    ) {
      return;
    }

    let shouldShowWelcome = false;
    try {
      shouldShowWelcome = shouldShowCamelCodeWelcome(window.localStorage, {
        billingAccessMode,
        userId: user?.id ?? null,
        orgId: currentOrg?.id ?? null,
        hasActiveThread: Boolean(threadId),
      });
    } catch {
      return;
    }

    const next = getWelcomeAutoOpenState(
      billingDialog,
      autoOpenedWelcomeIdentityKeysRef.current,
      billingIdentityKey,
      shouldShowWelcome,
    );
    if (!next || !user?.id || !currentOrg?.id) return;

    autoOpenedWelcomeIdentityKeysRef.current.add(billingIdentityKey);
    openWelcomeIdentityRef.current = {
      userId: user.id,
      orgId: currentOrg.id,
    };
    transitionBillingDialog(next);
  }, [
    allowCamelCode,
    billingAccessMode,
    billingDialog,
    billingIdentityKey,
    currentOrg?.id,
    threadId,
    transitionBillingDialog,
    user?.id,
  ]);
  const [planUpgradeReason, setPlanUpgradeReason] =
    useState<PlanUpgradeDialogReason>("default");
  const [previewQuotaAlert, setPreviewQuotaAlert] = useState<{
    tabId: string;
    scriptName: string;
  } | null>(null);
  const openPlanUpgrade = useCallback(
    (reason: PlanUpgradeDialogReason = "default") => {
      if (currentOrg?.billing_status === "past_due") {
        void navigate("/settings/organization/billing");
        return;
      }
      setPlanUpgradeReason(reason);
      transitionBillingDialog({ kind: "plans" });
    },
    [currentOrg?.billing_status, navigate, transitionBillingDialog],
  );
  const openBillingTopUp = useCallback(() => {
    transitionBillingDialog({ kind: "topup" });
    if (
      !creditPacksFetcher.data &&
      creditPacksFetcher.state === "idle" &&
      typeof creditPacksFetcher.load === "function"
    ) {
      creditPacksFetcher.load("/api/billing/credit-packs");
    }
  }, [creditPacksFetcher, transitionBillingDialog]);
  const openByokDialog = useCallback(() => {
    resetByokForm();
    transitionBillingDialog({ kind: "byok" });
  }, [resetByokForm, transitionBillingDialog]);
  const openOpenAiSignIn = useCallback(() => {
    transitionBillingDialog({ kind: "openai" });
  }, [transitionBillingDialog]);
  const isAnyBillingDialogOpen = hasActiveBillingDialog(
    billingDialog,
    isSidebarBillingDialogOpen,
  );

  useSettledFetcherResult(providerFetcher.state, providerFetcher.data, (result) => {
    if (result.error) {
      setProviderError(result.error);
      return;
    }
    if (result.success) {
      if (billingDialogRef.current.kind === "byok") {
        transitionBillingDialog({ kind: "none" });
      }
      revalidator.revalidate();
    }
  });

  const saveByokProvider = useCallback(() => {
    if (!currentOrg?.id) {
      setProviderError("We couldn't identify the current organization.");
      return;
    }
    if (!providerApiKey.trim()) {
      setProviderError("Enter an API key to continue.");
      return;
    }
    setProviderError(null);
    const payload: Record<string, string> = {
      intent: "setProvider",
      provider: selectedProvider,
    };
    if (selectedProvider === "bedrock") {
      payload.bearer_token = providerApiKey.trim();
      payload.aws_region = awsRegion;
    } else {
      payload.api_key = providerApiKey.trim();
    }
    providerFetcher.submit(payload, {
      method: "POST",
      action: `/api/orgs/${currentOrg.id}/llm-provider`,
      encType: "application/json",
    });
  }, [
    awsRegion,
    currentOrg?.id,
    providerApiKey,
    providerFetcher,
    selectedProvider,
  ]);
  // Code view tracks the subscription webhook and owns its checkout feedback.
  useCheckoutStatus({
    hash: locationHash,
    navigate,
    pathname: locationPathname,
    search: checkoutTab ? "" : locationSearch,
  });

  useEffect(() => {
    if (!initialWelcomeInput) {
      return;
    }

    setWelcomeInput((current) => {
      const shouldApply =
        current.trim().length === 0 ||
        current === lastAppliedWelcomeInputRef.current;

      if (!shouldApply) {
        return current;
      }

      lastAppliedWelcomeInputRef.current = initialWelcomeInput;
      return initialWelcomeInput;
    });
  }, [initialWelcomeInput]);

  useEffect(() => {
    if (threadId) {
      return;
    }
    if (!locationSearch.includes("prompt_key=")) {
      return;
    }

    const url = new URL(window.location.href);
    if (!url.searchParams.has("prompt_key")) {
      return;
    }

    url.searchParams.delete("prompt_key");
    window.history.replaceState(
      null,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
  }, [locationSearch, threadId]);

  const previousWelcomeWorkspaceIdRef = useRef<string | null>(
    resolvedWorkspaceId ?? null,
  );

  useEffect(() => {
    if (threadId || readOnly) {
      previousWelcomeWorkspaceIdRef.current = resolvedWorkspaceId ?? null;
      return;
    }

    const nextWorkspaceId = resolvedWorkspaceId ?? null;
    if (previousWelcomeWorkspaceIdRef.current === nextWorkspaceId) {
      return;
    }

    previousWelcomeWorkspaceIdRef.current = nextWorkspaceId;
    pendingDeliveryDraftRef.current = null;
    skipNextEmptyDraftSaveRef.current = false;

    const nextDraft = initialWelcomeInput
      ? null
      : loadDraft(user?.id, nextWorkspaceId, null);
    setWelcomeInput(initialWelcomeInput ?? nextDraft?.text ?? "");
    setAttachments(nextDraft?.attachments ?? []);
  }, [initialWelcomeInput, readOnly, resolvedWorkspaceId, threadId, user?.id]);

  const {
    clearManualCompactionQueue,
    compactingPriorMessageId,
    compactingPriorMessageIdRef,
    completeActiveManualCompaction,
    hasCapturedCompactionSummaryRef,
    isAutoCompactingRef,
    isCompacting,
    queueManualCompaction,
    setCompactingPriorMessageId,
    syncCompactionIndicator,
  } = useChatCompaction();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const {
    displayMessages,
    displayMessagesRef,
    skillSheetsByToolId,
    visibleMessages,
  } = useChatTranscriptProjection({
    liveMessages: piChat.messages,
    optimisticMessages: messages,
    parsedInitialMessages: initialTranscript,
    readOnly,
  });
  // Turn duration/completion badges keyed by the assistant message id, plus the
  // one-shot "freshly completed" highlight. Derived from each completed turn's
  // metadata (turnDurationMs / completedAtMs ride message-metadata.pi on the
  // assistant message). Replaces the retired Agent-state lastCompletedTurn channel.
  const {
    completedTurns,
    freshlyCompletedTurnId,
    clearFreshlyCompletedTurnId,
  } = useCompletedTurns(displayMessages, threadId);
  useFreeTierUpgradePrompt({
    freshlyCompletedTurnId,
    enabled: billingAccessMode === "camel_free" && currentOrg?.billing_status !== "past_due" && !readOnly,
    userId: user?.id ?? null,
    orgId: currentOrg?.id ?? null,
    isOrgAdmin,
    isAnyBillingDialogOpen,
    onShow: openPlanUpgrade,
  });
  // Refs to track current state for use in callbacks (avoids stale closures)
  // The most recent terminal error already surfaced, so the state-driven error
  // is shown exactly once even across re-renders/reconnects.
  const lastAppliedErrorIdRef = useRef<string | null>(null);
  const pendingMessagesRef = useRef(pendingMessages);
  const acceptedPendingMessageIdsRef = useRef<Set<string>>(new Set());
  const billingRefreshSequenceRef = useRef(0);
  const pendingThreadContextRef = useRef({
    workspaceId: resolvedWorkspaceId,
    threadId,
    readOnly,
  });
  pendingThreadContextRef.current = {
    workspaceId: resolvedWorkspaceId,
    threadId,
    readOnly,
  };

  const prevInitialTodosRef = useRef(initialTodos);
  const previousPreviewThreadIdRef = useRef(threadId);

  const setPendingMessages = useCallback(
    (updater: Message[] | ((prev: Message[]) => Message[])) => {
      const next =
        typeof updater === "function"
          ? updater(pendingMessagesRef.current)
          : updater;
      pendingMessagesRef.current = next;
      setPendingMessagesState(next);
    },
    [],
  );

  // Drop optimistic pending bubbles once their persisted skeleton has echoed
  // back through the hook (matched by id / clientMessageId), so the local list
  // stays bounded to genuinely in-flight sends.
  useEffect(() => {
    if (messagesRef.current.length === 0) return;
    const baseKeys = new Set<string>();
    for (const message of piChat.messages) {
      baseKeys.add(message.id);
      if (message.clientMessageId) baseKeys.add(message.clientMessageId);
    }
    const remaining = messagesRef.current.filter(
      (message) =>
        !baseKeys.has(message.id) &&
        !(message.clientMessageId && baseKeys.has(message.clientMessageId)),
    );
    if (remaining.length !== messagesRef.current.length) {
      setMessages(remaining);
    }
  }, [piChat.messages, setMessages]);

  useLayoutEffect(() => {
    const initialTodosChanged = initialTodos !== prevInitialTodosRef.current;
    if (!initialTodosChanged) {
      return;
    }

    if (
      initialTodos.length === 0 ||
      currentTodos.length > 0 ||
      loading ||
      isStreaming ||
      pendingMessagesRef.current.length > 0
    ) {
      return;
    }
    prevInitialTodosRef.current = initialTodos;
    setCurrentTodos(initialTodos);
  }, [currentTodos.length, initialTodos, isStreaming, loading]);

  // The streaming assistant message is the transcript tail while the hook
  // reports an active stream (see usePiChatStream.streamingMessageId).
  const activeAssistantMessageId = piChat.streamingMessageId;
  // assistantTurnActive / showGlobalAssistantIndicator are defined below after
  // the transcript tail and durable/live running state are available.
  const runningStartedAt = activeThreadRunningState.isRunning
    ? activeThreadRunningState.startedAt
    : null;
  const [input, setInput] = useState("");
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<ChatApiErrorPresentation | null>(() =>
    initialError
      ? getChatApiErrorPresentation(initialError, {
          llmProvider,
          threadModel,
          isOrgAdmin,
        })
      : null,
  );
  useEffect(() => {
    if (error?.kind !== "camel_code_daily_limit") return;
    const timer = window.setTimeout(
      () => setError((current) => current === error ? null : current),
      Math.max(0, error.allowance.resetsAt - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [error]);
  const [welcomeInput, setWelcomeInput] = useState(
    () => initialWelcomeInput ?? "",
  );
  const autocompleteUserId = !readOnly
    ? (user?.id ?? welcomeData?.userId ?? null)
    : null;
  const previousAutocompleteUserIdRef = useRef<string | null>(autocompleteUserId);
  useEffect(() => {
    const previousUserId = previousAutocompleteUserIdRef.current;
    previousAutocompleteUserIdRef.current = autocompleteUserId;
    if (previousUserId && previousUserId !== autocompleteUserId) {
      setInput("");
      setWelcomeInput("");
    }
  }, [autocompleteUserId]);
  const autocompleteMessages = useMemo(
    () => buildAutocompleteMessages(displayMessages),
    [displayMessages],
  );
  const appliedRecentModelScopeRef = useRef<string | null>(null);
  const optimisticThreadModelRef = useRef<{
    threadId: string;
    model: LlmModel;
  } | null>(null);
  const authoritativeThreadModelRef = useRef<AuthoritativeThreadModel | null>(
    null,
  );
  const baseAvailableThreadModels = useMemo<ModelPickerOption[]>(() => {
    if (Array.isArray(modelOptions)) {
      return [...modelOptions];
    }
    if (Array.isArray(allowedThreadModels)) {
      return modelCatalogEntriesForIds(allowedThreadModels);
    }

    const options = getVisibleLlmModelOptions(
      threadModel ?? getDefaultLlmModel(llmProvider),
      {
        orgProvider: llmProvider,
        allowOpenAiSubscription,
        allowCamelCode: allowCamelCode && billingAccessMode !== "selfhost",
      },
    );
    return modelCatalogEntriesForIds(options.map((option) => option.value));
  }, [
    allowedThreadModels,
    allowCamelCode,
    allowOpenAiSubscription,
    billingAccessMode,
    llmProvider,
    modelOptions,
    threadModel,
  ]);
  // A camelCode model supplied by the loader is a billing decision, not a
  // generic platform fallback. Do not let a stale premium recent-model choice
  // replace it for a zero-credit new chat.
  const shouldUseRecentModelFallback =
    !hasEffectivePickerDefault && threadModel !== CAMEL_CODE_LLM_MODEL;
  const modelRecentScope = useMemo<RecentModelScope | null>(() => {
    if (readOnly) return null;
    if (!shouldUseRecentModelFallback) return null;
    if (recentModelScope) return recentModelScope;
    if (!currentOrg?.id || !resolvedWorkspaceId) return null;
    return { orgId: currentOrg.id, workspaceId: resolvedWorkspaceId };
  }, [
    currentOrg?.id,
    readOnly,
    recentModelScope,
    resolvedWorkspaceId,
    shouldUseRecentModelFallback,
  ]);
  const [selectedThreadModel, setSelectedThreadModel] = useState<LlmModel>(() =>
    resolveSelectedThreadModel({
      threadId,
      threadModel,
      allowedThreadModels,
      llmProvider,
      availableThreadModels: baseAvailableThreadModels,
      effectivePickerDefaultModel,
      hasEffectivePickerDefault,
    }),
  );
  const { allowance: camelCodeAllowance, refresh: refreshCamelCodeAllowance } =
    useCamelCodeAllowance({
      workspaceId: resolvedWorkspaceId,
      model: selectedThreadModel,
      enabled: !readOnly && allowCamelCode,
    });
  useEffect(() => {
    setError((current) =>
      current?.kind === "camel_code_daily_limit" &&
      (selectedThreadModel !== CAMEL_CODE_LLM_MODEL ||
        (camelCodeAllowance !== null &&
          (camelCodeAllowance.resetsAt > current.allowance.resetsAt ||
            camelCodeAllowance.remaining === null ||
            (camelCodeAllowance.limit !== current.allowance.limit &&
              camelCodeAllowance.remaining !== null && camelCodeAllowance.remaining > 0))))
        ? null
        : current,
    );
  }, [selectedThreadModel, camelCodeAllowance]);
  const selectedThreadModelRef = useRef<LlmModel>(selectedThreadModel);
  const locationSearchRef = useRef(locationSearch);

  useEffect(() => {
    selectedThreadModelRef.current = selectedThreadModel;
  }, [selectedThreadModel]);

  useEffect(() => {
    locationSearchRef.current = locationSearch;
  }, [locationSearch]);

  const {
    currentBillingCreditStatus,
    refreshedThreadModel,
    refreshBillingCreditStatusAfterTurn,
  } = useBillingCreditStatus({
    billingStatusFetcher,
    initialStatus: billingCreditStatus,
    threadId,
    selectedThreadModelRef,
    locationSearchRef,
  });
  const liveHostedCreditPause = useMemo(
    () =>
      deriveHostedCreditPause({
        modelOptions: baseAvailableThreadModels,
        billingAccessMode,
        llmProvider: llmProvider ?? null,
        allowOpenAiSubscription,
        billing: currentBillingCreditStatus
          ? ({
              billingStatus: currentBillingCreditStatus.billingStatus,
              availableCreditsCents:
                currentBillingCreditStatus.availableCreditsCents,
            } satisfies HostedCreditPauseBilling)
          : null,
      }),
    [
      allowOpenAiSubscription,
      baseAvailableThreadModels,
      billingAccessMode,
      currentBillingCreditStatus,
      llmProvider,
    ],
  );
  const availableThreadModels = liveHostedCreditPause.modelOptions;
  const effectiveHostedCreditsPaused = currentBillingCreditStatus
    ? liveHostedCreditPause.hostedCreditsPaused
    : hostedCreditsPaused;
  const availableThreadModelIds = useMemo(
    () =>
      new Set(
        availableThreadModels
          .filter((entry) => !entry.locked)
          .map((entry) => entry.id),
      ),
    [availableThreadModels],
  );
  const selectableThreadModels = useMemo(
    () => availableThreadModels.filter((entry) => !entry.locked),
    [availableThreadModels],
  );
  const cheapestSelectableModel = useMemo(
    () => findCheapestSelectableModel(availableThreadModels),
    [availableThreadModels],
  );
  const shouldAddCamelCodeToPicker = allowCamelCode && shouldPromptToAddCamelCode(
    availableThreadModels,
    effectiveHostedCreditsPaused,
  );
  const noModelsMessage =
    shouldAddCamelCodeToPicker
      ? "Add camelCode to the model picker to continue for free."
      : selectableThreadModels.length === 0 && !(threadId && threadModel)
        ? "No models are available. Ask an admin to add a model in Settings > Models."
        : null;
  const openUnlockPremium = useCallback(
    (triggerModel: LlmModel | null) => {
      if (
        shouldNavigateToBillingForPausedModel(
          effectiveHostedCreditsPaused?.reason,
          isOrgAdmin,
        )
      ) {
        navigate("/settings/organization/billing");
        return;
      }
      transitionBillingDialog({ kind: "unlock", triggerModel });
    },
    [
      effectiveHostedCreditsPaused?.reason,
      isOrgAdmin,
      navigate,
      transitionBillingDialog,
    ],
  );
  const displayedBillingCreditStatus = resolveDisplayedBillingCreditStatus(
    currentBillingCreditStatus,
    selectedThreadModel,
    Boolean(effectiveHostedCreditsPaused),
    llmProvider,
    allowOpenAiSubscription,
  );

  const lastAppliedWelcomeInputRef = useRef(initialWelcomeInput ?? "");
  const [showScrollButton, setShowScrollButton] = useState(false);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const [forkingMessageId, setForkingMessageId] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>(() => []);
  const [contextUsedPercent, setContextUsedPercent] = useState<number | null>(
    null,
  );
  const attachmentPreviewUrlsRef = useRef<Set<string>>(new Set());
  const inputRef = useRef(input);
  const welcomeInputRef = useRef(welcomeInput);
  const attachmentsRef = useRef(attachments);
  inputRef.current = input;
  welcomeInputRef.current = welcomeInput;
  attachmentsRef.current = attachments;
  const prevErrorRef = useRef<ChatApiErrorPresentation | null>(null);
  const skipNextEmptyDraftSaveRef = useRef(false);
  const returnedSendTextRef = useRef<string | null>(null);
  const pendingDeliveryDraftRef = useRef<PendingDeliveryDraft | null>(null);
  const pendingNewThreadSubmissionRef = useRef<{
    workspaceId: string;
    text: string;
    attachments: Attachment[];
  } | null>(null);
  const handledNewChatActionErrorRef = useRef<string | null>(null);
  /** The chat being started from this page: shown from the click until the thread's page takes over. */
  const [pendingNewChat, setPendingNewChat] = useState<{
    message: Message | null;
    startedAt: number;
  } | null>(null);
  const pendingDraftCountRef = useRef(0);
  const restoredDraftKeyRef = useRef<string | null>(null);
  const { saveDraft, flushSave, cancelSave, clearDraft } = useDraftPersistence(
    user?.id,
    resolvedWorkspaceId,
    threadId ?? null,
  );
  const [isDragOver, setIsDragOver] = useState(false);

  useEffect(() => {
    if (readOnly || !resolvedWorkspaceId) {
      return;
    }

    const restoreKey = `${resolvedWorkspaceId}:${threadId ?? "new"}:${initialWelcomeInput ?? ""}`;
    if (restoredDraftKeyRef.current === restoreKey) {
      return;
    }
    restoredDraftKeyRef.current = restoreKey;

    const draft = threadId
      ? loadDraft(user?.id, resolvedWorkspaceId, threadId)
      : initialWelcomeInput
        ? null
        : loadDraft(user?.id, resolvedWorkspaceId, null);
    if (!draft) {
      return;
    }

    if (threadId) {
      if (!isComposerVisiblyEmpty(inputRef.current, attachmentsRef.current)) {
        return;
      }
      skipNextEmptyDraftSaveRef.current = true;
      inputRef.current = draft.text;
      attachmentsRef.current = draft.attachments;
      setInput(draft.text);
      setAttachments(draft.attachments);
      return;
    }

    if (
      !isComposerVisiblyEmpty(welcomeInputRef.current, attachmentsRef.current)
    ) {
      return;
    }
    skipNextEmptyDraftSaveRef.current = true;
    welcomeInputRef.current = draft.text;
    attachmentsRef.current = draft.attachments;
    setWelcomeInput(draft.text);
    setAttachments(draft.attachments);
  }, [initialWelcomeInput, readOnly, resolvedWorkspaceId, threadId, user?.id]);

  useLayoutEffect(() => {
    setError(
      initialError
        ? getChatApiErrorPresentation(initialError, {
            llmProvider,
            threadModel,
            isOrgAdmin,
          })
        : null,
    );
  }, [initialError, isOrgAdmin, llmProvider, threadModel]);

  useLayoutEffect(() => {
    if (
      !newChatActionError ||
      handledNewChatActionErrorRef.current === newChatActionError
    ) {
      return;
    }
    handledNewChatActionErrorRef.current = newChatActionError;
    clearNewChatSubmitted();
    setPendingNewChat(null);

    const pendingSubmission = pendingNewThreadSubmissionRef.current;
    pendingNewThreadSubmissionRef.current = null;
    if (!pendingSubmission || threadId || readOnly) {
      return;
    }

    if (
      pendingSubmission.workspaceId === resolvedWorkspaceId &&
      isComposerVisiblyEmpty(welcomeInputRef.current, attachmentsRef.current)
    ) {
      setWelcomeInput(pendingSubmission.text);
      setAttachments(pendingSubmission.attachments);
    }
    writeDraft(
      user?.id,
      pendingSubmission.workspaceId,
      null,
      pendingSubmission.text,
      pendingSubmission.attachments,
    );
  }, [newChatActionError, readOnly, resolvedWorkspaceId, threadId, user?.id]);

  // The tabs the chat opened with: a restored PDF waits for a click (see
  // TabRenderState.deferFileLoad).
  const {
    session: previewSession,
    restored: restoredPreviewTabIds,
    appRefresh,
    edit: editPreview,
    applyLocal: applyLocalPreview,
  } = useThreadPreview({
    threadId: threadId ?? "",
    workspaceId: previewWorkspaceId,
    enabled: agentEnabled,
    seed: previewSeed,
    running: piChat.isStreaming,
  });
  const previewTabs = useMemo(() => previewSession.tabs.map(target => ({
    id: getPreviewTabId(target), target,
  })), [previewSession.tabs]);
  const activeTabId = previewSession.activeTabId;
  const previewTabsRef = useRef<PreviewTab[]>(previewTabs);
  const activeTabIdRef = useRef<string | null>(activeTabId);
  previewTabsRef.current = previewTabs;
  activeTabIdRef.current = activeTabId;
  const activeTab = useMemo(
    () => previewTabs.find((tab) => tab.id === activeTabId) ?? null,
    [previewTabs, activeTabId],
  );
  const previewTarget = activeTab?.target ?? null;
  const [tabIframeKeys, setTabIframeKeys] = useState<Record<string, number>>(
    {},
  );
  const [tabFilePreviewKeys, setTabFilePreviewKeys] = useState<
    Record<string, number>
  >({});
  const [tabNotebookViewModes, setTabNotebookViewModes] = useState<
    Record<string, "report" | "notebook">
  >({});
  const [tabCodeRefreshKeys, setTabCodeRefreshKeys] = useState<Record<string, number>>({});
  const pendingCheckoutTab = useRef(checkoutTab);
  useEffect(() => {
    const tabId = pendingCheckoutTab.current;
    if (!tabId || !previewTabs.some(tab => tab.id === tabId)) return;
    pendingCheckoutTab.current = undefined;
    if (activeTabId !== tabId) applyLocalPreview({ op: "select", tabId });
    setTabFileViewModes(prev => ({ ...prev, [tabId]: "source" }));
    setMobileView("preview");
  }, [activeTabId, previewTabs, applyLocalPreview]);
  const [tabFileViewModes, setTabFileViewModes] = useState<
    Record<string, "preview" | "source">
  >({});
  const tabFileViewModesRef =
    useRef<Record<string, "preview" | "source">>(tabFileViewModes);
  tabFileViewModesRef.current = tabFileViewModes;
  const [tabNotebookStates, setTabNotebookStates] = useState<
    Record<string, NotebookPreviewLoadState>
  >({});
  const [tabNotebookPdfExporting, setTabNotebookPdfExporting] = useState<
    Record<string, boolean>
  >({});
  const [tabAppLoading, setTabAppLoading] = useState<Record<string, boolean>>(
    {},
  );
  const notebookViewMode = activeTabId
    ? (tabNotebookViewModes[activeTabId] ?? "report")
    : "report";
  const fileViewMode = activeTabId
    ? (tabFileViewModes[activeTabId] ?? "preview")
    : "preview";
  const activeNotebookState = activeTabId
    ? (tabNotebookStates[activeTabId] ?? DEFAULT_NOTEBOOK_PREVIEW_STATE)
    : DEFAULT_NOTEBOOK_PREVIEW_STATE;
  const isNotebookPdfExporting = activeTabId
    ? Boolean(tabNotebookPdfExporting[activeTabId])
    : false;
  const [mobileView, setMobileView] = useState<"chat" | "preview">("chat");
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const messageColumnRef = useRef<HTMLDivElement>(null);
  const olderPageScrollAnchorRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);
  const initialScrollDoneRef = useRef(false);
  const stickToBottomRef = useRef(true);
  const forceScrollOnNextUpdate = useRef(false);
  const chatAgentRef = useRef<ChatAgentClient | null>(null);

  const loadOlderMessages = useCallback(async () => {
    if (!hasOlderMessages || isLoadingOlderMessages) return;
    // The watcher reads the older page straight from the runtime.
    setIsLoadingOlderMessages(true);
    setOlderMessagesError(null);
    const container = scrollContainerRef.current;
    if (container) {
      olderPageScrollAnchorRef.current = {
        scrollHeight: container.scrollHeight,
        scrollTop: container.scrollTop,
      };
    }
    try {
      await runtimeLoadOlder();
    } catch (error) {
      console.error("Failed to load earlier chat messages:", error);
      olderPageScrollAnchorRef.current = null;
      setOlderMessagesError("Could not load earlier messages.");
    } finally {
      setIsLoadingOlderMessages(false);
    }
  }, [hasOlderMessages, isLoadingOlderMessages, runtimeLoadOlder]);

  useLayoutEffect(() => {
    const anchor = olderPageScrollAnchorRef.current;
    const container = scrollContainerRef.current;
    if (!anchor || !container) return;
    olderPageScrollAnchorRef.current = null;
    container.scrollTop =
      anchor.scrollTop + (container.scrollHeight - anchor.scrollHeight);
  }, [piChat.messages]);

  const optimisticallyClearedConnectionSetupRequestIdRef = useRef<
    string | null
  >(null);
  const {
    connectionSetupPrompt,
    handleConnectionSetupCancel: handleConnectionSetupCancelBase,
    handleConnectionSetupResponse,
    setConnectionSetupPrompt,
  } = useConnectionSetupResponse({
    chatAgentRef,
  });
  const handleConnectionSetupCancel = useCallback(() => {
    if (connectionSetupPrompt?.requestId) {
      optimisticallyClearedConnectionSetupRequestIdRef.current =
        connectionSetupPrompt.requestId;
    }
    handleConnectionSetupCancelBase();
  }, [connectionSetupPrompt?.requestId, handleConnectionSetupCancelBase]);
  const lastRunnerModelSelectionRef = useRef<string | null>(null);
  const iframeRefreshTimeoutsRef = useRef<
    Record<string, ReturnType<typeof setTimeout>>
  >({});
  const iframeRetryCountsRef = useRef<Record<string, number>>({});
  const iframeRetryTimeoutsRef = useRef<
    Record<string, ReturnType<typeof setTimeout>>
  >({});
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const fallbackRenderedAtRef = useRef<number>(Date.now());

  useLayoutEffect(() => {
    initialScrollDoneRef.current = false;
    stickToBottomRef.current = true;
    setCurrentTodos(initialTodos);
    setPendingQuestion(null);
    setContextUsedPercent(null);
    lastAppliedErrorIdRef.current = null;
    setModelFallbackNotice(null);
    compactingPriorMessageIdRef.current = null;
    setCompactingPriorMessageId(null);
  }, [threadId]);

  const clearAllIframeRefreshTimeouts = useCallback(() => {
    for (const timeout of Object.values(iframeRefreshTimeoutsRef.current)) {
      clearTimeout(timeout);
    }
    iframeRefreshTimeoutsRef.current = {};
    for (const timeout of Object.values(iframeRetryTimeoutsRef.current)) {
      clearTimeout(timeout);
    }
    iframeRetryTimeoutsRef.current = {};
    iframeRetryCountsRef.current = {};
  }, []);

  useLayoutEffect(() => {
    if (previousPreviewThreadIdRef.current === threadId) return;
    previousPreviewThreadIdRef.current = threadId;
    setTabIframeKeys({});
    setTabFilePreviewKeys({});
    setTabCodeRefreshKeys({});
    setTabNotebookViewModes({});
    setTabFileViewModes({});
    setTabNotebookStates({});
    setTabNotebookPdfExporting({});
    setTabAppLoading({});
    clearAllIframeRefreshTimeouts();
    setMobileView("chat");
  }, [threadId, clearAllIframeRefreshTimeouts]);

  // Retry iframe on transient errors (404/500/503) during deploy.
  // Dispatcher error pages postMessage({ type: 'chiridion-preview-error', status }) to parent.
  const IFRAME_MAX_RETRIES = 3;
  const IFRAME_RETRY_DELAY_MS = 2000;
  useEffect(() => {
    const appOriginContext = hostname && resolvedOrgSlug
      ? { hostname, orgSlug: resolvedOrgSlug }
      : null;

    function handlePreviewError(event: MessageEvent) {
      if (
        !event.data ||
        event.data.type !== "chiridion-preview-error" ||
        typeof event.data.status !== "number"
      )
        return;
      const status = event.data.status as number;

      // Match the message origin to an app tab
      const tabs = previewTabsRef.current;
      const matchedTab = appOriginContext
        ? tabs.find((tab) => {
            if (tab.target.kind !== "app") return false;
            const s = tab.target.scriptName;
            const expectedOrigin = new URL(
              getAppIframeUrl(s, appOriginContext.hostname, appOriginContext.orgSlug),
            ).origin;
            return event.origin === expectedOrigin;
          })
        : null;
      const tabId = matchedTab?.id ?? activeTabIdRef.current;
      if (!tabId) return;

      if (status === 429) {
        const scriptName =
          matchedTab?.target.kind === "app"
            ? matchedTab.target.scriptName
            : "This app";
        setPreviewQuotaAlert({ tabId, scriptName });
        return;
      }

      if (status !== 404 && status !== 500 && status !== 503) return;
      if (tabId !== activeTabIdRef.current) return;

      const retries = iframeRetryCountsRef.current[tabId] ?? 0;
      if (retries >= IFRAME_MAX_RETRIES) return;
      if (iframeRetryTimeoutsRef.current[tabId]) return;

      iframeRetryCountsRef.current[tabId] = retries + 1;
      iframeRetryTimeoutsRef.current[tabId] = setTimeout(() => {
        delete iframeRetryTimeoutsRef.current[tabId];
        setTabIframeKeys((prev) => ({
          ...prev,
          [tabId]: (prev[tabId] ?? 0) + 1,
        }));
      }, IFRAME_RETRY_DELAY_MS);
    }

    window.addEventListener("message", handlePreviewError);
    return () => window.removeEventListener("message", handlePreviewError);
  }, [hostname, resolvedOrgSlug]);

  const clearIframeTimersForTab = useCallback((tabId: string) => {
    const refreshTimeout = iframeRefreshTimeoutsRef.current[tabId];
    if (refreshTimeout) {
      clearTimeout(refreshTimeout);
      delete iframeRefreshTimeoutsRef.current[tabId];
    }
    const retryTimeout = iframeRetryTimeoutsRef.current[tabId];
    if (retryTimeout) {
      clearTimeout(retryTimeout);
      delete iframeRetryTimeoutsRef.current[tabId];
    }
    delete iframeRetryCountsRef.current[tabId];
    setTabAppLoading((prev) => {
      if (!(tabId in prev)) return prev;
      const next = { ...prev };
      delete next[tabId];
      return next;
    });
  }, []);

  useLayoutEffect(() => {
    for (const tabId of Object.keys(iframeRefreshTimeoutsRef.current)) {
      if (tabId !== activeTabId) clearIframeTimersForTab(tabId);
    }
    for (const tabId of Object.keys(iframeRetryTimeoutsRef.current)) {
      if (tabId !== activeTabId) clearIframeTimersForTab(tabId);
    }
  }, [activeTabId, clearIframeTimersForTab]);

  const revokeAttachmentPreviewUrl = useCallback((url?: string) => {
    if (!url) return;
    attachmentPreviewUrlsRef.current.delete(url);
    URL.revokeObjectURL(url);
  }, []);

  useEffect(() => {
    if (!currentTodos.length || isStreaming) return;
    const allComplete = currentTodos.every(
      (todo) => todo.status === "completed",
    );
    const timeout = setTimeout(
      () => {
        setCurrentTodos([]);
      },
      allComplete ? 1500 : 2000,
    );
    return () => clearTimeout(timeout);
  }, [currentTodos, isStreaming]);

  useEffect(() => {
    const optimistic = optimisticThreadModelRef.current;
    if (
      threadId &&
      optimistic?.threadId === threadId &&
      threadModel !== optimistic.model
    ) {
      return;
    }
    if (
      threadId &&
      optimistic?.threadId === threadId &&
      threadModel === optimistic.model
    ) {
      optimisticThreadModelRef.current = null;
    }
    const recentModel =
      !threadId && modelRecentScope
        ? getRecentModel(modelRecentScope, { orgProvider: llmProvider })
        : null;
    setSelectedThreadModel(
      resolveSelectedThreadModel({
        threadId,
        threadModel,
        allowedThreadModels,
        llmProvider,
        availableThreadModels,
        effectivePickerDefaultModel,
        hasEffectivePickerDefault,
        recentModel,
      }),
    );
  }, [
    allowedThreadModels,
    availableThreadModels,
    effectivePickerDefaultModel,
    hasEffectivePickerDefault,
    llmProvider,
    modelRecentScope,
    threadId,
    threadModel,
  ]);

  // Track connection ID to ignore events from stale transport instances
  // Ref to hold stable connect function for effect
  const resolvedWelcomeData = welcomeData ?? {
    userId: user?.id ?? null,
    userName: user?.name ?? null,
    allApps: EMPTY_WORKER_APPS,
    connections: EMPTY_INTEGRATIONS,
    projects: EMPTY_MENTION_PROJECTS,
    recentThreads: EMPTY_RECENT_THREADS,
    renderedAt: fallbackRenderedAtRef.current,
    group: undefined,
  };
  const autocompleteEligible = Boolean(
    autocompleteUserId && !readOnly && !noModelsMessage,
  );
  const autocompleteClient = useChatAutocomplete({
    userId: autocompleteUserId,
    enabled: autocompleteEligible,
  });
  const skills = useResolvedList(workspaceSkills, EMPTY_WORKSPACE_SKILLS, workspaceId);
  const rawMentionConnections = connections ?? resolvedWelcomeData.connections;
  const rawMentionProjects = projects ?? resolvedWelcomeData.projects;
  const [resolvedMentionConnections, setResolvedMentionConnections] = useState<
    Integration[]
  >(() => (Array.isArray(rawMentionConnections) ? rawMentionConnections : []));
  const [resolvedMentionProjects, setResolvedMentionProjects] = useState<
    MentionableProject[]
  >(() => (Array.isArray(rawMentionProjects) ? rawMentionProjects : []));
  useEffect(() => {
    if (Array.isArray(rawMentionConnections)) {
      setResolvedMentionConnections(rawMentionConnections);
      return;
    }
    if (!isPromiseLike(rawMentionConnections)) {
      setResolvedMentionConnections([]);
      return;
    }

    let cancelled = false;
    rawMentionConnections
      .then((nextConnections) => {
        if (!cancelled) setResolvedMentionConnections(nextConnections);
      })
      .catch(() => {
        if (!cancelled) setResolvedMentionConnections([]);
      });

    return () => {
      cancelled = true;
    };
  }, [rawMentionConnections]);
  useEffect(() => {
    if (Array.isArray(rawMentionProjects)) {
      setResolvedMentionProjects(rawMentionProjects);
      return;
    }
    if (!isPromiseLike(rawMentionProjects)) {
      setResolvedMentionProjects([]);
      return;
    }

    let cancelled = false;
    rawMentionProjects
      .then((nextProjects) => {
        if (!cancelled) setResolvedMentionProjects(nextProjects);
      })
      .catch(() => {
        if (!cancelled) setResolvedMentionProjects([]);
      });

    return () => {
      cancelled = true;
    };
  }, [rawMentionProjects]);
  const autocompleteAdditionalContext = useMemo(
    () =>
      buildAutocompleteAdditionalContext({
        workspaceName: currentWorkspace?.name,
        groupName: resolvedWelcomeData.group?.name,
        connections: resolvedMentionConnections,
        projects: resolvedMentionProjects,
      }),
    [
      currentWorkspace?.name,
      resolvedMentionConnections,
      resolvedMentionProjects,
      resolvedWelcomeData.group?.name,
    ],
  );
  const activeComposerAutocomplete = useMemo<PromptInputAutocompleteConfig | null>(() => {
    if (!autocompleteClient || !autocompleteUserId) return null;
    return {
      enabled: autocompleteEligible && !isLoadingMessages,
      contextKey: `${autocompleteUserId}:${currentOrg?.id ?? "org"}:${resolvedWorkspaceId}:${threadId ?? "new"}`,
      messages: autocompleteMessages,
      systemPrompt: CAMELAI_AUTOCOMPLETE_SYSTEM_PROMPT,
      additionalContext: autocompleteAdditionalContext,
      getSuggestions: autocompleteClient.getSuggestions,
      getAvailability: autocompleteClient.getAvailability,
    };
  }, [
    autocompleteAdditionalContext,
    autocompleteClient,
    autocompleteEligible,
    autocompleteMessages,
    autocompleteUserId,
    currentOrg?.id,
    isLoadingMessages,
    resolvedWorkspaceId,
    threadId,
  ]);
  const welcomeComposerAutocomplete = useMemo<PromptInputAutocompleteConfig | null>(() => {
    if (!autocompleteClient || !autocompleteUserId) return null;
    return {
      enabled: autocompleteEligible && !isSubmittingNewThread,
      contextKey: `${autocompleteUserId}:${currentOrg?.id ?? "org"}:${resolvedWorkspaceId}:welcome:${resolvedWelcomeData.group?.id ?? "root"}`,
      messages: EMPTY_AUTOCOMPLETE_MESSAGES,
      systemPrompt: CAMELAI_AUTOCOMPLETE_SYSTEM_PROMPT,
      additionalContext: autocompleteAdditionalContext,
      getSuggestions: autocompleteClient.getSuggestions,
      getAvailability: autocompleteClient.getAvailability,
    };
  }, [
    autocompleteAdditionalContext,
    autocompleteClient,
    autocompleteEligible,
    autocompleteUserId,
    currentOrg?.id,
    isSubmittingNewThread,
    resolvedWelcomeData.group?.id,
    resolvedWorkspaceId,
  ]);
  const mentionEntities = useMemo<AtMentionEntity[]>(
    () => [
      ...resolvedMentionConnections.map((connection) => ({
        ...connection,
        kind: "connection" as const,
      })),
      ...resolvedMentionProjects,
    ],
    [resolvedMentionConnections, resolvedMentionProjects],
  );
  const mentionSlugMap = useMemo(
    () => buildSlugMap(mentionEntities),
    [mentionEntities],
  );
  const formatFilePathForCopy = useCallback(
    (target: CopyFilePathTarget) =>
      formatCopyFilePath(target, { mentionSlugMap }),
    [mentionSlugMap],
  );
  const visibleProjectReferences = useMemo(
    () => [
      ...collectProjectReferencesFromPreviewTabs(previewTabs),
      ...collectProjectReferencesFromMessages(visibleMessages),
    ],
    [previewTabs, visibleMessages],
  );
  const attemptedProjectMentionRefreshesRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    attemptedProjectMentionRefreshesRef.current.clear();
  }, [resolvedWorkspaceId, threadId]);
  useEffect(() => {
    if (!resolvedWorkspaceId) return;
    if (mentionSourcesFetcher.state !== "idle") return;

    for (const reference of visibleProjectReferences) {
      if (
        resolveProjectMentionSlug(reference.project, mentionSlugMap, {
          projectId: reference.projectId,
        })
      ) {
        continue;
      }

      const projectKey = normalizeProjectCopyLookupKey(reference.project);
      if (!projectKey) continue;
      if (attemptedProjectMentionRefreshesRef.current.has(projectKey)) {
        continue;
      }
      attemptedProjectMentionRefreshesRef.current.add(projectKey);
      mentionSourcesFetcher.load(
        `/api/workspaces/${encodeURIComponent(resolvedWorkspaceId)}/mentions`,
      );
      return;
    }
  }, [
    mentionSlugMap,
    mentionSourcesFetcher,
    resolvedWorkspaceId,
    threadId,
    visibleProjectReferences,
  ]);
  const lastMentionSourcesFetchAtRef = useRef(0);
  const handleMentionMenuOpenChange = useCallback(
    (open: boolean) => {
      if (!open || !resolvedWorkspaceId) return;
      if (mentionSourcesFetcher.state !== "idle") return;
      const now = Date.now();
      if (now - lastMentionSourcesFetchAtRef.current < 15_000) return;
      lastMentionSourcesFetchAtRef.current = now;
      mentionSourcesFetcher.load(
        `/api/workspaces/${encodeURIComponent(resolvedWorkspaceId)}/mentions`,
      );
    },
    [mentionSourcesFetcher, resolvedWorkspaceId],
  );
  useEffect(() => {
    const data = mentionSourcesFetcher.data;
    if (data && Array.isArray(data.connections)) {
      setResolvedMentionConnections(data.connections);
    }
    if (data && Array.isArray(data.projects)) {
      setResolvedMentionProjects(data.projects);
    }
  }, [mentionSourcesFetcher.data]);
  const preserveDraftForDelivery = useCallback(
    (
      clientMessageId: string,
      draftThreadId: string | null,
      text: string,
      nextAttachments: Attachment[],
    ) => {
      if (!resolvedWorkspaceId) {
        return;
      }

      flushSave();

      pendingDraftCountRef.current++;
      pendingDeliveryDraftRef.current = {
        workspaceId: resolvedWorkspaceId,
        threadId: draftThreadId,
        clientMessageId,
        text,
        attachments: nextAttachments,
        acceptedAt: null,
      };
      writeDeliveryDraft(
        user?.id,
        resolvedWorkspaceId,
        draftThreadId,
        clientMessageId,
        text,
        nextAttachments,
      );
      skipNextEmptyDraftSaveRef.current = true;
    },
    [flushSave, resolvedWorkspaceId, user?.id],
  );

  const getStoredPendingDeliveryDraft = useCallback(() => {
    const context = pendingThreadContextRef.current;
    const workspaceId = context.workspaceId;
    const deliveryThreadId = context.threadId ?? null;
    if (!workspaceId) {
      return null;
    }

    const storedDraft = loadOwnDeliveryDraft(user?.id, workspaceId, deliveryThreadId);
    return storedDraft
      ? pendingDeliveryDraftFromStored(
          workspaceId,
          deliveryThreadId,
          storedDraft,
        )
      : null;
  }, [user?.id]);

  const syncNormalDraftAfterSubmitted = useCallback(
    (pendingDraft: PendingDeliveryDraft) => {
      const currentInput = inputRef.current;
      const currentAttachments = attachmentsRef.current;
      const submittedDraftStillVisible = draftsMatch(
        { text: currentInput, attachments: currentAttachments },
        pendingDraft,
      );

      // Cloudflare OS-style submit semantics: leave the submitted content in
      // the composer until the server has durably accepted it. Clear only the
      // exact snapshot that was sent; if the user edited the composer while the
      // RPC was in flight, their newer draft wins and must remain untouched.
      if (submittedDraftStillVisible) {
        cancelSave();
        skipNextEmptyDraftSaveRef.current = true;
        inputRef.current = "";
        attachmentsRef.current = [];
        setInput("");
        for (const attachment of currentAttachments) {
          revokeAttachmentPreviewUrl(attachment.previewUrl);
        }
        setAttachments([]);
      }

      replaceSubmittedDraft(
        user?.id,
        pendingDraft.workspaceId,
        pendingDraft.threadId,
        pendingDraft,
        inputRef.current,
        attachmentsRef.current,
      );
    },
    [cancelSave, revokeAttachmentPreviewUrl, user?.id],
  );

  const markPendingDeliveryDraftAccepted = useCallback(
    (clientMessageId: string) => {
      acceptedPendingMessageIdsRef.current.add(clientMessageId);
      const pendingDraft = pendingDeliveryDraftRef.current;

      if (pendingDraft?.clientMessageId === clientMessageId) {
        const acceptedAt = Date.now();
        pendingDeliveryDraftRef.current = { ...pendingDraft, acceptedAt };
        markDeliveryDraftAccepted(user?.id, pendingDraft.workspaceId, pendingDraft.threadId, clientMessageId);
        syncNormalDraftAfterSubmitted(pendingDraft);
        return;
      }

      const context = pendingThreadContextRef.current;
      const workspaceId = context.workspaceId;
      const deliveryThreadId = context.threadId ?? null;
      if (!workspaceId) {
        return;
      }

      const storedDraft = markDeliveryDraftAccepted(
        user?.id,
        workspaceId,
        deliveryThreadId,
        clientMessageId,
      );
      if (!storedDraft) {
        return;
      }

      syncNormalDraftAfterSubmitted(
        pendingDeliveryDraftFromStored(
          workspaceId,
          deliveryThreadId,
          storedDraft,
        ),
      );
    },
    [syncNormalDraftAfterSubmitted, user?.id],
  );

  const clearPendingDeliveryDraft = useCallback(() => {
    const pendingDraft =
      pendingDeliveryDraftRef.current ?? getStoredPendingDeliveryDraft();
    if (!pendingDraft) {
      return;
    }

    if (pendingDeliveryDraftRef.current) {
      // If multiple sends are in flight (sentDuringStreaming), only clear the
      // draft backup once the last turn completes — otherwise an earlier result
      // would delete the backup that a later, still-in-flight turn needs.
      pendingDraftCountRef.current = Math.max(
        0,
        pendingDraftCountRef.current - 1,
      );
      if (pendingDraftCountRef.current > 0) {
        return;
      }
    }

    pendingDeliveryDraftRef.current = null;
    syncNormalDraftAfterSubmitted(pendingDraft);
    removeDeliveryDraft(user?.id, pendingDraft.workspaceId, pendingDraft.threadId, pendingDraft.clientMessageId);
  }, [getStoredPendingDeliveryDraft, syncNormalDraftAfterSubmitted, user?.id]);

  const restorePendingDeliveryDraft = useCallback(() => {
    const pendingDraft =
      pendingDeliveryDraftRef.current ?? getStoredPendingDeliveryDraft();
    pendingDeliveryDraftRef.current = null;
    pendingDraftCountRef.current = 0;

    if (!pendingDraft) {
      return;
    }

    // An accepted message is already part of the conversation. A later model
    // or stream failure must not put it back into the composer and invite a
    // duplicate send. Just retire its delivery backup.
    if (pendingDraft.acceptedAt) {
      syncNormalDraftAfterSubmitted(pendingDraft);
      removeDeliveryDraft(user?.id, pendingDraft.workspaceId, pendingDraft.threadId, pendingDraft.clientMessageId);
      return;
    }

    if (
      !isComposerVisiblyEmpty(inputRef.current, attachmentsRef.current) &&
      !draftsMatch(
        { text: inputRef.current, attachments: attachmentsRef.current },
        pendingDraft,
      )
    ) {
      removeDeliveryDraft(user?.id, pendingDraft.workspaceId, pendingDraft.threadId, pendingDraft.clientMessageId);
      return;
    }

    inputRef.current = pendingDraft.text;
    attachmentsRef.current = pendingDraft.attachments;
    setInput(pendingDraft.text);
    setAttachments(pendingDraft.attachments);
    writeDraft(
      user?.id,
      pendingDraft.workspaceId,
      pendingDraft.threadId,
      pendingDraft.text,
      pendingDraft.attachments,
    );
    removeDeliveryDraft(user?.id, pendingDraft.workspaceId, pendingDraft.threadId, pendingDraft.clientMessageId);
  }, [getStoredPendingDeliveryDraft, syncNormalDraftAfterSubmitted, user?.id]);

  const normalizeChatError = useCallback(
    (
      value: unknown,
      context: Partial<ChatApiErrorContext> = {},
    ): ChatApiErrorPresentation =>
      getChatApiErrorPresentation(value, {
        llmProvider,
        threadModel: selectedThreadModel,
        isOrgAdmin,
        ...context,
      }),
    [isOrgAdmin, llmProvider, selectedThreadModel],
  );

  const showChatError = useCallback(
    (value: unknown, context: Partial<ChatApiErrorContext> = {}) => {
      setError(normalizeChatError(value, context));
    },
    [normalizeChatError],
  );

  const isPendingMessageAccepted = useCallback(
    (clientMessageId: string) => {
      if (acceptedPendingMessageIdsRef.current.has(clientMessageId)) {
        return true;
      }

      const pendingDraft = pendingDeliveryDraftRef.current;
      if (
        pendingDraft?.clientMessageId === clientMessageId &&
        pendingDraft.acceptedAt
      ) {
        return true;
      }

      const storedDraft = getStoredPendingDeliveryDraft();
      return Boolean(
        storedDraft?.clientMessageId === clientMessageId &&
        storedDraft.acceptedAt,
      );
    },
    [getStoredPendingDeliveryDraft],
  );

  const getUnacceptedPendingUserMessages = useCallback(
    () =>
      pendingMessagesRef.current.filter((message) => {
        if (message.role !== "user") return false;
        const deliveryKey = message.clientMessageId ?? message.id;
        return !isPendingMessageAccepted(deliveryKey);
      }),
    [isPendingMessageAccepted],
  );

  const failPendingMessageDelivery = useCallback(
    (message: unknown, options?: { preserveReady?: boolean }): boolean => {
      const failedMessages = getUnacceptedPendingUserMessages();
      if (failedMessages.length === 0) {
        return false;
      }

      const failedIds = new Set(failedMessages.map((msg) => msg.id));
      const failedDeliveryKeys = new Set(
        failedMessages.map((msg) => msg.clientMessageId ?? msg.id),
      );
      setMessages((prev) => prev.filter((msg) => !failedIds.has(msg.id)));
      for (const deliveryKey of failedDeliveryKeys) {
        acceptedPendingMessageIdsRef.current.delete(deliveryKey);
      }
      const remainingPendingMessages = pendingMessagesRef.current.filter(
        (msg) => !failedIds.has(msg.id),
      );
      setPendingMessages(remainingPendingMessages);
      setLoading(remainingPendingMessages.length > 0 || isStreamingRef.current);
      if (!options?.preserveReady) {
        setReady(false);
      }
      if (remainingPendingMessages.length === 0) {
        dispatchLocalThreadStatus(
          pendingThreadContextRef.current.threadId,
          "idle",
        );
      }
      restorePendingDeliveryDraft();
      showChatError(message);
      return true;
    },
    [
      getUnacceptedPendingUserMessages,
      restorePendingDeliveryDraft,
      showChatError,
      setMessages,
      setPendingMessages,
    ],
  );

  useEffect(() => {
    if (!threadId) return;
    pendingNewThreadSubmissionRef.current = null;
  }, [threadId]);

  useEffect(() => {
    if (!threadId || readOnly) {
      return;
    }

    if (skipNextEmptyDraftSaveRef.current) {
      const shouldSkip = isComposerVisiblyEmpty(input, attachments);
      skipNextEmptyDraftSaveRef.current = false;
      if (shouldSkip) {
        return;
      }
    }

    // Returning a cancelled prompt is a programmatic edit. A peer may already
    // have filled the shared draft while this tab's composer was empty.
    const returnedText = returnedSendTextRef.current;
    returnedSendTextRef.current = null;
    if (returnedText !== null && input === returnedText) {
      const stored = loadDraft(user?.id, resolvedWorkspaceId, threadId);
      if (stored && stored.text !== returnedText) return;
    }
    saveDraft(input, attachments);
  }, [attachments, input, readOnly, resolvedWorkspaceId, saveDraft, threadId, user?.id]);

  useEffect(() => {
    if (threadId || readOnly) {
      return;
    }

    if (skipNextEmptyDraftSaveRef.current) {
      const shouldSkip = isComposerVisiblyEmpty(welcomeInput, attachments);
      skipNextEmptyDraftSaveRef.current = false;
      if (shouldSkip) {
        return;
      }
    }

    saveDraft(welcomeInput, attachments);
  }, [attachments, readOnly, saveDraft, threadId, welcomeInput]);

  const bumpIframeKey = useCallback((tabId: string) => {
    iframeRetryCountsRef.current[tabId] = 0;
    const retryTimeout = iframeRetryTimeoutsRef.current[tabId];
    if (retryTimeout) {
      clearTimeout(retryTimeout);
      delete iframeRetryTimeoutsRef.current[tabId];
    }
    setTabIframeKeys((prev) => ({
      ...prev,
      [tabId]: (prev[tabId] ?? 0) + 1,
    }));
  }, []);

  const bumpFilePreviewKey = useCallback((tabId: string) => {
    setTabFilePreviewKeys((prev) => ({
      ...prev,
      [tabId]: (prev[tabId] ?? 0) + 1,
    }));
  }, []);

  const refreshActiveIframe = useCallback(() => {
    if (!activeTabId) return;
    bumpIframeKey(activeTabId);
  }, [activeTabId, bumpIframeKey]);

  const refreshActiveFilePreview = useCallback(() => {
    if (!activeTabId) return;
    bumpFilePreviewKey(activeTabId);
  }, [activeTabId, bumpFilePreviewKey]);

  const setActiveNotebookViewMode = useCallback(
    (mode: "report" | "notebook") => {
      if (!activeTabId) return;
      setTabNotebookViewModes((prev) => ({
        ...prev,
        [activeTabId]: mode,
      }));
    },
    [activeTabId],
  );

  const activeCodeView = fileViewMode === "source" && !!previewTarget && supportsProjectCodeView(previewTarget);
  const setActiveFileViewMode = useCallback(
    async (mode: "preview" | "source") => {
      if (!activeTabId) return;
      if (mode === "preview" && activeCodeView && !await confirmLeave()) return;
      setTabFileViewModes((prev) => ({
        ...prev,
        [activeTabId]: mode,
      }));
    },
    [activeTabId, activeCodeView, confirmLeave],
  );

  const cleanupClosedTabState = useCallback(
    (tabId: string) => {
      setTabIframeKeys((prev) => {
        if (!(tabId in prev)) return prev;
        const next = { ...prev };
        delete next[tabId];
        return next;
      });
      setTabFilePreviewKeys((prev) => {
        if (!(tabId in prev)) return prev;
        const next = { ...prev };
        delete next[tabId];
        return next;
      });
      setTabNotebookViewModes((prev) => {
        if (!(tabId in prev)) return prev;
        const next = { ...prev };
        delete next[tabId];
        return next;
      });
      setTabCodeRefreshKeys((prev) => {
        if (!(tabId in prev)) return prev;
        const next = { ...prev };
        delete next[tabId];
        return next;
      });
      setTabFileViewModes((prev) => {
        if (!(tabId in prev)) return prev;
        const next = { ...prev };
        delete next[tabId];
        return next;
      });
      setTabNotebookStates((prev) => {
        if (!(tabId in prev)) return prev;
        const next = { ...prev };
        delete next[tabId];
        return next;
      });
      setTabNotebookPdfExporting((prev) => {
        if (!(tabId in prev)) return prev;
        const next = { ...prev };
        delete next[tabId];
        return next;
      });
      setTabAppLoading((prev) => {
        if (!(tabId in prev)) return prev;
        const next = { ...prev };
        delete next[tabId];
        return next;
      });

      clearIframeTimersForTab(tabId);
    },
    [clearIframeTimersForTab],
  );

  const selectTab = useCallback(
    async (tabId: string) => {
      if (tabId === activeTabIdRef.current) return;
      if (activeCodeView && !await confirmLeave()) return;
      editPreview({ op: "select", tabId });
    },
    [activeCodeView, confirmLeave, editPreview],
  );
  const closeTab = useCallback(
    async (tabId: string) => {
      if (tabId === activeTabIdRef.current && activeCodeView && !await confirmLeave()) return;
      editPreview({ op: "close", tabId });
    },
    [activeCodeView, confirmLeave, editPreview],
  );

  const handleTabNotebookStateChange = useCallback(
    (tabId: string, state: NotebookPreviewLoadState) => {
      setTabNotebookStates((prev) => {
        const current = prev[tabId];
        if (
          current?.status === state.status &&
          current?.notebook === state.notebook
        ) {
          return prev;
        }
        return {
          ...prev,
          [tabId]: state,
        };
      });
    },
    [],
  );

  const handleNotebookReportPdfDownload = useCallback(async () => {
    if (!activeTabId || previewTarget?.kind !== "file") return;
    if (tabNotebookPdfExporting[activeTabId]) return;

    const notebookState =
      tabNotebookStates[activeTabId] ?? DEFAULT_NOTEBOOK_PREVIEW_STATE;
    if (notebookState.status !== "ready" || !notebookState.notebook) {
      return;
    }

    const tabId = activeTabId;
    const fallbackName =
      previewTarget.path.split("/").filter(Boolean).pop() || "notebook.ipynb";
    const filename = previewTarget.filename || fallbackName;

    setTabNotebookPdfExporting((prev) => ({
      ...prev,
      [tabId]: true,
    }));

    try {
      const { exportNotebookReportAsPdf } =
        await import("@/components/chat-file-preview/notebook-preview/pdf-export.client");
      await exportNotebookReportAsPdf({
        notebook: notebookState.notebook,
        filename,
      });
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Failed to export notebook report as PDF.";
      toast.error(message);
    } finally {
      setTabNotebookPdfExporting((prev) => {
        if (!(tabId in prev)) return prev;
        const next = { ...prev };
        delete next[tabId];
        return next;
      });
    }
  }, [activeTabId, previewTarget, tabNotebookPdfExporting, tabNotebookStates]);

  const refreshPreviewTarget = useCallback(
    (target: PreviewTarget) => {
      const nextActiveId = getPreviewTabId(target);
      if (target.kind === "app") {
        if (activeTabIdRef.current !== nextActiveId) {
          bumpIframeKey(nextActiveId);
          return;
        }
        const existingTimeout = iframeRefreshTimeoutsRef.current[nextActiveId];
        if (existingTimeout) clearTimeout(existingTimeout);
        setTabAppLoading((prev) => ({ ...prev, [nextActiveId]: true }));
        iframeRefreshTimeoutsRef.current[nextActiveId] = setTimeout(() => {
          delete iframeRefreshTimeoutsRef.current[nextActiveId];
          if (activeTabIdRef.current !== nextActiveId) {
            setTabAppLoading((prev) => {
              if (!(nextActiveId in prev)) return prev;
              const next = { ...prev };
              delete next[nextActiveId];
              return next;
            });
            return;
          }
          setTabAppLoading((prev) => ({ ...prev, [nextActiveId]: false }));
          bumpIframeKey(nextActiveId);
        }, 1500);
      } else if (target.kind === "file") {
        const fileViewMode =
          tabFileViewModesRef.current[nextActiveId] ?? "preview";
        if (shouldAutoRefreshFilePreview(target, fileViewMode)) {
          bumpFilePreviewKey(nextActiveId);
        }
      }
    },
    [bumpFilePreviewKey, bumpIframeKey],
  );

  const previousPreview = useRef({ tabs: previewSession.tabs, appRefresh });
  useLayoutEffect(() => {
    const { tabs: before, appRefresh: previousRefresh } = previousPreview.current;
    previousPreview.current = { tabs: previewSession.tabs, appRefresh };
    const redeployed = appRefresh !== previousRefresh ? appRefresh?.tabId : undefined;
    if (before === previewSession.tabs && !redeployed) return;
    const remaining = new Set(previewSession.tabs.map(getPreviewTabId));
    for (const tab of before) {
      const id = getPreviewTabId(tab);
      if (!remaining.has(id)) cleanupClosedTabState(id);
    }
    if (!remaining.size) setMobileView("chat");
    if (redeployed && remaining.has(redeployed)) bumpIframeKey(redeployed);
    for (const target of changedPreviewTargets(before, previewSession.tabs)) {
      if (getPreviewTabId(target) !== redeployed) refreshPreviewTarget(target);
    }
  }, [previewSession.tabs, appRefresh, bumpIframeKey, cleanupClosedTabState, refreshPreviewTarget]);

  const openAgentPreview = useCallback((target: PreviewTarget) => {
    const id = getPreviewTabId(target);
    const previous = previewTabsRef.current.find(tab => tab.id === id);
    // A streamed deploy also refreshes an identical active target. Changed
    // targets are already handled when the new list renders.
    if (previous && activeTabIdRef.current === id && !changedPreviewTargets([previous.target], [target]).length) {
      refreshPreviewTarget(target);
    }
    applyLocalPreview({ op: "open", target, activate: true });
  }, [applyLocalPreview, refreshPreviewTarget]);


  const [acceptedGoalThread, setAcceptedGoalThread] = useState<string | null>(null);
  const sendPendingMessageToAgent = useCallback(
    (message: Message, activeThreadId: string) => {
      const agent = chatAgentRef.current;
      const content =
        typeof message.content === "string"
          ? message.content
          : JSON.stringify(message.content);
      const clientMessageId = message.clientMessageId ?? message.id;

      if (!agent || agent.readyState !== CLIENT_OPEN) {
        return;
      }

      const sendTracker = trackChatSendDispatched({
        threadId: activeThreadId,
        getReadyState: () => chatAgentRef.current?.readyState ?? null,
      });
      rememberDeliverySend(user?.id, clientMessageId);
      // Stop can settle this send on the watch stream before its POST returns.
      const stillPending = () => activeThreadId === pendingThreadContextRef.current.threadId &&
        pendingMessagesRef.current.some(item => (item.clientMessageId ?? item.id) === clientMessageId);
      void agent
        .call<SendMessageResult>(
          "sendMessage",
          [content, clientMessageId],
          { timeout: SEND_ACK_TIMEOUT_MS },
        )
        .then((result) => {
          refreshCamelCodeAllowance();
          if (result.status === "accepted") {
            sendTracker.accepted();
            trackNewChatStage(activeThreadId, "first_send_accepted");
            void trackNewCamelActivationAfterAcceptedMessage();
          } else {
            sendTracker.rejected(result.status ?? "error");
          }
          if (!stillPending()) {
            return;
          }
          if (result.status === "accepted") {
            if (parseGoalCommand(content)) setAcceptedGoalThread(activeThreadId);
            markPendingDeliveryDraftAccepted(clientMessageId);
            return;
          }

          failPendingMessageDelivery(
            result.code === "camel_code_daily_limit" ? result : result.error ||
              (result.status === "busy"
                ? "The agent is busy. I restored your message as a draft so you can try again."
                : "Failed to send message"),
            { preserveReady: agent.readyState === CLIENT_OPEN },
          );
        })
        .catch((error) => {
          sendTracker.failed(error);
          if (!stillPending()) {
            return;
          }
          // A rejected AgentClient call is a transport failure, not a server
          // rejection (sendMessage reports those as a resolved status). The
          // server may already have accepted the message and lost only the RPC
          // response, so keep the same clientMessageId queued and retransmit it
          // after reconnect. The runtime deduplicates that id.
          //
          // The transport can still report OPEN here (a parked stream does by
          // design). Force a fresh stream so the normal onOpen queue flush runs
          // instead of leaving the composer busy forever; a closed transport is
          // reconnecting automatically. Socket errors/closes select polling;
          // a lost send acknowledgement retains this message's deduplication
          // id across either transport.
          const transportOpen =
            chatAgentRef.current?.readyState === CLIENT_OPEN;
          setReady(false);
          setLoading(true);
          if (transportOpen) {
            agent.reconnect();
          }
        });
    },
    [failPendingMessageDelivery, markPendingDeliveryDraftAccepted, refreshCamelCodeAllowance, user?.id],
  );

  // Version-skew check (src/lib/version-skew.ts): a stale bundle that just
  // reconnected or woke up gets one silent reload when the tab holds no user
  // state, otherwise an "update available" toast. Safety reads through refs so
  // the callback stays stable.
  //
  // The visibility trigger lives at the app shell now
  // (src/hooks/use-version-skew-watch.ts, mounted by ChatGroupsProvider) so
  // non-chat routes self-heal too; this component contributes the chat-specific
  // reload-safety guard and the stream_open trigger.
  const versionSkewSafetyRef = useRef({
    input: "",
    welcomeInput: "",
    attachmentCount: 0,
    loading: false,
  });
  versionSkewSafetyRef.current = {
    input,
    welcomeInput,
    attachmentCount: attachments.length,
    loading,
  };
  const isChatReloadSafe = useCallback(() => {
    const safety = versionSkewSafetyRef.current;
    return (
      !safety.input.trim() &&
      !safety.welcomeInput.trim() &&
      safety.attachmentCount === 0 &&
      !safety.loading &&
      !isStreamingRef.current &&
      pendingMessagesRef.current.length === 0
    );
  }, []);
  useEffect(
    () => registerReloadSafetyGuard(isChatReloadSafe),
    [isChatReloadSafe],
  );
  const runVersionSkewCheck = useCallback(
    (trigger: VersionSkewTrigger) => {
      void checkForVersionSkew({
        trigger,
        // Global: an unrelated component's unsaved state must veto the reload
        // just as the composer's own draft does.
        safeToReload: isReloadSafeNow,
        onUpdateAvailable: (reload) => {
          toast("camelAI has been updated", {
            id: "camelai-version-skew",
            description: "Reload to get the latest version.",
            duration: 60_000,
            action: { label: "Reload", onClick: reload },
          });
        },
      });
    },
    [],
  );

  const handleAgentOpen = useCallback(() => {
    const id = threadId;
    if (!id) return;
    setReady(true);
    trackChatStreamOpen(id, chatAgentRef.current?.transport);
    runVersionSkewCheck("stream_open");

    // History sync on (re)connect is owned by the ai-chat hook now: `resume: true`
    // replays an in-flight turn's stream and the CHAT_MESSAGES broadcast folds in
    // any turn that finished while we were disconnected. The loader is cold-load
    // only — no reconnect revalidation.

    const queuedMessages = pendingMessagesRef.current.filter((message) => {
      if (message.role !== "user") return false;
      const deliveryKey = message.clientMessageId ?? message.id;
      return !isPendingMessageAccepted(deliveryKey);
    });
    if (queuedMessages.length === 0) return;
    trackChatReconnectFlush(id, queuedMessages.length);

    setLoading(true);
    const currentMessages = messagesRef.current;
    const existingIds = new Set(currentMessages.map((message) => message.id));
    const missing = queuedMessages.filter(
      (message) => !existingIds.has(message.id),
    );
    if (missing.length > 0) {
      setMessages([...currentMessages, ...missing]);
    }
    for (const message of queuedMessages) {
      sendPendingMessageToAgent(message, id);
    }
    setPendingMessages((prev) => prev);
  }, [
    isPendingMessageAccepted,
    runVersionSkewCheck,
    sendPendingMessageToAgent,
    setMessages,
    setPendingMessages,
    threadId,
  ]);

  // Apply a terminal error (delivered through Agent state, not the stream, so
  // it survives a reconnect after a disconnected/early failure).
  const handleTerminalError = useCallback(
    (payload: NonNullable<ChatAgentState["lastError"]>) => {
      const id = threadId;
      console.error("Chat terminal error:", payload.error);
      const billingSource =
        payload.billingSource === "byok" || payload.billingSource === "hosted"
          ? payload.billingSource
          : null;
      const eventProvider = parseByokProvider(payload.provider);
      const errorPayload =
        typeof payload.status === "number" ||
        typeof payload.status === "string" ||
        typeof payload.errorType === "string"
          ? {
              error: payload.error,
              status: payload.status,
              type: payload.errorType,
            }
          : payload.error;
      const errorContext: Partial<ChatApiErrorContext> = { billingSource };
      if (eventProvider) {
        errorContext.llmProvider = eventProvider;
      }
      const shouldRefreshBillingAfterError =
        billingSource === "hosted" || isChatBillingOrCreditError(errorPayload);
      showChatError(errorPayload, errorContext);
      // The stream ends on error; the hook's isStreaming clears itself. Just
      // release the composer and pending queue here.
      setLoading(false);
      acceptedPendingMessageIdsRef.current.clear();
      setPendingMessages([]);
      if (id) dispatchLocalThreadStatus(id, "idle");
      if (id && shouldRefreshBillingAfterError) {
        refreshBillingCreditStatusAfterTurn(
          `${id}:billing-error:${Date.now()}`,
        );
      }
      restorePendingDeliveryDraft();
      isAutoCompactingRef.current = false;
      compactingPriorMessageIdRef.current = null;
      setCompactingPriorMessageId(null);
      clearManualCompactionQueue();
      hasCapturedCompactionSummaryRef.current = false;
    },
    [
      threadId,
      showChatError,
      setPendingMessages,
      refreshBillingCreditStatusAfterTurn,
      restorePendingDeliveryDraft,
      clearManualCompactionQueue,
    ],
  );

  const handleAgentStateUpdate = useCallback(
    (state: ChatAgentState) => {
      // Streaming/loading and turn duration/completion badges are derived from the
      // ai-chat hook + render history now (isStreaming from the hook; completedTurns
      // from message-metadata.pi on the assistant messages). Agent state carries
      // only the coarse fields below (terminal error, preview, todos, etc.).
      // Terminal errors ride Agent state now; show each once (recovers a failure
      // missed while disconnected).
      const lastError = state.lastError;
      if (lastError?.id && lastError.id !== lastAppliedErrorIdRef.current) {
        lastAppliedErrorIdRef.current = lastError.id;
        handleTerminalError(lastError);
      }
      const fallbackNotice = state.modelFallbackNotice;
      const optimisticFallbackModel = resolveAgentFallbackOptimisticModel({
        threadId,
        model: state.model,
        notice:
          fallbackNotice &&
          isLlmModel(state.model) &&
          isModelVisibleForChatRuntime(state.model, billingAccessMode)
            ? fallbackNotice
            : null,
      });
      if (optimisticFallbackModel) {
        // Agent state is newer than the route's loader snapshot. Hold this as
        // the optimistic model so the prop-sync effect cannot restore the stale
        // premium model before a later loader catches up.
        optimisticThreadModelRef.current = optimisticFallbackModel;
        authoritativeThreadModelRef.current = {
          ...optimisticFallbackModel,
          updatedAt:
            typeof state.modelUpdatedAt === "number" &&
            Number.isFinite(state.modelUpdatedAt)
              ? state.modelUpdatedAt
              : (fallbackNotice?.createdAt ?? Date.now()),
        };
      }
      if ("modelFallbackNotice" in state) {
        setModelFallbackNotice((current) =>
          billingAccessMode === "selfhost"
            ? null
            : current?.id === fallbackNotice?.id
            ? current
            : (fallbackNotice ?? null),
        );
      }
      if (Array.isArray(state.currentTodos)) {
        setCurrentTodos(state.currentTodos as TodoItem[]);
      }
      setPendingQuestion((previous) => {
        const next = state.pendingQuestion ?? null;
        const suppressedId = optimisticallyAnsweredQuestionIdRef.current;
        if (!next) {
          if (suppressedId) optimisticallyAnsweredQuestionIdRef.current = null;
          return previous === null ? previous : null;
        }
        if (suppressedId === next.questionId) return previous;
        if (suppressedId) optimisticallyAnsweredQuestionIdRef.current = null;
        return sameJson(previous, next) ? previous : next;
      });
      setPendingAppSecretsPrompt((previous) => {
        const next = state.pendingAppSecretsPrompt ?? null;
        const suppressedId = optimisticallyResolvedAppSecretsInputIdRef.current;
        if (!next) {
          if (suppressedId) optimisticallyResolvedAppSecretsInputIdRef.current = null;
          return previous === null ? previous : null;
        }
        if (suppressedId === next.inputId) return previous;
        if (suppressedId) optimisticallyResolvedAppSecretsInputIdRef.current = null;
        return sameJson(previous, next) ? previous : next;
      });
      setConnectionSetupPrompt((previous) => {
        const next = state.connectionSetupPrompt ?? null;
        const suppressedId =
          optimisticallyClearedConnectionSetupRequestIdRef.current;
        if (!next) {
          if (suppressedId) {
            optimisticallyClearedConnectionSetupRequestIdRef.current = null;
          }
          return previous === null ? previous : null;
        }
        if (suppressedId === next.requestId) return previous;
        if (suppressedId) {
          optimisticallyClearedConnectionSetupRequestIdRef.current = null;
        }
        return sameJson(previous, next) ? previous : next;
      });
      if (typeof state.title === "string") {
        if (typeof document !== "undefined") {
          document.title = `${state.title || "Chat"} - camelAI`;
        }
        dispatchLocalThreadSummaryUpdate(threadId, {
          title: state.title,
          updatedAt:
            typeof state.titleUpdatedAt === "number" &&
            Number.isFinite(state.titleUpdatedAt)
              ? state.titleUpdatedAt
              : Date.now(),
        });
      }
      if (
        isLlmModel(state.model) &&
        isModelVisibleForChatRuntime(state.model, billingAccessMode)
      ) {
        const updatedAt =
          typeof state.modelUpdatedAt === "number" &&
          Number.isFinite(state.modelUpdatedAt)
            ? state.modelUpdatedAt
            : Date.now();
        if (
          !shouldIgnoreOlderThreadModelUpdate({
            threadId,
            nextModel: state.model,
            nextUpdatedAt: updatedAt,
            authoritative: authoritativeThreadModelRef.current,
          })
        ) {
          if (
            authoritativeThreadModelRef.current?.model !== state.model &&
            updatedAt >
              (authoritativeThreadModelRef.current?.updatedAt ?? -Infinity)
          ) {
            authoritativeThreadModelRef.current = null;
          }
          selectedThreadModelRef.current = state.model;
          setSelectedThreadModel(state.model);
          dispatchLocalThreadSummaryUpdate(threadId, {
            model: state.model,
            updatedAt,
          });
        }
      }
      const usedPercent = state.contextUsedPercent;
      setContextUsedPercent(
        typeof usedPercent === "number" && Number.isFinite(usedPercent)
          ? Math.max(0, Math.min(100, Math.round(usedPercent)))
          : null,
      );
    },
    [
      billingAccessMode,
      setConnectionSetupPrompt,
      handleTerminalError,
      threadId,
    ],
  );

  // Route the transport's lifecycle callbacks (mounted at the top of the
  // component) to the handlers defined above.
  agentCallbacksRef.current = {
    onOpen: handleAgentOpen,
    onStateUpdate: handleAgentStateUpdate,
    onPreviewOpen: openAgentPreview,
    onSendAborted: (id, text) => {
      const keep = (message: Message) => (message.clientMessageId ?? message.id) !== id;
      if (parsedInitialMessages.some(message => !keep(message))) setAbortedInitialIds(previous => new Set(previous).add(id));
      setMessages(previous => previous.filter(keep));
      setPendingMessages(previous => previous.filter(keep));
      setLoading(isStreamingRef.current || pendingMessagesRef.current.length > 0);
      acceptedPendingMessageIdsRef.current.delete(id);
      if (pendingDeliveryDraftRef.current?.clientMessageId === id) {
        pendingDeliveryDraftRef.current = null;
        pendingDraftCountRef.current = 0;
      } else {
        pendingDraftCountRef.current = Math.max(0, pendingDraftCountRef.current - 1);
      }
      removeDeliveryDraft(user?.id, resolvedWorkspaceId, threadId ?? null, id);
      const notice = "Your queued message didn't run because the chat was stopped.";
      if (isComposerVisiblyEmpty(inputRef.current, attachmentsRef.current)) {
        returnedSendTextRef.current = text;
        inputRef.current = text;
        setInput(text);
        toast.info(`${notice} It's back in the message box.`);
      } else {
        toast.info(notice, {
          action: {
            label: "Copy",
            onClick: async () => {
              try {
                await navigator.clipboard.writeText(text);
                toast.success("Copied");
              } catch {
                toast.error("Could not copy the message.");
              }
            },
          },
        });
      }
    },
  };

  // Turn lifecycle: the ai-chat stream owns streaming state, so the "turn just
  // finished" side effects (previously the legacy `result` frame) fire when the
  // hook transitions out of a busy window. `submitted` covers the awaiting-first-
  // token gap; `isServerStreaming` (folded into isStreaming) spans tool rounds.
  const isTurnBusy =
    isStreaming ||
    piChat.status === "submitted" ||
    piChat.status === "streaming";
  const wasTurnBusyRef = useRef(false);
  useEffect(() => {
    const wasBusy = wasTurnBusyRef.current;
    wasTurnBusyRef.current = isTurnBusy;
    if (isTurnBusy) {
      setLoading(true);
      return;
    }
    if (!wasBusy) return;
    const id = pendingThreadContextRef.current.threadId;
    acceptedPendingMessageIdsRef.current.clear();
    setPendingMessages([]);
    if (id) dispatchLocalThreadStatus(id, "idle");
    completeActiveManualCompaction();
    clearPendingDeliveryDraft();
    if (id) {
      billingRefreshSequenceRef.current += 1;
      refreshCamelCodeAllowance();
      refreshBillingCreditStatusAfterTurn(
        `${id}:turn:${billingRefreshSequenceRef.current}`,
      );
    }
    if (getUnacceptedPendingUserMessages().length === 0) setLoading(false);
  }, [
    isTurnBusy,
    setPendingMessages,
    completeActiveManualCompaction,
    clearPendingDeliveryDraft,
    refreshBillingCreditStatusAfterTurn,
    refreshCamelCodeAllowance,
    getUnacceptedPendingUserMessages,
  ]);

  useEffect(() => {
    const client = runtimeThread.client;
    chatAgentRef.current = agentEnabled ? client : null;
    return () => {
      if (chatAgentRef.current === client) chatAgentRef.current = null;
    };
  }, [agentEnabled, runtimeThread.client]);

  useLayoutEffect(() => {
    setReady(false);
    // Drop the previous context's optimistic bubbles; the hook remounts with the
    // new thread's history (Chat is keyed by threadId).
    setMessages([]);
    compactingPriorMessageIdRef.current = null;
    setCompactingPriorMessageId(null);
    setLoading(false);
    isAutoCompactingRef.current = false;
    syncCompactionIndicator();
  }, [
    threadId,
    resolvedWorkspaceId,
    readOnly,
    setMessages,
    syncCompactionIndicator,
  ]);

  // A new thread's first message (the new-chat action redirected before
  // sending it): queue it as this tab's own send. The transport's open flushes
  // it through sendPendingMessageToAgent, which retries transport failures
  // under the same id and, on a refusal, shows the error and puts the message
  // back in the composer to send again. Runs after the reset above.
  const queuedInitialSendRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!initialSend || !threadId || readOnly || !agentEnabled) return;
    const { clientMessageId, text } = initialSend;
    if (queuedInitialSendRef.current === clientMessageId) return;
    queuedInitialSendRef.current = clientMessageId;
    if (isPendingMessageAccepted(clientMessageId)) return;
    const authorDisplayName = resolveMessageAuthorDisplayName(
      user?.name,
      user?.email,
    );
    const userMsg: Message = {
      id: clientMessageId,
      clientMessageId,
      thread_id: threadId,
      role: "user",
      content: text,
      created_at: Date.now(),
      ...(authorDisplayName ? { authorDisplayName } : {}),
      messageSource: "web",
    };
    // Restored to the composer if the send is refused (the thread keeps its
    // own copy until a send is accepted).
    if (resolvedWorkspaceId) {
      pendingDraftCountRef.current++;
      pendingDeliveryDraftRef.current = {
        workspaceId: resolvedWorkspaceId,
        threadId,
        clientMessageId,
        text,
        attachments: [],
        acceptedAt: null,
      };
    }
    const has = (list: Message[]) =>
      list.some(
        (message) =>
          message.id === clientMessageId ||
          message.clientMessageId === clientMessageId,
      );
    setMessages((prev) => (has(prev) ? prev : [...prev, userMsg]));
    setPendingMessages((prev) => (has(prev) ? prev : [...prev, userMsg]));
    setLoading(true);
    trackNewChatStage(threadId, "thread_visible");
    const previewUserMessage = normalizeThreadPreviewUserMessage(text);
    // Running from the click that started the chat, when this tab made it.
    const at = newChatStartedAt(threadId) ?? Date.now();
    dispatchLocalThreadStatus(threadId, "running", {
      latestUserMessage: previewUserMessage,
      latestUserMessageAt: at,
      firstUserMessage: previewUserMessage,
      runningActivityText: previewUserMessage,
      runningActivityAt: at,
      runningStartedAt: at,
    });
  }, [
    agentEnabled,
    initialSend,
    isPendingMessageAccepted,
    readOnly,
    resolvedWorkspaceId,
    setMessages,
    setPendingMessages,
    threadId,
    user?.email,
    user?.name,
  ]);

  useEffect(() => {
    return () => {
      for (const previewUrl of attachmentPreviewUrlsRef.current) {
        URL.revokeObjectURL(previewUrl);
      }
      attachmentPreviewUrlsRef.current.clear();
      acceptedPendingMessageIdsRef.current.clear();
      clearAllIframeRefreshTimeouts();
    };
  }, [clearAllIframeRefreshTimeouts]);

  // Check if we should show the chat UI
  const shouldShowChat = Boolean(threadId);
  const [hasHydratedChatTranscript, setHasHydratedChatTranscript] =
    useState(false);
  useEffect(() => {
    setHasHydratedChatTranscript(true);
  }, []);
  const lastMessage = visibleMessages[visibleMessages.length - 1];
  const visibleMessageCount = visibleMessages.length;
  const lastVisibleMessageId = lastMessage?.id ?? null;
  // One pending-turn derivation owns both new and existing chats. The durable
  // workspace status bridges cold starts/reconnects; local loading and the live
  // stream bridge sends that have not reached durable status yet.
  const isAwaitingAssistant = deriveIsAwaitingAssistant({
    loading,
    isStreaming,
    isRunning: activeThreadRunningState.isRunning,
    lastMessage,
  });
  const hasGoalMessage = useMemo(() => goalModeEnabled && piChat.messages.some(message => {
    if (message.role !== "user") return false;
    return typeof message.content === "string" ? !!parseGoalMessage(message.content)
      : message.content.some(block => block.type === "text" && !!parseGoalMessage(block.text));
  }), [goalModeEnabled, piChat.messages]);
  const threadGoal = useThreadGoal({
    threadId: threadId ?? null,
    workspaceId: resolvedWorkspaceId ?? null,
    initialGoal: runtimeSeed?.goal,
    running: loading || isStreaming || isAwaitingAssistant,
    transcriptKey: `${piChat.messages.length}:${pendingQuestion?.questionId ?? ""}`,
    enabled: goalModeEnabled && agentEnabled,
    hasGoalMessage,
    sentGoal: !!threadId && acceptedGoalThread === threadId,
  });
  const turnSettled = deriveTurnSettled(lastMessage);
  const assistantTurnActive =
    !turnSettled &&
    (loading ||
      isStreaming ||
      isAwaitingAssistant ||
      activeAssistantMessageId !== null);
  const showGlobalAssistantIndicator = deriveShowGlobalAssistantIndicator({
    assistantTurnActive,
    isCompacting,
    isStreamStallClamped: piChat.isStallClamped,
  });
  const handleFreshlyCompletedTurnAnimationScheduled =
    clearFreshlyCompletedTurnId;

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const container = scrollContainerRef.current;
    if (container) {
      if (behavior === "auto") {
        container.scrollTop = container.scrollHeight;
        return;
      }
      container.scrollTo({ top: container.scrollHeight, behavior });
      return;
    }
    messagesEndRef.current?.scrollIntoView({ behavior });
  }, []);

  useEffect(() => {
    if (error && !prevErrorRef.current) {
      const container = scrollContainerRef.current;
      if (container) {
        container.scrollTop = container.scrollHeight;
      } else {
        messagesEndRef.current?.scrollIntoView({
          behavior: "auto",
          block: "end",
        });
      }
    }

    prevErrorRef.current = error;
  }, [error]);

  // Derives pin state + scroll-button visibility from the current geometry.
  // Called on scroll events AND on content/container resize — resizes (e.g. the
  // turn trace collapsing to fit the viewport) change distance-from-bottom
  // without firing any scroll event.
  const syncScrollPosition = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const { scrollTop, scrollHeight, clientHeight } = container;
    const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
    stickToBottomRef.current = distanceFromBottom < 150;
    setShowScrollButton(distanceFromBottom > 100);
  }, []);

  useEffect(() => {
    if (!shouldShowChat || !threadId) return;

    const container = scrollContainerRef.current;
    const column = messageColumnRef.current;
    if (!column || typeof ResizeObserver === "undefined") return;

    let frameId: number | null = null;
    const observer = new ResizeObserver(() => {
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
      }
      frameId = requestAnimationFrame(() => {
        frameId = null;
        if (stickToBottomRef.current) {
          scrollToBottom("auto");
        }
        syncScrollPosition();
      });
    });

    observer.observe(column);
    if (container) observer.observe(container);

    return () => {
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
      }
      observer.disconnect();
    };
  }, [scrollToBottom, shouldShowChat, syncScrollPosition, threadId]);

  // Auto-scroll on new messages (initial load, own sends, and while pinned)
  useLayoutEffect(() => {
    if (!shouldShowChat || !threadId) return;
    if (!hasHydratedChatTranscript) return;

    if (!initialScrollDoneRef.current && visibleMessageCount > 0) {
      initialScrollDoneRef.current = true;
      stickToBottomRef.current = true;
      scrollToBottom("auto");
      setShowScrollButton(false);
      return;
    }

    const shouldForce = forceScrollOnNextUpdate.current;
    forceScrollOnNextUpdate.current = false;

    if (shouldForce) {
      stickToBottomRef.current = true;
      scrollToBottom("auto");
      return;
    }

    if (stickToBottomRef.current) {
      scrollToBottom("auto");
    }
  }, [
    visibleMessageCount,
    lastVisibleMessageId,
    scrollToBottom,
    shouldShowChat,
    threadId,
    hasHydratedChatTranscript,
  ]);

  const copyMessage = useCallback(
    async (messageId: string, content: string) => {
      try {
        await navigator.clipboard.writeText(content);
        setCopiedMessageId(messageId);
        setTimeout(() => setCopiedMessageId(null), 2000);
      } catch (err) {
        console.error("Failed to copy message:", err);
      }
    },
    [],
  );

  const forkMessage = useCallback(
    async (messageId: string, renderedMessageId?: string) => {
      if (!threadId || !resolvedWorkspaceId || readOnly) return;
      setForkingMessageId(messageId);
      setError(null);
      try {
        const response = await fetch(
          `/api/workspaces/${encodeURIComponent(resolvedWorkspaceId)}/chat/${encodeURIComponent(threadId)}/fork`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              messageId,
              renderedMessageId,
              groupId: chatGroupId,
            }),
          },
        );
        const data = (await response.json().catch(() => ({}))) as {
          thread?: { id?: string };
          groupId?: string | null;
          error?: string;
        };
        if (!response.ok || !data.thread?.id) {
          throw new Error(data.error || "Failed to fork chat");
        }
        toast.success("Forked chat");
        revalidator.revalidate();
        navigate(chatGroupHref(data.thread.id, data.groupId ?? chatGroupId, resolvedWorkspaceId), { preventScrollReset: true });
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Failed to fork chat";
        showChatError(message);
        toast.error(message);
      } finally {
        setForkingMessageId(null);
      }
    },
    [
      chatGroupId,
      navigate,
      readOnly,
      resolvedWorkspaceId,
      revalidator,
      showChatError,
      threadId,
    ],
  );

  const handleFilesSelected = useCallback(
    async (files: File[]) => {
      if (!resolvedWorkspaceId) return;

      for (const file of files) {
        const id = `upload_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

        // Create a blob URL for browser-renderable image preview in the input field
        const previewUrl = isImageFile(file.name, file.type || undefined)
          ? URL.createObjectURL(file)
          : undefined;
        if (previewUrl) {
          attachmentPreviewUrlsRef.current.add(previewUrl);
        }

        // Add to state as uploading
        setAttachments((prev) => [
          ...prev,
          {
            id,
            name: file.name,
            path: "",
            size: file.size,
            contentType: file.type || undefined,
            originalName: file.name,
            status: "uploading",
            progress: 0,
            previewUrl,
          },
        ]);

        try {
          const { file: uploadFile } = await optimizeImageForUpload(file);
          if (uploadFile !== file) {
            setAttachments((prev) =>
              prev.map((a) =>
                a.id === id
                  ? {
                      ...a,
                      name: uploadFile.name,
                      originalName: uploadFile.name,
                      size: uploadFile.size,
                      contentType: uploadFile.type || a.contentType,
                    }
                  : a,
              ),
            );
          }

          const data = await uploadWorkspaceFile(resolvedWorkspaceId, uploadFile, {
            onProgress: (progressPercent) => {
              setAttachments((prev) =>
                prev.map((a) =>
                  a.id === id ? { ...a, progress: progressPercent } : a,
                ),
              );
            },
          });
          if (!isUserUploadMountPath(data.path)) {
            throw new Error(
              `Upload completed without a readable uploads/ path`,
            );
          }

          // Update state to complete
          setAttachments((prev) =>
            prev.map((a) =>
              a.id === id
                ? {
                    ...a,
                    path: data.path,
                    size: data.size,
                    contentType: data.contentType ?? a.contentType,
                    originalName: data.originalName ?? a.originalName,
                    status: "complete" as const,
                    progress: 100,
                  }
                : a,
            ),
          );
        } catch (err) {
          console.error("File upload failed:", err);
          const errorMessage =
            err instanceof Error ? err.message : "Upload failed";
          // Update state to error
          setAttachments((prev) =>
            prev.map((a) =>
              a.id === id
                ? {
                    ...a,
                    status: "error" as const,
                    error: errorMessage,
                    progress: undefined,
                  }
                : a,
            ),
          );
        }
      }
    },
    [resolvedWorkspaceId],
  );

  const handleGeneratedTranscriptAttachment = useCallback(
    async (
      transcript: CondensedTranscript,
      card: GroupNewChatTranscriptCard,
    ) => {
      if (!resolvedWorkspaceId) return;
      if (transcript.turns.length === 0) {
        throw new Error("This chat does not have a completed transcript yet.");
      }

      const markdown = condensedTranscriptToMarkdown(transcript);
      const filename = `${sanitizeGeneratedFilename(card.title)}-transcript.md`;
      const file = new File([markdown], filename, { type: "text/markdown" });
      const id = `transcript_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
      const snippet = card.openingLine || transcript.turns[0]?.user || filename;

      setAttachments((prev) => [
        ...prev,
        {
          id,
          name: file.name,
          path: "",
          size: file.size,
          contentType: file.type || "text/markdown",
          originalName: file.name,
          status: "uploading",
          progress: 0,
          kind: "transcript",
          sourceThreadId: card.threadId,
          sourceTitle: card.title,
          snippet,
        },
      ]);

      try {
        const data = await uploadWorkspaceFile(resolvedWorkspaceId, file, {
          onProgress: (progressPercent) => {
            setAttachments((prev) =>
              prev.map((attachment) =>
                attachment.id === id
                  ? { ...attachment, progress: progressPercent }
                  : attachment,
              ),
            );
          },
        });
        if (!isUserUploadMountPath(data.path)) {
          throw new Error("Upload completed without a readable uploads/ path");
        }

        setAttachments((prev) =>
          prev.map((attachment) =>
            attachment.id === id
              ? {
                  ...attachment,
                  path: data.path,
                  size: data.size,
                  contentType: data.contentType ?? attachment.contentType,
                  originalName: data.originalName ?? attachment.originalName,
                  status: "complete" as const,
                  progress: 100,
                }
              : attachment,
          ),
        );
      } catch (err) {
        console.error("Transcript upload failed:", err);
        const errorMessage =
          err instanceof Error ? err.message : "Upload failed";
        setAttachments((prev) =>
          prev.map((attachment) =>
            attachment.id === id
              ? {
                  ...attachment,
                  status: "error" as const,
                  error: errorMessage,
                  progress: undefined,
                }
              : attachment,
          ),
        );
      }
    },
    [resolvedWorkspaceId],
  );

  const handleRecentAttachmentSelect = useCallback(
    (card: GroupNewChatAttachmentCard) => {
      setAttachments((prev) => {
        if (prev.some((attachment) => attachment.path === card.path)) {
          return prev;
        }
        return [
          ...prev,
          {
            id: `recent_attachment_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
            name: card.originalName || card.filename,
            path: card.path,
            size: card.size,
            contentType: card.contentType,
            originalName: card.originalName,
            status: "complete",
          },
        ];
      });
    },
    [],
  );

  const handleAttachmentRemove = useCallback(
    (id: string) => {
      setAttachments((prev) => {
        const removed = prev.find((a) => a.id === id);
        revokeAttachmentPreviewUrl(removed?.previewUrl);
        return prev.filter((a) => a.id !== id);
      });
    },
    [revokeAttachmentPreviewUrl],
  );

  // Drag-drop handlers for the whole chat area
  const handleDragOver = useCallback(
    (e: React.DragEvent) => {
      if (!isFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      if (resolvedWorkspaceId) {
        setIsDragOver(true);
      }
    },
    [resolvedWorkspaceId],
  );

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    if (!isFileDrag(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    // Only set drag over to false if we're leaving the container entirely
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX;
    const y = e.clientY;
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
      setIsDragOver(false);
    }
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      if (!isFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      setIsDragOver(false);

      if (!resolvedWorkspaceId) return;

      const files = e.dataTransfer.files;
      if (files && files.length > 0) {
        handleFilesSelected(Array.from(files));
      }
    },
    [resolvedWorkspaceId, handleFilesSelected],
  );

  const broadcastModel = useThreadModelChannel(resolvedWorkspaceId, agentEnabled ? threadId : undefined, model => {
    if (!threadId || !isModelVisibleForChatRuntime(model, billingAccessMode)) return;
    // Keep the saved selection over stale loader props. An in-flight local
    // write still needs its own marker to reconcile the acknowledgement.
    if (updateThreadModelFetcher.state === "idle") optimisticThreadModelRef.current = { threadId, model };
    selectedThreadModelRef.current = model;
    setSelectedThreadModel(model);
  });

  useSettledFetcherResult(updateThreadModelFetcher.state, updateThreadModelFetcher.data, result => {
    if (result.error) {
      optimisticThreadModelRef.current = null;
      setSelectedThreadModel(
        resolveSelectedThreadModel({
          threadId,
          threadModel,
          allowedThreadModels,
          llmProvider,
          availableThreadModels,
          effectivePickerDefaultModel,
          hasEffectivePickerDefault,
        }),
      );
      toast.error(result.error);
      return;
    }
    if (result.thread?.model && result.thread.id === threadId) {
      const nextModel = result.thread.model;
      if (!isModelVisibleForChatRuntime(nextModel, billingAccessMode)) {
        return;
      }
      const updatedAt = result.thread.updated_at;
      if (
        shouldIgnoreStaleThreadModelResult({
          threadId,
          nextModel,
          optimistic: optimisticThreadModelRef.current,
        }) ||
        shouldIgnoreOlderThreadModelUpdate({
          threadId,
          nextModel,
          nextUpdatedAt: updatedAt,
          authoritative: authoritativeThreadModelRef.current,
        })
      ) {
        return;
      }
      if (
        authoritativeThreadModelRef.current?.model !== nextModel &&
        updatedAt >
          (authoritativeThreadModelRef.current?.updatedAt ?? -Infinity)
      ) {
        authoritativeThreadModelRef.current = null;
      }
      const nextSelectionKey = nextModel;
      optimisticThreadModelRef.current = null;
      setSelectedThreadModel(nextModel);
      broadcastModel(nextModel);
      dispatchLocalThreadSummaryUpdate(threadId, {
        model: nextModel,
        updatedAt,
      });
      const agent = chatAgentRef.current;
      if (
        lastRunnerModelSelectionRef.current !== nextSelectionKey &&
        agent?.readyState === CLIENT_OPEN &&
        ready
      ) {
        lastRunnerModelSelectionRef.current = nextSelectionKey;
        void agent.call("refreshModel").catch(() => {});
      }
    }
  });

  const handleThreadModelChange = useCallback(
    (nextModel: LlmModel) => {
      if (!availableThreadModelIds.has(nextModel)) {
        return;
      }
      if (!threadId) {
        setSelectedThreadModel(nextModel);
        return;
      }
      if (
        nextModel === selectedThreadModel ||
        updateThreadModelFetcher.state !== "idle"
      ) {
        return;
      }
      authoritativeThreadModelRef.current = null;
      setSelectedThreadModel(nextModel);
      optimisticThreadModelRef.current = { threadId, model: nextModel };
      updateThreadModelFetcher.submit(
        { intent: "updateThreadModel", model: nextModel },
        { method: "post" },
      );
    },
    [
      availableThreadModelIds,
      selectedThreadModel,
      threadId,
      updateThreadModelFetcher,
    ],
  );

  // The post-turn resource refresh reads the canonical OrgDO thread. Apply a
  // newer persisted model directly when Agent state was missed, but only while
  // the picker still shows the model for which that refresh was requested.
  useEffect(() => {
    if (!threadId || readOnly) return;
    const canonicalModel = resolveRefreshedThreadModel(
      selectedThreadModel,
      refreshedThreadModel,
    );
    if (
      !canonicalModel ||
      !isModelVisibleForChatRuntime(canonicalModel, billingAccessMode)
    ) {
      return;
    }
    optimisticThreadModelRef.current = {
      threadId,
      model: canonicalModel,
    };
    authoritativeThreadModelRef.current = {
      threadId,
      model: canonicalModel,
      updatedAt: refreshedThreadModel?.updatedAt ?? Date.now(),
    };
    selectedThreadModelRef.current = canonicalModel;
    setSelectedThreadModel(canonicalModel);
    dispatchLocalThreadSummaryUpdate(threadId, {
      model: canonicalModel,
      updatedAt: refreshedThreadModel?.updatedAt ?? Date.now(),
    });
  }, [
    billingAccessMode,
    readOnly,
    refreshedThreadModel,
    selectedThreadModel,
    threadId,
  ]);

  // The Durable Object persists hosted-credit fallback and normally broadcasts
  // the new model through Agent state. Reconcile from the independent
  // post-turn billing refresh as well so a missed state frame cannot leave the
  // picker showing (or re-persisting) an exhausted premium model. Custom
  // pickers fall back to their cheapest credential-covered model.
  useEffect(() => {
    if (
      !threadId ||
      readOnly ||
      resolveRefreshedThreadModel(
        selectedThreadModel,
        refreshedThreadModel,
      ) !== null ||
      updateThreadModelFetcher.state !== "idle" ||
      !cheapestSelectableModel ||
      !shouldSwitchExhaustedThreadModel(
        currentBillingCreditStatus,
        selectedThreadModel,
        llmProvider,
        allowOpenAiSubscription,
      )
    ) {
      return;
    }
    handleThreadModelChange(cheapestSelectableModel.id);
  }, [
    allowOpenAiSubscription,
    cheapestSelectableModel,
    currentBillingCreditStatus,
    handleThreadModelChange,
    llmProvider,
    readOnly,
    refreshedThreadModel,
    selectedThreadModel,
    threadId,
    updateThreadModelFetcher.state,
  ]);

  useEffect(() => {
    if (threadId || readOnly || !modelRecentScope || noModelsMessage) {
      return;
    }

    const scopeKey = `${modelRecentScope.orgId}:${modelRecentScope.workspaceId}`;
    if (appliedRecentModelScopeRef.current === scopeKey) {
      return;
    }
    appliedRecentModelScopeRef.current = scopeKey;

    const recentModel = getRecentModel(modelRecentScope, {
      orgProvider: llmProvider,
    });
    const nextModel = resolveDefaultModelForChat({
      effectiveDefaultModel: null,
      recentModel,
      fallbackModel: getDefaultLlmModel(llmProvider),
      visibleCatalog: selectableThreadModels,
    });
    if (nextModel && nextModel !== selectedThreadModel) {
      handleThreadModelChange(nextModel);
    }
  }, [
    selectableThreadModels,
    handleThreadModelChange,
    llmProvider,
    modelRecentScope,
    noModelsMessage,
    readOnly,
    selectedThreadModel,
    threadId,
  ]);

  useEffect(() => {
    if (
      !threadId ||
      readOnly ||
      noModelsMessage ||
      loading ||
      isStreaming ||
      updateThreadModelFetcher.state !== "idle" ||
      (threadModel !== null && selectedThreadModel === threadModel) ||
      availableThreadModelIds.has(selectedThreadModel)
    ) {
      return;
    }

    const nextModel = resolveDefaultModelForChat({
      effectiveDefaultModel: hasEffectivePickerDefault
        ? effectivePickerDefaultModel
        : null,
      fallbackModel: getDefaultLlmModel(llmProvider),
      visibleCatalog: selectableThreadModels,
    });
    if (nextModel && nextModel !== selectedThreadModel) {
      handleThreadModelChange(nextModel);
    }
  }, [
    availableThreadModelIds,
    selectableThreadModels,
    effectivePickerDefaultModel,
    hasEffectivePickerDefault,
    handleThreadModelChange,
    isStreaming,
    llmProvider,
    loading,
    noModelsMessage,
    readOnly,
    selectedThreadModel,
    threadModel,
    threadId,
    updateThreadModelFetcher.state,
  ]);

  const handleStartChatForApp = useCallback(
    (app: WorkerScriptWithCreator) => {
      if (!resolvedWorkspaceId) {
        toast.error("No workspace selected");
        return;
      }
      if (noModelsMessage) {
        toast.error(noModelsMessage);
        return;
      }

      if (app.workspace_id !== resolvedWorkspaceId) {
        toast.error(
          "App is in a different workspace. Please switch workspaces first.",
        );
        return;
      }
      if (!resolvedOrgSlug) {
        toast.error("Organization slug is unavailable");
        return;
      }

      if (isSubmittingNewThread) return;

      const appUrl = getAppUrl(app.script_name, hostname, resolvedOrgSlug);
      const systemMessage = buildAppWorkSystemMessage({
        scriptName: app.script_name,
        appUrl,
        projectId: app.project_id,
      });
      const threadTitle = buildAppThreadFallbackTitle(app.script_name);

      const startedAt = Date.now();
      markNewChatSubmitted(startedAt);
      setPendingNewChat({ message: null, startedAt });
      submit(
        {
          intent: "createThreadAndStart",
          scopeOrgId: currentOrg?.id ?? "",
          scopeWorkspaceId: resolvedWorkspaceId,
          clientBuildId: APP_BUILD_ID,
          initialTitle: threadTitle,
          previewApps: app.script_name,
          firstMessage: systemMessage,
          model: selectedThreadModel,
          ...(chatGroupId ? { groupId: chatGroupId } : {}),
        },
        { method: "post", action: "/chat" },
      );
    },
    [
      hostname,
      resolvedOrgSlug,
      resolvedWorkspaceId,
      currentOrg?.id,
      submit,
      isSubmittingNewThread,
      noModelsMessage,
      selectedThreadModel,
      chatGroupId,
    ],
  );

  function startNewChat() {
    const currentWelcomeInput = welcomeInputRef.current;
    const currentAttachments = attachmentsRef.current;
    const hasCompletedAttachments =
      getCompletedAttachments(currentAttachments).length > 0;

    if (
      (!currentWelcomeInput.trim() && !hasCompletedAttachments) ||
      isSubmittingNewThread ||
      !resolvedWorkspaceId ||
      noModelsMessage
    )
      return;

    // Don't allow sending while uploads are in progress
    const hasUploadingAttachments = currentAttachments.some(
      (a) => a.status === "uploading",
    );
    if (hasUploadingAttachments) return;

    const userMessage = currentWelcomeInput.trim();
    const goalCommand = parseGoalCommand(userMessage);
    if (goalCommand && "error" in goalCommand) {
      toast.error(goalCommand.error);
      return;
    }
    let finalContent: string;
    try {
      finalContent = buildMessageContent(userMessage, currentAttachments);
    } catch (error) {
      showChatError(error);
      return;
    }

    pendingNewThreadSubmissionRef.current = {
      workspaceId: resolvedWorkspaceId,
      text: currentWelcomeInput,
      attachments: currentAttachments,
    };
    handledNewChatActionErrorRef.current = null;
    clearDraft(pendingNewThreadSubmissionRef.current);
    welcomeInputRef.current = "";
    attachmentsRef.current = [];
    setWelcomeInput("");
    skipNextEmptyDraftSaveRef.current = true;

    // Keep blob URLs alive until redirect/unmount so an action error can restore
    // image previews without rebuilding local object URLs.
    setAttachments([]);

    // Submit as a navigational route action. The action creates the thread
    // (keeping the first message on it) and redirects at once; the thread's
    // page sends the message (see `initialSend`).
    const createThreadPayload: Record<string, string> = {
      intent: "createThreadAndStart",
      scopeOrgId: currentOrg?.id ?? "",
      scopeWorkspaceId: resolvedWorkspaceId,
      clientBuildId: APP_BUILD_ID,
      model: selectedThreadModel,
    };
    if (chatGroupId) {
      createThreadPayload.groupId = chatGroupId;
    }
    if (finalContent) {
      createThreadPayload.firstMessage = finalContent;
    }

    const startedAt = Date.now();
    markNewChatSubmitted(startedAt);
    const authorDisplayName = resolveMessageAuthorDisplayName(
      user?.name,
      user?.email,
    );
    setPendingNewChat({
      message: finalContent
        ? {
            id: "new-chat-pending",
            thread_id: "",
            role: "user",
            content: finalContent,
            created_at: startedAt,
            ...(authorDisplayName ? { authorDisplayName } : {}),
            messageSource: "web",
          }
        : null,
      startedAt,
    });
    submit(createThreadPayload, {
      method: "post",
      action: "/chat",
    });
  }

  function stopGeneration() {
    if (chatAgentRef.current?.readyState !== CLIENT_OPEN) return;
    void chatAgentRef.current.call("requestStop").catch(() => {});
  }

  const handleQuestionResponse = useCallback(
    (answers: Record<string, string>) => {
      const agent = chatAgentRef.current;
      if (
        !pendingQuestion ||
        !agent ||
        agent.readyState !== CLIENT_OPEN
      ) {
        return;
      }

      optimisticallyAnsweredQuestionIdRef.current = pendingQuestion.questionId;
      void agent.call("answerQuestion", [pendingQuestion.questionId, answers]);

      // Optimistically clear the question
      setPendingQuestion(null);

      window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
    },
    [pendingQuestion],
  );

  const handleAppSecretsPromptResolve = useCallback(
    (accepted: boolean) => {
      const agent = chatAgentRef.current;
      if (
        !pendingAppSecretsPrompt ||
        !agent ||
        agent.readyState !== CLIENT_OPEN
      ) {
        return;
      }
      optimisticallyResolvedAppSecretsInputIdRef.current =
        pendingAppSecretsPrompt.inputId;
      void agent.call("resolveAppSecretsPrompt", [
        pendingAppSecretsPrompt.inputId,
        accepted,
      ]);
      setPendingAppSecretsPrompt(null);
      window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
    },
    [pendingAppSecretsPrompt],
  );

  const openPreviewTarget = useCallback((target: PreviewTarget) => {
    if (!threadId) return;
    if (!readOnly && !agentEnabled) {
      toast.error("Preview is unavailable while reconnecting.");
      return;
    }
    editPreview({ op: "open", target, activate: true });
    setMobileView("preview");
  }, [threadId, readOnly, agentEnabled, editPreview]);

  const clearPreviewTarget = useCallback(() => {
    editPreview({ op: "clear" });
    setMobileView("chat");
  }, [editPreview]);

  const resolveAppVisibility = useCallback(
    async (scriptName: string): Promise<boolean | null> => {
      if (!resolvedWorkspaceId) return null;
      try {
        const response = await fetch(
          `/api/workspaces/${encodeURIComponent(resolvedWorkspaceId)}/apps/${encodeURIComponent(scriptName)}/visibility`,
        );
        if (!response.ok) return null;
        const payload = (await response.json()) as { is_public?: unknown };
        return typeof payload.is_public === "boolean"
          ? payload.is_public
          : null;
      } catch {
        return null;
      }
    },
    [resolvedWorkspaceId],
  );

  type SendOptions = {
    contentOverride?: string;
    preserveDraft?: boolean;
    skipAttachmentRefs?: boolean;
  };

  function sendMessage(opts?: SendOptions): boolean {
    if (readOnly) {
      return false;
    }
    const currentInput = inputRef.current;
    const currentAttachments = attachmentsRef.current;
    const hasUploadingAttachments = currentAttachments.some(
      (a) => a.status === "uploading",
    );
    const hasCompletedAttachments =
      getCompletedAttachments(currentAttachments).length > 0;
    const rawContent = (opts?.contentOverride ?? currentInput).trim();
    if (
      isLoadingMessages ||
      hasUploadingAttachments ||
      (!rawContent && !hasCompletedAttachments) ||
      !shouldShowChat ||
      !resolvedWorkspaceId ||
      !threadId ||
      noModelsMessage
    ) {
      return false;
    }

    const goalCommand = parseGoalCommand(rawContent);
    if (goalCommand && "error" in goalCommand) {
      toast.error(goalCommand.error);
      return false;
    }

    const wasSentDuringStreaming = assistantTurnActive;
    const shouldIncludeAttachmentRefs =
      !opts?.skipAttachmentRefs && !opts?.contentOverride;
    let finalContent: string;
    try {
      finalContent = shouldIncludeAttachmentRefs
        ? buildMessageContent(rawContent, currentAttachments)
        : rawContent;
    } catch (error) {
      showChatError(error);
      return false;
    }

    // The composer stays populated until acknowledgement. Check the synchronous
    // tab-local queue before minting a new id, including attachment references.
    // Reconnect retries bypass this path and reuse the original id.
    if (pendingMessagesRef.current.some(message =>
      message.thread_id === threadId &&
      message.role === "user" &&
      message.content === finalContent &&
      !isPendingMessageAccepted(message.clientMessageId ?? message.id)
    )) {
      return false;
    }

    const clientMessageId = `client_${Date.now()}_${Math.random()
      .toString(36)
      .slice(2, 10)}`;

    if (!opts?.preserveDraft && !opts?.contentOverride) {
      preserveDraftForDelivery(
        clientMessageId,
        threadId,
        currentInput,
        currentAttachments,
      );
    }

    const shouldShowCompactingIndicator = isManualCompactCommand(finalContent);

    if (shouldShowCompactingIndicator) {
      queueManualCompaction();
    }

    // Clear any previous error
    setError(null);

    // Add user message to state immediately (optimistic)
    const authorDisplayName = resolveMessageAuthorDisplayName(
      user?.name,
      user?.email,
    );
    const userMsg: Message = {
      id: clientMessageId,
      clientMessageId,
      thread_id: threadId,
      role: "user",
      content: finalContent,
      created_at: Date.now(),
      sentDuringStreaming: wasSentDuringStreaming,
      ...(authorDisplayName ? { authorDisplayName } : {}),
      messageSource: "web",
    };

    // Sending your own message always brings the bottom into view. /compact is
    // operational and can happen while users read older messages — don't jump.
    forceScrollOnNextUpdate.current = !shouldShowCompactingIndicator;

    if (wasSentDuringStreaming) {
      // Steering: the assistant keeps streaming in the live overlay. Echo the
      // user's message into committed history optimistically; it reconciles with
      // the server copy by clientMessageId, and Pi's real ordering arrives via
      // the overlay / next reload.
      setMessages((prev) =>
        prev.some(
          (message) =>
            message.id === userMsg.id ||
            (userMsg.clientMessageId &&
              message.clientMessageId === userMsg.clientMessageId),
        )
          ? prev
          : [...prev, userMsg],
      );
    } else {
      setMessages((prev) => [...prev, userMsg]);
    }
    setPendingMessages((prev) => {
      if (
        prev.some(
          (message) =>
            message.id === clientMessageId ||
            message.clientMessageId === clientMessageId,
        )
      ) {
        return prev;
      }
      return [...prev, userMsg];
    });

    // If the transport is connected and ready, send immediately
    const previewUserMessage = normalizeThreadPreviewUserMessage(rawContent);
    const userMessageAt = Date.now();
    const isFirstUserTurn = !displayMessagesRef.current.some(
      (message) =>
        message.role === "user" && !message.isMeta && !message.isCompactSummary,
    );
    dispatchLocalThreadStatus(threadId, "running", {
      latestUserMessage: previewUserMessage,
      latestUserMessageAt: userMessageAt,
      ...(isFirstUserTurn ? { firstUserMessage: previewUserMessage } : {}),
      runningActivityText: previewUserMessage,
      runningActivityAt: userMessageAt,
      runningStartedAt: userMessageAt,
    });
    if (chatAgentRef.current?.readyState === CLIENT_OPEN && ready) {
      setLoading(true);
      sendPendingMessageToAgent(userMsg, threadId);
      setPendingMessages((prev) => prev);
    } else {
      // Queue the full message object for later delivery (with file refs in content).
      // The SSE client reconnects automatically; the ready handler flushes the queue.
      trackChatSendQueuedOffline(threadId, {
        readyState: chatAgentRef.current?.readyState ?? null,
        ready,
      });
      setLoading(true);
    }
    return true;
  }

  const sendMessageRef = useRef(sendMessage);
  sendMessageRef.current = sendMessage;
  const handleCompactFromIndicator = useCallback(() => {
    if (loading || isStreaming || isCompacting || readOnly) return;
    sendMessageRef.current({
      contentOverride: "/compact",
      preserveDraft: true,
      skipAttachmentRefs: true,
    });
  }, [loading, isStreaming, isCompacting, readOnly]);

  const {
    tabRenderStates,
    previewDomains,
    appPreviewVanityUrl,
    filePreviewOpenUrl,
    openElsewhereKind,
  } = useChatPreviewRenderState({
    previewTabs,
    previewTarget,
    tabIframeKeys,
    tabAppLoading,
    tabFilePreviewKeys,
    tabNotebookViewModes,
    tabFileViewModes,
    restoredTabIds: restoredPreviewTabIds,
    hostname,
    orgSlug: resolvedOrgSlug,
  });

  const bumpCodeRefreshKey = useCallback((id: string) => {
    setTabCodeRefreshKeys((keys) => ({ ...keys, [id]: (keys[id] ?? 0) + 1 }));
  }, []);
  const wasStreaming = useRef(isStreaming);
  useEffect(() => {
    if (wasStreaming.current && !isStreaming && activeTabId) bumpCodeRefreshKey(activeTabId);
    wasStreaming.current = isStreaming;
  }, [isStreaming, activeTabId, bumpCodeRefreshKey]);

  const handleRequestChange = useCallback((message: string) => {
    const merged = mergeDeployRequestIntoDraft(inputRef.current, message);
    inputRef.current = merged;
    setInput(merged);
    if (isMobile) setMobileView("chat");
    requestAnimationFrame(() => {
      const textarea = composerTextareaRef.current;
      textarea?.scrollIntoView({ block: "nearest" });
      textarea?.focus({ preventScroll: true });
      textarea?.setSelectionRange(merged.length, merged.length);
    });
  }, [isMobile, setInput]);

  const handlePreviewRefresh = useCallback(() => {
    if (activeCodeView && activeTabId) {
      bumpCodeRefreshKey(activeTabId);
      return;
    }
    if (!previewTarget || previewTarget.kind === "runtime_artifact") return;
    if (previewTarget.kind === "app") {
      refreshActiveIframe();
      return;
    }
    refreshActiveFilePreview();
  }, [activeCodeView, activeTabId, bumpCodeRefreshKey, previewTarget, refreshActiveIframe, refreshActiveFilePreview]);

  const handlePreviewOpenElsewhere = useCallback(() => {
    if (!previewTarget || previewTarget.kind === "runtime_artifact") return;
    if (previewTarget.kind === "app") {
      if (!appPreviewVanityUrl) return;
      window.open(appPreviewVanityUrl, "_blank", "noopener,noreferrer");
      return;
    }
  }, [previewTarget, appPreviewVanityUrl]);

  const showMobilePreview = previewTabs.length > 0 && mobileView === "preview";
  const currentMembership = orgs.find(
    (entry) => entry.org_id === currentOrg?.id,
  );
  const isAdmin =
    currentMembership?.role === "owner" || currentMembership?.role === "admin";
  const previewShareButton = useMemo(() => {
    if (readOnly || !currentOrg?.id || !resolvedWorkspaceId) return undefined;
    if (previewTarget?.kind !== "app") return undefined;
    // Omit threadId from the /apps save so editPreview owns the shared change
    // and broadcasts it when the preview PATCH succeeds.
    return (
      <ShareStatusButton
        key={`${resolvedWorkspaceId}:${previewTarget.scriptName}:${threadId}`}
        orgId={currentOrg.id}
        workspaceId={resolvedWorkspaceId}
        scriptName={previewTarget.scriptName}
        isPublic={previewTarget.isPublic}
        isAdmin={Boolean(isAdmin)}
        onStatusChange={(isPublic) => {
          if (previewTarget.isPublic !== isPublic) {
            editPreview({ op: "open", target: { ...previewTarget, isPublic }, activate: false });
          }
        }}
      />
    );
  }, [readOnly, previewTarget, threadId, currentOrg?.id, resolvedWorkspaceId, isAdmin, editPreview]);
  const previewPanelBody = (
    <PreviewPanelShell
      workspaceId={resolvedWorkspaceId ?? null}
      codeRefreshKeys={tabCodeRefreshKeys}
      onRequestDeploy={readOnly ? null : handleRequestChange}
      onRequestChange={readOnly ? null : handleRequestChange}
      previewTabs={previewTabs}
      activeTabId={activeTabId}
      previewTarget={previewTarget}
      onTabSelect={selectTab}
      onTabClose={closeTab}
      onRefresh={handlePreviewRefresh}
      openElsewhereKind={openElsewhereKind}
      onOpenElsewhere={handlePreviewOpenElsewhere}
      appShareButton={previewShareButton}
      notebookViewMode={notebookViewMode}
      onNotebookViewModeChange={setActiveNotebookViewMode}
      fileViewMode={fileViewMode}
      onFileViewModeChange={setActiveFileViewMode}
      filePreviewOpenUrl={filePreviewOpenUrl}
      activeNotebookState={activeNotebookState}
      isNotebookPdfExporting={isNotebookPdfExporting}
      onNotebookStateChange={handleTabNotebookStateChange}
      onNotebookReportPdfDownload={handleNotebookReportPdfDownload}
      iframeRef={iframeRef}
      tabRenderStates={tabRenderStates}
      vanityUrl={appPreviewVanityUrl}
      vanityHost={previewDomains.vanityHost}
    />
  );

  const chatPanelContent = (
    <>
      {readOnly && (
        <div className="mx-auto w-full max-w-3xl px-4 md:px-6 pt-3">
          <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" role="note">
            {readOnlyNotice ?? "Read-only admin view. Messaging is disabled for this thread."}
          </div>
        </div>
      )}
      {/* Chat Body - Single Scroll Container */}
      <div
        ref={scrollContainerRef}
        onScroll={syncScrollPosition}
        tabIndex={0}
        role="region"
        aria-label="Chat messages"
        style={CHAT_SCROLL_CONTAINER_STYLE}
        className="flex flex-col flex-1 overflow-y-auto overflow-x-hidden"
      >
        {/* Centered message column */}
        <div
          ref={messageColumnRef}
          className="max-w-3xl mx-auto w-full px-4 md:px-6 pt-2 pb-6 flex flex-col"
        >
          {!readOnly && (hasOlderMessages || olderMessagesError) ? (
            <div className="flex flex-col items-center gap-1 pb-2">
              {hasOlderMessages ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isLoadingOlderMessages}
                  onClick={() => void loadOlderMessages()}
                >
                  {isLoadingOlderMessages
                    ? "Loading earlier messages…"
                    : "Load earlier messages"}
                </Button>
              ) : null}
              {olderMessagesError ? (
                <p className="text-xs text-destructive" role="status">
                  {olderMessagesError}
                </p>
              ) : null}
            </div>
          ) : null}
          <ChatTranscriptErrorBoundary>
            <ChatMessagesView
              visibleMessages={visibleMessages}
              copyMessage={copyMessage}
              copiedMessageId={copiedMessageId}
              forkMessage={readOnly ? undefined : forkMessage}
              forkingMessageId={forkingMessageId}
              runningStartedAt={runningStartedAt}
              activeTurnActionMessageId={activeAssistantMessageId}
              isAssistantTurnActive={assistantTurnActive}
              completedTurns={completedTurns}
              freshlyCompletedTurnId={freshlyCompletedTurnId}
              onFreshlyCompletedTurnAnimationScheduled={
                handleFreshlyCompletedTurnAnimationScheduled
              }
              skillSheetsByToolId={skillSheetsByToolId}
              error={error}
              setError={setError}
              llmProvider={llmProvider}
              threadModel={selectedThreadModel}
              isCompacting={isCompacting}
              compactingPriorMessageId={compactingPriorMessageId}
              isLoadingMessages={isLoadingMessages}
              deferRendering={!hasHydratedChatTranscript}
              showGlobalAssistantIndicator={showGlobalAssistantIndicator}
              messagesEndRef={messagesEndRef}
              mentionSlugMap={mentionSlugMap}
            />
          </ChatTranscriptErrorBoundary>
        </div>
      </div>

      {!readOnly && (
        <div className="sticky bottom-0 z-20 shrink-0">
          {/* Scroll to bottom button */}
          <div className="relative">
            <Button
              variant="outline"
              size="icon"
              className={cn(
                "absolute -top-12 left-1/2 -translate-x-1/2 rounded-full shadow-md transition-all duration-200",
                "bg-background/80 backdrop-blur-sm border-border/50",
                showScrollButton
                  ? "opacity-100 translate-y-0"
                  : "opacity-0 translate-y-2 pointer-events-none",
              )}
              onClick={() => scrollToBottom("smooth")}
            >
              <ArrowDown className="h-4 w-4" />
            </Button>
          </div>
          {/* Gradient fade above composer */}
          <div
            className="absolute inset-x-0 bottom-full h-8 bg-gradient-to-t from-background to-transparent pointer-events-none"
            aria-hidden="true"
          />
          {/* Composer container */}
          <div className="bg-background">
            <div className="pt-2 px-4 [--safe-area-padding-bottom:1rem] pb-safe">
              <div className="max-w-3xl mx-auto w-full flex flex-col max-h-[calc(100dvh-2rem)]">
                {!readOnly && threadGoal.goal && (
                  <GoalBar
                    key={threadGoal.goal.id}
                    goal={threadGoal.goal}
                    possiblyStalled={threadGoal.possiblyStalled}
                    onAction={threadGoal.act}
                    onDismiss={threadGoal.dismiss}
                    pendingAction={threadGoal.pendingAction}
                    className="mb-2 shrink-0"
                  />
                )}
                {(pendingQuestion || currentTodos.length > 0) && (
                  <div className="min-h-0 shrink overflow-y-auto">
                    {pendingQuestion && (
                      <AskUserQuestion
                        data={pendingQuestion}
                        onSubmit={handleQuestionResponse}
                        className="mb-3"
                      />
                    )}
                    {currentTodos.length > 0 && (
                      <FloatingTodoList
                        todos={currentTodos}
                        className="mb-3"
                      />
                    )}
                  </div>
                )}
                {shouldAddCamelCodeToPicker ? (
                  <CamelCodePickerAlert
                    isOrgAdmin={isOrgAdmin}
                    settingsHref={modelPickerSettingsHref}
                    className="mb-2 shrink-0"
                  />
                ) : noModelsMessage ? (
                  <p className="mb-3 text-sm text-muted-foreground">
                    {noModelsMessage}
                  </p>
                ) : null}
                {runtimeThread.reconnecting ? (
                  <p
                    role="status"
                    className="mb-2 shrink-0 text-xs text-muted-foreground"
                  >
                    Reconnecting…
                  </p>
                ) : null}
                {previewQuotaAlert ? (
                  <div
                    role="alert"
                    className="mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <AlertTriangle className="size-4 shrink-0 text-destructive" />
                      <span className="truncate font-medium text-foreground">
                        {previewQuotaAlert.scriptName} hit its hosted app limit — upgrade to recover automatically with no data loss.
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {isOrgAdmin ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          className="h-7 gap-1 px-2.5 text-xs cursor-pointer"
                          onClick={() => openPlanUpgrade("app_limit")}
                        >
                          <Sparkles className="size-3" />
                          Upgrade plan
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2.5 text-xs cursor-pointer"
                          onClick={() => navigate("/settings/organization/billing")}
                        >
                          View billing
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        aria-label="Dismiss app limit alert"
                        className="size-7 cursor-pointer"
                        onClick={() => setPreviewQuotaAlert(null)}
                      >
                        <X className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                ) : null}
                <ModelFallbackBanner
                  notice={allowCamelCode ? modelFallbackNotice : null}
                  activeModel={selectedThreadModel}
                  isOrgAdmin={isOrgAdmin}
                  onTopUp={openBillingTopUp}
                  onUpgrade={() => openPlanUpgrade("default")}
                  onAddKey={openByokDialog}
                  onOpenAiSignIn={openOpenAiSignIn}
                  className="mb-2 shrink-0"
                />
                {displayedBillingCreditStatus &&
                !shouldAddCamelCodeToPicker ? (
                  <BillingCreditNotice
                    status={displayedBillingCreditStatus}
                    onOpenUsage={() => navigate("/settings/organization/usage")}
                    onTopUp={openBillingTopUp}
                    canTopUp={Boolean(isAdmin)}
                    allowCamelCode={allowCamelCode}
                    pauseReason={effectiveHostedCreditsPaused?.reason ?? null}
                    userId={user?.id ?? null}
                    orgId={currentOrg?.id ?? null}
                    className="mb-2 shrink-0"
                  />
                ) : null}
                <CamelCodeAllowanceIndicator
                  allowance={camelCodeAllowance}
                  model={selectedThreadModel}
                />
                <PromptInput
                  slashCommands={goalModeEnabled}
                  className="shrink-0"
                  value={input}
                  onChange={setInput}
                  onSubmit={sendMessage}
                  onStop={stopGeneration}
                  placeholder={skills.length ? "Type a message, or / for a skill..." : "Type a message..."}
                  isLoading={isLoadingMessages}
                  isAssistantRunning={
                    loading || isStreaming || isAwaitingAssistant
                  }
                  autoFocus
                  attachments={attachments}
                  onFilesSelected={handleFilesSelected}
                  onAttachmentRemove={handleAttachmentRemove}
                  workspaceId={resolvedWorkspaceId}
                  disabled={Boolean(noModelsMessage)}
                  contextUsedPercent={contextUsedPercent}
                  onCompact={handleCompactFromIndicator}
                  model={selectedThreadModel}
                  onModelChange={handleThreadModelChange}
                  modelOptions={availableThreadModels}
                  modelDisabled={
                    loading ||
                    isStreaming ||
                    updateThreadModelFetcher.state !== "idle"
                  }
                  isOrgAdmin={isOrgAdmin}
                  onLockedModelSelect={openUnlockPremium}
                  onUnlockRequest={() => openUnlockPremium(null)}
                  showMoreModelsCta={canUnlockPremiumModels}
                  pausedSection={effectiveHostedCreditsPaused}
                  recentModelScope={modelRecentScope}
                  textareaRef={composerTextareaRef}
                  skills={skills}
                  mentionables={mentionEntities}
                  onMentionAddNewClick={() => navigate("/connections")}
                  onMentionMenuOpenChange={handleMentionMenuOpenChange}
                  autocomplete={activeComposerAutocomplete}
                />
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );

  return (
    <TooltipProvider>
      <ChatPreviewProvider
        value={{
          openPreviewTarget,
          clearPreviewTarget,
          resolveAppVisibility,
          workspaceId: resolvedWorkspaceId,
          formatFilePathForCopy,
        }}
      >
        <>
          {shouldShowChat ? (
            <div
              className="flex-1 min-h-0 relative flex flex-col"
              onDragOver={readOnly ? undefined : handleDragOver}
              onDragLeave={readOnly ? undefined : handleDragLeave}
              onDrop={readOnly ? undefined : handleDrop}
            >
              {/* Drag overlay */}
              {!readOnly && isDragOver && (
                <div className="absolute inset-0 z-50 flex items-center justify-center bg-primary/10 border-2 border-dashed border-primary rounded-lg m-2">
                  <div className="bg-background/90 backdrop-blur-sm px-6 py-4 rounded-xl shadow-lg">
                    <span className="text-lg font-medium text-primary">
                      Drop files here to upload
                    </span>
                  </div>
                </div>
              )}
              {isMobile ? (
                <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
                  {previewTabs.length > 0 ? (
                    <>
                      <div className="relative flex-1 min-h-0 overflow-hidden">
                        <div
                          className={cn(
                            "flex h-full w-[200%] will-change-transform motion-safe:transition-transform motion-safe:duration-300 motion-safe:ease-out",
                            showMobilePreview
                              ? "-translate-x-1/2"
                              : "translate-x-0",
                          )}
                        >
                          <div className="flex w-1/2 shrink-0 flex-col min-h-0">
                            {chatPanelContent}
                          </div>
                          <div className="flex w-1/2 shrink-0 flex-col min-h-0 bg-background">
                            {previewPanelBody}
                          </div>
                        </div>
                      </div>
                      <div className="shrink-0 border-t border-border bg-background">
                        <MobileViewSwitcher
                          value={mobileView}
                          onChange={setMobileView}
                        />
                      </div>
                    </>
                  ) : (
                    <div className="flex flex-1 min-h-0 flex-col">
                      {chatPanelContent}
                    </div>
                  )}
                </div>
              ) : (
                <ResizablePanelGroup
                  direction="horizontal"
                  className="flex-1 min-h-0"
                >
                  <ResizablePanel
                    defaultSize={previewTabs.length > 0 ? "50%" : "100%"}
                    minSize="30%"
                    className="flex flex-col min-h-0 min-w-0"
                  >
                    {chatPanelContent}
                  </ResizablePanel>

                  {previewTabs.length > 0 && (
                    <>
                      <ResizableHandle withHandle />
                      <ResizablePanel
                        defaultSize="50%"
                        minSize="25%"
                        maxSize="70%"
                        className="flex flex-col min-h-0 min-w-0 bg-background"
                      >
                        {previewPanelBody}
                      </ResizablePanel>
                    </>
                  )}
                </ResizablePanelGroup>
              )}
            </div>
          ) : isSubmittingNewThread && pendingNewChat ? (
            <NewChatPending
              message={pendingNewChat.message}
              startedAt={pendingNewChat.startedAt}
            />
          ) : (
            <ComposerSlashCommandsContext.Provider value={goalModeEnabled}>
              {/* Welcome Screen */}
              <div
                className="flex-1 flex flex-col items-center px-4 py-8 relative overflow-y-auto"
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
              >
                {/* Drag overlay */}
                {isDragOver && (
                  <div className="absolute inset-0 z-50 flex items-center justify-center bg-primary/10 border-2 border-dashed border-primary rounded-lg m-2">
                    <div className="bg-background/90 backdrop-blur-sm px-6 py-4 rounded-xl shadow-lg">
                      <span className="text-lg font-medium text-primary">
                        Drop files here to upload
                      </span>
                    </div>
                  </div>
                )}
                {error ? (
                  <div className="mb-4 w-full max-w-3xl">
                    <ChatErrorNotice
                      error={error}
                      onDismiss={() => setError(null)}
                    />
                  </div>
                ) : null}
                <WelcomeScreen
                  skills={skills}
                  userId={resolvedWelcomeData.userId}
                  userName={resolvedWelcomeData.userName}
                  workspaceId={resolvedWorkspaceId ?? null}
                  allApps={resolvedWelcomeData.allApps}
                  connections={resolvedWelcomeData.connections}
                  projects={resolvedWelcomeData.projects}
                  recentThreads={resolvedWelcomeData.recentThreads}
                  renderedAt={resolvedWelcomeData.renderedAt}
                  group={resolvedWelcomeData.group}
                  inputValue={welcomeInput}
                  onPromptChange={setWelcomeInput}
                  onSubmit={startNewChat}
                  onStartChatForApp={handleStartChatForApp}
                  attachments={attachments}
                  onFilesSelected={handleFilesSelected}
                  onRecentAttachmentSelect={handleRecentAttachmentSelect}
                  onTranscriptAttach={handleGeneratedTranscriptAttachment}
                  onAttachmentRemove={handleAttachmentRemove}
                  isCreatingThread={isSubmittingNewThread}
                  model={selectedThreadModel}
                  composerNotice={
                    <CamelCodeAllowanceIndicator
                      allowance={camelCodeAllowance}
                      model={selectedThreadModel}
                    />
                  }
                  onModelChange={handleThreadModelChange}
                  modelOptions={availableThreadModels}
                  isOrgAdmin={isOrgAdmin}
                  onLockedModelSelect={openUnlockPremium}
                  onUnlockRequest={() => openUnlockPremium(null)}
                  showMoreModelsCta={canUnlockPremiumModels}
                  pausedSection={effectiveHostedCreditsPaused}
                  recentModelScope={modelRecentScope}
                  noModelsMessage={noModelsMessage}
                  noModelsNotice={
                    shouldAddCamelCodeToPicker ? (
                      <CamelCodePickerAlert
                        isOrgAdmin={isOrgAdmin}
                        settingsHref={modelPickerSettingsHref}
                      />
                    ) : null
                  }
                  autocomplete={welcomeComposerAutocomplete}
                />
              </div>
            </ComposerSlashCommandsContext.Provider>
          )}
        </>
      </ChatPreviewProvider>

      <CamelCodeWelcomeDialog
        open={allowCamelCode && billingDialog.kind === "welcome"}
        onOpenChange={handleBillingDialogOpenChange}
        onSeePremiumModels={() => openUnlockPremium(null)}
      />
      {currentOrg?.id ? (
        <UnlockPremiumModal
          open={billingDialog.kind === "unlock"}
          onOpenChange={handleBillingDialogOpenChange}
          triggerModel={
            billingDialog.kind === "unlock"
              ? billingDialog.triggerModel
              : null
          }
          isOrgAdmin={isOrgAdmin}
          orgId={currentOrg.id}
          onSeePlans={openPlanUpgrade}
          onTopUp={openBillingTopUp}
          onAddKey={openByokDialog}
          onOpenAiSignIn={openOpenAiSignIn}
          variant={
            effectiveHostedCreditsPaused?.reason ===
            "subscription_unavailable"
              ? "unlock"
              : effectiveHostedCreditsPaused?.reason ?? "unlock"
          }
        />
      ) : null}
      <PlanUpgradeDialog
        open={billingDialog.kind === "plans"}
        onOpenChange={handleBillingDialogOpenChange}
        reason={planUpgradeReason}
        currentPlan={currentOrg?.billing_plan ?? null}
        onTopUp={openBillingTopUp}
        onAddKey={openByokDialog}
        onOpenAiSignIn={openOpenAiSignIn}
      />
      <TopUpDialog
        open={billingDialog.kind === "topup"}
        onOpenChange={handleBillingDialogOpenChange}
        packs={creditPacksFetcher.data?.packs ?? []}
        action="/api/billing/credit-packs"
        returnTo={currentChatPath}
        loading={
          billingDialog.kind === "topup" && !creditPacksFetcher.data
            ? true
            : creditPacksFetcher.state !== "idle"
        }
        canTopUp={creditPacksFetcher.data?.canTopUp ?? Boolean(isAdmin)}
        unavailableReason={creditPacksFetcher.data?.unavailableReason ?? null}
      />
      <ByokKeyDialog
        open={billingDialog.kind === "byok"}
        onOpenChange={(open) => {
          if (!open) {
            transitionBillingDialog({ kind: "none" });
          }
        }}
        selectedProvider={selectedProvider}
        onProviderChange={(provider) => {
          setSelectedProvider(provider);
          setProviderError(null);
        }}
        apiKey={providerApiKey}
        onApiKeyChange={(key) => {
          setProviderCredential({
            orgId: currentOrg?.id ?? null,
            apiKey: key,
          });
          setProviderError(null);
        }}
        awsRegion={awsRegion}
        onAwsRegionChange={(region) => {
          setAwsRegion(region);
          setProviderError(null);
        }}
        onSubmit={saveByokProvider}
        isSubmitting={providerFetcher.state !== "idle"}
        errorMessage={providerError}
      />
      {currentOrg?.id ? (
        <OpenAiSignInDialog
          open={billingDialog.kind === "openai"}
          onOpenChange={handleBillingDialogOpenChange}
          orgId={currentOrg.id}
          onSuccess={() => revalidator.revalidate()}
        />
      ) : null}

      {/* Connection Setup Prompt Modal */}
      {connectionSetupPrompt && (
        <ConnectionSetupPrompt
          data={connectionSetupPrompt}
          onSubmit={handleConnectionSetupResponse}
          onCancel={handleConnectionSetupCancel}
        />
      )}

      {/* Blind App Runtime Secrets Prompt Modal */}
      {pendingAppSecretsPrompt && (
        <AppSecretsPromptDialog
          prompt={pendingAppSecretsPrompt}
          onResolve={handleAppSecretsPromptResolve}
        />
      )}
    </TooltipProvider>
  );
}
