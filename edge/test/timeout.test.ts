import { afterEach, describe, expect, it, vi } from "vitest";
import { TimeoutError, withTimeout } from "../src/timeout";

afterEach(() => {
  vi.useRealTimers();
});

describe("withTimeout", () => {
  it("rejects with a TimeoutError naming the label after the deadline", async () => {
    vi.useFakeTimers();
    const slow = new Promise<string>((resolve) =>
      setTimeout(resolve, 60_000, "late"),
    );
    const pending = withTimeout(slow, 50, "kv get v1/guest/x");
    const caught = pending.catch((error: unknown) => error);
    vi.advanceTimersByTime(50);

    const error = await caught;
    expect(error).toBeInstanceOf(TimeoutError);
    expect((error as Error).name).toBe("TimeoutError");
    expect((error as Error).message).toContain("kv get v1/guest/x");
  });

  it("resolves with the value when the call is fast enough", async () => {
    await expect(
      withTimeout(Promise.resolve("ok"), 50, "kv get"),
    ).resolves.toBe("ok");
  });

  it("passes the underlying rejection through unchanged", async () => {
    const failing = Promise.reject(new Error("kv unavailable"));
    await expect(withTimeout(failing, 50, "kv get")).rejects.toThrow(
      "kv unavailable",
    );
  });
});
