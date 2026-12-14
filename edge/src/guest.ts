import { z } from "zod";

/** Fewest digits any real E.164 number has; shorter input cannot be a phone. */
const MIN_PHONE_DIGITS = 8;

/** Shape of a guest KV record (docs/contracts.md, KV). */
const guestRecordSchema = z.object({
  booking_ref: z.string(),
  check_in: z.iso.date(),
  check_out: z.iso.date(),
});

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
