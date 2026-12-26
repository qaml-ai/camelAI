import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { PiContainerTools } from "../src/pi-container-tools";
import {
  ProjectFilesystemClient,
  WorkspaceFilesystemClient,
  type WorkspaceFilesystemEnv,
} from "../src/workspace-filesystem-do";

const sql = "supabase/drafts/bosque_verified_rewards.sql";
const script = "arcade-verifier/cloudflare.mjs";
const files = ["README.md", "public/index.html", sql, script];

describe.each(["project", "workspace"] as const)("%s search paths", (location) => {
  async function fixture() {
    const bindings = env as unknown as WorkspaceFilesystemEnv;
    const id = crypto.randomUUID();
    const store = location === "project"
      ? new ProjectFilesystemClient(bindings, id)
      : new WorkspaceFilesystemClient(bindings, id);
    const tools = new PiContainerTools(store);
    const target = location === "project" ? { location, project: "demo" } : { location };
    for (const file of files) {
      await tools.callTool("write", { ...target, path: file, content: `before\nhit ${file}\nafter` });
    }
    async function checkPaths(text: string, expected: string[]) {
      const paths = text.split("\n").map(line => line.split(":")[0]);
      expect(paths.sort()).toEqual([...expected].sort());
      for (const path of paths) {
        await expect(tools.callTool("read", { ...target, path }))
          .resolves.toMatchObject({ text: `before\nhit ${path}\nafter` });
      }
    }
    return { tools, target, checkPaths };
  }

  it.each([undefined, ".", "/"])("searches from root with path %s", async path => {
    const { tools, target, checkPaths } = await fixture();
    const args = path === undefined ? target : { ...target, path };
    const grep = await tools.callTool("grep", { ...args, pattern: "hit", context: 3 });
    await checkPaths(grep.text, files);
    const find = await tools.callTool("find", { ...args, pattern: "*bosque_verified_rewards.sql" });
    await checkPaths(find.text, [sql]);
  });

  it("matches globs within the scope while preserving the full path", async () => {
    const { tools, target, checkPaths } = await fixture();
    const args = { ...target, path: "supabase" };
    const find = await tools.callTool("find", { ...args, pattern: "drafts/*.sql" });
    await checkPaths(find.text, [sql]);
    const grep = await tools.callTool("grep", { ...args, pattern: "hit", glob: "drafts/*.sql" });
    await checkPaths(grep.text, [sql]);
  });

  it.each([
    ["public", "public/index.html", "*.html"],
    ["supabase/drafts", sql, "*.sql"],
    [script, script, "*.mjs"],
  ])("keeps the scope prefix for %s in every mode", async (path, file, glob) => {
    const { tools, target, checkPaths } = await fixture();
    for (const [output_mode, suffix] of [["content", `:2: hit ${file}`], ["files_with_matches", ""], ["count", ":1"]]) {
      const grep = await tools.callTool("grep", { ...target, path, pattern: "hit", glob, output_mode });
      expect(grep.text).toBe(file + suffix);
      await checkPaths(grep.text, [file]);
    }
    const find = await tools.callTool("find", { ...target, path, pattern: glob });
    await checkPaths(find.text, [file]);
  });
});
