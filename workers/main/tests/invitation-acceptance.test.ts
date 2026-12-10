import { env, runInDurableObject } from "cloudflare:test";
import { assert, describe, expect, it, vi } from "vitest";
import { acceptInvitation, createInvitation, createInvitations, updateOrgMemberRole } from "../../../src/lib/auth-do";
import type { AuthEnv } from "../../../src/lib/auth-helpers";
import { createOrg, createUser, createWorkspace, type TestEnv } from "./test-helpers";

const testEnv = env as unknown as TestEnv;
const authEnv = env as unknown as AuthEnv;

async function invitationFixture(role: "admin" | "viewer" = "admin") {
  const owner = crypto.randomUUID();
  const { org: { id }, defaultWorkspaceId } = await createOrg(testEnv, "Invitations", owner);
  const org = testEnv.ORG.getByName(id);
  const allowed = await createWorkspace(testEnv, id, "Allowed", owner);
  const email = `invitee-${crypto.randomUUID()}@example.com`;
  const invite = await org.createInvitation(email, role, owner, { [defaultWorkspaceId]: "none" });
  return { orgId: id, org, owner, restricted: defaultWorkspaceId, allowed: allowed.id, email, invite };
}

async function verifiedInvitee(email: string, verified = true) {
  const userId = crypto.randomUUID();
  const user = testEnv.USER.getByName(userId);
  await user.createUser(userId, email, "password123", "Invitee");
  if (verified) await user.markEmailVerified();
  return userId;
}

describe("organization role helpers", () => {
  it("rejects single and bulk viewer invitations without persisting any", async () => {
    const owner = crypto.randomUUID();
    const { org } = await createOrg(testEnv, "Invitations", owner);
    const emails = ["first@example.com", "second@example.com"];
    const error = new Error("The viewer role isn't available yet.");

    await expect(createInvitation(authEnv, org.id, emails[0], "viewer", owner)).rejects.toThrow(error);
    await expect(createInvitations(authEnv, org.id, emails, "viewer", owner)).rejects.toThrow(error);
    expect(await testEnv.ORG.getByName(org.id).getInvitations()).toEqual([]);
  });

  it("rejects changing a member to viewer in both membership records", async () => {
    const owner = crypto.randomUUID();
    const { org, defaultWorkspaceId } = await createOrg(testEnv, "Roles", owner);
    const orgStub = testEnv.ORG.getByName(org.id);
    const userId = await verifiedInvitee("member@example.com");
    const user = testEnv.USER.getByName(userId);
    await orgStub.addMember(userId, "member", owner);
    await user.addOrg(org.id, "member", defaultWorkspaceId);

    await expect(updateOrgMemberRole(authEnv, org.id, userId, "viewer", owner))
      .rejects.toThrow(new Error("The viewer role isn't available yet."));
    expect(await orgStub.getMember(userId)).toMatchObject({ role: "member" });
    expect(await user.getOrgRole(org.id)).toBe("member");
  });
});

describe("invitation acceptance", () => {
  it("rejects a pre-existing viewer invitation without consuming it or linking the invitee", async () => {
    const { org, orgId, email, invite } = await invitationFixture("viewer");
    const userId = await verifiedInvitee(email);
    const rejection = await acceptInvitation(
      new Request("https://camelai.test"), authEnv, { user_id: userId, org_id: orgId }, orgId, invite.id,
    ).then(() => undefined, (error: unknown) => error);

    assert.instanceOf(rejection, Response);
    expect(rejection.status).toBe(400);
    await expect(rejection.json()).resolves.toEqual({ error: "The viewer role isn't available yet." });
    expect(await org.getInvitation(invite.id)).toEqual(invite);
    expect(await org.getMember(userId)).toBeNull();
    expect(await testEnv.USER.getByName(userId).hasOrg(orgId)).toBe(false);
  });

  it("still lets an existing member accept a pre-existing viewer invitation and keep their role", async () => {
    const { org, orgId, owner, email, invite } = await invitationFixture("viewer");
    const userId = await verifiedInvitee(email);
    await org.addMember(userId, "member", owner);
    await expect(acceptInvitation(
      new Request("https://camelai.test"), authEnv, { user_id: userId, org_id: orgId }, orgId, invite.id,
    )).resolves.toMatchObject({ workspaceId: expect.any(String) });
    expect(await org.getMember(userId)).toMatchObject({ role: "member" });
    expect(await org.getInvitation(invite.id)).toBeNull();
  });

  it("commits workspace restrictions, removes stale grants, and consumes the invitation together", async () => {
    const { org, owner, restricted, allowed, email, invite } = await invitationFixture();
    const userId = crypto.randomUUID();
    await runInDurableObject(org, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO workspace_memberships (workspace_id, user_id, access_level, granted_by, granted_at) VALUES (?, ?, 'none', ?, ?)",
        allowed, userId, owner, Date.now(),
      );
    });

    expect(await org.acceptInvitationAtomic(invite.id, userId, email)).toMatchObject({ addedMember: true, role: "admin" });
    expect(await org.getWorkspaceAccess(restricted, userId)).toBe("none");
    expect(await org.getWorkspaceAccess(allowed, userId)).toBe("full");
    expect(await org.getInvitation(invite.id)).toBeNull();
  });

  it("serves the old invitation shape with the committed role and restrictions", async () => {
    const { org, owner, restricted, allowed, invite, email } = await invitationFixture();
    const userId = await verifiedInvitee(email);
    expect(await org.acceptInvitation(invite.id, userId)).toEqual(invite);
    expect(await org.getInvitation(invite.id)).toBeNull();
    expect(await org.getWorkspaceAccess(restricted, userId)).toBe("none");
    expect(await org.getWorkspaceAccess(allowed, userId)).toBe("full");
    const lowerRole = await org.createInvitation(email, "member", owner);
    expect(await org.acceptInvitation(lowerRole.id, userId)).toEqual({ ...lowerRole, role: "admin" });
    expect(await org.getWorkspaceAccess(restricted, userId)).toBe("none");
  });

  it("refuses compatibility acceptance for an unverified or different account", async () => {
    const { org, invite, email } = await invitationFixture();
    expect(await org.acceptInvitation(invite.id, await verifiedInvitee(email, false))).toBeNull();
    expect(await org.acceptInvitation(invite.id, await verifiedInvitee(`other-${email}`))).toBeNull();
    expect(await org.getInvitation(invite.id)).toEqual(invite);
  });

  it("rolls back compatibility acceptance if a restriction cannot be stored", async () => {
    const { org, invite, email } = await invitationFixture();
    const userId = await verifiedInvitee(email);
    await runInDurableObject(org, (_instance, state) => {
      state.storage.sql.exec(`CREATE TRIGGER reject_restriction BEFORE INSERT ON workspace_memberships
        WHEN NEW.access_level = 'none' BEGIN SELECT RAISE(ABORT, 'restriction failed'); END`);
    });
    // Catch the injected SQLite error within the DO so it does not escape through workerd RPC.
    const failure = await runInDurableObject(org, async instance => {
      try {
        await instance.acceptInvitation(invite.id, userId);
        return null;
      } catch (error) {
        return String(error);
      }
    });
    expect(failure).toContain("restriction failed");
    expect(await org.getMember(userId)).toBeNull();
    expect(await org.getInvitation(invite.id)).toEqual(invite);
  });

  it("upgrades an existing member's role and preserves their workspace access", async () => {
    const { org, owner, restricted, allowed, email, invite } = await invitationFixture();
    const userId = crypto.randomUUID();
    await org.addMember(userId, "member", owner);
    await org.setWorkspaceAccess(allowed, userId, "none", owner);

    expect(await org.acceptInvitationAtomic(invite.id, userId, email)).toMatchObject({ addedMember: false, role: "admin" });
    expect(await org.getMember(userId)).toMatchObject({ role: "admin" });
    expect(await org.getWorkspaceAccess(restricted, userId)).toBe("full");
    expect(await org.getWorkspaceAccess(allowed, userId)).toBe("none");
  });

  it("refuses a different email inside OrgDO and leaves the invitation available", async () => {
    const { org, invite } = await invitationFixture();
    const userId = crypto.randomUUID();
    expect(await org.acceptInvitationAtomic(invite.id, userId, "different@example.com")).toBeNull();
    expect(await org.getMember(userId)).toBeNull();
    expect(await org.getInvitation(invite.id)).toMatchObject({ id: invite.id });
  });

  it("requires the invited user's verified profile in the shared acceptance path", async () => {
    const { org, orgId, allowed, email, invite } = await invitationFixture();
    const { userId } = await createUser(testEnv, email, "password", "Invitee");
    const other = await createUser(testEnv, "other@example.com", "password", "Other");
    await testEnv.USER.getByName(other.userId).markEmailVerified();
    const accept = (id: string) => acceptInvitation(
      new Request("https://camelai.test"), testEnv as unknown as AuthEnv,
      { user_id: id, org_id: orgId, user_email: email }, orgId, invite.id,
    );

    expect(await accept(other.userId)).toBeNull();
    expect(await accept(userId)).toBeNull();
    expect(await org.getInvitation(invite.id)).toMatchObject({ id: invite.id });
    expect(await testEnv.USER.getByName(userId).hasOrg(orgId)).toBe(false);
    await testEnv.USER.getByName(userId).markEmailVerified();
    expect(await accept(userId)).toEqual({ workspaceId: allowed });
  });

  it("finishes linking the user when the legacy workspace copy fails", async () => {
    const { org, orgId, allowed, restricted, email, invite } = await invitationFixture();
    const { userId } = await createUser(testEnv, email, "password", "Invitee");
    const user = testEnv.USER.getByName(userId);
    await user.markEmailVerified();
    const setMemberAccess = vi.fn().mockRejectedValue(new Error("WorkspaceDO unavailable"));
    const authEnv = {
      ...testEnv, WORKSPACE: { idFromName: (id: string) => id, get: () => ({ setMemberAccess }) },
    } as unknown as AuthEnv;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await acceptInvitation(new Request("https://camelai.test"), authEnv,
        { user_id: userId, org_id: orgId }, orgId, invite.id);
      expect(result).toEqual({ workspaceId: allowed });
      expect(await user.hasOrg(orgId)).toBe(true);
      expect(await org.getWorkspaceAccess(restricted, userId)).toBe("none");
      expect(setMemberAccess).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ workspaceId: restricted, userId }));
    } finally {
      log.mockRestore();
    }
  });
});
