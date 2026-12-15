import { z } from "zod";
import { guestKey } from "./keys";
import { log } from "./log";

/** Fewest digits any real E.164 number has; shorter input cannot be a phone. */
const MIN_PHONE_DIGITS = 8;

/** Shape of a guest KV record (docs/contracts.md, KV). */
const guestRecordSchema = z.object({
  booking_ref: z.string(),
  check_in: z.iso.date(),
  check_out: z.iso.date(),
});

/** A guest KV record: one booking index for one phone, written once by the recorder. */
export type GuestRecord = z.infer<typeof guestRecordSchema>;

/** Reduce a phone number to E.164 digits without "+" (docs/contracts.md); null when unusable. */
export function normalizePhone(raw: string | null): string | null {
  if (raw === null) {
    return null;
  }
  const digits = raw.replace(/\D/g, "");
  if (digits.length < MIN_PHONE_DIGITS) {
    return null;
  }
  return digits;
}

/** HMAC-SHA256(normalized phone, key) as lowercase hex for the KV guest key (AGENTS A6). */
export async function guestHmac(phone: string, key: string): Promise<string> {
  // Web Crypto, not node:crypto, so the module runs unchanged on Edge and in tests.
  const encoder = new TextEncoder();
  // HMAC keys are operator-chosen byte strings, so they always import as "raw".
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(phone)),
  );
  return Array.from(signature, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Classify a guest KV record for routing and greeting; never for authorization (AGENTS A5). */
export function guestStatus(
  record: unknown,
  todaySydney: string,
): "new" | "booked" | "in_house" | "unknown" {
  if (record === null) {
    return "new";
  }
  const parsed = guestRecordSchema.safeParse(record);
  if (!parsed.success) {
    return "unknown";
  }
  const { check_in, check_out } = parsed.data;
  // ISO YYYY-MM-DD strings compare correctly as plain strings. The check-out
  // day still counts as in house: guests remain in the hotel until 11:00.
  if (todaySydney >= check_in && todaySydney <= check_out) {
    return "in_house";
  }
  return "booked";
}

// The parts are assembled by hand: Edge locale data could lack en-CA and fall
// back to a different short-date order, silently breaking the in_house comparison.
const sydneyDateParts = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Australia/Sydney",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Today's date in the Australia/Sydney hotel time zone as YYYY-MM-DD (docs/contracts.md). */
export function todayInSydney(now: Date): string {
  const parts = sydneyDateParts.formatToParts(now);
  const take = (type: Intl.DateTimeFormatPartTypes): string => {
    const part = parts.find((candidate) => candidate.type === type);
    if (!part) {
      // Unreachable with the options above; a runtime bug must surface, not mis-route.
      throw new Error(`missing date part: ${type}`);
    }
    return part.value;
  };
  return `${take("year")}-${take("month")}-${take("day")}`;
}

/** ms per day; expiry comes from calendar dates against the injected clock. */
const MS_PER_DAY = 86_400_000;

/** KV expirationTtl floor: a record must never arrive already expired. */
const MIN_TTL_SECONDS = 60;

/**
 * Seconds a guest record stays: until check-out plus one day, never under the
 * KV floor (docs/contracts.md, KV).
 */
function guestTtlSeconds(checkOut: string, now: Date): number {
  const expiryMs = Date.parse(`${checkOut}T00:00:00Z`) + MS_PER_DAY;
  return Math.max(
    Math.ceil((expiryMs - now.getTime()) / 1000),
    MIN_TTL_SECONDS,
  );
}

/** KV write surface the recorder needs; the deployed app binds env.HOTEL_KV's put. */
export interface GuestKvWriter {
  put(
    key: string,
    value: string,
    options: { expirationTtl: number },
  ): Promise<unknown>;
}

/** Everything makeGuestRecorder needs, injected so tests stay deterministic. */
export interface GuestRecorderDeps {
  kv: GuestKvWriter;
  /** Reader for the GUEST_HMAC_KEY secret; undefined means "not found". */
  getHmacKey: () => string | undefined;
  /** Clock source the TTL is computed from. */
  now: () => Date;
}

/**
 * Create rememberGuest(callerPhone, booking, conversationId): the single
 * writer of the guest KV index (AGENTS B2). It never throws (AGENTS D1): a
 * caller that is missing or not a phone number — a web call shows up as a
 * SIP address — skips the write and logs skipped_no_phone at info; a missing
 * HMAC key, an unusable record or a KV failure logs kv_error without the
 * phone or a name, and the caller continues as if nothing was stored. Every
 * kv.write line carries the booking call's conversation id (O3), null when
 * the booking call received none.
 */
export function makeGuestRecorder(
  deps: GuestRecorderDeps,
): (
  callerPhone: string | null,
  booking: GuestRecord,
  conversationId: string | null,
) => Promise<void> {
  return async (callerPhone, booking, conversationId) => {
    const startedAt = Date.now();
    const phone = normalizePhone(callerPhone);
    if (phone === null) {
      log("kv.write", {
        level: "info",
        conversation_id: conversationId,
        node: "guest",
        outcome: "skipped_no_phone",
        latency_ms: Date.now() - startedAt,
      });
      return;
    }
    const hmacKey = deps.getHmacKey();
    if (hmacKey === undefined) {
      log("kv.write", {
        level: "error",
        conversation_id: conversationId,
        node: "guest",
        outcome: "kv_error",
        error: "missing hmac key",
        latency_ms: Date.now() - startedAt,
      });
      return;
    }
    const parsed = guestRecordSchema.safeParse(booking);
    if (!parsed.success) {
      log("kv.write", {
        level: "error",
        conversation_id: conversationId,
        node: "guest",
        outcome: "kv_error",
        error: "invalid guest record",
        latency_ms: Date.now() - startedAt,
      });
      return;
    }
    try {
      const recordKey = guestKey(await guestHmac(phone, hmacKey));
      await deps.kv.put(recordKey, JSON.stringify(parsed.data), {
        expirationTtl: guestTtlSeconds(parsed.data.check_out, deps.now()),
      });
      log("kv.write", {
        level: "info",
        conversation_id: conversationId,
        node: "guest",
        outcome: "ok",
        latency_ms: Date.now() - startedAt,
      });
    } catch (err) {
      // Neither the phone, the HMAC nor the record reaches a log line (AGENTS A6).
      log("kv.write", {
        level: "error",
        conversation_id: conversationId,
        node: "guest",
        outcome: "kv_error",
        error: err instanceof Error ? `${err.name}: ${err.message}` : "unknown",
        latency_ms: Date.now() - startedAt,
      });
    }
  };
}
