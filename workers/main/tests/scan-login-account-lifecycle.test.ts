import { doCap } from './test-helpers';
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { acceptInvitation, createOrg } from "../../../src/lib/auth-do";
import type { AuthEnv } from "../../../src/lib/auth-helpers";
import {
  createScanLoginAccount,
  isScanLoginOrgEligible,
  listScanLoginAccounts,
  removeScanLoginAccount,
  scanLoginAccountEmail,
} from "../src/scan-login-account";

const authEnv = env as unknown as AuthEnv;

describe("scan login account lifecycle", () => {
  it("provisions one dedicated member, prevents promotion, and archives its scope on removal", async () => {
    const name = "Scan lifecycle";
    const first = await Promise.all([
      createScanLoginAccount(authEnv, name),
      createScanLoginAccount(authEnv, name),
    ]);
    const created = first.find((result) => "changed" in result && result.changed);
    if (!created || !("account" in created) || !created.account) {
      throw new Error("Scan account creation failed");
    }
    const account = created.account;
    expect(first).toEqual(expect.arrayContaining([
      { account, changed: true },
      { account, changed: false },
    ]));
    await expect(createScanLoginAccount(authEnv, "Another scanner")).resolves.toHaveProperty("error");
    await expect(listScanLoginAccounts(authEnv)).resolves.toEqual({
      accounts: [{ ...account, status: "active" }],
    });

    const user = authEnv.USER.get(authEnv.USER.idFromName(account.id));
    const org = authEnv.ORG.get(authEnv.ORG.idFromName(account.orgId));
    const email = scanLoginAccountEmail(account.id);
    expect(await user.getAuthBootstrap()).toMatchObject({
      profile: { id: account.id, email, is_superuser: false },
      orgs: [{ org_id: account.orgId, role: "member", last_workspace_id: account.workspaceId }],
    });
    await expect(user.hasPassword()).resolves.toBe(false);
    await expect(user.getOAuthProviders()).resolves.toEqual([]);
    await expect(authEnv.EMAIL_TO_USER.get(`email:${email}`)).resolves.toBeNull();
    // getMembers normally repairs a missing owner.
    expect(await org.getMembers()).toMatchObject([
      { user_id: account.id, role: "member", workspace_access_default: "none" },
    ]);
    await expect(org.getWorkspaceAccess(account.workspaceId, account.id)).resolves.toBe("full");
    await runInDurableObject(org, async (instance) => {
      await expect(instance.updateMemberRole(account.id, "admin", "admin-api", await doCap("OrgDO.updateMemberRole"))).rejects.toThrow(
        "Scan organizations only permit their designated member",
      );
      await expect(instance.adminTransferOwnership("admin-api", account.id, await doCap("OrgDO.adminTransferOwnership"))).rejects.toThrow(
        "Scan organizations only permit their designated member",
      );
    });
    await expect(createOrg(authEnv, "Outside scan scope", account.id)).rejects.toThrow(
      "Scan accounts cannot create organizations",
    );
    await expect(isScanLoginOrgEligible(authEnv, account)).resolves.toBe(true);

    const unrelated = await createOrg(authEnv, "Unrelated", crypto.randomUUID());
    const otherOrg = authEnv.ORG.get(authEnv.ORG.idFromName(unrelated.org.id));
    await runInDurableObject(otherOrg, async (instance) => {
      await expect(instance.addMember(account.id, "member", "admin-api", undefined, await doCap("OrgDO.addMember"))).rejects.toThrow(
        "Scan organizations only permit their designated member",
      );
      await expect(
        instance.provisionScanLoginOrganization({ ...account, orgId: unrelated.org.id }),
      ).rejects.toThrow("Scan organization provisioning conflict");
    });
    await otherOrg.updateBillingState({
      billing_status: "active",
      billing_plan: "team",
      billing_seat_count: 3,
    },
    await doCap("OrgDO.updateBillingState"),);
    const invite = await otherOrg.createInvitation(email, "admin", unrelated.org.created_by, undefined, await doCap("OrgDO.createInvitation"));
    await expect(
      acceptInvitation(authEnv, unrelated.org.id, invite.id, account.id),
    ).resolves.toBe(false);
    await expect(otherOrg.getMember(account.id)).resolves.toBeNull();

    const beforeRemoval = Date.now();
    await expect(removeScanLoginAccount(authEnv, name)).resolves.toEqual({ account, changed: true });
    await expect(removeScanLoginAccount(authEnv, name)).resolves.toEqual({ account: null, changed: false });
    await expect(listScanLoginAccounts(authEnv)).resolves.toEqual({ accounts: [] });
    const invalidatedAt = await user.getSessionInvalidatedAt();
    expect(invalidatedAt).toBeGreaterThan(beforeRemoval);
    await expect(user.getProfile()).resolves.toBeNull();
    await expect(user.getOrgs()).resolves.toEqual([]);
    await expect(isScanLoginOrgEligible(authEnv, account)).resolves.toBe(false);
    await expect(org.getInfo()).resolves.toMatchObject({ archived: true });
    await expect(org.getWorkspaceRecord(account.workspaceId)).resolves.toMatchObject({ archived: true });
    await expect(otherOrg.getInfo()).resolves.toMatchObject({ archived: false });
  });
});
