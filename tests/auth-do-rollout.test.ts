import { describe, expect, it, vi } from "vitest";
import { acceptInvitation, completePasswordSignup } from "@/lib/auth-do";
import type { AuthEnv } from "@/lib/auth-helpers";

function namespace<T>(stub: T) {
  return { idFromName: String, get: () => stub };
}

function missing(name: string) {
  return new TypeError(`The RPC receiver does not implement the method "${name}".`);
}

describe("signup on a previous-version SignupDO", () => {
  const input = { email: " Member@Example.com ", password: "password", attemptId: "attempt", signupIp: null, name: null };
  function fixture(mapped: boolean) {
    const user = { verifyPassword: vi.fn().mockResolvedValue(true), getProfile: vi.fn().mockResolvedValue({ id: "user" }) };
    const signup = {
      completePasswordSignupV2: vi.fn().mockRejectedValue(missing("completePasswordSignupV2")),
      completePasswordSignup: vi.fn().mockResolvedValue({ status: "ready" }),
    };
    const env = { SIGNUP: namespace(signup), USER: namespace(user),
      EMAIL_TO_USER: { get: vi.fn().mockResolvedValue(mapped ? "user" : null) },
    };
    return { signup, user, env, run: () => completePasswordSignup(env as unknown as AuthEnv, input) };
  }

  it("authenticates the mapped user without calling legacy provisioning", async () => {
    const { run, env, signup, user } = fixture(true);
    expect(await run()).toEqual({ status: "completed", userId: "user", user: { id: "user" } });
    expect(user.verifyPassword).toHaveBeenCalledWith(input.password);
    expect(env.EMAIL_TO_USER.get).toHaveBeenCalledWith("email:member@example.com");
    user.verifyPassword.mockResolvedValue(false);
    expect(await run()).toEqual({ status: "exists" });
    expect(signup.completePasswordSignup).not.toHaveBeenCalled();
  });

  it("delegates only unmapped emails to the old RPC", async () => {
    const { run, signup } = fixture(false);
    expect(await run()).toEqual({ status: "ready" });
    expect(signup.completePasswordSignup).toHaveBeenCalledExactlyOnceWith({ ...input, email: "member@example.com" });
    signup.completePasswordSignupV2.mockRejectedValue(new Error("offline"));
    await expect(run()).rejects.toThrow("offline");
    expect(signup.completePasswordSignup).toHaveBeenCalledOnce();
  });
});

describe("acceptance on a previous-version OrgDO", () => {
  function fixture() {
    const invitation = { email: "member@example.com", role: "admin", workspace_access: { one: "none", two: "none", three: "full" } };
    const org = {
      getInfo: async () => ({ id: "org" }),
      getSsoConfig: async () => null,
      getInvitation: async () => invitation,
      acceptInvitationAtomic: vi.fn().mockRejectedValue(missing("acceptInvitationAtomic")),
      acceptInvitation: vi.fn().mockResolvedValue(invitation),
      getMember: vi.fn().mockResolvedValue(null),
      setWorkspaceAccess: vi.fn().mockResolvedValue(undefined),
      removeMember: vi.fn().mockResolvedValue(undefined),
      getWorkspaceInfos: async () => Object.keys(invitation.workspace_access).map(id => ({ id })),
      listUserWorkspaces: async () => [{ id: "three" }],
    };
    const user = {
      getProfile: async () => ({ email: invitation.email, email_verified_at: 1 }),
      ensureOrg: vi.fn().mockResolvedValue(true), updateOrgRole: vi.fn(), setOrphaned: vi.fn(),
    };
    const env = { ORG: namespace(org), USER: namespace(user), WORKSPACE: namespace({ setMemberAccess: vi.fn() }), APP_KV: { get: async () => null } };
    const run = () => acceptInvitation(new Request("https://camelai.test"), env as unknown as AuthEnv,
      { org_id: "org", user_id: "user" }, "org", "invitation");
    return { run, org, user };
  }

  it("reads prior membership, retries restrictions, then links the new member", async () => {
    const { run, org, user } = fixture();
    org.setWorkspaceAccess.mockRejectedValueOnce(new Error("retry"));
    user.ensureOrg.mockRejectedValueOnce(new Error("retry"));
    expect(await run()).toEqual({ workspaceId: "three" });
    expect(org.getMember).toHaveBeenCalledBefore(org.acceptInvitation);
    expect(org.acceptInvitation).toHaveBeenCalledBefore(org.setWorkspaceAccess);
    expect(org.setWorkspaceAccess.mock.calls).toEqual([
      ["one", "user", "none", "user"], ["one", "user", "none", "user"], ["two", "user", "none", "user"],
    ]);
    expect(user.ensureOrg).toHaveBeenCalledTimes(2);
    expect(user.setOrphaned).toHaveBeenCalledWith(false);
  });

  it("removes the new member and throws after the third restriction failure", async () => {
    const { run, org, user } = fixture();
    org.setWorkspaceAccess.mockRejectedValue(new Error("restriction failed"));
    org.removeMember.mockRejectedValueOnce(new Error("retry"));
    await expect(run()).rejects.toThrow("restriction failed");
    expect(org.setWorkspaceAccess).toHaveBeenCalledTimes(3);
    expect(org.removeMember.mock.calls).toEqual([["user", "user"], ["user", "user"]]);
    expect(user.ensureOrg).not.toHaveBeenCalled();
  });

  it("applies restrictions when the previous OrgDO committed but its reply was lost", async () => {
    const { run, org, user } = fixture();
    org.acceptInvitation.mockRejectedValue(new Error("Network connection lost."));
    org.getMember.mockResolvedValueOnce(null).mockResolvedValueOnce({ role: "admin" });
    await expect(run()).rejects.toThrow("Network connection lost.");
    expect(org.setWorkspaceAccess.mock.calls).toEqual([
      ["one", "user", "none", "user"], ["two", "user", "none", "user"],
    ]);
    expect(org.removeMember).not.toHaveBeenCalled();
    expect(user.ensureOrg).not.toHaveBeenCalled();
  });

  it("preserves an existing member's grants and updates their linked role", async () => {
    const { run, org, user } = fixture();
    org.getMember.mockResolvedValue({ role: "member" });
    user.ensureOrg.mockResolvedValue(false);
    await run();
    expect(org.setWorkspaceAccess).not.toHaveBeenCalled();
    expect(user.updateOrgRole).toHaveBeenCalledWith("org", "admin");
  });
});
