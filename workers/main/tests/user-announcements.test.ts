import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findAnnouncement } from "../../../src/lib/announcements";
import { action, loader } from "../../../src/routes/api/announcements";
import { getHostSessionCookieName } from "../src/cookies";
import { createSignedSession } from "../src/signed-session";
import { createUser, type TestEnv } from "./test-helpers";

const testEnv = env as unknown as TestEnv;
const announcement = findAnnouncement("2026-12-team-skills-goals")!;
const hostedEnv = {
  ...env,
  TOKEN_SIGNING_SECRET: "announcement-test-secret",
  GOAL_MODE_ENABLED: "1",
  WORKER_BASE_URL: "https://camel.test",
  AGENT_RUNTIME_V2_TENANT: "tenant",
  AGENT_RUNTIME_V2_API_TOKEN: "test-token",
  AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-secret",
};

function userStub(userId: string) {
  return testEnv.USER.get(testEnv.USER.idFromName(userId));
}

async function createAccount(createdAt = announcement.publishedAt - 1) {
  const { userId } = await createUser(testEnv, `${crypto.randomUUID()}@example.com`, "password", "Announcement user");
  await runInDurableObject(userStub(userId), (_instance, state) => {
    state.storage.sql.exec("UPDATE profile SET value = json_set(value, '$.created_at', ?) WHERE key = 'data'", createdAt);
  });
  return userId;
}

function signSession(userId: string, createdAt = Date.now()) {
  return createSignedSession(hostedEnv.TOKEN_SIGNING_SECRET, {
    user_id: userId, org_id: "test-org", workspace_id: "test-workspace", created_at: createdAt,
  });
}

function requestRoute(token?: string, init: RequestInit = {}, bindings = hostedEnv) {
  const headers = new Headers(init.headers);
  const url = new URL("/api/announcements", hostedEnv.WORKER_BASE_URL);
  if (token) headers.set("Cookie", `${getHostSessionCookieName(url.hostname, true)}=${token}`);
  const request = new Request(url, { ...init, headers });
  const args = { request, context: { cloudflare: { env: bindings } }, params: {} } as Parameters<typeof loader>[0];
  return request.method === "GET" ? loader(args) : action(args);
}

function post(body: string): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body };
}

describe("UserDO announcement state", () => {
  it("creates the table on new users and on V12, and preserves seen rows on migration retry", async () => {
    const stub = userStub(await createAccount());
    expect(await stub.getSchemaVersion()).toBe(13);
    await runInDurableObject(stub, (_instance, state) => {
      expect(state.storage.sql.exec("PRAGMA table_info(seen_announcements)").toArray()).toMatchObject([
        { name: "announcement_id", type: "TEXT", pk: 1 },
        { name: "seen_at", type: "INTEGER", notnull: 1 },
      ]);
      state.storage.sql.exec("DROP TABLE seen_announcements");
      state.storage.kv.put("schemaVersion", 12);
    });
    await stub.remigrate();
    expect(await stub.markAnnouncementSeen("release", 10)).toEqual({ firstSeen: true, seenAt: 10 });
    await runInDurableObject(stub, (_instance, state) => state.storage.kv.put("schemaVersion", 12));
    await stub.remigrate();
    expect(await stub.getSchemaVersion()).toBe(13);
    expect(await stub.markAnnouncementSeen("release", 20)).toEqual({ firstSeen: false, seenAt: 10 });
  });

  it("keeps the first timestamp and lists IDs once, ordered by timestamp then ID", async () => {
    const stub = userStub(await createAccount(123));
    expect(await stub.markAnnouncementSeen("z", 10)).toEqual({ firstSeen: true, seenAt: 10 });
    expect(await stub.markAnnouncementSeen("z", 5)).toEqual({ firstSeen: false, seenAt: 10 });
    await stub.markAnnouncementSeen("a", 10);
    await stub.markAnnouncementSeen("first", 1);
    await runInDurableObject(stub, instance => {
      for (const id of ["", "-release", "two words", "RELEASE", "a".repeat(65)]) {
        expect(() => instance.markAnnouncementSeen(id)).toThrow("Invalid announcement id");
      }
    });
    expect(await stub.getAnnouncementState()).toEqual({ createdAt: 123, seenIds: ["first", "a", "z"] });
  });

  it("clears seen state when deleting the user's identity", async () => {
    const stub = userStub(await createAccount());
    await stub.markAnnouncementSeen("release");
    await stub.hardDeleteUser();
    expect(await stub.getAnnouncementState()).toEqual({ createdAt: null, seenIds: [] });
  });

  it("reads the stored creation time without repairing a legacy profile", async () => {
    const stub = userStub(await createAccount(456));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE profile SET value = json_remove(value, '$.avatar') WHERE key = 'data'");
    });
    expect(await stub.getAnnouncementState()).toEqual({ createdAt: 456, seenIds: [] });
    await runInDurableObject(stub, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT json_type(value, '$.avatar') AS avatar FROM profile WHERE key = 'data'").one().avatar).toBeNull();
    });
  });
});

describe("/api/announcements", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(announcement.publishedAt + 1000);
  });
  afterEach(() => vi.useRealTimers());

  it("shares seen state across signed sessions, leaves other users eligible and accepts repeated POSTs", async () => {
    const userId = await createAccount();
    const firstDevice = await signSession(userId, Date.now() - 1);
    const secondDevice = await signSession(userId);
    expect(firstDevice).not.toBe(secondDevice);
    const selected = { announcement: { id: announcement.id, featureIds: announcement.features.map(feature => feature.id) } };
    const initial = await requestRoute(firstDevice);
    expect(initial.status).toBe(200);
    expect(initial.headers.get("Cache-Control")).toBe("no-store");
    expect(await initial.json()).toEqual(selected);

    const markSeen = post(JSON.stringify({ id: announcement.id, userId }));
    const response = await requestRoute(firstDevice, markSeen);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    const next = await requestRoute(secondDevice);
    expect(next.headers.get("Cache-Control")).toBe("no-store");
    expect(await next.json()).toEqual({ announcement: null });
    expect((await requestRoute(secondDevice, markSeen)).status).toBe(200);
    expect((await userStub(userId).getAnnouncementState()).seenIds).toEqual([announcement.id]);
    expect(await (await requestRoute(await signSession(await createAccount()))).json()).toEqual(selected);
  });

  it.each([0, 1])("excludes users created %i ms after publication", async offset => {
    const token = await signSession(await createAccount(announcement.publishedAt + offset));
    expect(await (await requestRoute(token)).json()).toEqual({ announcement: null });
  });

  it("returns null with no stored profile", async () => {
    const userId = crypto.randomUUID();
    expect(await userStub(userId).getAnnouncementState()).toEqual({ createdAt: null, seenIds: [] });
    const response = await requestRoute(await signSession(userId));
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ announcement: null });
  });

  it("stops showing an unseen announcement at its expiry", async () => {
    const userId = await createAccount();
    vi.setSystemTime(announcement.expiresAt - 1);
    const token = await signSession(userId);
    expect(await (await requestRoute(token)).json()).toMatchObject({ announcement: { id: announcement.id } });
    vi.setSystemTime(announcement.expiresAt);
    expect(await (await requestRoute(token)).json()).toEqual({ announcement: null });
  });

  it("offers goals only on configured v2 with goal mode enabled", async () => {
    const token = await signSession(await createAccount());
    const featureIds = announcement.features.map(feature => feature.id);
    expect(featureIds).toEqual(expect.arrayContaining(["goals", "skills"]));
    expect(await (await requestRoute(token)).json()).toEqual({ announcement: { id: announcement.id, featureIds } });
    const withoutGoals = featureIds.filter(id => id !== "goals");
    for (const overrides of [{ GOAL_MODE_ENABLED: "0" }, { AGENT_RUNTIME_V2_TENANT: "", AGENT_RUNTIME_V2_API_TOKEN: "", AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "" }]) {
      const response = await requestRoute(token, {}, { ...hostedEnv, ...overrides });
      expect(await response.json()).toEqual({ announcement: { id: announcement.id, featureIds: withoutGoals } });
    }
  });

  it("requires a session for GET and POST", async () => {
    for (const init of [{}, post(JSON.stringify({ id: announcement.id }))]) {
      const response = await requestRoute(undefined, init);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Unauthorized" });
    }
  });

  it("rejects unknown IDs and malformed JSON without recording anything", async () => {
    const userId = await createAccount();
    const token = await signSession(userId);
    for (const body of [JSON.stringify({ id: "unknown-release", userId }), "{", "null", JSON.stringify({ id: 42, userId })]) {
      const response = await requestRoute(token, post(body));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Unknown announcement" });
    }
    expect((await userStub(userId).getAnnouncementState()).seenIds).toEqual([]);
  });

  it("rejects cross-site requests, non-JSON POSTs and unsupported methods", async () => {
    const token = await signSession(await createAccount());
    const body = JSON.stringify({ id: announcement.id });
    await expect(requestRoute(token, { method: "POST", body })).rejects.toMatchObject({ status: 415 });
    for (const method of ["GET", "POST"]) {
      await expect(requestRoute(token, { method, headers: { "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" } }))
        .rejects.toMatchObject({ status: 403 });
    }
    expect((await requestRoute(token, { method: "DELETE" })).status).toBe(405);
  });
});
