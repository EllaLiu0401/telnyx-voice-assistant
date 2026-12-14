import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/index";
import { createTestSigner, type TestSigner } from "./sign";

const WEBHOOK_URL = "https://edge.example.com/webhook/dynamic-vars";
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

function appWithKey() {
  return createApp({
    getPublicKey: async () => ({ ok: true, key: signer.publicKeyBase64 }),
  });
}

function appWithoutKey(cause: "secret_missing" | "secret_read_failed") {
  return createApp({
    getPublicKey: async () => ({ ok: false as const, cause }),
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

  it("answers the fixed M2 variables for a valid signature", async () => {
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

  it("answers 200 ok on GET /health", async () => {
    const response = await appWithKey().fetch(
      new Request("https://edge.example.com/health"),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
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
  it("prints exactly one line with the 9 schema keys on a valid call", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) =>
      lines.push(String(line)),
    );

    const response = await appWithKey().fetch(
      post(validBody, await signer.signedHeaders(validBody)),
    );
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
    expect(parsed.outcome).toBe("ok");
    expect(parsed.conversation_id).toBe("cs-77");
    expect(parsed.caller_masked).toBe("***006");
    expect(parsed.node).toBe("dynamic_vars");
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

  it("keeps the fixed variables and a null caller_masked when telnyx_end_user_target is a number", async () => {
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
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.outcome).toBe("ok");
    expect(parsed.conversation_id).toBe("cs-77");
    expect(parsed.caller_masked).toBeNull();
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
