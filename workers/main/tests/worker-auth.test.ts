import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import {
  createAuthState,
  createDispatcherSession,
  createWorkerAuthToken,
  getAuthState,
  getDispatcherSession,
  isWorkerAuthCallbackOriginValid,
  touchDispatcherSession,
  validateAndConsumeAuthState,
  validateAndConsumeAuthToken,
  validateWorkerSessionForOrg,
} from "../src/worker-auth";
import { handleWorkerAuth } from "../src/routes/worker-auth";
import { createOrg, createUser, type TestEnv } from "./test-helpers";
import type { OrgSsoConfig } from "../src/org-sso";

const testEnv = env as unknown as TestEnv;

function constraints(expiresAt: number | null = Date.now() + 60 * 60 * 1000) {
  return {
    auth_source: "enterprise_oidc" as const,
    user_email: "person@example.com",
    expires_at: expiresAt,
    sso_connection_id: "connection-1",
    sso_config_version: 3,
  };
}

describe("private-app constrained sessions", () => {
  it("keeps auth state available until the authenticated continuation consumes it", async () => {
    const state = await createAuthState(testEnv.APP_KV, {
      return_url: "https://private-app.example.test",
      script_name: "private-app",
      required_org_id: "org-1",
    });

    await expect(getAuthState(testEnv.APP_KV, state)).resolves.toMatchObject({
      script_name: "private-app",
      required_org_id: "org-1",
    });
    await expect(getAuthState(testEnv.APP_KV, state)).resolves.not.toBeNull();
    await expect(validateAndConsumeAuthState(testEnv.APP_KV, state)).resolves.not.toBeNull();
    await expect(getAuthState(testEnv.APP_KV, state)).resolves.toBeNull();
  });

  it("preserves the app-auth continuation when login is required", async () => {
    const url = new URL("https://camel.example.test/auth/worker?state=state-1");
    const kvGet = vi.fn();
    const response = await handleWorkerAuth({
      req: new Request(url),
      url,
      env: {
        TOKEN_SIGNING_SECRET: "test-secret",
        APP_KV: { get: kvGet },
      },
    } as never);

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location")!);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("redirect")).toBe(
      "/auth/worker?state=state-1",
    );
    expect(kvGet).not.toHaveBeenCalled();
  });

  it("binds one-time tokens to the exact dispatcher callback origin", () => {
    expect(isWorkerAuthCallbackOriginValid(
      "https://private-app-acme85.camelai.app",
      "https://private-app-acme85.camelai.app/__chiridion_auth/callback",
    )).toBe(true);
    expect(isWorkerAuthCallbackOriginValid(
      "https://private-app-acme85.camelai.app",
      "https://private-app-acme85.apps.camelai.dev/__chiridion_auth/callback",
    )).toBe(false);
  });

  it("propagates enterprise constraints through a one-time token", async () => {
    const token = await createWorkerAuthToken(testEnv.APP_KV, {
      user_id: "user-1",
      org_id: "org-1",
      state: "state-1",
      script_name: "private-app",
      callback_origin: "https://private-app-acme85.camelai.app",
      ...constraints(),
    });
    await expect(validateAndConsumeAuthToken(testEnv.APP_KV, token)).resolves.toMatchObject({
      security_version: 1,
      user_id: "user-1",
      org_id: "org-1",
      callback_origin: "https://private-app-acme85.camelai.app",
      auth_source: "enterprise_oidc",
      sso_connection_id: "connection-1",
      sso_config_version: 3,
    });
    await expect(validateAndConsumeAuthToken(testEnv.APP_KV, token)).resolves.toBeNull();
  });

  it("rejects legacy unversioned and expired dispatcher sessions", async () => {
    const legacyId = crypto.randomUUID();
    await testEnv.SESSIONS.put(`worker_session:${legacyId}`, JSON.stringify({
      user_id: "user-1",
      org_id: "org-1",
      created_at: Date.now(),
      last_accessed: Date.now(),
    }));
    await expect(getDispatcherSession(testEnv.SESSIONS, legacyId)).resolves.toBeNull();
    await expect(testEnv.SESSIONS.get(`worker_session:${legacyId}`)).resolves.toBeNull();

    await expect(createDispatcherSession(testEnv.SESSIONS, {
      user_id: "user-1",
      org_id: "org-1",
      ...constraints(Date.now() - 1),
    })).rejects.toThrow("expired");
  });

  it("retains constraints and never extends a dispatcher session past absolute expiry", async () => {
    const expiresAt = Date.now() + 2 * 60 * 1000;
    const { sessionId } = await createDispatcherSession(testEnv.SESSIONS, {
      user_id: "user-1",
      org_id: "org-1",
      ...constraints(expiresAt),
    });
    await expect(getDispatcherSession(testEnv.SESSIONS, sessionId)).resolves.toMatchObject({
      security_version: 1,
      expires_at: expiresAt,
      auth_source: "enterprise_oidc",
    });
    await expect(touchDispatcherSession(testEnv.SESSIONS, sessionId)).resolves.toMatchObject({
      expires_at: expiresAt,
    });
  });

  it("rejects an enterprise session for any other organization before an OrgDO lookup", async () => {
    await expect(validateWorkerSessionForOrg(
      {} as never,
      {
        user_id: "user-1",
        org_id: "org-1",
        created_at: Date.now(),
        ...constraints(),
      },
      "org-2",
    )).resolves.toBe(false);
  });

  it("revalidates enterprise configuration and revokes a dispatcher session immediately", async () => {
    const email = `dispatcher-sso-${crypto.randomUUID()}@example.com`;
    const { userId } = await createUser(testEnv, email, "password", "Dispatcher SSO");
    const { org } = await createOrg(testEnv, "Dispatcher SSO Org", userId);
    const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
    await orgStub.setInfo({ ...org, billing_status: "enterprise" });
    const config: OrgSsoConfig = {
      enabled: true,
      connection_id: "connection-1",
      protocol: "oidc",
      issuer: "https://idp.example.com",
      client_id: "client",
      client_secret_encrypted: "ciphertext",
      client_auth_method: "client_secret_post",
      email_claim: "email",
      email_domains: ["example.com"],
      jit_provisioning_enabled: false,
      config_version: 3,
      session_ttl_seconds: 28_800,
      updated_at: Date.now(),
      updated_by: userId,
    };
    await orgStub.setSsoConfig(config, userId);
    const session = {
      user_id: userId,
      org_id: org.id,
      created_at: Date.now(),
      ...constraints(),
      user_email: email,
    };
    await expect(validateWorkerSessionForOrg(testEnv, session, org.id)).resolves.toBe(true);
    await orgStub.disableSsoConfig(userId);
    await expect(validateWorkerSessionForOrg(testEnv, session, org.id)).resolves.toBe(false);
  });

  it("preserves normal multi-org private-app behavior while rechecking membership", async () => {
    const isMember = vi.fn(async () => true);
    const orgNamespace = {
      idFromName: (id: string) => id,
      get: () => ({ isMember }),
    };
    const userNamespace = {
      idFromName: (id: string) => id,
      get: () => ({ getSessionInvalidatedAt: async () => null }),
    };
    await expect(validateWorkerSessionForOrg(
      { ORG: orgNamespace, USER: userNamespace } as never,
      {
        user_id: "user-1",
        org_id: "org-1",
        created_at: Date.now(),
        auth_source: null,
        user_email: null,
        expires_at: null,
        sso_connection_id: null,
        sso_config_version: null,
      },
      "org-2",
    )).resolves.toBe(true);
    expect(isMember).toHaveBeenCalledWith("user-1");
  });

  it("revokes a private-app session after the user logs out", async () => {
    const email = `dispatcher-logout-${crypto.randomUUID()}@example.com`;
    const { userId } = await createUser(testEnv, email, "password", "Dispatcher Logout");
    const { org } = await createOrg(testEnv, "Dispatcher Logout Org", userId);
    const session = {
      user_id: userId,
      org_id: org.id,
      created_at: Date.now() - 1_000,
      auth_source: null,
      user_email: email,
      expires_at: null,
      sso_connection_id: null,
      sso_config_version: null,
    };
    await expect(validateWorkerSessionForOrg(testEnv, session, org.id)).resolves.toBe(true);
    await testEnv.USER.get(testEnv.USER.idFromName(userId)).invalidateSessions();
    await expect(validateWorkerSessionForOrg(testEnv, session, org.id)).resolves.toBe(false);
    // A session minted after the logout (a fresh sign-in) is accepted again.
    await expect(validateWorkerSessionForOrg(
      testEnv,
      { ...session, created_at: Date.now() + 1_000 },
      org.id,
    )).resolves.toBe(true);
  });
});
