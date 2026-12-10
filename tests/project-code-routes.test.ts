import { beforeEach, describe, expect, it, vi } from "vitest";
import { codeFileUrl } from "@/lib/project-code";
import { PROJECT_CODE_MAX_FILE_BYTES } from "../workers/main/src/project-code-access";

vi.mock("../workers/main/src/workspace-filesystem-do", () => ({
  WorkspaceFilesystemClient: class {
    findProject = workspace.findProject;
  },
  ProjectFilesystemClient: class {
    writeCodeFile = project.projectWriteCodeFile;
    codeTree = project.projectCodeTree;
    readCodeFile = project.projectReadCodeFile;
    codeArchive = project.projectCodeArchive;
    readCodeFileStream = project.projectReadCodeFileStream;
  },
  projectNameKey: (name: string) => name.toLowerCase().replaceAll(" ", "-"),
}));
vi.mock("@/lib/auth.server", () => ({ getSession: vi.fn() }));
vi.mock("@/lib/auth-do", () => ({ getWorkerScript: vi.fn(), getWorkspaceAccessContext: vi.fn() }));
vi.mock("@/routes/api/workspaces.utils", async importOriginal => ({
  ...await importOriginal<typeof import("@/routes/api/workspaces.utils")>(), requireWorkspaceAccess: vi.fn(),
}));
import { getWorkerScript } from "@/lib/auth-do";
import { requireWorkspaceAccess } from "@/routes/api/workspaces.utils";
import { loader as tree } from "@/routes/api/workspaces.$id.projects.$project.code";
import { loader as file, action as save } from "@/routes/api/workspaces.$id.projects.$project.code.file";
import { loader as archive } from "@/routes/api/workspaces.$id.projects.$project.code.archive";
import { loader as app } from "@/routes/api/workspaces.$id.apps.$scriptName.project";
import { loader as raw } from "@/routes/api/workspaces.$id.projects.$project.code.raw";

const workspace = { findProject: vi.fn() };
const project = { projectWriteCodeFile: vi.fn(), projectCodeTree: vi.fn(), projectReadCodeFile: vi.fn(), projectCodeArchive: vi.fn(), projectReadCodeFileStream: vi.fn() };
const writeDataPoint = vi.fn();
const context = { cloudflare: { env: {
  OBSERVABILITY_EVENTS: { writeDataPoint },
} } };
const auth = { userId: "u", workspaceId: "ws", orgId: "org", access: "full", canWrite: true } as const;
const ref = { id: "p", name: "My App", createdAt: "2026-01-01T00:00:00.000Z" };
const params = { id: "ws", project: "My App", scriptName: "deployed" };
const modifiedAt = "2026-01-01T00:00:00.000Z";
const version = "a".repeat(64);
const writeInput = { path: "/x", content: "é", baseVersion: version };
const input = { ...writeInput, projectCreatedAt: ref.createdAt };
const saved = { path: "/x", size: 2, version, modifiedAt };
function args(query = "", init?: RequestInit) {
  return { context, params, request: new Request("https://example.test/code" + query, init) } as never;
}
function put(body: unknown, options: RequestInit = {}) {
  return args("", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), ...options });
}
function entry(path: string, type = "file", size = 4) {
  return { path, type, size, modifiedAt };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(requireWorkspaceAccess).mockResolvedValue(auth);
  workspace.findProject.mockResolvedValue(ref);
  project.projectWriteCodeFile.mockResolvedValue({ ok: true, ...saved });
});

describe("project code reads", () => {
  it.each([true, false])("returns the project creation time, tree and effective edit access %s", async canWrite => {
    vi.mocked(requireWorkspaceAccess).mockResolvedValue({ ...auth, canWrite });
    const listing = { entries: [entry("/a")], truncated: false };
    project.projectCodeTree.mockResolvedValue(listing);
    const res = await tree(args());
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await res.json()).toEqual({ project: ref, canEdit: canWrite, ...listing });
    expect(requireWorkspaceAccess).toHaveBeenCalledWith(expect.any(Request), context, "ws");
  });

  it("returns the storage error message on both read and save", async () => {
    const result = { ok: false, code: "storage_error" };
    project.projectReadCodeFile.mockResolvedValue(result);
    project.projectWriteCodeFile.mockResolvedValue(result);
    for (const response of [await file(args("?path=/x")), await save(put(input))]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        code: "storage_error", error: "This file's storage is inconsistent, so it can't be opened or saved here.",
      });
    }
  });

  it("reports missing projects and unexpected storage errors", async () => {
    workspace.findProject.mockResolvedValueOnce(null);
    const missing = await tree(args());
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "Project not found", code: "project_not_found" });
    project.projectCodeTree.mockRejectedValue(new Error("unavailable"));
    expect((await tree(args())).status).toBe(500);
  });

  it("returns the file DTO at its normalized path", async () => {
    const dto = { ...saved, kind: "text", content: "é" };
    project.projectReadCodeFile.mockResolvedValue({ ok: true, file: dto });
    expect(await (await file(args("?path=.//x"))).json()).toEqual(dto);
    expect(project.projectReadCodeFile).toHaveBeenCalledWith("/x");
  });

  it.each(["/settings ", " settings "])("round-trips %j through the client URL, file loader and save action", async inputPath => {
    const path = inputPath.startsWith("/") ? inputPath : "/" + inputPath;
    const files = new Map([["/settings", "plain"], [path, "spaced"]]);
    project.projectReadCodeFile.mockImplementation((path: string) => ({
      ok: true, file: { ...saved, path, kind: "text", content: files.get(path) },
    }));
    project.projectWriteCodeFile.mockImplementation(({ path, content }) => {
      files.set(path, content);
      return { ok: true, ...saved, path };
    });
    const url = new URL(codeFileUrl(params.id, params.project, inputPath), "https://example.test");
    const dto = await (await file(args(url.search))).json() as { path: string; version: string; content: string };
    expect(dto).toMatchObject({ path, content: "spaced" });
    const res = await save(put({ ...input, path: dto.path, baseVersion: dto.version, content: "edited" }));
    expect(res.status).toBe(200);
    expect([...files]).toEqual([["/settings", "plain"], [path, "edited"]]);
  });

  it.each([["not_found", 404, "File not found"], ["invalid_path", 400, "Invalid file path"], ["is_directory", 400, "That path is a folder"]])(
    "maps %s to HTTP %s", async (code, status, error) => {
      project.projectReadCodeFile.mockResolvedValue({ ok: false, code });
      const res = await file(args("?path=/x"));
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ code, error });
    },
  );

  it.each(["", "/", "/a/../b", "/a/%2e%2e/b", "/a%5Cb", "/a%00b", "/a%1fb", "/a%7fb"])("rejects path %s before accessing storage", async path => {
    const res = await file(args("?path=" + path));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid file path", code: "invalid_path" });
    expect(workspace.findProject).not.toHaveBeenCalled();
    expect(project.projectReadCodeFile).not.toHaveBeenCalled();
  });
});

describe("project code saves", () => {
  it("checks write permission first and passes through the access failure", async () => {
    const denied = Response.json({ error: "Read-only workspace access" }, { status: 403 });
    vi.mocked(requireWorkspaceAccess).mockRejectedValue(denied);
    expect(await save(put(input))).toBe(denied);
    expect(requireWorkspaceAccess).toHaveBeenCalledWith(expect.any(Request), context, "ws", { requireWrite: true });
    expect(workspace.findProject).not.toHaveBeenCalled();
    expect(project.projectWriteCodeFile).not.toHaveBeenCalled();
  });

  it("refuses a missing project before writing any file", async () => {
    workspace.findProject.mockResolvedValue(null);
    const res = await save(put(input));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "project_not_found" });
    expect(project.projectWriteCodeFile).not.toHaveBeenCalled();
  });

  it("returns a conflict for a recreated project", async () => {
    const res = await save(put({ ...input, projectCreatedAt: "another creation time" }));
    expect(project.projectWriteCodeFile).not.toHaveBeenCalled();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: "project_changed", error: "This project was deleted and recreated since you opened it, so your edits can't be saved here." });
  });

  it.each([undefined, 42])("requires a string project creation time (%s)", async projectCreatedAt => {
    const res = await save(put({ ...input, projectCreatedAt }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: "invalid_request" });
    expect(project.projectWriteCodeFile).not.toHaveBeenCalled();
  });

  it("returns the latest version on conflict", async () => {
    project.projectWriteCodeFile.mockResolvedValue({ ok: false, code: "conflict", currentVersion: version });
    const res = await save(put(input));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: "conflict", error: "This file changed since you opened it.", currentVersion: version });
    expect(writeDataPoint).toHaveBeenCalledOnce();
    expect(writeDataPoint.mock.calls[0][0].blobs[4]).toBe("conflict");
  });

  it.each([null, [], { ...input, path: 1 }, { ...input, content: null }, { ...input, baseVersion: "short" }, { ...input, baseVersion: version.toUpperCase() }])(
    "rejects invalid body %#", async body => {
      const res = await save(put(body));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ code: "invalid_request" });
      expect(project.projectWriteCodeFile).not.toHaveBeenCalled();
    },
  );

  it("checks JSON, method, path and both advertised and actual request bytes", async () => {
    expect((await save(put(input, { body: "{" }))).status).toBe(400);
    expect((await save(put(input, { headers: { "Content-Type": "text/plain" } }))).status).toBe(400);
    expect((await save(put(input, { method: "PATCH" }))).status).toBe(405);
    const invalid = await save(put({ ...input, path: "/../src" }));
    expect(await invalid.json()).toMatchObject({ code: "invalid_path" });
    const maxBodyBytes = PROJECT_CODE_MAX_FILE_BYTES * 6 + 64 * 1024;
    expect((await save(put(input, { headers: { "Content-Length": String(maxBodyBytes + 1) } }))).status).toBe(413);
    expect((await save(put(input, { body: " ".repeat(maxBodyBytes + 1) }))).status).toBe(413);
    const overFileLimit = await save(put({ ...input, content: "é".repeat(PROJECT_CODE_MAX_FILE_BYTES / 2 + 1) }));
    expect(overFileLimit.status).toBe(413);
    expect(await overFileLimit.json()).toEqual({ code: "too_large", limit: PROJECT_CODE_MAX_FILE_BYTES });
    expect(project.projectWriteCodeFile).not.toHaveBeenCalled();
  });

  it("accepts a sub-MiB file that expands beyond 1.5 MiB in JSON", async () => {
    const content = '"\n'.repeat(PROJECT_CODE_MAX_FILE_BYTES / 2 - 1);
    const body = { ...input, content };
    expect(JSON.stringify(body).length).toBeGreaterThan(PROJECT_CODE_MAX_FILE_BYTES * 1.5);
    expect((await save(put(body))).status).toBe(200);
    expect(project.projectWriteCodeFile).toHaveBeenCalledWith({ ...input, content });
  });

  it.each([["symlink", 400], ["binary", 400], ["is_directory", 400], ["invalid_path", 400], ["not_found", 404], ["too_large", 413], ["project_changed", 409]])(
    "maps save failure %s", async (code, status) => {
      project.projectWriteCodeFile.mockResolvedValue({ ok: false, code });
      const res = await save(put(input));
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject(code === "too_large" ? { code, limit: PROJECT_CODE_MAX_FILE_BYTES } : { code });
    },
  );

  it("returns the saved version and records one save event", async () => {
    const res = await save(put(input));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(saved);
    expect(project.projectWriteCodeFile).toHaveBeenCalledWith(input);
    const points = writeDataPoint.mock.calls.map(([point]) => point);
    const saves = points.filter(point => point.blobs[0] === "project_code_file_saved");
    expect(saves).toHaveLength(1);
    expect(saves[0].blobs.slice(2, 5)).toEqual(["project_code", "save", "ok"]);
    expect(saves[0].blobs.slice(9, 12)).toEqual(["ws", "org", "u"]);
    expect(saves[0].doubles[4]).toBe(2);
  });
});

describe("project ZIP and deployed app lookup", () => {
  it("returns the plain text size error when the project refuses the archive", async () => {
    project.projectCodeArchive.mockResolvedValue({ ok: false, code: "too_large" });
    const res = await archive(args());
    expect(res.status).toBe(413);
    expect(res.headers.get("Content-Type")).toBe("text/plain");
    expect(await res.text()).toBe("This project is too large to download as a zip.");
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it("streams a private ZIP attachment rooted at the project slug", async () => {
    const bytes = Uint8Array.of(0x50, 0x4b, 0x03, 0x04);
    project.projectCodeArchive.mockResolvedValue({ ok: true, stream: new Response(bytes).body, fileCount: 4, totalBytes: 16 });
    const res = await archive(args());
    expect(project.projectCodeArchive).toHaveBeenCalledExactlyOnceWith({ rootName: "my-app" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="my-app.zip"');
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    expect(writeDataPoint.mock.calls[0][0].blobs[0]).toBe("project_code_archive_exported");
    expect(writeDataPoint.mock.calls[0][0].doubles.slice(3)).toEqual([4, 16]);
  });

  it("resolves workspace access and the project before requesting an archive", async () => {
    vi.mocked(requireWorkspaceAccess).mockRejectedValueOnce(new Response(null, { status: 403 }));
    expect((await archive(args())).status).toBe(403);
    expect(workspace.findProject).not.toHaveBeenCalled();
    workspace.findProject.mockResolvedValue(null);
    expect((await archive(args())).status).toBe(404);
    expect(project.projectCodeArchive).not.toHaveBeenCalled();
  });

  it("checks the app's workspace before resolving its project in the registry", async () => {
    vi.mocked(getWorkerScript).mockResolvedValueOnce(null).mockResolvedValueOnce({ workspace_id: "other", project_id: "p" } as never)
      .mockResolvedValueOnce({ workspace_id: "ws", project_id: null } as never).mockResolvedValue({ workspace_id: "ws", project_id: "p" } as never);
    expect((await app(args())).status).toBe(404);
    expect((await app(args())).status).toBe(404);
    expect(await (await app(args())).json()).toEqual({ project: null });
    expect(workspace.findProject).not.toHaveBeenCalled();
    expect(await (await app(args())).json()).toEqual({ project: ref });
    workspace.findProject.mockResolvedValue(null);
    expect(await (await app(args())).json()).toEqual({ project: null });
    expect(getWorkerScript).toHaveBeenCalledWith(context.cloudflare.env, "org", "deployed");
    expect(workspace.findProject).toHaveBeenCalledWith("p");
  });
});

describe("project code raw bytes", () => {
  it("streams an image inline with the untrusted-file headers, without following symlinks", async () => {
    project.projectReadCodeFileStream.mockResolvedValue({ success: true, stream: new Response("png").body, size: 3 });
    const res = await raw(args("?path=" + encodeURIComponent("/public/logo.png")));
    expect(res.status).toBe(200);
    expect(project.projectReadCodeFileStream).toHaveBeenCalledWith("/public/logo.png");
    expect(workspace.findProject).toHaveBeenCalledWith("My App");
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Content-Disposition")).toBe('inline; filename="logo.png"');
    expect(res.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Content-Length")).toBe("3");
    expect(await res.text()).toBe("png");
  });

  it("forces a download when asked and for types that never render inline", async () => {
    project.projectReadCodeFileStream.mockResolvedValue({ success: true, stream: new Response("x").body });
    const forced = await raw(args("?download=1&path=" + encodeURIComponent("/public/logo.png")));
    expect(forced.headers.get("Content-Disposition")).toBe('attachment; filename="logo.png"');
    project.projectReadCodeFileStream.mockResolvedValue({ success: true, stream: new Response("x").body });
    const binary = await raw(args("?path=" + encodeURIComponent("/bin/tool.wasm")));
    expect(binary.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(binary.headers.get("Content-Disposition")).toBe('attachment; filename="tool.wasm"');
  });

  it.each([
    "?path=" + encodeURIComponent("/../etc/passwd"),
    "?path=/a/%2e%2e/b",
    "?path=" + encodeURIComponent("/a\\b"),
    "?path=" + encodeURIComponent("/a\u0000b"),
    "?path=",
    "",
  ])("refuses unsafe path query %j without reading", async query => {
    const res = await raw(args(query));
    expect(res.status).toBe(400);
    expect(project.projectReadCodeFileStream).not.toHaveBeenCalled();
  });

  it.each([
    ["ENOENT", 404, "not_found"],
    ["EISDIR", 400, "is_directory"],
    ["ELOOP", 400, "symlink"],
  ])("maps %s to %i", async (errorCode, status, code) => {
    project.projectReadCodeFileStream.mockResolvedValue({ success: false, code: errorCode });
    const res = await raw(args("?path=%2Fx"));
    expect(res.status).toBe(status);
    expect(((await res.json()) as { code?: string }).code).toBe(code);
  });

  it("follows the workspace access check", async () => {
    vi.mocked(requireWorkspaceAccess).mockRejectedValue(Response.json({ error: "Workspace not found" }, { status: 404 }));
    const res = await raw(args("?path=%2Fx"));
    expect(res.status).toBe(404);
    expect(project.projectReadCodeFileStream).not.toHaveBeenCalled();
  });
});
