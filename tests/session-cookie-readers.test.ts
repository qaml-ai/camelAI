import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The session cookie's org/workspace are only the browser's default. A request
 * acts on the workspace its tab names (X-Camel-Org / X-Camel-Workspace), which
 * the shared resolver (src/lib/tab-workspace.server.ts) checks. Code that reads
 * the cookie directly skips that and acts on whatever workspace another tab
 * selected last, so only the auth modules may do it.
 */
const ALLOWED = new Set([
  "src/lib/auth.server.ts",
  "src/lib/cookies.server.ts",
  "src/routes/api/auth.logout.ts",
  // Email verification compares only the signed-in user, never its org/workspace.
  "src/routes/api/auth.verify-email.ts",
  "workers/main/src/cookies.ts",
  "workers/main/src/helpers/auth.ts",
  // Private-app sign-in targets the app's org from its own state, never the session's.
  "workers/main/src/routes/worker-auth.ts",
]);

const root = join(__dirname, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe("session cookie readers", () => {
  it("reads the signed session cookie only in the auth modules", () => {
    const readers = [...sourceFiles(join(root, "src")), ...sourceFiles(join(root, "workers/main/src"))]
      .filter((path) => readFileSync(path, "utf8").includes("getSignedSessionFromRequest"))
      .map((path) => relative(root, path))
      .sort();
    expect(readers.filter((path) => !ALLOWED.has(path))).toEqual([]);
  });
});
