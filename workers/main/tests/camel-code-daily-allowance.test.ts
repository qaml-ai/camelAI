import { describe, expect, it, vi } from "vitest";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import type { BillingPlan } from "../../../src/types";
import { getCamelCodeDailyLimit } from "../../../src/lib/camel-code-allowance";
import { readCamelCodeDailyAllowance } from "../src/agent-runtime/camel-code-allowance";
import type { ChatEnv } from "../src/chat-thread/types";
import { OrgCamelCodeAllowance } from "../src/identity/org/camel-code-allowance";
import { createOrg, createUser, type TestEnv } from "./test-helpers";

const testEnv = env as unknown as TestEnv;
const NOW = Date.parse("2026-11-30T23:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

async function fixture(plan: BillingPlan = "payg") {
  const { userId } = await createUser(
    testEnv, `allowance-${crypto.randomUUID()}@example.test`, "password123", "Owner",
  );
  const { org } = await createOrg(testEnv, "Daily allowance", userId, { billingPlan: plan });
  return testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
}

const request = (clientMessageId: string, nowMs = NOW) => ({
  threadId: "thread-a", clientMessageId, nowMs,
});

describe("OrgDO camelCode daily allowance", () => {
  it.each([
    ["free", 25], ["payg", 25], ["starter", 150], ["pro", 500], ["team", 900],
  ] as const)("allows the %s plan up to its %i-message limit", async (plan, limit) => {
    const org = await fixture(plan);
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({
      count: 0, limit, remaining: limit,
      resetsAt: Date.parse("2026-12-01T00:00:00Z"),
    });
    await runInDurableObject(org, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO camel_code_daily_usage (day_key, used) VALUES (?, ?)", "2026-11-30", limit - 1,
      );
    });
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ count: limit - 1, remaining: 1 });
    await expect(org.reserveCamelCodeDailyMessage(request("last"))).resolves.toMatchObject({
      allowed: true, count: limit, remaining: 0, wouldBlock: false,
    });
    await expect(org.reserveCamelCodeDailyMessage(request("over"))).resolves.toMatchObject({
      allowed: false, count: limit, remaining: 0, wouldBlock: true,
    });
  });

  it("uses paid seats and the existing Team minimum/rounding rules", async () => {
    for (const [seats, expected] of [[undefined, 900], [1, 900], [4.8, 1200], [6, 1800]]) {
      expect(getCamelCodeDailyLimit({
        billing_plan: "team", billing_status: "active", billing_seat_count: seats,
      })).toBe(expected);
    }
    const org = await fixture("team");
    await org.updateBillingState({ billing_seat_count: 6 });
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ limit: 1800, remaining: 1800 });
  });

  it("does not count or block enterprise", async () => {
    const org = await fixture("enterprise");
    for (const id of ["one", "two"]) {
      await expect(org.reserveCamelCodeDailyMessage(request(id))).resolves.toMatchObject({
        allowed: true, limit: null, count: 0, remaining: null, reservationId: null,
      });
    }
    await runInDurableObject(org, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT * FROM camel_code_message_receipts").toArray()).toEqual([]);
    });
  });

  it("keeps concurrent admission atomic and retries durable, including across midnight", async () => {
    const org = await fixture();
    const concurrent = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      org.reserveCamelCodeDailyMessage(request(`parallel-${i}`)),
    ));
    expect(concurrent.filter((result) => result.allowed)).toHaveLength(25);
    await expect(org.reserveCamelCodeDailyMessage(request("parallel-0"))).resolves.toMatchObject({
      allowed: true, alreadyCounted: true, count: 25, reservationId: expect.any(String),
    });
    await evictDurableObject(org);
    await expect(org.reserveCamelCodeDailyMessage(request("parallel-0", NOW + DAY))).resolves.toMatchObject({
      allowed: true, alreadyCounted: true, count: 0, remaining: 25,
    });
    await expect(org.reserveCamelCodeDailyMessage(request("tomorrow", NOW + DAY))).resolves.toMatchObject({
      allowed: true, alreadyCounted: false, count: 1, remaining: 24,
    });
    await expect(org.reserveCamelCodeDailyMessage({ ...request("tomorrow", NOW + DAY), threadId: "thread-b" })).resolves.toMatchObject({
      count: 2, alreadyCounted: false,
    });
  });

  it("counts beyond the limit in observe mode and does not refuse accepted retries after enforcement resumes", async () => {
    const org = await fixture();
    await runInDurableObject(org, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO camel_code_daily_usage (day_key, used) VALUES ('2026-11-30', 25)");
    });
    await expect(org.reserveCamelCodeDailyMessage({ ...request("observed"), observe: true })).resolves.toMatchObject({
      allowed: true, wouldBlock: true, count: 26, remaining: 0,
    });
    await expect(org.reserveCamelCodeDailyMessage(request("observed"))).resolves.toMatchObject({
      allowed: true, alreadyCounted: true, wouldBlock: false, count: 26,
    });
    await expect(org.reserveCamelCodeDailyMessage(request("enforced"))).resolves.toMatchObject({ allowed: false, count: 26 });
  });

  it("releases failed reservations once while accepted duplicate sends protect the original count", async () => {
    const org = await fixture();
    const failed = await org.reserveCamelCodeDailyMessage(request("failed"));
    await org.settleCamelCodeDailyMessage({ ...request("failed"), reservationId: failed.reservationId, accepted: false });
    await org.settleCamelCodeDailyMessage({ ...request("failed"), reservationId: failed.reservationId, accepted: false });
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ count: 0 });
    const retry = await org.reserveCamelCodeDailyMessage(request("failed"));
    expect(retry).toMatchObject({ count: 1, alreadyCounted: false });
    expect(retry.reservationId).not.toBe(failed.reservationId);

    await org.settleCamelCodeDailyMessage({ ...request("failed"), reservationId: null, accepted: false });
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ count: 1 });
    await org.settleCamelCodeDailyMessage({ ...request("failed"), reservationId: null, accepted: true });
    await org.settleCamelCodeDailyMessage({ ...request("failed"), reservationId: retry.reservationId, accepted: false });
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ count: 1 });
  });

  it("retains the count while a duplicate is in flight even if the first attempt fails", async () => {
    const org = await fixture();
    const first = await org.reserveCamelCodeDailyMessage(request("race"));
    const duplicate = await org.reserveCamelCodeDailyMessage(request("race"));
    expect(duplicate.reservationId).not.toBe(first.reservationId);
    await org.settleCamelCodeDailyMessage({ ...request("race"), reservationId: first.reservationId, accepted: false });
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ count: 1 });
    await org.settleCamelCodeDailyMessage({ ...request("race"), reservationId: duplicate.reservationId, accepted: true });
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ count: 1 });

    const failed = await org.reserveCamelCodeDailyMessage(request("all-fail"));
    const failedDuplicate = await org.reserveCamelCodeDailyMessage(request("all-fail"));
    await org.settleCamelCodeDailyMessage({ ...request("all-fail"), reservationId: failed.reservationId, accepted: false });
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ count: 2 });
    await org.settleCamelCodeDailyMessage({ ...request("all-fail"), reservationId: failedDuplicate.reservationId, accepted: false });
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ count: 1 });
  });

  it("prunes old counters while retaining receipts for retries beyond seven UTC days", async () => {
    const org = await fixture();
    const old = await org.reserveCamelCodeDailyMessage(request("old", NOW - 8 * DAY));
    await org.settleCamelCodeDailyMessage({ ...request("old"), reservationId: old.reservationId, accepted: true });
    await org.reserveCamelCodeDailyMessage(request("retained", NOW - 7 * DAY));
    await org.reserveCamelCodeDailyMessage(request("today"));
    await runInDurableObject(org, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT day_key FROM camel_code_daily_usage ORDER BY day_key").toArray()).toEqual([
        { day_key: "2026-11-23" }, { day_key: "2026-11-30" },
      ]);
      expect(state.storage.sql.exec("SELECT client_message_id FROM camel_code_message_receipts ORDER BY client_message_id").toArray()).toEqual([
        { client_message_id: "old" }, { client_message_id: "retained" }, { client_message_id: "today" },
      ]);
    });
    await expect(org.reserveCamelCodeDailyMessage(request("old"))).resolves.toMatchObject({
      count: 1, alreadyCounted: true, reservationId: null,
    });
  });

  it("deletes thread receipts and pending attempts without refunding consumed daily usage", async () => {
    const org = await fixture();
    const info = (await org.getInfo())!;
    const workspace = (await org.getWorkspaces())[0];
    const thread = await org.createThread(workspace.id, "Disposable", info.created_by);
    await org.reserveCamelCodeDailyMessage({ ...request("pending"), threadId: thread.id });
    expect(await org.deleteThread(thread.id)).toBe(true);
    await runInDurableObject(org, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT * FROM camel_code_message_receipts").toArray()).toEqual([]);
      expect(state.storage.sql.exec("SELECT * FROM camel_code_message_attempts").toArray()).toEqual([]);
    });
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ count: 1 });
  });

  it("upgrades existing OrgDOs from schema 54 and preserves counters across eviction", async () => {
    const org = await fixture();
    await runInDurableObject(org, (_instance, state) => {
      state.storage.sql.exec("DROP TABLE camel_code_message_receipts");
      state.storage.sql.exec("DROP TABLE camel_code_daily_usage");
      state.storage.sql.exec("DROP TABLE camel_code_message_attempts");
      state.storage.kv.put("schemaVersion", 54);
    });
    await evictDurableObject(org);
    await org.reserveCamelCodeDailyMessage(request("persisted"));
    await evictDurableObject(org);
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ count: 1 });
    await runInDurableObject(org, (_instance, state) => {
      expect(state.storage.kv.get("schemaVersion")).toBe(55);
    });
  });

  it("keeps the org available when counter initialization fails and retries the migration later", async () => {
    const org = await fixture();
    await runInDurableObject(org, (_instance, state) => {
      state.storage.sql.exec("DROP TABLE camel_code_message_receipts");
      state.storage.sql.exec("DROP TABLE camel_code_daily_usage");
      state.storage.sql.exec("DROP TABLE camel_code_message_attempts");
      state.storage.kv.put("schemaVersion", 54);
    });
    const initialize = vi.spyOn(OrgCamelCodeAllowance, "ensureSchema").mockImplementation(() => {
      throw new Error("sensitive internal storage failure");
    });
    try {
      await evictDurableObject(org);
      const info = await org.getInfo();
      expect(info?.name).toBe("Daily allowance");
      expect(initialize).toHaveBeenCalled();
      await runInDurableObject(org, (_instance, state) => {
        expect(state.storage.kv.get("schemaVersion")).toBe(54);
      });
      // Other org reads work; the optional counter remains unavailable and
      // is handled by the run admission helper's fail-open branch.
      await runInDurableObject(org, (instance) => {
        expect(() => instance.getCamelCodeDailyAllowance(NOW)).toThrow();
      });
      await expect(readCamelCodeDailyAllowance(testEnv as unknown as ChatEnv, {
        orgId: info!.id,
        workspaceId: "test-workspace",
        userId: info!.created_by,
      })).resolves.toBeNull();
    } finally {
      initialize.mockRestore();
    }
    await evictDurableObject(org);
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ count: 0, limit: 25 });
    await runInDurableObject(org, (_instance, state) => {
      expect(state.storage.kv.get("schemaVersion")).toBe(55);
    });
  });
});
