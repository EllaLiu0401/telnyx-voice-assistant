import { describe, expect, it } from "vitest";
import {
  guestHmac,
  guestStatus,
  normalizePhone,
  todayInSydney,
} from "../src/guest";

describe("normalizePhone", () => {
  it("strips everything but the digits", () => {
    expect(normalizePhone("+61 491 570 006")).toBe("61491570006");
    expect(normalizePhone("+61-491-570-006")).toBe("61491570006");
    expect(normalizePhone("(02) 9123 4567")).toBe("0291234567");
  });

  it("returns null for null input", () => {
    expect(normalizePhone(null)).toBeNull();
  });

  it("returns null when fewer than 8 digits remain", () => {
    expect(normalizePhone("+61 491 57")).toBeNull();
    expect(normalizePhone("12")).toBeNull();
    expect(normalizePhone("no digits here")).toBeNull();
  });
});

describe("guestHmac", () => {
  it("produces the known lowercase hex HMAC-SHA256 digest", async () => {
    // Vector computed independently with openssl/node:crypto for the same inputs.
    expect(await guestHmac("61491570006", "unit-test-key")).toBe(
      "35521a4b81e66144e3bab71ea8ff2eb89c4cd5589d34d438c75049491b1ed078",
    );
  });

  it("depends on both the phone and the key", async () => {
    const hmac = await guestHmac("61491570006", "unit-test-key");
    expect(await guestHmac("61491570007", "unit-test-key")).not.toBe(hmac);
    expect(await guestHmac("61491570006", "other-key")).not.toBe(hmac);
  });
});

describe("guestStatus", () => {
  const stay = {
    booking_ref: "TV-ABCD",
    check_in: "2026-12-10",
    check_out: "2026-12-16",
  };

  it("classifies a missing record as new", () => {
    expect(guestStatus(null, "2026-12-14")).toBe("new");
  });

  it("classifies a record failing the shape check as unknown", () => {
    expect(guestStatus({}, "2026-12-14")).toBe("unknown");
    expect(guestStatus({ booking_ref: "TV-ABCD" }, "2026-12-14")).toBe(
      "unknown",
    );
    expect(guestStatus({ ...stay, check_in: "yesterday" }, "2026-12-14")).toBe(
      "unknown",
    );
    expect(guestStatus("guest", "2026-12-14")).toBe("unknown");
  });

  it("is in_house on the check-in day", () => {
    expect(guestStatus(stay, "2026-12-10")).toBe("in_house");
  });

  it("is in_house mid-stay", () => {
    expect(guestStatus(stay, "2026-12-14")).toBe("in_house");
  });

  it("is in_house on the check-out day and booked the day after", () => {
    expect(guestStatus(stay, "2026-12-16")).toBe("in_house");
    expect(guestStatus(stay, "2026-12-17")).toBe("booked");
  });

  it("is booked before the stay and after check-out", () => {
    expect(guestStatus(stay, "2026-12-09")).toBe("booked");
    expect(guestStatus(stay, "2026-12-20")).toBe("booked");
  });
});

describe("todayInSydney", () => {
  it("formats as YYYY-MM-DD in the Sydney time zone", () => {
    expect(todayInSydney(new Date("2026-12-14T02:30:00Z"))).toBe("2026-12-14");
  });

  it("is already the next day in Sydney for late UTC times", () => {
    // 2026-12-14T15:00:00Z is 2026-12-15T02:00 in Sydney (AEDT, UTC+11).
    expect(todayInSydney(new Date("2026-12-14T15:00:00Z"))).toBe("2026-12-15");
  });

  it("always assembles YYYY-MM-DD without relying on locale ordering", () => {
    expect(todayInSydney(new Date())).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(todayInSydney(new Date("2026-07-01T02:00:00Z"))).toMatch(
      /^\d{4}-\d{2}-\d{2}$/,
    );
  });
});
