import { describe, expect, it, vi } from "vitest";
import { acceptInvitation, getInvitation } from "@/lib/auth-do";
import type { AuthEnv } from "@/lib/auth-helpers";
import type { Organization } from "@/types";

function buildEnv(options: {
  orgInfo: Organization | null;
  invitation: { id: string; email: string; role: string } | null;
  acceptResult?: boolean;
}) {
  const orgStub = {
    getInvitation: vi.fn(async () => options.invitation),
    getInfo: vi.fn(async () => options.orgInfo),
    acceptInvitationAtomic: vi.fn(async () => options.acceptResult ?? true),
  };

  const userStub = {
    addOrg: vi.fn(async () => undefined),
    setOrphaned: vi.fn(async () => undefined),
  };

  const env = {
    ORG: {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn(() => orgStub),
    },
    USER: {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn(() => userStub),
    },
    WORKSPACE: {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn(() => ({})),
    },
    SESSIONS: {} as KVNamespace,
    EMAIL_TO_USER: {} as KVNamespace,
    APP_KV: { get: async () => null },
  } as unknown as AuthEnv;

  return { env, orgStub, userStub };
}

describe("auth-do invitations", () => {
  it("getInvitation returns null when org is archived", async () => {
    const archivedOrg: Organization = {
      id: "org-archived",
      name: "Archived Org",
      slug: "archived-org-org",
      created_at: Date.now(),
      created_by: "user-1",
      billing_status: "inactive",
      billing_customer_id: null,
      billing_subscription_id: null,
      billing_subscription_status: null,
      billing_trial_started_at: null,
      billing_trial_ends_at: null,
      billing_credit_purchase_total_cents: 0,
      billing_credit_grant_total_cents: 0,
      billing_trial_credit_grant_cents: 0,
      billing_trial_credit_granted_at: null,
      billing_last_included_credit_invoice_id: null,
      billing_credit_usage_started_at: null,
      archived: true,
      archived_at: Date.now(),
      archived_by: "user-1",
    };

    const { env } = buildEnv({
      orgInfo: archivedOrg,
      invitation: { id: "inv-1", email: "invitee@example.com", role: "member" },
    });

    const invitation = await getInvitation(env, archivedOrg.id, "inv-1");
    expect(invitation).toBeNull();
  });

  it("acceptInvitation rejects archived org invitations", async () => {
    const archivedOrg: Organization = {
      id: "org-archived",
      name: "Archived Org",
      slug: "archived-org-org",
      created_at: Date.now(),
      created_by: "user-1",
      billing_status: "inactive",
      billing_customer_id: null,
      billing_subscription_id: null,
      billing_subscription_status: null,
      billing_trial_started_at: null,
      billing_trial_ends_at: null,
      billing_credit_purchase_total_cents: 0,
      billing_credit_grant_total_cents: 0,
      billing_trial_credit_grant_cents: 0,
      billing_trial_credit_granted_at: null,
      billing_last_included_credit_invoice_id: null,
      billing_credit_usage_started_at: null,
      archived: true,
      archived_at: Date.now(),
      archived_by: "user-1",
    };

    const { env, orgStub } = buildEnv({
      orgInfo: archivedOrg,
      invitation: { id: "inv-1", email: "invitee@example.com", role: "member" },
    });

    await expect(acceptInvitation(
      new Request("https://camelai.test"),
      env,
      { user_id: "user-2", org_id: "another-org" },
      archivedOrg.id,
      "inv-1",
    )).rejects.toMatchObject({ status: 403 });
    expect(orgStub.acceptInvitationAtomic).not.toHaveBeenCalled();
  });
});
