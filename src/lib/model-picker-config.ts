import type {
  LlmModel,
  ModelPickerModelConfig,
  OrgModelPolicy,
  OrgModelPickerConfig,
  WorkspaceModelPickerConfig,
} from "../types";
import {
  CAMEL_CODE_LLM_MODEL,
  resolveStoredLlmModel,
} from "./llm-provider-config";

export interface EffectiveModelPickerConfig extends OrgModelPickerConfig {
  source: "org" | "workspace";
  /** Restored if the org preference is listed but unavailable on this key. */
  pickerDefault?: LlmModel | null;
}

export interface ModelIdEntry {
  id: LlmModel;
}

function parseMaybeJson(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function normalizeModelRows(raw: unknown): ModelPickerModelConfig[] {
  if (!Array.isArray(raw)) return [];

  const now = Date.now();
  const seen = new Set<LlmModel>();
  const rows: ModelPickerModelConfig[] = [];

  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = resolveStoredLlmModel(record.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const addedAt =
      typeof record.added_at === "number" && Number.isFinite(record.added_at)
        ? record.added_at
        : now;
    rows.push({ id, added_at: addedAt });
  }

  return rows;
}

function normalizeDefaultModel(raw: unknown): LlmModel | null {
  return resolveStoredLlmModel(raw);
}

// Org-only fields are separate from the custom list retained while following
// platform defaults. A workspace row, including a stale one, cannot grant access.
function parseOrgPolicy(raw: unknown): OrgModelPolicy | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const policy: OrgModelPolicy = {};
  if (record.allow_camel_code === false) policy.allow_camel_code = false;
  const model = normalizeDefaultModel(record.default_model);
  if (model && !(model === CAMEL_CODE_LLM_MODEL && policy.allow_camel_code === false)) {
    policy.default_model = model;
  }
  return Object.keys(policy).length ? policy : undefined;
}

export function defaultOrgModelPickerConfig(..._unused: unknown[]): OrgModelPickerConfig {
  return {
    use_platform_defaults: true,
    default_model: null,
    models: [],
  };
}

export function defaultWorkspaceModelPickerConfig(): WorkspaceModelPickerConfig {
  return {
    use_org_defaults: true,
    use_platform_defaults: true,
    models: [],
    default_model: null,
  };
}

export function parseOrgModelPickerConfig(
  raw: unknown,
  _orgProvider?: unknown,
  _options?: unknown,
): OrgModelPickerConfig {
  const parsed = parseMaybeJson(raw);
  if (!parsed || typeof parsed !== "object") {
    return defaultOrgModelPickerConfig();
  }

  const record = parsed as Record<string, unknown>;
  const policy = parseOrgPolicy(record.policy);
  const policyFields = policy ? { policy } : {};
  if (typeof record.use_platform_defaults !== "boolean") {
    return { ...defaultOrgModelPickerConfig(), ...policyFields };
  }
  if (!Array.isArray(record.models)) {
    return { ...defaultOrgModelPickerConfig(), ...policyFields };
  }

  const usePlatformDefaults = record.use_platform_defaults !== false;
  const models = normalizeModelRows(record.models);
  return {
    ...policyFields,
    use_platform_defaults: usePlatformDefaults,
    models,
    default_model: normalizeDefaultModel(record.default_model),
  };
}

export function parseWorkspaceModelPickerConfig(
  raw: unknown,
): WorkspaceModelPickerConfig {
  const parsed = parseMaybeJson(raw);
  if (!parsed || typeof parsed !== "object") {
    return defaultWorkspaceModelPickerConfig();
  }

  const record = parsed as Record<string, unknown>;
  if (typeof record.use_platform_defaults !== "boolean") {
    return {
      ...defaultWorkspaceModelPickerConfig(),
      use_org_defaults: record.use_org_defaults !== false,
    };
  }
  const usePlatformDefaults = record.use_platform_defaults !== false;
  const models = normalizeModelRows(record.models);
  return {
    use_org_defaults: record.use_org_defaults !== false,
    use_platform_defaults: usePlatformDefaults,
    models,
    default_model: normalizeDefaultModel(record.default_model),
  };
}

export function resolveEffectivePickerConfig(
  org: OrgModelPickerConfig,
  workspace: WorkspaceModelPickerConfig | null | undefined,
): EffectiveModelPickerConfig {
  const useWorkspace = workspace?.use_org_defaults === false;
  const list = useWorkspace ? workspace : org;
  const allowCamelCode = org.policy?.allow_camel_code !== false;
  const models = allowCamelCode ? list.models : list.models.filter(({ id }) => id !== CAMEL_CODE_LLM_MODEL);
  const allowed = (id?: LlmModel | null) =>
    id && (allowCamelCode || id !== CAMEL_CODE_LLM_MODEL) ? id : null;
  const pickerDefault = list.use_platform_defaults ? null : allowed(list.default_model);
  const orgDefault = allowed(org.policy?.default_model);
  // An organization preference never expands a frozen custom list.
  const useOrgDefault = orgDefault && (list.use_platform_defaults ||
    models.some(({ id }) => id === orgDefault || (orgDefault === "opus-5.6" && id === "opus-5.5")));
  return {
    ...(org.policy ? { policy: org.policy } : {}),
    ...(useOrgDefault ? { pickerDefault } : {}),
    use_platform_defaults: list.use_platform_defaults,
    models,
    default_model: useOrgDefault ? orgDefault : pickerDefault,
    source: useWorkspace ? "workspace" : "org",
  };
}

/** Keep the explicit Opus choice within the picker when a grant expires. */
export function compatiblePickerDefault(
  requested: LlmModel | null,
  visible: ReadonlySet<LlmModel>,
  pickerDefault?: LlmModel | null,
): LlmModel | null {
  if (requested === "opus-5.6" && !visible.has(requested) && visible.has("opus-5.5")) {
    return "opus-5.5";
  }
  if (requested && !visible.has(requested) && pickerDefault !== undefined) {
    return compatiblePickerDefault(pickerDefault, visible);
  }
  return requested;
}

export function resolveDefaultModelForChat(args: {
  effectiveDefaultModel: LlmModel | null;
  pickerDefault?: LlmModel | null;
  visibleCatalog: ReadonlyArray<ModelIdEntry>;
  recentModel?: LlmModel | null;
  fallbackModel?: LlmModel | null;
}): LlmModel | null {
  const visibleIds = new Set(args.visibleCatalog.map((entry) => entry.id));

  const preferred = compatiblePickerDefault(args.effectiveDefaultModel, visibleIds, args.pickerDefault);
  if (preferred && visibleIds.has(preferred)) return preferred;

  if (args.recentModel && visibleIds.has(args.recentModel)) {
    return args.recentModel;
  }

  if (args.fallbackModel && visibleIds.has(args.fallbackModel)) {
    return args.fallbackModel;
  }

  return args.visibleCatalog[0]?.id ?? null;
}
