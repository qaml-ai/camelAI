import { afterEach, describe, expect, it, vi } from "vitest";

import { DB_QUERY_IDLE_TIMEOUT_MS } from "../src/container-sizing";
import type { BucketMount, SandboxBucketMounts } from "../src/sandbox-mounts";
import {
  DB_QUERY_IMAGE,
  DbQueryContainer,
  RELAY_FORWARDER_DIR,
  type DbQueryContainerDeps,
} from "../src/db-query-container";
import { DbQueryContainerUnavailableError, dbQueryContainerKey, getDbQueryContainer } from "../src/db-query-contracts";
import { isTransientDbContainerError } from "../src/db-query-service";
import {
  ContainerStartFailedError,
  containerStartWorstCaseMs,
  DB_QUERY_START_POLICY,
  LAST_STARTED_IMAGE_KEY,
} from "../src/container-start";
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

const IMAGE = "registry.cloudflare.com/acct/db-query@sha256:current";
const encoder = new TextEncoder();

interface FakeRun {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  delayMs?: number;
}

type ExecHandler = (argv: string[], options: ContainerExecOptions | undefined) => FakeRun;

function fakeProcess(run: FakeRun, pid: number): ExecProcess {
  const exitCode = new Promise<number>((resolve) => {
    if (run.delayMs) setTimeout(() => resolve(run.exitCode ?? 0), run.delayMs);
    else resolve(run.exitCode ?? 0);
  });
  return {
    stdin: null,
    stdout: null,
    stderr: null,
    pid,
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
}

function fakeContainer(
  options: { running?: boolean; runningImage?: string; handler?: ExecHandler; startError?: Error; scriptProbe?: boolean } = {},
) {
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
      return { [DB_QUERY_IMAGE]: IMAGE };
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
      execCalls.push({ argv, options: execOptions });
      if (options.startError) {
        running = false;
        throw options.startError;
      }
      if (!running) throw new Error("container is not running");
      // The cold-start readiness probe answers unless a test scripts it.
      if (argv.length === 1 && argv[0] === "true" && !options.scriptProbe) return fakeProcess({ exitCode: 0 }, nextPid++);
      return fakeProcess(handler(argv, execOptions), nextPid++);
    }),
  };
  return { container, execCalls };
}

function fakeMounts() {
  return {
    kind: "sync" as const,
    mount: vi.fn(async (_mount: BucketMount) => {}),
    flush: vi.fn(async (_mount: BucketMount) => {}),
  } satisfies SandboxBucketMounts;
}

function fakeStorage() {
  const values = new Map<string, unknown>();
  let alarmAt: number | null = null;
  return {
    values,
    get: vi.fn(async (key: string) => values.get(key)),
    put: vi.fn(async (key: string, value: unknown) => {
      values.set(key, value);
    }),
    delete: vi.fn(async (key: string) => values.delete(key)),
    getAlarm: vi.fn(async () => alarmAt),
    setAlarm: vi.fn(async (at: number | Date) => {
      alarmAt = typeof at === "number" ? at : at.getTime();
    }),
    deleteAlarm: vi.fn(async () => {
      alarmAt = null;
    }),
  };
}

function createContainer(options: {
  container?: ReturnType<typeof fakeContainer>["container"];
  deps?: DbQueryContainerDeps;
  env?: Partial<Env>;
} = {}) {
  const ctx = {
    container: options.container,
    id: { name: "ws-acme", toString: () => "id" },
    exports: {},
    storage: fakeStorage(),
    blockConcurrencyWhile: vi.fn(async <T>(fn: () => Promise<T>) => fn()),
    waitUntil: vi.fn(),
  };
  const mounts = fakeMounts();
  const instance = new DbQueryContainer(
    ctx as unknown as DurableObjectState,
    (options.env ?? {}) as Env,
    { files: {} as never, mounts, ...options.deps },
  );
  return { instance, ctx, mounts };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DbQueryContainer lifecycle", () => {
  it("starts the container lazily, once, with internet and the 2m idle window", async () => {
    const { container } = fakeContainer();
    const { instance } = createContainer({ container });
    expect(container.start).not.toHaveBeenCalled();

    await instance.start();
    await instance.relayForwarderReady();

    expect(container.start).toHaveBeenCalledTimes(1);
    expect(container.start).toHaveBeenCalledWith({ image: IMAGE, instance: "standard-1", enableInternet: true });
    expect(container.setInactivityTimeout).toHaveBeenCalledWith(DB_QUERY_IDLE_TIMEOUT_MS);
  });

  it("re-applies the inactivity timeout when a restarted DO finds its container running", async () => {
    const { container } = fakeContainer({ running: true });
    const { ctx } = createContainer({ container });
    await vi.waitFor(() => expect(container.setInactivityTimeout).toHaveBeenCalledWith(DB_QUERY_IDLE_TIMEOUT_MS));
    expect(ctx.blockConcurrencyWhile).toHaveBeenCalled();
  });

  it("moves a running container from an older image to the current one", async () => {
    const { container } = fakeContainer({ running: true, runningImage: "registry.cloudflare.com/acct/db-query@sha256:old" });
    const { instance } = createContainer({ container });
    await instance.start();
    expect(container.destroy).toHaveBeenCalledTimes(1);
    expect(container.start).toHaveBeenCalledWith(expect.objectContaining({ image: IMAGE }));
  });

  it("retries a failed start once, then fails with a start error the service does not retry again", async () => {
    const { container } = fakeContainer({ startError: new Error("The container connection is temporarily unavailable") });
    const { instance } = createContainer({ container });
    const error = await instance.start().catch((cause: unknown) => cause);
    expect(container.start).toHaveBeenCalledTimes(2);
    expect(ContainerStartFailedError.is(error)).toBe(true);
    expect(String(error)).toContain("The database query environment did not start (2 attempts");
    expect(String(error)).toContain("Nothing ran");
    expect(isTransientDbContainerError(error)).toBe(false);
    // Across the DO RPC hop it arrives as a plain Error with the name in the message.
    const hopped = new Error(`ContainerStartFailedError: ${(error as Error).message}`);
    expect(ContainerStartFailedError.is(hopped)).toBe(true);
    expect(isTransientDbContainerError(hopped)).toBe(false);
  });

  it("recovers on the retry when the first start fails", async () => {
    let probes = 0;
    const { container } = fakeContainer({
      scriptProbe: true,
      handler: (argv) => {
        if (argv[0] === "true" && probes++ === 0) throw new Error("The container connection is temporarily unavailable");
        return { exitCode: 0 };
      },
    });
    const { instance, ctx } = createContainer({ container });
    await instance.start();
    expect(container.start).toHaveBeenCalledTimes(2);
    expect(container.destroy).toHaveBeenCalledTimes(1);
    expect(ctx.storage.values.get(LAST_STARTED_IMAGE_KEY)).toBe(IMAGE);
  });

  it("replaces a start whose probe never answers, and every waiting caller gets the retried container", async () => {
    vi.useFakeTimers();
    const { container } = fakeContainer();
    let probes = 0;
    const realExec = container.exec.getMockImplementation()!;
    container.exec.mockImplementation(async (argv: string[], execOptions?: ContainerExecOptions) => {
      if (argv[0] === "true" && probes++ === 0) {
        // The stuck first start: never answers until aborted.
        return new Promise<ExecProcess>((_resolve, reject) => {
          execOptions?.signal?.addEventListener("abort", () => reject(execOptions.signal?.reason));
        });
      }
      return realExec(argv, execOptions);
    });
    const { instance } = createContainer({ container });

    const callers = [instance.start(), instance.start(), instance.relayForwarderReady()];
    await vi.advanceTimersByTimeAsync(DB_QUERY_START_POLICY.attemptMs - 1);
    expect(container.start).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(Promise.all(callers)).resolves.toEqual([undefined, undefined, true]);
    expect(container.start).toHaveBeenCalledTimes(2);
    expect(container.destroy).toHaveBeenCalledTimes(1);
    expect(probes).toBe(2);
  });

  it("gives the retry a pull allowance only when this DO has never started the image", async () => {
    vi.useFakeTimers();
    const stuckForever = () => {
      const { container } = fakeContainer();
      const realExec = container.exec.getMockImplementation()!;
      container.exec.mockImplementation(async (argv: string[], execOptions?: ContainerExecOptions) => {
        if (argv[0] === "true") {
          return new Promise<ExecProcess>((_resolve, reject) => {
            execOptions?.signal?.addEventListener("abort", () => reject(execOptions.signal?.reason));
          });
        }
        return realExec(argv, execOptions);
      });
      return container;
    };

    // Known image: two short attempts.
    const known = createContainer({ container: stuckForever() });
    known.ctx.storage.values.set(LAST_STARTED_IMAGE_KEY, IMAGE);
    const knownStart = known.instance.start().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2 * DB_QUERY_START_POLICY.attemptMs);
    expect(ContainerStartFailedError.is(await knownStart)).toBe(true);

    // New image: the retry waits out a pull.
    const fresh = createContainer({ container: stuckForever() });
    let settled = false;
    const freshStart = fresh.instance.start().catch((error: unknown) => error).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(2 * DB_QUERY_START_POLICY.attemptMs);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(DB_QUERY_START_POLICY.freshImageRetryMs);
    expect(ContainerStartFailedError.is(await freshStart)).toBe(true);
    expect(containerStartWorstCaseMs(DB_QUERY_START_POLICY)).toBeLessThanOrEqual(270_000);
  });

  it("reports a container that stopped under a call as a retryable failure", async () => {
    const error = new DbQueryContainerUnavailableError("runRunner", new Error("container crashed"));
    expect(isTransientDbContainerError(error)).toBe(true);
    // Across the DO RPC hop it arrives as a plain Error with the name in the message.
    const hopped = new Error(`DbQueryContainerUnavailableError: ${error.message}`);
    expect(DbQueryContainerUnavailableError.is(hopped)).toBe(true);
    expect(isTransientDbContainerError(hopped)).toBe(true);
    expect(DbQueryContainerUnavailableError.is(new Error("DB query container is not running"))).toBe(false);
  });

  it("fails permanently when the image is missing from the container images", async () => {
    const { container } = fakeContainer();
    Object.defineProperty(container, "images", { get: () => ({}) });
    const { instance } = createContainer({ container });
    await expect(instance.start()).rejects.toThrow(/no such image: db-query/);
  });

  it("destroys a running container and says whether there was one", async () => {
    const { container } = fakeContainer();
    const { instance } = createContainer({ container });
    await expect(instance.destroy({ operation: "db_query_setup" })).resolves.toEqual({ destroyed: false });
    await instance.start();
    await expect(instance.destroy({ operation: "db_query_setup", error: "deadline" })).resolves.toEqual({ destroyed: true });
    expect(container.destroy).toHaveBeenCalledTimes(1);
    // The next call starts a fresh container.
    await instance.start();
    expect(container.start).toHaveBeenCalledTimes(2);
  });

  it("replaces a container after 3 relay transport failures within 5 minutes", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 3, 20, 15) });
    const { container } = fakeContainer();
    const { instance } = createContainer({ container });
    await instance.start();
    const failure = { operation: "db_query", error: "Proxy connection timed out" };
    await expect(instance.recordRelayTransportFailure(failure)).resolves.toEqual({ destroyed: false, failures: 1 });
    vi.advanceTimersByTime(60_000);
    await expect(instance.recordRelayTransportFailure(failure)).resolves.toEqual({ destroyed: false, failures: 2 });
    expect(container.destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    await expect(instance.recordRelayTransportFailure(failure)).resolves.toEqual({ destroyed: true, failures: 3 });
    expect(container.destroy).toHaveBeenCalledTimes(1);
    // The fresh container starts with a clean count.
    await instance.start();
    await expect(instance.recordRelayTransportFailure(failure)).resolves.toEqual({ destroyed: false, failures: 1 });
  });

  it("does not count relay transport failures older than the 5-minute window", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 3, 20, 15) });
    const { container } = fakeContainer();
    const { instance } = createContainer({ container });
    await instance.start();
    const failure = { operation: "db_query", error: "read ECONNRESET" };
    await instance.recordRelayTransportFailure(failure);
    await instance.recordRelayTransportFailure(failure);
    vi.advanceTimersByTime(5 * 60_000);
    await expect(instance.recordRelayTransportFailure(failure)).resolves.toEqual({ destroyed: false, failures: 1 });
    expect(container.destroy).not.toHaveBeenCalled();
  });
});

describe("DbQueryContainer runner and relay forwarder", () => {
  it("pipes the runner into node from the drivers directory under GNU timeout", async () => {
    const { container, execCalls } = fakeContainer({ handler: () => ({ stdout: '{"ok":true}', stderr: "warn" }) });
    const { instance } = createContainer({ container });

    const result = await instance.runRunner({ DB_RUNNER_SRC: "src", DB_QUERY_REQUEST: "{}" }, 45_000);

    expect(result).toEqual({ exitCode: 0, stdout: '{"ok":true}', stderr: "warn", timedOut: false });
    const call = execCalls.at(-1)!;
    expect(call.argv).toEqual([
      "timeout", "--kill-after=5", "45s",
      "bash", "-c", `printf %s "$DB_RUNNER_SRC" | node --input-type=module`,
    ]);
    expect(call.options).toEqual({
      cwd: "/opt/db-query-runner",
      env: { HOME: "/root", LANG: "C.UTF-8", DB_RUNNER_SRC: "src", DB_QUERY_REQUEST: "{}" },
    });
  });

  it("says the bound fired only when the runner ran that long", async () => {
    const slow = fakeContainer({ handler: () => ({ exitCode: 124, delayMs: 30 }) });
    await expect(createContainer({ container: slow.container }).instance.runRunner({}, 20))
      .resolves.toMatchObject({ exitCode: 124, timedOut: true });

    const quick = fakeContainer({ handler: () => ({ exitCode: 124 }) });
    await expect(createContainer({ container: quick.container }).instance.runRunner({}, 60_000))
      .resolves.toMatchObject({ exitCode: 124, timedOut: false });
  });

  it("starts the forwarder through the ensure script with the relay in env, not argv, without waiting", async () => {
    const { container, execCalls } = fakeContainer({ handler: () => ({ delayMs: 60_000 }) });
    const { instance } = createContainer({ container });

    await instance.startRelayForwarder({ hostname: "relay.example", accessClientId: "id", accessClientSecret: "secret" });

    const call = execCalls.at(-1)!;
    expect(call.argv.slice(0, 2)).toEqual(["bash", "-c"]);
    expect(call.argv[2]).toContain("flock 9");
    expect(call.argv[2]).toContain("setsid");
    expect(call.argv.slice(3)).toEqual([
      "ensure-process",
      RELAY_FORWARDER_DIR,
      'exec cloudflared access tcp --hostname "$DB_RELAY_HOSTNAME" --url 127.0.0.1:11080',
    ]);
    expect(call.argv.join(" ")).not.toContain("secret");
    expect(call.options).toMatchObject({
      stdout: "ignore",
      stderr: "ignore",
      env: {
        HOME: "/root",
        LANG: "C.UTF-8",
        DB_RELAY_HOSTNAME: "relay.example",
        TUNNEL_SERVICE_TOKEN_ID: "id",
        TUNNEL_SERVICE_TOKEN_SECRET: "secret",
      },
    });
  });

  it("omits the Access token when the relay has none", async () => {
    const { container, execCalls } = fakeContainer();
    const { instance } = createContainer({ container });
    await instance.startRelayForwarder({ hostname: "relay.example" });
    expect(execCalls.at(-1)!.options?.env).not.toHaveProperty("TUNNEL_SERVICE_TOKEN_ID");
  });

  it("probes the forwarder's local port with a bounded connect", async () => {
    const { container, execCalls } = fakeContainer({ handler: () => ({ exitCode: 1 }) });
    const { instance } = createContainer({ container });
    await expect(instance.relayForwarderReady()).resolves.toBe(false);
    expect(execCalls.at(-1)!.argv).toEqual([
      "timeout", "5s", "bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/11080",
    ]);
  });
});

describe("DbQueryContainer warehouse exports", () => {
  const MOUNT = {
    binding: "WAREHOUSE_EXPORT_BUCKET",
    keyPrefix: "warehouse/ws-1",
    mountPath: "/warehouse/ws-1",
    access: "write-only",
  };

  it("mounts the workspace prefix write-only in a started container and flushes it on publish", async () => {
    const { container } = fakeContainer();
    const { instance, mounts } = createContainer({ container });

    await instance.prepareWarehouseExport("warehouse/ws-1");
    await instance.publishWarehouseExport("warehouse/ws-1", "/warehouse/ws-1/x.parquet");

    expect(container.start).toHaveBeenCalledTimes(1);
    expect(mounts.mount).toHaveBeenCalledWith(MOUNT);
    expect(mounts.flush).toHaveBeenCalledWith(MOUNT);
  });

  it.each(["", "/warehouse/ws-1", "warehouse/ws-1/", "warehouse/../ws-2"])("rejects the prefix %j", async (prefix) => {
    const { instance } = createContainer({ container: fakeContainer().container });
    await expect(instance.prepareWarehouseExport(prefix)).rejects.toThrow(/Invalid warehouse export prefix/);
  });

  it("refuses to publish outside the workspace prefix", async () => {
    const { instance, mounts } = createContainer({ container: fakeContainer().container });
    await expect(instance.publishWarehouseExport("warehouse/ws-1", "/warehouse/ws-2/q.parquet")).rejects.toThrow(/outside/);
    await expect(instance.publishWarehouseExport("warehouse/ws-1", "/warehouse/ws-1/../ws-2/q.parquet")).rejects.toThrow(/outside/);
    expect(mounts.flush).not.toHaveBeenCalled();
  });

  it("uses S3Mount through the exported S3Gateway on Cloudflare and a sync mount on self-host", async () => {
    const { container } = fakeContainer();
    const ctx = { container, id: { name: "ws-1" }, exports: {}, storage: fakeStorage(), blockConcurrencyWhile: vi.fn() };
    const cloud = new DbQueryContainer(ctx as unknown as DurableObjectState, {} as Env, { files: {} as never });
    await expect(cloud.prepareWarehouseExport("warehouse/ws-1")).rejects.toThrow(/must export S3Gateway/);

    const files = { mkdir: vi.fn(async () => {}), stat: vi.fn(), readFile: vi.fn(), remove: vi.fn(), writeFile: vi.fn(), rename: vi.fn() };
    const selfhost = new DbQueryContainer(
      ctx as unknown as DurableObjectState,
      { CF_ACCOUNT_ID: "selfhost", WAREHOUSE_EXPORT_BUCKET: {} as R2Bucket } as unknown as Env,
      { files },
    );
    await selfhost.prepareWarehouseExport("warehouse/ws-1");
    expect(files.mkdir).toHaveBeenCalledWith("/warehouse/ws-1", { recursive: true });
  });
});

describe("getDbQueryContainer", () => {
  it("opens a workspace's instance by its lowercased key, as 0.12 normalized it", async () => {
    const start = vi.fn(async () => {});
    const namespace = { getByName: vi.fn(() => ({ start })) };
    expect(dbQueryContainerKey("ABC")).toBe("ws-abc");
    await getDbQueryContainer({ DB_QUERY_SANDBOX: namespace as never }, "ws-ABC").start();
    expect(namespace.getByName).toHaveBeenCalledWith("ws-abc");
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("fails loudly when the binding is missing", () => {
    expect(() => getDbQueryContainer({}, "ws-abc")).toThrow(/DB_QUERY_SANDBOX container binding/);
  });
});
