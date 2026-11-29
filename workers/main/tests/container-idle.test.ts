import { describe, expect, it, vi } from "vitest";

import {
  CONTAINER_IDLE_DEFAULT_OPERATION_MS,
  CONTAINER_IDLE_REAPER_GRACE_MS,
  CONTAINER_IDLE_TOUCH_THROTTLE_MS,
  CONTAINER_LAST_ACTIVITY_KEY,
  ContainerIdleReaper,
} from "../src/container-idle";

const IDLE_MS = 5 * 60_000;

/** Let a `track()` that is still awaiting its opening touch finish that touch. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function harness(options: { running?: boolean; startAt?: number } = {}) {
  let now = options.startAt ?? 1_000_000;
  let running = options.running ?? true;
  let alarmAt: number | null = null;
  const values = new Map<string, unknown>();
  const stopped: string[] = [];
  const storage = {
    get: vi.fn(async (key: string) => values.get(key)),
    put: vi.fn(async (key: string, value: unknown) => {
      values.set(key, value);
    }),
    setAlarm: vi.fn(async (at: number | Date) => {
      alarmAt = typeof at === "number" ? at : at.getTime();
    }),
    getAlarm: vi.fn(async () => alarmAt),
  };
  const reaper = new ContainerIdleReaper({
    storage: storage as unknown as DurableObjectStorage,
    container: () => ({ running }),
    idleMs: () => IDLE_MS,
    stop: async (reason) => {
      stopped.push(reason);
      running = false;
    },
    now: () => now,
  });
  return {
    reaper,
    storage,
    values,
    stopped,
    advance: (ms: number) => {
      now += ms;
    },
    alarmAt: () => alarmAt,
    running: () => running,
  };
}

describe("ContainerIdleReaper", () => {
  it("stops a container nothing has touched for the idle window", async () => {
    const h = harness();
    await h.reaper.track(undefined, async () => "ok");
    expect(h.alarmAt()).toBe(1_000_000 + IDLE_MS);

    h.advance(IDLE_MS - 1);
    await expect(h.reaper.onAlarm()).resolves.toMatchObject({ action: "waiting", until: 1_000_000 + IDLE_MS });
    expect(h.stopped).toEqual([]);

    h.advance(1);
    await expect(h.reaper.onAlarm()).resolves.toMatchObject({ action: "stopped", reason: "idle", inFlight: 0 });
    expect(h.stopped).toEqual(["idle"]);
    expect(h.running()).toBe(false);
    await expect(h.reaper.onAlarm()).resolves.toEqual({ action: "not_running" });
  });

  it("does not stop a container while an operation is within its own deadline, and re-arms for it", async () => {
    const h = harness();
    let finish!: () => void;
    const op = h.reaper.track(30 * 60_000, () => new Promise<void>((resolve) => { finish = resolve; }));
    await settle();
    // Long past the idle window, but the 30-minute build is still allowed to run.
    h.advance(IDLE_MS * 3);
    const deadline = 1_000_000 + 30 * 60_000 + CONTAINER_IDLE_REAPER_GRACE_MS;
    await expect(h.reaper.onAlarm()).resolves.toEqual({ action: "in_flight", until: deadline });
    expect(h.alarmAt()).toBe(deadline);
    expect(h.stopped).toEqual([]);

    finish();
    await op;
    // Completion is activity: the idle window starts again from here.
    expect(h.alarmAt()).toBe(1_000_000 + IDLE_MS * 3 + IDLE_MS);
  });

  it("destroys a wedged container: an operation past its deadline that never settled", async () => {
    const h = harness();
    // The Worker side gave up on this exec at its client deadline; the DO-side
    // await never resolves, so the DO never becomes inactive and the native
    // inactivity timeout never starts. This is the 77-day container.
    const op = h.reaper.track(360_000, () => new Promise<never>(() => {}));
    void op;
    await settle();
    h.advance(360_000 + CONTAINER_IDLE_REAPER_GRACE_MS - 1);
    await expect(h.reaper.onAlarm()).resolves.toMatchObject({ action: "in_flight" });
    h.advance(1);
    await expect(h.reaper.onAlarm()).resolves.toMatchObject({ action: "stopped", reason: "wedged", inFlight: 1 });
    expect(h.stopped).toEqual(["wedged"]);
  });

  it("gives an operation without a timeout the default bound, never less than the idle window", async () => {
    const h = harness();
    void h.reaper.track(undefined, () => new Promise<never>(() => {}));
    await settle();
    h.advance(CONTAINER_IDLE_DEFAULT_OPERATION_MS + CONTAINER_IDLE_REAPER_GRACE_MS + 1);
    // Past the op's bound but inside the idle window since its start: wait.
    await expect(h.reaper.onAlarm()).resolves.toMatchObject({ action: "waiting" });
    h.advance(IDLE_MS);
    await expect(h.reaper.onAlarm()).resolves.toMatchObject({ action: "stopped", reason: "wedged" });
  });

  it("arms the alarm for a container already running when the instance starts", async () => {
    const h = harness();
    h.values.set(CONTAINER_LAST_ACTIVITY_KEY, 900_000);
    await h.reaper.ensureArmed();
    expect(h.alarmAt()).toBe(900_000 + IDLE_MS);
    // An existing alarm is left alone.
    h.values.set(CONTAINER_LAST_ACTIVITY_KEY, 950_000);
    await h.reaper.ensureArmed();
    expect(h.alarmAt()).toBe(900_000 + IDLE_MS);
  });

  it("stops a running container the instance has no record of, one idle window after arming", async () => {
    const h = harness();
    await h.reaper.ensureArmed();
    expect(h.alarmAt()).toBe(1_000_000 + IDLE_MS);
    h.advance(IDLE_MS);
    await expect(h.reaper.onAlarm()).resolves.toMatchObject({ action: "stopped", reason: "idle" });
  });

  it("does nothing for a stopped container", async () => {
    const h = harness({ running: false });
    await h.reaper.ensureArmed();
    expect(h.alarmAt()).toBeNull();
    await expect(h.reaper.onAlarm()).resolves.toEqual({ action: "not_running" });
  });

  it("coalesces storage writes from bursts of operations", async () => {
    const h = harness();
    for (let index = 0; index < 50; index += 1) {
      await h.reaper.track(undefined, async () => index);
      h.advance(10);
    }
    expect(h.storage.put).toHaveBeenCalledTimes(1);
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
    h.advance(CONTAINER_IDLE_TOUCH_THROTTLE_MS);
    await h.reaper.track(undefined, async () => "later");
    expect(h.storage.put).toHaveBeenCalledTimes(2);
    // The alarm reads the in-memory touch too, so throttling never reaps early.
    h.advance(IDLE_MS - 1_000);
    await expect(h.reaper.onAlarm()).resolves.toMatchObject({ action: "waiting" });
  });
});
