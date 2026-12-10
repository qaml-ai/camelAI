import { describe, expect, it, vi } from "vitest";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import type { BillingPlan } from "../../../src/types";
import { getCamelCodeDailyLimit } from "../../../src/lib/camel-code-allowance";
import { readCamelCodeDailyAllowance } from "../src/agent-runtime/camel-code-allowance";
import type { ChatEnv } from "../src/chat-thread/types";
import { awaitRpc } from "../src/rpc-result";
import { OrgCamelCodeAllowance, ignoreMissingAllowanceTable } from "../src/identity/org/camel-code-allowance";
import { createOrg, createUser, updateUserProfile, type TestEnv } from "./test-helpers";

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
      allowed: true, alreadyCounted: false, count: 1, remaining: 24,
    });
    await expect(org.reserveCamelCodeDailyMessage(request("tomorrow", NOW + DAY))).resolves.toMatchObject({
      allowed: true, alreadyCounted: false, count: 2, remaining: 23,
    });
    await expect(org.reserveCamelCodeDailyMessage({ ...request("tomorrow", NOW + DAY), threadId: "thread-b" })).resolves.toMatchObject({
      count: 3, alreadyCounted: false,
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
    const duplicate = await org.reserveCamelCodeDailyMessage(request("failed"));
    await org.settleCamelCodeDailyMessage({ ...request("failed"), reservationId: duplicate.reservationId, accepted: true });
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

  it("refunds an accepted camelCode message once on its original day and leaves an unaccepted receipt untouched", async () => {
    const org = await fixture();
    const charged = request("continuation", NOW - DAY);
    const { reservationId } = await org.reserveCamelCodeDailyMessage(charged);
    await org.settleCamelCodeDailyMessage({ ...charged, reservationId, accepted: true });
    const pending = { ...request("continuation"), threadId: "another-thread" };
    await org.reserveCamelCodeDailyMessage(pending);

    await expect(org.refundAcceptedCamelCodeDailyMessage(pending)).resolves.toBe(false);
    const refund = { ...charged, nowMs: NOW };
    await expect(org.refundAcceptedCamelCodeDailyMessage(refund)).resolves.toBe(true);
    await expect(org.refundAcceptedCamelCodeDailyMessage(refund)).resolves.toBe(false);
    await expect(org.getCamelCodeDailyAllowance(NOW - DAY)).resolves.toMatchObject({ count: 0 });
    await expect(org.reserveCamelCodeDailyMessage(pending)).resolves.toMatchObject({
      alreadyCounted: true, count: 1, reservationId: expect.any(String),
    });
  });

  it("prunes seven-day counters and two-day receipts/attempts including orphaned workspaces", async () => {
    const org = await fixture();
    await org.reserveCamelCodeDailyMessage(request("old", NOW - 8 * DAY));
    await org.reserveCamelCodeDailyMessage(request("counter-retained", NOW - 7 * DAY));
    await org.reserveCamelCodeDailyMessage(request("expired-receipt", NOW - 3 * DAY));
    await org.reserveCamelCodeDailyMessage(request("retained", NOW - 2 * DAY));
    await org.reserveCamelCodeDailyMessage(request("today"));
    await runInDurableObject(org, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT day_key FROM camel_code_daily_usage ORDER BY day_key").toArray()).toEqual([
        { day_key: "2026-11-23" }, { day_key: "2026-11-27" }, { day_key: "2026-11-28" }, { day_key: "2026-11-30" },
      ]);
      expect(state.storage.sql.exec("SELECT client_message_id FROM camel_code_message_receipts ORDER BY client_message_id").toArray()).toEqual([
        { client_message_id: "retained" }, { client_message_id: "today" },
      ]);
      expect(state.storage.sql.exec("SELECT day_key FROM camel_code_message_attempts ORDER BY day_key").toArray()).toEqual([
        { day_key: "2026-11-28" }, { day_key: "2026-11-30" },
      ]);
    });
    await expect(org.reserveCamelCodeDailyMessage(request("old"))).resolves.toMatchObject({
      count: 2, alreadyCounted: false, reservationId: expect.any(String),
    });
  });

  it("does not let a prior day's settlement accept or refund a new day's receipt", async () => {
    const org = await fixture();
    const yesterday = await org.reserveCamelCodeDailyMessage(request("replayed", NOW - DAY));
    const today = await org.reserveCamelCodeDailyMessage(request("replayed"));
    expect(today).toMatchObject({ alreadyCounted: false, count: 1 });
    await org.settleCamelCodeDailyMessage({ ...request("replayed"), reservationId: yesterday.reservationId, accepted: true });
    await org.settleCamelCodeDailyMessage({ ...request("replayed"), reservationId: yesterday.reservationId, accepted: false });
    await org.settleCamelCodeDailyMessage({ ...request("replayed"), reservationId: today.reservationId, accepted: false });
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ count: 0 });
    await expect(org.getCamelCodeDailyAllowance(NOW - DAY)).resolves.toMatchObject({ count: 1 });
  });

  it("hides the allowance in observe-mode reads without losing the counter", async () => {
    const org = await fixture();
    await org.reserveCamelCodeDailyMessage(request("counted"));
    await expect(org.getCamelCodeDailyAllowance({ nowMs: NOW, observe: true })).resolves.toMatchObject({
      count: 1, limit: null, remaining: null,
    });
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ count: 1, limit: 25, remaining: 24 });
  });

  it.each(["past_due", "canceled"] as const)("uses the free allowance and payment recovery for stale paid %s orgs", async (billing_status) => {
    const org = await fixture("team");
    const info = (await org.getInfo())!;
    await org.updateBillingState({ billing_status });
    await expect(org.getCamelCodeDailyAllowance({ nowMs: NOW, userId: info.created_by })).resolves.toMatchObject({
      plan: "payg", limit: 25, recovery: { kind: "payment_required", canManageBilling: true },
    });
  });

  it("returns credit recovery, BYOK configuration and member permissions in the allowance RPC", async () => {
    const org = await fixture("team");
    const info = (await org.getInfo())!;
    await expect(org.reserveCamelCodeDailyMessage({ ...request("empty"), userId: info.created_by })).resolves.toMatchObject({
      recovery: { kind: "buy_credits", canManageBilling: true, hasByok: false },
    });
    await org.updateBillingState({ billing_credit_purchase_total_cents: 100 });
    await org.setLlmProviderConfig("openai", "encrypted-key", "{}", info.created_by);
    const { userId } = await createUser(testEnv, `member-${crypto.randomUUID()}@example.test`, "password123", "Member");
    await org.addMember(userId, "member", info.created_by);
    await expect(org.reserveCamelCodeDailyMessage({ ...request("credits"), userId })).resolves.toMatchObject({
      recovery: { kind: "switch_model", canManageBilling: false, hasByok: true },
    });
  });

  it("does not infer an exemption from a solo creator or query UserDO", async () => {
    const personal = await fixture("team");
    const info = (await personal.getInfo())!;
    await updateUserProfile(testEnv, info.created_by, { is_superuser: true });
    const events: Array<{ blobs?: string[] }> = [];
    await runInDurableObject(personal, (instance) => {
      const internals = instance as unknown as { env: Record<string, unknown> };
      internals.env = {
        ...internals.env,
        USER: { idFromName: () => { throw new Error("Allowance must not call UserDO"); } },
        OBSERVABILITY_EVENTS: { writeDataPoint: (event: { blobs: string[] }) => events.push(event) },
      };
    });
    await expect(personal.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ limit: 900, count: 0 });
    await expect(personal.reserveCamelCodeDailyMessage(request("personal"))).resolves.toMatchObject({ limit: 900, count: 1 });
    expect(events.filter((event) => event.blobs?.[0] === "camel_code_daily_limit_exemption")).toEqual([]);
  });

  it.each(["id", "slug"] as const)("exempts configured org %s without a lookup and logs only admissions", async (match) => {
    const org = await fixture();
    const info = (await org.getInfo())!;
    const events: Array<{ blobs?: string[] }> = [];
    const value = match === "id" ? info.id : info.slug;
    await runInDurableObject(org, (instance) => {
      const internals = instance as unknown as { env: Record<string, unknown> };
      internals.env = {
        ...internals.env,
        CAMEL_CODE_LIMIT_EXEMPT_ORG_IDS: `unrelated, , ${value} ,another-org`,
        USER: { idFromName: () => { throw new Error("Allowance must not call UserDO"); } },
        OBSERVABILITY_EVENTS: { writeDataPoint: (event: { blobs: string[] }) => events.push(event) },
      };
    });
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ limit: null, count: 0 });
    expect(events).toEqual([]);
    await expect(org.reserveCamelCodeDailyMessage(request("staff"))).resolves.toMatchObject({ allowed: true, limit: null, count: 0 });
    expect(events.filter((event) => event.blobs?.[0] === "camel_code_daily_limit_exemption").map((event) => event.blobs?.[3]))
      .toEqual(["configured_org"]);
    await expect(org.getCamelCodeDailyAllowance(NOW)).resolves.toMatchObject({ limit: null, count: 0 });
    expect(events.filter((event) => event.blobs?.[0] === "camel_code_daily_limit_exemption")).toHaveLength(1);
  });

  it("does not match partial org IDs or slugs in the exemption list", async () => {
    const org = await fixture();
    const info = (await org.getInfo())!;
    await runInDurableObject(org, (instance) => {
      const internals = instance as unknown as { env: Record<string, unknown> };
      internals.env = { ...internals.env, CAMEL_CODE_LIMIT_EXEMPT_ORG_IDS: `${info.id}-other,${info.slug}-other` };
    });
    await expect(org.reserveCamelCodeDailyMessage(request("ordinary"))).resolves.toMatchObject({ limit: 25, count: 1 });
  });

  it("claims each channel refusal notice atomically and expires old claims", async () => {
    const org = await fixture();
    const notice = { kind: "slack", workspaceId: "workspace", messageId: "event", nowMs: NOW };
    await expect(org.hasCamelCodeLimitNotice(notice)).resolves.toBe(false);
    const concurrent = await Promise.all(Array.from({ length: 4 }, () => org.claimCamelCodeLimitNotice(notice)));
    expect(concurrent.filter(Boolean)).toHaveLength(1);
    await expect(org.hasCamelCodeLimitNotice(notice)).resolves.toBe(true);
    await expect(org.hasCamelCodeLimitNotice({ ...notice, nowMs: NOW + DAY })).resolves.toBe(true);
    await expect(org.hasCamelCodeLimitNotice({ ...notice, nowMs: NOW + 8 * DAY })).resolves.toBe(false);
    await expect(org.claimCamelCodeLimitNotice({ ...notice, nowMs: NOW + 8 * DAY })).resolves.toBe(true);
    await runInDurableObject(org, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT * FROM camel_code_limit_notices").toArray()).toHaveLength(1);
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

  it("deletes threads and purges orgs if optional allowance tables are missing", async () => {
    for (const purge of [false, true]) {
      const org = await fixture();
      const info = (await org.getInfo())!;
      const workspace = (await org.getWorkspaces())[0];
      const thread = await org.createThread(workspace.id, "Delete without counters", info.created_by);
      await runInDurableObject(org, (_instance, state) => {
        for (const table of ["camel_code_message_attempts", "camel_code_message_receipts", "camel_code_daily_usage", "camel_code_limit_notices"]) {
          state.storage.sql.exec(`DROP TABLE ${table}`);
        }
      });
      if (purge) {
        await expect(org.hardDeleteOrg(info.created_by)).resolves.toBeUndefined();
        await expect(org.getInfo()).resolves.toBeNull();
      } else {
        await expect(org.deleteThread(thread.id)).resolves.toBe(true);
        await expect(org.getThread(thread.id)).resolves.toBeNull();
      }
    }
    expect(() => ignoreMissingAllowanceTable(() => { throw new Error("no such table: camel_code_message_receipts"); })).not.toThrow();
    expect(() => ignoreMissingAllowanceTable(() => { throw new Error("disk full"); })).toThrow("disk full");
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
      // The goal cancellation confirmation migration advances OrgDO to v60.
      expect(state.storage.kv.get("schemaVersion")).toBe(60);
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
      await expect(awaitRpc(org.getCamelCodeDailyAllowance(NOW))).rejects.toThrow();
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
      // The goal cancellation confirmation migration advances OrgDO to v60.
      expect(state.storage.kv.get("schemaVersion")).toBe(60);
    });
  });
});
