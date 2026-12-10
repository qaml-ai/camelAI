import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Organization } from "@/types";

const requireAuthContextMock = vi.fn();
const requireOrgAdminMock = vi.fn();
const getAuthEnvMock = vi.fn((env) => env);
const getEnvMock = vi.fn();
const setWorkspaceAccessMock = vi.fn();
const updateInvitationWorkspaceAccessMock = vi.fn();
const archiveWorkspaceMock = vi.fn();
const deleteWorkspaceIntegrationRecordMock = vi.fn();

vi.mock("@/lib/auth.server", () => ({
  requireAuthContext: requireAuthContextMock,
  requireOrgAdmin: requireOrgAdminMock,
  getAuthEnv: getAuthEnvMock,
}));

vi.mock("@/lib/cloudflare.server", () => ({
  getEnv: getEnvMock,
}));

vi.mock("@/lib/auth-do", () => ({
  createInvitations: vi.fn(),
  removeOrgMember: vi.fn(),
  updateOrgMemberRole: vi.fn(),
  transferOrgOwnership: vi.fn(),
  setWorkspaceAccess: setWorkspaceAccessMock,
  updateInvitationWorkspaceAccess: updateInvitationWorkspaceAccessMock,
  getOrgMembersWithWorkspaceAccess: vi.fn(),
  getOrgInvitations: vi.fn(),
  listOrgWorkspaces: vi.fn(),
  createWorkspace: vi.fn(),
  archiveWorkspace: archiveWorkspaceMock,
  deleteWorkspaceIntegrationRecord: deleteWorkspaceIntegrationRecordMock,
  listWorkspaceIntegrationRecords: vi.fn(),
}));

const { action: teamAction } = await import(
  "@/routes/_app.settings.organization.team"
);
const { action: workspacesAction } = await import(
  "@/routes/_app.settings.organization.workspaces"
);
const { action: connectionsSettingsAction } = await import(
  "@/routes/_app.settings.workspace.connections"
);
const { applyCreditsCheckoutCompleted } = await import("@/lib/billing.server");

function makeFormRequest(url: string, fields: Record<string, string>): Request {
  const formData = new FormData();
  formData.set("scopeOrgId", "org_attacker");
  if (url.endsWith("/workspace/connections")) formData.set("scopeWorkspaceId", "ws_attacker");
  for (const [key, value] of Object.entries(fields)) {
    formData.set(key, value);
  }
  return new Request(url, {
    method: "POST",
    body: formData,
  });
}

describe("settings route org-scoping security guards", () => {
  const env = { ORG: {} };

  beforeEach(() => {
    vi.clearAllMocks();
    getEnvMock.mockReturnValue(env);
    requireOrgAdminMock.mockResolvedValue(undefined);
    requireAuthContextMock.mockResolvedValue({
      currentOrg: { id: "org_attacker" },
      currentWorkspace: { id: "ws_attacker" },
      user: { id: "user_attacker", email: "attacker@example.com" },
      orgs: [{ org_id: "org_attacker", role: "owner" }],
    });
  });

  it("passes expectedOrgId and requireAdminActor to setWorkspaceAccess and returns 403 on cross-org workspaceId", async () => {
    setWorkspaceAccessMock.mockRejectedValueOnce(
      new Error("Workspace does not belong to this organization"),
    );

    const response = (await teamAction({
      request: makeFormRequest(
        "https://camelai.test/settings/organization/team",
        {
          intent: "updateWorkspaceAccess",
          userId: "user_attacker",
          workspaceId: "ws_victim",
          access: "full",
        },
      ),
      context: {},
    } as never)) as Response;

    expect(setWorkspaceAccessMock).toHaveBeenCalledWith(
      env,
      "ws_victim",
      "user_attacker",
      "full",
      "user_attacker",
      {
        expectedOrgId: "org_attacker",
        requireAdminActor: true,
      },
    );
    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Workspace does not belong to this organization",
    });
  });

  it("returns 400 when updateWorkspaceAccess targets a non-member or invalid access level", async () => {
    setWorkspaceAccessMock.mockRejectedValueOnce(
      new Error("User is not a member of this organization"),
    );

    const nonMemberResponse = (await teamAction({
      request: makeFormRequest(
        "https://camelai.test/settings/organization/team",
        {
          intent: "updateWorkspaceAccess",
          userId: "user_outsider",
          workspaceId: "ws_attacker",
          access: "full",
        },
      ),
      context: {},
    } as never)) as Response;

    expect(nonMemberResponse).toBeInstanceOf(Response);
    expect(nonMemberResponse.status).toBe(400);

    const badAccessResponse = (await teamAction({
      request: makeFormRequest(
        "https://camelai.test/settings/organization/team",
        {
          intent: "updateWorkspaceAccess",
          userId: "user_attacker",
          workspaceId: "ws_attacker",
          access: "superadmin",
        },
      ),
      context: {},
    } as never)) as Response;

    expect(badAccessResponse).toBeInstanceOf(Response);
    expect(badAccessResponse.status).toBe(400);
    expect(setWorkspaceAccessMock).toHaveBeenCalledTimes(1);
  });

  it("returns 403 when updateInvitationWorkspaceAccess targets a cross-org workspaceId", async () => {
    updateInvitationWorkspaceAccessMock.mockRejectedValueOnce(
      new Error("Workspace does not belong to this organization"),
    );

    const response = (await teamAction({
      request: makeFormRequest(
        "https://camelai.test/settings/organization/team",
        {
          intent: "updateInvitationWorkspaceAccess",
          invitationId: "inv_1",
          workspaceId: "ws_victim",
          access: "none",
        },
      ),
      context: {},
    } as never)) as Response;

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(403);
  });

  it("passes expectedOrgId to archiveWorkspace and returns 403 on cross-org workspaceId", async () => {
    archiveWorkspaceMock.mockRejectedValueOnce(
      new Error("Workspace does not belong to this organization"),
    );

    const response = (await workspacesAction({
      request: makeFormRequest(
        "https://camelai.test/settings/organization/workspaces",
        {
          intent: "archiveWorkspace",
          workspaceId: "ws_victim",
        },
      ),
      context: {},
    } as never)) as Response;

    expect(archiveWorkspaceMock).toHaveBeenCalledWith(
      env,
      "ws_victim",
      "user_attacker",
      { expectedOrgId: "org_attacker" },
    );
    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(403);
  });

  it("passes expectedOrgId to deleteWorkspaceIntegrationRecord and returns 403 on cross-org workspaceId", async () => {
    deleteWorkspaceIntegrationRecordMock.mockRejectedValueOnce(
      new Error("Workspace does not belong to this organization"),
    );

    const response = (await connectionsSettingsAction({
      request: makeFormRequest(
        "https://camelai.test/settings/workspace/connections",
        {
          intent: "deleteIntegration",
          workspaceId: "ws_victim",
          integrationId: "int_victim",
        },
      ),
      context: {},
    } as never)) as Response;

    expect(deleteWorkspaceIntegrationRecordMock).toHaveBeenCalledWith(
      env,
      "ws_victim",
      "int_victim",
      "user_attacker",
      { expectedOrgId: "org_attacker" },
    );
    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(403);
  });
});

describe("applyCreditsCheckoutCompleted discount handling", () => {
  function makeBillingEnv() {
    const applyCreditCheckout = vi.fn(
      async (_sessionId: string, amountCents: number, customerId: string | null) => ({
        org: {
          id: "org_1",
          name: "Test Org",
          slug: "test-org",
          billing_credit_purchase_total_cents: amountCents,
          billing_customer_id: customerId,
        } as unknown as Organization,
        credited: true,
      }),
    );

    return {
      env: {
        ORG: {
          idFromName: vi.fn((id: string) => id),
          get: vi.fn(() => ({ applyCreditCheckout })),
        },
      },
      applyCreditCheckout,
    };
  }

  it("subtracts promotion code discount from amount_subtotal and excludes tax", async () => {
    const { env, applyCreditCheckout } = makeBillingEnv();

    const org = await applyCreditsCheckoutCompleted(env as never, {
      id: "cs_discount_tax",
      mode: "payment",
      payment_status: "paid",
      customer: "cus_1",
      amount_subtotal: 10000,
      amount_total: 5500,
      total_details: {
        amount_discount: 5000,
        amount_tax: 500,
      },
      metadata: {
        org_id: "org_1",
        purchase_type: "credits",
      },
    });

    expect(applyCreditCheckout).toHaveBeenCalledWith("cs_discount_tax", 5000, "cus_1");
    expect(org?.billing_credit_purchase_total_cents).toBe(5000);
  });

  it("grants zero credits when a 100% discount coupon reduces net payment to 0", async () => {
    const { env, applyCreditCheckout } = makeBillingEnv();

    const org = await applyCreditsCheckoutCompleted(env as never, {
      id: "cs_full_discount",
      mode: "payment",
      payment_status: "paid",
      customer: "cus_1",
      amount_subtotal: 10000,
      amount_total: 0,
      total_details: {
        amount_discount: 10000,
        amount_tax: 0,
      },
      metadata: {
        org_id: "org_1",
        purchase_type: "credits",
      },
    });

    expect(org).toBeNull();
    expect(applyCreditCheckout).not.toHaveBeenCalled();
  });

  it("excludes sales tax when no discount was applied", async () => {
    const { env, applyCreditCheckout } = makeBillingEnv();

    await applyCreditsCheckoutCompleted(env as never, {
      id: "cs_tax_only",
      mode: "payment",
      payment_status: "paid",
      customer: "cus_1",
      amount_subtotal: 2500,
      amount_total: 2700,
      total_details: {
        amount_discount: 0,
        amount_tax: 200,
      },
      metadata: {
        org_id: "org_1",
        purchase_type: "credits",
      },
    });

    expect(applyCreditCheckout).toHaveBeenCalledWith("cs_tax_only", 2500, "cus_1");
  });

  it("caps credited amount at amount_total when total_details is absent", async () => {
    const { env, applyCreditCheckout } = makeBillingEnv();

    await applyCreditsCheckoutCompleted(env as never, {
      id: "cs_no_details_discount",
      mode: "payment",
      payment_status: "paid",
      customer: "cus_1",
      amount_subtotal: 10000,
      amount_total: 4000,
      metadata: {
        org_id: "org_1",
        purchase_type: "credits",
      },
    });

    expect(applyCreditCheckout).toHaveBeenCalledWith(
      "cs_no_details_discount",
      4000,
      "cus_1",
    );
  });
});
