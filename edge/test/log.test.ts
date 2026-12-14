import { afterEach, describe, expect, it, vi } from "vitest";
import { log, maskPhone } from "../src/log";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("log", () => {
  it("prints exactly the 9 schema keys, in order", () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => lines.push(line));

    log("webhook.dynamic_vars", { outcome: "ok" });

    expect(Object.keys(JSON.parse(lines[0]) as object)).toEqual([
      "ts",
      "level",
      "event",
      "conversation_id",
      "caller_masked",
      "node",
      "outcome",
      "latency_ms",
      "error",
    ]);
  });

  it("fills missing fields with null and defaults level to info", () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => lines.push(line));

    log("webhook.dynamic_vars");

    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.level).toBe("info");
    expect(parsed.event).toBe("webhook.dynamic_vars");
    expect(parsed.conversation_id).toBeNull();
    expect(parsed.caller_masked).toBeNull();
    expect(parsed.node).toBeNull();
    expect(parsed.outcome).toBeNull();
    expect(parsed.latency_ms).toBeNull();
    expect(parsed.error).toBeNull();
  });

  it("carries every supplied field", () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => lines.push(line));

    log("mcp.call_tool", {
      conversation_id: "conv-1",
      caller_masked: "***006",
      node: "book",
      outcome: "tool_error",
      latency_ms: 12,
    });

    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.conversation_id).toBe("conv-1");
    expect(parsed.caller_masked).toBe("***006");
    expect(parsed.node).toBe("book");
    expect(parsed.outcome).toBe("tool_error");
    expect(parsed.latency_ms).toBe(12);
  });

  it("routes info to console.log and warn/error to console.error", () => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => out.push(line));
    vi.spyOn(console, "error").mockImplementation((line) => err.push(line));

    log("webhook.dynamic_vars", { level: "info" });
    log("webhook.timeout", { level: "warn", outcome: "degraded_default" });
    log("webhook.error", { level: "error", outcome: "kv_error" });

    expect(out).toHaveLength(1);
    expect(err).toHaveLength(2);
    expect((JSON.parse(err[0]) as Record<string, unknown>).level).toBe("warn");
    expect((JSON.parse(err[1]) as Record<string, unknown>).level).toBe("error");
  });
});

describe("maskPhone", () => {
  it("keeps only the last 3 digits", () => {
    expect(maskPhone("+61491570006")).toBe("***006");
  });

  it("returns null for empty or non-numeric input", () => {
    expect(maskPhone("")).toBeNull();
    expect(maskPhone("abcdef")).toBeNull();
  });

  it("returns null when fewer than 3 digits are present", () => {
    expect(maskPhone("12")).toBeNull();
  });

  it("returns null for null and undefined", () => {
    expect(maskPhone(null)).toBeNull();
    expect(maskPhone(undefined)).toBeNull();
  });
});
