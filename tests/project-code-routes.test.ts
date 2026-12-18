import { beforeEach, describe, expect, it, vi } from "vitest";
import { codeFileUrl } from "@/lib/project-code";
import type { BillingPlan, BillingStatus } from "@/types";
import { PROJECT_CODE_MAX_FILE_BYTES } from "../workers/main/src/project-code-access";

vi.mock("../workers/main/src/workspace-filesystem-do", () => ({
  WorkspaceFilesystemClient: class {
    resolveCodeProject = workspace.resolveCodeProject;
    acquireCodeArchiveLease = workspace.acquireCodeArchiveLease;
    renewCodeArchiveLease = workspace.renewCodeArchiveLease;
    releaseCodeArchiveLease = workspace.releaseCodeArchiveLease;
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
vi.mock("@/lib/wait-until", () => ({ waitUntil: vi.fn() }));
vi.mock("@/lib/auth.server", () => ({ getSession: vi.fn() }));
vi.mock("@/lib/auth-do", () => ({ getWorkerScript: vi.fn(), getWorkspaceAccessContext: vi.fn(), getOrg: vi.fn(), isOrgAdmin: vi.fn() }));
vi.mock("@/routes/api/workspaces.utils", async importOriginal => ({
  ...await importOriginal<typeof import("@/routes/api/workspaces.utils")>(), requireWorkspaceAccess: vi.fn(),
}));
import { waitUntil } from "@/lib/wait-until";
import { getOrg, getWorkerScript, isOrgAdmin } from "@/lib/auth-do";
import { requireWorkspaceAccess } from "@/routes/api/workspaces.utils";
import { loader as tree } from "@/routes/api/workspaces.$id.projects.$project.code";
import { loader as file, action as save } from "@/routes/api/workspaces.$id.projects.$project.code.file";
import { loader as archive } from "@/routes/api/workspaces.$id.projects.$project.code.archive";
import { loader as app } from "@/routes/api/workspaces.$id.apps.$scriptName.project";
import { loader as raw } from "@/routes/api/workspaces.$id.projects.$project.code.raw";

const workspace = { resolveCodeProject: vi.fn(), acquireCodeArchiveLease: vi.fn(), renewCodeArchiveLease: vi.fn(), releaseCodeArchiveLease: vi.fn() };
const project = { projectWriteCodeFile: vi.fn(), projectCodeTree: vi.fn(), projectReadCodeFile: vi.fn(), projectCodeArchive: vi.fn(), projectReadCodeFileStream: vi.fn() };
const writeDataPoint = vi.fn();
const getMemberCount = vi.fn();
const getInvitations = vi.fn();
const context = { cloudflare: { env: {
  ORG: { idFromName: (id: string) => id, get: () => ({ getMemberCount, getInvitations }) },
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
function args(query = "", init?: RequestInit, routeContext = context) {
  return { context: routeContext, params, request: new Request("https://example.test/code" + query, init) } as never;
}
function put(body: unknown, options: RequestInit = {}, routeContext = context) {
  return args("", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), ...options }, routeContext);
}
function entry(path: string, type = "file", size = 4) {
  return { path, type, size, modifiedAt };
}
function setPlan(billing_plan: BillingPlan, billing_status: BillingStatus) {
  vi.mocked(getOrg, { partial: true }).mockResolvedValue({ billing_plan, billing_status });
}

beforeEach(() => {
  vi.resetAllMocks();
  getMemberCount.mockResolvedValue(1);
  getInvitations.mockResolvedValue([]);
  vi.mocked(requireWorkspaceAccess).mockResolvedValue(auth);
  setPlan("starter", "active");
  vi.mocked(isOrgAdmin).mockResolvedValue(false);
  workspace.resolveCodeProject.mockResolvedValue(ref);
  workspace.acquireCodeArchiveLease.mockResolvedValue({ ok: true, leaseId: "lease" });
  workspace.releaseCodeArchiveLease.mockResolvedValue(undefined);
  project.projectWriteCodeFile.mockResolvedValue({ ok: true, ...saved });
});

describe("project code reads", () => {
  it.each([true, false])("returns the project creation time, tree and effective edit access %s", async canWrite => {
    vi.mocked(requireWorkspaceAccess).mockResolvedValue({ ...auth, canWrite });
    const listing = { entries: [entry("/a")], truncated: false };
    project.projectCodeTree.mockResolvedValue(listing);
    const res = await tree(args());
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await res.json()).toEqual({ project: ref, canEdit: canWrite, editAccess: canWrite ? "allowed" : "role", canManageBilling: false, upgradeBillingMode: "individual", ...listing });
    expect(requireWorkspaceAccess).toHaveBeenCalledWith(expect.any(Request), context, "ws");
  });

  it.each([
    { canWrite: true, admin: true, editAccess: "plan" },
    { canWrite: true, admin: false, editAccess: "plan" },
    { canWrite: false, admin: false, editAccess: "role" },
  ])("keeps code and downloads available on Free (write=$canWrite, admin=$admin)", async ({ canWrite, admin, editAccess }) => {
    setPlan("free", "inactive");
    // A read path that started requiring write access would reject the view-only member here.
    vi.mocked(requireWorkspaceAccess).mockImplementation(async (_request, _context, _workspaceId, options) => {
      if (options?.requireWrite && !canWrite) throw Response.json({ error: "Read-only workspace access" }, { status: 403 });
      return { ...auth, canWrite };
    });
    vi.mocked(isOrgAdmin).mockResolvedValue(admin);
    const listing = { entries: [entry("/x")], truncated: false };
    const dto = { ...saved, kind: "text", content: "é" };
    project.projectCodeTree.mockResolvedValue(listing);
    project.projectReadCodeFile.mockResolvedValue({ ok: true, file: dto });
    project.projectReadCodeFileStream.mockResolvedValue({ success: true, stream: new Response("é").body, size: 2 });
    project.projectCodeArchive.mockResolvedValue({ ok: true, stream: new Response("zip").body, fileCount: 1, totalBytes: 2 });

    const treeResponse = await tree(args());
    expect(treeResponse.status).toBe(200);
    expect(await treeResponse.json()).toEqual({ project: ref, ...listing, canEdit: false, editAccess, canManageBilling: admin, upgradeBillingMode: "individual" });
    expect(isOrgAdmin).toHaveBeenCalledWith(context.cloudflare.env, auth.userId, auth.orgId);
    const read = await file(args("?path=/x"));
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(dto);
    const download = await raw(args("?path=/x&download=1"));
    expect(download.status).toBe(200);
    expect(await download.text()).toBe("é");
    const zip = await archive(args());
    expect(zip.status).toBe(200);
    expect(await zip.text()).toBe("zip");
  });

  it.each([
    ["free", "inactive", true, true, 1, 0, "plan", "individual"],
    ["free", "inactive", true, true, 2, 0, "plan", "team"],
    ["free", "inactive", true, true, 1, 1, "plan", "team"],
    ["free", "inactive", true, false, 2, 0, "plan", "individual"],
    ["team", "past_due", true, true, 2, 0, "payment", "individual"],
    ["team", "past_due", false, false, 2, 0, "role", "individual"],
    ["team", "active", true, true, 2, 0, "allowed", "individual"],
  ] as const)("resolves %s/%s write=%s admin=%s with %i members and %i invitations", async (plan, status, canWrite, admin, members, invitations, editAccess, upgradeBillingMode) => {
    setPlan(plan, status);
    vi.mocked(requireWorkspaceAccess).mockResolvedValue({ ...auth, canWrite });
    vi.mocked(isOrgAdmin).mockResolvedValue(admin);
    getMemberCount.mockResolvedValue(members);
    getInvitations.mockResolvedValue([{ expires_at: 0 }, ...Array(invitations).fill({ expires_at: Date.now() + 60000 })]);
    project.projectCodeTree.mockResolvedValue({ entries: [], truncated: false });
    const res = await tree(args());
    expect(await res.json()).toMatchObject({ editAccess, canEdit: editAccess === "allowed", upgradeBillingMode });
    const reads = admin && editAccess === "plan" ? 1 : 0;
    expect(getMemberCount).toHaveBeenCalledTimes(reads);
    expect(getInvitations).toHaveBeenCalledTimes(reads);
  });

  it("serves the Free admin's tree on Individual when occupied seats cannot be read", async () => {
    setPlan("free", "inactive");
    vi.mocked(isOrgAdmin).mockResolvedValue(true);
    const error = new Error("Seat lookup unavailable");
    getMemberCount.mockRejectedValue(error);
    const listing = { entries: [entry("/x")], truncated: false };
    project.projectCodeTree.mockResolvedValue(listing);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await tree(args());
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ...listing, editAccess: "plan", upgradeBillingMode: "individual" });
      expect(log).toHaveBeenCalledWith(expect.any(String), error);
    } finally {
      log.mockRestore();
    }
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

  it.each(["", "&by=id"])("uses the requested lookup for every code route (%s)", async query => {
    const byId = Boolean(query);
    workspace.resolveCodeProject.mockResolvedValue(byId ? null : "ambiguous");
    const path = "?path=/x" + query;
    const responses = [await tree(args(path)), await file(args(path)), await raw(args(path)), await archive(args(path)),
      await save(args(path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) }))];
    for (const res of responses) {
      expect(res.status).toBe(byId ? 404 : 409);
      expect(await res.json()).toEqual(byId ? { code: "project_not_found", error: "Project not found" }
        : { code: "ambiguous_project", error: "More than one project matches this name, so its code can't be shown." });
    }
    expect(workspace.resolveCodeProject.mock.calls).toEqual(Array(5).fill([params.project, { byId }]));
    expect(workspace.acquireCodeArchiveLease).not.toHaveBeenCalled();
    for (const op of Object.values(project)) expect(op).not.toHaveBeenCalled();
  });

  it("stops at an unavailable registration before accessing files", async () => {
    vi.mocked(getWorkerScript).mockResolvedValueOnce({ workspace_id: "ws", project_id: "p" } as never);
    workspace.resolveCodeProject.mockResolvedValue("unavailable");
    for (const response of [await app(args()), await tree(args("?by=id")), await save(put(input))]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "project_unavailable" });
    }
    for (const op of Object.values(project)) expect(op).not.toHaveBeenCalled();
  });

  it("reports missing projects and unexpected storage errors", async () => {
    workspace.resolveCodeProject.mockResolvedValueOnce(null);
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
    expect(workspace.resolveCodeProject).not.toHaveBeenCalled();
    expect(project.projectReadCodeFile).not.toHaveBeenCalled();
  });
});

describe("project code saves", () => {
  async function expectPlanRefusal(response: Response) {
    expect(response.status).toBe(403);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ code: "code_editing_requires_paid_plan", error: "Editing code is available on paid plans." });
    expect(project.projectWriteCodeFile).not.toHaveBeenCalled();
    const events = writeDataPoint.mock.calls.map(([point]) => point.blobs);
    expect(events.map(blobs => [blobs[0], blobs[4]])).toEqual([
      ["project_code_edit_refused", "plan_required"],
      ["project_code_file_saved", "plan_required"],
    ]);
    expect(events[0].slice(2, 4)).toEqual(["project_code", "save"]);
    expect(events[0].slice(9, 12)).toEqual(["ws", "org", "u"]);
    expect(events[0][14]).toBe("payg");
  }

  it.each([
    ["free", "active", false],
    ["payg", "active", false],
    ["payg", "inactive", false],
    ["starter", "active", true],
    ["pro", "active", true],
    ["team", "active", true],
    ["enterprise", "enterprise", true],
    ["payg", "enterprise", true],
    ["enterprise", "active", false],
    ["pro", "canceled", false],
    ["pro", "past_due", false],
    ["starter", "trialing", true],
  ] as const)("gates a save for plan %s with status %s (allowed=%s)", async (plan, status, allowed) => {
    setPlan(plan, status);
    const requestArgs = put(input);
    const response = await save(requestArgs);
    expect(getOrg).toHaveBeenCalledWith(context.cloudflare.env, auth.orgId);
    if (allowed) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(saved);
      expect(project.projectWriteCodeFile).toHaveBeenCalledExactlyOnceWith({ ...input, actorUserId: auth.userId, projectId: ref.id });
      expect(writeDataPoint.mock.calls.map(([point]) => point.blobs[0])).toEqual(["project_code_file_saved"]);
    } else {
      await expectPlanRefusal(response);
      expect((requestArgs as { request: Request }).request.bodyUsed).toBe(false);
    }
  });

  it.each(["inactive", "past_due"] as const)("allows editing and saving in a %s self-host PAYG org", async status => {
    setPlan("payg", status);
    const selfhost = { cloudflare: { env: { ...context.cloudflare.env, CF_ACCOUNT_ID: "selfhost" } } };
    project.projectCodeTree.mockResolvedValue({ entries: [], truncated: false });
    const listing = await tree(args("", undefined, selfhost));
    expect(listing.status).toBe(200);
    expect(await listing.json()).toMatchObject({ canEdit: true, editAccess: "allowed", upgradeBillingMode: "individual" });
    const response = await save(put(input, {}, selfhost));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(saved);
    expect(project.projectWriteCodeFile).toHaveBeenCalledExactlyOnceWith({ ...input, actorUserId: auth.userId, projectId: ref.id });
  });

  it("refuses admission when a paid subscription is canceled while reading the body", async () => {
    setPlan("pro", "active");
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        expect(getOrg).toHaveBeenCalledTimes(1);
        setPlan("pro", "canceled");
        controller.enqueue(new TextEncoder().encode(JSON.stringify(input)));
        controller.close();
      },
    }, { highWaterMark: 0 });
    await expectPlanRefusal(await save(put(null, { body, duplex: "half" } as RequestInit)));
    expect(getOrg).toHaveBeenCalledTimes(2);
  });

  it("checks write permission first and passes through the access failure", async () => {
    const denied = Response.json({ error: "Read-only workspace access" }, { status: 403 });
    vi.mocked(requireWorkspaceAccess).mockRejectedValue(denied);
    const requestArgs = put(input);
    expect(await save(requestArgs)).toBe(denied);
    expect(getOrg).not.toHaveBeenCalled();
    expect(writeDataPoint.mock.calls.map(([point]) => [point.blobs[0], point.blobs[4]])).toEqual([["project_code_file_saved", "forbidden"]]);
    expect((requestArgs as { request: Request }).request.bodyUsed).toBe(false);
    expect(requireWorkspaceAccess).toHaveBeenCalledWith(expect.any(Request), context, "ws", { requireWrite: true });
    expect(workspace.resolveCodeProject).not.toHaveBeenCalled();
    expect(project.projectWriteCodeFile).not.toHaveBeenCalled();
  });

  it.each(["revoked", "changed user"])("rejects access %s during the upload with a fresh admission check", async change => {
    const readingBody = Promise.withResolvers<void>();
    let admitted = true;
    const cache = new WeakMap<Request, typeof auth>();
    vi.mocked(requireWorkspaceAccess).mockImplementation(async request => {
      const cached = cache.get(request);
      if (cached) return cached;
      if (!admitted) {
        if (change === "revoked") throw Response.json({ error: "Access revoked" }, { status: 403 });
        return { ...auth, userId: "other" };
      }
      cache.set(request, auth);
      return auth;
    });
    const json = JSON.stringify(input);
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const pending = save(put(null, {
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          body = controller;
          body.enqueue(new TextEncoder().encode(json.slice(0, -1)));
        },
        pull() { readingBody.resolve(); },
      }, { highWaterMark: 0 }),
      headers: { "Content-Type": "application/json", Cookie: "session=initial" }, duplex: "half",
    } as RequestInit));
    await readingBody.promise;
    admitted = false;
    body.enqueue(new TextEncoder().encode(json.slice(-1)));
    body.close();
    expect((await pending).status).toBe(403);
    const calls = vi.mocked(requireWorkspaceAccess).mock.calls;
    expect(calls).toHaveLength(2);
    const [first, second] = calls.map(([request]) => request);
    expect(second).not.toBe(first);
    expect(second.url).toBe(first.url);
    expect(second.method).toBe("PUT");
    expect(second.headers.get("Cookie")).toBe("session=initial");
    expect(second.body).toBeNull();
    for (const call of calls) expect(call[3]).toEqual({ requireWrite: true });
    expect(project.projectWriteCodeFile).not.toHaveBeenCalled();
  });

  it.each([
    ["/x", "bad\u0000text", "invalid_content"],
    ["/x", "\ud800", "invalid_content"],
    ["/x", "\udc00", "invalid_content"],
    ["/data.IPYNB", "{}", "invalid_notebook"],
  ])("rejects invalid proposed bytes before storage %#", async (path, content, code) => {
    const response = await save(put({ ...input, path, content }));
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ code, error: code === "invalid_content"
      ? "This text contains a null character or invalid Unicode, so it can't be saved."
      : "This notebook isn't valid, so it can't be saved. It must be JSON with a cells array." });
    expect(project.projectWriteCodeFile).not.toHaveBeenCalled();
  });

  it("refuses malformed UTF-8 in the request without storing replacement characters", async () => {
    const body = new TextEncoder().encode(JSON.stringify({ ...input, content: "~" }));
    body[body.indexOf(0x7e)] = 0xff;
    const response = await save(put(null, { body }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "invalid_request" });
    expect(project.projectWriteCodeFile).not.toHaveBeenCalled();
  });

  it("asks the editor to retry a full save queue", async () => {
    project.projectWriteCodeFile.mockResolvedValue({ ok: false, code: "busy" });
    const res = await save(put(input));
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("2");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await res.json()).toEqual({ code: "busy", error: "This file is busy saving other changes. Try again in a moment." });
  });

  it("refuses a missing project before writing any file", async () => {
    workspace.resolveCodeProject.mockResolvedValue(null);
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
    expect(project.projectWriteCodeFile).toHaveBeenCalledWith({ ...input, content, actorUserId: auth.userId, projectId: ref.id });
  });

  it.each([["symlink", 400], ["binary", 400], ["is_directory", 400], ["invalid_path", 400], ["not_found", 404], ["too_large", 413], ["project_changed", 409]])(
    "maps save failure %s", async (code, status) => {
      project.projectWriteCodeFile.mockResolvedValue({ ok: false, code });
      const res = await save(put(input));
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject(code === "too_large" ? { code, limit: PROJECT_CODE_MAX_FILE_BYTES } : { code });
    },
  );

  it("returns the saved version and records one save event with server-derived identities", async () => {
    const res = await save(put({ ...input, actorUserId: "forged", projectId: "other" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(saved);
    expect(project.projectWriteCodeFile).toHaveBeenCalledWith({ ...input, actorUserId: auth.userId, projectId: ref.id });
    const points = writeDataPoint.mock.calls.map(([point]) => point);
    const saves = points.filter(point => point.blobs[0] === "project_code_file_saved");
    expect(saves).toHaveLength(1);
    expect(saves[0].blobs.slice(2, 5)).toEqual(["project_code", "save", "ok"]);
    expect(saves[0].blobs.slice(9, 12)).toEqual(["ws", "org", "u"]);
    expect(saves[0].doubles[4]).toBe(2);
  });
});

describe("project ZIP and deployed app lookup", () => {
  it("serves HEAD with GET's headers after resolving access and the project, without starting an export", async () => {
    const head = await archive(args("?by=id", { method: "HEAD" }));
    expect(requireWorkspaceAccess).toHaveBeenCalledOnce();
    expect(workspace.resolveCodeProject).toHaveBeenCalledExactlyOnceWith(params.project, { byId: true });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(workspace.acquireCodeArchiveLease).not.toHaveBeenCalled();
    expect(project.projectCodeArchive).not.toHaveBeenCalled();
    expect(writeDataPoint).not.toHaveBeenCalled();
    project.projectCodeArchive.mockResolvedValue({ ok: true, stream: new Response("zip").body, fileCount: 1, totalBytes: 3 });
    const get = await archive(args("?by=id"));
    expect([...head.headers]).toEqual([...get.headers]);
    await get.body!.cancel();
  });

  it("keeps the lease alive during twelve minutes of reads and renews at most once per minute", async () => {
    vi.useFakeTimers();
    try {
      let expiresAt = Date.now() + 600_000;
      workspace.renewCodeArchiveLease.mockImplementation(async (id: string) => {
        expect(id).toBe("lease");
        expiresAt = Date.now() + 600_000;
        return true;
      });
      const stream = new ReadableStream({ pull(controller) { controller.enqueue(Uint8Array.of(1)); } });
      project.projectCodeArchive.mockResolvedValue({ ok: true, stream, fileCount: 1, totalBytes: 24 });
      const reader = (await archive(args())).body!.getReader();
      for (let i = 0; i < 24; i++) {
        await vi.advanceTimersByTimeAsync(30_000);
        expect(Date.now()).toBeLessThan(expiresAt);
        expect((await reader.read()).done).toBe(false);
        expect(workspace.renewCodeArchiveLease).toHaveBeenCalledTimes(Math.floor((i + 1) / 2));
      }
      expect(workspace.releaseCodeArchiveLease).not.toHaveBeenCalled();
      expect(waitUntil).toHaveBeenCalledTimes(12);
      await reader.cancel();
      expect(workspace.releaseCodeArchiveLease).toHaveBeenCalledExactlyOnceWith("lease");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a paused archive leased for twelve minutes and stops renewing on cancel", async () => {
    vi.useFakeTimers();
    try {
      let expiresAt = Date.now() + 600_000;
      workspace.renewCodeArchiveLease.mockImplementation(async () => {
        if (Date.now() >= expiresAt) return false;
        expiresAt = Date.now() + 600_000;
        return true;
      });
      const stream = new ReadableStream({ pull(controller) { controller.enqueue(Uint8Array.of(1)); } }, { highWaterMark: 0 });
      project.projectCodeArchive.mockResolvedValue({ ok: true, stream, fileCount: 1, totalBytes: 10 });
      const reader = (await archive(args())).body!.getReader();
      await vi.advanceTimersByTimeAsync(720_000);
      expect(Date.now()).toBeLessThan(expiresAt);
      expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(1) });
      expect(workspace.releaseCodeArchiveLease).not.toHaveBeenCalled();
      await reader.cancel();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(workspace.renewCodeArchiveLease).toHaveBeenCalledTimes(12);
      expect(workspace.releaseCodeArchiveLease).toHaveBeenCalledExactlyOnceWith("lease");
    } finally {
      vi.useRealTimers();
    }
  });

  it("errors a paused archive on the next renewal after its lease is deleted", async () => {
    vi.useFakeTimers();
    try {
      workspace.renewCodeArchiveLease.mockResolvedValueOnce(true).mockResolvedValue(false);
      const cancel = vi.fn();
      const stream = new ReadableStream({ pull(controller) { controller.enqueue(Uint8Array.of(1)); }, cancel }, { highWaterMark: 0 });
      project.projectCodeArchive.mockResolvedValue({ ok: true, stream, fileCount: 1, totalBytes: 10 });
      const reader = (await archive(args())).body!.getReader();
      await vi.advanceTimersByTimeAsync(120_000);
      await expect(reader.read()).rejects.toThrow(/lease/);
      expect(cancel).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(workspace.renewCodeArchiveLease).toHaveBeenCalledTimes(2);
      expect(workspace.releaseCodeArchiveLease).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a capped export before the walk", async () => {
    workspace.acquireCodeArchiveLease.mockResolvedValue({ ok: false });
    const res = await archive(args());
    expect(res.status).toBe(429);
    expect(res.headers.get("Content-Type")).toBe("text/plain");
    expect(res.headers.get("Retry-After")).toBe("30");
    expect(await res.text()).toBe("Too many downloads of this project are running. Try again in a minute.");
    expect(workspace.acquireCodeArchiveLease).toHaveBeenCalledExactlyOnceWith({ projectId: ref.id, userId: auth.userId });
    expect(project.projectCodeArchive).not.toHaveBeenCalled();
    expect(workspace.releaseCodeArchiveLease).not.toHaveBeenCalled();
  });

  it("cancels the walked archive and releases its lease when access is revoked", async () => {
    let walked = false;
    const cancel = vi.fn();
    const pull = vi.fn();
    const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    project.projectCodeArchive.mockImplementation(async () => {
      walked = true;
      return { ok: true, stream };
    });
    const cached = new WeakSet<Request>();
    vi.mocked(requireWorkspaceAccess).mockImplementation(async request => {
      if (!cached.has(request) && walked) throw Response.json({ error: "Revoked" }, { status: 403 });
      cached.add(request);
      return auth;
    });
    const response = await archive(args("?by=id", { headers: { Cookie: "session=initial" } }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Revoked" });
    const [first, second] = vi.mocked(requireWorkspaceAccess).mock.calls.map(([request]) => request);
    expect(second).not.toBe(first);
    expect(second.url).toBe(first.url);
    expect(second.method).toBe(first.method);
    expect(second.headers.get("Cookie")).toBe("session=initial");
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(workspace.releaseCodeArchiveLease).toHaveBeenCalledExactlyOnceWith("lease");
  });

  it.each(["walk error", "stream error", "cancel"])("releases the lease once on %s", async outcome => {
    const cancel = vi.fn();
    if (outcome === "walk error") project.projectCodeArchive.mockRejectedValue(new Error("walk failed"));
    else project.projectCodeArchive.mockResolvedValue({ ok: true, stream: new ReadableStream({
      pull(controller) { controller.error(new Error("open failed")); }, cancel,
    }, { highWaterMark: 0 }) });
    const response = await archive(args());
    if (outcome === "walk error") expect(response.status).toBe(500);
    else {
      expect(workspace.releaseCodeArchiveLease).not.toHaveBeenCalled();
      if (outcome === "cancel") {
        await response.body!.cancel();
        expect(cancel).toHaveBeenCalledOnce();
      } else await expect(response.arrayBuffer()).rejects.toThrow("open failed");
    }
    expect(workspace.releaseCodeArchiveLease).toHaveBeenCalledExactlyOnceWith("lease");
  });

  it("returns the plain text size error when the project refuses the archive", async () => {
    project.projectCodeArchive.mockResolvedValue({ ok: false, code: "too_large" });
    const res = await archive(args());
    expect(res.status).toBe(413);
    expect(res.headers.get("Content-Type")).toBe("text/plain");
    expect(await res.text()).toBe("This project is too large to download as a zip.");
    expect(workspace.releaseCodeArchiveLease).toHaveBeenCalledExactlyOnceWith("lease");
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
    expect(workspace.releaseCodeArchiveLease).not.toHaveBeenCalled();
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    expect(workspace.releaseCodeArchiveLease).toHaveBeenCalledExactlyOnceWith("lease");
    expect(writeDataPoint.mock.calls[0][0].blobs[0]).toBe("project_code_archive_exported");
    expect(writeDataPoint.mock.calls[0][0].doubles.slice(3)).toEqual([4, 16]);
  });

  it("releases an export that fails between downstream reads", async () => {
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { upstream = controller; } });
    const released = Promise.withResolvers<void>();
    workspace.releaseCodeArchiveLease.mockImplementation(async () => { released.resolve(); });
    project.projectCodeArchive.mockResolvedValue({ ok: true, stream, fileCount: 1, totalBytes: 10 });
    const response = await archive(args());
    upstream.error(new Error("lost archive stream"));
    await released.promise;
    await expect(response.arrayBuffer()).rejects.toThrow("lost archive stream");
    expect(workspace.releaseCodeArchiveLease).toHaveBeenCalledExactlyOnceWith("lease");
  });

  it("releases once when cancellation overlaps a pending read", async () => {
    const reading = Promise.withResolvers<void>();
    const cancel = vi.fn();
    const stream = new ReadableStream({
      pull() { reading.resolve(); }, cancel,
    }, { highWaterMark: 0 });
    project.projectCodeArchive.mockResolvedValue({ ok: true, stream, fileCount: 0, totalBytes: 0 });
    const response = await archive(args());
    const reader = response.body!.getReader();
    const pending = reader.read();
    await reading.promise;
    await reader.cancel("client closed");
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(cancel).toHaveBeenCalledExactlyOnceWith("client closed");
    expect(workspace.releaseCodeArchiveLease).toHaveBeenCalledExactlyOnceWith("lease");
    expect(waitUntil).toHaveBeenCalledExactlyOnceWith(expect.any(Promise));
  });

  it("resolves workspace access and the project before requesting an archive", async () => {
    vi.mocked(requireWorkspaceAccess).mockRejectedValueOnce(new Response(null, { status: 403 }));
    expect((await archive(args())).status).toBe(403);
    expect(workspace.resolveCodeProject).not.toHaveBeenCalled();
    workspace.resolveCodeProject.mockResolvedValue(null);
    expect((await archive(args())).status).toBe(404);
    expect(project.projectCodeArchive).not.toHaveBeenCalled();
  });

  it("checks the app's workspace before resolving its project in the registry", async () => {
    vi.mocked(getWorkerScript).mockResolvedValueOnce(null).mockResolvedValueOnce({ workspace_id: "other", project_id: "p" } as never)
      .mockResolvedValueOnce({ workspace_id: "ws", project_id: null } as never).mockResolvedValue({ workspace_id: "ws", project_id: "p" } as never);
    expect((await app(args())).status).toBe(404);
    expect((await app(args())).status).toBe(404);
    expect(await (await app(args())).json()).toEqual({ project: null });
    expect(workspace.resolveCodeProject).not.toHaveBeenCalled();
    expect(await (await app(args())).json()).toEqual({ project: ref });
    workspace.resolveCodeProject.mockResolvedValue(null);
    expect(await (await app(args())).json()).toEqual({ project: null });
    expect(getWorkerScript).toHaveBeenCalledWith(context.cloudflare.env, "org", "deployed");
    expect(workspace.resolveCodeProject).toHaveBeenCalledWith("p", { byId: true });
  });
});

describe("project code raw bytes", () => {
  it("streams an image inline with the untrusted-file headers, without following symlinks", async () => {
    project.projectReadCodeFileStream.mockResolvedValue({ success: true, stream: new Response("png").body, size: 3 });
    const res = await raw(args("?path=" + encodeURIComponent("/public/logo.png")));
    expect(res.status).toBe(200);
    expect(project.projectReadCodeFileStream).toHaveBeenCalledWith("/public/logo.png");
    expect(workspace.resolveCodeProject).toHaveBeenCalledWith("My App", { byId: false });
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
