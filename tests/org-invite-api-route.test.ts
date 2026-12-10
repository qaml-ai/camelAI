import { beforeEach, describe, expect, it, vi } from "vitest";

const getEnvMock = vi.fn();
const getAuthEnvMock = vi.fn((env) => env);
const requirePathOrgSessionMock = vi.fn();
const createInvitationsMock = vi.fn();
const sendOrgInvitationEmailMock = vi.fn();

vi.mock("@/lib/cloudflare.server", () => ({
  getEnv: getEnvMock,
}));

vi.mock("@/lib/auth-helpers", () => ({
  getAuthEnv: getAuthEnvMock,
}));

vi.mock("@/lib/auth.server", () => ({
  requirePathOrgSession: requirePathOrgSessionMock,
}));

vi.mock("@/lib/auth-do", () => ({
  createInvitations: createInvitationsMock,
  getInvitation: vi.fn(),
}));

vi.mock("@/lib/email.server", () => ({
  buildInvitationUrl: (_baseUrl: string, orgId: string, invitationId: string) =>
    `https://camelai.test/invitations/${orgId}/${invitationId}`,
  resolveAppBaseUrl: () => "https://camelai.test",
  sendOrgInvitationEmail: sendOrgInvitationEmailMock,
}));

const { action } = await import("@/routes/api/orgs.$id.invite");

function makeRequest(role = "member") {
  return new Request("https://camelai.test/api/orgs/org_team/invite", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "new@example.com", role }),
  });
}

describe("legacy organization invitation API capacity guard", () => {
  const orgStub = {
    getInvitationByEmail: vi.fn(async () => null),
    getInfo: vi.fn(async () => ({
      id: "org_team",
      name: "Team Org",
      billing_status: "active",
      billing_plan: "team",
      billing_seat_count: 3,
      billing_subscription_id: "sub_team",
      billing_subscription_status: "active",
    })),
  };
  const env = {
    ORG: {
      idFromName: vi.fn((id: string) => id),
      get: vi.fn(() => orgStub),
    },
    USER: {
      idFromName: vi.fn((id: string) => id),
      get: vi.fn(() => ({
        getProfile: vi.fn(async () => ({
          id: "owner_123",
          email: "owner@example.com",
          name: "Owner",
        })),
      })),
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getEnvMock.mockReturnValue(env);
    requirePathOrgSessionMock.mockResolvedValue({ user_id: "owner_123" });
    sendOrgInvitationEmailMock.mockResolvedValue({ status: "sent" });
  });

  it("rejects a viewer invitation before creating or emailing it", async () => {
    const response = await action({
      request: makeRequest("viewer"),
      context: {},
      params: { id: "org_team" },
    } as never);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "The viewer role isn't available yet." });
    expect(createInvitationsMock).not.toHaveBeenCalled();
    expect(sendOrgInvitationEmailMock).not.toHaveBeenCalled();
  });

  it.each(["member", "admin"])("creates a %s invitation locally without a billing mutation", async (role) => {
    createInvitationsMock.mockResolvedValue([
      {
        id: "inv_new",
        email: "new@example.com",
        role,
        expires_at: 1_800_000_000_000,
      },
    ]);

    const response = await action({
      request: makeRequest(role),
      context: {},
      params: { id: "org_team" },
    } as never);

    expect(response.status).toBe(200);
    expect(createInvitationsMock).toHaveBeenCalledWith(
      env,
      "org_team",
      ["new@example.com"],
      role,
      "owner_123",
    );
    await expect(response.json()).resolves.toMatchObject({
      id: "inv_new",
      email: "new@example.com",
      role,
      email_delivery: "sent",
    });
  });

  it("returns a capacity conflict when OrgDO rejects the invitation", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    createInvitationsMock.mockRejectedValue(
      new Error("Your current billing plan includes 3 seats."),
    );

    const response = await action({
      request: makeRequest(),
      context: {},
      params: { id: "org_team" },
    } as never);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "insufficient_paid_seats",
      message: "Your current billing plan includes 3 seats.",
    });
    expect(sendOrgInvitationEmailMock).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
