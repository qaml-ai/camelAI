import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createPomeriumJwt } from "../../../tests/helpers/access-jwt";
import { handleAuthCallback } from "../../dispatcher/src/index";
import {
  createAuthState,
  createDispatcherSession,
  createWorkerAuthToken,
  getAuthState,
  getDispatcherSession,
  isWorkerAuthCallbackOriginValid,
  PRIVATE_APP_PROXY_IDENTITY_REPROOF_MS,
  saveWorkerAuthBrowserBinding,
  touchDispatcherSession,
  WORKER_AUTH_NONCE_COOKIE,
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
  session: Partial<SignedSessionData> | null = {},
  envOverrides: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  const url = new URL("https://incoming.example.test/auth/worker");
  if (state !== null) url.searchParams.set("state", state);
  const requestHeaders = new Headers(headers);
  if (session) {
    const sessionCookie = await createSignedSessionCookie({
      user_id: "user-1",
      org_id: "org-2",
      workspace_id: null,
      created_at: Date.now() - 1_000,
      ...session,
    }, SIGNING_SECRET, new Request(url));
    requestHeaders.set("Cookie", sessionCookie.split(";", 1)[0]);
  }
  const req = new Request(url, { headers: requestHeaders });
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

/** The dispatcher callback as the browser that started sign-in for `state` sends it. */
async function boundCallback(url: string, state: string): Promise<Request> {
  const nonce = "n".repeat(43);
  await saveWorkerAuthBrowserBinding(testEnv.APP_KV, state, nonce);
  return new Request(url, { headers: { Cookie: `${WORKER_AUTH_NONCE_COOKIE}=${nonce}` } });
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
  it.each(["allowed", "denied", "user ban", "org ban", "missing", "unavailable"])(
    "checks the resolved app before consuming the handoff (%s)", async outcome => {
      const orgId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const state = await createAuthState(testEnv.APP_KV, {
        ...appAuthState, required_org_id: orgId, app_script_name: "private-app--reports",
      });
      const getWorkerScript = vi.fn(async () => {
        if (outcome === "unavailable") throw new Error("OrgDO unavailable");
        return outcome === "missing" ? null : { workspace_id: "workspace-1", is_public: false };
      });
      const org = {
        getInfo: async () => ({ archived: false }), isMember: async () => true, getWorkerScript,
        getSsoConfig: async () => null,
        getWorkspaceAccessContext: async () => ({ access: outcome === "denied" ? "none" : "full" }),
      };
      if (outcome.endsWith(" ban")) {
        const scope = outcome === "org ban" ? "org" : "user";
        const id = scope === "org" ? orgId : userId;
        await testEnv.APP_KV.put(`ban:${scope}:id:${id}`, JSON.stringify({ scope, target_id: id, status: "active" }));
      }
      const response = await continueWorkerAuth(state, { user_id: userId, org_id: orgId }, {
        ORG: { idFromName: (id: string) => id, get: () => org },
      });
      // Bans end admission before the app's own policy runs.
      if (outcome.endsWith(" ban")) expect(getWorkerScript).not.toHaveBeenCalled();
      else expect(getWorkerScript).toHaveBeenCalledExactlyOnceWith("private-app--reports");
      if (outcome === "allowed") {
        expect(response.status).toBe(302);
        expect(new URL(response.headers.get("Location")!).pathname).toBe("/__chiridion_auth/callback");
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
        expect(await getAuthState(testEnv.APP_KV, state)).toBeNull();
        // Redeem the grant so later tests see no outstanding tokens.
        const token = new URL(response.headers.get("Location")!).searchParams.get("token")!;
        await expect(validateAndConsumeAuthToken(testEnv.APP_KV, token)).resolves.not.toBeNull();
      } else {
        expect(await getAuthState(testEnv.APP_KV, state)).not.toBeNull();
        if (outcome === "user ban") {
          expect(response.status).toBe(302);
          expect(response.headers.get("Location")).toBe("https://incoming.example.test/banned");
          expect(response.headers.get("Cache-Control")).toBe("no-store");
          expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
        } else if (outcome === "org ban") {
          expect(response.status).toBe(403);
          expect(await response.text()).toBe("Forbidden - not a member of this organization");
        } else if (outcome === "unavailable") {
          expect(response.status).toBe(503);
          expect(await response.text()).toBe("App access check is temporarily unavailable");
        } else {
          expect(response.status).toBe(outcome === "denied" ? 403 : 404);
          expect(await response.text()).toContain(outcome === "denied" ? "This app is private" : "App not found");
        }
      }
    },
  );

  it.each([
    ["an app name containing --", "sales--q4--{slug}.camelai.app", "sales--q4", "registry"],
    ["a custom domain", "sales--eu.example.test", "sales", "custom domain"],
    ["another org's registry record", "sales--q4--{slug}.camelai.app", null, "foreign registry"],
    ["a removed app", "sales--q4--{slug}.camelai.app", null, "none"],
  ] as const)("resolves a state from an older dispatcher for %s through the registry", async (_case, host, expected, kv) => {
    const orgId = crypto.randomUUID();
    const slug = `acme-${crypto.randomUUID().slice(0, 6)}`;
    const hostname = host.replace("{slug}", slug);
    // An older dispatcher cuts the host's first label at its first "--" and writes no app_script_name.
    const state = await createAuthState(testEnv.APP_KV, {
      return_url: `https://${hostname}`, script_name: "sales", required_org_id: orgId,
    });
    if (kv === "registry" || kv === "foreign registry") {
      await testEnv.APP_KV.put(`script:sales--q4--${slug}`, JSON.stringify({
        org_id: kv === "registry" ? orgId : crypto.randomUUID(), org_slug: slug, script_name: "sales--q4", is_public: false,
      }));
    }
    if (kv === "custom domain") {
      await testEnv.APP_KV.put(`custom_domain_host:${hostname}`, JSON.stringify({ script_name: "sales", org_slug: slug }));
    }
    const getWorkerScript = vi.fn(async () => ({ workspace_id: "workspace-1", is_public: false }));
    const org = {
      getInfo: async () => ({ archived: false }), isMember: async () => true, getWorkerScript,
      getSsoConfig: async () => null,
      getWorkspaceAccessContext: async () => ({ access: "full" }),
    };
    const response = await continueWorkerAuth(state, { user_id: crypto.randomUUID(), org_id: orgId }, {
      ORG: { idFromName: (id: string) => id, get: () => org },
    });
    if (expected) {
      expect(getWorkerScript).toHaveBeenCalledExactlyOnceWith(expected);
      expect(response.status).toBe(302);
      const token = new URL(response.headers.get("Location")!).searchParams.get("token")!;
      await expect(validateAndConsumeAuthToken(testEnv.APP_KV, token)).resolves.not.toBeNull();
    } else {
      // Never authorize against the truncated name's row.
      expect(getWorkerScript).not.toHaveBeenCalled();
      expect(response.status).toBe(404);
      expect(await getAuthState(testEnv.APP_KV, state)).not.toBeNull();
    }
  });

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
    expect(kvGet).toHaveBeenCalledOnce();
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
    expect(target.getInfo).toHaveBeenCalledTimes(problem === "non-member" ? 1 : 2);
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
    const put = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ keys: [publicJwk] })));
    try {
      const response = await continueWorkerAuth(state, {
        auth_source: "pomerium",
        user_email: email,
      }, {
        APP_KV: { get, put },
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
      expect(put).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
    await expect(getAuthState(testEnv.APP_KV, state)).resolves.toMatchObject(appAuthState);
  });

  it.each(["password", "OAuth"])("refuses a %s member a new token after the app org is archived", async login => {
    const userId = crypto.randomUUID();
    const email = `app-member-${userId}@example.test`;
    const user = testEnv.USER.getByName(userId);
    if (login === "OAuth") {
      await user.createUserFromOAuth(userId, email, "Member", "google", userId);
    } else {
      await user.createUser(userId, email, "password", "Member");
    }
    const { org, defaultWorkspaceId } = await createOrg(testEnv, "Private app org", userId);
    await testEnv.ORG.getByName(org.id).registerWorkerScript(appAuthState.script_name, defaultWorkspaceId, userId);
    const target = { ...appAuthState, required_org_id: org.id };
    const session = { user_id: userId, org_id: org.id };
    const activeState = await createAuthState(testEnv.APP_KV, target);
    const active = await continueWorkerAuth(activeState, session);
    expect(active.status).toBe(302);
    const token = new URL(active.headers.get("Location")!).searchParams.get("token")!;
    await expect(validateAndConsumeAuthToken(testEnv.APP_KV, token)).resolves.toMatchObject(session);

    const orgStub = testEnv.ORG.getByName(org.id);
    await orgStub.archiveOrg(userId);
    expect(await orgStub.isMember(userId)).toBe(true);
    const state = await createAuthState(testEnv.APP_KV, target);
    const denied = await continueWorkerAuth(state, session);
    expect(denied.status).toBe(403);
    expect(await denied.text()).toBe("Forbidden - not a member of this organization");
    await expect(getAuthState(testEnv.APP_KV, state)).resolves.toMatchObject(target);
    expect((await testEnv.APP_KV.list({ prefix: "wauth_token:" })).keys).toHaveLength(0);
  });

  it("returns 503 and preserves sign-in state when membership retries are exhausted", async () => {
    const state = await createAuthState(testEnv.APP_KV, appAuthState);
    const error = Object.assign(new Error("Membership read unavailable"), { retryable: true });
    const isMember = vi.fn().mockRejectedValue(error);
    const org = { isMember, getInfo: async () => ({ archived: false }), getSsoConfig: async () => null };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await continueWorkerAuth(state, {}, {
        ORG: { idFromName: (id: string) => id, get: () => org },
      });
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("Organization check is temporarily unavailable");
      expect(isMember).toHaveBeenCalledTimes(3);
      expect(log).toHaveBeenCalledWith(expect.any(String), error);
      await expect(getAuthState(testEnv.APP_KV, state)).resolves.toMatchObject(appAuthState);
      expect((await testEnv.APP_KV.list({ prefix: "wauth_token:" })).keys).toHaveLength(0);
    } finally {
      log.mockRestore();
    }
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
      created_at: Date.now(),
      ...constraints(Date.now() - 1),
    })).rejects.toThrow("expired");
  });

  it("rejects a malformed sign-in time before storing a dispatcher session", async () => {
    const data = { user_id: "user-1", org_id: "org-1", ...constraints() };
    const token = "wtok_" + crypto.randomUUID();
    await testEnv.APP_KV.put(`wauth_token:${token}`, JSON.stringify({
      ...data, created_at: "invalid", security_version: 1, state: "state-1",
      script_name: appAuthState.script_name, callback_origin: appAuthState.return_url,
    }));
    await expect(validateAndConsumeAuthToken(testEnv.APP_KV, token)).resolves.toBeNull();
    const put = vi.fn();
    await expect(createDispatcherSession({ put } as unknown as KVNamespace, { ...data, created_at: NaN })).rejects.toThrow("sign-in time");
    expect(put).not.toHaveBeenCalled();
  });

  it("redeems a token minted ahead of the dispatcher clock and clamps the stored sign-in time", async () => {
    const redeemedAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(redeemedAt + 2_000);
    try {
      const token = await createWorkerAuthToken(testEnv.APP_KV, {
        user_id: "user-1", org_id: "org-1", state: "state-1",
        script_name: appAuthState.script_name, callback_origin: appAuthState.return_url,
        ...constraints(),
      });
      clock.mockReturnValue(redeemedAt);
      const callback = await boundCallback(`${appAuthState.return_url}/__chiridion_auth/callback?state=state-1&token=${token}`, "state-1");
      const response = await handleAuthCallback(callback, testEnv as never, appAuthState.script_name, "org-1", "private-app--org-1");
      expect(response.status).toBe(302);
      const sessionId = response.headers.get("Set-Cookie")!.split(";", 1)[0].split("=")[1];
      await expect(getDispatcherSession(testEnv.SESSIONS, sessionId)).resolves.toMatchObject({
        created_at: redeemedAt, last_accessed: redeemedAt,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("retains constraints and never extends a dispatcher session past absolute expiry", async () => {
    const expiresAt = Date.now() + 2 * 60 * 1000;
    const { sessionId } = await createDispatcherSession(testEnv.SESSIONS, {
      user_id: "user-1",
      org_id: "org-1",
      created_at: Date.now(),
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

  it("requires the app's configured SSO provider before minting a dispatcher session", async () => {
    const email = `private-app-${crypto.randomUUID()}@example.com`;
    const { userId } = await createUser(testEnv, email, "password", "Private App Member");
    const { org, defaultWorkspaceId } = await createOrg(testEnv, "Private App Org", userId);
    const orgStub = testEnv.ORG.getByName(org.id);
    await orgStub.setInfo({ ...org, billing_status: "enterprise" });
    await orgStub.registerWorkerScript(appAuthState.script_name, defaultWorkspaceId, userId);
    const config: OrgSsoConfig = {
      enabled: true,
      connection_id: "connection-1",
      protocol: "oidc",
      issuer: "https://idp.example.test",
      client_id: "client",
      client_secret_encrypted: "ciphertext",
      client_auth_method: "client_secret_post",
      email_claim: "email",
      email_domains: ["example.com"],
      config_version: 3,
      session_ttl_seconds: 28_800,
      connection_tested_at: Date.now(),
      updated_at: Date.now(),
      updated_by: userId,
    };
    await orgStub.setSsoConfig(config, userId);
    await expect(orgStub.setSsoRequirement(true, userId, config.connection_id, config.config_version))
      .resolves.toMatchObject({ require_sso: true });

    const state = await createAuthState(testEnv.APP_KV, { ...appAuthState, required_org_id: org.id });
    const member = { user_id: userId, org_id: org.id, user_email: email };
    const staleSso = { ...constraints(), ...member, sso_config_version: config.config_version - 1 };
    for (const session of [null, member, staleSso]) {
      const response = await continueWorkerAuth(state, session);
      expect(response.status).toBe(302);
      const signIn = new URL(response.headers.get("Location")!);
      expect(signIn.pathname).toBe(`/sso/${org.slug}`);
      expect(signIn.searchParams.get("redirect")).toBe(`/auth/worker?state=${state}`);
      expect(await getAuthState(testEnv.APP_KV, state)).not.toBeNull();
    }

    const foreign = await continueWorkerAuth(state, { ...constraints(), ...member, org_id: "another-org" });
    expect(foreign.status).toBe(403);
    expect(await getAuthState(testEnv.APP_KV, state)).not.toBeNull();

    const source = { ...constraints(), ...member };
    const sso = await continueWorkerAuth(state, source);
    expect(sso.status).toBe(302);
    const location = sso.headers.get("Location")!;
    expect(new URL(location).pathname).toBe("/__chiridion_auth/callback");
    const callback = await boundCallback(location, state);
    const script = appAuthState.script_name;
    const redeemed = await handleAuthCallback(callback, testEnv as never, script, org.slug, `${script}--${org.slug}`);
    expect(redeemed.status).toBe(302);
    const sessionId = redeemed.headers.get("Set-Cookie")!.split(";", 1)[0].split("=")[1];
    const session = await getDispatcherSession(testEnv.SESSIONS, sessionId);
    expect(session).toMatchObject(source);
    await expect(validateWorkerSessionForOrg(testEnv, session!, org.id)).resolves.toBe(true);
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

  it.each(["disabling SSO", "archiving the org"])("revokes an enterprise dispatcher session after %s", async change => {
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
      created_at: Date.now() - 2 * PRIVATE_APP_PROXY_IDENTITY_REPROOF_MS,
      ...constraints(),
      user_email: email,
    };
    await expect(validateWorkerSessionForOrg(testEnv, session, org.id)).resolves.toBe(true);
    if (change === "disabling SSO") {
      await orgStub.disableSsoConfig(userId);
    } else {
      await orgStub.archiveOrg(userId);
      const state = await createAuthState(testEnv.APP_KV, { ...appAuthState, required_org_id: org.id });
      const response = await continueWorkerAuth(state, { ...constraints(), user_id: userId });
      // Even with SSO enabled and the member row intact, there is no switch-org offer.
      await expectAuthErrorPage(response, 403, wrongOrgSsoCopy);
    }
    await expect(validateWorkerSessionForOrg(testEnv, session, org.id)).resolves.toBe(false);
  });

  it("preserves normal multi-org private-app behavior while rechecking membership", async () => {
    const isMember = vi.fn(async () => true);
    const orgNamespace = {
      idFromName: (id: string) => id,
      get: () => ({ getInfo: async () => ({ archived: false }), getSsoConfig: async () => null, isMember }),
    };
    const userNamespace = {
      idFromName: (id: string) => id,
      get: () => ({ getSessionInvalidatedAt: async () => null }),
    };
    await expect(validateWorkerSessionForOrg(
      { ORG: orgNamespace, USER: userNamespace, APP_KV: { get: async () => null } } as never,
      {
        user_id: "user-1",
        org_id: "org-1",
        created_at: Date.now() - 2 * PRIVATE_APP_PROXY_IDENTITY_REPROOF_MS,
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

  it("honors logout between token mint and dispatcher callback", async () => {
    const { userId } = await createUser(testEnv, `${crypto.randomUUID()}@example.test`, "password", "Member");
    const { org, defaultWorkspaceId } = await createOrg(testEnv, "Private app org", userId);
    await testEnv.ORG.getByName(org.id).registerWorkerScript(appAuthState.script_name, defaultWorkspaceId, userId);
    const mintedAt = Date.now() - 5_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(mintedAt);
    try {
      const state = await createAuthState(testEnv.APP_KV, { ...appAuthState, required_org_id: org.id });
      const signedIn = await continueWorkerAuth(state, { user_id: userId, org_id: org.id });
      expect(signedIn.status).toBe(302);
      const callback = await boundCallback(signedIn.headers.get("Location")!, state);
      const user = testEnv.USER.getByName(userId);
      clock.mockReturnValue(mintedAt + 5_000);
      await user.invalidateSessions();
      const invalidatedAt = await user.getSessionInvalidatedAt();
      expect(invalidatedAt).toBeGreaterThan(mintedAt);
      const redeemedAt = invalidatedAt! + 1_000;
      clock.mockReturnValue(redeemedAt);
      const script = appAuthState.script_name;
      const redeemed = await handleAuthCallback(callback, testEnv as never, script, org.slug, `${script}--${org.slug}`);
      expect(redeemed.status).toBe(302);
      const sessionId = redeemed.headers.get("Set-Cookie")!.split(";", 1)[0].split("=")[1];
      const session = await getDispatcherSession(testEnv.SESSIONS, sessionId);
      expect(session).toMatchObject({ created_at: mintedAt, last_accessed: redeemedAt });
      await expect(validateWorkerSessionForOrg(testEnv, session!, org.id)).resolves.toBe(false);
    } finally {
      clock.mockRestore();
    }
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
