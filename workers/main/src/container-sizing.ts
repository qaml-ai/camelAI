/**
 * Cloudflare container right-sizing.
 *
 * Memory and disk are billed on *provisioned* resources for every second a
 * container is awake; CPU is active-usage only. Prefer the smallest instance
 * type that fits the workload, and sleep bursty sandboxes quickly.
 *
 * Instance types (Cloudflare predefined):
 *   lite        1/16 vCPU · 256 MiB · 2 GB
 *   basic       1/4  vCPU · 1 GiB   · 4 GB
 *   standard-1  1/2  vCPU · 4 GiB   · 8 GB
 *   standard-2  1    vCPU · 6 GiB   · 12 GB
 *   standard-3  2    vCPU · 8 GiB   · 16 GB
 *   standard-4  4    vCPU · 12 GiB  · 20 GB
 *
 * With `durable_object` scheduling, Wrangler declares the images. Each DO
 * passes a preset or custom resources as `instance` to `container.start()`.
 * The image must fit the disk of the selected instance.
 *
 * Cloudflare allows custom sizes up to 8 vCPU, 24 GiB of memory and 40 GB
 * of disk without a limit increase. These are reference values only.
 * https://developers.cloudflare.com/containers/platform/limits/
 */
export const CLOUDFLARE_DEFAULT_INSTANCE_LIMITS = {
  vcpu: 8,
  memoryMib: 24 * 1024,
  diskMb: 40 * 1000,
} as const satisfies ContainerStartResources;

/**
 * Per-workspace `bun install && bun run build` with a prewarmed bun cache.
 * standard-3 (2 vCPU) keeps Vite/esbuild parallelism without standard-4 memory.
 */
export const PROJECT_BUILD_INSTANCE_TYPE = "standard-3";

/** Most notebook and DuckDB workloads over mounted Parquet fit in 8 GiB. */
export const ANALYSIS_INSTANCE_TYPE = "standard-3";

/** Trusted node SQL/export runner; no user code, bounded result buffers. */
export const DB_QUERY_INSTANCE_TYPE = "standard-1";

/**
 * Idle window for the build container (ProjectBuildContainer applies it with
 * `setInactivityTimeout()`). Builds finish in seconds; no reason to bill 10m of
 * idle memory/disk.
 */
export const PROJECT_BUILD_IDLE_TIMEOUT_MS = 2 * 60_000;

/**
 * How long a FINISHED build keeps the container warm for the session that made
 * it.
 *
 * The 2m idle window is right for a workspace that built once and left, but it
 * reaped the container mid-session between two deploys, and the next deploy then
 * paid a 30-120s cold boot (see project-build-readiness.ts). The touch happens
 * when a build completes, so the window is a post-build tail; each new build
 * extends it, and once it lapses the normal 2m sleep applies again.
 *
 * Sized against the observed mid-session gap that caused the incident (~6 min
 * between two deploys), not against a workday: the container is a standard-3
 * billing provisioned memory/disk for every awake second, and every warm
 * instance counts toward the account's concurrent container limits (the
 * durable_object policy has no per-application `max_instances`). Raising this
 * multiplies concurrent live instances.
 */
export const PROJECT_BUILD_ACTIVE_SESSION_WINDOW_MS = 10 * 60_000;

/** Upper bound on a requested warm window, so a bad caller can't pin a container. */
export const PROJECT_BUILD_ACTIVE_SESSION_MAX_WINDOW_MS = 30 * 60_000;

/**
 * How long the analysis container (AnalysisContainer) stays up after its last
 * request: 5m keeps interactive notebooks warm without the 0.x SDK's 10m
 * default idle burn. Applied with `setInactivityTimeout()`.
 */
export const ANALYSIS_IDLE_TIMEOUT_MS = 5 * 60_000;

/**
 * Single-shot queries/exports; sleep promptly when the workspace goes quiet.
 * Applied to the native-container db-query container (DbQueryContainer) via
 * `setInactivityTimeout()`.
 */
export const DB_QUERY_IDLE_TIMEOUT_MS = 2 * 60_000;
