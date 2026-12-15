import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp, type AppDeps } from "../src/index";
import { FLAG_BOOKING_ENABLED } from "../src/keys";
import { createTestSigner, type TestSigner } from "./sign";

const WEBHOOK_URL = "https://edge.example.com/webhook/dynamic-vars";
// Fixed clock: 2026-12-20T01:00:00Z is 2026-12-20 12:00 in Australia/Sydney,
// so every guest record is built against the Sydney date 2026-12-20, never the
// real clock.
const FIXED_NOW = new Date("2026-12-20T01:00:00Z");
const validBody = JSON.stringify({
  data: {
    payload: {
      telnyx_conversation_id: "cs-77",
      call_control_id: "cc-1",
      telnyx_end_user_target: "+61491570006",
    },
  },
});

let signer: TestSigner;

beforeAll(async () => {
  signer = await createTestSigner();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function kvReturning(value: unknown): AppDeps["kv"] {
  return {
    get: async () => value,
  };
}

/** KV that answers the flag and the guest key separately, so each test pins one variable. */
function kvSplit(flag: unknown, guest: unknown): AppDeps["kv"] {
  return {
    get: async (key) => (key === FLAG_BOOKING_ENABLED ? flag : guest),
  };
}

function appWithKey(
  kv: AppDeps["kv"] = kvReturning("true"),
  overrides: Partial<AppDeps> = {},
) {
  return createApp({
    getPublicKey: async () => ({ ok: true, key: signer.publicKeyBase64 }),
    getHmacKey: async () => ({ ok: true, key: "guest-hmac-test-key" }),
    kv,
    now: () => FIXED_NOW,
    ...overrides,
  });
}

function appWithoutKey(cause: "secret_missing" | "secret_read_failed") {
  return createApp({
    getPublicKey: async () => ({ ok: false as const, cause }),
    getHmacKey: async () => ({ ok: true, key: "guest-hmac-test-key" }),
    kv: kvReturning("true"),
    now: () => FIXED_NOW,
  });
}

function post(body: string, headers?: Headers): Request {
  return new Request(WEBHOOK_URL, { method: "POST", body, headers });
}

describe("route table", () => {
  it("answers 401 without a signature", async () => {
    const response = await appWithKey().fetch(post(validBody));
    expect(response.status).toBe(401);
  });

  it("answers both dynamic variables for a valid signature", async () => {
    const response = await appWithKey().fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      dynamic_variables: { booking_enabled: "true", guest_status: "unknown" },
    });
  });

  it("answers every variable unknown for a signed but non-JSON body", async () => {
    const response = await appWithKey().fetch(
      post("not json", await signer.signedHeaders("not json")),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      dynamic_variables: {
        booking_enabled: "unknown",
        guest_status: "unknown",
      },
    });
  });

  it("answers 401 when the public key is missing", async () => {
    const response = await appWithoutKey("secret_missing").fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );
    expect(response.status).toBe(401);
  });

  it("answers 413 when content-length is over the webhook body cap", async () => {
    const request = post(validBody, await signer.signedHeaders(validBody));
    request.headers.set("content-length", "70000");
    const response = await appWithKey().fetch(request);
    expect(response.status).toBe(413);
  });

  it("answers 200 ok on GET /health and /health/liveness without reading kv", async () => {
    const calls: string[] = [];
    const kv: AppDeps["kv"] = {
      get: async (key) => {
        calls.push(key);
        throw new Error("kv must not be read on liveness probes");
      },
    };
    const app = appWithKey(kv);
    const health = await app.fetch(
      new Request("https://edge.example.com/health"),
    );
    const liveness = await app.fetch(
      new Request("https://edge.example.com/health/liveness"),
    );
    expect(health.status).toBe(200);
    expect(await health.text()).toBe("ok");
    expect(liveness.status).toBe(200);
    expect(await liveness.text()).toBe("ok");
    expect(calls).toHaveLength(0);
  });

  it("answers 200 {kv:ok} on GET /health/deep when kv answers", async () => {
    const response = await appWithKey(kvReturning("true")).fetch(
      new Request("https://edge.example.com/health/deep"),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kv: "ok" });
  });

  it("answers 503 {kv:fail} on GET /health/deep when the kv read throws", async () => {
    const kv: AppDeps["kv"] = {
      get: async () => {
        throw new Error("kv down");
      },
    };
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) =>
      lines.push(String(line)),
    );
    const response = await appWithKey(kv).fetch(
      new Request("https://edge.example.com/health/deep"),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ kv: "fail" });
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.event).toBe("health.deep");
    expect(parsed.outcome).toBe("kv_error");
    expect(parsed.error).toContain("kv down");
  });

  it("answers 501 on POST /mcp", async () => {
    const response = await appWithKey().fetch(
      new Request("https://edge.example.com/mcp", { method: "POST" }),
    );
    expect(response.status).toBe(501);
  });

  it("answers 404 on unknown paths", async () => {
    const response = await appWithKey().fetch(
      new Request("https://edge.example.com/nope"),
    );
    expect(response.status).toBe(404);
  });
});

describe("webhook logging", () => {
  it("prints one kv.read line per KV read and one webhook line, each with the 9 schema keys on a valid call", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) =>
      lines.push(String(line)),
    );

    const response = await appWithKey().fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );
    await response.text();

    expect(lines).toHaveLength(3);
    const parsed = lines.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    expect(parsed.map((entry) => entry.event)).toEqual([
      "kv.read",
      "kv.read",
      "webhook.dynamic_vars",
    ]);
    for (const entry of parsed) {
      expect(Object.keys(entry)).toEqual([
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
    }
    const kvLines = parsed.filter((entry) => entry.event === "kv.read");
    expect(kvLines.map((entry) => entry.node).sort()).toEqual([
      "flag",
      "guest",
    ]);
    expect(kvLines.map((entry) => entry.conversation_id)).toEqual([
      "cs-77",
      "cs-77",
    ]);
    const webhookLine = parsed[2];
    expect(webhookLine.outcome).toBe("ok");
    expect(webhookLine.conversation_id).toBe("cs-77");
    expect(webhookLine.caller_masked).toBe("***006");
    expect(webhookLine.node).toBe("dynamic_vars");
  });

  it("prints the bad-signature line on stderr with the 9 schema keys", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) =>
      lines.push(String(line)),
    );

    const response = await appWithKey().fetch(post(validBody));
    await response.text();

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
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
    ]);
    expect(parsed.outcome).toBe("bad_signature");
  });

  it("keeps the variables and a null caller_masked when telnyx_end_user_target is a number", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) =>
      lines.push(String(line)),
    );

    const body = JSON.stringify({
      data: {
        payload: {
          telnyx_conversation_id: "cs-77",
          call_control_id: "cc-1",
          telnyx_end_user_target: 61491570006,
        },
      },
    });
    const response = await appWithKey().fetch(
      post(body, await signer.signedHeaders(body)),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      dynamic_variables: { booking_enabled: "true", guest_status: "unknown" },
    });
    expect(lines).toHaveLength(2);
    const parsed = lines.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    expect(parsed[0].conversation_id).toBe("cs-77");
    const webhookLine = parsed[1];
    expect(webhookLine.outcome).toBe("ok");
    expect(webhookLine.conversation_id).toBe("cs-77");
    expect(webhookLine.caller_masked).toBeNull();
  });

  it("logs a bad_payload line whose error starts with json: for a non-JSON body", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) =>
      lines.push(String(line)),
    );

    const response = await appWithKey().fetch(
      post("not json", await signer.signedHeaders("not json")),
    );
    await response.text();

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.outcome).toBe("bad_payload");
    expect(parsed.error).toMatch(/^json:/);
  });

  it("logs error secret_missing on the 401 line when the secret is absent", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) =>
      lines.push(String(line)),
    );

    const response = await appWithoutKey("secret_missing").fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );
    await response.text();

    expect(response.status).toBe(401);
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.outcome).toBe("unauthorized");
    expect(parsed.level).toBe("error");
    expect(parsed.error).toBe("secret_missing");
  });

  it("logs error secret_read_failed on the 401 line when the secret read throws", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) =>
      lines.push(String(line)),
    );

    const response = await appWithoutKey("secret_read_failed").fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );
    await response.text();

    expect(response.status).toBe(401);
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.outcome).toBe("unauthorized");
    expect(parsed.level).toBe("error");
    expect(parsed.error).toBe("secret_read_failed");
  });

  it("still answers fixed variables but warns missing_ids for a signed body with no ids", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) =>
      lines.push(String(line)),
    );

    const body = JSON.stringify({ data: {} });
    const response = await appWithKey().fetch(
      post(body, await signer.signedHeaders(body)),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      dynamic_variables: { booking_enabled: "true", guest_status: "unknown" },
    });
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.level).toBe("warn");
    expect(parsed.outcome).toBe("ok");
    expect(parsed.error).toBe("missing_ids");
    expect(parsed.conversation_id).toBeNull();
  });
});

describe("booking flag kv read", () => {
  it('answers booking_enabled true for the string "true"', async () => {
    const response = await appWithKey(kvReturning("true")).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      dynamic_variables: { booking_enabled: "true", guest_status: "unknown" },
    });
  });

  it('answers booking_enabled false for the string "false"', async () => {
    const response = await appWithKey(kvReturning("false")).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );
    expect(await response.json()).toEqual({
      dynamic_variables: { booking_enabled: "false", guest_status: "unknown" },
    });
  });

  it("answers booking_enabled true for the boolean true", async () => {
    const response = await appWithKey(kvReturning(true)).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );
    expect(await response.json()).toEqual({
      dynamic_variables: { booking_enabled: "true", guest_status: "unknown" },
    });
  });

  it("answers booking_enabled unknown for a garbage flag value", async () => {
    const response = await appWithKey(kvReturning({ open: "yes" })).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );
    expect(await response.json()).toEqual({
      dynamic_variables: {
        booking_enabled: "unknown",
        guest_status: "unknown",
      },
    });
  });

  it("answers booking_enabled unknown and 200 when the kv read throws", async () => {
    const kv: AppDeps["kv"] = {
      get: async () => {
        throw new Error("kv down");
      },
    };
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) =>
      lines.push(String(line)),
    );

    const response = await appWithKey(kv).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      dynamic_variables: {
        booking_enabled: "unknown",
        guest_status: "unknown",
      },
    });
    const parsed = lines.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    const flagLine = parsed.find((entry) => entry.node === "flag");
    expect(flagLine?.event).toBe("kv.read");
    expect(flagLine?.outcome).toBe("kv_error");
    expect(flagLine?.error).toContain("kv down");
  });

  it("answers booking_enabled unknown when the kv read never resolves", async () => {
    // Sign before the clock is faked; webcrypto completion hooks need real timers.
    const headers = await signer.signedHeaders(validBody);
    const kv: AppDeps["kv"] = {
      get: () => new Promise<never>(() => {}),
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = appWithKey(kv).fetch(post(validBody, headers));
      // Both KV reads (flag and guest) reach their timeouts only after real
      // macrotask turns, so spin until the fake clock holds both timers.
      while (vi.getTimerCount() < 2) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      await vi.advanceTimersByTimeAsync(2600);
      const response = await pending;

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        dynamic_variables: {
          booking_enabled: "unknown",
          guest_status: "unknown",
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("guest status", () => {
  it("answers guest_status new when the guest key holds no record", async () => {
    const keys: string[] = [];
    const kv: AppDeps["kv"] = {
      get: async (key) => {
        keys.push(key);
        return key === FLAG_BOOKING_ENABLED ? "true" : null;
      },
    };

    const response = await appWithKey(kv).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );

    expect(await response.json()).toEqual({
      dynamic_variables: { booking_enabled: "true", guest_status: "new" },
    });
    const guestKeys = keys.filter((key) => key !== FLAG_BOOKING_ENABLED);
    expect(guestKeys).toHaveLength(1);
    // The key is the phone HMAC a hex digest, never the raw digits (AGENTS A6).
    expect(guestKeys[0]).toMatch(/^v1\/guest\/[0-9a-f]{64}$/);
  });

  it("answers guest_status in_house for a stay around the fixed date", async () => {
    const kv = kvSplit("true", {
      booking_ref: "TV-ABCD",
      check_in: "2026-12-20",
      check_out: "2026-12-21",
    });

    const response = await appWithKey(kv).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );

    expect(await response.json()).toEqual({
      dynamic_variables: { booking_enabled: "true", guest_status: "in_house" },
    });
  });

  it("answers guest_status booked for a past stay", async () => {
    const kv = kvSplit("true", {
      booking_ref: "TV-ABCD",
      check_in: "2026-12-10",
      check_out: "2026-12-15",
    });

    const response = await appWithKey(kv).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );

    expect(await response.json()).toEqual({
      dynamic_variables: { booking_enabled: "true", guest_status: "booked" },
    });
  });

  it("answers guest_status unknown but keeps booking_enabled when the guest kv read throws", async () => {
    const kv: AppDeps["kv"] = {
      get: async (key) => {
        if (key === FLAG_BOOKING_ENABLED) {
          return "false";
        }
        throw new Error("kv down");
      },
    };
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) =>
      lines.push(String(line)),
    );

    const response = await appWithKey(kv).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );

    expect(await response.json()).toEqual({
      dynamic_variables: { booking_enabled: "false", guest_status: "unknown" },
    });
    const guestLine = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.node === "guest");
    expect(guestLine?.outcome).toBe("kv_error");
    expect(guestLine?.error).toContain("kv down");
  });

  it("answers guest_status unknown when the HMAC key secret is missing", async () => {
    const kv = kvSplit("true", {
      booking_ref: "TV-ABCD",
      check_in: "2026-12-20",
      check_out: "2026-12-21",
    });
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) =>
      lines.push(String(line)),
    );

    const app = appWithKey(kv, {
      getHmacKey: async () => ({ ok: false as const, cause: "secret_missing" }),
    });
    const response = await app.fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );

    expect(await response.json()).toEqual({
      dynamic_variables: { booking_enabled: "true", guest_status: "unknown" },
    });
    const guestLine = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.node === "guest");
    expect(guestLine?.outcome).toBe("kv_error");
    expect(guestLine?.error).toBe("secret_missing");
  });
});
