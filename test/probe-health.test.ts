import { describe, expect, it } from "vitest";
import { foldProbeResult } from "../scripts/probe-health";

describe("foldProbeResult", () => {
  it("keeps the streak at zero while probes pass", () => {
    expect(foldProbeResult(0, true)).toEqual({
      consecutiveFailures: 0,
      alert: false,
    });
    expect(foldProbeResult(2, true)).toEqual({
      consecutiveFailures: 0,
      alert: false,
    });
  });

  it("counts one failure without alerting", () => {
    expect(foldProbeResult(0, false)).toEqual({
      consecutiveFailures: 1,
      alert: false,
    });
  });

  it("alerts exactly on the second consecutive failure", () => {
    expect(foldProbeResult(1, false)).toEqual({
      consecutiveFailures: 2,
      alert: true,
    });
  });

  it("does not re-alert on later failures of the same streak", () => {
    expect(foldProbeResult(2, false)).toEqual({
      consecutiveFailures: 3,
      alert: false,
    });
    expect(foldProbeResult(3, false).alert).toBe(false);
  });

  it("alerts again after a pass resets an alerted streak", () => {
    const afterReset = foldProbeResult(2, true);
    expect(afterReset).toEqual({ consecutiveFailures: 0, alert: false });
    const failing = foldProbeResult(afterReset.consecutiveFailures, false);
    expect(failing).toEqual({ consecutiveFailures: 1, alert: false });
    expect(foldProbeResult(failing.consecutiveFailures, false)).toEqual({
      consecutiveFailures: 2,
      alert: true,
    });
  });
});
