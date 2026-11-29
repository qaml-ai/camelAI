import { describe, expect, it, vi } from "vitest";

import {
  ANALYSIS_BASE_ENV,
  ANALYSIS_ENVIRONMENT_RESTARTED_MESSAGE,
  ANALYSIS_IMAGE,
  ANALYSIS_OUTPUT_CAP_BYTES,
  OPTIONAL_MOUNT_RETRY_COOLDOWN_MS,
  AnalysisConnectionsGateway,
  AnalysisContainer,
  analysisContainerName,
  analysisEgressAllows,
  type AnalysisAccess,
} from "../src/analysis-container";
import { ANALYSIS_IDLE_TIMEOUT_MS, ANALYSIS_INSTANCE_TYPE } from "../src/container-sizing";
import { ANALYSIS_START_POLICY, ContainerStartFailedError, LAST_STARTED_IMAGE_KEY } from "../src/container-start";
import { SyncBucketMounts, type BucketMount, type SandboxBucketMounts } from "../src/sandbox-mounts";
import type { Env } from "../src/types";

// The runtime's DurableObject / WorkerEntrypoint bases only accept real state;
// the classes under test only need `ctx` and `env` set.
vi.mock("cloudflare:workers", async (importOriginal) => {
  const original = await importOriginal<typeof import("cloudflare:workers")>();
  class DurableObject {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  }
  class WorkerEntrypoint {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  }
  return { ...original, DurableObject, WorkerEntrypoint };
});

const IMAGE = "registry.cloudflare.com/acct/analysis@sha256:current";
const AGENT: AnalysisAccess = { mode: "agent", orgId: "org-1", workspaceId: "ws-1" };
const APP_LEGACY: AnalysisAccess = { mode: "app", workspaceId: "ws-1" };
const APP_NO_R2: AnalysisAccess = { mode: "app", workspaceId: "ws-1", appId: "app-a--acme" };
const APP_WITH_R2: AnalysisAccess = {
  mode: "app",
  workspaceId: "ws-1",
  appId: "app-a--acme",
  allowedR2Buckets: ["freight-data"],
};
const APP_WITH_R2_NAME = analysisContainerName(APP_WITH_R2);
const encoder = new TextEncoder();

interface FakeRun {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  /** Pretend the command took this long (drives the elapsed-time check). */
  delayMs?: number;
  /** Deterministically hold the command open until resolved. */
  exitPromise?: Promise<number>;
  /** Throw an error from exec while leaving the container running. */
  throwError?: Error;
  /** The container stops under the command. */
  stops?: boolean;
}

type ExecHandler = (argv: string[], options: ContainerExecOptions | undefined) => FakeRun;

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (text) controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

/** Everything the container was asked to do, in order. */
type Step = string;

function fakeContainer(options: { running?: boolean; runningImage?: string; handler?: ExecHandler } = {}) {
  let running = options.running ?? false;
  let runningImage = options.runningImage ?? IMAGE;
  const steps: Step[] = [];
  const execCalls: Array<{ argv: string[]; options: ContainerExecOptions | undefined }> = [];
  const handler: ExecHandler = options.handler ?? (() => ({ exitCode: 0 }));
  const container = {
    get running() {
      return running;
    },
    get images() {
      return { [ANALYSIS_IMAGE]: IMAGE };
    },
    start: vi.fn((start?: ContainerStartupOptions) => {
      if (running) throw new Error("already running");
      running = true;
      runningImage = start?.image ?? "";
      steps.push(`start internet=${String(start?.enableInternet)}`);
    }),
    destroy: vi.fn(async () => {
      running = false;
      steps.push("destroy");
    }),
    setInactivityTimeout: vi.fn(async (_ms: number | bigint) => {}),
    inspect: vi.fn(async () => (running ? { image: runningImage, labels: {} } : null)),
    interceptOutboundHttp: vi.fn(async (host: string, fetcher: { props?: unknown }) => {
      steps.push(`http ${host} ${JSON.stringify(fetcher.props)}`);
    }),
    interceptAllOutboundHttp: vi.fn(async (fetcher: { props?: unknown }) => {
      steps.push(`http * ${JSON.stringify(fetcher.props)}`);
    }),
    interceptOutboundHttps: vi.fn(async (host: string, fetcher: { props?: unknown }) => {
      steps.push(`https ${host} ${JSON.stringify(fetcher.props)}`);
    }),
    exec: vi.fn(async (argv: string[], execOptions?: ContainerExecOptions) => {
      execCalls.push({ argv, options: execOptions });
      if (!running) throw new Error("container is not running");
      if (argv[0] === "sh" && argv[2]?.includes("cloudflare-containers-ca.crt")) steps.push("trust");
      const run = handler(argv, execOptions);
      if (run.stops) {
        running = false;
        throw new Error("Network connection lost.");
      }
      if (run.throwError) {
        throw run.throwError;
      }
      const exitCode = run.exitPromise
        ? run.exitPromise
        : run.delayMs
          ? new Promise<number>((resolve) => setTimeout(() => resolve(run.exitCode ?? 0), run.delayMs))
          : Promise.resolve(run.exitCode ?? 0);
      return {
        stdin: null,
        stdout: streamOf(run.stdout ?? ""),
        stderr: streamOf(run.stderr ?? ""),
        pid: 1,
        isPty: false,
        exitCode,
        output: async () => ({
          exitCode: await exitCode,
          stdout: encoder.encode(run.stdout ?? "").buffer as ArrayBuffer,
          stderr: encoder.encode(run.stderr ?? "").buffer as ArrayBuffer,
        }),
        kill: vi.fn(),
        resize: vi.fn(),
      };
    }),
  };
  return { container, steps, execCalls };
}

function fakeMounts(
  steps: Step[],
  failing: (mount: BucketMount) => boolean = () => false,
  kind: "live" | "sync" = "live",
) {
  const mounts: SandboxBucketMounts & { mounted: BucketMount[]; flushed: BucketMount[] } = {
    kind,
    mounted: [],
    flushed: [],
    async mount(mount) {
      if (failing(mount)) throw new Error(`mount ${mount.mountPath} failed`);
      mounts.mounted.push(mount);
      steps.push(`mount ${mount.mountPath} ${mount.access} ${mount.keyPrefix}`);
    },
    async flush(mount) {
      mounts.flushed.push(mount);
    },
  };
  return mounts;
}

function fakeFiles() {
  const written = new Map<string, unknown>();
  return {
    written,
    mkdir: vi.fn(async () => {}),
    writeFile: vi.fn(async (path: string, content: unknown) => {
      written.set(path, content);
    }),
    readFile: vi.fn(async () => new Response("body")),
    rename: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    stat: vi.fn(async () => ({ type: "file", size: 4n }) as never),
  };
}

function build(options: {
  name?: string;
  running?: boolean;
  runningImage?: string;
  stored?: Record<string, unknown>;
  handler?: ExecHandler;
  failingMount?: (mount: BucketMount) => boolean;
  mountKind?: "live" | "sync";
  mounts?: SandboxBucketMounts;
  now?: () => number;
  env?: Record<string, unknown>;
} = {}) {
  const { container, steps, execCalls } = fakeContainer(options);
  const defaultMounts = fakeMounts(steps, options.failingMount, options.mountKind);
  const mounts = options.mounts ?? defaultMounts;
  const files = fakeFiles();
  const storage = new Map<string, unknown>(Object.entries(options.stored ?? {}));
  let alarmAt: number | null = null;
  const events: string[] = [];
  const ctx = {
    container,
    id: { name: options.name ?? "ws-1", toString: () => "id" },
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
    exports: {
      AnalysisEgress: ({ props }: { props: unknown }) => ({ props }),
      AnalysisConnectionsGateway: ({ props }: { props: unknown }) => ({ props }),
    },
  };
  const env = {
    WAREHOUSE_EXPORT_BUCKET: {},
    R2_BUCKET: {},
    OBSERVABILITY_EVENTS: {
      writeDataPoint: (point: { blobs: string[] }) => events.push(`${point.blobs[0]}:${point.blobs[4]}`),
    },
    ...options.env,
  } as unknown as Env;
  const sandbox = new AnalysisContainer(ctx as unknown as DurableObjectState, env, { files, mounts, now: options.now });
  return { sandbox, container, steps, execCalls, mounts, files, storage, events, ctx };
}

describe("AnalysisContainer setup", () => {
  it("starts with the internet off, then mounts, connections, the catch-all and the CA, in that order", async () => {
    const { sandbox, container, steps, storage } = build();

    await sandbox.prepare(AGENT);

    expect(container.start).toHaveBeenCalledWith({
      image: IMAGE,
      instance: ANALYSIS_INSTANCE_TYPE,
      enableInternet: false,
    });
    expect(container.setInactivityTimeout).toHaveBeenCalledWith(ANALYSIS_IDLE_TIMEOUT_MS);
    expect(steps).toEqual([
      "start internet=false",
      "mount /warehouse/ws-1 read-only warehouse/ws-1",
      "mount /uploads read-only org-1/ws-1/user-uploads",
      "mount /outputs read-write org-1/ws-1/user-outputs",
      'http connections.internal {"orgId":"org-1","workspaceId":"ws-1"}',
      'http * {"allowPypi":true}',
      'https * {"allowPypi":true}',
      "trust",
    ]);
    expect(storage.get("analysis-container-setup")).toEqual({
      access: AGENT,
      mounts: ["/warehouse/ws-1", "/uploads", "/outputs"],
    });
  });

  it("mounts ONLY explicitly allowed per-app R2 buckets under /r2/<bucket>, with no connections and no PyPI", async () => {
    const multiBucket: AnalysisAccess = {
      mode: "app",
      workspaceId: "ws-1",
      appId: "app-a--acme",
      allowedR2Buckets: ["zeta-data", "alpha-uploads", "zeta-data"],
    };
    const { sandbox, steps, storage } = build({ name: analysisContainerName(multiBucket) });

    await sandbox.prepare(multiBucket);

    expect(steps).toEqual([
      "start internet=false",
      "mount /warehouse/ws-1 read-only warehouse/ws-1",
      "mount /r2/alpha-uploads read-only user-data/ws-1/alpha-uploads",
      "mount /r2/zeta-data read-only user-data/ws-1/zeta-data",
      'http * {"allowPypi":false}',
      'https * {"allowPypi":false}',
      "trust",
    ]);
    expect(storage.get("analysis-container-setup")).toEqual({
      access: {
        mode: "app",
        workspaceId: "ws-1",
        appId: "app-a--acme",
        allowedR2Buckets: ["alpha-uploads", "zeta-data"],
      },
      mounts: ["/warehouse/ws-1", "/r2/alpha-uploads", "/r2/zeta-data"],
    });
  });

  it("mounts zero /r2 buckets when an app declares no R2 buckets (no ambient workspace R2 access)", async () => {
    const { sandbox, steps, storage } = build({ name: analysisContainerName(APP_NO_R2) });

    await sandbox.prepare(APP_NO_R2);

    expect(steps).toEqual([
      "start internet=false",
      "mount /warehouse/ws-1 read-only warehouse/ws-1",
      'http * {"allowPypi":false}',
      'https * {"allowPypi":false}',
      "trust",
    ]);
    expect(storage.get("analysis-container-setup")).toEqual({
      access: APP_NO_R2,
      mounts: ["/warehouse/ws-1"],
    });
  });

  it("gives distinct per-app container names and handles appIds ending in -g<N>", async () => {
    const appA = analysisContainerName({ mode: "app", workspaceId: "ws-1", appId: "app-a--acme" });
    const appB = analysisContainerName({ mode: "app", workspaceId: "ws-1", appId: "app-b--acme" });
    expect(appA).not.toBe(appB);
    expect(appA).not.toBe("app-ws-1");

    // Org slug or appId ending in -g1 must not collide with placement generation suffix parsing.
    const g1App: AnalysisAccess = {
      mode: "app",
      workspaceId: "ws-1",
      appId: "demo--team-g1",
      allowedR2Buckets: ["uploads"],
    };
    const { sandbox, steps } = build({ name: analysisContainerName(g1App) });
    await sandbox.prepare(g1App);
    expect(steps).toContain("mount /r2/uploads read-only user-data/ws-1/uploads");
  });

  it("rejects traversal/invalid R2 bucket names and rejects non-empty allowedR2Buckets without appId", async () => {
    const badBuckets = ["../other", "a/b", "", ".", "..", "bucket\\x", "bad space"];
    for (const bucket of badBuckets) {
      const access: AnalysisAccess = {
        mode: "app",
        workspaceId: "ws-1",
        appId: "app-a--acme",
        allowedR2Buckets: [bucket],
      };
      const { sandbox, container } = build({ name: analysisContainerName(access) });
      await expect(sandbox.prepare(access)).rejects.toThrow(/Invalid app R2 bucket name/);
      expect(container.start).not.toHaveBeenCalled();
    }

    const unscopedWithBucket: AnalysisAccess = {
      mode: "app",
      workspaceId: "ws-1",
      allowedR2Buckets: ["secret-bucket"],
    };
    const { sandbox, container } = build({ name: "app-ws-1" });
    await expect(sandbox.prepare(unscopedWithBucket)).rejects.toThrow(/requires appId/);
    expect(container.start).not.toHaveBeenCalled();
  });

  it("recycles an app container immediately when allowedR2Buckets changes or when a legacy workspace /r2 mount is present", async () => {
    // 1. Revoking a bucket destroys the old container and mounts only the remaining bucket.
    const revoked = build({
      name: APP_WITH_R2_NAME,
      running: true,
      stored: {
        "analysis-container-setup": {
          access: { mode: "app", workspaceId: "ws-1", appId: "app-a--acme", allowedR2Buckets: ["freight-data", "secret"] },
          mounts: ["/warehouse/ws-1", "/r2/freight-data", "/r2/secret"],
        },
      },
    });
    await revoked.sandbox.prepare(APP_WITH_R2);
    expect(revoked.container.destroy).toHaveBeenCalledTimes(1);
    expect(revoked.container.start).toHaveBeenCalledTimes(1);
    expect(revoked.steps).toContain("mount /r2/freight-data read-only user-data/ws-1/freight-data");
    expect(revoked.steps.some((step) => step.includes("/r2/secret"))).toBe(false);

    // 2. Legacy app-<ws> container with overly broad `/r2` mount is replaced with export-only.
    const legacyBroad = build({
      name: "app-ws-1",
      running: true,
      stored: {
        "analysis-container-setup": {
          access: APP_LEGACY,
          mounts: ["/warehouse/ws-1", "/r2"],
        },
      },
    });
    await legacyBroad.sandbox.prepare(APP_LEGACY);
    expect(legacyBroad.container.destroy).toHaveBeenCalledTimes(1);
    expect(legacyBroad.container.start).toHaveBeenCalledTimes(1);
    expect(legacyBroad.steps.some((step) => step.includes("/r2"))).toBe(false);
  });

  it("keeps serving during cooldown after transient optional /r2 failure, then recovers after cooldown elapses (live mounts)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let now = 1_000_000;
      let r2Outage = true;
      const { sandbox, container, storage, events, steps } = build({
        name: APP_WITH_R2_NAME,
        now: () => now,
        failingMount: (mount) => r2Outage && mount.mountPath === "/r2/freight-data",
      });

      // Initial start: /r2/freight-data fails transiently, /warehouse/ws-1 succeeds.
      await sandbox.prepare(APP_WITH_R2);
      expect(storage.get("analysis-container-setup")).toEqual({
        access: APP_WITH_R2,
        mounts: ["/warehouse/ws-1"],
        failedOptionalMounts: ["/r2/freight-data"],
        failedOptionalMountsAt: 1_000_000,
      });
      expect(events).toContain("analysis_mount_failed:");

      // Continued traffic during the 60s cooldown must NOT restart-loop.
      now += OPTIONAL_MOUNT_RETRY_COOLDOWN_MS - 1;
      await sandbox.prepare(APP_WITH_R2);
      expect(container.start).toHaveBeenCalledTimes(1);
      expect(container.destroy).not.toHaveBeenCalled();

      // Still failing right after cooldown: ONE controlled restart, then cooldown resets (no loop).
      now += 1;
      await sandbox.prepare(APP_WITH_R2);
      expect(container.destroy).toHaveBeenCalledTimes(1);
      expect(container.start).toHaveBeenCalledTimes(2);
      expect(events).toContain("analysis_container_restart:optional_mount_retry");
      expect(storage.get("analysis-container-setup")).toEqual({
        access: APP_WITH_R2,
        mounts: ["/warehouse/ws-1"],
        failedOptionalMounts: ["/r2/freight-data"],
        failedOptionalMountsAt: 1_000_000 + OPTIONAL_MOUNT_RETRY_COOLDOWN_MS,
      });

      // Traffic within the second cooldown window reuses the container.
      now += 5_000;
      await sandbox.prepare(APP_WITH_R2);
      expect(container.start).toHaveBeenCalledTimes(2);

      // Outage clears and cooldown elapses: concurrent callers share ONE restart and /r2 recovers.
      r2Outage = false;
      now += OPTIONAL_MOUNT_RETRY_COOLDOWN_MS;
      await Promise.all([sandbox.prepare(APP_WITH_R2), sandbox.prepare(APP_WITH_R2)]);
      expect(container.destroy).toHaveBeenCalledTimes(2);
      expect(container.start).toHaveBeenCalledTimes(3);
      expect(steps).toContain("mount /r2/freight-data read-only user-data/ws-1/freight-data");
      expect(storage.get("analysis-container-setup")).toEqual({
        access: APP_WITH_R2,
        mounts: ["/warehouse/ws-1", "/r2/freight-data"],
      });
    } finally {
      error.mockRestore();
    }
  });

  it("retries failed optional /r2 mounts in-place after cooldown on sync mounts without restarting", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let now = 2_000_000;
      let r2Outage = true;
      const { sandbox, container, storage, steps } = build({
        name: APP_WITH_R2_NAME,
        mountKind: "sync",
        now: () => now,
        failingMount: (mount) => r2Outage && mount.mountPath === "/r2/freight-data",
      });

      await sandbox.prepare(APP_WITH_R2);
      expect(storage.get("analysis-container-setup")).toEqual({
        access: APP_WITH_R2,
        mounts: ["/warehouse/ws-1"],
        failedOptionalMounts: ["/r2/freight-data"],
        failedOptionalMountsAt: 2_000_000,
      });

      // Within cooldown: does not retry yet.
      now += 10_000;
      r2Outage = false;
      await sandbox.prepare(APP_WITH_R2);
      expect(container.start).toHaveBeenCalledTimes(1);
      expect(container.destroy).not.toHaveBeenCalled();
      expect((storage.get("analysis-container-setup") as { failedOptionalMounts?: string[] }).failedOptionalMounts)
        .toEqual(["/r2/freight-data"]);

      // After cooldown: recovers in-place with ZERO container restart!
      now += OPTIONAL_MOUNT_RETRY_COOLDOWN_MS;
      await sandbox.prepare(APP_WITH_R2);
      expect(container.start).toHaveBeenCalledTimes(1);
      expect(container.destroy).not.toHaveBeenCalled();
      expect(steps).toContain("mount /r2/freight-data read-only user-data/ws-1/freight-data");
      expect(storage.get("analysis-container-setup")).toEqual({
        access: APP_WITH_R2,
        mounts: ["/warehouse/ws-1", "/r2/freight-data"],
      });
    } finally {
      error.mockRestore();
    }
  });

  it("fences stale self-host sync refresh against container recycle so a revoked bucket cannot copy files or overwrite metadata", async () => {
    const APP_SECRET: AnalysisAccess = {
      mode: "app",
      workspaceId: "ws-1",
      appId: "app-a--acme",
      allowedR2Buckets: ["secret"],
    };

    let listCalls = 0;
    let releaseStaleList: (() => void) | null = null;
    const staleListStarted = new Promise<void>((resolve) => {
      releaseStaleList = resolve;
    });
    let resolveStaleListPage!: (page: { objects: Array<{ key: string; etag: string; size: number }>; truncated: boolean }) => void;

    const r2Bucket = {
      list: vi.fn(async (opts?: { prefix?: string }) => {
        if (opts?.prefix === "user-data/ws-1/secret/") {
          listCalls += 1;
          if (listCalls === 1) {
            return {
              objects: [{ key: "user-data/ws-1/secret/a.txt", etag: "e1", size: 5 }],
              truncated: false,
            };
          }
          // Second list is the overlapping refresh from the old revision: hold it open.
          releaseStaleList?.();
          return await new Promise<{ objects: Array<{ key: string; etag: string; size: number }>; truncated: boolean }>(
            (resolve) => {
              resolveStaleListPage = resolve;
            },
          );
        }
        return { objects: [], truncated: false };
      }),
      get: vi.fn(async (key: string) => ({
        body: streamOf(`content:${key}`),
      })),
    };
    const warehouseBucket = {
      list: vi.fn(async () => ({ objects: [], truncated: false })),
      get: vi.fn(async () => null),
    };

    const { container } = fakeContainer();
    const files = fakeFiles();
    files.readFile.mockImplementation(async (path: string) => {
      const stored = files.written.get(path);
      if (typeof stored === "string") return new Response(stored);
      return new Response(JSON.stringify({ version: 1, keyPrefix: "", files: {} }));
    });
    const syncMounts = new SyncBucketMounts(
      container as unknown as Pick<Container, "exec">,
      files as never,
      {
        CF_ACCOUNT_ID: "selfhost",
        R2_BUCKET: r2Bucket as unknown as R2Bucket,
        WAREHOUSE_EXPORT_BUCKET: warehouseBucket as unknown as R2Bucket,
      },
    );

    const storage = new Map<string, unknown>();
    const ctx = {
      container,
      id: { name: analysisContainerName(APP_SECRET), toString: () => "id" },
      storage: {
        get: vi.fn(async (key: string) => storage.get(key)),
        put: vi.fn(async (key: string, value: unknown) => { storage.set(key, value); }),
        delete: vi.fn(async (key: string) => storage.delete(key)),
        getAlarm: vi.fn(async () => null),
        setAlarm: vi.fn(async () => {}),
        deleteAlarm: vi.fn(async () => {}),
      },
      blockConcurrencyWhile: vi.fn(async <T>(fn: () => Promise<T>) => fn()),
      waitUntil: vi.fn(),
      exports: {
        AnalysisEgress: ({ props }: { props: unknown }) => ({ props }),
        AnalysisConnectionsGateway: ({ props }: { props: unknown }) => ({ props }),
      },
    };
    const env = {
      CF_ACCOUNT_ID: "selfhost",
      WAREHOUSE_EXPORT_BUCKET: warehouseBucket,
      R2_BUCKET: r2Bucket,
    } as unknown as Env;
    const sandbox = new AnalysisContainer(ctx as unknown as DurableObjectState, env, {
      files,
      mounts: syncMounts,
    });

    // Initial start with the secret bucket allowed.
    await sandbox.prepare(APP_SECRET);
    expect(storage.get("analysis-container-setup")).toEqual({
      access: APP_SECRET,
      mounts: ["/warehouse/ws-1", "/r2/secret"],
    });

    // 1. Old revision begins refreshing /r2/secret and waits on R2 listing.
    const oldRefreshError = sandbox.prepare(APP_SECRET).then(
      () => null,
      (cause: unknown) => cause,
    );
    await staleListStarted;

    // 2. New revision revokes all R2 buckets, recycles the container, and finishes.
    files.mkdir.mockClear();
    files.writeFile.mockClear();
    files.rename.mockClear();
    files.written.clear();
    await sandbox.prepare(APP_NO_R2);

    expect(container.destroy).toHaveBeenCalledTimes(1);
    expect(container.start).toHaveBeenCalledTimes(2);
    expect(storage.get("analysis-container-setup")).toEqual({
      access: APP_NO_R2,
      mounts: ["/warehouse/ws-1"],
    });

    // 3. The old R2 listing finally resolves after the replacement container is live.
    resolveStaleListPage({
      objects: [{ key: "user-data/ws-1/secret/leaked.txt", etag: "e2", size: 6 }],
      truncated: false,
    });
    expect(await oldRefreshError).toBeInstanceOf(Error);
    expect(String(await oldRefreshError)).toContain(ANALYSIS_ENVIRONMENT_RESTARTED_MESSAGE);
    // Let any detached microtasks settle and verify nothing touched /r2/secret or metadata.
    await Promise.resolve();
    await Promise.resolve();

    const touchedSecret = [
      ...files.mkdir.mock.calls.map((args) => String(args[0])),
      ...files.writeFile.mock.calls.map((args) => String(args[0])),
      ...files.rename.mock.calls.flatMap((args) => [String(args[0]), String(args[1])]),
    ].filter((path) => path.includes("/r2/secret") || path.includes("r2__secret"));
    expect(touchedSecret).toEqual([]);
    expect(storage.get("analysis-container-setup")).toEqual({
      access: APP_NO_R2,
      mounts: ["/warehouse/ws-1"],
    });
    expect(container.destroy).toHaveBeenCalledTimes(1);
    expect(container.start).toHaveBeenCalledTimes(2);
  });

  it("fences stale sync optional-mount retry so late completion after bucket revocation cannot restore old metadata", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const APP_SECRET: AnalysisAccess = {
        mode: "app",
        workspaceId: "ws-1",
        appId: "app-a--acme",
        allowedR2Buckets: ["secret"],
      };
      let now = 3_000_000;
      let secretAttempts = 0;
      let releaseRetryStarted!: () => void;
      const retryStarted = new Promise<void>((resolve) => {
        releaseRetryStarted = resolve;
      });
      let resolveStaleRetry!: () => void;

      // Custom sync mount that intentionally ignores AbortSignal to verify
      // AnalysisContainer itself fences metadata persistence by container epoch.
      const mounts: SandboxBucketMounts = {
        kind: "sync",
        async mount(mount) {
          if (mount.mountPath === "/r2/secret") {
            secretAttempts += 1;
            if (secretAttempts === 1) throw new Error("transient r2 outage");
            releaseRetryStarted();
            await new Promise<void>((resolve) => {
              resolveStaleRetry = resolve;
            });
          }
        },
        async flush() {},
      };

      const { sandbox, container, storage } = build({
        name: analysisContainerName(APP_SECRET),
        mounts,
        now: () => now,
      });

      await sandbox.prepare(APP_SECRET);
      expect(storage.get("analysis-container-setup")).toEqual({
        access: APP_SECRET,
        mounts: ["/warehouse/ws-1"],
        failedOptionalMounts: ["/r2/secret"],
        failedOptionalMountsAt: 3_000_000,
      });

      // Advance past cooldown and start old-revision refresh retrying /r2/secret.
      now += OPTIONAL_MOUNT_RETRY_COOLDOWN_MS;
      const oldPrepareError = sandbox.prepare(APP_SECRET).then(
        () => null,
        (cause: unknown) => cause,
      );
      await retryStarted;

      // New revision revokes secret and recycles container.
      await sandbox.prepare(APP_NO_R2);
      expect(container.destroy).toHaveBeenCalledTimes(1);
      expect(container.start).toHaveBeenCalledTimes(2);
      expect(storage.get("analysis-container-setup")).toEqual({
        access: APP_NO_R2,
        mounts: ["/warehouse/ws-1"],
      });

      // Late completion of the stale retry must NOT overwrite SETUP_KEY or this.current.
      resolveStaleRetry();
      expect(await oldPrepareError).toBeInstanceOf(Error);
      expect(String(await oldPrepareError)).toContain(ANALYSIS_ENVIRONMENT_RESTARTED_MESSAGE);
      await Promise.resolve();

      expect(storage.get("analysis-container-setup")).toEqual({
        access: APP_NO_R2,
        mounts: ["/warehouse/ws-1"],
      });
      // Subsequent prepare for APP_NO_R2 reuses the replacement container cleanly.
      await sandbox.prepare(APP_NO_R2);
      expect(container.destroy).toHaveBeenCalledTimes(1);
      expect(container.start).toHaveBeenCalledTimes(2);
    } finally {
      error.mockRestore();
    }
  });

  it("defers cooldown-only live mount recovery while analysis operations are active and recovers once they drain", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let now = 4_000_000;
      let r2Outage = true;
      let finishExecA!: (code: number) => void;
      let throwNextExec = false;

      const { sandbox, container, storage, steps } = build({
        name: APP_WITH_R2_NAME,
        now: () => now,
        failingMount: (mount) => r2Outage && mount.mountPath === "/r2/freight-data",
        handler: (argv) => {
          if (argv[0] !== "timeout") return { exitCode: 0 };
          if (throwNextExec) {
            throwNextExec = false;
            return { throwError: new Error("transient command failure") };
          }
          return {
            stdout: "query-ok\n",
            exitPromise: new Promise<number>((resolve) => {
              finishExecA = resolve;
            }),
          };
        },
      });

      // Initial start: optional /r2/freight-data fails transiently.
      await sandbox.prepare(APP_WITH_R2, { operationId: "op-a", leaseTimeoutMs: 120_000 });
      expect(storage.get("analysis-container-setup")).toMatchObject({
        access: APP_WITH_R2,
        mounts: ["/warehouse/ws-1"],
        failedOptionalMounts: ["/r2/freight-data"],
      });

      // Request A starts a long query before cooldown expires.
      const execA = sandbox.exec("python long_query.py", { cwd: "/", timeoutMs: 120_000 });

      // Cooldown expires and outage clears while Request A is still running.
      r2Outage = false;
      now += OPTIONAL_MOUNT_RETRY_COOLDOWN_MS + 1_000;

      // Request B arrives after expiry: must NOT destroy the container under Request A.
      await sandbox.prepare(APP_WITH_R2);
      expect(container.destroy).not.toHaveBeenCalled();
      expect(container.start).toHaveBeenCalledTimes(1);

      // Request A's exec completes cleanly, still holding its operation lease through cleanup.
      finishExecA(0);
      await expect(execA).resolves.toMatchObject({ exitCode: 0, stdout: "query-ok\n" });

      // Still deferred until Request A releases its operation lease.
      await sandbox.prepare(APP_WITH_R2);
      expect(container.destroy).not.toHaveBeenCalled();
      expect(container.start).toHaveBeenCalledTimes(1);

      // Once active operations drain, the next prepare recycles once and recovers /r2/freight-data.
      await sandbox.releaseOperation("op-a");
      await sandbox.prepare(APP_WITH_R2);
      expect(container.destroy).toHaveBeenCalledTimes(1);
      expect(container.start).toHaveBeenCalledTimes(2);
      expect(steps).toContain("mount /r2/freight-data read-only user-data/ws-1/freight-data");
      expect(storage.get("analysis-container-setup")).toEqual({
        access: APP_WITH_R2,
        mounts: ["/warehouse/ws-1", "/r2/freight-data"],
      });

      // Verify a throwing RPC never leaks active operation tracking.
      r2Outage = true;
      await sandbox.destroy();
      await sandbox.prepare(APP_WITH_R2);
      throwNextExec = true;
      await expect(sandbox.exec("boom", { cwd: "/", timeoutMs: 30_000 })).rejects.toThrow("transient command failure");
      r2Outage = false;
      now += OPTIONAL_MOUNT_RETRY_COOLDOWN_MS + 1_000;
      await sandbox.prepare(APP_WITH_R2);
      expect(storage.get("analysis-container-setup")).toEqual({
        access: APP_WITH_R2,
        mounts: ["/warehouse/ws-1", "/r2/freight-data"],
      });
    } finally {
      error.mockRestore();
    }
  });

  it("never defers security-driven replacements (revoked bucket, legacy broad /r2, missing required mount) while operations are active", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. Revoked bucket recycles immediately even with an active exec + operation lease.
      let now = 5_000_000;
      let finishRevokedExec!: (code: number) => void;
      const WITH_SECRET: AnalysisAccess = {
        mode: "app",
        workspaceId: "ws-1",
        appId: "app-a--acme",
        allowedR2Buckets: ["freight-data", "secret"],
      };
      const revoked = build({
        name: APP_WITH_R2_NAME,
        now: () => now,
        failingMount: (mount) => mount.mountPath === "/r2/freight-data",
        handler: (argv) =>
          argv[0] === "timeout"
            ? { exitPromise: new Promise<number>((resolve) => { finishRevokedExec = resolve; }) }
            : { exitCode: 0 },
      });
      await revoked.sandbox.prepare(WITH_SECRET, { operationId: "op-revoked", leaseTimeoutMs: 120_000 });
      const activeRevokedExec = revoked.sandbox.exec("sleep 60", { cwd: "/", timeoutMs: 120_000 });
      now += OPTIONAL_MOUNT_RETRY_COOLDOWN_MS + 1_000;
      await revoked.sandbox.prepare(APP_WITH_R2);
      expect(revoked.container.destroy).toHaveBeenCalledTimes(1);
      expect(revoked.container.start).toHaveBeenCalledTimes(2);
      expect(revoked.storage.get("analysis-container-setup")).toMatchObject({ access: APP_WITH_R2 });
      finishRevokedExec(0);
      await activeRevokedExec.catch(() => {});

      // 2. Legacy broad `/r2` mount recycles immediately even while an exec is active.
      let finishLegacyExec!: (code: number) => void;
      const legacy = build({
        name: "app-ws-1",
        running: true,
        stored: {
          "analysis-container-setup": {
            access: APP_LEGACY,
            mounts: ["/warehouse/ws-1", "/r2"],
          },
        },
        handler: (argv) =>
          argv[0] === "timeout"
            ? { exitPromise: new Promise<number>((resolve) => { finishLegacyExec = resolve; }) }
            : { exitCode: 0 },
      });
      const activeLegacyExec = legacy.sandbox.exec("sleep 60", { cwd: "/", timeoutMs: 120_000 });
      await legacy.sandbox.prepare(APP_LEGACY);
      expect(legacy.container.destroy).toHaveBeenCalledTimes(1);
      expect(legacy.container.start).toHaveBeenCalledTimes(1);
      finishLegacyExec(0);
      await activeLegacyExec.catch(() => {});

      // 3. Missing required mount recycles immediately even while an exec is active.
      let finishRequiredExec!: (code: number) => void;
      const missingRequired = build({
        name: analysisContainerName(APP_NO_R2),
        running: true,
        stored: {
          "analysis-container-setup": {
            access: APP_NO_R2,
            mounts: [],
          },
        },
        handler: (argv) =>
          argv[0] === "timeout"
            ? { exitPromise: new Promise<number>((resolve) => { finishRequiredExec = resolve; }) }
            : { exitCode: 0 },
      });
      const activeRequiredExec = missingRequired.sandbox.exec("sleep 60", { cwd: "/", timeoutMs: 120_000 });
      await missingRequired.sandbox.prepare(APP_NO_R2);
      expect(missingRequired.container.destroy).toHaveBeenCalledTimes(1);
      expect(missingRequired.container.start).toHaveBeenCalledTimes(1);
      finishRequiredExec(0);
      await activeRequiredExec.catch(() => {});
    } finally {
      error.mockRestore();
    }
  });

  it("omits /r2 mounts on app containers when R2_BUCKET is not configured", async () => {
    const { sandbox, steps } = build({ name: APP_WITH_R2_NAME, env: { R2_BUCKET: undefined } });

    await sandbox.prepare(APP_WITH_R2);

    expect(steps).toEqual([
      "start internet=false",
      "mount /warehouse/ws-1 read-only warehouse/ws-1",
      'http * {"allowPypi":false}',
      'https * {"allowPypi":false}',
      "trust",
    ]);
  });

  it("refuses access that does not match the container's name", async () => {
    const agentNamed = build({ name: "ws-1" });
    await expect(agentNamed.sandbox.prepare(APP_WITH_R2)).rejects.toThrow(/cannot serve app access/);
    const otherApp = build({ name: analysisContainerName({ mode: "app", workspaceId: "ws-1", appId: "app-b--acme" }) });
    await expect(otherApp.sandbox.prepare(APP_WITH_R2)).rejects.toThrow(/cannot serve app access/);
    const otherWorkspace = build({ name: "ws-2" });
    await expect(otherWorkspace.sandbox.prepare(AGENT)).rejects.toThrow(/cannot serve agent access/);
    expect(agentNamed.container.start).not.toHaveBeenCalled();
    expect(otherApp.container.start).not.toHaveBeenCalled();
    expect(otherWorkspace.container.start).not.toHaveBeenCalled();
  });

  it("fails the setup, and stops the container, when a required mount fails", async () => {
    const { sandbox, container, storage } = build({ failingMount: (mount) => mount.mountPath === "/uploads" });

    const error = await sandbox.prepare(AGENT).catch((cause: unknown) => cause);
    expect(ContainerStartFailedError.is(error)).toBe(true);
    expect(String(error)).toContain("mount /uploads failed");
    expect(String(error)).toContain("The analysis environment (Python/notebooks) did not start (2 attempts");

    // Tried twice, and each failed attempt was destroyed.
    expect(container.start).toHaveBeenCalledTimes(2);
    expect(container.destroy).toHaveBeenCalledTimes(2);
    expect(container.running).toBe(false);
    expect(storage.has("analysis-container-setup")).toBe(false);
  });

  it("replaces a start that hangs in setup; concurrent callers share the retried container", async () => {
    vi.useFakeTimers();
    try {
      let trusts = 0;
      const { sandbox, container, storage, events } = build({
        handler: (argv) => {
          // The first start hangs well past its budget at its first command.
          if (argv[0] === "sh" && trusts++ === 0) return { exitCode: 0, delayMs: 10 * ANALYSIS_START_POLICY.attemptMs };
          return { exitCode: 0 };
        },
      });

      const callers = [sandbox.prepare(AGENT), sandbox.prepare(AGENT), sandbox.prepare(AGENT)];
      await vi.advanceTimersByTimeAsync(ANALYSIS_START_POLICY.attemptMs);
      await expect(Promise.all(callers)).resolves.toEqual([undefined, undefined, undefined]);

      expect(container.start).toHaveBeenCalledTimes(2);
      expect(container.destroy).toHaveBeenCalledTimes(1);
      expect(storage.get("analysis-container-setup")).toMatchObject({ access: AGENT });
      expect(storage.get(LAST_STARTED_IMAGE_KEY)).toBe(IMAGE);
      expect(events).toContain("sandbox_start_attempt_failed:timeout");
      expect(events).toContain("sandbox_start_ready:fresh_image");

      // The abandoned attempt finishing later must not touch the live setup.
      await vi.advanceTimersByTimeAsync(10 * ANALYSIS_START_POLICY.attemptMs);
      expect(container.start).toHaveBeenCalledTimes(2);
      expect(container.running).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("carries on without /outputs when only that mount fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { sandbox, storage, events } = build({ failingMount: (mount) => mount.mountPath === "/outputs" });

      await sandbox.prepare(AGENT);

      expect((storage.get("analysis-container-setup") as { mounts: string[] }).mounts)
        .toEqual(["/warehouse/ws-1", "/uploads"]);
      expect(events).toContain("analysis_mount_failed:");
    } finally {
      error.mockRestore();
    }
  });

  it("fails the setup when the container never trusts the intercept CA", async () => {
    const { sandbox, container } = build({
      handler: (argv) => (argv[0] === "sh" ? { exitCode: 124, stderr: "timed out" } : { exitCode: 0 }),
    });
    await expect(sandbox.prepare(AGENT)).rejects.toThrow(/did not trust the intercept CA/);
    expect(container.destroy).toHaveBeenCalled();
  });

  it("reuses a running container set up for the same access, re-checking its mounts", async () => {
    const { sandbox, container, mounts } = build({
      running: true,
      stored: { "analysis-container-setup": { access: AGENT, mounts: ["/warehouse/ws-1", "/uploads"] } },
    });

    await sandbox.prepare(AGENT);
    await sandbox.prepare(AGENT);

    expect(container.start).not.toHaveBeenCalled();
    expect(container.destroy).not.toHaveBeenCalled();
    // Only the mounts the container was set up with, once per prepare.
    expect(mounts.mounted.map((mount) => mount.mountPath)).toEqual([
      "/warehouse/ws-1", "/uploads", "/warehouse/ws-1", "/uploads",
    ]);
  });

  it("replaces a running container it cannot vouch for", async () => {
    const unknown = build({ running: true });
    await unknown.sandbox.prepare(AGENT);
    expect(unknown.steps.slice(0, 2)).toEqual(["destroy", "start internet=false"]);

    const oldImage = build({
      running: true,
      runningImage: "registry.cloudflare.com/acct/analysis@sha256:old",
      stored: { "analysis-container-setup": { access: AGENT, mounts: [] } },
    });
    await oldImage.sandbox.prepare(AGENT);
    expect(oldImage.steps.slice(0, 2)).toEqual(["destroy", "start internet=false"]);
  });

  it("replaces the container once when a mount cannot be repaired in place", async () => {
    let broken = true;
    const { sandbox, container, steps } = build({
      running: true,
      stored: { "analysis-container-setup": { access: AGENT, mounts: ["/warehouse/ws-1", "/uploads", "/outputs"] } },
      failingMount: (mount) => {
        if (mount.mountPath !== "/uploads" || !broken) return false;
        broken = false;
        return true;
      },
    });

    await sandbox.prepare(AGENT);

    expect(container.destroy).toHaveBeenCalledTimes(1);
    expect(container.start).toHaveBeenCalledTimes(1);
    expect(steps.filter((step) => step.startsWith("http *"))).toHaveLength(1);
  });

  it("shares one setup between concurrent callers", async () => {
    const { sandbox, container } = build();
    await Promise.all([sandbox.prepare(AGENT), sandbox.prepare(AGENT), sandbox.prepare(AGENT)]);
    expect(container.start).toHaveBeenCalledTimes(1);
  });

  it("re-applies the inactivity timeout when a DO restarts onto a running container", () => {
    const { container, ctx } = build({ running: true });
    expect(ctx.blockConcurrencyWhile).toHaveBeenCalledTimes(1);
    expect(container.setInactivityTimeout).toHaveBeenCalledWith(ANALYSIS_IDLE_TIMEOUT_MS);
  });
});

describe("AnalysisContainer commands", () => {
  async function prepared(handler: ExecHandler) {
    const built = build({ handler });
    await built.sandbox.prepare(AGENT);
    return built;
  }

  it("runs bash -c under GNU timeout with the stack's env, the caller's env and cwd", async () => {
    const { sandbox, execCalls } = await prepared(() => ({ exitCode: 0, stdout: "42\n" }));

    const result = await sandbox.exec("python -c 'print(42)'", {
      cwd: "/scratch/s1",
      timeoutMs: 1500,
      env: { SCRATCH: "/scratch/s1" },
    });

    expect(result).toEqual({ exitCode: 0, stdout: "42\n", stderr: "", timedOut: false });
    const call = execCalls.at(-1)!;
    expect(call.argv).toEqual(["timeout", "--kill-after=5", "1.5s", "bash", "-c", "python -c 'print(42)'"]);
    expect(call.options).toEqual({
      cwd: "/scratch/s1",
      env: { ...ANALYSIS_BASE_ENV, SCRATCH: "/scratch/s1" },
    });
    // What the image's ENV lines set, since exec() does not see them.
    expect(call.options?.env).toMatchObject({
      PATH: expect.stringMatching(/^\/opt\/analysis-venv\/bin:/),
      PYTHONPATH: "/opt/camelai-python",
      UV_CACHE_DIR: "/opt/uv-cache",
      HOME: "/root",
      SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
    });
  });

  it("reports a command it stopped at the deadline as timed out", async () => {
    const { sandbox } = await prepared((argv) => (argv[0] === "timeout" ? { exitCode: 124, delayMs: 20, stdout: "partial" } : {}));
    const result = await sandbox.exec("sleep 60", { cwd: "/", timeoutMs: 10 });
    expect(result).toEqual({ exitCode: 124, stdout: "partial", stderr: "", timedOut: true });
  });

  it("leaves a command that exits 124 by itself as an ordinary exit", async () => {
    const { sandbox } = await prepared((argv) => (argv[0] === "timeout" ? { exitCode: 124 } : {}));
    const result = await sandbox.exec("exit 124", { cwd: "/", timeoutMs: 60_000 });
    expect(result.timedOut).toBe(false);
  });

  it("keeps the tail of output past the cap", async () => {
    const big = `${"x".repeat(ANALYSIS_OUTPUT_CAP_BYTES)}THE END`;
    const { sandbox } = await prepared((argv) => (argv[0] === "timeout" ? { stderr: big } : {}));
    const result = await sandbox.exec("noisy", { cwd: "/", timeoutMs: 60_000 });
    expect(result.stderr.startsWith("[... 7 earlier bytes truncated ...]\n")).toBe(true);
    expect(result.stderr.endsWith("THE END")).toBe(true);
  });

  it("turns a container that stopped under a command into the restart message", async () => {
    const { sandbox, events } = await prepared((argv) => (argv[0] === "timeout" ? { stops: true } : {}));
    await expect(sandbox.exec("python oom.py", { cwd: "/", timeoutMs: 60_000 }))
      .rejects.toThrow(ANALYSIS_ENVIRONMENT_RESTARTED_MESSAGE);
    expect(events).toContain("analysis_container_stopped:failed");
    // It does not quietly start a fresh container for the rest of the run.
    await expect(sandbox.mkdir("/scratch/x")).rejects.toThrow(ANALYSIS_ENVIRONMENT_RESTARTED_MESSAGE);
  });

  it("writes files through Files, creating the parent directory", async () => {
    const { sandbox, files } = await prepared(() => ({}));
    await sandbox.writeFile("/projects/p/runs/r/src/main.py", "print(1)");
    expect(files.mkdir).toHaveBeenCalledWith("/projects/p/runs/r/src", { recursive: true });
    expect(files.written.get("/projects/p/runs/r/src/main.py")).toBe("print(1)");
  });

  it("opens a file as a stream with its size", async () => {
    const { sandbox } = await prepared(() => ({}));
    const opened = await sandbox.openFile("/projects/p/runs/r/out.csv");
    expect(opened.size).toBe(4);
    expect(await new Response(opened.stream).text()).toBe("body");
  });

  it("removes run dirs, never starting a container to do it", async () => {
    const idle = build();
    await idle.sandbox.removePaths(["/scratch/s1"]);
    expect(idle.container.start).not.toHaveBeenCalled();
    expect(idle.execCalls).toHaveLength(0);

    const { sandbox, execCalls } = await prepared(() => ({}));
    await sandbox.removePaths(["/projects/p/runs/r", "/scratch/r"]);
    expect(execCalls.at(-1)!.argv.at(-1)).toBe("rm -rf -- '/projects/p/runs/r' '/scratch/r'");
    await expect(sandbox.removePaths(["/etc"])).rejects.toThrow(/Refusing/);
    await expect(sandbox.removePaths(["/scratch/../etc"])).rejects.toThrow(/Refusing/);
  });

  it("flushes writable mounts only when they are not live", async () => {
    const live = await prepared(() => ({}));
    await live.sandbox.flushMounts();
    expect(live.mounts.flushed).toEqual([]);

    const sync = build();
    (sync.mounts as { kind: string }).kind = "sync";
    await sync.sandbox.prepare(AGENT);
    await sync.sandbox.flushMounts();
    expect(sync.mounts.flushed.map((mount) => mount.mountPath)).toEqual(["/outputs"]);
  });

  it("destroy() stops the container and forgets its setup", async () => {
    const { sandbox, container, storage } = await prepared(() => ({}));
    await sandbox.destroy();
    expect(container.running).toBe(false);
    expect(storage.has("analysis-container-setup")).toBe(false);
  });
  it("stops an idle container from the alarm even though its Durable Object never went inactive", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
      const { sandbox, container, ctx, events } = build({ handler: () => ({ exitCode: 0 }) });
      await sandbox.prepare(AGENT);
      await sandbox.exec("python -c 1", { cwd: "/", timeoutMs: 1_000 });
      expect(container.running).toBe(true);
      const armedAt = await ctx.storage.getAlarm();
      expect(armedAt).toBe(Date.now() + ANALYSIS_IDLE_TIMEOUT_MS);

      // The alarm before the window is up only re-arms.
      vi.setSystemTime(new Date(Date.now() + ANALYSIS_IDLE_TIMEOUT_MS - 1_000));
      await sandbox.alarm();
      expect(container.destroy).not.toHaveBeenCalled();

      vi.setSystemTime(new Date(Date.now() + 1_000));
      await sandbox.alarm();
      expect(container.destroy).toHaveBeenCalledTimes(1);
      expect(container.running).toBe(false);
      expect(events).toContain("container_idle_stop:idle");
      // The stored setup went with the container; the next prepare starts fresh.
      expect(await ctx.storage.get("analysis-container-setup")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("analysis egress", () => {
  const allows = (url: string, allowPypi: boolean) => analysisEgressAllows(new URL(url), { allowPypi });

  it("forwards PyPI over HTTPS for the agent container only", () => {
    expect(allows("https://pypi.org/simple/tabulate/", true)).toBe(true);
    expect(allows("https://files.pythonhosted.org/packages/x.whl", true)).toBe(true);
    expect(allows("https://PyPI.org./simple/", true)).toBe(true);
    expect(allows("https://pypi.org/simple/", false)).toBe(false);
  });

  it("refuses everything else", () => {
    expect(allows("http://pypi.org/simple/", true)).toBe(false);
    expect(allows("https://example.com/", true)).toBe(false);
    expect(allows("https://pypi.org.evil.com/", true)).toBe(false);
    expect(allows("https://evil.com/pypi.org", true)).toBe(false);
    expect(allows("http://connections.internal/", true)).toBe(false);
    expect(analysisEgressAllows(new URL("https://pypi.org/"), undefined)).toBe(false);
  });
});

describe("AnalysisConnectionsGateway", () => {
  it("fails closed (401) without the scope set at registration", async () => {
    const gateway = new AnalysisConnectionsGateway({ props: undefined } as never, {} as never);
    const response = await gateway.fetch(new Request("http://connections.internal/", { method: "POST", body: "{}" }));
    expect(response.status).toBe(401);
    const body = (await response.json()) as { ok: boolean; error: { message: string } };
    expect(body).toMatchObject({ ok: false, error: { message: expect.stringMatching(/scope/) } });
  });

  it("serves the protocol descriptor with the scope set at registration", async () => {
    const gateway = new AnalysisConnectionsGateway(
      { props: { orgId: "org-1", workspaceId: "ws-1" } } as never,
      {} as never,
    );
    const response = await gateway.fetch(new Request("http://connections.internal/", { method: "GET" }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; actions: string[] };
    expect(body.ok).toBe(true);
    expect(body.actions).toContain("invoke");
  });
});
