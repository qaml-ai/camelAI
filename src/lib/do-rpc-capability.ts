/**
 * Capability tokens for sensitive Durable Object RPC methods.
 *
 * Any Worker in the Cloudflare account can bind to a Durable Object namespace
 * by class name and call every public method on it over RPC — TypeScript
 * `private` is not a runtime boundary. Methods that return key material,
 * encrypted credential blobs, or decrypted secrets therefore take a required
 * capability argument: HMAC-SHA256(DO_RPC_CAPABILITY_KEY, method). Only our
 * own Workers (main + dispatcher) hold DO_RPC_CAPABILITY_KEY, so a foreign
 * Worker bound to the namespace cannot mint one.
 *
 * DO_RPC_CAPABILITY_KEY must be independent of INTEGRATION_SECRET_KEY and every
 * INTEGRATION_KEYRING entry (never derived from them): the whole point is that a party that learned the
 * integration key still cannot read credentials over RPC. Both sides fail
 * closed when the key is missing.
 */

export interface DoRpcCapabilityEnv {
  DO_RPC_CAPABILITY_KEY?: string;
}

/** Every gated method. Adding a sensitive DO method means adding it here. */
export type DoRpcCapabilityMethod =
  | "OrgDO.getLlmProviderConfig"
  | "OrgDO.getOpenAiSubscription"
  | "OrgDO.getFreshOpenAiSubscription"
  | "OrgDO.getWorkspaceIntegrations"
  | "OrgDO.getWorkspaceIntegration"
  | "OrgDO.ensureFreshWorkspaceIntegration"
  | "OrgDO.getAppEnvVarsForDeploy"
  | "OrgDO.getAuthContextBootstrap"
  | "OrgDO.getProviderContext"
  | "OrgDO.getOnboardingWelcomeContext"
  // Integration key rotation backfill (integration-key-reseal.ts): rewrites
  // every sealed secret of the DO.
  | "OrgDO.resealIntegrationCredentials"
  | "WorkspaceDO.getIntegrations"
  | "WorkspaceDO.getIntegration"
  | "WorkspaceDO.resealLegacyIntegrations"
  // WorkerEntrypoint, not a DO, but any Worker in the account can service-bind
  // to it the same way; it returns decrypted integration secrets.
  | "DynamicServiceBroker.resolveLegacyIntegrationEnvVars"
  | "DynamicServiceBroker.isImportedObjectAbsent";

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
  env: DoRpcCapabilityEnv,
  method: DoRpcCapabilityMethod,
): Promise<DoRpcCapability> {
  return sign(capabilityKey(env, method), method);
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
  const expected = await sign(capabilityKey(env, method), method);
  if (typeof capability !== "string" || !constantTimeEqual(capability, expected)) {
    console.error("[do-rpc-capability] rejected call without a valid capability", { method });
    throw new DoRpcCapabilityError(method, "missing or invalid capability");
  }
}
