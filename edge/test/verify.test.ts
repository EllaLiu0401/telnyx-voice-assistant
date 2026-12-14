import { beforeAll, describe, expect, it } from "vitest";
import { verifySignature } from "../src/verify";
import { createTestSigner, type TestSigner } from "./sign";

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
});
