import { afterEach, describe, expect, it, vi } from "vitest";
import { addDays, type BookResult, HotelInventory } from "../src/hotel";
import { HOTEL_STATE_KEY } from "../src/keys";

/**
 * Map-backed stand-in for ctx.storage. It clones on every get and put, the
 * way a real actor storage hands back separate copies, so shared-reference
 * bugs fail here instead of corrupting an in-memory cache silently.
 */
function makeStorage() {
  const map = new Map<string, unknown>();
  return {
    get: (key: string): Promise<unknown> =>
      Promise.resolve(structuredClone(map.get(key))),
    put: (key: string, value: unknown): Promise<void> => {
      map.set(key, structuredClone(value));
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

/** One confirmed Smith booking; seed for lookups and ref collisions. */
const SMITH_BOOKING = {
  booking_ref: "TV-ABCD",
  room_type: "STANDARD_QUEEN",
  check_in: "2026-12-25",
  check_out: "2026-12-28",
  guest_last_name: "Smith",
  conversation_id: "conv-1",
};

/** Hotel whose storage already holds the given state, with the storage for spying. */
async function hotelWithState(state: unknown) {
  const storage = makeStorage();
  await storage.put(HOTEL_STATE_KEY, state);
  return {
    hotel: new TestHotel({ storage } as never, {} as never),
    storage,
  };
}

/** Nothing-sold hotel plus its storage. */
async function emptyHotelWithStorage() {
  return hotelWithState({ booked: {}, bookings: {}, byConversation: {} });
}

/** Storage seeded with one confirmed Smith booking under the state key. */
async function seededHotel() {
  const { hotel } = await hotelWithState({
    booked: {},
    bookings: { "TV-ABCD": SMITH_BOOKING },
    byConversation: {},
  });
  return hotel;
}

/** An empty state and an empty storage both mean "nothing sold yet". */
function emptyHotel(): TestHotel {
  return new TestHotel({ storage: makeStorage() } as never, {} as never);
}

/** The ref of a confirmed book() result; fails the test on any other shape. */
function confirmedRef(result: BookResult): string {
  if (result.status !== "confirmed") {
    throw new Error(`expected a confirmed booking, got ${result.status}`);
  }
  return result.booking_ref;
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

describe("HotelInventory book", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("confirms two books on one night and reports the third unavailable", async () => {
    const { hotel } = await emptyHotelWithStorage();
    const stay = { check_in: "2026-12-25", check_out: "2026-12-26" };
    const first = await hotel.book({
      conversation_id: "conv-2",
      room_type: "DELUXE_KING",
      ...stay,
      guest_last_name: "Alvarez",
    });
    const second = await hotel.book({
      conversation_id: "conv-3",
      room_type: "DELUXE_KING",
      ...stay,
      guest_last_name: "Baptiste",
    });
    expect(first.status).toBe("confirmed");
    expect(second.status).toBe("confirmed");
    const third = await hotel.book({
      conversation_id: "conv-4",
      room_type: "DELUXE_KING",
      ...stay,
      guest_last_name: "Chevalier",
    });
    expect(third).toEqual({ status: "unavailable" });
  });

  it("rejects a 3-night stay whose last night is full, leaving the state unchanged", async () => {
    const { hotel, storage } = await hotelWithState({
      booked: { "2026-12-27|DELUXE_KING": 2 },
      bookings: {},
      byConversation: {},
    });
    const before = JSON.stringify(await storage.get(HOTEL_STATE_KEY));
    const result = await hotel.book({
      conversation_id: "conv-5",
      room_type: "DELUXE_KING",
      check_in: "2026-12-25",
      check_out: "2026-12-28",
      guest_last_name: "Dvorak",
    });
    expect(result).toEqual({ status: "unavailable" });
    expect(JSON.stringify(await storage.get(HOTEL_STATE_KEY))).toBe(before);
  });

  it("replays the same conversation and stay as confirmed with the same ref, counting the room once", async () => {
    const { hotel } = await emptyHotelWithStorage();
    const args = {
      conversation_id: "conv-6",
      room_type: "DELUXE_KING",
      check_in: "2026-12-25",
      check_out: "2026-12-26",
      guest_last_name: "Eriksen",
    };
    const first = await hotel.book(args);
    const replay = await hotel.book(args);
    expect(first).toEqual({
      status: "confirmed",
      booking_ref: expect.any(String),
    });
    expect(replay).toEqual(first);
    const availability = await hotel.availability({
      check_in: "2026-12-25",
      check_out: "2026-12-26",
      room_type: "DELUXE_KING",
    });
    expect(availability).toEqual({
      status: "ok",
      rooms: [
        {
          room_type: "DELUXE_KING",
          available: 1,
          price_per_night: 249,
          total: 249,
        },
      ],
    });
  });

  it("answers duplicate with the first ref for the same conversation and other dates", async () => {
    const { hotel } = await emptyHotelWithStorage();
    const first = await hotel.book({
      conversation_id: "conv-7",
      room_type: "HARBOUR_SUITE",
      check_in: "2026-12-25",
      check_out: "2026-12-26",
      guest_last_name: "Fahim",
    });
    const second = await hotel.book({
      conversation_id: "conv-7",
      room_type: "HARBOUR_SUITE",
      check_in: "2026-12-27",
      check_out: "2026-12-28",
      guest_last_name: "Fahim",
    });
    expect(second).toEqual({
      status: "duplicate",
      booking_ref: confirmedRef(first),
    });
  });

  it("books normally when the conversation_id is `constructor`", async () => {
    const { hotel } = await emptyHotelWithStorage();
    const args = {
      conversation_id: "constructor",
      room_type: "STANDARD_QUEEN",
      check_in: "2026-12-25",
      check_out: "2026-12-26",
      guest_last_name: "Gallo",
    };
    const first = await hotel.book(args);
    const replay = await hotel.book(args);
    expect(first).toEqual({
      status: "confirmed",
      booking_ref: expect.any(String),
    });
    expect(replay).toEqual(first);
  });

  it("getBooking finds a fresh booking by its ref and surname", async () => {
    const { hotel } = await emptyHotelWithStorage();
    const result = await hotel.book({
      conversation_id: "conv-8",
      room_type: "HARBOUR_SUITE",
      check_in: "2026-12-25",
      check_out: "2026-12-27",
      guest_last_name: "Haddad",
    });
    const found = await hotel.getBooking({
      booking_ref: confirmedRef(result),
      guest_last_name: "Haddad",
    });
    expect(found).toEqual({
      status: "found",
      booking: {
        booking_ref: confirmedRef(result),
        room_type: "HARBOUR_SUITE",
        check_in: "2026-12-25",
        check_out: "2026-12-27",
      },
    });
  });

  it("answers invalid for a bad payload without ever writing storage", async () => {
    const { hotel, storage } = await emptyHotelWithStorage();
    const putSpy = vi.spyOn(storage, "put");
    const result = await hotel.book({
      conversation_id: "conv-9",
      room_type: "PENTHOUSE",
      check_in: "2026-12-25",
      check_out: "2026-12-26",
      guest_last_name: "Iversen",
    });
    expect(result).toEqual({ status: "invalid" });
    expect(putSpy).not.toHaveBeenCalled();
  });

  it("calls put exactly once per new booking", async () => {
    const { hotel, storage } = await emptyHotelWithStorage();
    const putSpy = vi.spyOn(storage, "put");
    const args = {
      room_type: "DELUXE_KING",
      check_in: "2026-12-25",
      check_out: "2026-12-26",
      guest_last_name: "Jansen",
    };
    await hotel.book({ ...args, conversation_id: "conv-10" });
    expect(putSpy).toHaveBeenCalledTimes(1);
    // A replay is not a new booking: nothing is written again.
    await hotel.book({ ...args, conversation_id: "conv-10" });
    expect(putSpy).toHaveBeenCalledTimes(1);
    await hotel.book({ ...args, conversation_id: "conv-11" });
    expect(putSpy).toHaveBeenCalledTimes(2);
  });

  // Bytes pick ref chars by index into the ref alphabet, which begins
  // "ABCDEFGH...": 0,1,2,3 spell the taken ref TV-ABCD and 4,5,6,7 spell
  // TV-EFGH, so the spy can force collisions deterministically.
  it("books under a different ref when a random pick collides with a taken one", async () => {
    const { hotel } = await hotelWithState({
      booked: {},
      bookings: { "TV-ABCD": SMITH_BOOKING },
      byConversation: {},
    });
    const picks = [
      [0, 1, 2, 3],
      [4, 5, 6, 7],
    ];
    vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
      (array as Uint8Array).set(picks.shift() ?? [4, 5, 6, 7]);
      return array;
    });
    const result = await hotel.book({
      conversation_id: "conv-12",
      room_type: "STANDARD_QUEEN",
      check_in: "2026-12-25",
      check_out: "2026-12-26",
      guest_last_name: "Kowalski",
    });
    expect(result).toEqual({ status: "confirmed", booking_ref: "TV-EFGH" });
  });

  it("rejects with booking_ref_exhausted after five colliding picks and leaves the state unchanged", async () => {
    const { hotel, storage } = await hotelWithState({
      booked: {},
      bookings: { "TV-ABCD": SMITH_BOOKING },
      byConversation: {},
    });
    const before = JSON.stringify(await storage.get(HOTEL_STATE_KEY));
    const randomSpy = vi
      .spyOn(crypto, "getRandomValues")
      .mockImplementation((array) => {
        (array as Uint8Array).set([0, 1, 2, 3]);
        return array;
      });
    await expect(
      hotel.book({
        conversation_id: "conv-13",
        room_type: "STANDARD_QUEEN",
        check_in: "2026-12-25",
        check_out: "2026-12-26",
        guest_last_name: "Lindqvist",
      }),
    ).rejects.toThrow("booking_ref_exhausted");
    expect(randomSpy).toHaveBeenCalledTimes(5);
    expect(JSON.stringify(await storage.get(HOTEL_STATE_KEY))).toBe(before);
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
