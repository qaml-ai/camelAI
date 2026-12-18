import { CODE_MODE_TOOL_DEFINITIONS, __testing as codeMode } from "../src/code-mode-tools";
import { agentMcpTools } from "../src/routes/agent-mcp";
import { collectProjectSourceFiles } from "../src/project-build-source";
import type { ProjectBuildSandboxLike } from "../src/project-worker-bundle";
import type { ChatEnv } from "../src/chat-thread/types";
import { readTestZip } from "../../../tests/read-test-zip";
import * as codeLimits from "../src/project-code-access";
import { env as bindings, runInDurableObject } from "cloudflare:test";
import type { TObject } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, it, vi } from "vitest";
import { globalProjectId, ProjectFilesystemClient, WorkspaceFilesystemClient, WorkspaceFilesystemDO, type WorkspaceFilesystemEnv, type WorkspaceProject } from "../src/workspace-filesystem-do";
import {
  PROJECT_CODE_ARCHIVE_MAX_BYTES, PROJECT_CODE_ARCHIVE_MAX_FILES, PROJECT_CODE_MAX_FILE_BYTES,
  PROJECT_CODE_TREE_LIMIT, PROJECT_CODE_TREE_MAX_LIMIT, sha256HexOfBytes,
} from "../src/project-code-access";

const env = bindings as unknown as WorkspaceFilesystemEnv;
const projectCreatedAt = "2026-01-01T00:00:00.000Z";
const hash = (text: string) => sha256HexOfBytes(new TextEncoder().encode(text));
function fixture() {
  const id = crypto.randomUUID();
  const stub = env.WORKSPACE_FS.get(env.WORKSPACE_FS.idFromName(id));
  return { id, stub, editor: { actorUserId: "editor", projectId: id, projectCreatedAt }, project: new ProjectFilesystemClient(env, id), workspace: new WorkspaceFilesystemClient(env, id) };
}

function seedFiles(sql: SqlStorage, parent: string, type: "file" | "symlink", count: number) {
  sql.exec(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < ?)
    INSERT INTO cf_workspace_default(path, parent_path, name, type)
    SELECT ? || '/f' || n, ?, 'f' || n, ? FROM numbers`, count, parent, parent, type);
}

describe("project code", () => {
  it.each([{}, { backend: "vm" }])("preserves unavailable registrations across active project changes (%j)", async backend => {
    const { workspace, stub, id } = fixture();
    const old = { id: globalProjectId(id, "old"), name: "Older App", createdAt: projectCreatedAt, ...backend };
    await runInDurableObject(stub, async (_, state) => { state.storage.kv.put("projects:v1", [old]); });
    expect(await workspace.resolveCodeProject(old.id, { byId: true })).toBe("unavailable");
    expect(await workspace.listProjects()).toEqual([]);
    await runInDurableObject(stub, async instance => {
      await expect(instance.createProject({ workspaceId: id, name: old.name, description: "test" })).rejects.toThrow(/reserves/);
      await expect(instance.createProject({ workspaceId: id, id: "old", name: "Different", description: "test" })).rejects.toThrow(/reserves/);
    });
    const active = await workspace.createProject({ name: "Other", description: "test" });
    await workspace.setProjectDescription({ projectId: active.id, description: "updated" });
    expect(await workspace.resolveCodeProject(active.id, { byId: true })).toMatchObject({ name: "Other" });
    await workspace.removeProjects([active.id]);
    await runInDurableObject(stub, async (_, state) => { expect(state.storage.kv.get("projects:v1")).toEqual([old]); });
  });

  it("lists hidden files and real directories, and never follows a link for browsing, editing or export", async () => {
    const { stub, project, editor } = fixture();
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
      expect(await project.writeCodeFile({ ...editor, path, content: "changed", baseVersion: version })).toEqual({ ok: false, code: "symlink" });
      expect(await project.readCodeFileStream(path)).toMatchObject({ success: false, code: "ELOOP" });
    }
    for (const [path, code] of [["/missing", "not_found"], ["/src", "is_directory"], ["/src/../a", "invalid_path"]]) {
      expect(await project.readCodeFile(path)).toEqual({ ok: false, code });
      expect(await project.writeCodeFile({ ...editor, path, content: "x", baseVersion: version })).toEqual({ ok: false, code });
    }
  });

  it("reads and saves only the selected sibling when a filename ends in a space", async () => {
    const { stub, project, editor } = fixture();
    await runInDurableObject(stub, async instance => {
      const files = instance["projectWorkspace"];
      await files.writeFile("/settings", "plain");
      await files.writeFile("/settings ", "spaced");
    });
    const path = "/settings ";
    expect((await project.codeTree()).entries.map(entry => entry.path)).toEqual(["/settings", path]);
    const read = await project.readCodeFile(path);
    if (!read.ok || read.file.kind !== "text") throw new Error("Expected text");
    expect(read.file).toMatchObject({ path, content: "spaced" });
    expect(await project.writeCodeFile({ ...editor, path, content: "edited", baseVersion: read.file.version }))
      .toMatchObject({ ok: true, path });
    expect(await project.readCodeFile("/settings")).toMatchObject({ file: { content: "plain" } });
    expect(await new Response((await project.readCodeFileStream(path)).stream).text()).toBe("edited");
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

  it("reads each directory once with the remaining budget and sorts the capped result", async () => {
    const { stub, project } = fixture();
    await project.mkdir("/src");
    await runInDurableObject(stub, async (instance, state) => {
      seedFiles(state.storage.sql, "/src", "file", 1500);
      const exec = vi.spyOn(state.storage.sql, "exec");
      try {
        const result = await instance.projectCodeTree({ limit: 1000 });
        expect(result.truncated).toBe(true);
        expect(result.entries).toHaveLength(1000);
        const paths = result.entries.slice(1).map(entry => entry.path);
        expect(paths).toEqual([...paths].sort());
        const queries = exec.mock.calls.filter(([query]) => /WHERE parent_path =/i.test(query));
        expect(queries.map(([, ...bindings]) => bindings)).toEqual([["/", 1001], ["/src", 1000]]);
        for (const [query] of queries) expect(query).toMatch(/ORDER BY \(type = 'directory'\) DESC, name LIMIT \?/i);
      } finally { exec.mockRestore(); }
    });
  });

  it("includes a late alphabetically first root file in the capped tree", async () => {
    const { project } = fixture();
    for (const name of ["z1", "z2", "z3", "README.md"]) await project.writeFile("/" + name, "");
    const tree = await project.codeTree({ limit: 2 });
    expect(tree.truncated).toBe(true);
    expect(tree.entries.map(entry => entry.path)).toEqual(["/README.md", "/z1"]);
  });

  it("errors the archive stream when a listed file grows past the aggregate cap", async () => {
    const { stub, project } = fixture();
    await project.writeFile("/a", "12345");
    await project.writeFile("/b", "one");
    await runInDurableObject(stub, async instance => {
      const cap = vi.spyOn(codeLimits, "PROJECT_CODE_ARCHIVE_MAX_BYTES", "get").mockReturnValue(10);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const archive = await instance.projectCodeArchive({ rootName: "app" });
        if (!archive.ok) throw new Error(archive.code);
        expect(archive.totalBytes).toBe(8);
        await instance.projectWriteFile("/b", "larger");
        await expect(new Response(archive.stream).arrayBuffer()).rejects.toThrow("Archive exceeded its size limit");
        expect(warn).toHaveBeenCalledExactlyOnceWith("Project archive exceeded its size limit");
      } finally {
        cap.mockRestore();
        warn.mockRestore();
      }
    });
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

  it("refuses a foreign backing key before reading or saving and preserves the object and row", async () => {
    const { stub, project, editor } = fixture();
    const foreign = await fixture().stub.projectFileStoreInfo();
    const key = foreign.r2Prefix + "/" + foreign.namespace + "/fixture";
    await env.R2_BUCKET.put(key, "fixture");
    await project.writeFile("/local", "local");
    await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE cf_workspace_default SET storage_backend = 'r2', r2_key = ? WHERE path = '/local'", key);
      const row = () => sql.exec("SELECT * FROM cf_workspace_default WHERE path = '/local'").one();
      const before = row();
      const get = vi.spyOn(instance["env"].R2_BUCKET, "get");
      const write = vi.spyOn(instance["projectWorkspace"], "writeFile");
      try {
        expect(await instance.projectReadCodeFile("/local")).toEqual({ ok: false, code: "storage_error" });
        expect(await instance.projectWriteCodeFile({ ...editor, path: "/local", content: "edit", baseVersion: await hash("fixture") }))
          .toEqual({ ok: false, code: "storage_error" });
        expect(get).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        expect(row()).toEqual(before);
      } finally {
        get.mockRestore();
        write.mockRestore();
      }
    });
    expect(await env.R2_BUCKET.head(key)).toMatchObject({ size: 7 });
  });

  it.each([true, false])("bounds the actual R2 body on both read and save (size known=%s)", async knownSize => {
    const { stub, project, editor } = fixture();
    const size = 2 * PROJECT_CODE_MAX_FILE_BYTES;
    await project.writeFile("/spill", "x".repeat(size));
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec("UPDATE cf_workspace_default SET size = 3 WHERE path = '/spill'");
      const cancelled = vi.fn();
      let consumed = 0;
      const chunk = new Uint8Array(64 * 1024);
      const get = vi.spyOn(instance["env"].R2_BUCKET, "get").mockImplementation(async () => {
        consumed = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(chunk);
            consumed += chunk.length;
            if (consumed === size) controller.close();
          },
          cancel: cancelled,
        }, { highWaterMark: 0 });
        return { body, size: knownSize ? size : undefined } as R2ObjectBody;
      });
      try {
        expect(await instance.projectReadCodeFile("/spill")).toMatchObject({ file: { kind: "too_large" } });
        expect(consumed).toBe(knownSize ? 0 : PROJECT_CODE_MAX_FILE_BYTES + chunk.length);
        expect(await instance.projectWriteCodeFile({ ...editor, path: "/spill", baseVersion: "0".repeat(64), content: "" }))
          .toEqual({ ok: false, code: "too_large" });
        expect(consumed).toBe(knownSize ? 0 : PROJECT_CODE_MAX_FILE_BYTES + chunk.length);
        expect(cancelled).toHaveBeenCalledTimes(2);
      } finally { get.mockRestore(); }
    });
  });

  it("refuses a stale save after deletion and recreation with identical bytes", async () => {
    const { workspace } = fixture();
    const description = { name: "app", description: "Code editor project" };
    const old = await workspace.createProject(description);
    const files = new ProjectFilesystemClient(env, old.id);
    await files.writeFile("/code", "scaffold");
    const save = { actorUserId: "editor", projectId: old.id, path: "/code", baseVersion: await hash("scaffold"), content: "old draft", projectCreatedAt: old.createdAt };
    await workspace.removeProjects([old.id]);
    const stub = env.WORKSPACE_FS.get(env.WORKSPACE_FS.idFromName(old.id));
    await stub.setProjectIdentity({ createdAt: old.createdAt });
    expect(await files.writeCodeFile(save)).toEqual({ ok: false, code: "project_changed" });
    const replacement = await workspace.createProject(description);
    expect(replacement.id).toBe(old.id);
    expect(replacement.createdAt).not.toBe(old.createdAt);
    await stub.setProjectIdentity({ deleted: true, createdAt: old.createdAt });
    await files.writeFile("/code", "scaffold");
    expect(await files.writeCodeFile(save)).toEqual({ ok: false, code: "project_changed" });
    expect(await files.readCodeFile("/code")).toMatchObject({ file: { content: "scaffold" } });
    expect(await files.writeCodeFile({ ...save, projectCreatedAt: replacement.createdAt })).toMatchObject({ ok: true });
  });

  it("keeps one registered identity for concurrent creates with the same project id", async () => {
    const { workspace } = fixture();
    const input = { name: "Same", description: "Code editor project" };
    const results = await Promise.allSettled([workspace.createProject(input), workspace.createProject(input)]);
    expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const records = await workspace.listProjectsForMigrationReset();
    expect(records).toHaveLength(1);
    const project = new ProjectFilesystemClient(env, records[0].id);
    await project.writeFile("/src", "original");
    expect(await project.writeCodeFile({
      actorUserId: "editor", projectId: records[0].id, path: "/src", projectCreatedAt: records[0].createdAt, baseVersion: await hash("original"), content: "edited",
    })).toMatchObject({ ok: true });
  });

  it("claims a legacy project's missing identity on the first save", async () => {
    const { project, editor } = fixture();
    await project.writeFile("/legacy", "original");
    const save = { ...editor, path: "/legacy", baseVersion: await hash("original"), content: "original" };
    expect(await project.writeCodeFile(save)).toMatchObject({ ok: true });
    expect(await project.writeCodeFile({ ...save, projectCreatedAt: "other" })).toEqual({ ok: false, code: "project_changed" });
  });

  it("refuses binary files and classifies a large file before reading its bytes", async () => {
    const { stub, project, editor } = fixture();
    await project.writeBinaryFile("/binary", btoa("\x00\xff"));
    expect(await project.readCodeFile("/binary")).toMatchObject({ ok: true, file: { kind: "binary", size: 2 } });
    expect(await project.writeCodeFile({ ...editor, path: "/binary", content: "", baseVersion: "0".repeat(64) })).toEqual({ ok: false, code: "binary" });
    expect(await project.writeFile("/large", "x".repeat(1_600_000))).toEqual({ success: true });
    await runInDurableObject(stub, async (instance, state) => {
      expect(state.storage.sql.exec("SELECT storage_backend FROM cf_workspace_default WHERE path = '/large'").one().storage_backend).toBe("r2");
      const bytes = vi.spyOn(instance["env"].R2_BUCKET, "get");
      try {
        expect(await instance.projectReadCodeFile("/large")).toMatchObject({ ok: true, file: { kind: "too_large", limit: PROJECT_CODE_MAX_FILE_BYTES } });
        expect(await instance.projectWriteCodeFile({ ...editor, path: "/large", content: "small", baseVersion: "0".repeat(64) })).toEqual({ ok: false, code: "too_large" });
        expect(bytes).not.toHaveBeenCalled();
      } finally { bytes.mockRestore(); }
    });
    await project.writeFile("/small", "a");
    expect(await project.writeCodeFile({ ...editor, path: "/small", content: "é".repeat(PROJECT_CODE_MAX_FILE_BYTES / 2 + 1), baseVersion: "0".repeat(64) }))
      .toEqual({ ok: false, code: "too_large" });
  });

  it("rejects oversized inline files without selecting their content", async () => {
    const { stub, project, editor } = fixture();
    const path = "/inline";
    const size = PROJECT_CODE_MAX_FILE_BYTES + 1;
    await project.writeFile(path, "x".repeat(size));
    await runInDurableObject(stub, async (instance, state) => {
      expect(state.storage.sql.exec("SELECT storage_backend FROM cf_workspace_default WHERE path = ?", path).one().storage_backend).toBe("inline");
      const sql = vi.spyOn(state.storage.sql, "exec");
      try {
        expect(await instance.projectReadCodeFile(path)).toMatchObject({ ok: true, file: { kind: "too_large", size } });
        expect(await instance.projectWriteCodeFile({ ...editor, path, baseVersion: "0".repeat(64), content: "small" })).toEqual({ ok: false, code: "too_large" });
        const selects = sql.mock.calls.filter(([query, ...args]) => /SELECT/i.test(query) && args.includes(path));
        expect(selects.length).toBeGreaterThan(0);
        for (const [query] of selects) expect(query).not.toMatch(/\bcontent\b|SELECT\s+\*/i);
      } finally { sql.mockRestore(); }
    });
  });

  it.each(["edited", "\uFEFFedited"])("preserves exactly one BOM on save %#", async content => {
    const { stub, project, editor } = fixture();
    const path = "/index.ts";
    await project.writeFile(path, "\uFEFForiginal");
    const read = await project.readCodeFile(path);
    if (!read.ok || read.file.kind !== "text") throw new Error("Expected text");
    expect(read.file.content).toBe("original");
    expect(read.file.version).toBe(await hash("\uFEFForiginal"));
    const result = await project.writeCodeFile({ ...editor, path, content, baseVersion: read.file.version });
    await runInDurableObject(stub, async instance => {
      const bytes = await instance["projectWorkspace"].readFileBytes(path);
      expect(bytes).toEqual(new TextEncoder().encode("\uFEFFedited"));
      expect(result).toMatchObject({ ok: true, size: bytes!.length, version: await sha256HexOfBytes(bytes!) });
    });
  });

  it("counts the restored BOM in the saved byte limit", async () => {
    const { project, editor } = fixture();
    const path = "/bom";
    const original = "\uFEFForiginal";
    await project.writeFile(path, original);
    const baseVersion = await hash(original);
    const save = (length: number) => project.writeCodeFile({ ...editor, path, baseVersion, content: "x".repeat(length) });
    expect(await save(PROJECT_CODE_MAX_FILE_BYTES)).toEqual({ ok: false, code: "too_large" });
    expect(await project.readCodeFile(path)).toMatchObject({ file: { version: baseVersion } });
    expect(await save(PROJECT_CODE_MAX_FILE_BYTES - 3)).toMatchObject({ ok: true, size: PROJECT_CODE_MAX_FILE_BYTES });
    expect(await project.readCodeFile(path)).toMatchObject({ file: { kind: "text", size: PROJECT_CODE_MAX_FILE_BYTES } });
  });

  it.each(["workspace", "project"] as const)("serializes a held write and delete of workspace/config.txt in %s", async scope => {
    const { stub } = fixture();
    await runInDurableObject(stub, async instance => {
      const path = "workspace/config.txt";
      const files = scope === "project" ? instance["projectWorkspace"] : instance["workspace"];
      await files.writeFile("/workspace/config.txt", "old");
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const write = files.writeFile.bind(files);
      const hook = vi.spyOn(files, "writeFile").mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return write(...args);
      });
      const pending = scope === "project" ? instance.projectWriteFile(path, "new") : instance.writeFile(path, "new");
      try {
        await entered.promise;
        const deletion = scope === "project" ? instance.projectDeleteFile(path) : instance.deleteFile(path);
        await scheduler.wait(0);
        expect(await files.readFile("/workspace/config.txt")).toBe("old");
        release.resolve();
        expect(await pending).toEqual({ success: true });
        expect(await deletion).toEqual({ success: true });
        expect(await files.lstat("/workspace/config.txt")).toBeNull();
      } finally { release.resolve(); await pending; hook.mockRestore(); }
    });
  });

  it("uses the same project queue key for every single-path mutation", async () => {
    const { stub, editor } = fixture();
    await runInDurableObject(stub, async instance => {
      const keys = vi.spyOn(instance["fileMutationQueues"], "set");
      const path = "workspace/config.txt";
      try {
        await instance.projectMkdir("workspace", { recursive: true });
        await instance.projectWriteFile(path, "start");
        await instance.projectEditTextFile(path, [{ oldText: "start", newText: "end" }]);
        await instance.projectWriteBinaryFile(path, btoa("data"));
        await instance.projectAdoptR2File(path, new Response("r2").body!, 2);
        await instance.projectWriteCodeFile({ ...editor, path: "/" + path, content: "edit", baseVersion: await hash("r2") });
        await instance.projectDeleteFilesIfUnchanged([{ path, sha256: await hash("unrelated") }], []);
        await instance.projectDeleteFile(path);
        expect(keys.mock.calls.map(([key]) => key)).toEqual(["project:/workspace", ...Array(7).fill("project:/workspace/config.txt")]);
      } finally { keys.mockRestore(); }
    });
  });

  it("preserves a workspace-prefixed delete target when the copy read different bytes", async () => {
    const { id, workspace } = fixture();
    const tools = new codeMode.CodeModeToolsExecutor(env as ChatEnv, { props: { workspaceId: id } } as never);
    await workspace.writeFile("workspace/config.txt", "nested");
    await workspace.writeFile("/config.txt", "root");
    // On main the tool passes normalized paths to readFile/writeBinaryFile, but passes the
    // incoming source path to deleteFile. Only the bytes actually copied may be removed.
    const result = await tools.callTool("move", { source: { location: "workspace", path: "workspace/config.txt" },
      destination: { location: "workspace", path: "workspace/moved.txt" }, deleteSource: true });
    expect(await workspace.readFile("/moved.txt")).toMatchObject({ content: "root" });
    expect(await workspace.exists("workspace/moved.txt")).toEqual({ exists: false });
    expect(await workspace.readFile("/config.txt")).toMatchObject({ content: "root" });
    expect(await workspace.readFile("workspace/config.txt")).toMatchObject({ content: "nested" });
    expect(result).toMatchObject({ details: { keptChanged: ["/workspace/config.txt"] } });
  });

  it("saves against exact bytes, rejects stale saves and serializes concurrent edits on the same path", async () => {
    const { project, editor } = fixture();
    const path = "/index.ts";
    await project.writeFile(path, "old");
    const oldVersion = await hash("old");
    const newVersion = await hash("é!");
    const save = await project.writeCodeFile({ ...editor, path, content: "é!", baseVersion: oldVersion });
    expect(save).toEqual({ ok: true, path, version: newVersion, size: 3, modifiedAt: expect.any(String) });
    expect(await project.writeCodeFile({ ...editor, path, content: "stale", baseVersion: oldVersion })).toEqual({ ok: false, code: "conflict", currentVersion: newVersion });
    expect(await project.readCodeFile(path)).toMatchObject({ file: { content: "é!", version: newVersion } });

    await project.writeFile(path, "agent edit");
    const agentVersion = await hash("agent edit");
    expect(await project.writeCodeFile({ ...editor, path, content: "user edit", baseVersion: newVersion })).toEqual({ ok: false, code: "conflict", currentVersion: agentVersion });
    expect(await project.readFile(path)).toMatchObject({ content: "agent edit" });
    const results = await Promise.all(["first", "second"].map(content => project.writeCodeFile({ ...editor, path, content, baseVersion: agentVersion })));
    const winner = results.find(r => r.ok);
    expect(winner).toBeDefined();
    expect(results).toContainEqual({ ok: false, code: "conflict", currentVersion: winner?.version });
  });

  it("logs only successful saves, with the actor, generation and hashes of the exact bytes", async () => {
    const { id, stub, project, editor } = fixture();
    const original = "old";
    const content = "🪲";
    const baseVersion = await hash(original);
    const version = await hash(content);
    const input = { ...editor, path: ".//file", content, baseVersion };
    await project.writeFile("/file", original);
    const before = Date.now();
    await runInDurableObject(stub, async instance => {
      await expect(instance.projectWriteCodeFile({ ...input, actorUserId: "" })).rejects.toThrow(/requires an actor/);
    });
    for (const bad of ["a\0b", "\uD800", "\uDC00"]) {
      expect(await project.writeCodeFile({ ...input, content: bad })).toEqual({ ok: false, code: "invalid_content" });
    }
    expect(await project.writeCodeFile(input)).toMatchObject({ ok: true, version, size: 4 });
    expect(await project.writeCodeFile(input)).toEqual({ ok: false, code: "conflict", currentVersion: version });
    expect(await project.readFile("/file")).toMatchObject({ content });
    await runInDurableObject(stub, async (_, state) => {
      const rows = state.storage.sql.exec("SELECT * FROM project_code_saves").toArray();
      expect(rows).toEqual([{ id: 1, actor_user_id: editor.actorUserId, project_id: id, project_created_at: projectCreatedAt,
        path: "/file", old_sha256: baseVersion, new_sha256: version, new_size: 4, saved_at_ms: expect.any(Number) }]);
      expect(rows[0].saved_at_ms).toBeGreaterThanOrEqual(before);
      expect(rows[0].saved_at_ms).toBeLessThanOrEqual(Date.now());
      // Fill the ring up to its limit and check that the next real save evicts the oldest.
      state.storage.sql.exec(`WITH RECURSIVE seq(n) AS (SELECT 2 UNION ALL SELECT n + 1 FROM seq WHERE n < 10000)
        INSERT INTO project_code_saves SELECT n, 'actor', 'project', 'generation', '/file', '', '', 0, 0 FROM seq`);
    });
    expect(await project.writeCodeFile({ ...input, baseVersion: version })).toMatchObject({ ok: true });
    await runInDurableObject(stub, async (_, state) => {
      expect(state.storage.sql.exec("SELECT COUNT(*) AS count, MIN(id) AS first, MAX(id) AS last FROM project_code_saves").one())
        .toEqual({ count: 10000, first: 2, last: 10001 });
    });
  });

  it("validates notebooks without modifying submitted text or hashing normalized JSON", async () => {
    const { project, editor } = fixture();
    const path = "/analysis.IPYNB";
    const original = '\uFEFF{"cells":[]}';
    const baseVersion = await hash(original);
    const save = (content: string) => project.writeCodeFile({ ...editor, path, baseVersion, content });
    await project.writeFile(path, original);
    for (const bad of ["{", "{}", '{"cells":[7]}']) expect(await save(bad)).toEqual({ ok: false, code: "invalid_notebook" });
    const content = '  {"cells":[{"cell_type":"code"}]}\n';
    expect(await save(content)).toMatchObject({ ok: true, version: await hash(content) });
    expect(await new Response((await project.readCodeFileStream(path)).stream).arrayBuffer()).toEqual(new TextEncoder().encode(content).buffer);
  });

  it("caps a file at four admitted editor saves, including one in progress", async () => {
    const { stub, project, editor } = fixture();
    for (const path of ["/file", "/sibling"]) await project.writeFile(path, "original");
    const input = { ...editor, path: "/file", content: "original", baseVersion: await hash("original") };
    await runInDurableObject(stub, async instance => {
      const files = instance["projectWorkspace"];
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const write = files.writeFile.bind(files);
      const paused = vi.spyOn(files, "writeFile").mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return write(...args);
      });
      const admitted = Array.from({ length: 4 }, () => instance.projectWriteCodeFile(input));
      try {
        await entered.promise;
        expect(await instance.projectWriteCodeFile({ ...input, path: "./file" })).toEqual({ ok: false, code: "busy" });
        expect(await instance.projectWriteCodeFile({ ...input, path: "/sibling" })).toMatchObject({ ok: true });
      } finally {
        release.resolve();
        paused.mockRestore();
      }
      for (const result of await Promise.all(admitted)) expect(result).toMatchObject({ ok: true });
      expect(await instance.projectWriteCodeFile(input)).toMatchObject({ ok: true });
    });
  });

  it.each(["snapshot", "newer"])("checks a pending save against restored bytes when its base is %s", async base => {
    const { stub, project, editor } = fixture();
    const path = "/file";
    await project.writeFile(path, "snapshot");
    const snapshot = await project.createSourceSnapshot();
    await project.writeFile(path, "newer");
    const input = { ...editor, path, content: "edited", baseVersion: await hash(base) };
    await runInDurableObject(stub, async instance => {
      const files = instance["projectWorkspace"];
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const write = files.writeFileBytes.bind(files);
      const paused = vi.spyOn(files, "writeFileBytes").mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return write(...args);
      });
      try {
        const restore = instance.projectRestoreSourceSnapshot(snapshot.id);
        await entered.promise;
        const save = instance.projectWriteCodeFile(input);
        await scheduler.wait(0);
        release.resolve();
        await restore;
        if (base === "snapshot") {
          expect(await save).toMatchObject({ ok: true });
          expect(await files.readFile(path)).toBe("edited");
        } else {
          expect(await save).toEqual({ ok: false, code: "conflict", currentVersion: await hash("snapshot") });
          expect(await files.readFile(path)).toBe("snapshot");
        }
      } finally { release.resolve(); paused.mockRestore(); }
    });
  });

  it("finishes an admitted save before tombstoning and refuses saves queued behind the tombstone", async () => {
    const { stub, project, editor } = fixture();
    await project.writeFile("/file", "before");
    const input = { ...editor, path: "/file", content: "after", baseVersion: await hash("before") };
    await runInDurableObject(stub, async (instance, state) => {
      const files = instance["projectWorkspace"];
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const write = files.writeFile.bind(files);
      const paused = vi.spyOn(files, "writeFile").mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return write(...args);
      });
      try {
        const save = instance.projectWriteCodeFile(input);
        await entered.promise;
        const tombstone = instance.setProjectIdentity({ deleted: true, createdAt: projectCreatedAt });
        const later = instance.projectWriteCodeFile(input);
        await scheduler.wait(0);
        expect(state.storage.kv.get("project-identity:v1")).toEqual({ createdAt: projectCreatedAt });
        release.resolve();
        expect(await save).toMatchObject({ ok: true });
        await tombstone;
        expect(await later).toEqual({ ok: false, code: "project_changed" });
        expect(state.storage.sql.exec("SELECT count(*) AS n FROM project_code_saves").one().n).toBe(1);
      } finally { release.resolve(); paused.mockRestore(); }
    });
  });

  it.each(["directory", "file"])("takes the exclusive gate for a recursive delete only when targeting a directory (%s)", async kind => {
    const { stub, project, editor } = fixture();
    const directory = kind === "directory";
    const path = directory ? "/src/child" : "/sibling";
    await project.writeFile(path, "old");
    if (!directory) await project.writeFile("/src", "delete");
    const input = { ...editor, path, baseVersion: await hash("old"), content: "edit" };
    await runInDurableObject(stub, async instance => {
      const files = instance["projectWorkspace"];
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const remove = files.rm.bind(files);
      const paused = vi.spyOn(files, "rm").mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return remove(...args);
      });
      try {
        const deletion = instance.projectDeleteFile("/src", { recursive: true });
        await entered.promise;
        const save = instance.projectWriteCodeFile(input);
        if (directory) {
          await scheduler.wait(0);
          expect(await files.readFile(path)).toBe("old");
        } else expect(await save).toMatchObject({ ok: true });
        release.resolve();
        expect(await deletion).toEqual({ success: true });
        if (directory) expect(await save).toEqual({ ok: false, code: "not_found" });
      } finally { release.resolve(); paused.mockRestore(); }
    });
  });

  it("queues an editor save behind the registration of an uploaded R2 page", async () => {
    const { stub, project, editor } = fixture();
    const path = "/file";
    await project.writeFile(path, "old");
    const { r2Prefix, namespace } = await stub.projectFileStoreInfo();
    await env.R2_BUCKET.put(r2Prefix + "/" + namespace + path, "uploaded");
    const input = { ...editor, path, content: "edit", baseVersion: await hash("uploaded") };
    await runInDurableObject(stub, async instance => {
      const r2 = instance["env"].R2_BUCKET;
      const list = r2.list.bind(r2);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const paused = vi.spyOn(r2, "list").mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return list(...args);
      });
      try {
        const registration = instance.projectRegisterUploadedR2Objects();
        await entered.promise;
        const save = instance.projectWriteCodeFile(input);
        await scheduler.wait(0);
        release.resolve();
        expect(await registration).toMatchObject({ success: true, registered: 1 });
        expect(await save).toMatchObject({ ok: true });
        expect(await instance.projectReadFile(path)).toMatchObject({ content: "edit" });
      } finally { release.resolve(); paused.mockRestore(); }
    });
  });

  it.each(["move", "import_file"])("exports a project notebook through %s without deleting it", async name => {
    const { workspace, id } = fixture();
    const tools = new codeMode.CodeModeToolsExecutor(env as ChatEnv, { props: { orgId: "org", workspaceId: id } } as never);
    const record = await workspace.createProject({ name: "reports", description: "Analysis" });
    const project = new ProjectFilesystemClient(env, record.id);
    const source = { location: "project", project: record.name, path: "analysis.ipynb" };
    const destination = { location: "r2", path: "outputs/report.ipynb" };
    const args = { source, destination, ...(name === "move" ? { copy: true } : {}) };
    const schema = agentMcpTools().find(tool => tool.name === name)!.inputSchema;
    expect(Value.Check(schema, args)).toBe(true);
    const content = JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 });
    await project.writeFile(source.path, content);
    await tools.callTool(name, args);
    expect(await (await env.R2_BUCKET.get(`org/${id}/user-outputs/report.ipynb`))?.text()).toBe(content);
    expect(await project.readFile(source.path)).toMatchObject({ content });
    await expect(tools.callTool(name, { ...args, destination: { location: "r2", path: "uploads/report.ipynb" } }))
      .rejects.toThrow(/read-only/);
    const other = new codeMode.CodeModeToolsExecutor(env as ChatEnv, { props: { orgId: "org", workspaceId: fixture().id } } as never);
    await expect(other.callTool(name, args)).rejects.toThrow(/Project not found/);
  });

  it("rejects conflicting copy and delete flags before writing and keeps imports copy-only", async () => {
    const { workspace, id } = fixture();
    const tools = new codeMode.CodeModeToolsExecutor(env as ChatEnv, { props: { workspaceId: id } } as never);
    const source = { location: "workspace", path: "/original" };
    const destination = { location: "workspace", path: "/copy" };
    await workspace.writeFile(source.path, "keep");
    await expect(tools.callTool("move", { source, destination, copy: true, deleteSource: true }))
      .rejects.toThrow(/copy.*deleteSource/);
    expect(await workspace.exists(destination.path)).toEqual({ exists: false });
    // Direct callers can bypass MCP schema validation.
    await tools.callTool("import_file", { source, destination, deleteSource: true, delete_source: true });
    expect(await workspace.readFile(destination.path)).toMatchObject({ content: "keep" });
    expect(await workspace.readFile(source.path)).toMatchObject({ content: "keep" });
  });

  it("refuses to move a directory onto itself through its parent or an alias", async () => {
    const { id, workspace } = fixture();
    await workspace.writeFile("/src/file", "keep");
    const tools = new codeMode.CodeModeToolsExecutor(env as ChatEnv, { props: { workspaceId: id } } as never);
    for (const destination of ["/", "/workspace/"]) {
      await expect(tools.callTool("move", { source: { location: "workspace", path: "/src" },
        destination: { location: "workspace", path: destination }, deleteSource: true })).rejects.toThrow(/equal or descendant/);
      expect(await workspace.readFile("/src/file")).toMatchObject({ content: "keep" });
    }
  });

  it("preserves R2 objects when moving their directory into its own parent", async () => {
    const { id } = fixture();
    const key = `org/${id}/user-outputs/reports/nested/file.txt`;
    await env.R2_BUCKET.put(key, "keep");
    const tools = new codeMode.CodeModeToolsExecutor(env as ChatEnv, { props: { orgId: "org", workspaceId: id } } as never);
    await expect(tools.callTool("move", { source: { location: "r2", path: "outputs/reports/" },
      destination: { location: "r2", path: "outputs" }, deleteSource: true })).rejects.toThrow(/equal or descendant/);
    expect(await (await env.R2_BUCKET.get(key))?.text()).toBe("keep");
  });

  it.each([
    ["workspace", "/"], ["workspace", "/workspace/workspace"], ["project", "/"], ["r2", "outputs"],
  ] as const)("refuses to overwrite any source in a %s directory before copying to %s", async (location, destination) => {
    const { workspace, id } = fixture();
    const tools = new codeMode.CodeModeToolsExecutor(env as ChatEnv, { props: { orgId: "org", workspaceId: id } } as never);
    const record = location === "project" && await workspace.createProject({ name: "Reports", description: "Move test" });
    const store = record ? new ProjectFilesystemClient(env, record.id) : workspace;
    const prefix = `org/${id}/user-outputs`;
    const source = "/reports/reports";
    const originals = [[source + "/a.txt", "first"], [source + "/reports/z.txt", "nested"], [source + "/z.txt", "original"]];
    for (const [path, content] of originals) {
      if (location === "r2") await env.R2_BUCKET.put(prefix + path, content);
      else await store.writeFile(path, content);
    }
    const read = async (path: string) => location === "r2"
      ? (await env.R2_BUCKET.get(prefix + path))?.text()
      : (await store.readFile(path)).content;
    for (const deleteSource of [true, false]) {
      await expect(tools.callTool("move", {
        source: { location, project: "Reports", path: location === "r2" ? "outputs" + source : source },
        destination: { location, project: "reports", path: destination },
        deleteSource,
      })).rejects.toThrow(/overwrite a source file/);
      expect(await read("/reports/a.txt")).toBeUndefined();
      for (const [path, content] of originals) expect(await read(path)).toBe(content);
    }
  });

  it.each([false, true])("moves a directory containing a file and a relative symlink to it (chain=%s)", async chain => {
    const { workspace, stub, id } = fixture();
    await workspace.writeFile("/src/current", "release");
    await runInDurableObject(stub, async instance => {
      await instance["workspace"].symlink("current", "/src/latest");
      if (chain) await instance["workspace"].symlink("latest", "/src/next");
    });
    const tools = new codeMode.CodeModeToolsExecutor(env as ChatEnv, { props: { workspaceId: id } } as never);
    const move = () => tools.callTool("move", { source: { location: "workspace", path: "/src" },
      destination: { location: "workspace", path: "/dest" }, deleteSource: true });
    const names = chain ? ["current", "latest", "next"] : ["current", "latest"];
    await expect(move()).resolves.toMatchObject({ details: { count: names.length, keptChanged: [], keptDirectories: [] } });
    for (const name of names) {
      expect(await workspace.readFile("/dest/src/" + name)).toMatchObject({ content: "release" });
    }
    expect(await workspace.exists("/src")).toEqual({ exists: false });
    await expect(move()).rejects.toThrow("Path not found: /src");
  });

  it.each([
    ["symlink", "/different"], ["file", "/different"], ["symlink", "/missing"], ["symlink", "/src/file"],
  ])("keeps a copied %s replaced with a link to %s before move cleanup", async (sourceType, target) => {
    const { workspace, stub, id } = fixture();
    const path = "/src/file";
    await workspace.writeFile("/different", "changed");
    await workspace.writeFile("/src/sibling", "unchanged");
    if (sourceType === "file") await workspace.writeFile(path, "original");
    else {
      await workspace.writeFile("/original", "original");
      await runInDurableObject(stub, instance => instance["workspace"].symlink("/original", path));
    }
    const cleanup = vi.spyOn(WorkspaceFilesystemClient.prototype, "deleteFilesIfUnchanged")
      .mockImplementationOnce(async (files, directories) => {
        await runInDurableObject(stub, async instance => {
          const store = instance["workspace"];
          await store.rm(path);
          await store.symlink(target, path);
        });
        return stub.deleteFilesIfUnchanged(files, directories);
      });
    try {
      const tools = new codeMode.CodeModeToolsExecutor(env as ChatEnv, { props: { workspaceId: id } } as never);
      await expect(tools.callTool("move", { source: { location: "workspace", path: "/src" },
        destination: { location: "workspace", path: "/dest" }, deleteSource: true }))
        .resolves.toMatchObject({ details: { keptChanged: [path], keptDirectories: ["/src"] } });
      expect(await workspace.readFile("/dest" + path)).toMatchObject({ content: "original" });
      expect(await workspace.exists("/src/sibling")).toEqual({ exists: false });
      expect(await workspace.readFile("/dest/src/sibling")).toMatchObject({ content: "unchanged" });
      expect(await runInDurableObject(stub, instance => instance["workspace"].readlink(path))).toBe(target);
    } finally { cleanup.mockRestore(); }
  });

  it.each(["/target", "/alias"])("serializes a write to %s with move cleanup of a link to that target", async writePath => {
    const { stub } = fixture();
    await runInDurableObject(stub, async instance => {
      const store = instance["projectWorkspace"];
      await store.writeFile("/target", "original");
      await store.symlink("/target", "/link");
      await store.symlink("/target", "/alias");
      const stat = store.stat.bind(store);
      let edit: ReturnType<typeof instance.projectWriteFile> | undefined;
      const hook = vi.spyOn(store, "stat").mockImplementationOnce(async path => {
        const target = await stat(path);
        edit = instance.projectWriteFile(writePath, "edited");
        await scheduler.wait(0);
        return target;
      });
      // Hold the unlink until the edit has had a turn: the gate must keep it out until the link is gone.
      const rm = store.rm.bind(store);
      const unlinkStarted = Promise.withResolvers<void>();
      const allowUnlink = Promise.withResolvers<void>();
      const rmHook = vi.spyOn(store, "rm").mockImplementationOnce(async (path, options) => {
        unlinkStarted.resolve();
        await allowUnlink.promise;
        return rm(path, options);
      });
      try {
        const cleanup = instance.projectDeleteFilesIfUnchanged([{ path: "/link", sha256: await hash("original") }]);
        await unlinkStarted.promise;
        await scheduler.wait(0);
        expect(await store.readFile("/target")).toBe("original");
        allowUnlink.resolve();
        const report = await cleanup;
        expect(await edit).toEqual({ success: true });
        expect(report).toEqual({ keptChanged: [], keptDirectories: [] });
        expect(await store.lstat("/link")).toBeNull();
        expect(await store.readFile("/target")).toBe("edited");
      } finally { hook.mockRestore(); rmHook.mockRestore(); }
    });
  });

  it("finishes move cleanup while a later write to the same descendant is still pending", async () => {
    const { stub, project } = fixture();
    const path = "/src/child";
    await project.mkdir("/src");
    await runInDurableObject(stub, async instance => {
      const files = instance["projectWorkspace"];
      const first = Promise.withResolvers<void>();
      const later = Promise.withResolvers<void>();
      const write = files.writeFile.bind(files);
      const hook = vi.spyOn(files, "writeFile").mockImplementation(async (path, content) => {
        await (content === "first" ? first : later).promise;
        return write(path, content);
      });
      const firstWrite = instance.projectWriteFile(path, "first");
      const deletion = instance.projectDeleteFile(path);
      const cleanup = instance.projectDeleteFilesIfUnchanged([], ["/src"]);
      try {
        await scheduler.wait(0);
        expect(await Promise.race([cleanup, Promise.resolve("pending")])).toBe("pending");
        // Queue a replacement after the snapshot. Once deletion finishes, there
        // is no child row to protect the parent until this last write commits.
        const lastWrite = instance.projectWriteFile(path, "last");
        first.resolve();
        expect(await firstWrite).toEqual({ success: true });
        expect(await deletion).toEqual({ success: true });
        await scheduler.wait(0);
        expect(await Promise.race([cleanup, Promise.resolve("pending")])).toEqual({ keptChanged: [], keptDirectories: ["/src"] });
        expect(await files.lstat("/src")).toMatchObject({ type: "directory" });
        later.resolve();
        expect(await lastWrite).toEqual({ success: true });
        expect(await files.readFile(path)).toBe("last");
      } finally {
        first.resolve();
        later.resolve();
        await cleanup;
        hook.mockRestore();
      }
    });
  });

  it("keeps an edited source and a newly created file when moving a directory", async () => {
    const { workspace, id } = fixture();
    const record = await workspace.createProject({ name: "demo", description: "Move test" });
    const project = new ProjectFilesystemClient(env, record.id);
    const path = "/src/nested/code.ts";
    await project.writeFile(path, "before");
    await project.writeFile("/src/clean/unchanged", "\uFEFFhello");
    const write = WorkspaceFilesystemClient.prototype.writeBinaryFile;
    const hook = vi.spyOn(WorkspaceFilesystemClient.prototype, "writeBinaryFile").mockImplementation(async function (
      this: WorkspaceFilesystemClient, destination, bytes,
    ) {
      const result = await write.call(this, destination, bytes);
      if (destination.endsWith("/code.ts")) {
        expect(await project.writeCodeFile({ actorUserId: "editor", projectId: record.id, projectCreatedAt: record.createdAt,
          path, baseVersion: await hash("before"), content: "saved during move" })).toMatchObject({ ok: true });
        await project.writeFile("/src/new", "new during move");
      }
      return result;
    });
    try {
      const tools = new codeMode.CodeModeToolsExecutor(env as ChatEnv, { props: { workspaceId: id } } as never);
      const result = await tools.callTool("move", { source: { location: "project", project: record.name, path: "/src" },
        destination: { location: "workspace", path: "/dest" }, deleteSource: true });
      expect(result).toMatchObject({ text: expect.stringContaining(path), details: { keptChanged: [path], count: 2 } });
      expect(await project.readFile(path)).toMatchObject({ content: "saved during move" });
      expect(await project.readFile("/src/new")).toMatchObject({ content: "new during move" });
      expect(await project.exists("/src/clean")).toEqual({ exists: false });
      expect(await workspace.readFile("/dest" + path)).toMatchObject({ content: "before" });
      expect(new Uint8Array(await new Response((await workspace.readFileStream("/dest/src/clean/unchanged")).stream).arrayBuffer()))
        .toEqual(new TextEncoder().encode("\uFEFFhello"));
    } finally { hook.mockRestore(); }
  });

  it("exposes project_id only on deploy_project and allows either selector", () => {
    const withId = CODE_MODE_TOOL_DEFINITIONS.filter(tool => (tool.parameters as TObject).properties.project_id);
    expect(withId.map(tool => tool.name)).toEqual(["deploy_project"]);
    const { properties, required = [] } = withId[0].parameters as TObject;
    expect(properties.project).toEqual({ type: "string" });
    expect(properties.project_id).toEqual({ type: "string", description: "Exact project id; use it when the request names a project id." });
    expect(required).not.toContain("project");
    expect(required).not.toContain("project_id");
  });

  it.each(["revert_project", "list_commits"])("%s requires a project name even when given an exact id", async tool => {
    const { workspace, id } = fixture();
    const project = await workspace.createProject({ name: "reports", description: "Name required" });
    const tools = new codeMode.CodeModeToolsExecutor(env as ChatEnv, { props: { workspaceId: id } } as never);
    await expect(tools.callTool(tool, { project_id: project.id })).rejects.toThrow("project is required");
  });

  it("deploys by exact id or by name, including names starting with id:", async () => {
    const { workspace, id } = fixture();
    const original = await workspace.createProject({ name: "reports", description: "Deploy by id" });
    const namesake = await workspace.createProject({ name: original.id, description: "Deploy by name" });
    const prefixed = await workspace.createProject({ name: "id:reports", description: "Literal project name" });
    for (const project of [original, namesake, prefixed]) {
      await new ProjectFilesystemClient(env, project.id).writeFile("/analysis.ipynb", '{"cells":[]}');
    }
    const assets = { fetch: async (request: Request) => request.url.endsWith("/manifest.json")
      ? Response.json({ files: ["index.html"] }) : new Response("<html><head></head></html>") };
    const tools = new codeMode.CodeModeToolsExecutor({ ...env, ASSETS: assets } as unknown as ChatEnv, { props: { workspaceId: id } } as never);
    const deploy = (args: { project?: string; project_id?: string }) => tools.callTool("deploy_project", { ...args, dry_run: true });
    for (const args of [{ project_id: original.id }, { project: original.name }, { project: original.name, project_id: original.id }]) {
      await expect(deploy(args)).resolves.toMatchObject({ success: true, project: original.name });
    }
    await expect(deploy({ project: original.id })).resolves.toMatchObject({ success: true, project: namesake.name });
    await expect(deploy({ project: "id:reports" })).resolves.toMatchObject({ success: true, project: prefixed.name });
    for (const name of [namesake.name, "missing", ""]) {
      await expect(deploy({ project: name, project_id: original.id })).rejects.toThrow("project and project_id name different projects");
    }
    for (const unknown of [original.name, "missing"]) {
      await expect(deploy({ project_id: unknown })).rejects.toThrow(`Project not found: ${unknown}`);
    }
    await expect(deploy({})).rejects.toThrow("project or project_id is required");
    for (const invalid of ["", original.id.toUpperCase()]) {
      await expect(deploy({ project_id: invalid })).rejects.toThrow("project_id is invalid");
    }
    const publish = vi.fn();
    Object.assign(tools, { deployNotebookProject: publish });
    for (const invalid of [" ", null, 12, undefined]) {
      await expect(tools.callTool("deploy_project", { project: "reports", project_id: invalid, publish_intent: "user_requested" }))
        .rejects.toThrow("project_id is invalid");
    }
    expect(publish).not.toHaveBeenCalled();
  });

  it("passes the restored project's exact id to its follow-up deploy", async () => {
    const { workspace, id } = fixture();
    const project = await workspace.createProject({ name: "reports", description: "Revert and deploy" });
    const files = new ProjectFilesystemClient(env, project.id);
    await files.writeFile("/index.js", "original");
    const snapshot = await files.createSourceSnapshot({});
    const tools = new codeMode.CodeModeToolsExecutor(env as ChatEnv, { props: { workspaceId: id } } as never);
    const deployProject = vi.fn();
    Object.assign(tools, { deployProject });
    await tools.callTool("revert_project", { project: project.name, snapshot_id: snapshot.id, deploy: true });
    expect(deployProject).toHaveBeenCalledExactlyOnceWith({ project_id: project.id });
  });

  it.each([true, false])("refuses to bundle a malformed notebook with dry_run=%s", async dry_run => {
    const { workspace, id } = fixture();
    const record = await workspace.createProject({ name: "notebook", description: "Deploy test" });
    await new ProjectFilesystemClient(env, record.id).writeFile("/bad.ipynb", '{"cells":42}');
    const fetch = vi.fn();
    const tools = new codeMode.CodeModeToolsExecutor({ ...env, ASSETS: { fetch } } as unknown as ChatEnv, { props: { workspaceId: id } } as never);
    await expect(tools.callTool("deploy_project", { project: record.name, path: "/bad.ipynb", dry_run, publish_intent: "user_requested" }))
      .rejects.toThrow(/bad\.ipynb.*cells must be an array/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("enforces durable per-user and per-project export caps, releases and expires leases", async () => {
    const { stub, workspace } = fixture();
    const acquire = (projectId: string, userId: string) => workspace.acquireCodeArchiveLease({ projectId, userId });
    const first = await acquire("a", "one");
    if (!first.ok) throw new Error("Expected a lease");
    expect(await acquire("b", "one")).toMatchObject({ ok: true });
    expect(await acquire("c", "one")).toEqual({ ok: false });
    expect(await acquire("a", "two")).toMatchObject({ ok: true });
    expect(await acquire("a", "three")).toMatchObject({ ok: true });
    expect(await acquire("a", "four")).toEqual({ ok: false });
    await workspace.releaseCodeArchiveLease(first.leaseId);
    const replacement = await acquire("a", "one");
    if (!replacement.ok) throw new Error("Expected a replacement lease");
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      const row = sql.exec("SELECT expires_at_ms FROM code_archive_leases WHERE id = ?", replacement.leaseId).one();
      expect(Number(row.expires_at_ms) - Date.now()).toBeGreaterThan(590_000);
      expect(Number(row.expires_at_ms) - Date.now()).toBeLessThanOrEqual(600_000);
      sql.exec("UPDATE code_archive_leases SET expires_at_ms = 0 WHERE id = ?", replacement.leaseId);
    });
    expect(await acquire("a", "one")).toMatchObject({ ok: true });
    await runInDurableObject(stub, async (_, state) => {
      expect(state.storage.sql.exec("SELECT id FROM code_archive_leases WHERE id = ?", replacement.leaseId).toArray()).toEqual([]);
    });
  });

  it("extends an existing lease from renewal time and never recreates a released lease", async () => {
    const { stub, workspace } = fixture();
    const lease = await workspace.acquireCodeArchiveLease({ projectId: "a", userId: "one" });
    if (!lease.ok) throw new Error("Expected a lease");
    await runInDurableObject(stub, async (_, state) => {
      state.storage.sql.exec("UPDATE code_archive_leases SET expires_at_ms = ? WHERE id = ?", Date.now() + 1_000, lease.leaseId);
    });
    const now = Date.now();
    expect(await workspace.renewCodeArchiveLease(lease.leaseId)).toBe(true);
    await runInDurableObject(stub, async (_, state) => {
      const { expires_at_ms } = state.storage.sql.exec<{ expires_at_ms: number }>(
        "SELECT expires_at_ms FROM code_archive_leases WHERE id = ?", lease.leaseId).one();
      expect(expires_at_ms).toBeGreaterThanOrEqual(now + 600_000);
      expect(expires_at_ms).toBeLessThanOrEqual(Date.now() + 600_000);
    });
    await workspace.releaseCodeArchiveLease(lease.leaseId);
    expect(await workspace.renewCodeArchiveLease(lease.leaseId)).toBe(false);
    await runInDurableObject(stub, async (_, state) => {
      expect(state.storage.sql.exec("SELECT id FROM code_archive_leases").toArray()).toEqual([]);
    });
  });

  it("resolves registry ids before names, includes clones, and leaves unprovisioned records untouched", async () => {
    const { stub, workspace } = fixture();
    const createdAt = "2026-11-01T00:00:00.000Z";
    const records = [
      { id: "other", name: "proj-a", createdAt, backend: "do-r2" },
      { id: "proj-a", name: "My App", createdAt, backend: "do-r2" },
      { id: "proj-c", name: "資料", createdAt, backend: "do-r2" },
      { id: "proj-b", name: "Copy", kind: "clone", clonedFromProjectId: "proj-a", createdAt, backend: "do-r2" },
    ];
    await runInDurableObject(stub, async (_, state) => { state.storage.kv.put("projects:v1", records); });
    const byName = (ref: string) => workspace.resolveCodeProject(ref, { byId: false });
    const byId = (ref: string) => workspace.resolveCodeProject(ref, { byId: true });
    expect(await byName("PROJ-A")).toBe("ambiguous");
    expect(await byId("PROJ-A")).toBeNull();
    expect(await byId("My App")).toBeNull();
    expect(await byId("proj-a")).toEqual({ id: "proj-a", name: "My App", createdAt });
    expect(await byName("MY App")).toEqual(await byId("proj-a"));
    expect(await byName("PROJ-C")).toEqual(await byId("proj-c"));
    expect(await byName(" 資料 ")).toEqual(await byId("proj-c"));
    expect(await byName("映像")).toBeNull();
    expect(await byName("Copy")).toEqual(await byId("proj-b"));
    expect(await byName("absent")).toBeNull();
    for (const ref of ["PROJ-A", "my app"]) expect(await workspace.findProject(ref)).toEqual({ id: "proj-a", name: "My App", createdAt });
    expect(await workspace.findProject("copy")).toEqual({ id: "proj-b", name: "Copy", createdAt });
    expect(await workspace.findProject("資料")).toEqual({ id: "proj-c", name: "資料", createdAt });
    for (const ref of ["missing", "!!!", "", null, 123]) expect(await workspace.findProject(ref)).toBeNull();
    await runInDurableObject(stub, async (_, state) => { expect(state.storage.kv.get("projects:v1")).toEqual(records); });
    await runInDurableObject(stub, async (_, state) => {
      state.storage.kv.put("projects:v1", [...records, { ...records[2], id: "proj-d", name: "映像" }]);
    });
    expect(await byName("資料")).toBe("ambiguous");
    expect(await byName("映像")).toBe("ambiguous");
    expect(await byId("proj-d")).toMatchObject({ name: "映像" });
  });
});

describe("project filesystem compatibility with main", () => {
  const options = { recursive: true, includeHidden: true };

  it.each(["directory", "file"])("lists a top-level workspace %s exactly as main does", async kind => {
    const { stub, project } = fixture();
    await project.writeFile("/config.txt", "root");
    if (kind === "directory") await project.writeFile("./workspace/config.txt", "nested");
    else await project.writeFile("./workspace", "single");
    await runInDurableObject(stub, async (_, state) => {
      state.storage.sql.exec("UPDATE cf_workspace_default SET modified_at = 1234");
    });
    // wfs-main.ts: readDir orders directories before files and collectEntries recurses immediately.
    // toListEntry and relativeUnderRoot both strip the /workspace mount prefix (including its exact root).
    const entry = (name: string, type: string, size: number, absolutePath: string) => ({
      name, type, size, absolutePath, relativePath: absolutePath.slice(1), mimeType: "text/plain",
      modifiedAt: new Date(1234000).toISOString(),
    });
    const root = entry("config.txt", "file", 4, "/config.txt");
    const files = kind === "directory"
      ? [entry("workspace", "directory", 0, "/"), entry("config.txt", "file", 6, "/config.txt"), root]
      : [root, entry("workspace", "file", 6, "/")];
    expect(await stub.projectListFiles("/", options)).toEqual({
      success: true, path: "/", timestamp: expect.any(String), count: files.length, files,
    });
  });

  it.each(["round trip", "pre-PR snapshot"])("preserves both config files when restoring a %s", async mode => {
    const { stub, project } = fixture();
    await project.writeFile("/config.txt", "root");
    await project.writeFile("./workspace/config.txt", "nested");
    // Main snapshots each listed absolutePath. Both are /config.txt, so both entries use the
    // root file's bytes and blob key. Restore uses the same listing when pruning extra paths.
    const sha256 = await hash("root");
    const blobKey = `project-source-snapshots/${stub.id}/${sha256}`;
    const entry = { path: "config.txt", size: 4, sha256, blobKey };
    const entries = [entry, entry];
    const id = await hash(JSON.stringify(entries.map(e => [e.path, e.size, e.sha256])));
    if (mode === "round trip") {
      expect(await project.createSourceSnapshot()).toMatchObject({ id, fileCount: 2, totalBytes: 8, entries });
    } else {
      await env.R2_BUCKET.put(blobKey, "root");
      await runInDurableObject(stub, async (_, state) => {
        state.storage.kv.put(`project-source-snapshot:${id}`, { id, entries, createdAt: projectCreatedAt, fileCount: 2, totalBytes: 8 });
      });
    }
    await project.writeFile("/config.txt", "later");
    await project.writeFile("/extra", "prune");
    await project.restoreSourceSnapshot(id);
    expect(await project.readFile("/config.txt")).toMatchObject({ content: "root" });
    expect(await project.readFile("./workspace/config.txt")).toMatchObject({ content: "nested" });
    expect(await project.exists("/extra")).toEqual({ exists: false });
  });

  it.each(["directory", "file"])("collects main's build bytes for a top-level workspace %s", async kind => {
    const { project } = fixture();
    await project.writeFile("/config.txt", "root");
    if (kind === "directory") await project.writeFile("./workspace/config.txt", "nested");
    else await project.writeFile("./workspace", "single");
    // Main's /workspace file is listed as / (an empty build path, skipped). Its directory
    // variant lists /config.txt twice, and both streamed reads open the actual root file.
    const sandbox = { readFile: vi.fn(async () => null) } as unknown as ProjectBuildSandboxLike;
    const source = await collectProjectSourceFiles(project, { sandbox, workdir: "/workspace/demo" });
    const root = { path: "config.txt", bytes: new TextEncoder().encode("root"), sha256: await hash("root") };
    expect(source.changedFiles).toEqual(kind === "directory" ? [root, root] : [root]);
  });
});

describe("project registry removal", () => {
  async function registeredProjects() {
    const { workspace, stub } = fixture();
    const records: WorkspaceProject[] = [];
    for (const name of ["First", "Second"]) {
      const record = await workspace.createProject({ name, description: name });
      await new ProjectFilesystemClient(env, record.id).writeFile("/src", "original");
      records.push(record);
    }
    const baseVersion = await hash("original");
    const save = (record: WorkspaceProject) => new ProjectFilesystemClient(env, record.id).writeCodeFile({
      actorUserId: "editor", projectId: record.id, path: "/src", content: "saved", baseVersion, projectCreatedAt: record.createdAt,
    });
    return { workspace, stub, records, save };
  }

  it("removes both registry entries before tombstoning and keeps them removed if a tombstone fails", async () => {
    const { workspace, records, save } = await registeredProjects();
    const persisted = WorkspaceFilesystemDO.prototype.setProjectIdentity;
    const registryAtTombstone: unknown[] = [];
    const hook = vi.spyOn(WorkspaceFilesystemDO.prototype, "setProjectIdentity").mockImplementation(async function (
      this: WorkspaceFilesystemDO, identity,
    ) {
      registryAtTombstone.push(await workspace.listProjectsForMigrationReset());
      if (this["ctx"].id.equals(env.WORKSPACE_FS.idFromName(records[0].id))) throw new Error("Injected tombstone failure");
      return persisted.call(this, identity);
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const removed = await workspace.removeProjects(records.map(p => p.id));
      expect(removed.deleted.map(p => p.id)).toEqual(records.map(p => p.id));
      expect(registryAtTombstone).toEqual([[], []]);
      expect(logged).toHaveBeenCalledExactlyOnceWith("Failed to persist project identity tombstone");
    } finally { hook.mockRestore(); logged.mockRestore(); }
    for (const record of records) {
      expect(await workspace.findProject(record.id)).toBeNull();
      expect(await new ProjectFilesystemClient(env, record.id).readFile("/src")).toMatchObject({ content: "original" });
    }
    expect(await save(records[1])).toEqual({ ok: false, code: "project_changed" });
  });

  it("writes no tombstones when the registry write fails and both identities stay writable", async () => {
    const { workspace, stub, records, save } = await registeredProjects();
    const tombstones = vi.spyOn(WorkspaceFilesystemDO.prototype, "setProjectIdentity");
    try {
      await runInDurableObject(stub, async (instance, state) => {
        const kv = state.storage.kv;
        const put = kv.put.bind(kv);
        const failure = vi.spyOn(kv, "put").mockImplementation((key, value) => {
          if (key === "projects:v1") throw new Error("Injected registry failure");
          put(key, value);
        });
        try {
          await expect(instance.deleteProjectsForWorkspace()).rejects.toThrow("Injected registry failure");
        } finally { failure.mockRestore(); }
      });
      expect(tombstones).not.toHaveBeenCalled();
    } finally { tombstones.mockRestore(); }
    for (const record of records) {
      expect(await workspace.findProject(record.id)).toMatchObject({ createdAt: record.createdAt });
      expect(await save(record)).toMatchObject({ ok: true });
      expect(await new ProjectFilesystemClient(env, record.id).readFile("/src")).toMatchObject({ content: "saved" });
    }
  });
});
