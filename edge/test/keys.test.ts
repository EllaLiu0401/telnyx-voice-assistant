import { describe, expect, it } from "vitest";
import { FLAG_BOOKING_ENABLED, guestKey, HOTEL_ACTOR_NAME } from "../src/keys";

// AGENTS B3: v1/ prefix and only a-zA-Z0-9-_/=. characters.
const allowedKey = /^v1\/[a-zA-Z0-9\-_/=.]+$/;

describe("keys", () => {
  it("spells every key with the v1 prefix and no other characters", () => {
    const keys = [
      FLAG_BOOKING_ENABLED,
      HOTEL_ACTOR_NAME,
      guestKey("a1b2c3d4e5f60718293a4b5c6d7e8f90"),
    ];
    for (const key of keys) {
      expect(key).toMatch(allowedKey);
    }
  });

  it("builds the guest key from the HMAC hex", () => {
    expect(guestKey("deadbeef")).toBe("v1/guest/deadbeef");
  });
});
