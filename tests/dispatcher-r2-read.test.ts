import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { retryDynamicR2Read } from "../workers/dispatcher/src/dynamic/r2-read";

const options = { operation: "bundle" } as const;

describe("retryDynamicR2Read", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    new Error("get: We encountered an internal error. Please try again. (10001)"),
    new Error("get: The service is temporarily unavailable. (10043)"),
    Object.assign(new Error("Service unavailable"), { status: 503 }),
    new Error("Network connection lost."),
  ])("recovers after a transient failure (%s)", async (error) => {
    const object = {};
    const read = vi.fn<() => Promise<object>>().mockRejectedValueOnce(error).mockResolvedValue(object);
    const assertion = expect(retryDynamicR2Read(read, options)).resolves.toBe(object);

    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();

    await assertion;
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("stops after two retries and rejects with the original error", async () => {
    const original = new Error("get: We encountered an internal error. Please try again. Sensitive detail (10001)");
    const read = vi.fn<() => Promise<object>>()
      .mockRejectedValueOnce(original)
      .mockRejectedValue(new Error("Network connection lost."));
    const startedAt = Date.now();
    const assertion = expect(retryDynamicR2Read(read, options)).rejects.toBe(original);
    await vi.runAllTimersAsync();
    await assertion;

    expect(read).toHaveBeenCalledTimes(3);
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(console.warn).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenNthCalledWith(1, expect.objectContaining({
      event: "dynamic_r2_read_retry", operation: "bundle", attempt: 2,
    }));
    expect(console.warn).toHaveBeenNthCalledWith(2, expect.objectContaining({
      event: "dynamic_r2_read_retry", operation: "bundle", attempt: 3,
    }));
    expect(console.error).toHaveBeenCalledWith(expect.objectContaining({
      event: "dynamic_r2_read_failed", operation: "bundle", attempt: 3,
    }));
    expect(JSON.stringify([...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.error).mock.calls]))
      .not.toContain("Sensitive detail");
  });

  it("enforces the 500ms retry deadline and cancels a bundle body returned after it", async () => {
    const original = new Error("get: We encountered an internal error. Please try again. (10001)");
    const initialRead = Promise.withResolvers<{ body: ReadableStream }>();
    const retry = Promise.withResolvers<{ body: ReadableStream }>();
    const read = vi.fn<() => Promise<{ body: ReadableStream }>>()
      .mockReturnValueOnce(initialRead.promise)
      .mockReturnValue(retry.promise);
    const rejected = vi.fn();
    const result = retryDynamicR2Read(read, options).catch(rejected);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(rejected).not.toHaveBeenCalled();
    initialRead.reject(original);
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(499);
    expect(read).toHaveBeenCalledTimes(2);
    expect(rejected).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(rejected).toHaveBeenCalledExactlyOnceWith(original);
    await result;

    const cancel = vi.fn();
    retry.resolve({ body: new ReadableStream({ cancel }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([
    new Error("get: The specified key does not exist. (10007)"),
    Object.assign(new Error("Access denied"), { status: 403 }),
    Object.assign(new Error("Internal error (10003)"), { status: 503 }),
    new Error("Invalid object key"),
  ])("surfaces a permanent error on the first attempt (%s)", async (error) => {
    const read = vi.fn<() => Promise<object>>().mockRejectedValue(error);

    const assertion = expect(retryDynamicR2Read(read, options)).rejects.toBe(error);
    await vi.runAllTimersAsync();
    await assertion;
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns a successful null read once", async () => {
    const read = vi.fn<() => Promise<null>>().mockResolvedValue(null);

    await expect(retryDynamicR2Read(read, options)).resolves.toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops during the second backoff when the retry budget runs out", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const original = new Error("get: We encountered an internal error. Please try again. (10001)");
    const retry = Promise.withResolvers<object>();
    const read = vi.fn<() => Promise<object>>()
      .mockRejectedValueOnce(original)
      .mockReturnValueOnce(retry.promise);
    const rejected = vi.fn();
    const result = retryDynamicR2Read(read, options).catch(rejected);

    await vi.advanceTimersByTimeAsync(450);
    expect(read).toHaveBeenCalledTimes(2);
    retry.reject(new Error("Network connection lost."));
    await vi.advanceTimersByTimeAsync(49);
    expect(rejected).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(rejected).toHaveBeenCalledExactlyOnceWith(original);
    expect(read).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
