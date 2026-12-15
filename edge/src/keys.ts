/** KV key holding the booking flag a human sets; code only reads it (AGENTS B2). */
export const FLAG_BOOKING_ENABLED = "v1/flags/booking_enabled";

/**
 * Name of the single HotelInventory Actor instance; dots, not slashes, because
 * Telnyx actor names allow only [A-Za-z0-9._-] and idFromName does not check.
 */
export const HOTEL_ACTOR_NAME = "v1.hotel.sydney";

/** Key under which the HotelInventory Actor stores its whole state (AGENTS B3). */
export const HOTEL_STATE_KEY = "v1/state";

/** KV key holding one guest's index record, addressed by the caller's phone HMAC. */
export function guestKey(hmacHex: string): string {
  return `v1/guest/${hmacHex}`;
}
