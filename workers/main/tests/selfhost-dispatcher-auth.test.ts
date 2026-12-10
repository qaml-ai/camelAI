import { describe, expect, it, vi } from "vitest";
import { createExecutionContext, env as bindings, waitOnExecutionContext } from "cloudflare:test";

import {
  createSessionCookie,
  handleWorkerRequest,
  stripPlatformAuthMaterial,
} from "../../dispatcher/src/index";
import {
  createDispatcherSession,
  DISPATCHER_SESSION_COOKIE,
  getDispatcherSession,
  PRIVATE_APP_PROXY_IDENTITY_REPROOF_MS,
  validateWorkerSessionForOrg,
} from "../src/worker-auth";
import type { AuthSource } from "../src/signed-session";
import { createOrg, createUser, type TestEnv } from "./test-helpers";

const testEnv = bindings as unknown as TestEnv;

async function privateAppWithMemberSession(authSource: AuthSource | null) {
  const email = `${crypto.randomUUID()}@example.test`;
  const { userId } = await createUser(testEnv, email, "password", "Member");
  const { org, defaultWorkspaceId } = await createOrg(testEnv, "Private app org", userId);
  const orgStub = testEnv.ORG.getByName(org.id);
  const app = "private-app";
  const dispatchName = `${app}--${org.slug}`;
  await orgStub.registerWorkerScript(app, defaultWorkspaceId, userId);
  await orgStub.setWorkerScriptPublic(app, false, userId);
  const { session, sessionId } = await createDispatcherSession(testEnv.SESSIONS, {
    user_id: userId, org_id: org.id, auth_source: authSource, user_email: email,
    app_origin: `https://${dispatchName}.apps.example.test`,
    created_at: Date.now(),
    expires_at: null, sso_connection_id: null, sso_config_version: null,
  });
  const appFetch = vi.fn(async () => new Response("app"));
  const env = {
    ORG: testEnv.ORG, USER: testEnv.USER, APP_KV: testEnv.APP_KV, SESSIONS: testEnv.SESSIONS,
    CF_ACCOUNT_ID: "selfhost",
    TOKEN_SIGNING_SECRET: "test-selfhost-secret",
    MAIN_APP_URL: "https://camel.example.test",
    SELFHOST_APP_RUNNER: { idFromName: (id: string) => id, get: () => ({ fetch: appFetch }) },
  };
  async function request(accept: string) {
    const ctx = createExecutionContext();
    const req = new Request(`https://${dispatchName}.apps.example.test/`, {
      headers: { Accept: accept, Cookie: `${DISPATCHER_SESSION_COOKIE}=${sessionId}` },
    });
    const response = await handleWorkerRequest(req, env as never, ctx, app, dispatchName);
    await waitOnExecutionContext(ctx);
    return response;
  }
  return { orgStub, session, sessionId, request, appFetch };
}

describe("self-host dispatcher authentication", () => {
  it("revokes an existing member session when the app org is archived", async () => {
    const { orgStub, session, sessionId, request, appFetch } = await privateAppWithMemberSession(null);
    expect(await validateWorkerSessionForOrg(testEnv, session, session.org_id)).toBe(true);
    expect(await (await request("text/html")).text()).toBe("app");

    await orgStub.archiveOrg(session.user_id);
    expect(await orgStub.isMember(session.user_id)).toBe(true);
    expect(await validateWorkerSessionForOrg(testEnv, session, session.org_id)).toBe(false);
    expect((await request("application/json")).status).toBe(401);
    expect(await getDispatcherSession(testEnv.SESSIONS, sessionId)).toEqual(session);
    const navigation = await request("text/html");
    expect(navigation.status).toBe(302);
    expect(new URL(navigation.headers.get("Location")!).pathname).toBe("/auth/worker");
    expect(await getDispatcherSession(testEnv.SESSIONS, sessionId)).toBeNull();
    expect(appFetch).toHaveBeenCalledOnce();
  });

  it.each(["cloudflare_access", "pomerium"] as const)("requires a new %s proof at one hour despite continued membership", async source => {
    const { orgStub, session, request, appFetch } = await privateAppWithMemberSession(source);
    expect(await (await request("text/html")).text()).toBe("app");
    const deadline = session.created_at + PRIVATE_APP_PROXY_IDENTITY_REPROOF_MS;
    const clock = vi.spyOn(Date, "now").mockReturnValue(deadline - 1);
    try {
      expect(await (await request("application/json")).text()).toBe("app");
      clock.mockReturnValue(deadline);
      expect(await orgStub.isMember(session.user_id)).toBe(true);
      expect((await request("application/json")).status).toBe(401);
      clock.mockReturnValue(deadline + 1);
      const navigation = await request("text/html");
      expect(navigation.status).toBe(302);
      expect(new URL(navigation.headers.get("Location")!).pathname).toBe("/auth/worker");
      expect(appFetch).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("uses host-only dispatcher cookies for multi-label enterprise domains", () => {
    const cookie = createSessionCookie("session-1");

    expect(cookie).toMatch(/^__Host-chiridion_run_session=session-1;/);
    expect(cookie).not.toContain("Domain=");
  });

  it("removes platform and identity-proxy credentials before app dispatch", () => {
    const headers = new Headers({
      Cookie:
        "app_session=keep; chiridion_run_session=secret; chiridion_session_v3=main; " +
        "CF_Authorization=access; _pomerium=pomerium; chiridion_session_staging=staging; " +
        "chiridion_session_miguel=dev; chiridion_oauth_state=old-state; __Host-chiridion_oauth_state=pkce",
      "CF-Access-Jwt-Assertion": "access-jwt",
      "CF-Access-Authenticated-User-Email": "user@example.test",
      "X-Pomerium-Jwt-Assertion": "pomerium-jwt",
    });

    stripPlatformAuthMaterial(headers, "demo.apps.company.co.uk");

    expect(headers.get("Cookie")).toBe("app_session=keep");
    expect(headers.has("CF-Access-Jwt-Assertion")).toBe(false);
    expect(headers.has("CF-Access-Authenticated-User-Email")).toBe(false);
    expect(headers.has("X-Pomerium-Jwt-Assertion")).toBe(false);
  });

  it("dispatches a public self-host app without main-app authentication", async () => {
    const appFetch = vi.fn(async () => new Response("app"));
    const kvPut = vi.fn(async () => undefined);
    const env = {
      TOKEN_SIGNING_SECRET: "test-selfhost-secret",
      ORG: { idFromName: (id: string) => id, get: () => ({ getWorkerScript: async () => ({ is_public: true }) }) },
      CF_ACCOUNT_ID: "selfhost",
      MAIN_APP_URL: "https://camel.example.test",
      APP_KV: {
        get: vi.fn(async (key: string) =>
          key === "script:demo--acme-85b"
            ? JSON.stringify({
                org_id: "org-1",
                org_slug: "acme-85b",
                is_public: true,
              })
            : null),
        put: kvPut,
      },
      SELFHOST_APP_RUNNER: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: appFetch }),
      },
    };

    const response = await handleWorkerRequest(
      new Request("https://demo--acme-85b.apps.example.test/"),
      env as never,
      {} as ExecutionContext,
      "demo",
      "demo--acme-85b",
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("app");
    expect(kvPut).not.toHaveBeenCalled();
    expect(appFetch).toHaveBeenCalledOnce();
  });

  it("redirects a private self-host app through main-app authentication", async () => {
    const appFetch = vi.fn(async () => new Response("app"));
    const kvPut = vi.fn(async () => undefined);
    const env = {
      TOKEN_SIGNING_SECRET: "test-selfhost-secret",
      ORG: { idFromName: (id: string) => id, get: () => ({ getWorkerScript: async () => ({ is_public: false }) }) },
      CF_ACCOUNT_ID: "selfhost",
      MAIN_APP_URL: "https://camel.example.test",
      APP_KV: {
        get: vi.fn(async (key: string) =>
          key === "script:demo--acme-85b"
            ? JSON.stringify({
                org_id: "org-1",
                org_slug: "acme-85b",
                is_public: false,
              })
            : null),
        put: kvPut,
      },
      SELFHOST_APP_RUNNER: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: appFetch }),
      },
    };

    const response = await handleWorkerRequest(
      new Request("https://demo--acme-85b.apps.example.test/"),
      env as never,
      {} as ExecutionContext,
      "demo",
      "demo--acme-85b",
    );

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location")!);
    expect(location.origin).toBe("https://camel.example.test");
    expect(location.pathname).toBe("/auth/worker");
    expect(location.searchParams.get("state")).toBeTruthy();
    expect(kvPut).toHaveBeenCalledWith(
      expect.stringMatching(/^wauth_state:/),
      expect.any(String),
      { expirationTtl: 900 },
    );
    expect(appFetch).not.toHaveBeenCalled();
  });
});
