import { expect, it } from "vitest";
import { createExecutionContext, env } from "cloudflare:test";
import app from "../src/index";
import type { Env } from "../src/types";

const get = (path: string) =>
  app.fetch(new Request("https://camelai.dev" + path), env as unknown as Env, createExecutionContext());

it("serves main-worker pages that only camelAI itself may frame", async () => {
  // A Worker-native HTML page (the private-app sign-in error page).
  const page = await get("/auth/worker");
  expect(page.headers.get("Content-Type")).toContain("text/html");
  expect(page.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'self'");
  expect(page.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
  expect(page.headers.get("Cache-Control")).toBe("no-store");

  // Plain responses, and the door that answers before the route table, too.
  for (const path of ["/agents/x", "/__scan/login"]) {
    const response = await get(path);
    expect(response.status).toBe(404);
    expect(response.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
  }
});
