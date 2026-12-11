import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import type { TestEnv } from "./test-helpers";

async function fixture() {
  const id = crypto.randomUUID();
  const namespace = (env as unknown as TestEnv).ORG;
  const org = namespace.get(namespace.idFromName(id));
  await org.createOrg(id, "Run slots", "owner");
  await org.updateBillingState({ billing_plan: "starter", billing_status: "active" });
  const reserve = (agentId: string, appId = "app") => org.reserveAppAgentRunSlot({ appId, agentId });
  const take = async (agentId: string) => {
    const result = await reserve(agentId);
    if (!result.ok || !result.slotId) throw new Error("Expected a reserved slot");
    return result.slotId;
  };
  const rows = () => runInDurableObject(org, (_, state) =>
    state.storage.sql.exec<{ slot_id: string; lease_expires_at: number; created_at: number }>(
      "SELECT slot_id, lease_expires_at, created_at FROM app_agent_run_slots ORDER BY slot_id",
    ).toArray());
  return { org, reserve, take, rows };
}

it("atomically admits runs across apps up to the current org limit and skips unlimited orgs", async () => {
  const { reserve, org, rows } = await fixture();
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => reserve("agent-" + i, "app-" + i)));
  expect(results.filter(r => r.ok)).toHaveLength(3);
  expect(results.filter(r => !r.ok)).toEqual(Array(5).fill({ ok: false, active: 3, limit: 3 }));

  await org.updateBillingState({ billing_plan: "pro", billing_status: "active" });
  expect((await reserve("next")).ok).toBe(true);
  await org.updateBillingState({ billing_status: "enterprise" });
  for (let i = 0; i < 12; i++) expect(await reserve("enterprise")).toEqual({ ok: true, slotId: null });
  expect(await rows()).toHaveLength(4);
});

it("reclaims expired reservations and bound runs and refreshes only the agent's live bound slots", async () => {
  const { take, rows, org, reserve } = await fixture();
  const first = await take("a");
  const second = await take("a");
  const pending = await take("a");
  for (const row of await rows()) expect(row.lease_expires_at - row.created_at).toBe(120_000);
  const beforeBind = Date.now();
  await org.bindAppAgentRunSlot(first, "one");
  await org.bindAppAgentRunSlot(second, "two");
  const bound = (await rows()).find(r => r.slot_id === first)!;
  expect(bound.lease_expires_at).toBeGreaterThanOrEqual(beforeBind + 900_000);
  expect(bound.lease_expires_at).toBeLessThanOrEqual(Date.now() + 900_000);
  const soon = Date.now() + 30_000;
  await runInDurableObject(org, (_, state) => {
    state.storage.sql.exec("UPDATE app_agent_run_slots SET lease_expires_at = ?", soon);
    state.storage.sql.exec("UPDATE app_agent_run_slots SET lease_expires_at = 0 WHERE slot_id = ?", second);
  });
  await org.refreshAppAgentRunSlots("other");
  expect((await rows()).find(r => r.slot_id === first)?.lease_expires_at).toBe(soon);
  await org.refreshAppAgentRunSlots("a");
  const leases = Object.fromEntries((await rows()).map(r => [r.slot_id, r.lease_expires_at]));
  expect(leases).toEqual({ [first]: expect.any(Number), [second]: 0, [pending]: soon });
  expect(leases[first]).toBeGreaterThanOrEqual(beforeBind + 900_000);
  await take("replacement");
  expect(await reserve("too many")).toEqual({ ok: false, active: 3, limit: 3 });
  await runInDurableObject(org, (_, state) => {
    state.storage.sql.exec("UPDATE app_agent_run_slots SET lease_expires_at = 0 WHERE slot_id = ?", pending);
  });
  await take("after expired reservation");
});

it("releases by either id, tolerates repeat deliveries and handles a webhook that beats bind", async () => {
  const { take, org, rows } = await fixture();
  const original = await take("a");
  const duplicate = await take("a");
  await org.bindAppAgentRunSlot(original, "same-run");
  await org.bindAppAgentRunSlot(duplicate, "same-run");
  expect((await rows()).map(r => r.slot_id)).toEqual([original]);
  const early = await take("a");
  for (let i = 0; i < 2; i++) await org.releaseAppAgentRunSlot({ runId: "finished-early" });
  await org.bindAppAgentRunSlot(early, "finished-early");
  expect((await rows()).map(r => r.slot_id)).toEqual([original]);
  const pending = await take("b");
  for (let i = 0; i < 2; i++) {
    await org.releaseAppAgentRunSlot({ slotId: pending });
    await org.releaseAppAgentRunSlot({ runId: "same-run" });
  }
  expect(await rows()).toEqual([]);
});
