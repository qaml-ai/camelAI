import { mintDoRpcCapability } from "../../../src/lib/do-rpc-capability";
import { isOrgBanned, isUserBanned } from "./ban-list";
import { getAppIndexDatabase } from "./app-index-db";
import type { DOEnv } from "./identity/env";

export interface ScanLoginAccount {
  id: string;
  name: string;
  orgId: string;
  workspaceId: string;
}

export const SCAN_LOGIN_REGISTRY_NAME = "scan-login-account-registry";
export const SCAN_LOGIN_USER_ID_PREFIX = "scan_";

const REGISTRY_KEY = "scanLoginAccount";
type AccountEnv = Pick<DOEnv, "ORG" | "USER" | "APP_DB" | "DO_RPC_CAPABILITY_KEY">;
type RegistryStorage = Pick<DurableObjectStorage, "kv">;
type RegistryState = {
  account: ScanLoginAccount;
  status: "provisioning" | "active" | "removing";
};

type AccountChange =
  | { account: ScanLoginAccount | null; changed: boolean }
  | { error: string };

export function scanLoginAccountEmail(id: string): string {
  return `${id}@scan-login.invalid`;
}

export function sameScanLoginAccount(
  stored: ScanLoginAccount | undefined,
  expected: ScanLoginAccount,
): boolean {
  return stored?.id === expected.id && stored.orgId === expected.orgId &&
    stored.workspaceId === expected.workspaceId;
}

function registry(env: AccountEnv) {
  return env.ORG.get(env.ORG.idFromName(SCAN_LOGIN_REGISTRY_NAME));
}

export function listScanLoginAccounts(env: AccountEnv) {
  return registry(env).listScanLoginAccounts();
}

export function createScanLoginAccount(env: AccountEnv, name: string) {
  return registry(env).changeScanLoginAccount("create", name);
}

export function removeScanLoginAccount(env: AccountEnv, name: string) {
  return registry(env).changeScanLoginAccount("remove", name);
}

export function readScanLoginAccountRegistry(storage: RegistryStorage) {
  const state = storage.kv.get<RegistryState>(REGISTRY_KEY);
  return { accounts: state ? [{ ...state.account, status: state.status }] : [] };
}

// Called only under the registry DO's concurrency gate. Persist the exact ids
// before cross-object writes so a retry resumes the same account and workspace.
export async function changeScanLoginAccountRegistry(
  storage: RegistryStorage,
  env: AccountEnv,
  action: "create" | "remove",
  inputName: string,
): Promise<AccountChange> {
  const name = inputName.trim();
  if (!name || name.length > 100 || /\p{Cc}/u.test(name)) {
    return { error: "Invalid scan account name" };
  }
  const existing = storage.kv.get<RegistryState>(REGISTRY_KEY);
  if (action === "remove") {
    if (!existing || existing.account.name !== name) {
      return { account: null, changed: false };
    }
    const { account } = existing;
    storage.kv.put(REGISTRY_KEY, { account, status: "removing" } satisfies RegistryState);
    await env.USER.get(env.USER.idFromName(account.id)).disableScanLoginAccount(account);
    await env.ORG.get(env.ORG.idFromName(account.orgId)).archiveScanLoginOrganization(account);
    await getAppIndexDatabase(env)?.applyAdminEvent({
      type: "user_delete",
      payload: { id: account.id },
    });
    storage.kv.delete(REGISTRY_KEY);
    return { account, changed: true };
  }
  if (existing?.status === "removing") {
    return { error: "A scan account removal is pending. Retry removal first." };
  }
  if (existing && existing.account.name !== name) {
    return { error: "Remove the existing scan account before creating another." };
  }
  if (existing?.status === "active") {
    return { account: existing.account, changed: false };
  }
  const account = existing?.account ?? {
    id: `${SCAN_LOGIN_USER_ID_PREFIX}${crypto.randomUUID()}`,
    name,
    orgId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
  };
  if (!existing) {
    storage.kv.put(REGISTRY_KEY, { account, status: "provisioning" } satisfies RegistryState);
  }
  await env.ORG.get(env.ORG.idFromName(account.orgId)).provisionScanLoginOrganization(account);
  await env.USER.get(env.USER.idFromName(account.id)).provisionScanLoginAccount(account, await mintDoRpcCapability(env, "UserDO.provisionScanLoginAccount"));
  storage.kv.put(REGISTRY_KEY, { account, status: "active" } satisfies RegistryState);
  return { account, changed: true };
}

export async function isScanLoginOrgEligible(
  env: Pick<DOEnv, "ORG" | "APP_KV">,
  account: ScanLoginAccount,
): Promise<boolean> {
  const slug = await env.ORG.get(env.ORG.idFromName(account.orgId)).getEligibleScanLoginOrgSlug(account);
  if (!slug) return false;
  const [userBan, orgBan] = await Promise.all([
    isUserBanned(env.APP_KV, { userId: account.id, email: scanLoginAccountEmail(account.id) }),
    isOrgBanned(env.APP_KV, { orgId: account.orgId, slug }),
  ]);
  return !userBan && !orgBan;
}
