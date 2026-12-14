/** KV key holding the booking flag a human sets; code only reads it (AGENTS B2). */
export const FLAG_BOOKING_ENABLED = "v1/flags/booking_enabled";

/** Name of the single HotelInventory Actor instance (docs/contracts.md). */
export const HOTEL_ACTOR_NAME = "v1/hotel/sydney";

/** KV key holding one guest's index record, addressed by the caller's phone HMAC. */
export function guestKey(hmacHex: string): string {
  return `v1/guest/${hmacHex}`;
}
