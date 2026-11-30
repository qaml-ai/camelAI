import { SandboxFileError, type Files, type S3GatewayBinding } from "@cloudflare/sandbox";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

import { getWorkspaceR2Prefix } from "../../../src/lib/workspace-r2-paths.js";
import { createContainerFiles } from "./container-files.js";
import { ANALYSIS_IDLE_TIMEOUT_MS, ANALYSIS_INSTANCE_TYPE } from "./container-sizing.js";
import {
  CONTAINER_IDLE_DEFAULT_OPERATION_MS,
  CONTAINER_IDLE_REAPER_GRACE_MS,
  ContainerIdleReaper,
} from "./container-idle.js";
import {
  ANALYSIS_START_POLICY,
  ContainerStartFailedError,
  LAST_STARTED_IMAGE_KEY,
  recordContainerStartEvent,
  startWithRetry,
} from "./container-start.js";
import { errorToObservabilityFields, recordObservabilityEvent } from "./observability.js";
import { handleAuthenticatedConnectionsRpc } from "./routes/connections-rpc.js";
import { SANDBOX_EXEC_TIMEOUT_EXIT_CODE } from "./sandbox-exec-deadline.js";
import {
  createSandboxBucketMounts,
  type BucketMount,
  type SandboxBucketMounts,
} from "./sandbox-mounts.js";
import {
  followSandboxGeneration,
  parseSandboxGenerationName,
  sandboxGenerationName,
  SandboxPlacement,
  type RotationRequest,
  type RotationResult,
  type SandboxPlacementRegistry,
} from "./sandbox-placement.js";
import { appR2BucketPrefix, isValidAppR2BucketName } from "./r2-virtual-bucket.js";
import type { Env } from "./types.js";
import { warehouseWorkspacePrefix } from "./warehouse-export.js";

/** Key of the analysis image in wrangler `containers[].images`. */
export const ANALYSIS_IMAGE = "analysis";

/**
 * The in-container hostname for the workspace connections RPC. Container code
 * (notebooks, scripts) POSTs to `http://connections.internal/`, the same
 * `CAMELAI_CONNECTIONS_RPC_URL` protocol the project VMs used. The request
 * never leaves Cloudflare: a per-host intercept hands it to
 * AnalysisConnectionsGateway in Worker context.
 */
export const ANALYSIS_CONNECTIONS_HOST = "connections.internal";

/** PyPI hosts, so `uv` can install packages beyond the baked default stack. */
export const ANALYSIS_PYPI_HOSTS: readonly string[] = ["pypi.org", "files.pythonhosted.org"];

/** Workspace uploads, read-only: the agent's `uploads/<name>` reference with a leading slash. */
export const ANALYSIS_UPLOADS_MOUNT_PATH = "/uploads";
/** Workspace outputs, writable: `/outputs/<name>` is the `outputs/<name>` R2 reference. */
export const ANALYSIS_OUTPUTS_MOUNT_PATH = "/outputs";
/** App virtual R2 buckets, read-only: bucket `b` key `k` reads at `/r2/<b>/<k>`. */
export const ANALYSIS_APP_R2_MOUNT_PATH = "/r2";

/** Shown (as the thrown error's message) when the container stopped under a command. */
export const ANALYSIS_ENVIRONMENT_RESTARTED_MESSAGE =
  "The analysis environment restarted while running this command, so it did not complete. " +
  "Try again — if it keeps happening, run a smaller step (less data in memory at once).";

const INTERCEPT_CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
const SYSTEM_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.system.crt";

/**
 * Appends the HTTPS intercept's CA (written into the container once the HTTPS
 * intercept is registered) to the system bundle, keeping a pristine copy so a
 * repeat run never appends twice.
 */
const TRUST_INTERCEPT_CA = [
  "sh",
  "-c",
  `[ -e ${SYSTEM_CA_BUNDLE} ] || { cp ${CA_BUNDLE} ${SYSTEM_CA_BUNDLE}.tmp && mv ${SYSTEM_CA_BUNDLE}.tmp ${SYSTEM_CA_BUNDLE}; }
timeout 10 sh -c 'until [ -s ${INTERCEPT_CA} ]; do sleep 0.1; done' &&
cat ${SYSTEM_CA_BUNDLE} ${INTERCEPT_CA} >${CA_BUNDLE}.tmp && mv ${CA_BUNDLE}.tmp ${CA_BUNDLE}`,
];

/**
 * Environment of every command. `exec()` sees none of the image's `ENV` lines
 * and starts in `/` whatever `WORKDIR` says, so what the Dockerfile sets for
 * the analysis stack is repeated here (keep the two in sync), plus the CA
 * variables that make every HTTPS client trust the intercept CA.
 */
export const ANALYSIS_BASE_ENV: Readonly<Record<string, string>> = {
  HOME: "/root",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  PATH: "/opt/analysis-venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  ANALYSIS_VENV: "/opt/analysis-venv",
  // The baked `camelai` helper package, importable from the baked venv,
  // per-project uv environments and run_code alike.
  PYTHONPATH: "/opt/camelai-python",
  // Seeded at build time, so project syncs reuse the baked wheels.
  UV_CACHE_DIR: "/opt/uv-cache",
  UV_NATIVE_TLS: "true",
  SSL_CERT_FILE: CA_BUNDLE,
  REQUESTS_CA_BUNDLE: CA_BUNDLE,
  CURL_CA_BUNDLE: CA_BUNDLE,
  NODE_EXTRA_CA_CERTS: INTERCEPT_CA,
};

/** How a start failure names this container to the agent. */
const ANALYSIS_ENVIRONMENT_LABEL = "analysis environment (Python/notebooks)";

/** Bound for the container's own setup commands. */
const SETUP_TIMEOUT_MS = 60_000;

/** GNU `timeout` sends SIGKILL this long after SIGTERM. */
const KILL_AFTER_SECONDS = 5;

/**
 * Per-stream cap on captured output. A command's whole result crosses one RPC
 * message (32 MiB) and sits in Durable Object memory; the tail is kept because
 * tracebacks end there.
 */
export const ANALYSIS_OUTPUT_CAP_BYTES = 8 * 1024 * 1024;

/** DO storage: what the running container was set up for. */
const SETUP_KEY = "analysis-container-setup";

/**
 * Cooldown before retrying optional mounts (such as per-app `/r2/<bucket>` or
 * `/outputs`) that failed transiently on start. Keeps export-only traffic
 * healthy without restart loops while allowing automatic recovery once the
 * transient outage clears.
 */
export const OPTIONAL_MOUNT_RETRY_COOLDOWN_MS = 60_000;

/**
 * Whose data a container serves. The agent container (named `<workspaceId>`)
 * gets uploads, outputs and the export prefix, connections and PyPI; each app
 * container (`app-<workspaceId>:<appId>:app`, or legacy `app-<workspaceId>`
 * without R2 mounts), which runs deployed-app code, gets the export prefix
 * (`/warehouse/<ws>`) and ONLY that app's explicitly bound virtual R2 buckets
 * (`/r2/<bucket>/<key>`, read-only) with no egress at all.
 */
export type AnalysisAccess =
  | { readonly mode: "agent"; readonly orgId: string; readonly workspaceId: string }
  | {
      readonly mode: "app";
      readonly workspaceId: string;
      /** Trusted deployed-app identity; required whenever `allowedR2Buckets` is non-empty. */
      readonly appId?: string;
      /** Explicitly bound R2 bucket names this app is authorized to read under `/r2/<bucket>`. */
      readonly allowedR2Buckets?: readonly string[];
    };

/**
 * The Durable Object name that serves `access` (at placement generation 0;
 * generation N appends `-g<N>`, sandbox-placement.ts); the class refuses any
 * other pairing.
 *
 * Scoped app containers use `app-<enc(ws)>:<enc(appId)>:app` so two apps in
 * the same workspace never share a container or filesystem, workspace/app IDs
 * with `-` or `:` cannot collide, and an appId ending in `-g<N>` cannot be
 * misparsed as a placement generation suffix.
 */
export function analysisContainerName(access: AnalysisAccess): string {
  if (access.mode === "agent") return access.workspaceId;
  if (access.appId) {
    return `app-${encodeURIComponent(access.workspaceId)}:${encodeURIComponent(access.appId)}:app`;
  }
  return `app-${access.workspaceId}`;
}

/** The container that serves `access`, at its current placement generation. */
export function getAnalysisSandbox(
  env: { ANALYSIS_SANDBOX?: DurableObjectNamespace<AnalysisContainer> },
  access: AnalysisAccess,
): AnalysisContainerStub {
  return getAnalysisSandboxByName(env, analysisContainerName(access));
}

/** The container named `base` (an analysisContainerName()), at its current placement generation. */
export function getAnalysisSandboxByName(
  env: { ANALYSIS_SANDBOX?: DurableObjectNamespace<AnalysisContainer> },
  base: string,
): AnalysisContainerStub {
  const namespace = env.ANALYSIS_SANDBOX;
  if (!namespace) throw new Error("ANALYSIS_SANDBOX container binding is not configured");
  return followSandboxGeneration(
    (generation) => namespace.getByName(sandboxGenerationName(base, generation)) as unknown as AnalysisContainerStub,
  );
}

export interface AnalysisExecOptions {
  /** Absolute working directory. */
  cwd: string;
  env?: Record<string, string>;
  /** The command is stopped (process group SIGTERM, then SIGKILL) after this. */
  timeoutMs: number;
}

export interface AnalysisCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** The command ran into `timeoutMs` and was stopped (exit 124). */
  timedOut: boolean;
}

export interface AnalysisOpenedFile {
  stream: ReadableStream<Uint8Array>;
  size: number;
}

/** What AnalysisService drives; tests pass a fake. */
export interface AnalysisContainerLike {
  exec(command: string, options: AnalysisExecOptions): Promise<AnalysisCommandResult>;
  /** Creates the directory and its parents. */
  mkdir(path: string): Promise<void>;
  /** Writes the file, creating parent directories; a stream is written as it arrives. */
  writeFile(path: string, content: string | ReadableStream<Uint8Array>): Promise<void>;
  openFile(path: string): Promise<AnalysisOpenedFile>;
  /** Best-effort `rm -rf`; never starts a container. */
  removePaths(paths: string[]): Promise<void>;
}

export interface AnalysisPrepareOptions {
  /**
   * Caller-owned operation id that marks the container busy across a multi-RPC
   * prepare → run → cleanup lifecycle until `releaseOperation(operationId)` is
   * called (or `leaseTimeoutMs` + grace elapses). Defers cooldown-only optional
   * mount restarts while healthy analysis work is in flight.
   */
  operationId?: string;
  /** Upper bound for the operation lease in milliseconds. */
  leaseTimeoutMs?: number;
}

export type AnalysisContainerStub = AnalysisContainerLike & {
  /** Starts (or checks) the container for `access`. Call before anything else. */
  prepare(access: AnalysisAccess, options?: AnalysisPrepareOptions): Promise<void>;
  /** Releases an operation lease started via `prepare(access, { operationId })`. */
  releaseOperation?(operationId: string): Promise<void>;
  /** Copies writable mounts back to R2 where they are not live (self-host); never starts a container. */
  flushMounts(): Promise<void>;
};

interface ActiveOperation {
  epoch: number;
  deadline: number;
}

interface PreparedEpoch {
  started: boolean;
  epoch: number;
  signal: AbortSignal;
}

class StaleContainerEpochError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleContainerEpochError";
  }
}

function isStaleContainerEpochError(error: unknown): boolean {
  return error instanceof StaleContainerEpochError;
}

interface StoredSetup {
  access: AnalysisAccess;
  /** Mount paths set up with the container (a failed optional mount is absent). */
  mounts: string[];
  /** Optional mount paths that failed on start/retry and are eligible for cooldown recovery. */
  failedOptionalMounts?: string[];
  /** Epoch ms when `failedOptionalMounts` last failed. */
  failedOptionalMountsAt?: number;
}

interface MountPlan {
  mount: BucketMount;
  /** A required mount failing fails the setup; an optional one is skipped. */
  required: boolean;
}

export interface AnalysisContainerDeps {
  files?: Pick<Files, "mkdir" | "writeFile" | "readFile" | "rename" | "remove" | "stat">;
  mounts?: SandboxBucketMounts;
  now?: () => number;
}

/**
 * The workspace analysis container on the native Durable Object container API
 * (`scheduling_policy: "durable_object"`, Sandbox SDK 1.0).
 *
 * One warm container per workspace runs everything the old per-project VM did
 * for data analysis: notebook execution, ad-hoc shell/Python and DuckDB over
 * mounted exports. Every command is its own process (`bash -c` under GNU
 * timeout), so nothing queues behind a stuck command and there is no session
 * to die. Per-call isolation is per-run working dirs (analysis-service.ts).
 *
 * NETWORK — the container starts with `enableInternet: false`, then gets
 * intercepts in this order (order matters: a hostname intercept registered
 * after the catch-all receives nothing):
 *   1. the R2 mounts (each live mount is its own per-host intercept to
 *      S3Gateway);
 *   2. agent only: `connections.internal` (HTTP) → AnalysisConnectionsGateway,
 *      whose props carry the org/workspace scope. Container code cannot change
 *      them, and no token or credential enters the container;
 *   3. a catch-all for HTTP and HTTPS → AnalysisEgress, which forwards HTTPS to
 *      the PyPI hosts (agent only) and answers everything else with 520.
 * Other protocols and ports have no route out at all. That is 0.12's posture
 * (`enableInternet = false`, `allowedHosts` = PyPI + connections.internal,
 * `interceptHttps = true`; the app container sealed with `setAllowedHosts([])`)
 * with two tightenings: PyPI only over HTTPS, and redirects are returned to the
 * container rather than followed by the Worker, so each hop is checked again.
 * The intercepts use at most 5 of the 64 hostname slots.
 *
 * DATA — R2 prefixes of the workspace, mounted when the container starts
 * (sandbox-mounts.ts): exports (`/warehouse/<ws>`, read-only), uploads
 * (`/uploads`, read-only) and outputs (`/outputs`, read-write).
 */
export class AnalysisContainer extends DurableObject<Env> implements SandboxPlacementRegistry {
  private readonly files: AnalysisContainerDeps["files"] | null;
  private readonly placement: SandboxPlacement;
  private readonly now: () => number;
  private mountsImpl: SandboxBucketMounts | null;
  private setup: Promise<void> | null = null;
  /** A start (with its retry) is in flight: callers join it. */
  private starting = false;
  /** What the running container was set up for, once known in this instance. */
  private current: StoredSetup | null = null;
  /** Monotonic container incarnation; incremented whenever the container is invalidated or started. */
  private containerEpoch = 0;
  /** Aborted whenever `containerEpoch` advances, fencing stale mount refreshes and writes. */
  private epochAbort = new AbortController();
  /** In-flight mount refresh promises so replacement can cancel and drain them before recycling. */
  private readonly activeRefreshes = new Set<Promise<void>>();
  /** Active container RPCs (exec, files, cleanup, flush, refresh) keyed by sequence id. */
  private activeRpcSequence = 0;
  private readonly activeRpcs = new Map<number, ActiveOperation>();
  /** Multi-RPC operation leases acquired via prepare({ operationId }) and released via releaseOperation(). */
  private readonly activeOperationLeases = new Map<string, ActiveOperation>();
  /** Stops the container when its DO never goes idle (container-idle.ts). */
  private readonly idle: ContainerIdleReaper;

  constructor(ctx: DurableObjectState, env: Env, deps: AnalysisContainerDeps = {}) {
    super(ctx, env);
    this.now = deps.now ?? (() => Date.now());
    const container = ctx.container;
    this.idle = new ContainerIdleReaper({
      storage: ctx.storage,
      container: () => ctx.container,
      idleMs: () => ANALYSIS_IDLE_TIMEOUT_MS,
      now: () => this.now(),
      stop: async () => {
        this.setup = null;
        this.starting = false;
        this.invalidateContainerState("idle stop");
        await this.drainActiveRefreshes();
        await ctx.storage.delete(SETUP_KEY);
        if (ctx.container?.running) await ctx.container.destroy();
      },
      onStopped: (outcome) => {
        recordObservabilityEvent(env, {
          event: "container_idle_stop",
          severity: outcome.reason === "wedged" ? "warn" : "info",
          component: "AnalysisContainer",
          operation: "alarm",
          status: outcome.reason,
          durationMs: outcome.idleMs,
          count: outcome.inFlight,
          workspaceId: this.workspaceId,
        });
      },
    });
    this.files = deps.files ?? (container ? createContainerFiles(container, env) : null);
    this.mountsImpl = deps.mounts ?? null;
    this.placement = new SandboxPlacement({
      storage: ctx.storage,
      name: ctx.id.name,
      component: "AnalysisContainer",
      env,
      registry: (base) => {
        if (!env.ANALYSIS_SANDBOX) throw new Error("ANALYSIS_SANDBOX container binding is not configured");
        return env.ANALYSIS_SANDBOX.getByName(base) as unknown as SandboxPlacementRegistry;
      },
      scope: () => ({ workspaceId: this.workspaceId }),
    });
    // The inactivity timeout belongs to the DO instance: a restarted DO (a
    // deploy, an eviction) must set it again or the container stops shortly
    // after the DO goes idle.
    if (container?.running) {
      void ctx.blockConcurrencyWhile(async () => {
        await container.setInactivityTimeout(ANALYSIS_IDLE_TIMEOUT_MS);
        await this.idle.ensureArmed();
      });
    }
  }

  /** The idle reaper's alarm (container-idle.ts); these DOs have no other alarm. */
  async alarm(): Promise<void> {
    await this.idle.onAlarm();
  }

  /**
   * Makes the container ready for `access`: starts and sets it up if needed,
   * otherwise re-checks its mounts (and refreshes sync mounts). A running
   * container set up for something else, or whose live mount cannot be
   * repaired, is replaced once.
   */
  async prepare(access: AnalysisAccess, options?: AnalysisPrepareOptions): Promise<void> {
    this.assertAccess(access);
    // A retired generation does nothing: the caller re-sends to the current one.
    await this.placement.assertCurrent();
    await this.idle.touch();
    let prepared = await this.ensureStarted(access);
    if (!prepared.started) {
      try {
        await this.refreshMounts(prepared.epoch, prepared.signal);
      } catch (error) {
        if (isStaleContainerEpochError(error) || this.containerEpoch !== prepared.epoch || prepared.signal.aborted) {
          throw new Error(ANALYSIS_ENVIRONMENT_RESTARTED_MESSAGE, { cause: error });
        }
        recordObservabilityEvent(this.env, {
          event: "analysis_container_restart",
          severity: "warn",
          component: "AnalysisContainer",
          operation: "prepare",
          status: "mount_check_failed",
          ...errorToObservabilityFields(error),
          workspaceId: access.workspaceId,
        });
        if (this.containerEpoch === prepared.epoch) {
          await this.destroy();
        }
        prepared = await this.ensureStarted(access);
      }
    }
    if (this.containerEpoch !== prepared.epoch || prepared.signal.aborted) {
      throw new Error(ANALYSIS_ENVIRONMENT_RESTARTED_MESSAGE);
    }
    if (options?.operationId) {
      this.acquireOperationLease(options.operationId, prepared.epoch, options.leaseTimeoutMs);
    }
  }

  /** Releases an operation lease started by `prepare(access, { operationId })`. */
  async releaseOperation(operationId: string): Promise<void> {
    this.activeOperationLeases.delete(operationId);
  }

  async exec(command: string, options: AnalysisExecOptions): Promise<AnalysisCommandResult> {
    return this.withContainer("exec", () => this.run(command, options), options.timeoutMs);
  }

  async mkdir(path: string): Promise<void> {
    await this.withContainer("mkdir", () => this.requireFiles().mkdir(path, { recursive: true }));
  }

  async writeFile(path: string, content: string | ReadableStream<Uint8Array>): Promise<void> {
    await this.withContainer("writeFile", async () => {
      const files = this.requireFiles();
      const slash = path.lastIndexOf("/");
      if (slash > 0) await files.mkdir(path.slice(0, slash), { recursive: true });
      await files.writeFile(path, content);
    });
  }

  async openFile(path: string): Promise<AnalysisOpenedFile> {
    return this.withContainer("openFile", async () => {
      const files = this.requireFiles();
      const stat = await files.stat(path);
      if (stat.type !== "file") throw new Error(`${path} is not a regular file`);
      const response = await files.readFile(path);
      if (!response.body) throw new Error(`${path} has no body`);
      return { stream: response.body, size: Number(stat.size) };
    });
  }

  async removePaths(paths: string[]): Promise<void> {
    await this.placement.assertCurrent();
    if (paths.length === 0 || !this.ctx.container?.running) return;
    for (const path of paths) {
      if (!/^\/(projects|scratch)\/[^/]/.test(path) || path.includes("\0") || path.split("/").includes("..")) {
        throw new Error(`Refusing to remove ${path}`);
      }
    }
    await this.trackActiveRpc(this.containerEpoch, SETUP_TIMEOUT_MS, () =>
      this.run(`rm -rf -- ${paths.map(shellQuote).join(" ")}`, { cwd: "/", timeoutMs: SETUP_TIMEOUT_MS }),
    );
  }

  async flushMounts(): Promise<void> {
    await this.placement.assertCurrent();
    const container = this.ctx.container;
    if (!container?.running) return;
    const setup = this.current ?? await this.readStoredSetup();
    if (!setup) return;
    const mounts = this.mounts();
    if (mounts.kind === "live") return;
    const epoch = this.containerEpoch;
    const signal = this.epochAbort.signal;
    await this.trackActiveRpc(epoch, SETUP_TIMEOUT_MS, async () => {
      for (const plan of this.mountPlan(setup.access)) {
        if (plan.mount.access !== "read-write" || !setup.mounts.includes(plan.mount.mountPath)) continue;
        this.assertEpoch(epoch, signal);
        await raceAbort(mounts.flush(plan.mount, { signal }), signal);
      }
    });
  }

  /** Stops the container; the next call starts a fresh one (admin reset, a failed setup). */
  async destroy(): Promise<void> {
    try {
      await this.placement.assertCurrent();
    } catch (relocated) {
      // A retired generation: let go of anything left here, then send the
      // caller on to the current one.
      if (this.ctx.container?.running) await this.ctx.container.destroy().catch(() => {});
      throw relocated;
    }
    this.setup = null;
    this.starting = false;
    this.invalidateContainerState("destroy");
    await this.drainActiveRefreshes();
    await this.ctx.storage.delete(SETUP_KEY);
    const container = this.ctx.container;
    if (container?.running) await container.destroy();
  }

  /** Generation 0 only: moves this sandbox to a new DO (sandbox-placement.ts). */
  async rotateSandboxPlacement(request: RotationRequest): Promise<RotationResult> {
    return this.placement.rotate(request);
  }

  // -------------------------------------------------------------------------

  private get container(): Container {
    const container = this.ctx.container;
    if (!container) throw new Error("The analysis container binding is not configured");
    return container;
  }

  private requireFiles(): NonNullable<AnalysisContainerDeps["files"]> {
    if (!this.files) throw new Error("The analysis container binding is not configured");
    return this.files;
  }

  private mounts(): SandboxBucketMounts {
    this.mountsImpl ??= createSandboxBucketMounts({
      container: this.container,
      files: this.requireFiles(),
      gateway: () => {
        const gateway = (this.ctx.exports as unknown as { S3Gateway?: S3GatewayBinding }).S3Gateway;
        if (!gateway) throw new Error("The Worker must export S3Gateway for R2 bucket mounts");
        return gateway;
      },
      env: this.env,
    });
    return this.mountsImpl;
  }

  /** The container's tenant is its name: refuse access that does not match it. */
  private assertAccess(access: AnalysisAccess): void {
    const name = this.ctx.id.name;
    if (!access.workspaceId || (access.mode === "agent" && !access.orgId)) {
      throw new Error("Analysis access requires a workspace (and, for the agent, an org)");
    }
    if (access.mode === "app") {
      if (access.appId !== undefined && access.appId.trim().length === 0) {
        throw new Error("Analysis app access appId must not be empty");
      }
      if (access.allowedR2Buckets !== undefined) {
        for (const bucket of access.allowedR2Buckets) {
          if (typeof bucket !== "string" || !isValidAppR2BucketName(bucket)) {
            throw new Error(`Invalid app R2 bucket name: ${String(bucket)}`);
          }
        }
        if (access.allowedR2Buckets.length > 0 && !access.appId) {
          throw new Error("Analysis app access requires appId whenever allowedR2Buckets is non-empty");
        }
      }
    }
    if (name !== undefined && parseSandboxGenerationName(name).base !== analysisContainerName(access)) {
      throw new Error(`Analysis container ${name} cannot serve ${access.mode} access for workspace ${access.workspaceId}`);
    }
  }

  /**
   * Runs `operation` against the prepared container. A failure that leaves the
   * container stopped (out of memory, killed) becomes the user-facing restart
   * message; the next prepare() starts a new container.
   */
  private async withContainer<T>(operation: string, run: () => Promise<T>, timeoutMs?: number): Promise<T> {
    await this.placement.assertCurrent();
    // Only prepare() starts a container: one that stopped since took the run's
    // materialized files with it, so the run cannot simply carry on.
    if (!this.ctx.container?.running) {
      throw this.stopped(operation, new Error("The analysis container is not running; call prepare() first"));
    }
    const epoch = this.containerEpoch;
    try {
      return await this.trackActiveRpc(epoch, timeoutMs, () => this.idle.track(timeoutMs, run));
    } catch (error) {
      if (this.ctx.container?.running || SandboxFileError.is(error)) throw error;
      throw this.stopped(operation, error);
    }
  }

  private stopped(operation: string, cause: unknown): Error {
    this.setup = null;
    this.invalidateContainerState("container stopped");
    recordObservabilityEvent(this.env, {
      event: "analysis_container_stopped",
      severity: "error",
      component: "AnalysisContainer",
      operation,
      status: "failed",
      ...errorToObservabilityFields(cause),
      workspaceId: this.workspaceId,
    });
    return new Error(ANALYSIS_ENVIRONMENT_RESTARTED_MESSAGE, { cause });
  }

  private advanceContainerEpoch(reason: string): number {
    this.containerEpoch += 1;
    const previous = this.epochAbort;
    this.epochAbort = new AbortController();
    previous.abort(new StaleContainerEpochError(reason));
    return this.containerEpoch;
  }

  private invalidateContainerState(reason: string): void {
    this.advanceContainerEpoch(reason);
    this.current = null;
    this.activeOperationLeases.clear();
  }

  private assertEpoch(epoch: number, signal?: AbortSignal): void {
    if (this.containerEpoch !== epoch) {
      throw new StaleContainerEpochError("container epoch changed");
    }
    if (signal?.aborted) {
      throw abortReason(signal);
    }
  }

  private async drainActiveRefreshes(): Promise<void> {
    if (this.activeRefreshes.size === 0) return;
    await Promise.allSettled(Array.from(this.activeRefreshes));
  }

  private operationDeadline(timeoutMs?: number): number {
    const bound = Number.isFinite(timeoutMs) && (timeoutMs as number) > 0
      ? (timeoutMs as number)
      : CONTAINER_IDLE_DEFAULT_OPERATION_MS;
    return this.now() + bound + CONTAINER_IDLE_REAPER_GRACE_MS;
  }

  private async trackActiveRpc<T>(epoch: number, timeoutMs: number | undefined, run: () => Promise<T>): Promise<T> {
    const id = ++this.activeRpcSequence;
    this.activeRpcs.set(id, { epoch, deadline: this.operationDeadline(timeoutMs) });
    try {
      return await run();
    } finally {
      this.activeRpcs.delete(id);
    }
  }

  private acquireOperationLease(operationId: string, epoch: number, leaseTimeoutMs?: number): void {
    this.activeOperationLeases.set(operationId, {
      epoch,
      deadline: this.operationDeadline(leaseTimeoutMs),
    });
  }

  /**
   * True while any in-flight container RPC or caller operation lease for the
   * current container epoch is still within its execution deadline.
   */
  private hasActiveOperations(epoch = this.containerEpoch): boolean {
    const now = this.now();
    let active = false;
    for (const [id, op] of this.activeRpcs) {
      if (op.epoch !== epoch || op.deadline <= now) {
        if (op.deadline <= now) this.activeRpcs.delete(id);
        continue;
      }
      active = true;
    }
    for (const [id, op] of this.activeOperationLeases) {
      if (op.epoch !== epoch || op.deadline <= now) {
        this.activeOperationLeases.delete(id);
        continue;
      }
      active = true;
    }
    return active;
  }

  /**
   * Starts and sets up the container unless it already serves `access`. True
   * when this call started one. Concurrent callers share one setup, including
   * its retry: while a start is in flight (`starting`), callers join it even
   * when the container is momentarily stopped between attempts.
   */
  private async ensureStarted(access: AnalysisAccess): Promise<PreparedEpoch> {
    while (this.setup !== null && (this.starting || this.container.running)) {
      const inFlight = this.setup;
      await inFlight;
      // Another caller already replaced the setup while we awaited: join it.
      if (this.setup !== inFlight) continue;
      if (this.current && this.canReuseStoredSetup(this.current, access)) {
        return { started: false, epoch: this.containerEpoch, signal: this.epochAbort.signal };
      }
      break;
    }
    let result: PreparedEpoch | null = null;
    this.starting = true;
    const setup: Promise<void> = this.startContainer(access).then(
      (prepared) => {
        result = prepared;
        if (this.setup === setup) this.starting = false;
      },
      (error: unknown) => {
        if (this.setup === setup) {
          this.setup = null;
          this.starting = false;
        }
        throw error;
      },
    );
    this.setup = setup;
    await setup;
    return result ?? { started: false, epoch: this.containerEpoch, signal: this.epochAbort.signal };
  }

  /**
   * Starts the container if needed and sets it up. Every step after start()
   * is safe to repeat: a deploy can restart the DO mid-setup, and the setup is
   * recorded only once complete, so a container with an unknown or partial
   * setup is replaced.
   */
  private async startContainer(access: AnalysisAccess): Promise<PreparedEpoch> {
    const container = this.container;
    const image = container.images[ANALYSIS_IMAGE];
    if (!image) {
      throw new ContainerStartFailedError({
        label: ANALYSIS_ENVIRONMENT_LABEL,
        attempts: 0,
        waitedMs: 0,
        permanent: true,
        cause: new Error(`no such image: ${ANALYSIS_IMAGE} is missing from the container images`),
      });
    }

    if (container.running) {
      // A deploy never replaces a running container: the first call on a new DO
      // instance moves it to the current image. A container this instance
      // cannot vouch for (setup unknown, incomplete, changed mount plan,
      // cooldown-due live optional mount retry, or for other access) is
      // replaced too, because live intercepts cannot be changed in place.
      const [info, stored] = await Promise.all([container.inspect(), this.readStoredSetup()]);
      const stale = info !== null && info.image !== "" && info.image !== image;
      if (!stale && stored && this.canReuseStoredSetup(stored, access)) {
        const epoch = this.containerEpoch;
        const signal = this.epochAbort.signal;
        this.current = stored;
        await container.setInactivityTimeout(ANALYSIS_IDLE_TIMEOUT_MS);
        return { started: false, epoch, signal };
      }
      if (!stale && stored && this.matchesRequiredSetup(stored, access) && this.optionalMountRetryDue(stored)) {
        recordObservabilityEvent(this.env, {
          event: "analysis_container_restart",
          severity: "warn",
          component: "AnalysisContainer",
          operation: "prepare",
          status: "optional_mount_retry",
          workspaceId: access.workspaceId,
        });
      }
      this.invalidateContainerState("container replaced");
      await this.drainActiveRefreshes();
      await this.ctx.storage.delete(SETUP_KEY);
      await container.destroy();
    }

    // Start through setup runs under ANALYSIS_START_POLICY: a stuck or failed
    // attempt is destroyed and retried once (container-start.ts). An abandoned
    // attempt can still be awaiting a container call when the retry starts, so
    // every step re-checks its signal and only the live attempt records setup.
    const freshImage = (await this.ctx.storage.get<string>(LAST_STARTED_IMAGE_KEY)) !== image;
    const startedAt = Date.now();
    let startedEpoch = this.containerEpoch;
    let startedSignal = this.epochAbort.signal;
    try {
      // Two whole failed starts in a row move the sandbox to a new DO.
      await this.placement.trackStart(() => startWithRetry({
        policy: ANALYSIS_START_POLICY,
        label: ANALYSIS_ENVIRONMENT_LABEL,
        freshImage,
        attempt: async (signal) => {
          const attemptEpoch = this.advanceContainerEpoch("starting container");
          const attemptEpochSignal = this.epochAbort.signal;
          const combined = combineSignals(signal, attemptEpochSignal);
          try {
            const attemptSignal = combined.signal;
            container.start({
              image,
              instance: ANALYSIS_INSTANCE_TYPE,
              enableInternet: false,
            });
            await container.setInactivityTimeout(ANALYSIS_IDLE_TIMEOUT_MS);
            this.assertEpoch(attemptEpoch, attemptSignal);
            const { mounts, failedOptionalMounts } = await this.mountAll(access, attemptEpoch, attemptSignal);
            this.assertEpoch(attemptEpoch, attemptSignal);
            await this.registerEgress(access);
            this.assertEpoch(attemptEpoch, attemptSignal);
            await this.trustInterceptCa(attemptSignal);
            this.assertEpoch(attemptEpoch, attemptSignal);
            const setup: StoredSetup = {
              access: normalizeAccess(access),
              mounts,
              ...(failedOptionalMounts.length > 0
                ? { failedOptionalMounts, failedOptionalMountsAt: this.now() }
                : {}),
            };
            await this.ctx.storage.put(SETUP_KEY, setup);
            this.assertEpoch(attemptEpoch, attemptSignal);
            this.current = setup;
            startedEpoch = attemptEpoch;
            startedSignal = attemptEpochSignal;
          } finally {
            combined.dispose();
          }
        },
        reset: async () => {
          this.invalidateContainerState("start attempt reset");
          await this.ctx.storage.delete(SETUP_KEY);
          if (container.running) await container.destroy();
        },
        onEvent: (event) =>
          recordContainerStartEvent(this.env, event, {
            component: "AnalysisContainer",
            workspaceId: access.workspaceId,
          }),
      }), async () => {
        this.invalidateContainerState("start failed");
        await this.ctx.storage.delete(SETUP_KEY);
        if (container.running) await container.destroy();
      });
    } catch (error) {
      recordObservabilityEvent(this.env, {
        event: "analysis_container_start",
        severity: "error",
        component: "AnalysisContainer",
        operation: "startContainer",
        status: "failed",
        durationMs: Date.now() - startedAt,
        ...errorToObservabilityFields(error),
        workspaceId: access.workspaceId,
      });
      throw error;
    }
    await this.ctx.storage.put(LAST_STARTED_IMAGE_KEY, image);
    recordObservabilityEvent(this.env, {
      event: "analysis_container_start",
      severity: "info",
      component: "AnalysisContainer",
      operation: "startContainer",
      status: access.mode,
      durationMs: Date.now() - startedAt,
      workspaceId: access.workspaceId,
    });
    return { started: true, epoch: startedEpoch, signal: startedSignal };
  }

  /** The R2 prefixes `access` gets, in mount order. */
  private mountPlan(access: AnalysisAccess): MountPlan[] {
    const plan: MountPlan[] = [];
    if (this.env.WAREHOUSE_EXPORT_BUCKET) {
      const prefix = warehouseWorkspacePrefix(access.workspaceId);
      // At `/<prefix>`, so an export at R2 key `<prefix>/x` reads at
      // `/<prefix>/x`: the warehouse's `'/' + r2_key` contract.
      plan.push({
        mount: { binding: "WAREHOUSE_EXPORT_BUCKET", keyPrefix: prefix, mountPath: `/${prefix}`, access: "read-only" },
        required: true,
      });
    }
    if (access.mode === "app" && this.env.R2_BUCKET) {
      // Deployed-app virtual R2 buckets write under `user-data/<ws>/<bucket>/<key>`.
      // Mount ONLY the buckets explicitly bound to this app, each at
      // `/r2/<bucket>` (read-only), so an app can never read another app's
      // buckets. When `allowedR2Buckets` is empty/absent, mount nothing under
      // `/r2`. Optional so a missing R2_BUCKET_NAME or transient mount error
      // does not break export-only warehouse runs.
      for (const bucketName of normalizeAllowedR2Buckets(access.allowedR2Buckets)) {
        plan.push({
          mount: {
            binding: "R2_BUCKET",
            keyPrefix: appR2BucketPrefix(access.workspaceId, bucketName),
            mountPath: `${ANALYSIS_APP_R2_MOUNT_PATH}/${bucketName}`,
            access: "read-only",
          },
          required: false,
        });
      }
    }
    if (access.mode === "agent" && this.env.R2_BUCKET) {
      const workspacePrefix = getWorkspaceR2Prefix(access.orgId, access.workspaceId);
      plan.push({
        mount: {
          binding: "R2_BUCKET",
          keyPrefix: `${workspacePrefix}/user-uploads`,
          mountPath: ANALYSIS_UPLOADS_MOUNT_PATH,
          access: "read-only",
        },
        required: true,
      });
      // Optional: losing it costs a run its file-delivery path, while failing
      // the setup would take notebook and code execution down entirely.
      plan.push({
        mount: {
          binding: "R2_BUCKET",
          keyPrefix: `${workspacePrefix}/user-outputs`,
          mountPath: ANALYSIS_OUTPUTS_MOUNT_PATH,
          access: "read-write",
        },
        required: false,
      });
    }
    return plan;
  }

  private async mountAll(
    access: AnalysisAccess,
    epoch: number,
    signal: AbortSignal,
  ): Promise<{
    mounts: string[];
    failedOptionalMounts: string[];
  }> {
    const mounts = this.mounts();
    const mounted: string[] = [];
    const failedOptionalMounts: string[] = [];
    for (const { mount, required } of this.mountPlan(access)) {
      this.assertEpoch(epoch, signal);
      try {
        await raceAbort(mounts.mount(mount, { signal }), signal);
        this.assertEpoch(epoch, signal);
        mounted.push(mount.mountPath);
      } catch (error) {
        if (isStaleContainerEpochError(error) || this.containerEpoch !== epoch || signal.aborted) {
          throw error;
        }
        if (required) throw error;
        failedOptionalMounts.push(mount.mountPath);
        console.error(`[AnalysisContainer] ${mount.mountPath} mount failed`, error);
        recordObservabilityEvent(this.env, {
          event: "analysis_mount_failed",
          severity: "error",
          component: "AnalysisContainer",
          operation: "mount",
          path: mount.mountPath,
          ...errorToObservabilityFields(error),
          workspaceId: access.workspaceId,
        });
      }
    }
    return { mounts: mounted, failedOptionalMounts };
  }

  /**
   * Re-checks the mounts of a running container: a live mount is reused, or
   * repaired, and a repair after the catch-all intercept fails (the caller then
   * replaces the container); a sync mount copies what changed in R2 and retries
   * any previously failed optional mounts once their cooldown elapses.
   *
   * Every filesystem copy and setup-metadata write is fenced by `epoch` +
   * `signal` so a stale refresh can never copy revoked files into a replacement
   * container or overwrite its setup metadata.
   */
  private async refreshMounts(epoch: number, signal: AbortSignal): Promise<void> {
    this.assertEpoch(epoch, signal);
    const setup = this.current;
    if (!setup) return;
    const run = this.trackActiveRpc(epoch, SETUP_TIMEOUT_MS, async () => {
      const mounts = this.mounts();
      const plan = this.mountPlan(setup.access);
      for (const { mount } of plan) {
        if (!setup.mounts.includes(mount.mountPath)) continue;
        this.assertEpoch(epoch, signal);
        await raceAbort(mounts.mount(mount, { signal }), signal);
        this.assertEpoch(epoch, signal);
      }
      if (mounts.kind !== "sync" || !this.optionalMountRetryDue(setup)) return;

      const failedSet = new Set(setup.failedOptionalMounts ?? []);
      const nextMounts = [...setup.mounts];
      const stillFailed: string[] = [];
      for (const { mount, required } of plan) {
        if (required || !failedSet.has(mount.mountPath)) continue;
        this.assertEpoch(epoch, signal);
        try {
          await raceAbort(mounts.mount(mount, { signal }), signal);
          this.assertEpoch(epoch, signal);
          if (!nextMounts.includes(mount.mountPath)) nextMounts.push(mount.mountPath);
        } catch (error) {
          if (isStaleContainerEpochError(error) || this.containerEpoch !== epoch || signal.aborted) {
            throw error;
          }
          stillFailed.push(mount.mountPath);
          console.error(`[AnalysisContainer] ${mount.mountPath} mount retry failed`, error);
          recordObservabilityEvent(this.env, {
            event: "analysis_mount_failed",
            severity: "error",
            component: "AnalysisContainer",
            operation: "mount_retry",
            path: mount.mountPath,
            ...errorToObservabilityFields(error),
            workspaceId: setup.access.workspaceId,
          });
        }
      }
      this.assertEpoch(epoch, signal);
      const currentSetup = this.current;
      if (!currentSetup) return;
      const mergedMounts = Array.from(new Set([...currentSetup.mounts, ...nextMounts]));
      const mergedStillFailed = stillFailed.filter((path) => !mergedMounts.includes(path));
      const updated: StoredSetup = {
        access: setup.access,
        mounts: mergedMounts,
        ...(mergedStillFailed.length > 0
          ? { failedOptionalMounts: mergedStillFailed, failedOptionalMountsAt: this.now() }
          : {}),
      };
      await this.ctx.storage.put(SETUP_KEY, updated);
      this.assertEpoch(epoch, signal);
      this.current = updated;
    });
    this.activeRefreshes.add(run);
    try {
      await run;
    } finally {
      this.activeRefreshes.delete(run);
    }
  }

  /**
   * Security and required-mount invariants for reusing a running container.
   * Never deferred by active operations.
   */
  private matchesRequiredSetup(stored: StoredSetup, access: AnalysisAccess): boolean {
    if (!sameAccess(stored.access, access)) return false;

    const plan = this.mountPlan(access);
    const plannedPaths = new Set(plan.map((item) => item.mount.mountPath));
    const mountedPaths = new Set(stored.mounts);
    const failedOptionalPaths = new Set(stored.failedOptionalMounts ?? []);

    // Never reuse a container with mounts outside the current plan (for example
    // a revoked R2 bucket or a pre-isolation workspace-wide `/r2` mount).
    for (const mounted of mountedPaths) {
      if (!plannedPaths.has(mounted)) return false;
    }

    // Every required mount must actually be mounted.
    for (const item of plan) {
      if (item.required && !mountedPaths.has(item.mount.mountPath)) return false;
    }

    // Every planned per-bucket `/r2/<bucket>` mount must either be mounted or
    // tracked in `failedOptionalMounts`; otherwise recycle once to pick it up.
    for (const item of plan) {
      const path = item.mount.mountPath;
      if (!item.required && path.startsWith(`${ANALYSIS_APP_R2_MOUNT_PATH}/`)) {
        if (!mountedPaths.has(path) && !failedOptionalPaths.has(path)) return false;
      }
    }

    return true;
  }

  private canReuseStoredSetup(stored: StoredSetup, access: AnalysisAccess): boolean {
    if (!this.matchesRequiredSetup(stored, access)) return false;

    // Live S3 mounts register per-host intercepts before the catch-all egress
    // intercept, so retrying a failed optional mount after cooldown requires a
    // fresh container start. Sync mounts retry in-place during refreshMounts().
    // Defer cooldown-only replacement while healthy analysis operations are in
    // flight; security/access/required-mount mismatches above are never deferred.
    if (this.optionalMountRetryDue(stored) && this.mounts().kind === "live") {
      return this.hasActiveOperations();
    }

    return true;
  }

  private optionalMountRetryDue(stored: StoredSetup): boolean {
    const failed = stored.failedOptionalMounts;
    if (!failed || failed.length === 0) return false;
    const plannedPaths = new Set(this.mountPlan(stored.access).map((item) => item.mount.mountPath));
    if (!failed.some((path) => plannedPaths.has(path))) return false;
    const failedAt = stored.failedOptionalMountsAt ?? 0;
    return this.now() - failedAt >= OPTIONAL_MOUNT_RETRY_COOLDOWN_MS;
  }

  private async registerEgress(access: AnalysisAccess): Promise<void> {
    const container = this.container;
    const exports = this.ctx.exports as unknown as {
      AnalysisEgress: (options: { props: AnalysisEgressProps }) => Fetcher;
      AnalysisConnectionsGateway: (options: { props: AnalysisConnectionsParams }) => Fetcher;
    };
    if (access.mode === "agent") {
      await container.interceptOutboundHttp(
        ANALYSIS_CONNECTIONS_HOST,
        exports.AnalysisConnectionsGateway({
          props: { orgId: access.orgId, workspaceId: access.workspaceId },
        }),
      );
    }
    // Registered last: it takes every hostname not intercepted above.
    const egress = exports.AnalysisEgress({ props: { allowPypi: access.mode === "agent" } });
    await container.interceptAllOutboundHttp(egress);
    await container.interceptOutboundHttps("*", egress);
  }

  private async trustInterceptCa(signal?: AbortSignal): Promise<void> {
    const child = await this.container.exec(TRUST_INTERCEPT_CA, { cwd: "/", env: { LANG: "C.UTF-8" }, signal });
    const output = await child.output();
    if (output.exitCode !== 0) {
      const stderr = new TextDecoder().decode(output.stderr).trim();
      throw new Error(`The container did not trust the intercept CA (exit ${output.exitCode})${stderr ? `: ${stderr.slice(0, 500)}` : ""}`);
    }
  }

  /**
   * `bash -c command` under GNU `timeout`, which signals the whole process
   * group (SIGTERM, then SIGKILL after 5s).
   */
  private async run(command: string, options: AnalysisExecOptions): Promise<AnalysisCommandResult> {
    const timeoutMs = Math.max(1, Math.ceil(options.timeoutMs));
    const argv = [
      "timeout", `--kill-after=${KILL_AFTER_SECONDS}`, `${timeoutMs / 1000}s`,
      "bash", "-c", command,
    ];
    const startedAt = Date.now();
    const child = await this.container.exec(argv, {
      cwd: options.cwd,
      env: { ...ANALYSIS_BASE_ENV, ...options.env },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      readTail(child.stdout, ANALYSIS_OUTPUT_CAP_BYTES),
      readTail(child.stderr, ANALYSIS_OUTPUT_CAP_BYTES),
      child.exitCode,
    ]);
    // Exit 124 alone could be the command's own `timeout`; the elapsed time is
    // what says it was ours.
    const timedOut = exitCode === SANDBOX_EXEC_TIMEOUT_EXIT_CODE && Date.now() - startedAt >= timeoutMs;
    return { exitCode, stdout, stderr, timedOut };
  }

  private async readStoredSetup(): Promise<StoredSetup | null> {
    return (await this.ctx.storage.get<StoredSetup>(SETUP_KEY)) ?? null;
  }

  /** The workspace this container serves (`<ws>`, `app-<ws>`, or `app-<ws>:<appId>:app`, plus `-g<N>`), for telemetry. */
  private get workspaceId(): string | null {
    if (this.current) return this.current.access.workspaceId;
    const name = this.ctx.id.name;
    if (!name) return null;
    const base = parseSandboxGenerationName(name).base;
    if (!base.startsWith("app-")) return base;
    const rest = base.slice("app-".length);
    const sep = rest.indexOf(":");
    if (sep === -1) return rest;
    try {
      return decodeURIComponent(rest.slice(0, sep));
    } catch {
      return rest.slice(0, sep);
    }
  }
}

function normalizeAllowedR2Buckets(buckets: readonly string[] | undefined): string[] {
  if (!buckets || buckets.length === 0) return [];
  return Array.from(new Set(buckets)).sort();
}

function normalizeAccess(access: AnalysisAccess): AnalysisAccess {
  if (access.mode === "agent") return access;
  const buckets = normalizeAllowedR2Buckets(access.allowedR2Buckets);
  return {
    mode: "app",
    workspaceId: access.workspaceId,
    ...(access.appId ? { appId: access.appId } : {}),
    ...(buckets.length > 0 ? { allowedR2Buckets: buckets } : {}),
  };
}

function sameAccess(a: AnalysisAccess, b: AnalysisAccess): boolean {
  if (a.mode !== b.mode || a.workspaceId !== b.workspaceId) return false;
  if (a.mode === "agent") return b.mode === "agent" && a.orgId === b.orgId;
  if (b.mode !== "app") return false;
  if ((a.appId ?? "") !== (b.appId ?? "")) return false;
  const bucketsA = normalizeAllowedR2Buckets(a.allowedR2Buckets);
  const bucketsB = normalizeAllowedR2Buckets(b.allowedR2Buckets);
  return bucketsA.length === bucketsB.length && bucketsA.every((bucket, index) => bucket === bucketsB[index]);
}

/** Decodes a stream, keeping at most its last `cap` bytes. */
async function readTail(stream: ReadableStream<Uint8Array> | null | undefined, cap: number): Promise<string> {
  if (!stream) return "";
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let dropped = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    chunks.push(chunk);
    kept += chunk.byteLength;
    while (kept > cap && chunks.length > 0) {
      const excess = kept - cap;
      const first = chunks[0];
      if (first.byteLength <= excess) {
        chunks.shift();
        kept -= first.byteLength;
        dropped += first.byteLength;
      } else {
        chunks[0] = first.subarray(excess);
        kept -= excess;
        dropped += excess;
      }
    }
  }
  const bytes = new Uint8Array(kept);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  return dropped > 0 ? `[... ${dropped} earlier bytes truncated ...]\n${text}` : text;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function combineSignals(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const abortFrom = (source: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(abortReason(source));
    }
  };
  if (a.aborted) {
    abortFrom(a);
    return { signal: controller.signal, dispose: () => {} };
  }
  if (b.aborted) {
    abortFrom(b);
    return { signal: controller.signal, dispose: () => {} };
  }
  const onA = () => abortFrom(a);
  const onB = () => abortFrom(b);
  a.addEventListener("abort", onA, { once: true });
  b.addEventListener("abort", onB, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      a.removeEventListener("abort", onA);
      b.removeEventListener("abort", onB);
    },
  };
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => {});
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

// ---------------------------------------------------------------------------
// Outbound entrypoints (reached through ctx.exports; exported from index.ts)
// ---------------------------------------------------------------------------

export interface AnalysisEgressProps {
  allowPypi: boolean;
}

/** What the catch-all does with a request: forward it, or refuse it. */
export function analysisEgressAllows(url: URL, props: AnalysisEgressProps | undefined): boolean {
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  return props?.allowPypi === true && url.protocol === "https:" && ANALYSIS_PYPI_HOSTS.includes(host);
}

/**
 * Every HTTP and HTTPS request the container makes that no hostname intercept
 * took. PyPI over HTTPS is forwarded for the agent container; everything else
 * gets the 520 that 0.12's egress proxy returned for a disallowed origin.
 */
export class AnalysisEgress extends WorkerEntrypoint<Env, AnalysisEgressProps> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (!analysisEgressAllows(url, this.ctx.props)) {
      return new Response(`Outbound access to ${url.hostname} is not allowed from the analysis sandbox\n`, {
        status: 520,
      });
    }
    // The container follows redirects itself, so each hop comes back through
    // this check instead of the Worker following one to any host.
    return fetch(new Request(request, { redirect: "manual" }));
  }
}

/** Workspace/org scope the connections gateway serves, fixed when the container starts. */
export interface AnalysisConnectionsParams {
  orgId: string;
  workspaceId: string;
}

/**
 * `http://connections.internal/` from inside an agent container. Identity
 * comes only from the props set DO-side at registration, never from the
 * request.
 */
export class AnalysisConnectionsGateway extends WorkerEntrypoint<Env, AnalysisConnectionsParams> {
  override async fetch(request: Request): Promise<Response> {
    const { orgId, workspaceId } = this.ctx.props ?? ({} as Partial<AnalysisConnectionsParams>);
    if (!orgId || !workspaceId) {
      // Registered without a scope: fail closed rather than guess a tenant.
      return Response.json(
        { ok: false, error: { message: "connections scope not configured for this container" } },
        { status: 401 },
      );
    }
    return handleAuthenticatedConnectionsRpc(request, this.env, { orgId, workspaceId });
  }
}
