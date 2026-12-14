import { describe, expect, it } from "vitest";
import { addDays, HotelInventory } from "../src/hotel";
import { HOTEL_STATE_KEY } from "../src/keys";

/** Map-backed stand-in for ctx.storage; enough for get/put, no transactions. */
function makeStorage() {
  const map = new Map<string, unknown>();
  return {
    get: (key: string): Promise<unknown> => Promise.resolve(map.get(key)),
    put: (key: string, value: unknown): Promise<void> => {
      map.set(key, value);
      return Promise.resolve();
    },
  };
}

/** 2026-12-20 in Sydney: pinned clock so the 30-night window is exact. */
class TestHotel extends HotelInventory {
  protected now(): Date {
    return new Date("2026-12-20T01:00:00Z");
  }
}

/** Storage seeded with one confirmed Smith booking under the state key. */
async function seededHotel() {
  const storage = makeStorage();
  await storage.put(HOTEL_STATE_KEY, {
    booked: {},
    bookings: {
      "TV-ABCD": {
        booking_ref: "TV-ABCD",
        room_type: "STANDARD_QUEEN",
        check_in: "2026-12-25",
        check_out: "2026-12-28",
        guest_last_name: "Smith",
        conversation_id: "conv-1",
      },
    },
    byConversation: {},
  });
  return new TestHotel({ storage } as never, {} as never);
}

/** An empty state and an empty storage both mean "nothing sold yet". */
function emptyHotel(): TestHotel {
  return new TestHotel({ storage: makeStorage() } as never, {} as never);
}

describe("HotelInventory availability", () => {
  it("shows 2 free rooms of each type with price_per_night and total per stay", async () => {
    const result = await emptyHotel().availability({
      check_in: "2026-12-25",
      check_out: "2026-12-28",
    });
    expect(result).toEqual({
      status: "ok",
      rooms: [
        {
          room_type: "STANDARD_QUEEN",
          available: 2,
          price_per_night: 189,
          total: 189 * 3,
        },
        {
          room_type: "DELUXE_KING",
          available: 2,
          price_per_night: 249,
          total: 249 * 3,
        },
        {
          room_type: "HARBOUR_SUITE",
          available: 2,
          price_per_night: 429,
          total: 429 * 3,
        },
      ],
    });
  });

  it("returns one row when a room_type filter is given", async () => {
    const result = await emptyHotel().availability({
      check_in: "2026-12-25",
      check_out: "2026-12-28",
      room_type: "HARBOUR_SUITE",
    });
    expect(result).toEqual({
      status: "ok",
      rooms: [
        {
          room_type: "HARBOUR_SUITE",
          available: 2,
          price_per_night: 429,
          total: 429 * 3,
        },
      ],
    });
  });

  it("rejects reversed dates", async () => {
    const result = await emptyHotel().availability({
      check_in: "2026-12-28",
      check_out: "2026-12-25",
    });
    expect(result).toEqual({ status: "invalid" });
  });

  it("rejects a check_in before today", async () => {
    const result = await emptyHotel().availability({
      check_in: "2026-12-19",
      check_out: "2026-12-25",
    });
    expect(result).toEqual({ status: "invalid" });
  });

  it("rejects a check_out past today+30 but accepts exactly today+30", async () => {
    const hotel = emptyHotel();
    const tooFar = await hotel.availability({
      check_in: "2026-12-25",
      check_out: "2027-01-20",
    });
    expect(tooFar).toEqual({ status: "invalid" });
    const lastDay = await hotel.availability({
      check_in: "2026-12-25",
      check_out: "2027-01-19",
    });
    expect(lastDay).toMatchObject({ status: "ok" });
  });
});

describe("HotelInventory getBooking", () => {
  it("finds the booking with any case or spacing of the surname, and never echoes it", async () => {
    const hotel = await seededHotel();
    for (const surname of ["Smith", "smith", "  SMITH  ", " SmItH "]) {
      const result = await hotel.getBooking({
        booking_ref: "TV-ABCD",
        guest_last_name: surname,
      });
      expect(result).toEqual({
        status: "found",
        booking: {
          booking_ref: "TV-ABCD",
          room_type: "STANDARD_QUEEN",
          check_in: "2026-12-25",
          check_out: "2026-12-28",
        },
      });
    }
  });

  it("answers not_found for wrong surname, unknown refs and prototype-ish refs", async () => {
    const hotel = await seededHotel();
    const attempts = [
      { booking_ref: "TV-ABCD", guest_last_name: "Jones" },
      { booking_ref: "TV-WXYZ", guest_last_name: "Smith" },
      { booking_ref: "constructor", guest_last_name: "Smith" },
      { booking_ref: "__proto__", guest_last_name: "Smith" },
    ];
    for (const args of attempts) {
      const result = await hotel.getBooking(args);
      expect(result).toEqual({ status: "not_found" });
    }
  });
});

describe("hotel helpers", () => {
  it("addDays crosses a month and a year boundary", () => {
    expect(addDays("2026-11-30", 1)).toBe("2026-12-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("ping answers ok", () => {
    expect(emptyHotel().ping()).toBe("ok");
  });
});
