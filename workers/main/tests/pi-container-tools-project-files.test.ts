import { describe, expect, it, vi } from "vitest";
import { Check } from "typebox/value";

import { __testing } from "../src/code-mode-tools";
import { PiContainerTools } from "../src/pi-container-tools";
import { agentMcpTools } from "../src/routes/agent-mcp";
import type { WorkspaceFileStoreLike, WorkspaceListEntry } from "../src/workspace-filesystem-do";

function fakeFileStore(files: Record<string, string>): WorkspaceFileStoreLike {
  const normalized = new Map(Object.entries(files).map(([path, content]) => [path.startsWith("/") ? path : `/${path}`, content]));
  return {
    exists: vi.fn(async (path: string) => ({
      exists: normalized.has(path),
      isFile: normalized.has(path),
      isDirectory: false,
      size: normalized.get(path)?.length,
    })),
    readFile: vi.fn(async (path: string) => {
      const content = normalized.get(path);
      return content == null
        ? { success: false, error: "File not found", code: "ENOENT" }
        : { success: true, content, encoding: "utf8" as const, isBinary: false, size: content.length };
    }),
    readFileStream: vi.fn(async () => ({ success: false, error: "not implemented" })),
    writeFile: vi.fn(async (path: string, content: string) => {
      normalized.set(path, content);
      return { success: true };
    }),
    writeBinaryFile: vi.fn(async () => ({ success: true })),
    listFiles: vi.fn(async (path: string) => {
      const root = path.replace(/\/+$/g, "") || "/";
      const entries: WorkspaceListEntry[] = [];
      for (const [absolutePath, content] of normalized.entries()) {
        if (root !== "/" && absolutePath !== root && !absolutePath.startsWith(`${root}/`)) continue;
        entries.push({
          name: absolutePath.split("/").filter(Boolean).pop() || "",
          type: "file",
          size: content.length,
          modifiedAt: new Date(0).toISOString(),
          relativePath: root === "/" ? absolutePath.replace(/^\/+/, "") : absolutePath.slice(root.length + 1),
          absolutePath,
        });
      }
      return { success: true, files: entries, count: entries.length, path: root };
    }),
    mkdir: vi.fn(async () => ({ success: true })),
    deleteFile: vi.fn(async (path: string) => {
      normalized.delete(path);
      return { success: true };
    }),
  };
}

describe("MCP file tool aliases", () => {
  const project = { location: "project", project: "demo" };
  const grepSchema = agentMcpTools().find(tool => tool.name === "grep")!.inputSchema;
  const editSchema = agentMcpTools().find(tool => tool.name === "edit")!.inputSchema;

  function fileTools(files: Record<string, string>) {
    const store = fakeFileStore(files);
    const binding = { projectContainerTools: async () => new PiContainerTools(store) };
    const call = __testing.CodeModeToolsExecutor.prototype.callTool.bind(binding as never);
    return { store, call };
  }

  it.each([
    ["content", "a.txt:1: hit hit\na.txt:3: hit\nb.txt:1: hit"],
    ["files_with_matches", "a.txt\nb.txt"],
    ["count", "a.txt:2\nb.txt:1"],
  ])("publishes and implements grep output_mode=%s", async (output_mode, expected) => {
    const { call } = fileTools({ "a.txt": "hit hit\nmiss\nhit", "empty": "", "b.txt": "hit" });
    const args = { ...project, path: "/", pattern: "hit", output_mode };
    expect(Check(grepSchema, args)).toBe(true);
    await expect(call("grep", args)).resolves.toMatchObject({ text: expected });
  });

  it("applies maxResults as the result limit and rejects conflicting limits", async () => {
    const { call } = fileTools({ "a.txt": "hit\nhit", "b.txt": "hit" });
    const args = { ...project, path: "/", pattern: "hit", maxResults: 1 };
    expect(Check(grepSchema, args)).toBe(true);
    expect(Check(grepSchema, { ...args, maxResults: "1" })).toBe(false);
    expect(Check(grepSchema, { ...args, output_mode: "unknown" })).toBe(false);
    await expect(call("grep", args)).resolves.toMatchObject({
      text: expect.stringMatching(/^a\.txt:1: hit\n\n\[/), details: { matchLimitReached: 1 },
    });
    await expect(call("grep", { ...args, limit: 1, outputMode: "count" }))
      .resolves.toMatchObject({ text: expect.stringMatching(/^a\.txt:2\n\n\[/) });
    await expect(call("grep", { ...args, limit: 2 })).rejects.toThrow(/limit.*maxResults/);
  });

  it("counts actual lines for anchors and rejects conflicting output modes", async () => {
    const { call } = fileTools({ "a.txt": "first\n\n", empty: "" });
    const args = { ...project, path: "/", pattern: "^", output_mode: "count" };
    await expect(call("grep", args)).resolves.toMatchObject({ text: "a.txt:2" });
    await expect(call("grep", { ...args, outputMode: "content" })).rejects.toThrow(/output_mode.*outputMode/);
  });

  it("accepts old_string and new_string for single and batch edits, including deletions", async () => {
    const { store, call } = fileTools({ "a.txt": "old + extra" });
    const target = { ...project, path: "/a.txt" };
    const single = { ...target, old_string: "old", new_string: "new" };
    const batch = { ...target, edits: [
      { old_string: "new", newText: "done" },
      { old_string: " + extra", new_string: "" },
    ] };
    expect(Check(editSchema, single)).toBe(true);
    expect(Check(editSchema, batch)).toBe(true);
    expect(Check(editSchema, { ...target, edits: [{ old_string: "old" }] })).toBe(false);
    await call("edit", single);
    await call("edit", batch);
    expect(store.writeFile).toHaveBeenLastCalledWith("/a.txt", "done");
  });

  it("rejects conflicting single or batch edit aliases before writing", async () => {
    const { store, call } = fileTools({ "a.txt": "old" });
    const target = { ...project, path: "/a.txt" };
    await expect(call("edit", { ...target, oldText: "old", old_string: "other", newText: "new" }))
      .rejects.toThrow(/oldText.*old_string/);
    await expect(call("edit", { ...target, edits: [{ oldText: "old", newText: "new", new_string: "" }] }))
      .rejects.toThrow(/newText.*new_string/);
    expect(store.writeFile).not.toHaveBeenCalled();
  });
});

describe("PiContainerTools with a project file store", () => {
  it("writes empty DO-backed project files without parsing or transform errors", async () => {
    const store = fakeFileStore({});
    const tools = new PiContainerTools(store);

    await expect(tools.callTool("write", {
      location: "project",
      project: "demo",
      path: "/public/.gitkeep",
      content: "",
    })).resolves.toMatchObject({ text: "Successfully wrote 0 bytes to /public/.gitkeep" });
    expect(store.writeFile).toHaveBeenCalledWith("/public/.gitkeep", "");
  });

  it("searches, finds, and deletes DO-backed project files", async () => {
    const store = fakeFileStore({
      "/src/index.ts": "export const greeting = 'hello project';\n",
      "/README.md": "hello docs\n",
    });
    const tools = new PiContainerTools(store);

    await expect(tools.callTool("grep", {
      location: "project",
      project: "demo",
      path: "/",
      pattern: "hello project",
      literal: true,
    })).resolves.toMatchObject({ text: "src/index.ts:1: export const greeting = 'hello project';" });

    await expect(tools.callTool("find", {
      location: "project",
      project: "demo",
      path: "/",
      pattern: "**/*.ts",
    })).resolves.toMatchObject({ text: "src/index.ts" });

    await expect(tools.callTool("delete", {
      location: "project",
      project: "demo",
      path: "/README.md",
    })).resolves.toMatchObject({ details: { path: "/README.md", deleted: true } });

    expect(store.deleteFile).toHaveBeenCalledWith("/README.md", { recursive: false, force: false });
  });
});
