// Alarm-driven idle reaper for the three sandbox Durable Objects
// (AnalysisContainer, ProjectBuildContainer, DbQueryContainer).
//
// Each DO already calls `ctx.container.setInactivityTimeout()`, which stops the
// container "after its Durable Object becomes inactive". That is the whole
// contract: a Durable Object that never becomes inactive keeps its container
// forever. Prod, Nov 2026: 28 analysis and 14 build containers (standard-3,
// 2 vCPU) had been up for 12 h to 77 days at ~0% CPU — about one and a half
// instances billed around the clock, ~$280/mo — while hundreds of other
// containers per day started and stopped on schedule. Nothing was using the
// stuck ones; their Durable Objects simply never went idle: a command the
// Worker side had abandoned at its client deadline (sandbox-exec-deadline.ts)
// kept its DO-side `await` pending, and a DO with a pending request is not
// inactive. The inactivity timeout never began.
//
// This reaper does not depend on the DO going idle. Every container operation
// records the time (storage, throttled) and arms the DO alarm at
// `lastActivity + idleMs`; alarms are delivered while other requests are
// pending. The alarm destroys the container when nothing has touched it for
// the idle window AND no in-flight operation is still within its own deadline
// (container timeout + grace). An operation past that deadline is wedged, and
// destroying the container is what finally settles it. The native inactivity
// timeout stays as the fast path for the common case.

export const CONTAINER_LAST_ACTIVITY_KEY = "container-last-activity";

/** Slack past an operation's own timeout before the reaper calls it wedged. */
export const CONTAINER_IDLE_REAPER_GRACE_MS = 60_000;

/** Storage writes per touch are coalesced within this window (per-file RPCs come in bursts). */
export const CONTAINER_IDLE_TOUCH_THROTTLE_MS = 5_000;

/** Deadline for an operation whose caller gave no timeout (file RPCs). */
export const CONTAINER_IDLE_DEFAULT_OPERATION_MS = 60_000;

export type ContainerIdleReaperOutcome =
  | { action: "not_running" }
  | { action: "in_flight"; until: number }
  | { action: "waiting"; until: number }
  | { action: "stopped"; reason: "idle" | "wedged"; idleMs: number; inFlight: number };

export interface ContainerIdleReaperOptions {
  storage: Pick<DurableObjectStorage, "get" | "put" | "setAlarm" | "getAlarm">;
  /** `ctx.container`, read at call time. */
  container: () => Pick<Container, "running"> | undefined;
  /** The class's idle window; may depend on stored state (the build warm session). */
  idleMs: () => Promise<number> | number;
  /** Destroys the container and drops the class's in-memory setup state. */
  stop: (reason: "idle" | "wedged") => Promise<void>;
  onStopped?: (outcome: Extract<ContainerIdleReaperOutcome, { action: "stopped" }>) => void;
  now?: () => number;
}

export class ContainerIdleReaper {
  private readonly inFlight = new Map<number, number>();
  private sequence = 0;
  private lastTouchedAt = 0;
  private lastStoredAt = 0;

  constructor(private readonly options: ContainerIdleReaperOptions) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  /**
   * Arm the alarm for a container that is already running when the DO
   * instance starts (a deploy, an eviction): the previous instance's timer is
   * gone (the docs say so) and so is its alarm, if it never set one.
   */
  async ensureArmed(): Promise<void> {
    const container = this.options.container();
    if (!container?.running) return;
    if ((await this.options.storage.getAlarm()) !== null) return;
    const last = (await this.options.storage.get<number>(CONTAINER_LAST_ACTIVITY_KEY)) ?? this.now();
    await this.options.storage.setAlarm(last + (await this.options.idleMs()));
  }

  /** Record activity now and arm the alarm one idle window out. */
  async touch(): Promise<void> {
    const now = this.now();
    this.lastTouchedAt = now;
    if (now - this.lastStoredAt < CONTAINER_IDLE_TOUCH_THROTTLE_MS) return;
    this.lastStoredAt = now;
    await this.options.storage.put(CONTAINER_LAST_ACTIVITY_KEY, now);
    await this.options.storage.setAlarm(now + (await this.options.idleMs()));
  }

  /**
   * Run one container operation under the reaper: touched before and after,
   * and protected from the reaper until `timeoutMs` + grace has passed (a
   * command the container will stop at `timeoutMs` itself).
   */
  async track<T>(timeoutMs: number | undefined, run: () => Promise<T>): Promise<T> {
    const id = ++this.sequence;
    const bound = Number.isFinite(timeoutMs) && (timeoutMs as number) > 0
      ? (timeoutMs as number)
      : CONTAINER_IDLE_DEFAULT_OPERATION_MS;
    this.inFlight.set(id, this.now() + bound + CONTAINER_IDLE_REAPER_GRACE_MS);
    await this.touch();
    try {
      return await run();
    } finally {
      this.inFlight.delete(id);
      // Completion is activity too; a failed touch must not mask the result.
      await this.touch().catch((error: unknown) => {
        console.error("[container-idle] failed to record activity", error);
      });
    }
  }

  /** The DO's alarm handler. */
  async onAlarm(): Promise<ContainerIdleReaperOutcome> {
    const container = this.options.container();
    if (!container?.running) return { action: "not_running" };
    const now = this.now();
    let liveUntil = Number.NEGATIVE_INFINITY;
    for (const deadline of this.inFlight.values()) liveUntil = Math.max(liveUntil, deadline);
    if (liveUntil > now) {
      await this.options.storage.setAlarm(liveUntil);
      return { action: "in_flight", until: liveUntil };
    }
    const stored = (await this.options.storage.get<number>(CONTAINER_LAST_ACTIVITY_KEY)) ?? 0;
    const last = Math.max(stored, this.lastTouchedAt);
    const idleMs = await this.options.idleMs();
    if (last + idleMs > now) {
      await this.options.storage.setAlarm(last + idleMs);
      return { action: "waiting", until: last + idleMs };
    }
    const reason: "idle" | "wedged" = this.inFlight.size > 0 ? "wedged" : "idle";
    const outcome = { action: "stopped" as const, reason, idleMs: now - last, inFlight: this.inFlight.size };
    await this.options.stop(reason);
    this.inFlight.clear();
    this.options.onStopped?.(outcome);
    return outcome;
  }
}
