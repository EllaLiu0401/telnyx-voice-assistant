import {
  TelnyxWebhook,
  TelnyxWebhookVerificationError,
} from "telnyx/lib/webhooks";

/**
 * Result of a webhook signature check; rejections carry a constant reason only.
 */
export type VerifyResult = { ok: true } | { ok: false; reason: string };

/**
 * Verify a Telnyx webhook signature (headers, 300 s tolerance and the
 * `${timestamp}|${rawBody}` format are all enforced by the official SDK).
 */
export async function verifySignature(
  rawBody: string,
  headers: Headers,
  publicKeyBase64: string,
): Promise<VerifyResult> {
  try {
    // The constructor rejects a malformed public key, so it stays inside the try.
    const webhook = new TelnyxWebhook(publicKeyBase64);
    await webhook.verify(rawBody, Object.fromEntries(headers));
    return { ok: true };
  } catch (error) {
    // SDK error messages can embed the key or signature, so callers only get a constant reason.
    if (error instanceof TelnyxWebhookVerificationError) {
      return { ok: false, reason: "verification_failed" };
    }
    // A non-SDK error means the verifier itself is broken (e.g. missing Edge crypto), not a forgery.
    return { ok: false, reason: "verifier_error" };
  }
}
