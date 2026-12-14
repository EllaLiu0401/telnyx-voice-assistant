import { webcrypto } from "node:crypto";

const subtle = webcrypto.subtle;

/** A throwaway Ed25519 key pair that signs test webhooks the way Telnyx does. */
export interface TestSigner {
  publicKeyBase64: string;
  signedHeaders: (body: string, timestampSeconds?: number) => Promise<Headers>;
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/** Create a fresh Ed25519 key pair plus a signer producing Telnyx-style webhook headers. */
export async function createTestSigner(): Promise<TestSigner> {
  // The ambient WebCrypto declarations type generateKey as CryptoKey; Ed25519 always yields a pair.
  const pair = (await subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as unknown as webcrypto.CryptoKeyPair;
  const publicKeyBase64 = toBase64(
    new Uint8Array(await subtle.exportKey("raw", pair.publicKey)),
  );

  async function signedHeaders(
    body: string,
    timestampSeconds: number = Math.floor(Date.now() / 1000),
  ): Promise<Headers> {
    const signed = new TextEncoder().encode(`${timestampSeconds}|${body}`);
    const signature = await subtle.sign("Ed25519", pair.privateKey, signed);
    return new Headers({
      "telnyx-signature-ed25519": toBase64(new Uint8Array(signature)),
      "telnyx-timestamp": String(timestampSeconds),
    });
  }

  return { publicKeyBase64, signedHeaders };
}
