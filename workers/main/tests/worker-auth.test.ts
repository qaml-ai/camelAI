import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createPomeriumJwt } from "../../../tests/helpers/access-jwt";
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
import { createSignedSessionCookie } from "../src/cookies";
import { createOrg, createUser, type TestEnv } from "./test-helpers";
import type { OrgSsoConfig } from "../src/org-sso";
import type { SignedSessionData } from "../src/signed-session";
import type { RouteContext } from "../src/types";

const testEnv = env as unknown as TestEnv;
const MAIN_APP_ORIGIN = "https://camel.example.test";
const SIGNING_SECRET = "test-secret";
const appAuthState = {
  return_url: "https://private-app.example.test",
  script_name: "private-app",
  required_org_id: "org-1",
};

function constraints(expiresAt = Date.now() + 60 * 60 * 1000) {
  return {
    auth_source: "enterprise_oidc" as const,
    user_email: "person@example.com",
    expires_at: expiresAt,
    sso_connection_id: "connection-1",
    sso_config_version: 3,
  };
}

async function continueWorkerAuth(
  state: string | null,
  session: Partial<SignedSessionData> = {},
  envOverrides: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  const url = new URL("https://incoming.example.test/auth/worker");
  if (state !== null) url.searchParams.set("state", state);
  const sessionCookie = await createSignedSessionCookie({
    user_id: "user-1",
    org_id: "org-2",
    workspace_id: null,
    created_at: Date.now() - 1_000,
    ...session,
  }, SIGNING_SECRET, new Request(url));
  const req = new Request(url, { headers: { ...headers, Cookie: sessionCookie.split(";", 1)[0] } });
  return handleWorkerAuth({
    req,
    url,
    env: {
      APP_KV: testEnv.APP_KV,
      ORG: testEnv.ORG,
      USER: testEnv.USER,
      TOKEN_SIGNING_SECRET: SIGNING_SECRET,
      WORKER_BASE_URL: `${MAIN_APP_ORIGIN}/`,
      ...envOverrides,
    } as RouteContext["env"],
    ctx: {} as ExecutionContext,
    match: url.pathname.match(/^\/auth\/worker$/)!,
  });
}

async function expectAuthErrorPage(
  response: Response,
  status: number,
  copy: string[],
  actions = [{ href: MAIN_APP_ORIGIN, label: "Go to camelAI" }],
) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.has("Location")).toBe(false);
  const body = await response.text();
  for (const line of copy) expect(body).toContain(line);
  expect(body.match(/<a\s[^>]*>[^<]*<\/a>/g)).toEqual(actions.map((action, i) =>
    `<a href="${action.href}" class="btn btn-${i === 0 ? "primary" : "ghost"}">${action.label}</a>`
  ));
  return body;
}

const wrongOrgTitle = [
  "DIFFERENT ORGANIZATION",
  "You’re signed in to a different organization",
];
const wrongOrgSsoCopy = [
  ...wrongOrgTitle,
  "Your current sign-in doesn’t include the organization this app belongs to. To open the app without signing out here, open it in a private window and sign in to that organization there, or ask your admin for access.",
];
const wrongOrgProxyCopy = [
  ...wrongOrgTitle,
  "Your account isn’t linked to the organization this app belongs to. Ask your admin to give you access.",
];

const expiredCopy = [
  "SIGN-IN TIMED OUT",
  "Your sign-in timed out",
  "Reopen the app from its link or bookmark. If you’ve signed in from another tab, it will open right away.",
  "Sign-in requests expire after 15 minutes.",
];
const expiredAction = { href: `${MAIN_APP_ORIGIN}/apps`, label: "View apps" };

describe("private-app constrained sessions", () => {
  it("keeps auth state available past one minute until the authenticated continuation consumes it", async () => {
    const state = crypto.randomUUID();
    await testEnv.APP_KV.put(`wauth_state:${state}`, JSON.stringify({
      ...appAuthState,
      created_at: Date.now() - 61_000,
    }));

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

  it.each(["missing", "unknown", "expired"])("shows a recovery page for %s state", async (problem) => {
    const state = problem === "missing" ? null : crypto.randomUUID();
    if (problem === "expired") {
      await testEnv.APP_KV.put(`wauth_state:${state}`, JSON.stringify({
        ...appAuthState,
        created_at: Date.now() - 901_000,
      }));
    }

    await expectAuthErrorPage(await continueWorkerAuth(state), 400, expiredCopy, [expiredAction]);
  });

  it.each([true, false])("checks target SSO for a member of a different enterprise org (enabled: %s)", async (enabled) => {
    const state = await createAuthState(testEnv.APP_KV, appAuthState);
    const isMember = vi.fn(async () => true);
    const getOrg = vi.fn((id: string) => id === appAuthState.required_org_id ? {
      isMember,
      getInfo: async () => ({ name: "Research & Design", slug: "app-org", billing_status: "enterprise" }),
      getSsoConfig: async () => ({ enabled }),
    } : { getInfo: async () => ({ name: "My org" }) });
    const response = await continueWorkerAuth(state, constraints(), {
      ORG: { idFromName: (id: string) => id, get: getOrg },
    });

    expect(getOrg).toHaveBeenCalledWith(appAuthState.required_org_id);
    expect(isMember).toHaveBeenCalledExactlyOnceWith("user-1");
    if (enabled) {
      const continuation = encodeURIComponent(`/auth/worker?state=${state}`);
      await expectAuthErrorPage(response, 403, [
        ...wrongOrgTitle,
        "This app belongs to Research &amp; Design. Signing in to Research &amp; Design switches camelAI to it in every tab of this browser.",
        "Signed in to My org",
      ], [
        { href: `${MAIN_APP_ORIGIN}/sso/app-org?redirect=${continuation}`, label: "Sign in to Research &amp; Design" },
        { href: MAIN_APP_ORIGIN, label: "Go to camelAI" },
      ]);
    } else {
      const body = await expectAuthErrorPage(response, 403, [...wrongOrgSsoCopy, "Signed in to My org"]);
      expect(body).not.toContain("Research");
    }
    await expect(getAuthState(testEnv.APP_KV, state)).resolves.toMatchObject(appAuthState);
  });

  it.each(["non-member", "lookup error"])("uses the wrong-organization page on %s", async problem => {
    const state = await createAuthState(testEnv.APP_KV, appAuthState);
    const target = {
      isMember: vi.fn(async () => problem !== "non-member"),
      getInfo: vi.fn(async () => ({ name: "Research & Design", slug: "private-org", billing_status: "enterprise" })),
      getSsoConfig: vi.fn(async () => {
        if (problem === "lookup error") throw new Error("SSO config unavailable");
        return { enabled: true };
      }),
    };
    const response = await continueWorkerAuth(state, constraints(), {
      ORG: {
        idFromName: (id: string) => id,
        get: (id: string) => id === appAuthState.required_org_id ? target : { getInfo: async () => ({ name: "My org" }) },
      },
    });
    const body = await expectAuthErrorPage(response, 403, [...wrongOrgSsoCopy, "Signed in to My org"]);
    expect(body).not.toContain("Research");
    expect(target.isMember).toHaveBeenCalledExactlyOnceWith("user-1");
    expect(target.getInfo).toHaveBeenCalledTimes(problem === "non-member" ? 0 : 1);
    expect(target.getSsoConfig).toHaveBeenCalledTimes(problem === "non-member" ? 0 : 1);
    await expect(getAuthState(testEnv.APP_KV, state)).resolves.toMatchObject(appAuthState);
  });

  it("shows the wrong-organization page for a proxy identity mapped to another org", async () => {
    const state = await createAuthState(testEnv.APP_KV, appAuthState);
    const issuer = "pomerium.example.test";
    const email = "person@example.com";
    const mappingKey = `pomerium:org:${issuer}:group:other-org`;
    await testEnv.APP_KV.put(mappingKey, "org-2");
    const { token, publicJwk } = await createPomeriumJwt({
      iss: issuer,
      aud: issuer,
      exp: Math.floor(Date.now() / 1000) + 60,
      sub: "person",
      email,
      groups: ["camelai-office-other-org"],
    });
    const jwksUrl = `https://${issuer}/jwks`;
    const get = vi.fn((key: string, type?: "json") =>
      type === "json" ? testEnv.APP_KV.get(key, type) : testEnv.APP_KV.get(key));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ keys: [publicJwk] })));
    try {
      const response = await continueWorkerAuth(state, {
        auth_source: "pomerium",
        user_email: email,
      }, {
        APP_KV: { get },
        ORG: {
          idFromName: (id: string) => id,
          get: (id: string) => ({
            getAccessMappedOrgId: async () => null,
            isMember: async () => true,
            getSsoConfig: async () => ({ enabled: true }),
            getInfo: async () => id === appAuthState.required_org_id
              ? { name: "Research & Design", slug: "private-org", billing_status: "enterprise" }
              : { name: "My org" },
          }),
        },
        POMERIUM_ISSUER: issuer,
        POMERIUM_AUDIENCE: issuer,
        POMERIUM_JWKS_URL: jwksUrl,
        POMERIUM_ORG_GROUP_PREFIX: "camelai-office-",
      }, { "X-Pomerium-Jwt-Assertion": token });
      expect(get).toHaveBeenCalledWith(mappingKey);
      const body = await expectAuthErrorPage(response, 403, [...wrongOrgProxyCopy, "Signed in to My org"]);
      expect(body).not.toContain("Research");
    } finally {
      vi.unstubAllGlobals();
    }
    await expect(getAuthState(testEnv.APP_KV, state)).resolves.toMatchObject(appAuthState);
  });

  it("sends an invalidated session to login even when it belongs to another organization", async () => {
    const state = await createAuthState(testEnv.APP_KV, appAuthState);
    const response = await continueWorkerAuth(state, constraints(), {
      USER: {
        idFromName: (id: string) => id,
        get: () => ({ getSessionInvalidatedAt: async () => Date.now() }),
      },
    });

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location")!);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("redirect")).toBe(`/auth/worker?state=${state}`);
    await expect(getAuthState(testEnv.APP_KV, state)).resolves.toMatchObject(appAuthState);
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

  it("sets the one-time token KV lifetime to 60 seconds", async () => {
    const put = vi.fn();
    const token = await createWorkerAuthToken({ put } as unknown as KVNamespace, {
      user_id: "user-1",
      org_id: "org-1",
      state: "state-1",
      script_name: "private-app",
      callback_origin: "https://private-app.example.test",
      ...constraints(),
    });
    expect(put).toHaveBeenCalledWith(`wauth_token:${token}`, expect.any(String), { expirationTtl: 60 });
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
