import { afterEach, describe, expect, it, vi } from "vitest";
import { readBookingFlag, type FlagKv } from "../src/flag";

/** KV double whose every read answers the given value. */
function kvReturning(value: unknown): FlagKv {
  return { get: async () => value };
}

/** Parsed JSON lines printed to stdout and stderr together, in order. */
function parseLines(stdout: string[], stderr: string[]) {
  return [...stdout, ...stderr].map(
    (line) => JSON.parse(line) as Record<string, unknown>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("readBookingFlag", () => {
  it("normalizes the strings true and false and everything else to unknown", async () => {
    const cases: [unknown, "true" | "false" | "unknown"][] = [
      ["true", "true"],
      [true, "true"],
      ["false", "false"],
      [false, "false"],
      ["open", "unknown"],
      [null, "unknown"],
      [{ open: "yes" }, "unknown"],
    ];
    for (const [value, expected] of cases) {
      expect(await readBookingFlag(kvReturning(value), null, null)).toBe(
        expected,
      );
    }
  });

  it("fails open with unknown and logs kv_error when the read throws", async () => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) =>
      out.push(String(line)),
    );
    vi.spyOn(console, "error").mockImplementation((line) =>
      err.push(String(line)),
    );
    const kv: FlagKv = {
      get: async () => {
        throw new Error("kv down");
      },
    };

    expect(await readBookingFlag(kv, "conv-f-1", "***006")).toBe("unknown");

    const lines = parseLines(out, err);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "error",
      event: "kv.read",
      conversation_id: "conv-f-1",
      caller_masked: "***006",
      node: "flag",
      outcome: "kv_error",
    });
    expect(String(lines[0].error)).toContain("kv down");
  });

  it("logs one ok line with the 11 schema fields on a healthy read", async () => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) =>
      out.push(String(line)),
    );

    expect(await readBookingFlag(kvReturning("true"), "conv-f-2", null)).toBe(
      "true",
    );

    expect(out).toHaveLength(1);
    const parsed = JSON.parse(out[0]) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([
      "ts",
      "level",
      "event",
      "conversation_id",
      "caller_masked",
      "node",
      "outcome",
      "latency_ms",
      "error",
      "booking_enabled",
      "guest_status",
    ]);
    expect(parsed).toMatchObject({
      level: "info",
      event: "kv.read",
      node: "flag",
      outcome: "ok",
    });
  });
});
