import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createApp, type AppDeps } from "../src/index";
import { FLAG_BOOKING_ENABLED } from "../src/keys";
import { createTestSigner, type TestSigner } from "./sign";

const WEBHOOK_URL = "https://edge.example.com/webhook/dynamic-vars";
// Fixed clock: 2026-12-20T01:00:00Z is 2026-12-20 12:00 in Australia/Sydney,
// so every guest record is built against the Sydney date 2026-12-20, never the
// real clock.
const FIXED_NOW = new Date("2026-12-20T01:00:00Z");

/**
 * Expected dynamic-variables block for given variable values; today_sydney
 * is FIXED_NOW's Sydney date, on every path (docs/contracts.md).
 */
function expectedVariables(
  bookingEnabled: string,
  guestStatus: string,
): Record<string, string> {
  return {
    booking_enabled: bookingEnabled,
    guest_status: guestStatus,
    today_sydney: "2026-12-20",
  };
}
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
    put: async () => undefined,
  };
}

/** KV that answers the flag and the guest key separately, so each test pins one variable. */
function kvSplit(flag: unknown, guest: unknown): AppDeps["kv"] {
  return {
    get: async (key) => (key === FLAG_BOOKING_ENABLED ? flag : guest),
    put: async () => undefined,
  };
}

/** Actor double with the stub's RPC shape: every method returns a Promise. */
function fakeHotel(
  overrides: Partial<AppDeps["hotel"]> = {},
): AppDeps["hotel"] {
  return {
    availability: async () => ({ status: "invalid" }),
    getBooking: async () => ({ status: "not_found" }),
    book: async () => ({ status: "invalid" }),
    ping: async () => "ok",
    ...overrides,
  };
}

function appWithKey(
  kv: AppDeps["kv"] = kvReturning("true"),
  overrides: Partial<AppDeps> = {},
) {
  return createApp({
    getPublicKey: async () => ({ ok: true, key: signer.publicKeyBase64 }),
    getHmacKey: async () => ({ ok: true, key: "guest-hmac-test-key" }),
    getMcpToken: async () => ({ ok: true, key: "mcp-bearer-test-token" }),
    kv,
    hotel: fakeHotel(),
    now: () => FIXED_NOW,
    ...overrides,
  });
}

function appWithoutKey(cause: "secret_missing" | "secret_read_failed") {
  return createApp({
    getPublicKey: async () => ({ ok: false as const, cause }),
    getHmacKey: async () => ({ ok: true, key: "guest-hmac-test-key" }),
    getMcpToken: async () => ({ ok: true, key: "mcp-bearer-test-token" }),
    kv: kvReturning("true"),
    hotel: fakeHotel(),
    now: () => FIXED_NOW,
  });
}

function post(body: string, headers?: Headers): Request {
  return new Request(WEBHOOK_URL, { method: "POST", body, headers });
}

/** Surname the MCP tools tests book under; no log line may ever contain it. */
const SURNAME = "Vasquez";

/** Conversation id the app-level MCP requests carry in _meta. */
const MCP_CONVERSATION_ID = "conv-m-1";

/** Caller the app-level MCP requests carry in _meta. */
const MCP_CALLER = "+61491570006";

/** A JSON-RPC tools/call POST against /mcp, authorized with the app's test token. */
function mcpToolCallRequest(
  name: string,
  args: Record<string, unknown>,
): Request {
  return new Request("https://edge.example.com/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer mcp-bearer-test-token",
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          telnyx_conversation_id: MCP_CONVERSATION_ID,
          caller: MCP_CALLER,
        },
      },
    }),
  });
}

/** The stay the app-level book_room calls ask for; inside the fixed window. */
function mcpStayArgs(): Record<string, unknown> {
  return {
    room_type: "DELUXE_KING",
    check_in: "2026-12-25",
    check_out: "2026-12-27",
    guest_last_name: SURNAME,
    spelled_last_name: "V-A-S-Q-U-E-Z",
  };
}

/** The JSON-RPC result of a tools/call response body. */
async function mcpResult(
  response: Response,
): Promise<{ isError?: boolean; content?: { text: string }[] }> {
  const body = (await response.json()) as {
    result?: { isError?: boolean; content?: { text: string }[] };
  };
  expect(body.result).toBeDefined();
  return body.result ?? {};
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
      dynamic_variables: expectedVariables("true", "unknown"),
    });
  });

  it("answers every variable unknown for a signed but non-JSON body", async () => {
    const response = await appWithKey().fetch(
      post("not json", await signer.signedHeaders("not json")),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      dynamic_variables: expectedVariables("unknown", "unknown"),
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
      put: async () => undefined,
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

  it("answers 200 {kv:ok,actor:ok} on GET /health/deep when both answer", async () => {
    const response = await appWithKey(kvReturning("true")).fetch(
      new Request("https://edge.example.com/health/deep"),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kv: "ok", actor: "ok" });
  });

  it("answers 503 {kv:fail,actor:ok} on GET /health/deep when the kv read throws", async () => {
    const kv: AppDeps["kv"] = {
      get: async () => {
        throw new Error("kv down");
      },
      put: async () => undefined,
    };
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) =>
      lines.push(String(line)),
    );
    const response = await appWithKey(kv).fetch(
      new Request("https://edge.example.com/health/deep"),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ kv: "fail", actor: "ok" });
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.event).toBe("health.deep");
    expect(parsed.node).toBe("kv");
    expect(parsed.outcome).toBe("kv_error");
    expect(parsed.error).toContain("kv down");
  });

  it("answers 503 {kv:ok,actor:fail} on GET /health/deep when ping hangs past the timeout", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) =>
      lines.push(String(line)),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = appWithKey(kvReturning("true"), {
        hotel: {
          ...fakeHotel(),
          ping: () => new Promise<never>(() => {}),
        },
      }).fetch(new Request("https://edge.example.com/health/deep"));
      // The kv probe resolves and clears its own timer on real macrotask
      // turns, so spin until only the actor's 2000 ms timer is left.
      while (vi.getTimerCount() !== 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      await vi.advanceTimersByTimeAsync(2100);
      const response = await pending;

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ kv: "ok", actor: "fail" });
      expect(lines).toHaveLength(1);
      const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
      expect(parsed.node).toBe("actor");
      expect(parsed.outcome).toBe("actor_error");
      expect(parsed.error).toContain("timed out");
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers 401 on POST /mcp without a bearer token", async () => {
    const response = await appWithKey().fetch(
      new Request("https://edge.example.com/mcp", {
        method: "POST",
        body: "{}",
        headers: { "content-type": "application/json" },
      }),
    );
    expect(response.status).toBe(401);
  });

  it("answers 405 on GET /mcp", async () => {
    const response = await appWithKey().fetch(
      new Request("https://edge.example.com/mcp"),
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  });

  it("answers a bare 500 and logs one line when a handler throws unexpectedly", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) =>
      lines.push(String(line)),
    );
    const response = await appWithKey(kvReturning("true"), {
      getMcpToken: () => {
        throw new Error("token lookup exploded");
      },
    }).fetch(
      new Request("https://edge.example.com/mcp", {
        method: "POST",
        body: "{}",
        headers: { "content-type": "application/json" },
      }),
    );
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.event).toBe("app.unhandled");
    expect(parsed.outcome).toBe("bad_payload");
    expect(parsed.error).toBe("Error: token lookup exploded");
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
        "booking_enabled",
        "guest_status",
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
    // Only the webhook line carries the computed variables; the raw phone never appears.
    expect(kvLines.every((entry) => entry.guest_status === null)).toBe(true);
    expect(kvLines.every((entry) => entry.booking_enabled === null)).toBe(true);
    const webhookLine = parsed[2];
    expect(webhookLine.outcome).toBe("ok");
    expect(webhookLine.conversation_id).toBe("cs-77");
    expect(webhookLine.caller_masked).toBe("***006");
    expect(webhookLine.node).toBe("dynamic_vars");
    expect(webhookLine.booking_enabled).toBe("true");
    expect(webhookLine.guest_status).toBe("unknown");
  });

  it("prints the bad-signature line on stderr with the 11 schema keys and no computed variables", async () => {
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
      "booking_enabled",
      "guest_status",
    ]);
    expect(parsed.outcome).toBe("bad_signature");
    expect(parsed.booking_enabled).toBeNull();
    expect(parsed.guest_status).toBeNull();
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
      dynamic_variables: expectedVariables("true", "unknown"),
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
      dynamic_variables: expectedVariables("true", "unknown"),
    });
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.level).toBe("warn");
    expect(parsed.outcome).toBe("ok");
    expect(parsed.error).toBe("missing_ids");
    expect(parsed.conversation_id).toBeNull();
    // The reads still ran and their results ride along for observability.
    expect(parsed.booking_enabled).toBe("true");
    expect(parsed.guest_status).toBe("unknown");
  });
});

describe("booking flag kv read", () => {
  it('answers booking_enabled true for the string "true"', async () => {
    const response = await appWithKey(kvReturning("true")).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      dynamic_variables: expectedVariables("true", "unknown"),
    });
  });

  it('answers booking_enabled false for the string "false"', async () => {
    const response = await appWithKey(kvReturning("false")).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );
    expect(await response.json()).toEqual({
      dynamic_variables: expectedVariables("false", "unknown"),
    });
  });

  it("answers booking_enabled true for the boolean true", async () => {
    const response = await appWithKey(kvReturning(true)).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );
    expect(await response.json()).toEqual({
      dynamic_variables: expectedVariables("true", "unknown"),
    });
  });

  it("answers booking_enabled unknown for a garbage flag value", async () => {
    const response = await appWithKey(kvReturning({ open: "yes" })).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );
    expect(await response.json()).toEqual({
      dynamic_variables: expectedVariables("unknown", "unknown"),
    });
  });

  it("answers booking_enabled unknown and 200 when the kv read throws", async () => {
    const kv: AppDeps["kv"] = {
      get: async () => {
        throw new Error("kv down");
      },
      put: async () => undefined,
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
      dynamic_variables: expectedVariables("unknown", "unknown"),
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
      put: async () => undefined,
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
        dynamic_variables: expectedVariables("unknown", "unknown"),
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
      put: async () => undefined,
    };

    const response = await appWithKey(kv).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );

    expect(await response.json()).toEqual({
      dynamic_variables: expectedVariables("true", "new"),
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
      dynamic_variables: expectedVariables("true", "in_house"),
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
      dynamic_variables: expectedVariables("true", "booked"),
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
      put: async () => undefined,
    };
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) =>
      lines.push(String(line)),
    );

    const response = await appWithKey(kv).fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );

    expect(await response.json()).toEqual({
      dynamic_variables: expectedVariables("false", "unknown"),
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
      dynamic_variables: expectedVariables("true", "unknown"),
    });
    const guestLine = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.node === "guest");
    expect(guestLine?.outcome).toBe("kv_error");
    expect(guestLine?.error).toBe("secret_missing");
  });
});

describe("actor call timeouts", () => {
  /** Log lines captured from stdout and stderr together, parsed, in order. */
  let stdoutLines: string[];
  let stderrLines: string[];

  beforeEach(() => {
    stdoutLines = [];
    stderrLines = [];
    vi.spyOn(console, "log").mockImplementation((line) =>
      stdoutLines.push(String(line)),
    );
    vi.spyOn(console, "error").mockImplementation((line) =>
      stderrLines.push(String(line)),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // Neither the guest surname nor the caller number may reach a log line.
    for (const line of [...stdoutLines, ...stderrLines]) {
      expect(line).not.toContain(SURNAME);
      expect(line).not.toContain("61491570006");
    }
  });

  /** Parsed lines carrying the given event, stdout and stderr together. */
  function parsedLinesFor(event: string): Record<string, unknown>[] {
    return [...stdoutLines, ...stderrLines]
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === event);
  }

  /**
   * Run one app fetch under faked setTimeout/clearTimeout and advance the
   * clock past a withTimeout deadline, bounded so a broken test fails
   * instead of spinning forever.
   */
  async function fetchPastTimeout(
    buildRequest: () => Request,
    hotel: AppDeps["hotel"],
    advanceMs: number,
  ): Promise<Response> {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = appWithKey(kvReturning("true"), { hotel }).fetch(
        buildRequest(),
      );
      for (let turn = 0; vi.getTimerCount() !== 1 && turn < 500; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(advanceMs);
      return await pending;
    } finally {
      vi.useRealTimers();
    }
  }

  it("answers an isError book_room result and logs the timeout when the actor hangs", async () => {
    const response = await fetchPastTimeout(
      () => mcpToolCallRequest("book_room", mcpStayArgs()),
      {
        ...fakeHotel(),
        book: () => new Promise<never>(() => {}),
      },
      5000,
    );

    expect(response.status).toBe(200);
    const result = await mcpResult(response);
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toBe(
      "The booking request timed out before the hotel answered. Call book_room once more with exactly the same details; if the first attempt went through, the retry returns the same booking.",
    );

    const toolLines = parsedLinesFor("mcp.tool");
    expect(toolLines).toHaveLength(1);
    expect(toolLines[0]).toMatchObject({
      level: "error",
      node: "book_room",
      outcome: "tool_error",
      conversation_id: MCP_CONVERSATION_ID,
    });
    const requestLines = parsedLinesFor("mcp.request");
    expect(requestLines).toHaveLength(1);
    expect(requestLines[0].outcome).toBe("tool_error");
    expect(String(requestLines[0].error)).toBe(
      "TimeoutError: hotel.book timed out after 5000ms",
    );
  });

  it("answers an isError check_availability result when the actor hangs past the read budget", async () => {
    const response = await fetchPastTimeout(
      () =>
        mcpToolCallRequest("check_availability", {
          check_in: "2026-12-25",
          check_out: "2026-12-27",
        }),
      {
        ...fakeHotel(),
        availability: () => new Promise<never>(() => {}),
      },
      3000,
    );

    expect(response.status).toBe(200);
    const result = await mcpResult(response);
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toBe(
      "Availability could not be checked right now. Please try again shortly.",
    );
    expect(String(parsedLinesFor("mcp.request")[0].error)).toBe(
      "TimeoutError: hotel.availability timed out after 3000ms",
    );
  });

  it("answers an isError get_booking result when the actor hangs past the read budget", async () => {
    const response = await fetchPastTimeout(
      () =>
        mcpToolCallRequest("get_booking", {
          booking_ref: "TV-AB2C",
          guest_last_name: SURNAME,
        }),
      {
        ...fakeHotel(),
        getBooking: () => new Promise<never>(() => {}),
      },
      3000,
    );

    expect(response.status).toBe(200);
    const result = await mcpResult(response);
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toBe(
      "Bookings could not be checked right now. Please try again shortly.",
    );
    expect(String(parsedLinesFor("mcp.request")[0].error)).toBe(
      "TimeoutError: hotel.getBooking timed out after 3000ms",
    );
  });
});

describe("book_room booking switch", () => {
  let stdoutLines: string[];
  let stderrLines: string[];

  beforeEach(() => {
    stdoutLines = [];
    stderrLines = [];
    vi.spyOn(console, "log").mockImplementation((line) =>
      stdoutLines.push(String(line)),
    );
    vi.spyOn(console, "error").mockImplementation((line) =>
      stderrLines.push(String(line)),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const line of [...stdoutLines, ...stderrLines]) {
      expect(line).not.toContain(SURNAME);
      expect(line).not.toContain("TV-AB2C");
    }
  });

  /** Parsed log lines, both streams, in order. */
  function parsedLines(): Record<string, unknown>[] {
    return [...stdoutLines, ...stderrLines].map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
  }

  it("does not book and answers with the paused text when the flag reads false", async () => {
    const book = vi.fn(async () => ({
      status: "confirmed" as const,
      booking_ref: "TV-AB2C",
    }));
    const response = await appWithKey(kvSplit("false", null), {
      hotel: { ...fakeHotel(), book },
    }).fetch(mcpToolCallRequest("book_room", mcpStayArgs()));

    expect(response.status).toBe(200);
    const result = await mcpResult(response);
    expect(result.isError).toBeUndefined();
    expect(result.content?.[0]?.text).toBe(
      "New bookings are paused today. I can still look up an existing booking.",
    );
    expect(book).not.toHaveBeenCalled();

    const toolLines = parsedLines().filter(
      (entry) => entry.event === "mcp.tool",
    );
    expect(toolLines).toHaveLength(1);
    expect(toolLines[0]).toMatchObject({
      level: "info",
      node: "book_room",
      outcome: "paused",
      conversation_id: MCP_CONVERSATION_ID,
    });
  });

  it("fails open and books when the flag kv read throws, logging the kv error", async () => {
    const book = vi.fn(async () => ({
      status: "confirmed" as const,
      booking_ref: "TV-AB2C",
    }));
    const kv: AppDeps["kv"] = {
      get: async (key) => {
        if (key === FLAG_BOOKING_ENABLED) {
          throw new Error("kv down");
        }
        return null;
      },
      put: async () => undefined,
    };
    const response = await appWithKey(kv, {
      hotel: { ...fakeHotel(), book },
    }).fetch(mcpToolCallRequest("book_room", mcpStayArgs()));

    expect(response.status).toBe(200);
    const result = await mcpResult(response);
    expect(result.isError).toBeUndefined();
    expect(book).toHaveBeenCalledTimes(1);

    const flagLines = parsedLines().filter(
      (entry) => entry.event === "kv.read" && entry.node === "flag",
    );
    expect(flagLines).toHaveLength(1);
    expect(flagLines[0]).toMatchObject({
      level: "error",
      outcome: "kv_error",
      conversation_id: MCP_CONVERSATION_ID,
      caller_masked: "***006",
    });
    expect(String(flagLines[0].error)).toContain("kv down");
    expect(parsedLines().filter((entry) => entry.event === "mcp.tool")).toEqual(
      [
        expect.objectContaining({
          node: "book_room",
          outcome: "confirmed",
        }),
      ],
    );
  });

  it("logs the booking call's conversation id on the kv.write guest line", async () => {
    const book = vi.fn(async () => ({
      status: "confirmed" as const,
      booking_ref: "TV-AB2C",
    }));
    const response = await appWithKey(kvSplit("true", null), {
      hotel: { ...fakeHotel(), book },
    }).fetch(mcpToolCallRequest("book_room", mcpStayArgs()));

    expect(response.status).toBe(200);
    const result = await mcpResult(response);
    expect(result.isError).toBeUndefined();
    expect(book).toHaveBeenCalledTimes(1);

    const writeLines = parsedLines().filter(
      (entry) => entry.event === "kv.write",
    );
    expect(writeLines).toHaveLength(1);
    expect(writeLines[0]).toMatchObject({
      level: "info",
      node: "guest",
      outcome: "ok",
      conversation_id: MCP_CONVERSATION_ID,
    });
  });
});
