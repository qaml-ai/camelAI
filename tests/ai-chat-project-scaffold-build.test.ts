import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { defaultProjectScaffoldFiles } from "../workers/main/src/project-scaffold";

it("typechecks, builds and exercises the generated ai-chat Worker and client reducer", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "ai-chat-scaffold-build-"));
  try {
    for (const file of defaultProjectScaffoldFiles("Time & chat", "ai-chat", "time-chat")) {
      const target = path.join(cwd, file.path);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, file.content);
    }
    // Exercise the exact versions cached by the build image. Bun prunes the
    // union lock to the generated project's manifest during this install.
    copyFileSync(path.resolve("workers/main/project-build-sandbox-warmup/bun.lock"), path.join(cwd, "bun.lock"));
    execFileSync("bun", ["install", "--no-progress"], { cwd, stdio: "pipe" });
    // The generated build script runs route typegen and tsc before bundling the Worker.
    execFileSync("bun", ["run", "build"], { cwd, stdio: "pipe" });
    const manifest = JSON.parse(readFileSync(path.join(cwd, "build/server/wrangler.json"), "utf8"));
    expect(manifest.main).toBe("worker.js");
    // The browser hook test uses this repo's test-only DOM implementation.
    symlinkSync(path.resolve("node_modules/jsdom"), path.join(cwd, "node_modules/jsdom"), "dir");
    copyFileSync(path.resolve("tests/fixtures/ai-chat-scaffold.mjs"), path.join(cwd, "chat.test.mjs"));
    execFileSync(path.join(cwd, "node_modules/.bin/esbuild"), [
      "chat.test.mjs", "--bundle", "--platform=node", "--format=esm", "--packages=external",
      "--external:./build/server/worker.js", "--outfile=chat.test.bundle.mjs",
    ], { cwd, stdio: "pipe" });
    execFileSync(process.execPath, ["--test", "chat.test.bundle.mjs"], { cwd, stdio: "inherit" });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 120_000);
