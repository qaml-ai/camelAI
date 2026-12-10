import { afterEach, describe, expect, it, vi } from "vitest";

import {
  PROJECT_BUILD_ACTIVE_SESSION_WINDOW_MS,
  PROJECT_BUILD_IDLE_TIMEOUT_MS,
} from "../src/container-sizing";
import { ContainerStartFailedError } from "../src/container-start";
import { ProjectBuildContainerUnavailableError } from "../src/project-build-contracts";
import {
  isProjectBuildPermanentStartupError,
  projectBuildTransientCause,
} from "../src/project-build-readiness";
import { getProjectBuildSandbox, PROJECT_BUILD_SESSION_ACTIVITY_KEY } from "../src/project-build-sandbox-lifecycle";
import {
  parseFindOutput,
  PROJECT_BUILD_IMAGE,
  ProjectBuildContainer,
  type ProjectBuildFiles,
} from "../src/project-build-container";
import { collectWorkerBundleFromSandbox, type ProjectBuildSandboxLike } from "../src/project-worker-bundle";
import type { Env } from "../src/types";

// The runtime's DurableObject base only accepts a real DurableObjectState; the
// class under test only needs `ctx` and `env` set.
vi.mock("cloudflare:workers", async (importOriginal) => {
  const original = await importOriginal<typeof import("cloudflare:workers")>();
  class DurableObject {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  }
  return { ...original, DurableObject };
});

const IMAGE = "registry.cloudflare.com/acct/project-build@sha256:current";
const encoder = new TextEncoder();

interface FakeRun {
  exitCode?: number;
  stdout?: string | ArrayBuffer;
  stderr?: string;
  /** Pretend the command took this long (drives the elapsed-time check). */
  delayMs?: number;
}

type ExecHandler = (argv: string[], options: ContainerExecOptions | undefined) => FakeRun;

function fakeProcess(run: FakeRun, pid: number): ExecProcess {
  let resolveExit!: (code: number) => void;
  const exitCode = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  const finish = (code: number) => resolveExit(code);
  if (run.delayMs) {
    setTimeout(() => finish(run.exitCode ?? 0), run.delayMs);
  } else {
    finish(run.exitCode ?? 0);
  }
  return {
    stdin: null,
    stdout: null,
    stderr: null,
    pid,
    isPty: false,
    exitCode,
    output: async () => ({
      exitCode: await exitCode,
      stdout: run.stdout instanceof ArrayBuffer ? run.stdout : encoder.encode(run.stdout ?? "").buffer as ArrayBuffer,
      stderr: encoder.encode(run.stderr ?? "").buffer as ArrayBuffer,
    }),
    kill: vi.fn(),
    resize: vi.fn(),
  };
}

function fakeContainer(options: {
  running?: boolean;
  runningImage?: string;
  images?: Record<string, string>;
  handler?: ExecHandler;
  startError?: Error;
} = {}) {
  let running = options.running ?? false;
  let runningImage = options.runningImage ?? IMAGE;
  let nextPid = 100;
  const execCalls: Array<{ argv: string[]; options: ContainerExecOptions | undefined }> = [];
  const handler: ExecHandler = options.handler ?? (() => ({ exitCode: 0 }));
  const container = {
    get running() {
      return running;
    },
    get images() {
      return options.images ?? { [PROJECT_BUILD_IMAGE]: IMAGE };
    },
    start: vi.fn((start?: ContainerStartupOptions) => {
      if (running) throw new Error("already running");
      running = true;
      runningImage = start?.image ?? "";
    }),
    destroy: vi.fn(async () => {
      running = false;
    }),
    setInactivityTimeout: vi.fn(async (_ms: number | bigint) => {}),
    inspect: vi.fn(async () => (running ? { image: runningImage, labels: {} } : null)),
    exec: vi.fn(async (argv: string[], execOptions?: ContainerExecOptions) => {
      // The cold-start readiness probe answers and is not recorded.
      if (argv.length === 1 && argv[0] === "true" && running && !options.startError) {
        return fakeProcess({ exitCode: 0 }, nextPid++);
      }
      execCalls.push({ argv, options: execOptions });
      if (options.startError) {
        running = false;
        throw options.startError;
      }
      if (!running) throw new Error("container is not running");
      return fakeProcess(handler(argv, execOptions), nextPid++);
    }),
  };
  return { container, execCalls };
}

function fakeState(container: unknown, stored: Record<string, unknown> = {}) {
  const storage = new Map<string, unknown>(Object.entries(stored));
  let alarmAt: number | null = null;
  return {
    storage,
    ctx: {
      container,
      id: { name: "ws-Acme", toString: () => "id" },
      storage: {
        get: vi.fn(async (key: string) => storage.get(key)),
        put: vi.fn(async (key: string, value: unknown) => {
          storage.set(key, value);
        }),
        delete: vi.fn(async (key: string) => storage.delete(key)),
        getAlarm: vi.fn(async () => alarmAt),
        setAlarm: vi.fn(async (at: number | Date) => {
          alarmAt = typeof at === "number" ? at : at.getTime();
        }),
        deleteAlarm: vi.fn(async () => {
          alarmAt = null;
        }),
      },
      blockConcurrencyWhile: vi.fn(async <T>(fn: () => Promise<T>) => fn()),
      waitUntil: vi.fn(),
    },
  };
}

function fileError(code: string, operation: string, path: string): Error {
  return Object.assign(new Error(`${operation} '${path}': ${code}`), {
    name: "SandboxFileError",
    code,
    operation,
    path,
    detail: code,
  });
}

function fakeFiles(initial: Record<string, string | Uint8Array> = {}) {
  const files = new Map<string, Uint8Array>(
    Object.entries(initial).map(([path, value]) => [path, typeof value === "string" ? encoder.encode(value) : value]),
  );
  const dirs = new Set<string>(["/", "/workspace"]);
  const fake = {
    files,
    dirs,
    readFile: vi.fn(async (path: string) => {
      const bytes = files.get(path);
      if (!bytes) throw fileError("ENOENT", "readFile", path);
      return new Response(bytes);
    }),
    writeFile: vi.fn(async (path: string, content: unknown) => {
      const parent = path.slice(0, path.lastIndexOf("/")) || "/";
      if (!dirs.has(parent)) throw fileError("ENOENT", "writeFile", path);
      const bytes = typeof content === "string"
        ? encoder.encode(content)
        : content instanceof ReadableStream
          ? new Uint8Array(await new Response(content).arrayBuffer())
          : new Uint8Array(content as ArrayBuffer);
      files.set(path, bytes);
    }),
    mkdir: vi.fn(async (path: string, options?: { recursive?: boolean }) => {
      const parts = path.split("/").filter(Boolean);
      for (let i = 1; i <= parts.length; i += 1) {
        const dir = `/${parts.slice(0, i).join("/")}`;
        if (i < parts.length && !dirs.has(dir) && !options?.recursive) throw fileError("ENOENT", "mkdir", path);
        dirs.add(dir);
      }
    }),
  };
  return fake;
}

function createSandbox(options: {
  container?: ReturnType<typeof fakeContainer>["container"] | undefined;
  files?: ReturnType<typeof fakeFiles>;
  stored?: Record<string, unknown>;
} = {}) {
  const state = fakeState(options.container, options.stored);
  const files = options.files ?? fakeFiles();
  const sandbox = new ProjectBuildContainer(
    state.ctx as unknown as DurableObjectState,
    {} as Env,
    { files: files as unknown as ProjectBuildFiles },
  );
  return { sandbox, state, files };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ProjectBuildContainer container lifecycle", () => {
  it("starts the container lazily on the first command, once", async () => {
    const { container } = fakeContainer();
    const { sandbox } = createSandbox({ container });
    expect(container.start).not.toHaveBeenCalled();

    await sandbox.exec("true");
    await sandbox.exec("true");

    expect(container.start).toHaveBeenCalledTimes(1);
    expect(container.start).toHaveBeenCalledWith({
      image: IMAGE,
      instance: "standard-3",
      enableInternet: true,
    });
    expect(container.setInactivityTimeout).toHaveBeenCalledWith(PROJECT_BUILD_IDLE_TIMEOUT_MS);
  });

  it("starts a new container when the previous one stopped", async () => {
    const { container } = fakeContainer();
    const { sandbox } = createSandbox({ container });
    await sandbox.exec("true");
    await container.destroy();
    await sandbox.exec("true");
    expect(container.start).toHaveBeenCalledTimes(2);
  });

  it("re-applies the inactivity timeout when a restarted DO finds its container running", async () => {
    const { container } = fakeContainer({ running: true });
    const until = Date.now() + 5 * 60_000;
    const { state } = createSandbox({ container, stored: { [PROJECT_BUILD_SESSION_ACTIVITY_KEY]: until } });
    await Promise.resolve();
    await vi.waitFor(() => expect(container.setInactivityTimeout).toHaveBeenCalled());
    expect(state.ctx.blockConcurrencyWhile).toHaveBeenCalled();
    const applied = Number(container.setInactivityTimeout.mock.calls[0][0]);
    // The live session window, not the bare 2m idle timeout.
    expect(applied).toBeGreaterThan(4 * 60_000);
    expect(applied).toBeLessThanOrEqual(5 * 60_000);
  });

  it("moves a running container from an older image to the current one", async () => {
    const { container } = fakeContainer({ running: true, runningImage: "registry.cloudflare.com/acct/project-build@sha256:old" });
    const { sandbox } = createSandbox({ container });
    await sandbox.exec("true");
    expect(container.destroy).toHaveBeenCalledTimes(1);
    expect(container.start).toHaveBeenCalledWith(expect.objectContaining({ image: IMAGE }));
  });

  it("keeps a running container that is already on the current image", async () => {
    const { container } = fakeContainer({ running: true });
    const { sandbox } = createSandbox({ container });
    await sandbox.exec("true");
    expect(container.destroy).not.toHaveBeenCalled();
    expect(container.start).not.toHaveBeenCalled();
  });

  it("retries a start that fails once, then reports it as a start failure the ladder does not retry", async () => {
    const { container } = fakeContainer({ startError: new Error("container exited before it was ready") });
    const { sandbox } = createSandbox({ container });

    const error = await sandbox.exec("echo hi").catch((cause: unknown) => cause);

    expect(container.start).toHaveBeenCalledTimes(2);
    expect(ContainerStartFailedError.is(error)).toBe(true);
    expect(String(error)).toContain("The build environment did not start (2 attempts");
    expect(String(error)).toContain("container exited before it was ready");
    expect(projectBuildTransientCause(error)).toBeNull();
    // The next call tries a fresh start instead of reusing the failed setup.
    await sandbox.exec("echo hi").catch(() => {});
    expect(container.start).toHaveBeenCalledTimes(4);
  });

  it("reports a container that stopped under a command as a transient ProjectBuildContainerUnavailableError", async () => {
    let stopUnder: (() => void) | null = null;
    const { container } = fakeContainer({
      handler: (argv) => {
        if (argv.includes("echo stop")) stopUnder?.();
        return { exitCode: 0 };
      },
    });
    stopUnder = () => {
      void container.destroy();
      throw new Error("container exited");
    };
    const { sandbox } = createSandbox({ container });

    const error = await sandbox.exec("echo stop").catch((cause: unknown) => cause);

    expect(ProjectBuildContainerUnavailableError.is(error)).toBe(true);
    expect(projectBuildTransientCause(error)).toBe("container_unavailable");
  });

  it("fails permanently when the build image is missing from the deployment", async () => {
    const { container } = fakeContainer({ images: {} });
    const { sandbox } = createSandbox({ container });
    const error = await sandbox.exec("true").catch((cause: unknown) => cause);
    expect(isProjectBuildPermanentStartupError(error)).toBe(true);
    expect(container.start).not.toHaveBeenCalled();
  });
});

describe("ProjectBuildContainer build session window", () => {
  it("stores the deadline and stretches the running container's inactivity timeout", async () => {
    const { container } = fakeContainer();
    const { sandbox } = createSandbox({ container });
    await sandbox.exec("true");
    container.setInactivityTimeout.mockClear();

    await sandbox.noteBuildSessionActivity();

    const applied = Number(container.setInactivityTimeout.mock.calls[0][0]);
    expect(applied).toBeGreaterThan(PROJECT_BUILD_ACTIVE_SESSION_WINDOW_MS - 1_000);
    expect(applied).toBeLessThanOrEqual(PROJECT_BUILD_ACTIVE_SESSION_WINDOW_MS);
  });

  it("never starts a container", async () => {
    const { container } = fakeContainer();
    const { sandbox, state } = createSandbox({ container });
    await sandbox.noteBuildSessionActivity(60_000);
    expect(container.start).not.toHaveBeenCalled();
    expect(container.setInactivityTimeout).not.toHaveBeenCalled();
    expect(state.storage.get(PROJECT_BUILD_SESSION_ACTIVITY_KEY)).toBeGreaterThan(Date.now());
  });
});

describe("ProjectBuildContainer exec", () => {
  it("runs the command under bash and GNU timeout with an explicit cwd and env", async () => {
    const { container, execCalls } = fakeContainer({
      handler: () => ({ exitCode: 0, stdout: "built\n", stderr: "warn\n" }),
    });
    const { sandbox } = createSandbox({ container });

    const result = await sandbox.exec("bun install && bun run build", {
      cwd: "/workspace/p1",
      timeout: 120_000,
      env: { CI: "1", SKIPPED: undefined },
    });

    expect(result).toEqual({ success: true, exitCode: 0, stdout: "built\n", stderr: "warn\n", timedOut: false });
    expect(execCalls[0].argv).toEqual([
      "timeout", "--kill-after=5", "120s", "bash", "-c", "bun install && bun run build",
    ]);
    expect(execCalls[0].options).toEqual({
      cwd: "/workspace/p1",
      env: { HOME: "/root", LANG: "C.UTF-8", CI: "1" },
    });
  });

  it("defaults cwd to /workspace and bounds a command that has no timeout", async () => {
    const { container, execCalls } = fakeContainer();
    const { sandbox } = createSandbox({ container });
    await sandbox.exec("true");
    expect(execCalls[0].options?.cwd).toBe("/workspace");
    expect(execCalls[0].argv.slice(0, 3)).toEqual(["timeout", "--kill-after=5", "600s"]);
  });

  it("returns a non-zero exit without throwing", async () => {
    const { container } = fakeContainer({ handler: () => ({ exitCode: 1, stderr: "boom" }) });
    const { sandbox } = createSandbox({ container });
    await expect(sandbox.exec("false")).resolves.toMatchObject({ success: false, exitCode: 1, stderr: "boom" });
  });

  it("reports its own timeout as timedOut, keeping the partial output", async () => {
    const { container } = fakeContainer({ handler: () => ({ exitCode: 124, stderr: "partial", delayMs: 20 }) });
    const { sandbox } = createSandbox({ container });
    const result = await sandbox.exec("sleep 60", { timeout: 10 });
    expect(result).toMatchObject({ success: false, exitCode: 124, stderr: "partial", timedOut: true });
  });

  it("does not mistake a command's own quick exit 124 for a timeout", async () => {
    const { container } = fakeContainer({ handler: () => ({ exitCode: 124, stderr: "inner timeout" }) });
    const { sandbox } = createSandbox({ container });
    const result = await sandbox.exec("timeout 1 sleep 5", { timeout: 60_000 });
    expect(result).toMatchObject({ exitCode: 124, stderr: "inner timeout", timedOut: false });
  });
});

describe("ProjectBuildContainer files", () => {
  it("writes utf8, base64 and streamed content, creating parent directories", async () => {
    const { container } = fakeContainer();
    const { sandbox, files } = createSandbox({ container });

    await sandbox.writeFile("/workspace/p1/a.txt", "héllo", { encoding: "utf8" });
    await sandbox.writeFile("/workspace/p1/b.bin", btoa("\u0000\u0001ÿ"), { encoding: "base64" });
    await sandbox.writeFile("/workspace/p1.lane-0.tar", new Blob(["tar-bytes"]).stream());

    expect(new TextDecoder().decode(files.files.get("/workspace/p1/a.txt"))).toBe("héllo");
    expect(Array.from(files.files.get("/workspace/p1/b.bin") ?? [])).toEqual([0, 1, 255]);
    expect(new TextDecoder().decode(files.files.get("/workspace/p1.lane-0.tar"))).toBe("tar-bytes");
    expect(files.mkdir).toHaveBeenCalledWith("/workspace/p1", { recursive: true });
  });

  it("reads utf8, base64 and raw bytes", async () => {
    const { container } = fakeContainer();
    const { sandbox } = createSandbox({
      container,
      files: fakeFiles({ "/workspace/p1/bun.lock": "lock", "/workspace/p1/x.bin": new Uint8Array([0, 255]) }),
    });
    await expect(sandbox.readFile("/workspace/p1/bun.lock")).resolves.toEqual({ content: "lock" });
    await expect(sandbox.readFile("/workspace/p1/bun.lock", { encoding: "base64" })).resolves.toEqual({ content: btoa("lock") });
    expect(Array.from(await sandbox.readFileBytes("/workspace/p1/x.bin") ?? [])).toEqual([0, 255]);
  });

  it("reads a missing file as null", async () => {
    const { container } = fakeContainer();
    const { sandbox } = createSandbox({ container });
    await expect(sandbox.readFile("/workspace/p1/bun.lock")).resolves.toBeNull();
    await expect(sandbox.readFileBytes("/workspace/p1/bun.lock")).resolves.toBeNull();
  });

  it("mkdir passes recursive through", async () => {
    const { container } = fakeContainer();
    const { sandbox, files } = createSandbox({ container });
    await sandbox.mkdir("/workspace/a/b", { recursive: true });
    expect(files.mkdir).toHaveBeenCalledWith("/workspace/a/b", { recursive: true });
  });

  it("uses realpath -e and requires an absolute result", async () => {
    const { container, execCalls } = fakeContainer({ handler: argv => ({ stdout: argv[3] + "\n" }) });
    const { sandbox } = createSandbox({ container });
    expect(await sandbox.realPath("/workspace/test")).toBe("/workspace/test");
    expect(execCalls[0].argv).toEqual(["realpath", "-e", "--", "/workspace/test"]);
    expect(await sandbox.realPath("/workspace/test \t\n")).toBe("/workspace/test \t\n");
    await expect(sandbox.realPath("relative")).rejects.toThrow("non-absolute path");
  });

  it("distinguishes a missing real path from an unexpected error", async () => {
    const { container } = fakeContainer({ handler: argv => ({
      exitCode: argv[3] === "/missing" ? 1 : 7, stderr: "No such file or directory",
    }) });
    const { sandbox } = createSandbox({ container });
    expect(await sandbox.realPath("/missing")).toBeNull();
    await expect(sandbox.realPath("/error")).rejects.toThrow("exit 7");
  });

  it.each(["realPath", "listFiles"] as const)("rejects a malformed UTF-8 file name from %s", async method => {
    const prefix = encoder.encode(method === "realPath" ? "/workspace/" : "f\t1\t");
    const stdout = Uint8Array.of(...prefix, 0xff, method === "realPath" ? 10 : 0).buffer;
    const { container } = fakeContainer({ handler: () => ({ stdout }) });
    const { sandbox } = createSandbox({ container });
    await expect(sandbox[method]("/workspace")).rejects.toThrow("Build output has a file name that is not valid UTF-8");
  });

  it("lists files with one find, recursive or not", async () => {
    const listing = [
      "d\t4096\tassets",
      "f\t12\tindex.html",
      "f\t6\tassets/app.css",
      "f\t3\t.vite/manifest.json",
    ].join("\0") + "\0";
    const { container, execCalls } = fakeContainer({ handler: () => ({ exitCode: 0, stdout: listing }) });
    const { sandbox } = createSandbox({ container });

    const recursive = await sandbox.listFiles("/workspace/p1/build/client/", { recursive: true, includeHidden: true });
    expect(execCalls[0].argv).toEqual([
      "find", "/workspace/p1/build/client", "-mindepth", "1",
      "(", "-type", "f", "-o", "-type", "d", ")",
      "-printf", "%y\\t%s\\t%P\\0",
    ]);
    expect(recursive.files).toContainEqual({
      name: "app.css",
      type: "file",
      relativePath: "assets/app.css",
      absolutePath: "/workspace/p1/build/client/assets/app.css",
      size: 6,
    });
    expect(recursive.files).toHaveLength(4);

    const shallow = await sandbox.listFiles("/workspace/p1/build/client", { includeHidden: false });
    expect(execCalls[1].argv).toContain("-maxdepth");
    expect(shallow.files.map((file) => file.relativePath)).not.toContain(".vite/manifest.json");
  });

  it("fails a listing of a missing directory", async () => {
    const { container } = fakeContainer({
      handler: () => ({ exitCode: 1, stderr: "find: '/workspace/nope': No such file or directory" }),
    });
    const { sandbox } = createSandbox({ container });
    await expect(sandbox.listFiles("/workspace/nope", { recursive: true })).rejects.toThrow("Directory not found");
  });

  it("parses file names that contain tabs", () => {
    expect(parseFindOutput("f\t1\ta\tb.txt\0", "/", true)).toEqual([
      { name: "a\tb.txt", type: "file", relativePath: "a\tb.txt", absolutePath: "/a\tb.txt", size: 1 },
    ]);
  });

  it("serves collectWorkerBundleFromSandbox end to end", async () => {
    const manifest = JSON.stringify({ main: "index.js", no_bundle: true, compatibility_date: "2026-06-01", assets: { directory: "../client" } });
    const store = fakeFiles({
      "/workspace/demo/build/server/wrangler.json": manifest,
      "/workspace/demo/build/server/index.js": "export default {};",
      "/workspace/demo/build/client/index.html": "<html></html>",
    });
    const { container } = fakeContainer({
      handler: (argv) => argv[0] === "realpath" ? { stdout: argv[3] } : argv[1] === "/workspace/demo/build/server"
        ? { stdout: `f\t${manifest.length}\twrangler.json\0f\t18\tindex.js\0` }
        : { stdout: "f\t13\tindex.html\0" },
    });
    const { sandbox } = createSandbox({ container, files: store });

    const bundle = await collectWorkerBundleFromSandbox(sandbox as unknown as ProjectBuildSandboxLike, "/workspace/demo");

    expect(bundle.modules.map((module) => module.name)).toEqual(["index.js"]);
    expect(bundle.assets.map((asset) => asset.path)).toEqual(["index.html"]);
    expect(new TextDecoder().decode(await bundle.assets[0].read())).toBe("<html></html>");
  });
});

describe("getProjectBuildSandbox", () => {
  it.each([
    ["ws-Acme_2-g1", "Acme_2"],
    ["ws.002000e1007200650061002d00670033-g2", " área-g3"],
    ["ws.d800", "\uD800"],
    ["ws.fffd", "�"],
  ])("decodes the workspace scope from %s", (name, expected) => {
    const { sandbox, state } = createSandbox();
    state.ctx.id.name = name;
    expect(sandbox["workspaceId"]).toBe(expected);
  });

  it("addresses the workspace's container by its sandbox key", async () => {
    const namespace = {
      getByName: vi.fn((name: string) => ({ exec: async () => ({ name }) })),
    };
    const stub = getProjectBuildSandbox({ PROJECT_BUILD_SANDBOX: namespace } as unknown as Env, "Workspace_123");
    expect(namespace.getByName).toHaveBeenCalledWith("ws-Workspace_123");
    expect(await stub.exec("true")).toEqual({ name: "ws-Workspace_123" });
  });

  it("fails clearly when the binding is missing", () => {
    expect(() => getProjectBuildSandbox({} as Env, "org")).toThrow("PROJECT_BUILD_SANDBOX container binding is not configured");
  });
});
