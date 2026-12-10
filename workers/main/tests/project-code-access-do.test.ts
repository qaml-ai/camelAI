import { __testing as codeMode } from "../src/code-mode-tools";
import { collectProjectSourceFiles } from "../src/project-build-source";
import type { ProjectBuildSandboxLike } from "../src/project-worker-bundle";
import type { ChatEnv } from "../src/chat-thread/types";
import { readTestZip } from "../../../tests/read-test-zip";
import * as codeLimits from "../src/project-code-access";
import { env as bindings, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { ProjectFilesystemClient, WorkspaceFilesystemClient, WorkspaceFilesystemDO, type WorkspaceFilesystemEnv, type WorkspaceProject } from "../src/workspace-filesystem-do";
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
  return { id, stub, project: new ProjectFilesystemClient(env, id), workspace: new WorkspaceFilesystemClient(env, id) };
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
      expect(await project.writeCodeFile({ projectCreatedAt, path, content: "changed", baseVersion: version })).toEqual({ ok: false, code: "symlink" });
      expect(await project.readCodeFileStream(path)).toMatchObject({ success: false, code: "ELOOP" });
    }
    for (const [path, code] of [["/missing", "not_found"], ["/src", "is_directory"], ["/src/../a", "invalid_path"]]) {
      expect(await project.readCodeFile(path)).toEqual({ ok: false, code });
      expect(await project.writeCodeFile({ projectCreatedAt, path, content: "x", baseVersion: version })).toEqual({ ok: false, code });
    }
  });

  it("reads and saves only the selected sibling when a filename ends in a space", async () => {
    const { stub, project } = fixture();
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
    expect(await project.writeCodeFile({ projectCreatedAt, path, content: "edited", baseVersion: read.file.version }))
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
    const { stub, project } = fixture();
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
        expect(await instance.projectWriteCodeFile({ projectCreatedAt, path: "/local", content: "edit", baseVersion: await hash("fixture") }))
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
    const { stub, project } = fixture();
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
        expect(await instance.projectWriteCodeFile({ projectCreatedAt, path: "/spill", baseVersion: "0".repeat(64), content: "" }))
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
    const save = { path: "/code", baseVersion: await hash("scaffold"), content: "old draft", projectCreatedAt: old.createdAt };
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
      path: "/src", projectCreatedAt: records[0].createdAt, baseVersion: await hash("original"), content: "edited",
    })).toMatchObject({ ok: true });
  });

  it("claims a legacy project's missing identity on the first save", async () => {
    const { project } = fixture();
    await project.writeFile("/legacy", "original");
    const save = { projectCreatedAt, path: "/legacy", baseVersion: await hash("original"), content: "original" };
    expect(await project.writeCodeFile(save)).toMatchObject({ ok: true });
    expect(await project.writeCodeFile({ ...save, projectCreatedAt: "other" })).toEqual({ ok: false, code: "project_changed" });
  });

  it("refuses binary files and classifies a large file before reading its bytes", async () => {
    const { stub, project } = fixture();
    await project.writeBinaryFile("/binary", btoa("\x00\xff"));
    expect(await project.readCodeFile("/binary")).toMatchObject({ ok: true, file: { kind: "binary", size: 2 } });
    expect(await project.writeCodeFile({ projectCreatedAt, path: "/binary", content: "", baseVersion: "0".repeat(64) })).toEqual({ ok: false, code: "binary" });
    expect(await project.writeFile("/large", "x".repeat(1_600_000))).toEqual({ success: true });
    await runInDurableObject(stub, async (instance, state) => {
      expect(state.storage.sql.exec("SELECT storage_backend FROM cf_workspace_default WHERE path = '/large'").one().storage_backend).toBe("r2");
      const bytes = vi.spyOn(instance["env"].R2_BUCKET, "get");
      try {
        expect(await instance.projectReadCodeFile("/large")).toMatchObject({ ok: true, file: { kind: "too_large", limit: PROJECT_CODE_MAX_FILE_BYTES } });
        expect(await instance.projectWriteCodeFile({ projectCreatedAt, path: "/large", content: "small", baseVersion: "0".repeat(64) })).toEqual({ ok: false, code: "too_large" });
        expect(bytes).not.toHaveBeenCalled();
      } finally { bytes.mockRestore(); }
    });
    await project.writeFile("/small", "a");
    expect(await project.writeCodeFile({ projectCreatedAt, path: "/small", content: "é".repeat(PROJECT_CODE_MAX_FILE_BYTES / 2 + 1), baseVersion: "0".repeat(64) }))
      .toEqual({ ok: false, code: "too_large" });
  });

  it("rejects oversized inline files without selecting their content", async () => {
    const { stub, project } = fixture();
    const path = "/inline";
    const size = PROJECT_CODE_MAX_FILE_BYTES + 1;
    await project.writeFile(path, "x".repeat(size));
    await runInDurableObject(stub, async (instance, state) => {
      expect(state.storage.sql.exec("SELECT storage_backend FROM cf_workspace_default WHERE path = ?", path).one().storage_backend).toBe("inline");
      const sql = vi.spyOn(state.storage.sql, "exec");
      try {
        expect(await instance.projectReadCodeFile(path)).toMatchObject({ ok: true, file: { kind: "too_large", size } });
        expect(await instance.projectWriteCodeFile({ projectCreatedAt, path, baseVersion: "0".repeat(64), content: "small" })).toEqual({ ok: false, code: "too_large" });
        const selects = sql.mock.calls.filter(([query, ...args]) => /SELECT/i.test(query) && args.includes(path));
        expect(selects.length).toBeGreaterThan(0);
        for (const [query] of selects) expect(query).not.toMatch(/\bcontent\b|SELECT\s+\*/i);
      } finally { sql.mockRestore(); }
    });
  });

  it.each(["edited", "\uFEFFedited"])("preserves exactly one BOM on save %#", async content => {
    const { stub, project } = fixture();
    const path = "/index.ts";
    await project.writeFile(path, "\uFEFForiginal");
    const read = await project.readCodeFile(path);
    if (!read.ok || read.file.kind !== "text") throw new Error("Expected text");
    expect(read.file.content).toBe("original");
    expect(read.file.version).toBe(await hash("\uFEFForiginal"));
    const result = await project.writeCodeFile({ projectCreatedAt, path, content, baseVersion: read.file.version });
    await runInDurableObject(stub, async instance => {
      const bytes = await instance["projectWorkspace"].readFileBytes(path);
      expect(bytes).toEqual(new TextEncoder().encode("\uFEFFedited"));
      expect(result).toMatchObject({ ok: true, size: bytes!.length, version: await sha256HexOfBytes(bytes!) });
    });
  });

  it("counts the restored BOM in the saved byte limit", async () => {
    const { project } = fixture();
    const path = "/bom";
    const original = "\uFEFForiginal";
    await project.writeFile(path, original);
    const baseVersion = await hash(original);
    const save = (length: number) => project.writeCodeFile({ projectCreatedAt, path, baseVersion, content: "x".repeat(length) });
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
    const { stub } = fixture();
    await runInDurableObject(stub, async instance => {
      const keys = vi.spyOn(instance["fileMutationQueues"], "set");
      const path = "workspace/config.txt";
      try {
        await instance.projectWriteFile(path, "start");
        await instance.projectEditTextFile(path, [{ oldText: "start", newText: "end" }]);
        await instance.projectWriteBinaryFile(path, btoa("data"));
        await instance.projectAdoptR2File(path, new Response("r2").body!, 2);
        await instance.projectWriteCodeFile({ projectCreatedAt, path: "/" + path, content: "edit", baseVersion: await hash("r2") });
        await instance.projectDeleteFile(path);
        // mkdir stays as on main (it never entered the per-path queue).
        expect(keys.mock.calls.map(([key]) => key)).toEqual(Array(6).fill("project:/workspace/config.txt"));
      } finally { keys.mockRestore(); }
    });
  });

  it("uses main's copy and delete targets for a workspace-prefixed source", async () => {
    const { id, workspace } = fixture();
    const tools = new codeMode.CodeModeToolsExecutor(env as ChatEnv, { props: { workspaceId: id } } as never);
    await workspace.writeFile("workspace/config.txt", "nested");
    await workspace.writeFile("/config.txt", "root");
    // On main the tool passes normalized paths to readFile/writeBinaryFile, but passes the
    // incoming source path to deleteFile.
    await tools.callTool("move", { source: { location: "workspace", path: "workspace/config.txt" },
      destination: { location: "workspace", path: "workspace/moved.txt" }, deleteSource: true });
    expect(await workspace.readFile("/moved.txt")).toMatchObject({ content: "root" });
    expect(await workspace.exists("workspace/moved.txt")).toEqual({ exists: false });
    expect(await workspace.readFile("/config.txt")).toMatchObject({ content: "root" });
    expect(await workspace.exists("workspace/config.txt")).toEqual({ exists: false });
  });

  it("saves against exact bytes, rejects stale saves and serializes concurrent edits on the same path", async () => {
    const { project } = fixture();
    const path = "/index.ts";
    await project.writeFile(path, "old");
    const oldVersion = await hash("old");
    const newVersion = await hash("é!");
    const save = await project.writeCodeFile({ projectCreatedAt, path, content: "é!", baseVersion: oldVersion });
    expect(save).toEqual({ ok: true, path, version: newVersion, size: 3, modifiedAt: expect.any(String) });
    expect(await project.writeCodeFile({ projectCreatedAt, path, content: "stale", baseVersion: oldVersion })).toEqual({ ok: false, code: "conflict", currentVersion: newVersion });
    expect(await project.readCodeFile(path)).toMatchObject({ file: { content: "é!", version: newVersion } });

    await project.writeFile(path, "agent edit");
    const agentVersion = await hash("agent edit");
    expect(await project.writeCodeFile({ projectCreatedAt, path, content: "user edit", baseVersion: newVersion })).toEqual({ ok: false, code: "conflict", currentVersion: agentVersion });
    expect(await project.readFile(path)).toMatchObject({ content: "agent edit" });
    const results = await Promise.all(["first", "second"].map(content => project.writeCodeFile({ projectCreatedAt, path, content, baseVersion: agentVersion })));
    const winner = results.find(r => r.ok);
    expect(winner).toBeDefined();
    expect(results).toContainEqual({ ok: false, code: "conflict", currentVersion: winner?.version });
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
    for (const ref of ["PROJ-A", "my app"]) expect(await workspace.findProject(ref)).toEqual({ id: "proj-a", name: "My App", createdAt });
    expect(await workspace.findProject("copy")).toEqual({ id: "proj-b", name: "Copy", createdAt });
    expect(await workspace.findProject("資料")).toEqual({ id: "proj-c", name: "資料", createdAt });
    for (const ref of ["missing", "!!!", "", null, 123]) expect(await workspace.findProject(ref)).toBeNull();
    await runInDurableObject(stub, async (_, state) => { expect(state.storage.kv.get("projects:v1")).toEqual(records); });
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
      path: "/src", content: "saved", baseVersion, projectCreatedAt: record.createdAt,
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
