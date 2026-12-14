import { beforeAll, describe, expect, it, vi } from "vitest";
import { verifySignature } from "../src/verify";
import { createTestSigner, type TestSigner } from "./sign";

// The throw is gated to one test; every other test still exercises the real SDK verification.
const plainThrow = vi.hoisted(() => ({ enabled: false }));

vi.mock("telnyx/lib/webhooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("telnyx/lib/webhooks")>();
  return {
    ...actual,
    TelnyxWebhook: class extends actual.TelnyxWebhook {
      override async verify(
        payload: string,
        headers: Record<string, string>,
      ): Promise<void> {
        if (plainThrow.enabled) {
          throw new Error("WebCrypto unavailable on this runtime");
        }
        await super.verify(payload, headers);
      }
    },
  };
});

const rawBody = JSON.stringify({ session_id: "cs-1", from: "+61491570006" });

let signer: TestSigner;

beforeAll(async () => {
  signer = await createTestSigner();
});

describe("verifySignature", () => {
  it("accepts a valid signature", async () => {
    const result = await verifySignature(
      rawBody,
      await signer.signedHeaders(rawBody),
      signer.publicKeyBase64,
    );
    expect(result).toEqual({ ok: true });
  });

  it("rejects a changed body", async () => {
    const headers = await signer.signedHeaders(rawBody);
    const result = await verifySignature(
      `{"session_id":"cs-2"}`,
      headers,
      signer.publicKeyBase64,
    );
    expect(result).toEqual({ ok: false, reason: "verification_failed" });
  });

  it("rejects a timestamp 301 seconds old", async () => {
    const headers = await signer.signedHeaders(
      rawBody,
      Math.floor(Date.now() / 1000) - 301,
    );
    const result = await verifySignature(
      rawBody,
      headers,
      signer.publicKeyBase64,
    );
    expect(result).toEqual({ ok: false, reason: "verification_failed" });
  });

  it("rejects missing signature and timestamp headers", async () => {
    const result = await verifySignature(
      rawBody,
      new Headers(),
      signer.publicKeyBase64,
    );
    expect(result).toEqual({ ok: false, reason: "verification_failed" });
  });

  it("rejects a malformed public key", async () => {
    const headers = await signer.signedHeaders(rawBody);
    const result = await verifySignature(rawBody, headers, "not-base-64@!");
    expect(result).toEqual({ ok: false, reason: "verification_failed" });
  });

  it("returns verifier_error when the SDK throws a plain Error", async () => {
    plainThrow.enabled = true;
    try {
      const result = await verifySignature(
        rawBody,
        await signer.signedHeaders(rawBody),
        signer.publicKeyBase64,
      );
      expect(result).toEqual({ ok: false, reason: "verifier_error" });
    } finally {
      plainThrow.enabled = false;
    }
  });
});
