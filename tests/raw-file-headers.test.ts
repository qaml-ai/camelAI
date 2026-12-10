import { beforeEach, describe, expect, it, vi } from "vitest";
import { isRasterImageType, readableWhenEmbedded, untrustedFileHeaders } from "@/lib/file-content-headers";

vi.mock("../workers/main/src/workspace-filesystem-do", () => ({
  WorkspaceFilesystemClient: class {
    resolveCodeProject = resolveCodeProject;
  },
  ProjectFilesystemClient: class {
    readCodeFileStream = readCodeFileStream;
  },
}));
vi.mock("@/lib/auth.server", () => ({ getSession: vi.fn() }));
vi.mock("@/lib/auth-do", () => ({ getWorkerScript: vi.fn(), getWorkspaceAccessContext: vi.fn() }));
vi.mock("@/routes/api/workspaces.utils", async importOriginal => ({
  ...await importOriginal<typeof import("@/routes/api/workspaces.utils")>(), requireWorkspaceAccess: vi.fn(),
}));
import { requireWorkspaceAccess } from "@/routes/api/workspaces.utils";
import { loader as raw } from "@/routes/api/workspaces.$id.projects.$project.code.raw";

const resolveCodeProject = vi.fn();
const readCodeFileStream = vi.fn();
const context = { cloudflare: { env: { OBSERVABILITY_EVENTS: { writeDataPoint: vi.fn() } } } };

function rawFile(path: string, query = "") {
  return raw({
    context,
    params: { id: "ws", project: "p" },
    request: new Request(`https://camelai.dev/api/workspaces/ws/projects/p/code/raw?path=${encodeURIComponent(path)}${query}`),
  } as never);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(requireWorkspaceAccess).mockResolvedValue(
    { userId: "u", workspaceId: "ws", orgId: "org", access: "full", canWrite: true } as never,
  );
  resolveCodeProject.mockResolvedValue({ id: "p", name: "p", createdAt: "2026-01-01T00:00:00.000Z" });
  readCodeFileStream.mockImplementation(async () => ({ success: true, stream: new Response("x").body, size: 1 }));
});

describe("untrusted file headers", () => {
  it.each([true, false])("let only camelAI's own pages load a private script or stylesheet (inline %s)", inline => {
    for (const name of ["a.js", "A.JS", "mod.mjs", "lib.cjs", "style.css", "THEME.CSS"]) {
      expect(untrustedFileHeaders(name, inline, "application/octet-stream")).toMatchObject({
        "Cross-Origin-Resource-Policy": "same-origin",
        "Content-Security-Policy": expect.stringContaining("sandbox"),
        "X-Content-Type-Options": "nosniff",
      });
    }
    expect(readableWhenEmbedded("a.js", "application/octet-stream")).toBe(true);
    expect(readableWhenEmbedded("payload", "text/javascript; charset=utf-8")).toBe(true);
    expect(readableWhenEmbedded("payload", "TEXT/CSS; charset=utf-8")).toBe(true);
    expect(untrustedFileHeaders("payload", false, "application/x-javascript")).toHaveProperty("Cross-Origin-Resource-Policy", "same-origin");
    expect(untrustedFileHeaders("payload", false, "text/css")).toHaveProperty("Cross-Origin-Resource-Policy", "same-origin");
  });

  it("keep images, media and documents loadable by sandboxed HTML previews", () => {
    for (const name of ["figure.png", "photo.jpg", "clip.mp4", "font.woff2", "report.html", "icon.svg", "data.json", "notes.ts", "styles.scss"]) {
      const headers = untrustedFileHeaders(name, true, "application/octet-stream");
      expect(headers).not.toHaveProperty("Cross-Origin-Resource-Policy");
      expect(headers["X-Content-Type-Options"]).toBe("nosniff");
      expect(readableWhenEmbedded(name, "image/png")).toBe(false);
    }
  });

  it("treats only raster images as safe to show inline", () => {
    for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp", "image/x-icon", "image/bmp"]) {
      expect(isRasterImageType(type)).toBe(true);
    }
    for (const type of ["image/svg+xml", "IMAGE/SVG+XML; charset=utf-8", "text/html; charset=utf-8", "application/xml", "application/javascript", "application/pdf"]) {
      expect(isRasterImageType(type)).toBe(false);
    }
  });
});

describe("Code view raw bytes", () => {
  it("shows a raster image inline", async () => {
    const response = await rawFile("/public/logo.png");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Disposition")).toBe('inline; filename="logo.png"');
    expect(response.headers.get("Cross-Origin-Resource-Policy")).toBeNull();
  });

  it.each([
    ["/public/index.html", "text/html; charset=utf-8"],
    ["/public/icon.svg", "image/svg+xml"],
    ["/feed.xml", "application/xml; charset=utf-8"],
    ["/src/main.js", "application/javascript; charset=utf-8"],
    ["/README.md", "text/markdown; charset=utf-8"],
    ["/report.pdf", "application/pdf"],
  ])("downloads %s instead of opening it as a page", async (path, type) => {
    const response = await rawFile(path);
    const filename = path.split("/").pop();
    expect(response.headers.get("Content-Type")).toBe(type);
    expect(response.headers.get("Content-Disposition")).toBe(`attachment; filename="${filename}"`);
    expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe(path.endsWith(".js") ? "same-origin" : null);
    expect(response.headers.get("Content-Security-Policy")).toContain("sandbox");
  });

  it("still downloads an image when asked", async () => {
    const response = await rawFile("/public/logo.png", "&download=1");
    expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="logo.png"');
  });
});
