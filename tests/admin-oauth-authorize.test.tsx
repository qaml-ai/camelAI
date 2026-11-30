import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const mockRequireUserContext = vi.fn();
const mockCanUseSuperuserAccess = vi.fn();

vi.mock("@/lib/auth.server", () => ({
  requireUserContext: (...args: unknown[]) => mockRequireUserContext(...args),
  canUseSuperuserAccess: (...args: unknown[]) => mockCanUseSuperuserAccess(...args),
}));

import AdminMcpAuthorizePage, {
  formatAdminOAuthRedirectDestination,
  loader,
} from "@/routes/api/admin.oauth.authorize";

function createMockKV(initial: Record<string, string> = {}): KVNamespace {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    async get(key: string): Promise<string | null> {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string): Promise<void> {
      store.set(key, value);
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
  } as unknown as KVNamespace;
}

describe("admin.oauth.authorize consent screen", () => {
  it("formats HTTP(S) and custom-scheme redirect destinations cleanly", () => {
    expect(
      formatAdminOAuthRedirectDestination("https://claude.ai/api/mcp/auth_callback"),
    ).toBe("https://claude.ai");
    expect(
      formatAdminOAuthRedirectDestination("http://localhost:8787/callback"),
    ).toBe("http://localhost:8787");
    expect(
      formatAdminOAuthRedirectDestination("cursor://anysphere.cursor-mcp/oauth/callback"),
    ).toBe("cursor://anysphere.cursor-mcp");
  });

  it("loads and prominently renders registered client name, client ID, and redirect destination", async () => {
    mockRequireUserContext.mockResolvedValue({
      user: { id: "user_admin", name: "Ada Admin", email: "ada@camelai.com", is_superuser: true },
    });
    mockCanUseSuperuserAccess.mockReturnValue(true);

    const clientId = "admin_mcp_client_test123";
    const redirectUri = "https://www.cursor.com/agents/mcp/oauth/callback";
    const kv = createMockKV({
      [`admin_mcp_client:${clientId}`]: JSON.stringify({
        client_id: clientId,
        client_name: "Cursor Cloud Agent",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        created_at: Math.floor(Date.now() / 1000),
      }),
    });

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
      state: "state-123",
      scope: "admin:mcp",
      resource: "https://camelai.com/api/admin/mcp",
    });
    const request = new Request(
      `https://camelai.com/api/admin/oauth/authorize?${params.toString()}`,
    );

    const loaderData = await loader({
      request,
      context: {
        cloudflare: {
          env: {
            APP_KV: kv,
            USER: {} as never,
          },
        },
      },
      params: {},
    } as never);

    expect(loaderData).toMatchObject({
      clientId,
      clientName: "Cursor Cloud Agent",
      redirectUri,
      redirectDestination: "https://www.cursor.com",
      userName: "Ada Admin",
    });

    const html = renderToStaticMarkup(
      <AdminMcpAuthorizePage loaderData={loaderData as never} params={{}} matches={[] as never} />,
    );
    expect(html).toContain("Cursor Cloud Agent");
    expect(html).toContain(clientId);
    expect(html).toContain("https://www.cursor.com");
    expect(html).toContain(redirectUri);
  });

  it("handles malformed non-string client_name in stored KV record without crashing", async () => {
    mockRequireUserContext.mockResolvedValue({
      user: { id: "user_admin", name: "Ada Admin", email: "ada@camelai.com", is_superuser: true },
    });
    mockCanUseSuperuserAccess.mockReturnValue(true);

    const clientId = "admin_mcp_client_malformed";
    const redirectUri = "http://localhost:8787/callback";
    const kv = createMockKV({
      [`admin_mcp_client:${clientId}`]: JSON.stringify({
        client_id: clientId,
        client_name: 42,
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        created_at: Math.floor(Date.now() / 1000),
      }),
    });

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
      state: "state-456",
      scope: "admin:mcp",
      resource: "https://camelai.com/api/admin/mcp",
    });
    const request = new Request(
      `https://camelai.com/api/admin/oauth/authorize?${params.toString()}`,
    );

    const loaderData = await loader({
      request,
      context: {
        cloudflare: {
          env: {
            APP_KV: kv,
            USER: {} as never,
          },
        },
      },
      params: {},
    } as never);

    expect(loaderData).toMatchObject({
      clientId,
      clientName: null,
      redirectUri,
      redirectDestination: "http://localhost:8787",
    });

    const html = renderToStaticMarkup(
      <AdminMcpAuthorizePage loaderData={loaderData as never} params={{}} matches={[] as never} />,
    );
    expect(html).toContain("Unnamed MCP client");
    expect(html).toContain(clientId);
  });
});
