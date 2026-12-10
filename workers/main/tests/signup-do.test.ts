import { describe, expect, it } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import type { Env } from "../src/types";

const testEnv = env as unknown as Env;
const testEmail = (label: string) =>
  `signup-${label}-${crypto.randomUUID()}@example.com`;

function signupInput(email: string, attemptId = crypto.randomUUID()) {
  return {
    attemptId,
    email,
    password: "password123",
    name: "Signup User",
    signupIp: "203.0.113.10",
  };
}

function signupStub(email: string) {
  const normalizedEmail = email.toLowerCase();
  return testEnv.SIGNUP.get(testEnv.SIGNUP.idFromName(normalizedEmail));
}

describe("SignupDO", () => {
  it("creates one complete user, org, and workspace", async () => {
    const email = testEmail("complete");
    const result = await signupStub(email).completePasswordSignup(
      signupInput(email),
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;

    expect(await testEnv.EMAIL_TO_USER.get(`email:${email}`)).toBe(
      result.userId,
    );
    const userStub = testEnv.USER.get(testEnv.USER.idFromName(result.userId));
    expect(await userStub.getOrgs()).toEqual([
      expect.objectContaining({
        org_id: result.orgId,
        last_workspace_id: result.workspaceId,
      }),
    ]);
    const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(result.orgId));
    expect(await orgStub.getWorkspaces()).toEqual([
      expect.objectContaining({ id: result.workspaceId }),
    ]);
  });

  async function completedSignup(label: string) {
    const input = signupInput(testEmail(label));
    const stub = signupStub(input.email);
    const first = await stub.completePasswordSignup(input);
    if (first.status !== "ready") throw new Error("Expected a new signup");
    return {
      input, stub, first,
      user: testEnv.USER.getByName(first.userId),
      org: testEnv.ORG.getByName(first.orgId),
    };
  }

  it("replays the same attempt with the current profile", async () => {
    const { input, stub, first, user, org } = await completedSignup("retry");
    const updated = await user.updateProfile({ name: "Updated" });
    expect(await stub.completePasswordSignup(input)).toEqual({
      status: "completed", userId: first.userId, user: updated,
    });
    expect(await user.getOrgs()).toHaveLength(1);
    expect(await org.getWorkspaces()).toHaveLength(1);
  });

  it("preserves a transferred organization and a removed membership", async () => {
    const { input, stub, first, user, org } = await completedSignup("removed");
    const successor = crypto.randomUUID();
    await org.updateBillingState({ billing_plan: "enterprise", billing_status: "enterprise" });
    await org.addMember(successor, "admin", first.userId);
    await org.transferOwnership(first.userId, successor);
    await org.removeMember(first.userId, successor);
    await user.removeOrg(first.orgId);

    expect(await stub.completePasswordSignup(input)).toMatchObject({ status: "completed" });
    expect(await org.getMember(first.userId)).toBeNull();
    expect(await org.getMember(successor)).toMatchObject({ role: "owner" });
    expect(await user.hasOrg(first.orgId)).toBe(false);
  });

  it("preserves revoked default workspace access even without a visible KV mapping", async () => {
    const { input, stub, first, org } = await completedSignup("restricted");
    await org.setWorkspaceAccess(first.workspaceId, first.userId, "none", first.userId);
    await testEnv.EMAIL_TO_USER.delete(`email:${input.email}`);

    expect(await stub.completePasswordSignup(input)).toMatchObject({ status: "completed" });
    expect(await org.getWorkspaceAccess(first.workspaceId, first.userId)).toBe("none");
    expect(await testEnv.EMAIL_TO_USER.get(`email:${input.email}`)).toBeNull();
  });

  it("refuses a completed retry with the wrong password", async () => {
    const { input, stub } = await completedSignup("wrong-password");
    expect(await stub.completePasswordSignup({ ...input, password: "wrong" })).toEqual({ status: "exists" });
  });

  it.each(["admin", "removed"])("repairs a legacy signup according to its current membership (%s)", async role => {
    const { input, stub, first, org, user } = await completedSignup("legacy");
    await runInDurableObject(stub, (_instance, state) => {
      const record = state.storage.kv.get<Record<string, unknown>>("password_signup")!;
      delete record.completedAt;
      state.storage.kv.put("password_signup", record);
    });
    await org.setWorkspaceAccess(first.workspaceId, first.userId, "none", first.userId);
    const successor = crypto.randomUUID();
    await org.updateBillingState({ billing_plan: "enterprise", billing_status: "enterprise" });
    await org.addMember(successor, "admin", first.userId);
    await org.transferOwnership(first.userId, successor);
    if (role === "removed") await org.removeMember(first.userId, successor);
    await user.removeOrg(first.orgId);

    expect(await stub.completePasswordSignup({ ...input, password: "wrong" })).toEqual({ status: "exists" });
    expect(await user.hasOrg(first.orgId)).toBe(false);
    expect(await stub.completePasswordSignup(input)).toMatchObject({ status: "completed" });
    expect(await user.getOrgs()).toEqual(role === "removed" ? [] : [
      expect.objectContaining({ org_id: first.orgId, role: "admin", last_workspace_id: null }),
    ]);
    expect((await org.getMember(first.userId))?.role ?? null).toBe(role === "removed" ? null : "admin");
    expect(await org.getWorkspaceAccess(first.workspaceId, first.userId)).toBe("none");
    const state = await runInDurableObject(stub, (_instance, state) => state.storage.kv.get("password_signup"));
    expect(state).toMatchObject({ completedAt: expect.any(Number) });
  });

  it("finishes interrupted provisioning before marking the attempt complete", async () => {
    const input = signupInput(testEmail("unfinished"));
    const stub = signupStub(input.email);
    const record = {
      email: input.email, attemptId: input.attemptId, orgName: input.name,
      userId: crypto.randomUUID(), orgId: crypto.randomUUID(), workspaceId: crypto.randomUUID(),
    };
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.kv.put("password_signup", record);
    });
    const user = testEnv.USER.getByName(record.userId);
    await user.createUser(record.userId, input.email, input.password, input.name);

    expect(await stub.completePasswordSignup(input)).toMatchObject({
      status: "ready", userId: record.userId, orgId: record.orgId, workspaceId: record.workspaceId,
    });
    expect(await user.hasOrg(record.orgId)).toBe(true);
    expect(await testEnv.EMAIL_TO_USER.get(`email:${input.email}`)).toBe(record.userId);
    const state = await runInDurableObject(stub, (_instance, state) => state.storage.kv.get("password_signup"));
    expect(state).toMatchObject({ completedAt: expect.any(Number) });
  });

  it("rejects a different attempt after an email has been claimed", async () => {
    const email = testEmail("claimed");
    const stub = signupStub(email);

    await expect(
      stub.completePasswordSignup(signupInput(email, "attempt-one")),
    ).resolves.toMatchObject({ status: "ready" });
    await expect(
      stub.completePasswordSignup(signupInput(email, "attempt-two")),
    ).resolves.toEqual({ status: "exists" });
  });

  it("serializes concurrent attempts for the same email", async () => {
    const email = testEmail("concurrent");
    const stub = signupStub(email);

    const results = await Promise.all([
      stub.completePasswordSignup(signupInput(email, "concurrent-one")),
      stub.completePasswordSignup(signupInput(email, "concurrent-two")),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual([
      "exists",
      "ready",
    ]);
    const ready = results.find((result) => result.status === "ready");
    expect(ready?.status).toBe("ready");
    if (!ready || ready.status !== "ready") return;
    const userStub = testEnv.USER.get(testEnv.USER.idFromName(ready.userId));
    expect(await userStub.getOrgs()).toHaveLength(1);
  });

  it("treats every pre-existing email mapping as an existing account", async () => {
    const email = testEmail("existing-mapping");
    const userId = crypto.randomUUID();
    await testEnv.EMAIL_TO_USER.put(`email:${email}`, userId);

    await expect(
      signupStub(email).completePasswordSignup(signupInput(email)),
    ).resolves.toEqual({ status: "exists" });
  });
});
