import { staleScopeResponse } from "@/lib/settings-scope";
import { mintDoRpcCapability } from "../lib/do-rpc-capability";
import { useEffect } from "react";
import {
  redirect,
  Link,
  useFetcher,
  useLoaderData,
  useNavigate,
} from "react-router";
import { Lock, Star } from "lucide-react";
import { toast } from "sonner";
import type { Route } from "./+types/_app.settings.organization.models";
import { ModelLogo } from "@/components/model-logo";
import { SettingsHeader } from "@/components/settings/settings-header";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { getContrastTextColor } from "@/lib/avatar";
import {
  getAuthEnv,
  requireAuthContext,
  requireOrgAdmin,
} from "@/lib/auth.server";
import { listOrgWorkspaces } from "@/lib/auth-do";
import { getEnv } from "@/lib/cloudflare.server";
import {
  ALL_LLM_MODELS,
  MODEL_CATALOG,
  compareModelCatalogEntries,
  resolveModelPickerCatalog,
  sortAdditionalModelCatalogEntries,
  type ModelCatalogEntry,
} from "@/lib/model-catalog";
import { compatiblePickerDefault, resolveEffectivePickerConfig } from "@/lib/model-picker-config";
import {
  CAMEL_CODE_LLM_MODEL,
  CUSTOM_LLM_MODEL,
  getStoredCustomLlmProviderApi,
  getStoredCustomLlmProviderModelId,
  getStoredBedrockAwsRegion,
  getVerifiedClaudeModels,
  getVisibleLlmModelOptions,
  isBedrockOpenAiModel,
  isLlmModel,
  needsClaudeApproval,
  type CustomLlmProviderApi,
  type VerifiedClaudeModel,
} from "@/lib/llm-provider-config";
import {
  isOrgBillingAccessReady,
  resolveOrgBillingAccess,
} from "@/lib/billing.server";
import { isBillingLockedModel } from "@/lib/chat-do.server";
import {
  getEffectiveLlmProviderConfig,
  isSelfhostRuntime,
} from "@/lib/selfhost-ai-provider";
import { cn } from "@/lib/utils";
import type {
  LlmModel,
  ModelPickerModelConfig,
  OrgModelPickerConfig,
  Workspace,
  WorkspaceModelPickerConfig,
} from "@/types";

type Scope = "org" | "ws";
type Source = "default" | "custom";

const SOURCE_SEGMENTS = {
  org: [
    { value: "default", label: "camelAI defaults" },
    { value: "custom", label: "Custom list" },
  ],
  ws: [
    { value: "default", label: "Follow org" },
    { value: "custom", label: "Custom list" },
  ],
} as const satisfies Record<Scope, readonly { value: Source; label: string }[]>;

interface LoaderWorkspace {
  id: string;
  name: string;
  avatarColor: string;
  avatarContent: string;
  hasCustomConfig: boolean;
}

interface PickerModelRow {
  entry: ModelCatalogEntry;
  addedAt: number;
  isDefault: boolean;
}

interface ActionResponse {
  success?: boolean;
  error?: string;
  message?: string;
}

type ActionTarget =
  | {
      scope: "org";
      config: OrgModelPickerConfig;
      visibleModelIds: Set<LlmModel>;
      canSetDefault: (model: LlmModel) => boolean;
      save: (
        config: OrgModelPickerConfig,
        details: Record<string, unknown>,
      ) => Promise<OrgModelPickerConfig>;
    }
  | {
      scope: "ws";
      workspace: Workspace;
      orgConfig: OrgModelPickerConfig;
      config: WorkspaceModelPickerConfig;
      visibleModelIds: Set<LlmModel>;
      save: (
        config: WorkspaceModelPickerConfig,
        details: Record<string, unknown>,
      ) => Promise<WorkspaceModelPickerConfig>;
    };

export function meta() {
  return [
    { title: "Models - Settings - camelAI" },
    {
      name: "description",
      content: "Choose which models appear in your team's picker.",
    },
  ];
}

function getScope(url: URL): Scope {
  return url.searchParams.get("scope") === "ws" ? "ws" : "org";
}

function getWorkspaceStub(
  authEnv: ReturnType<typeof getAuthEnv>,
  workspaceId: string,
) {
  return authEnv.WORKSPACE.get(authEnv.WORKSPACE.idFromName(workspaceId));
}

function buildPickerRows(
  config: OrgModelPickerConfig,
  visibleModelIds: ReadonlySet<LlmModel>,
  options: {
    llmProvider: string | null | undefined;
    customApi?: CustomLlmProviderApi | null;
    customModelId?: string | null;
    awsRegion?: string | null;
    allowOpenAiSubscription?: boolean;
    allowCamelCode?: boolean;
    verifiedClaudeModels?: readonly VerifiedClaudeModel[];
  },
): PickerModelRow[] {
  return resolveModelPickerCatalog({
    effectiveConfig: { ...config, source: "org" },
    orgProvider: options.llmProvider,
    customApi: options.customApi,
    customModelId: options.customModelId,
    awsRegion: options.awsRegion,
    allowOpenAiSubscription: options.allowOpenAiSubscription,
    allowCamelCode: options.allowCamelCode,
    verifiedClaudeModels: options.verifiedClaudeModels,
  })
    .filter((entry) => visibleModelIds.has(entry.id))
    .map((entry) => ({
      entry,
      addedAt: entry.addedAt,
      isDefault: entry.id === config.default_model,
    }));
}

function buildAdditionalRows(
  config: Pick<OrgModelPickerConfig, "models" | "use_platform_defaults">,
  visibleModelIds: ReadonlySet<LlmModel>,
): ModelCatalogEntry[] {
  if (config.use_platform_defaults !== false) return [];
  const inPicker = new Set(config.models.map((model) => model.id));
  return sortAdditionalModelCatalogEntries(
    ALL_LLM_MODELS.filter(
      (id) => visibleModelIds.has(id) && !inPicker.has(id),
    ).map((id) => MODEL_CATALOG[id]),
  );
}

async function loadWorkspaceConfigs(
  authEnv: ReturnType<typeof getAuthEnv>,
  workspaces: Workspace[],
): Promise<Map<string, WorkspaceModelPickerConfig>> {
  const entries = await Promise.all(
    workspaces.map(async (workspace) => {
      const config = await getWorkspaceStub(authEnv, workspace.id)
        .getModelPickerConfig()
        .catch(() => ({
          use_org_defaults: true,
          models: [],
          default_model: null,
        }));
      return [workspace.id, config] as const;
    }),
  );
  return new Map(entries);
}

function requireWorkspaceInOrg(
  workspaceId: string | null,
  workspaces: Workspace[],
): Workspace {
  const workspace = workspaces.find((item) => item.id === workspaceId);
  if (!workspace) {
    throw redirect("/settings/organization/models");
  }
  return workspace;
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const authContext = await requireAuthContext(request, context);
  await requireOrgAdmin(request, context, authContext.currentOrg.id);
  const env = getEnv(context);
  const authEnv = getAuthEnv(env);
  const orgId = authContext.currentOrg.id;
  const url = new URL(request.url);
  const scope = getScope(url);
  const selectedWorkspaceId = url.searchParams.get("modelWorkspaceId") ?? url.searchParams.get("workspaceId");

  const orgStub = authEnv.ORG.get(authEnv.ORG.idFromName(orgId));
  const [orgConfig, workspaces, openAiSubscription] = await Promise.all([
    orgStub.getModelPickerConfig(),
    listOrgWorkspaces(authEnv, orgId),
    orgStub.getOpenAiSubscription(await mintDoRpcCapability(env, "OrgDO.getOpenAiSubscription")),
  ]);
  const allowOpenAiSubscription = openAiSubscription !== null;
  const effectiveLlmProviderConfig = getEffectiveLlmProviderConfig(
    env,
    authContext.currentOrgLlmProviderConfig,
  );
  const customApi = getStoredCustomLlmProviderApi(effectiveLlmProviderConfig);
  const customModelId = getStoredCustomLlmProviderModelId(
    effectiveLlmProviderConfig,
  );
  const awsRegion = getStoredBedrockAwsRegion(effectiveLlmProviderConfig);
  const billingAccess = resolveOrgBillingAccess({
    env,
    org: authContext.currentOrg,
    llmProviderConfig: effectiveLlmProviderConfig,
  });
  const billingAccessMode = isOrgBillingAccessReady(billingAccess)
    ? billingAccess.mode
    : null;
  const allowCamelCode = !isSelfhostRuntime(env) && orgConfig.policy?.allow_camel_code !== false;
  const verifiedClaudeModels = getVerifiedClaudeModels(effectiveLlmProviderConfig);
  const visibleModelIds = getVisibleModelIdsForSettings(
    effectiveLlmProviderConfig?.provider,
    customApi,
    customModelId,
    awsRegion,
    allowOpenAiSubscription,
    allowCamelCode,
    verifiedClaudeModels,
  );
  const showLockedModels =
    billingAccessMode !== "enterprise" && billingAccessMode !== "selfhost";
  const billingLockedModelIds =
    showLockedModels && billingAccessMode === "camel_free"
      ? [...visibleModelIds].filter((id) =>
          isBillingLockedModel(id, {
            isFreeMode: true,
            allowOpenAiSubscription,
          }),
        )
      : [];
  const hiddenLockedModels =
    showLockedModels && billingAccessMode === "byok"
      ? (Object.values(MODEL_CATALOG) as ModelCatalogEntry[])
          .filter(
            (entry) =>
              !visibleModelIds.has(entry.id) &&
              !needsClaudeApproval(entry.id) &&
              !isBedrockOpenAiModel(entry.id) &&
              entry.id !== CUSTOM_LLM_MODEL &&
              entry.id !== CAMEL_CODE_LLM_MODEL,
          )
          .sort(compareModelCatalogEntries)
      : [];
  const workspaceConfigs = await loadWorkspaceConfigs(authEnv, workspaces);
  const selectedWorkspace =
    scope === "ws"
      ? requireWorkspaceInOrg(selectedWorkspaceId, workspaces)
      : null;
  const workspaceConfig = selectedWorkspace
    ? (workspaceConfigs.get(selectedWorkspace.id) ?? null)
    : null;
  const effectiveConfig = resolveEffectivePickerConfig(orgConfig, workspaceConfig);
  effectiveConfig.default_model = compatiblePickerDefault(
    effectiveConfig.default_model,
    effectiveConfig.use_platform_defaults
      ? visibleModelIds
      : new Set(effectiveConfig.models.map(({ id }) => id).filter((id) => visibleModelIds.has(id))),
    effectiveConfig.pickerDefault,
  );
  const displayConfig = normalizeConfigForVisibleModels(
    effectiveConfig,
    visibleModelIds,
  );
  const pickerRows = buildPickerRows(displayConfig, visibleModelIds, {
    llmProvider: effectiveLlmProviderConfig?.provider,
    customApi,
    customModelId,
    awsRegion,
    allowOpenAiSubscription,
    allowCamelCode,
    verifiedClaudeModels,
  });
  const useOrgDefaults =
    scope === "ws" ? (workspaceConfig?.use_org_defaults ?? true) : false;

  return {
    scope,
    orgId,
    selectedWorkspaceId: selectedWorkspace?.id ?? null,
    workspaces: workspaces.map<LoaderWorkspace>((workspace) => ({
      id: workspace.id,
      name: workspace.name,
      avatarColor: workspace.avatar.color,
      avatarContent: workspace.avatar.content,
      hasCustomConfig:
        workspaceConfigs.get(workspace.id)?.use_org_defaults === false,
    })),
    useOrgDefaults,
    allowCamelCode,
    orgDefault: orgConfig.policy?.default_model ?? null,
    allowOpenAiSubscription,
    billingAccessMode,
    billingStatus: authContext.currentOrg.billing_status,
    showLockedModels,
    billingLockedModelIds,
    hiddenLockedModels,
    config: {
      usePlatformDefaults: displayConfig.use_platform_defaults !== false,
      inPicker: pickerRows,
      additional: buildAdditionalRows(displayConfig, visibleModelIds),
      capacity: {
        used: pickerRows.length,
        max: visibleModelIds.size,
      },
    },
  };
}

async function loadActionTarget(args: {
  workspaceId: string | null;
  request: Request;
  context: Route.ActionArgs["context"];
  authContext: Awaited<ReturnType<typeof requireAuthContext>>;
}): Promise<ActionTarget> {
  const { authContext } = args;
  await requireOrgAdmin(args.request, args.context, authContext.currentOrg.id);
  const env = getEnv(args.context);
  const authEnv = getAuthEnv(env);
  const orgId = authContext.currentOrg.id;
  const url = new URL(args.request.url);
  const scope = getScope(url);
  const orgStub = authEnv.ORG.get(authEnv.ORG.idFromName(orgId));
  const effectiveLlmProviderConfig = getEffectiveLlmProviderConfig(
    env,
    authContext.currentOrgLlmProviderConfig,
  );
  const [orgConfig, subscription] = await Promise.all([
    orgStub.getModelPickerConfig(),
    orgStub.getOpenAiSubscription(await mintDoRpcCapability(env, "OrgDO.getOpenAiSubscription")),
  ]);
  const allowOpenAiSubscription = subscription !== null;
  const visibleModelIds = getVisibleModelIdsForSettings(
    effectiveLlmProviderConfig?.provider,
    getStoredCustomLlmProviderApi(effectiveLlmProviderConfig),
    getStoredCustomLlmProviderModelId(effectiveLlmProviderConfig),
    getStoredBedrockAwsRegion(effectiveLlmProviderConfig),
    allowOpenAiSubscription,
    !isSelfhostRuntime(env) && orgConfig.policy?.allow_camel_code !== false,
    getVerifiedClaudeModels(effectiveLlmProviderConfig),
  );

  if (scope === "org") {
    const access = resolveOrgBillingAccess({
      env, org: authContext.currentOrg, llmProviderConfig: effectiveLlmProviderConfig,
    });
    const isFreeMode = isOrgBillingAccessReady(access) && access.mode === "camel_free";
    return {
      scope,
      config: orgConfig,
      visibleModelIds,
      canSetDefault: (model) => !isBillingLockedModel(model, { isFreeMode, allowOpenAiSubscription }),
      save: async (
        config: OrgModelPickerConfig,
        details: Record<string, unknown>,
      ) =>
        await orgStub.setModelPickerConfig(config, {
          actorId: authContext.user.id,
          field: details.intent === "setAllowCamelCode" ? "allow_camel_code"
            : details.intent === "setOrgDefault" ? "default_model" : "picker",
          details,
        }),
    };
  }

  const workspaces = await listOrgWorkspaces(authEnv, orgId);
  const workspace = requireWorkspaceInOrg(
    args.workspaceId ?? url.searchParams.get("modelWorkspaceId") ?? url.searchParams.get("workspaceId"),
    workspaces,
  );
  const workspaceStub = getWorkspaceStub(authEnv, workspace.id);
  const workspaceConfig = await workspaceStub.getModelPickerConfig();

  return {
    scope,
    workspace,
    orgConfig,
    config: workspaceConfig,
    visibleModelIds,
    save: (
      config: WorkspaceModelPickerConfig,
      details: Record<string, unknown>,
    ) =>
      workspaceStub.setModelPickerConfig(config, {
        actorId: authContext.user.id,
        details,
      }),
  };
}

function response(payload: ActionResponse, init?: ResponseInit) {
  return Response.json(payload, init);
}

async function saveActionTarget(
  target: ActionTarget,
  config: OrgModelPickerConfig | WorkspaceModelPickerConfig,
  details: Record<string, unknown>,
) {
  if (target.scope === "org") {
    return target.save(config as OrgModelPickerConfig, details);
  }
  return target.save(config as WorkspaceModelPickerConfig, details);
}

function modelLabel(model: LlmModel): string {
  return MODEL_CATALOG[model].label;
}

function addModel(
  models: readonly ModelPickerModelConfig[],
  model: LlmModel,
): ModelPickerModelConfig[] {
  if (models.some((item) => item.id === model)) {
    return [...models];
  }
  return [{ id: model, added_at: Date.now() }, ...models];
}

function visibleModelRows(
  config: Pick<OrgModelPickerConfig, "models" | "use_platform_defaults">,
  visibleModelIds: ReadonlySet<LlmModel>,
): ModelPickerModelConfig[] {
  if (config.use_platform_defaults === false) {
    return config.models
      .filter((model) => visibleModelIds.has(model.id))
      .map((model) => ({ ...model }));
  }

  return sortAdditionalModelCatalogEntries(
    ALL_LLM_MODELS.filter((id) => visibleModelIds.has(id)).map(
      (id) => MODEL_CATALOG[id],
    ),
  ).map((entry, index) => ({ id: entry.id, added_at: Date.now() - index }));
}

function getVisibleModelIdsForSettings(
  llmProvider: string | null | undefined,
  customApi?: CustomLlmProviderApi | null,
  customModelId?: string | null,
  awsRegion?: string | null,
  allowOpenAiSubscription?: boolean,
  allowCamelCode?: boolean,
  verifiedClaudeModels?: readonly VerifiedClaudeModel[],
): Set<LlmModel> {
  return new Set(
    getVisibleLlmModelOptions(null, {
      orgProvider: llmProvider,
      customApi,
      customModelId,
      awsRegion,
      allowOpenAiSubscription,
      allowCamelCode,
      verifiedClaudeModels,
    }).map((option) => option.value),
  );
}

function normalizeConfigForVisibleModels<
  T extends OrgModelPickerConfig | WorkspaceModelPickerConfig,
>(config: T, visibleModelIds: ReadonlySet<LlmModel>): T {
  const models = config.models
    .filter((model) => visibleModelIds.has(model.id))
    .map((model) => ({ ...model }));
  let default_model = config.default_model ?? null;
  if (
    default_model &&
    (!visibleModelIds.has(default_model) ||
      (config.use_platform_defaults === false &&
        !models.some((model) => model.id === default_model)))
  ) {
    default_model = null;
  }
  return { ...config, models, default_model };
}

function customConfigFromRetainedOrSnapshot<
  T extends OrgModelPickerConfig | WorkspaceModelPickerConfig,
>(
  baseConfig: T,
  snapshotConfig: Pick<
    OrgModelPickerConfig,
    "models" | "use_platform_defaults" | "default_model"
  >,
  visibleModelIds: ReadonlySet<LlmModel>,
): { config: T; restoredRetainedList: boolean } {
  const retainedConfig = normalizeConfigForVisibleModels(
    { ...baseConfig, use_platform_defaults: false },
    visibleModelIds,
  );
  if (retainedConfig.models.length > 0) {
    return { config: retainedConfig, restoredRetainedList: true };
  }

  return {
    config: normalizeConfigForVisibleModels(
      {
        ...baseConfig,
        use_platform_defaults: false,
        models: visibleModelRows(snapshotConfig, visibleModelIds),
        default_model:
          snapshotConfig.use_platform_defaults === false
            ? snapshotConfig.default_model
            : null,
      },
      visibleModelIds,
    ),
    restoredRetainedList: false,
  };
}

function validateModelForProvider(
  model: LlmModel,
  visibleModelIds: ReadonlySet<LlmModel>,
): ActionResponse | null {
  if (visibleModelIds.has(model)) return null;
  return { error: `${modelLabel(model)} is not available for this provider` };
}

export async function action({ request, context }: Route.ActionArgs) {
  const authContext = await requireAuthContext(request, context);
  const formData = await request.formData();
  const stale = staleScopeResponse(formData, { orgId: authContext.currentOrg.id });
  if (stale) return stale;
  const target = await loadActionTarget({
    request,
    context,
    authContext,
    workspaceId: formData.get("workspaceId")?.toString() ?? null,
  });
  const intent = formData.get("intent");

  if (intent === "setAllowCamelCode" || intent === "setOrgDefault") {
    if (target.scope !== "org") {
      return response({ error: "Only organization settings can change this policy." }, { status: 400 });
    }
    const policy = { ...target.config.policy };
    if (intent === "setAllowCamelCode") {
      const allow = formData.get("allowCamelCode");
      if (isSelfhostRuntime(getEnv(context)) || (allow !== "true" && allow !== "false")) {
        return response({ error: "Invalid camelCode setting." }, { status: 400 });
      }
      if (allow === "true") delete policy.allow_camel_code;
      else {
        policy.allow_camel_code = false;
        if (policy.default_model === CAMEL_CODE_LLM_MODEL) delete policy.default_model;
      }
    } else {
      const model = formData.get("model");
      if (model === "") delete policy.default_model;
      else if (isLlmModel(model) && target.visibleModelIds.has(model) && target.canSetDefault(model) &&
        (target.config.use_platform_defaults !== false || target.config.models.some(({ id }) => id === model))) {
        policy.default_model = model;
      } else {
        return response({ error: "Choose a model available in the organization picker." }, { status: 400 });
      }
    }
    await target.save({ ...target.config, policy }, { intent, policy });
    return response({ success: true, message: "Updated organization model policy" });
  }

  if (intent === "setUseOrgDefaults") {
    if (target.scope !== "ws") {
      return response({ error: "Invalid action for org scope" }, { status: 400 });
    }
    const useOrgDefaults = formData.get("useOrgDefaults") === "true";
    const disablingOrgDefaults =
      !useOrgDefaults && target.config.use_org_defaults;
    const customConfigResult = disablingOrgDefaults
      ? customConfigFromRetainedOrSnapshot(
          target.config,
          target.orgConfig,
          target.visibleModelIds,
        )
      : null;
    const restoredRetainedList =
      customConfigResult?.restoredRetainedList ?? false;
    const nextConfig = customConfigResult
      ? {
          ...customConfigResult.config,
          use_org_defaults: false,
        }
      : {
          ...target.config,
          use_org_defaults: useOrgDefaults,
        };
    await target.save(
      nextConfig,
      {
        intent,
        workspace_id: target.workspace.id,
        use_org_defaults: useOrgDefaults,
        restored_retained_list: restoredRetainedList,
        seeded_from_org_defaults:
          disablingOrgDefaults && !restoredRetainedList,
      },
    );
    return response({
      success: true,
    });
  }

  if (target.scope === "ws" && target.config.use_org_defaults) {
    return response(
      { error: "Turn off org defaults before editing workspace models" },
      { status: 400 },
    );
  }

  const rawModel = formData.get("model");
  const rawModelString = typeof rawModel === "string" ? rawModel : "";
  const model = isLlmModel(rawModelString) ? rawModelString : null;
  const currentConfig = normalizeConfigForVisibleModels(
    target.config,
    target.visibleModelIds,
  );

  if (intent === "setUsePlatformDefaults") {
    const usePlatformDefaults = formData.get("usePlatformDefaults") === "true";
    const nextConfig = usePlatformDefaults
      ? {
          ...target.config,
          use_platform_defaults: true,
        }
      : customConfigFromRetainedOrSnapshot(
          currentConfig,
          currentConfig,
          target.visibleModelIds,
        ).config;
    await saveActionTarget(target, nextConfig, {
      intent,
      use_platform_defaults: usePlatformDefaults,
    });
    return response({
      success: true,
    });
  }

  if (intent === "addModel") {
    if (!model) {
      return response({ error: "A valid model is required" }, { status: 400 });
    }
    const providerError = validateModelForProvider(
      model,
      target.visibleModelIds,
    );
    if (providerError) {
      return response(providerError, { status: 400 });
    }
    await saveActionTarget(
      target,
      {
        ...currentConfig,
        use_platform_defaults: false,
        models: addModel(
          visibleModelRows(currentConfig, target.visibleModelIds),
          model,
        ),
      },
      { intent, model },
    );
    return response({
      success: true,
      message: `Added ${modelLabel(model)} to picker`,
    });
  }

  if (intent === "removeModel") {
    if (!model) {
      return response({ error: "A valid model is required" }, { status: 400 });
    }
    const pickerModels = visibleModelRows(currentConfig, target.visibleModelIds);
    if (target.visibleModelIds.has(model) && pickerModels.length <= 1) {
      return response(
        { error: "Picker must include at least one model available for this provider." },
        { status: 400 },
      );
    }
    const models = pickerModels.filter((item) => item.id !== model);
    const nextConfig = {
      ...currentConfig,
      use_platform_defaults: false,
      models,
      default_model:
        currentConfig.default_model === model
          ? null
          : currentConfig.default_model,
    };
    await saveActionTarget(
      target,
      nextConfig,
      { intent, model },
    );
    return response({
      success: true,
      message: `Removed ${modelLabel(model)} from picker`,
    });
  }

  if (intent === "setDefault") {
    if (rawModelString && !model) {
      return response({ error: "A valid model is required" }, { status: 400 });
    }
    const nextDefault = model;
    if (
      nextDefault &&
      currentConfig.use_platform_defaults === false &&
      !currentConfig.models.some((item) => item.id === nextDefault)
    ) {
      return response({ error: "Default model must be in the picker" }, { status: 400 });
    }
    if (nextDefault) {
      const providerError = validateModelForProvider(
        nextDefault,
        target.visibleModelIds,
      );
      if (providerError) {
        return response(providerError, { status: 400 });
      }
    }
    await saveActionTarget(
      target,
      {
        ...currentConfig,
        default_model: nextDefault,
      },
      { intent, model: nextDefault },
    );
    return response({
      success: true,
      message: nextDefault
        ? `Set ${modelLabel(nextDefault)} as default`
        : "Cleared the default model",
    });
  }

  return response({ error: "Unknown intent" }, { status: 400 });
}

function ModelSettingsRow({
  row,
  actionLabel,
  onAction,
  onDefault,
  editable,
  actionDisabled,
  defaultDisabled,
  billingLocked = false,
}: {
  row: PickerModelRow | { entry: ModelCatalogEntry };
  actionLabel: "add" | "remove";
  onAction: (model: LlmModel) => void;
  onDefault?: (model: LlmModel | null) => void;
  editable: boolean;
  actionDisabled?: boolean;
  defaultDisabled?: boolean;
  billingLocked?: boolean;
}) {
  const entry = row.entry;
  const isDefault = "isDefault" in row ? row.isDefault : false;

  if (!editable) {
    return (
      <div className="flex min-h-10 items-center gap-2 py-2.5">
        <ModelLogo
          model={entry.id}
          size={16}
          className="size-4 shrink-0 opacity-60"
        />
        <span className="text-sm font-medium text-muted-foreground">
          {entry.label}
        </span>
        {billingLocked ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Lock
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-label="Locked"
              />
            </TooltipTrigger>
            <TooltipContent>
              Needs a plan, credits, or an API key.
            </TooltipContent>
          </Tooltip>
        ) : null}
        {isDefault && (
          <span className="ml-auto text-xs text-muted-foreground">
            default
          </span>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-10 items-center gap-2 py-2.5">
      <ModelLogo model={entry.id} size={16} className="size-4 shrink-0" />
      <span className="text-sm font-medium">{entry.label}</span>
      {billingLocked ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Lock
              className="size-3.5 shrink-0 text-muted-foreground"
              aria-label="Locked"
            />
          </TooltipTrigger>
          <TooltipContent>
            Needs a plan, credits, or an API key.
          </TooltipContent>
        </Tooltip>
      ) : null}
      <div className="ml-auto flex items-center gap-1.5">
        {onDefault && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={defaultDisabled ?? actionDisabled}
            onClick={() => onDefault(isDefault ? null : entry.id)}
            aria-label={
              isDefault
                ? `Clear ${entry.label} as default`
                : `Set ${entry.label} as default`
            }
          >
            <Star
              className={cn(
                "size-3.5",
                isDefault && "fill-current text-amber-500",
              )}
            />
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={actionDisabled}
          onClick={() => onAction(entry.id)}
        >
          {actionLabel}
        </Button>
      </div>
    </div>
  );
}

export default function OrganizationModelsPage() {
  const data = useLoaderData<typeof loader>();
  const fetcher = useFetcher<ActionResponse>();
  const navigate = useNavigate();
  const isSubmitting = fetcher.state !== "idle";
  const pendingSource: Source | null =
    fetcher.formData?.get("intent") === "setUseOrgDefaults"
      ? fetcher.formData.get("useOrgDefaults") === "true"
        ? "default"
        : "custom"
      : fetcher.formData?.get("intent") === "setUsePlatformDefaults"
        ? fetcher.formData.get("usePlatformDefaults") === "true"
          ? "default"
          : "custom"
        : null;
  const derivedSource: Source =
    data.scope === "ws"
      ? data.useOrgDefaults
        ? "default"
        : "custom"
      : data.config.usePlatformDefaults
        ? "default"
        : "custom";
  const source = pendingSource ?? derivedSource;
  const editable = source === "custom";
  const editingCustomList = data.config.usePlatformDefaults === false;
  const hasOrgDefault = data.config.inPicker.some(({ entry }) => entry.id === data.orgDefault);
  const orgResolvedDataAvailable = data.useOrgDefaults;
  const sourceDescription =
    data.scope === "org"
      ? source === "default"
        ? "Kept up to date by camelAI. New models appear automatically and retired models are removed."
        : "You manage this list. New models won't be added automatically."
      : source === "custom"
        ? "This workspace has its own list. Organization-wide model policies still apply."
        : orgResolvedDataAvailable
          ? data.config.usePlatformDefaults
            ? "This workspace follows your org's setting, which is currently camelAI's default lineup."
            : "This workspace follows your org's setting, which is currently a custom list."
          : "This workspace follows your org's setting.";
  // Intentional: the top-level workspace switcher is only useful when admins
  // can choose between multiple workspaces. Single-workspace orgs can still
  // access workspace override controls directly via scope=ws.
  const workspaceSelectorVisible = data.workspaces.length > 1;
  const workspaceControlsVisible =
    workspaceSelectorVisible || data.scope === "ws";
  const billingLockedModelIds = new Set(
    data.showLockedModels ? (data.billingLockedModelIds ?? []) : [],
  );
  const isPastDue = data.billingStatus === "past_due";
  const lockedBannerEntries = (() => {
    const entries = data.billingLockedModelIds
      .map((id) => MODEL_CATALOG[id])
      .filter((entry): entry is ModelCatalogEntry => Boolean(entry))
      .sort(compareModelCatalogEntries);
    const picks: ModelCatalogEntry[] = [];
    const seenLogos = new Set<string>();
    for (const entry of entries) {
      if (seenLogos.has(entry.providerLogo)) continue;
      seenLogos.add(entry.providerLogo);
      picks.push(entry);
      if (picks.length === 3) break;
    }
    for (const entry of entries) {
      if (picks.length === 3) break;
      if (!picks.includes(entry)) picks.push(entry);
    }
    return picks;
  })();

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return;
    if (fetcher.data.error) {
      toast.error(fetcher.data.error);
    } else if (fetcher.data.message) {
      toast.success(fetcher.data.message);
    }
  }, [fetcher.data, fetcher.state]);

  function submitForm(fields: Record<string, string>) {
    fetcher.submit({
      ...fields,
      scopeOrgId: data.orgId,
      ...(data.selectedWorkspaceId ? { workspaceId: data.selectedWorkspaceId } : {}),
    }, {
      method: "post",
      action: `?scope=${data.scope}`,
    });
  }

  function submit(intent: string, model?: LlmModel | null) {
    submitForm({
      intent,
      ...(model !== undefined ? { model: model ?? "" } : {}),
    });
  }

  function submitSource(next: Source) {
    if (data.scope === "ws") {
      submitForm({
        intent: "setUseOrgDefaults",
        useOrgDefaults: String(next === "default"),
      });
      return;
    }
    submitForm({
      intent: "setUsePlatformDefaults",
      usePlatformDefaults: String(next === "default"),
    });
  }

  function navigateScope(value: string) {
    if (!value) return;
    if (value === "org") {
      navigate("/settings/organization/models");
      return;
    }
    navigate(`/settings/organization/models?scope=ws&modelWorkspaceId=${encodeURIComponent(value)}`);
  }

  return (
    <div className="space-y-6">
      <SettingsHeader
        title="Models"
        description="Choose which models appear in your team's picker."
      />

      {data.scope === "org" && (
        <section className="space-y-3" aria-label="Organization model policy">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="text-sm font-medium" htmlFor="org-chat-default">New chats across workspaces</label>
            <Select
              value={data.orgDefault ?? "inherit"}
              disabled={isSubmitting}
              onValueChange={(value) => submit("setOrgDefault", isLlmModel(value) ? value : null)}
            >
              <SelectTrigger id="org-chat-default" className="w-56"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="inherit">Use picker defaults</SelectItem>
                {data.orgDefault && !hasOrgDefault && (
                  <SelectItem value={data.orgDefault} disabled>{modelLabel(data.orgDefault)} (unavailable)</SelectItem>
                )}
                {data.config.inPicker.map(({ entry }) => (
                  <SelectItem key={entry.id} value={entry.id} disabled={billingLockedModelIds.has(entry.id)}>
                    {entry.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <p className="text-sm text-muted-foreground">
            This choice takes priority wherever the workspace picker includes the model. Existing chats keep their model.
          </p>
          {data.billingAccessMode !== "selfhost" && (
            <div className="flex items-center justify-between gap-4">
              <label htmlFor="org-camel-code" className="text-sm font-medium">Allow camelCode across workspaces</label>
              <Switch
                id="org-camel-code"
                checked={data.allowCamelCode !== false}
                disabled={isSubmitting}
                onCheckedChange={(allow) => submitForm({ intent: "setAllowCamelCode", allowCamelCode: String(allow) })}
              />
            </div>
          )}
          {data.allowCamelCode === false && data.billingAccessMode !== "selfhost" && (
            <p className="text-sm text-muted-foreground">
              camelCode is disabled, including automatic credit fallback. Chats using it need a different model to continue.
            </p>
          )}
        </section>
      )}

      {data.showLockedModels && data.billingLockedModelIds.length > 0 ? (
        <div className="space-y-2 rounded-lg border p-4">
          <div className="flex items-center gap-2">
            <div className="flex shrink-0 -space-x-1.5">
              {lockedBannerEntries.map((entry) => (
                <span
                  key={entry.id}
                  className="flex rounded-md bg-background ring-2 ring-background"
                >
                  <span className="flex size-6 items-center justify-center rounded-md bg-muted/50">
                    <ModelLogo model={entry.id} size={14} className="size-3.5" />
                  </span>
                </span>
              ))}
            </div>
            <p className="text-sm font-medium">
              {isPastDue ? "Payment is past due" : "Premium models are locked"}
            </p>
          </div>
          <p className="text-sm text-muted-foreground">
            {isPastDue
              ? "Fix payment in Billing to restore premium models."
              : "Your org is on the free camelCode model. Unlock premium models with a plan, credits, or an API key."}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" asChild>
              <Link to="/settings/organization/billing">
                {isPastDue ? "Fix payment" : "View plans"}
              </Link>
            </Button>
            <Button size="sm" variant="outline" asChild>
              <Link to="/settings/organization/ai-provider">Add API key</Link>
            </Button>
          </div>
        </div>
      ) : null}

      {workspaceControlsVisible && (
        <div className="space-y-4">
          {workspaceSelectorVisible && (
            <ToggleGroup
              type="single"
              variant="outline"
              value={
                data.scope === "org" ? "org" : data.selectedWorkspaceId ?? ""
              }
              onValueChange={navigateScope}
              className="flex-wrap justify-start"
            >
              <ToggleGroupItem value="org" className="rounded-full px-3">
                Org default
              </ToggleGroupItem>
              {data.workspaces.map((workspace) => (
                <ToggleGroupItem
                  key={workspace.id}
                  value={workspace.id}
                  className="gap-1.5 rounded-full px-3"
                >
                  <Avatar size="xs" className="shrink-0">
                    <AvatarFallback
                      content={workspace.avatarContent}
                      style={{
                        backgroundColor: workspace.avatarColor,
                        color: getContrastTextColor(workspace.avatarColor),
                      }}
                    >
                      {workspace.avatarContent}
                    </AvatarFallback>
                  </Avatar>
                  <span className="max-w-36 truncate">{workspace.name}</span>
                  {workspace.hasCustomConfig && (
                    <>
                      <span
                        aria-hidden
                        className="size-1.5 rounded-full bg-muted-foreground/50"
                      />
                      <span className="sr-only">has custom list</span>
                    </>
                  )}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          )}
        </div>
      )}

      <div className="space-y-2">
        <Tabs
          value={source}
          onValueChange={(value) => submitSource(value as Source)}
          activationMode="manual"
        >
          <TabsList>
            {SOURCE_SEGMENTS[data.scope].map((segment) => (
              <TabsTrigger
                key={segment.value}
                value={segment.value}
                disabled={isSubmitting}
                className="px-3"
              >
                {segment.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <p className="text-sm text-muted-foreground">{sourceDescription}</p>
      </div>

      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-medium">
            {editable ? "In your picker" : "In the picker"}
          </h2>
          <span className="text-sm text-muted-foreground">
            {data.config.capacity.used} of {data.config.capacity.max}
          </span>
        </div>
        {data.config.inPicker.length === 0 ? (
          <p className="py-2 text-sm text-muted-foreground">
            {editable
              ? "No models in the picker. Add at least one below for your team to chat."
              : "No models in the picker."}
          </p>
        ) : (
          <div className="divide-y divide-border/60">
            {data.config.inPicker.map((row) => (
              <ModelSettingsRow
                key={row.entry.id}
                row={row}
                actionLabel="remove"
                onAction={(model) => submit("removeModel", model)}
                onDefault={(model) => submit("setDefault", model)}
                editable={editable}
                billingLocked={billingLockedModelIds.has(row.entry.id)}
                actionDisabled={isSubmitting}
                defaultDisabled={isSubmitting || !editingCustomList || hasOrgDefault}
              />
            ))}
          </div>
        )}
        {!editable && data.config.inPicker.length > 0 && (
          <p className="text-sm text-muted-foreground">
            Switch to a custom list to edit which models appear.
          </p>
        )}
      </section>

      {editable && editingCustomList && (
        <>
          <Separator />

          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-medium">Additional models</h2>
              <span className="text-sm text-muted-foreground">
                {data.config.additional.length} available
              </span>
            </div>
            {data.config.additional.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">
                Models you remove will show up here.
              </p>
            ) : (
              <div className="divide-y divide-border/60">
                {data.config.additional.map((entry) => (
                  <ModelSettingsRow
                    key={entry.id}
                    row={{ entry }}
                    actionLabel="add"
                    onAction={(model) => submit("addModel", model)}
                    editable
                    billingLocked={billingLockedModelIds.has(entry.id)}
                    actionDisabled={isSubmitting}
                  />
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {data.showLockedModels && data.hiddenLockedModels.length > 0 ? (
        <>
          <Separator />

          <section className="space-y-2">
            <div className="flex items-center justify-between gap-4">
              <h2 className="text-sm font-medium">Locked models</h2>
              <Button size="sm" variant="outline" asChild>
                <Link to="/settings/organization/billing">View plans</Link>
              </Button>
            </div>
            <p className="text-sm text-muted-foreground">
              Not available with your current setup. Unlock with a camelAI
              plan, credits, or a different API key.
            </p>
            <div className="divide-y divide-border/60">
              {data.hiddenLockedModels.map((entry) => (
                <div
                  key={entry.id}
                  className="flex min-h-10 items-center gap-2 py-2.5"
                >
                  <ModelLogo
                    model={entry.id}
                    size={16}
                    className="size-4 shrink-0 opacity-60"
                  />
                  <span className="text-sm font-medium text-muted-foreground">
                    {entry.label}
                  </span>
                  <Lock
                    className="ml-auto size-3.5 text-muted-foreground"
                    aria-label="Locked"
                  />
                </div>
              ))}
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}
