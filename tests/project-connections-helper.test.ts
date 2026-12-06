import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultProjectScaffoldFiles } from "../workers/main/src/project-scaffold";

// Exercises the exact app/lib/connections.ts a new project is seeded with.
type CreateConnections = (env: { CONNECTIONS: unknown }) => Record<string, any>;

let cwd: string;
let createConnections: CreateConnections;

beforeAll(async () => {
  const helper = defaultProjectScaffoldFiles("Connections", "crud", "connections").find(
    (file) => file.path === "/app/lib/connections.ts",
  );
  if (!helper) throw new Error("the crud scaffold no longer seeds /app/lib/connections.ts");
  // Vitest only loads modules inside the project root, so not the OS temp dir.
  const cacheDir = path.resolve("node_modules/.cache");
  mkdirSync(cacheDir, { recursive: true });
  cwd = mkdtempSync(path.join(cacheDir, "project-connections-helper-"));
  const target = path.join(cwd, "connections.ts");
  writeFileSync(target, helper.content);
  ({ createConnections } = await import(/* @vite-ignore */ target));
});

afterAll(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe("scaffold createConnections", () => {
  it("calls the service binding method without detaching it", async () => {
    const invoke = vi.fn(async function (this: unknown, request: unknown) {
      return { receiver: this, request };
    });
    const binding = {
      invoke,
      find: vi.fn(async () => ({ alias: "remoteMcpAdmin" })),
    };
    const connections = createConnections({ CONNECTIONS: binding });
    const admin = await binding.find();

    const result = await connections[admin.alias].getDashboardSummary({
      date: "2026-05-29",
    });

    expect(result).toEqual({
      receiver: binding,
      request: {
        connection: "remoteMcpAdmin",
        method: "getDashboardSummary",
        input: { date: "2026-05-29" },
      },
    });
  });

  it("routes other.fetch through invoke and reconstructs a Response", async () => {
    const invoke = vi.fn(async () => ({
      status: 200,
      statusText: "OK",
      headers: { "content-type": "application/json" },
      bodyText: '{"ok":true}',
      truncated: false,
    }));
    const connections = createConnections({ CONNECTIONS: { invoke } });

    const response = await connections.otherCloudflareAnalyticsReadOnly.fetch(
      "/client/v4/accounts/example/storage/kv/namespaces/example/keys",
      {
        method: "GET",
        headers: { Accept: "application/json" },
      },
    );

    expect(invoke).toHaveBeenCalledWith({
      connection: "otherCloudflareAnalyticsReadOnly",
      method: "fetch",
      input: {
        input: "/client/v4/accounts/example/storage/kv/namespaces/example/keys",
        init: {
          method: "GET",
          headers: { accept: "application/json" },
        },
      },
    });
    expect(response).toBeInstanceOf(Response);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });
});
