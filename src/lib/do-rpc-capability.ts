/**
 * Capability tokens for sensitive Durable Object RPC methods.
 *
 * Any Worker in the Cloudflare account can bind to a Durable Object namespace
 * by class name and call every public method on it over RPC — TypeScript
 * `private` is not a runtime boundary. Methods that return key material,
 * encrypted credential blobs or decrypted secrets, and methods that write
 * credentials, membership, ownership, SSO, billing or the superuser flag,
 * therefore take a required capability argument:
 * HMAC-SHA256(DO_RPC_CAPABILITY_KEY, method). Only our
 * own Workers (main + dispatcher) hold DO_RPC_CAPABILITY_KEY, so a foreign
 * Worker bound to the namespace cannot mint one.
 *
 * DO_RPC_CAPABILITY_KEY must be independent of INTEGRATION_SECRET_KEY and every
 * INTEGRATION_KEYRING entry (never derived from them): the whole point is that a party that learned the
 * integration key still cannot read credentials over RPC. Both sides fail
 * closed when the key is missing.
 *
 * Loopback WorkerEntrypoints (created with ctx.exports) carry the capability
 * in ctx.props instead, checked on every prototype method by
 * gateEntrypointMethods: a foreign Worker can bind a named entrypoint with
 * props of its choosing.
 */

export interface DoRpcCapabilityEnv {
  DO_RPC_CAPABILITY_KEY?: string;
  /**
   * Unset: per-method default (see OBSERVE_WHEN_MISSING). "enforce": every
   * method rejects a missing capability — the contract step once the observe
   * logs show no missing capabilities from our own callers. There is no
   * global "observe": it would reopen the read gates.
   */
  DO_RPC_CAPABILITY_MISSING_MODE?: string;
}

/**
 * Every gated method. Adding a sensitive DO/entrypoint method means adding it
 * here; workers/main/tests/do-rpc-capability.test.ts fails when a DO grows a
 * public method that is neither gated here nor reviewed as safe to leave open.
 */
export const DO_RPC_CAPABILITY_METHODS = [
  "OrgDO.getLlmProviderConfig",
  "OrgDO.getOpenAiSubscription",
  "OrgDO.getFreshOpenAiSubscription",
  "OrgDO.getWorkspaceIntegrations",
  "OrgDO.getWorkspaceIntegration",
  "OrgDO.ensureFreshWorkspaceIntegration",
  "OrgDO.getAppEnvVarsForDeploy",
  "OrgDO.getAuthContextBootstrap",
  "OrgDO.getProviderContext",
  "OrgDO.getOnboardingWelcomeContext",
  // Integration key rotation backfill (integration-key-reseal.ts): rewrites
  // every sealed secret of the DO.
  "OrgDO.resealIntegrationCredentials",
  "WorkspaceDO.getIntegrations",
  "WorkspaceDO.getIntegration",
  "WorkspaceDO.resealLegacyIntegrations",
  // WorkerEntrypoint, not a DO, but any Worker in the account can service-bind
  // to it the same way; it returns decrypted integration secrets.
  "DynamicServiceBroker.resolveLegacyIntegrationEnvVars",
  // ---- Mutating / oracle methods. A foreign Worker calling these could take
  // over an account, escalate privileges, plant credentials or mint credit.
  // UserDO: password/OAuth/scan-login credentials and the superuser flag.
  "UserDO.verifyPassword",
  "UserDO.setPasswordResetNonce",
  "UserDO.createUser",
  "UserDO.createUserFromOAuth",
  "UserDO.createUserFromEnterpriseSso",
  "UserDO.linkOAuthProvider",
  "UserDO.updateProfile",
  "UserDO.provisionScanLoginAccount",
  "UserDO.storeScanLoginToken",
  "UserDO.hardDeleteUser",
  "UserDO.markEmailVerified",
  // OrgDO: SSO (config carries client_secret_encrypted; identity binding is login).
  "OrgDO.getSsoConfig",
  "OrgDO.setSsoConfig",
  "OrgDO.disableSsoConfig",
  "OrgDO.bindSsoIdentity",
  "OrgDO.claimSsoJitIdentity",
  "OrgDO.claimSsoInvitedIdentity",
  // OrgDO: model credentials.
  "OrgDO.setLlmProviderConfig",
  "OrgDO.deleteLlmProviderConfig",
  "OrgDO.setOpenAiSubscription",
  "OrgDO.deleteOpenAiSubscription",
  // OrgDO: connections and app secrets.
  "OrgDO.createWorkspaceIntegration",
  "OrgDO.createWorkspaceIntegrationDefinition",
  "OrgDO.updateWorkspaceIntegration",
  "OrgDO.deleteWorkspaceIntegration",
  "OrgDO.createIntegration",
  "OrgDO.updateIntegration",
  "OrgDO.deleteIntegration",
  "OrgDO.setAppEnvVars",
  "OrgDO.deleteAppEnvVar",
  // OrgDO: membership, roles, ownership, workspace access, invitations.
  "OrgDO.addMember",
  "OrgDO.removeMember",
  "OrgDO.updateMemberRole",
  "OrgDO.transferOwnership",
  "OrgDO.adminTransferOwnership",
  "OrgDO.setWorkspaceAccess",
  "OrgDO.createInvitation",
  "OrgDO.createInvitations",
  "OrgDO.acceptInvitation",
  // OrgDO: billing state and credit grants.
  "OrgDO.updateBillingState",
  "OrgDO.syncSubscriptionBillingState",
  "OrgDO.applyCreditCheckout",
  "OrgDO.applySubscriptionInvoiceGrant",
  "OrgDO.applyManualCreditGrant",
  "OrgDO.hardDeleteOrg",
  // OrgDO: usage pricing/limits (zero prices = free hosted usage) and app visibility.
  "OrgDO.setLlmUsagePricing",
  "OrgDO.setUsageLimits",
  "OrgDO.setUserLlmUsageLimits",
  "OrgDO.setWorkerScriptPublic",
  // WorkspaceDO: legacy integration writes and workspace ACL.
  "WorkspaceDO.createIntegration",
  "WorkspaceDO.updateIntegration",
  "WorkspaceDO.updateIntegrationAuthStatus",
  "WorkspaceDO.deleteIntegration",
  "WorkspaceDO.setMemberAccess",
  "WorkspaceDO.removeMember",
  // DynamicServiceBroker: the dispatcher passes tenant scope (orgId,
  // workspaceId, userId) as plain arguments. These callers live in another
  // Worker deployed separately (in either order), so a MISSING capability is
  // accepted and logged until DO_RPC_CAPABILITY_MISSING_MODE=enforce
  // (expand/contract).
  "DynamicServiceBroker.invoke",
  "DynamicServiceBroker.verifyAppAgentToolCall",
  // Loopback-only entrypoints (created by this Worker via ctx.exports), whose
  // props carry the capability. Without it, any Worker in the account could
  // service-bind them with its own props: the runtime binding runs the admin
  // API with no credential check and calls any binding; the DO binding calls
  // any Durable Object method. Every prototype method is gated
  // (gateEntrypointMethods).
  "AdminJsExecRuntimeBinding.props",
  "AdminJsExecDoBinding.props",
  // Agent tools for an arbitrary org/workspace/user taken from ctx.props.
  // Loopback-only, but three creators (agent MCP, file save, automations):
  // observe-when-missing until the logs confirm every creator sends it.
  "CodeModeToolsBinding.props",
] as const;

export type DoRpcCapabilityMethod = (typeof DO_RPC_CAPABILITY_METHODS)[number];

/**
 * Methods whose legitimate caller is a different Worker (the dispatcher), or
 * that have several creators. The two Workers deploy separately and the order
 * must not matter: until DO_RPC_CAPABILITY_MISSING_MODE=enforce, a call with
 * NO capability (undefined/null) is accepted and logged, so whichever side is
 * older keeps working; a present-but-wrong capability is always
 * rejected. Everything else is enforced from the first deploy because every
 * caller ships in the same Worker and commit.
 */
export const OBSERVE_WHEN_MISSING: ReadonlySet<DoRpcCapabilityMethod> = new Set<DoRpcCapabilityMethod>([
  "DynamicServiceBroker.invoke",
  "DynamicServiceBroker.verifyAppAgentToolCall",
  "CodeModeToolsBinding.props",
  // The dispatcher also reads it (validateWorkerSessionForOrg -> enterprise
  // SSO sessions on private apps), so an older dispatcher sends none.
  "OrgDO.getSsoConfig",
]);

/**
 * What a minting caller must hand to mintDoRpcCapability: the key is a
 * REQUIRED property, so building an env object without it (e.g. a hand-rolled
 * route-local AuthEnv) is a compile error instead of a runtime 500. Only the
 * observe-mode helper (mintDoRpcCapabilityIfConfigured) and the callee-side
 * assert accept an env that may lack it.
 */
export interface DoRpcCapabilityMintEnv {
  DO_RPC_CAPABILITY_KEY: string;
}

/** Opaque string passed as the capability argument of a gated method. */
export type DoRpcCapability = string & { readonly __doRpcCapability?: never };

const CONTEXT = "camelai-do-rpc-capability:v1:";

export class DoRpcCapabilityError extends Error {
  constructor(method: DoRpcCapabilityMethod, reason: string) {
    super(`DO RPC capability check failed for ${method}: ${reason}`);
    this.name = "DoRpcCapabilityError";
  }
}

function capabilityKey(env: DoRpcCapabilityEnv, method: DoRpcCapabilityMethod): string {
  const key = env.DO_RPC_CAPABILITY_KEY;
  if (typeof key !== "string" || key.length === 0) {
    throw new DoRpcCapabilityError(method, "DO_RPC_CAPABILITY_KEY is not configured");
  }
  return key;
}

async function sign(key: string, method: DoRpcCapabilityMethod): Promise<string> {
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(CONTEXT + method));
  let hex = "";
  for (const byte of new Uint8Array(mac)) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Mint the capability a caller passes to `method`. Throws when the key is unset. */
export async function mintDoRpcCapability(
  env: DoRpcCapabilityMintEnv,
  method: DoRpcCapabilityMethod,
): Promise<DoRpcCapability> {
  return sign(capabilityKey(env, method), method);
}

/**
 * For callers of OBSERVE_WHEN_MISSING methods only: mint when the key is
 * configured, otherwise send no capability so the callee's observe mode logs
 * the gap instead of this caller failing every request during the rollout.
 */
export async function mintDoRpcCapabilityIfConfigured(
  env: DoRpcCapabilityEnv,
  method: DoRpcCapabilityMethod,
): Promise<DoRpcCapability | undefined> {
  if (!OBSERVE_WHEN_MISSING.has(method)) {
    throw new DoRpcCapabilityError(method, "only observe-mode methods may omit a capability");
  }
  if (typeof env.DO_RPC_CAPABILITY_KEY !== "string" || env.DO_RPC_CAPABILITY_KEY.length === 0) {
    console.warn("[do-rpc-capability] DO_RPC_CAPABILITY_KEY unset; calling without a capability", { method });
    return undefined;
  }
  return sign(env.DO_RPC_CAPABILITY_KEY, method);
}

/**
 * Verify inside the Durable Object. Throws DoRpcCapabilityError (and logs the
 * method name, never the token) on a missing or wrong capability.
 */
export async function assertDoRpcCapability(
  env: DoRpcCapabilityEnv,
  method: DoRpcCapabilityMethod,
  capability: unknown,
): Promise<void> {
  if (
    capability == null &&
    OBSERVE_WHEN_MISSING.has(method) &&
    env.DO_RPC_CAPABILITY_MISSING_MODE !== "enforce"
  ) {
    // Expand step: log so the contract step can be verified (Workers
    // Observability: message "[do-rpc-capability] observe").
    console.warn("[do-rpc-capability] observe: accepted call without a capability", { method });
    return;
  }
  const expected = await sign(capabilityKey(env, method), method);
  if (typeof capability !== "string" || !constantTimeEqual(capability, expected)) {
    console.error("[do-rpc-capability] rejected call without a valid capability", { method });
    throw new DoRpcCapabilityError(method, "missing or invalid capability");
  }
}

/**
 * Gate EVERY prototype method of a WorkerEntrypoint class on a capability the
 * caller put in ctx.props. Used for loopback entrypoints our own Worker
 * creates with ctx.exports: ctx.props is trustworthy only against code that
 * cannot deploy to the account, and a foreign Worker CAN bind a named
 * entrypoint with props of its choosing. Wrapping the prototype (instead of
 * one check per method) means a newly added method is gated by default.
 */
export function gateEntrypointMethods(
  cls: { prototype: object },
  method: DoRpcCapabilityMethod,
): void {
  const proto = cls.prototype as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === "constructor") continue;
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (!descriptor || typeof descriptor.value !== "function") continue;
    const original = descriptor.value as (...args: unknown[]) => unknown;
    Object.defineProperty(proto, name, {
      ...descriptor,
      value: async function gatedEntrypointMethod(
        this: { env?: DoRpcCapabilityEnv; ctx?: { props?: { capability?: unknown } } },
        ...args: unknown[]
      ) {
        await assertDoRpcCapability(this?.env ?? {}, method, this?.ctx?.props?.capability);
        return original.apply(this, args);
      },
    });
  }
}
