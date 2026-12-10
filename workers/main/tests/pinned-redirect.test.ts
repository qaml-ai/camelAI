import { expect, it, vi } from "vitest";
import { createExecutionContext, env } from "cloudflare:test";
import app from "../src/index";
import type { Env } from "../src/types";
import { guardPinnedRedirects } from "../src/helpers/pinned-redirect";

it.each([
  ["X-Camel-Org", "//other.example/path", 409],
  ["X-Camel-Workspace", "https://other.example/path", 409],
  ["X-Camel-Org", "/same-origin", 307],
  ["", "https://other.example/path", 307],
])("applies the redirect guard for %s to %s", async (pin, location, status) => {
  const route = vi.fn(async () => new Response(null, { status: 307, headers: { Location: location } }));
  const request = new Request("https://app.example/start", { method: "POST", headers: pin ? { [pin]: "value" } : {} });
  const result = await guardPinnedRedirects(route)(request, {}, {});
  expect(route).toHaveBeenCalledTimes(1);
  expect(result.status).toBe(status);
  expect(result.headers.get("Location")).toBe(status === 409 ? null : location);
  if (!pin) expect(result.headers.get("Vary")).toContain("X-Camel-Org");
  if (status === 409) expect(await result.json()).toMatchObject({ code: "pinned_cross_origin_redirect" });
});

it("guards the main fetch handler's native OAuth redirects", async () => {
  const bindings = { ...env, GOOGLE_CLIENT_ID: "test" } as unknown as Env;
  const get = (path: string, headers?: HeadersInit) =>
    app.fetch(new Request("https://camelai.dev" + path, { headers }), bindings, createExecutionContext());
  const pinned = await get("/api/auth/google", { "X-Camel-Org": "org" });
  expect(pinned.status).toBe(409);
  expect(pinned.headers.has("Location")).toBe(false);
  const navigation = await get("/api/auth/google");
  expect(new URL(navigation.headers.get("Location")!).origin).toBe("https://accounts.google.com");
  expect(navigation.headers.get("Set-Cookie")).toBeTruthy();
  const local = await get("/api/auth/google/callback", { "X-Camel-Workspace": "ws" });
  expect(local.headers.get("Location")).toContain("https://camelai.dev/login");
});
