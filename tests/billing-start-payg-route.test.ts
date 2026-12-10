import { beforeEach, describe, expect, it, vi } from "vitest";

const { requireOrgAdmin, activatePayAsYouGoPlan } = vi.hoisted(() => ({
  requireOrgAdmin: vi.fn(),
  activatePayAsYouGoPlan: vi.fn(),
}));
vi.mock("@/lib/auth.server", () => ({
  requireAuthContext: async () => ({ currentOrg: { id: "org-1" } }),
  requireOrgAdmin,
}));
vi.mock("@/lib/billing.server", () => ({ activatePayAsYouGoPlan }));
vi.mock("@/lib/cloudflare.server", () => ({ getEnv: () => ({}) }));

import { action } from "@/routes/api/billing.start-payg";

function startPayg(scopeOrgId?: string) {
  const body = new FormData();
  body.set("plan", "payg");
  if (scopeOrgId) body.set("scopeOrgId", scopeOrgId);
  return action({
    request: new Request("https://camelai.dev/api/billing/start-payg", { method: "POST", body }),
    context: {},
  } as never);
}

describe("Pay as you go activation", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([undefined, "other-org"])("rejects scope %s before authorizing or activating", async orgId => {
    const response = await startPayg(orgId);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "stale_scope" });
    expect(requireOrgAdmin).not.toHaveBeenCalled();
    expect(activatePayAsYouGoPlan).not.toHaveBeenCalled();
  });

  it.each([undefined, "unparseable"])("rejects a POST with body %s as stale", async body => {
    const response = await action({
      request: new Request("https://camelai.dev/api/billing/start-payg", { method: "POST", body }),
      context: {},
    } as never);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "stale_scope" });
    expect(requireOrgAdmin).not.toHaveBeenCalled();
    expect(activatePayAsYouGoPlan).not.toHaveBeenCalled();
  });

  it("authorizes and activates the rendered organization", async () => {
    const response = await startPayg("org-1");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ success: true });
    expect(requireOrgAdmin).toHaveBeenCalledWith(expect.anything(), {}, "org-1");
    expect(activatePayAsYouGoPlan).toHaveBeenCalledWith({ env: {}, org: { id: "org-1" } });
  });
});
