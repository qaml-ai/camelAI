import { readTestZip } from "../../../tests/read-test-zip";
import { Workspace } from "@cloudflare/shell";
import { env as bindings, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { ProjectFilesystemClient, WorkspaceFilesystemClient, type WorkspaceFilesystemEnv } from "../src/workspace-filesystem-do";
import {
  PROJECT_CODE_ARCHIVE_MAX_BYTES, PROJECT_CODE_ARCHIVE_MAX_FILES, PROJECT_CODE_MAX_FILE_BYTES,
  PROJECT_CODE_TREE_LIMIT, PROJECT_CODE_TREE_MAX_LIMIT, sha256HexOfBytes,
} from "../src/project-code-access";

const env = bindings as unknown as WorkspaceFilesystemEnv;
const hash = (text: string) => sha256HexOfBytes(new TextEncoder().encode(text));
function fixture() {
  const id = crypto.randomUUID();
  const stub = env.WORKSPACE_FS.get(env.WORKSPACE_FS.idFromName(id));
  return { stub, project: new ProjectFilesystemClient(env, id), workspace: new WorkspaceFilesystemClient(env, id) };
}

function seedFiles(sql: SqlStorage, parent: string, type: "file" | "symlink", count: number) {
  sql.exec(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < ?)
    INSERT INTO cf_workspace_default(path, parent_path, name, type)
    SELECT ? || '/f' || n, ?, 'f' || n, ? FROM numbers`, count, parent, parent, type);
}

describe("project code", () => {
  it("lists hidden files and real directories, and never follows a link for browsing, editing or export", async () => {
    const { stub, project } = fixture();
    await project.writeFile("/src/App.tsx", "hello");
    await project.writeFile("/.env.example", "");
    await runInDurableObject(stub, async instance => {
      const files = instance["projectWorkspace"];
      await files.symlink("/src", "/linked");
      await files.symlink("/src/App.tsx", "/shortcut");
    });
    const tree = await project.codeTree();
    expect(tree.truncated).toBe(false);
    expect(tree.entries.map(e => [e.path, e.type])).toEqual([
      ["/src", "directory"], ["/.env.example", "file"], ["/linked", "symlink"],
      ["/shortcut", "symlink"], ["/src/App.tsx", "file"],
    ]);
    const version = await hash("hello");
    expect(await project.readCodeFile("/src/App.tsx")).toEqual({
      ok: true, file: { path: "/src/App.tsx", kind: "text", size: 5, content: "hello", version, modifiedAt: tree.entries.find(entry => entry.path === "/src/App.tsx")!.modifiedAt },
    });
    expect(await project.readCodeFile("/shortcut")).toMatchObject({ ok: true, file: { kind: "symlink" } });
    expect(await project.readCodeFile("/linked/App.tsx")).toEqual({ ok: false, code: "not_found" });
    for (const path of ["/linked/App.tsx", "/shortcut"]) {
      expect(await project.writeCodeFile({ path, content: "changed", baseVersion: version })).toEqual({ ok: false, code: "symlink" });
      expect(await project.readFileStream(path, { noFollow: true })).toMatchObject({ success: false, code: "ELOOP" });
    }
    for (const [path, code] of [["/missing", "not_found"], ["/src", "is_directory"], ["/src/../a", "invalid_path"]]) {
      expect(await project.readCodeFile(path)).toEqual({ ok: false, code });
      expect(await project.writeCodeFile({ path, content: "x", baseVersion: version })).toEqual({ ok: false, code });
    }
  });

  it("returns only the limit and reports whether any entries were omitted", async () => {
    const { stub, project } = fixture();
    await project.mkdir("/src");
    await runInDurableObject(stub, async (_, state) => {
      seedFiles(state.storage.sql, "/src", "file", PROJECT_CODE_TREE_LIMIT - 1);
    });
    const exact = await project.codeTree();
    expect(exact.entries).toHaveLength(PROJECT_CODE_TREE_LIMIT);
    expect(exact.truncated).toBe(false);
    await project.writeFile("/src/extra", "");
    const limited = await project.codeTree();
    expect(limited.truncated).toBe(true);
    expect(limited.entries).toHaveLength(PROJECT_CODE_TREE_LIMIT);
    // The archive walks past the tree's display cap.
    const archiveWalk = await project.codeTree({ limit: PROJECT_CODE_TREE_LIMIT + 10 });
    expect(archiveWalk.truncated).toBe(false);
    expect(archiveWalk.entries).toHaveLength(PROJECT_CODE_TREE_LIMIT + 1);
  });

  it("round-trips an R2-backed archive and prunes ignored directories before walking their contents", async () => {
    const { stub, project } = fixture();
    const content = "large text file\n".repeat(110_000);
    expect(await project.writeFile("/big.txt", content)).toEqual({ success: true });
    const kept = ["/.hidden", "/src/build/helpers.ts", "/src/dist/file", "/src/.cache/file", "/.camelai/keep", "/src/.camelai/tmp/file"];
    const ignored = ["/build/file", "/dist/file", "/.cache/file", "/.camelai/tmp/file", "/.git/file",
      "/src/.git/file", "/src/.wrangler/file", "/src/node_modules/file"];
    for (const path of [...kept, ...ignored]) await project.writeFile(path, path);
    await runInDurableObject(stub, async (instance, state) => {
      seedFiles(state.storage.sql, "/src/node_modules", "file", PROJECT_CODE_TREE_MAX_LIMIT + 1);
      await instance["projectWorkspace"].symlink("/src", "/linked");
      await instance["projectWorkspace"].symlink("/big.txt", "/shortcut");
    });
    const archive = await project.codeArchive({ rootName: "app" });
    if (!archive.ok) throw new Error(archive.code);
    expect(archive.fileCount).toBe(1 + kept.length);
    expect(archive.totalBytes).toBe(kept.reduce((total, path) => total + path.length, content.length));
    expect(await readTestZip(await new Response(archive.stream).arrayBuffer())).toEqual({
      "app/big.txt": content, ...Object.fromEntries(kept.map(path => ["app" + path, path])),
    });
  });

  it.each(["file count", "byte count", "walk count"])("refuses an archive over its %s cap before streaming", async cap => {
    const { stub, project } = fixture();
    await project.writeFile("/src/first", "a");
    await runInDurableObject(stub, async (_, state) => {
      if (cap === "file count") seedFiles(state.storage.sql, "/src", "file", PROJECT_CODE_ARCHIVE_MAX_FILES);
      if (cap === "walk count") seedFiles(state.storage.sql, "/src", "symlink", PROJECT_CODE_TREE_MAX_LIMIT - 1);
      if (cap === "byte count") state.storage.sql.exec("UPDATE cf_workspace_default SET size = ? WHERE path = '/src/first'", PROJECT_CODE_ARCHIVE_MAX_BYTES + 1);
    });
    expect(await project.codeArchive({ rootName: "app" })).toEqual({ ok: false, code: "too_large" });
  });

  it("rechecks entries when opened and reports only counts for skipped files", async () => {
    const { stub, project } = fixture();
    const paths = ["/keep", "/gone", "/dir", "/link", "/parent/file", "/bad-key"];
    for (const path of paths) await project.writeFile(path, path);
    await runInDurableObject(stub, async (instance, state) => {
      const archive = await instance.projectCodeArchive({ rootName: "app" });
      if (!archive.ok) throw new Error(archive.code);
      expect(archive.fileCount).toBe(paths.length);
      const files = instance["projectWorkspace"];
      for (const path of ["/gone", "/dir", "/link", "/parent"]) await files.rm(path, { recursive: true });
      await files.mkdir("/dir");
      await files.symlink("/keep", "/link");
      await files.symlink("/", "/parent");
      state.storage.sql.exec("UPDATE cf_workspace_default SET storage_backend = 'r2', r2_key = 'other/file' WHERE path = '/bad-key'");
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(await readTestZip(await new Response(archive.stream).arrayBuffer())).toEqual({ "app/keep": "/keep" });
        expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(String), { count: 1 });
        expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), { count: 5 });
        expect(JSON.stringify(error.mock.calls)).not.toContain("/bad-key");
      } finally {
        error.mockRestore();
        warn.mockRestore();
      }
    });
  });

  it("errors the archive stream for a missing backing object", async () => {
    const { stub, project } = fixture();
    await project.writeFile("/missing-object", "file");
    await runInDurableObject(stub, async (instance, state) => {
      const location = instance.projectFileStoreInfo();
      state.storage.sql.exec("UPDATE cf_workspace_default SET storage_backend = 'r2', r2_key = ? WHERE path = '/missing-object'",
        location.r2Prefix + "/" + location.namespace + "/missing-object");
      const archive = await instance.projectCodeArchive({ rootName: "app" });
      if (!archive.ok) throw new Error(archive.code);
      await expect(new Response(archive.stream).arrayBuffer()).rejects.toThrow("File backing object missing");
    });
  });

  it("refuses binary files and classifies a large file before reading its bytes", async () => {
    const { stub, project } = fixture();
    await project.writeBinaryFile("/binary", btoa("\x00\xff"));
    expect(await project.readCodeFile("/binary")).toMatchObject({ ok: true, file: { kind: "binary", size: 2 } });
    expect(await project.writeCodeFile({ path: "/binary", content: "", baseVersion: "0".repeat(64) })).toEqual({ ok: false, code: "binary" });
    expect(await project.writeFile("/large", "x".repeat(1_600_000))).toEqual({ success: true });
    await runInDurableObject(stub, async (instance, state) => {
      expect(state.storage.sql.exec("SELECT storage_backend FROM cf_workspace_default WHERE path = '/large'").one().storage_backend).toBe("r2");
      const bytes = vi.spyOn(Workspace.prototype, "readFileBytes");
      try {
        expect(await instance.projectReadCodeFile("/large")).toMatchObject({ ok: true, file: { kind: "too_large", limit: PROJECT_CODE_MAX_FILE_BYTES } });
        expect(await instance.projectWriteCodeFile({ path: "/large", content: "small", baseVersion: "0".repeat(64) })).toEqual({ ok: false, code: "too_large" });
        expect(bytes).not.toHaveBeenCalled();
      } finally { bytes.mockRestore(); }
    });
    await project.writeFile("/small", "a");
    expect(await project.writeCodeFile({ path: "/small", content: "é".repeat(PROJECT_CODE_MAX_FILE_BYTES / 2 + 1), baseVersion: "0".repeat(64) }))
      .toEqual({ ok: false, code: "too_large" });
  });

  it.each(["edited", "\uFEFFedited"])("preserves exactly one BOM on save %#", async content => {
    const { stub, project } = fixture();
    const path = "/index.ts";
    await project.writeFile(path, "\uFEFForiginal");
    const read = await project.readCodeFile(path);
    if (!read.ok || read.file.kind !== "text") throw new Error("Expected text");
    expect(read.file.content).toBe("original");
    expect(read.file.version).toBe(await hash("\uFEFForiginal"));
    const result = await project.writeCodeFile({ path, content, baseVersion: read.file.version });
    await runInDurableObject(stub, async instance => {
      const bytes = await instance["projectWorkspace"].readFileBytes(path);
      expect(bytes).toEqual(new TextEncoder().encode("\uFEFFedited"));
      expect(result).toMatchObject({ ok: true, size: bytes!.length, version: await sha256HexOfBytes(bytes!) });
    });
  });

  it("saves against exact bytes, rejects stale saves and serializes concurrent edits on the same path", async () => {
    const { project } = fixture();
    const path = "/index.ts";
    await project.writeFile(path, "old");
    const oldVersion = await hash("old");
    const newVersion = await hash("é!");
    const save = await project.writeCodeFile({ path, content: "é!", baseVersion: oldVersion });
    expect(save).toEqual({ ok: true, path, version: newVersion, size: 3, modifiedAt: expect.any(String) });
    expect(await project.writeCodeFile({ path, content: "stale", baseVersion: oldVersion })).toEqual({ ok: false, code: "conflict", currentVersion: newVersion });
    expect(await project.readCodeFile(path)).toMatchObject({ file: { content: "é!", version: newVersion } });

    await project.writeFile(path, "agent edit");
    const agentVersion = await hash("agent edit");
    expect(await project.writeCodeFile({ path, content: "user edit", baseVersion: newVersion })).toEqual({ ok: false, code: "conflict", currentVersion: agentVersion });
    expect(await project.readFile(path)).toMatchObject({ content: "agent edit" });
    const results = await Promise.all(["first", "second"].map(content => project.writeCodeFile({ path, content, baseVersion: agentVersion })));
    const winner = results.find(r => r.ok);
    expect(winner).toBeDefined();
    expect(results).toContainEqual({ ok: false, code: "conflict", currentVersion: winner?.version });
  });

  it("resolves registry ids before names, includes clones, and leaves unprovisioned records untouched", async () => {
    const { stub, workspace } = fixture();
    const records = [
      { id: "other", name: "proj-a", backend: "do-r2" },
      { id: "proj-a", name: "My App", backend: "do-r2" },
      { id: "proj-c", name: "資料", backend: "do-r2" },
      { id: "proj-b", name: "Copy", kind: "clone", clonedFromProjectId: "proj-a", backend: "do-r2" },
    ];
    await runInDurableObject(stub, async (_, state) => { state.storage.kv.put("projects:v1", records); });
    for (const ref of ["PROJ-A", "my app"]) expect(await workspace.findProject(ref)).toEqual({ id: "proj-a", name: "My App" });
    expect(await workspace.findProject("copy")).toEqual({ id: "proj-b", name: "Copy" });
    expect(await workspace.findProject("資料")).toEqual({ id: "proj-c", name: "資料" });
    for (const ref of ["missing", "!!!", "", null, 123]) expect(await workspace.findProject(ref)).toBeNull();
    await runInDurableObject(stub, async (_, state) => { expect(state.storage.kv.get("projects:v1")).toEqual(records); });
  });
});

describe("workspace user code edit log", () => {
  it("deduplicates by project and path, advances cursors monotonically, and ages out old edits and cursors", async () => {
    const { stub, workspace } = fixture();
    const p = await workspace.createProject({ name: "P", description: "Primary project" });
    const other = await workspace.createProject({ name: "Other", description: "Other project" });
    const input = { projectId: p.id, projectName: p.name, path: "/a", userId: "u" };
    const read = (threadId: string, isNewThread = false) => workspace.readUserCodeEditsForThread({ threadId, isNewThread });
    expect(await read("old")).toEqual({ edits: [], latestSeq: 0 });
    const first = await workspace.recordUserCodeEdit(input);
    const recent = await workspace.recordUserCodeEdit({ ...input, path: "/b" });
    const latest = await workspace.recordUserCodeEdit({ ...input, userId: "u2" });
    expect(latest.seq).toBeGreaterThan(recent.seq);
    await runInDurableObject(stub, async (_, state) => {
      state.storage.sql.exec("UPDATE user_code_edits SET at = ? WHERE seq = ?", Date.now() - 31 * 86_400_000, recent.seq);
    });
    expect(await read("new", true)).toEqual({ latestSeq: latest.seq, edits: [] });
    expect(await read("old")).toEqual({ latestSeq: latest.seq, edits: [{ ...input, ...latest, userId: "u2", at: expect.any(Number) }] });
    await workspace.ackUserCodeEdits({ threadId: "old", seq: first.seq });
    expect((await read("old")).edits.map(e => e.seq)).toEqual([recent.seq, latest.seq]);
    await workspace.ackUserCodeEdits({ threadId: "old", seq: latest.seq });
    await workspace.ackUserCodeEdits({ threadId: "old", seq: first.seq });
    expect((await read("old")).edits).toEqual([]);
    await workspace.recordUserCodeEdit({ ...input, projectId: other.id, projectName: other.name });
    expect((await read("old")).edits.map(e => e.projectId)).toEqual([other.id]);
    await runInDurableObject(stub, async (_, state) => { state.storage.sql.exec("UPDATE user_code_edit_cursors SET updated_at = 0"); });
    await workspace.ackUserCodeEdits({ threadId: "new", seq: latest.seq });
    expect((await read("old")).edits.map(e => e.projectId)).toEqual([p.id, other.id]);
  });

  it("pins edits to the pending message, clears its row on ack, and prunes day-old pending reads", async () => {
    const { stub, workspace } = fixture();
    const p = await workspace.createProject({ name: "P", description: "Primary project" });
    const edit = { projectId: p.id, projectName: p.name, path: "/one", userId: "u" };
    const read = (clientMessageId: string) => workspace.readUserCodeEditsForThread({ threadId: "t", isNewThread: false, clientMessageId });
    expect(await read("empty")).toEqual({ edits: [], latestSeq: 0 });
    const first = await workspace.recordUserCodeEdit(edit);
    expect(await read("empty")).toEqual({ edits: [], latestSeq: 0 });
    const original = await read("retry");
    const later = await workspace.recordUserCodeEdit({ ...edit, path: "/two" });
    expect(await read("retry")).toEqual(original);
    expect(original).toMatchObject({ latestSeq: first.seq, edits: [{ path: "/one" }] });
    await workspace.ackUserCodeEdits({ threadId: "t", clientMessageId: "retry", seq: original.latestSeq });
    await runInDurableObject(stub, async (_, state) => {
      expect(state.storage.sql.exec("SELECT client_message_id FROM user_code_edit_pending").toArray()).toEqual([{ client_message_id: "empty" }]);
      state.storage.sql.exec("UPDATE user_code_edit_pending SET created_at = ?", Date.now() - 86_400_001);
    });
    expect(await read("empty")).toMatchObject({ latestSeq: later.seq, edits: [{ path: "/two" }] });
  });

  it("filters unregistered projects and removes their edit rows when deleting projects", async () => {
    const { stub, workspace } = fixture();
    const a = await workspace.createProject({ name: "A", description: "First project" });
    const b = await workspace.createProject({ name: "B", description: "Second project" });
    for (const p of [a, b, { id: "gone", name: "Gone" }]) {
      await workspace.recordUserCodeEdit({ projectId: p.id, projectName: p.name, path: "/file", userId: "u" });
    }
    const read = async () => (await workspace.readUserCodeEditsForThread({ threadId: "t", isNewThread: false })).edits.map(e => e.projectId);
    expect(await read()).toEqual([a.id, b.id]);
    await workspace.removeProjects([a.id]);
    expect(await read()).toEqual([b.id]);
    await runInDurableObject(stub, async (_, state) => {
      expect(state.storage.sql.exec("SELECT seq FROM user_code_edits WHERE project_id = ?", a.id).toArray()).toEqual([]);
    });
    await workspace.deleteProjectsForWorkspace();
    expect(await read()).toEqual([]);
    await runInDurableObject(stub, async (_, state) => {
      expect(state.storage.sql.exec("SELECT seq FROM user_code_edits").toArray()).toEqual([]);
    });
  });

  it("retains the latest 200 edits", async () => {
    const { stub, workspace } = fixture();
    const p = await workspace.createProject({ name: "P", description: "Primary project" });
    await runInDurableObject(stub, async instance => {
      for (let i = 1; i <= 202; i++) await instance.recordUserCodeEdit({ projectId: p.id, projectName: p.name, path: "/" + i, userId: "u" });
      const { edits } = await instance.readUserCodeEditsForThread({ threadId: "t", isNewThread: false });
      expect(edits).toHaveLength(200);
      expect(edits[0].path).toBe("/3");
      expect(edits.at(-1)?.path).toBe("/202");
    });
  });
});
