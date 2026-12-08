import { doCap } from './test-helpers';
import { describe, expect, it } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import {
  archiveWorkspace as prodArchiveWorkspace,
  deleteWorkspaceIntegrationRecord,
  setWorkspaceAccess as prodSetWorkspaceAccess,
  updateInvitationWorkspaceAccess,
  type AuthEnv,
} from "../../../src/lib/auth-do";
import {
  acceptInvitation,
  createInvitation,
  createOrg as createBaseOrg,
  createUser,
  createWorkspaceIntegration,
  getOrgMembers,
  getUserOrgs,
  getWorkspaceAccess,
  getWorkspaceIntegrations,
  listOrgWorkspaces,
  setWorkspaceAccess,
  type TestEnv,
} from "./test-helpers";

const testEmail = () =>
  `sec-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;

async function createOrg(
  testEnv: TestEnv,
  name: string,
  createdBy: string,
) {
  const result = await createBaseOrg(testEnv, name, createdBy);
  const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(result.org.id));
  await orgStub.updateBillingState({
    billing_status: "enterprise",
    billing_plan: "enterprise",
  },
  await doCap("OrgDO.updateBillingState"),);
  return result;
}

describe("Cross-org workspace authorization regressions", () => {
  const testEnv = env as unknown as TestEnv;
  const authEnv = testEnv as unknown as AuthEnv;

  it("blocks an admin of Org A from changing workspace access in Org B", async () => {
    const victimEmail = testEmail();
    const attackerEmail = testEmail();
    const { userId: victimOwnerId } = await createUser(
      testEnv,
      victimEmail,
      "password",
      "Victim Owner",
    );
    const { userId: attackerId } = await createUser(
      testEnv,
      attackerEmail,
      "password",
      "Attacker",
    );

    const { org: victimOrg, defaultWorkspaceId: victimWsId } = await createOrg(
      testEnv,
      "Victim Org",
      victimOwnerId,
    );
    const { org: attackerOrg } = await createOrg(
      testEnv,
      "Attacker Personal Org",
      attackerId,
    );

    // Attacker is a restricted member of Victim Org (access = none)
    const { id: invId } = await createInvitation(
      testEnv,
      victimOrg.id,
      attackerEmail,
      "member",
      victimOwnerId,
    );
    await acceptInvitation(testEnv, victimOrg.id, invId, attackerId);
    await setWorkspaceAccess(testEnv, victimWsId, attackerId, "none", victimOwnerId);
    expect(await getWorkspaceAccess(testEnv, victimWsId, attackerId)).toBe("none");

    // Attacker tries to grant themselves full access to Victim Org's workspace using Attacker Org's admin session
    await expect(
      prodSetWorkspaceAccess(authEnv, victimWsId, attackerId, "full", attackerId, {
        expectedOrgId: attackerOrg.id,
        requireAdminActor: true,
      }),
    ).rejects.toThrow("Workspace does not belong to this organization");

    // Attacker tries to lock out Victim Org's owner
    await expect(
      prodSetWorkspaceAccess(
        authEnv,
        victimWsId,
        victimOwnerId,
        "none",
        attackerId,
        {
          expectedOrgId: attackerOrg.id,
          requireAdminActor: true,
        },
      ),
    ).rejects.toThrow("Workspace does not belong to this organization");

    // Verify neither access level changed
    expect(await getWorkspaceAccess(testEnv, victimWsId, attackerId)).toBe("none");
    expect(await getWorkspaceAccess(testEnv, victimWsId, victimOwnerId)).toBe("full");

    // Direct OrgDO call with requireAdminActor also rejects non-admin member
    const victimOrgStub = testEnv.ORG.get(testEnv.ORG.idFromName(victimOrg.id));
    await runInDurableObject(victimOrgStub, async (instance) => {
      await expect(
        instance.setWorkspaceAccess(victimWsId, attackerId, "full", attackerId, {
          expectedOrgId: victimOrg.id,
          requireAdminActor: true,
        },
        await doCap("OrgDO.setWorkspaceAccess"),),
      ).rejects.toThrow("Only organization admins can update workspace access");
    });

    // Rejects setting workspace access for a non-member of the org
    const { userId: outsiderId } = await createUser(
      testEnv,
      testEmail(),
      "password",
      "Outsider",
    );
    await runInDurableObject(victimOrgStub, async (instance) => {
      await expect(
        instance.setWorkspaceAccess(
          victimWsId,
          outsiderId,
          "full",
          victimOwnerId,
          {
            expectedOrgId: victimOrg.id,
            requireAdminActor: true,
          },
          await doCap("OrgDO.setWorkspaceAccess"),
        ),
      ).rejects.toThrow("User is not a member of this organization");
    });
  });

  it("blocks cross-org archiveWorkspace, deleteWorkspaceIntegrationRecord, and updateInvitationWorkspaceAccess", async () => {
    const { userId: victimOwnerId } = await createUser(
      testEnv,
      testEmail(),
      "password",
      "Victim Owner",
    );
    const { userId: attackerId } = await createUser(
      testEnv,
      testEmail(),
      "password",
      "Attacker",
    );

    const { org: victimOrg, defaultWorkspaceId: victimWsId } = await createOrg(
      testEnv,
      "Victim Org 2",
      victimOwnerId,
    );
    const { org: attackerOrg } = await createOrg(
      testEnv,
      "Attacker Org 2",
      attackerId,
    );

    const { id: integrationId } = await createWorkspaceIntegration(
      testEnv,
      victimWsId,
      victimOwnerId,
      {
        integration_type: "notion",
        name: "Victim Notion",
        config: {},
        credentials: { api_key: "secret" },
      },
    );
    const { id: attackerInviteId } = await createInvitation(
      testEnv,
      attackerOrg.id,
      testEmail(),
      "member",
      attackerId,
    );

    await expect(
      prodArchiveWorkspace(authEnv, victimWsId, attackerId, {
        expectedOrgId: attackerOrg.id,
      }),
    ).rejects.toThrow("Workspace does not belong to this organization");
    expect((await listOrgWorkspaces(testEnv, victimOrg.id)).map((w) => w.id)).toContain(
      victimWsId,
    );

    await expect(
      deleteWorkspaceIntegrationRecord(
        authEnv,
        victimWsId,
        integrationId,
        attackerId,
        { expectedOrgId: attackerOrg.id },
      ),
    ).rejects.toThrow("Workspace does not belong to this organization");
    expect(
      (await getWorkspaceIntegrations(testEnv, victimWsId)).some(
        (i) => i.id === integrationId,
      ),
    ).toBe(true);

    await expect(
      updateInvitationWorkspaceAccess(
        authEnv,
        attackerOrg.id,
        attackerInviteId,
        victimWsId,
        "none",
      ),
    ).rejects.toThrow("Workspace does not belong to this organization");
  });
});

describe("Owner demotion protection in OrgDO", () => {
  const testEnv = env as unknown as TestEnv;

  it("preserves owner role and workspace access when an existing owner accepts a member invitation", async () => {
    const ownerEmail = testEmail();
    const { userId: ownerId } = await createUser(
      testEnv,
      ownerEmail,
      "password",
      "Owner",
    );
    const { org, defaultWorkspaceId } = await createOrg(
      testEnv,
      "Owner Preserve Org",
      ownerId,
    );

    const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
    const invitation = await orgStub.createInvitation(
      ownerEmail,
      "member",
      ownerId,
      { [defaultWorkspaceId]: "none" },
      await doCap("OrgDO.createInvitation"),
    );

    const accepted = await acceptInvitation(
      testEnv,
      org.id,
      invitation.id,
      ownerId,
    );
    expect(accepted).toBe(true);

    const members = await getOrgMembers(testEnv, org.id);
    const ownerMember = members.find((m) => m.user.id === ownerId);
    expect(ownerMember?.role).toBe("owner");

    const userOrgs = await getUserOrgs(testEnv, ownerId);
    const userOrg = userOrgs.find((o) => o.org_id === org.id);
    expect(userOrg?.role).toBe("owner");

    expect(await getWorkspaceAccess(testEnv, defaultWorkspaceId, ownerId)).toBe(
      "full",
    );
  });

  it("preserves owner role when addMember is called for an existing owner with a lower role", async () => {
    const { userId: ownerId } = await createUser(
      testEnv,
      testEmail(),
      "password",
      "Owner",
    );
    const { org } = await createOrg(testEnv, "AddMember Owner Org", ownerId);
    const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));

    await orgStub.addMember(ownerId, "member", "enterprise-sso-jit", undefined, await doCap("OrgDO.addMember"));

    const member = await orgStub.getMember(ownerId);
    expect(member?.role).toBe("owner");
  });
});

describe("SlackTeamRegistryDO cross-org conflict protection", () => {
  it("rejects registering an already-connected Slack team to a different org or workspace", async () => {
    const teamId = `T_${crypto.randomUUID()}`;
    const registry = env.SLACK_TEAM_REGISTRY.get(
      env.SLACK_TEAM_REGISTRY.idFromName(teamId),
    );

    await registry.upsertInstallation({
      workspace_id: "ws_org_a",
      org_id: "org_a",
      integration_id: "int_a",
      team_id: teamId,
      bot_user_id: "B_A",
      updated_at: Date.now(),
    });

    await runInDurableObject(registry, (instance) => {
      expect(() =>
        instance.upsertInstallation({
          workspace_id: "ws_org_b",
          org_id: "org_b",
          integration_id: "int_b",
          team_id: teamId,
          bot_user_id: "B_B",
          updated_at: Date.now(),
        }),
      ).toThrow("already connected to another workspace");
    });

    // Reauth of the same org & workspace still succeeds
    await registry.upsertInstallation({
      workspace_id: "ws_org_a",
      org_id: "org_a",
      integration_id: "int_a",
      team_id: teamId,
      bot_user_id: "B_A_UPDATED",
      updated_at: Date.now(),
    });

    const records = await registry.listInstallations();
    expect(records).toHaveLength(1);
    expect(records[0]?.org_id).toBe("org_a");
    expect(records[0]?.bot_user_id).toBe("B_A_UPDATED");
  });

  it("removeInstallationsByIds prunes only matching stale IDs without overwriting concurrent live registrations", async () => {
    const teamId = `T_${crypto.randomUUID()}`;
    const registry = env.SLACK_TEAM_REGISTRY.get(
      env.SLACK_TEAM_REGISTRY.idFromName(teamId),
    );

    await registry.upsertInstallation({
      workspace_id: "ws_stale",
      org_id: "org_stale",
      integration_id: "int_stale",
      team_id: teamId,
      bot_user_id: "B_STALE",
      updated_at: Date.now() - 10_000,
    });

    // Callback A prunes stale and registers its live installation.
    await registry.removeInstallationsByIds(["int_stale"]);
    await registry.upsertInstallation({
      workspace_id: "ws_live",
      org_id: "org_live",
      integration_id: "int_live",
      team_id: teamId,
      bot_user_id: "B_LIVE",
      updated_at: Date.now(),
    });

    // Concurrent Callback B finishes its stale check using an older snapshot
    // and prunes the same stale ID — A's live registration must survive.
    await registry.removeInstallationsByIds(["int_stale", "", "nonexistent"]);

    const records = await registry.listInstallations();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      workspace_id: "ws_live",
      org_id: "org_live",
      integration_id: "int_live",
      team_id: teamId,
    });

    // Callback B's attempt to register must now be rejected.
    await runInDurableObject(registry, (instance) => {
      expect(() =>
        instance.upsertInstallation({
          workspace_id: "ws_attacker",
          org_id: "org_attacker",
          integration_id: "int_attacker",
          team_id: teamId,
          bot_user_id: "B_ATTACKER",
          updated_at: Date.now(),
        }),
      ).toThrow("already connected to another workspace");
    });
  });
});
