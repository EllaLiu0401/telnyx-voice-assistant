import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addDays,
  type BookResult,
  HotelInventory,
  nextRunAt,
  pruneState,
  RETENTION_DAYS,
} from "../src/hotel";
import { HOTEL_STATE_KEY } from "../src/keys";

/**
 * Map-backed stand-in for ctx.storage. It clones on every get and put, the
 * way a real actor storage hands back separate copies, so shared-reference
 * bugs fail here instead of corrupting an in-memory cache silently.
 */
function makeStorage() {
  const map = new Map<string, unknown>();
  let alarmAt: number | null = null;
  return {
    get: (key: string): Promise<unknown> =>
      Promise.resolve(structuredClone(map.get(key))),
    put: (key: string, value: unknown): Promise<void> => {
      map.set(key, structuredClone(value));
      return Promise.resolve();
    },
    getAlarm: (): Promise<number | null> => Promise.resolve(alarmAt),
    setAlarm: (when: number): Promise<void> => {
      alarmAt = when;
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

  it("finds O'Brien through lenient forms of the same surname, never for another", async () => {
    const { hotel } = await hotelWithState({
      booked: {},
      bookings: {
        "TV-OBRI": {
          booking_ref: "TV-OBRI",
          room_type: "STANDARD_QUEEN",
          check_in: "2026-12-25",
          check_out: "2026-12-28",
          guest_last_name: "O'Brien",
          conversation_id: "conv-seed",
        },
      },
      byConversation: {},
    });
    const expected = {
      status: "found",
      booking: {
        booking_ref: "TV-OBRI",
        room_type: "STANDARD_QUEEN",
        check_in: "2026-12-25",
        check_out: "2026-12-28",
      },
    };
    for (const surname of ["O'Brien", "Obrien", "OBRIEN", "o'brien"]) {
      const result = await hotel.getBooking({
        booking_ref: "TV-OBRI",
        guest_last_name: surname,
      });
      expect(result).toEqual(expected);
    }
    const wrong = await hotel.getBooking({
      booking_ref: "TV-OBRI",
      guest_last_name: "Jones",
    });
    expect(wrong).toEqual({ status: "not_found" });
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

  it("replays as confirmed across lenient surname forms of the same stay", async () => {
    const { hotel } = await emptyHotelWithStorage();
    const args = {
      conversation_id: "conv-7b",
      room_type: "HARBOUR_SUITE",
      check_in: "2026-12-25",
      check_out: "2026-12-26",
      guest_last_name: "O'Brien",
    };
    const first = await hotel.book(args);
    const replay = await hotel.book({ ...args, guest_last_name: "Obrien" });
    expect(replay.status).toBe("confirmed");
    expect(replay).toEqual(first);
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

describe("HotelInventory read logging", () => {
  let stdoutLines: string[];
  let stderrLines: string[];

  beforeEach(() => {
    stdoutLines = [];
    stderrLines = [];
    vi.spyOn(console, "log").mockImplementation((line) =>
      stdoutLines.push(String(line)),
    );
    vi.spyOn(console, "error").mockImplementation((line) =>
      stderrLines.push(String(line)),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Parsed log lines, stdout and stderr together, in order. */
  function parsedLines(): Record<string, unknown>[] {
    return [...stdoutLines, ...stderrLines].map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
  }

  /** Hotel whose every storage read fails, so the catch-all logging path runs. */
  function brokenStorageHotel(): TestHotel {
    const storage = {
      get: () => Promise.reject(new Error("storage down")),
      put: async () => undefined,
    };
    return new TestHotel({ storage } as never, {} as never);
  }

  const ELEVEN_FIELDS = [
    "ts",
    "level",
    "event",
    "conversation_id",
    "caller_masked",
    "node",
    "outcome",
    "latency_ms",
    "error",
    "booking_enabled",
    "guest_status",
  ];

  it("logs one actor.availability ok line carrying the conversation id and all 11 fields", async () => {
    await emptyHotel().availability({
      check_in: "2026-12-25",
      check_out: "2026-12-28",
      conversation_id: "conv-a-1",
    });

    expect(stdoutLines).toHaveLength(1);
    expect(parsedLines()[0]).toEqual(
      expect.objectContaining({
        level: "info",
        event: "actor.availability",
        conversation_id: "conv-a-1",
        node: "hotel",
        outcome: "ok",
        latency_ms: expect.any(Number),
        error: null,
      }),
    );
    expect(Object.keys(parsedLines()[0])).toEqual(ELEVEN_FIELDS);
  });

  it("logs actor.availability invalid for an out-of-policy stay and bad_payload for garbage input", async () => {
    await emptyHotel().availability({
      check_in: "2026-12-19",
      check_out: "2026-12-28",
      conversation_id: "conv-a-2",
    });
    await emptyHotel().availability({ check_in: "nope" });

    const invalidLine = JSON.parse(stdoutLines[0]) as Record<string, unknown>;
    expect(invalidLine).toMatchObject({
      level: "info",
      event: "actor.availability",
      conversation_id: "conv-a-2",
      outcome: "invalid",
    });
    const parsedError = JSON.parse(stderrLines[0]) as Record<string, unknown>;
    expect(parsedError).toMatchObject({
      level: "warn",
      event: "actor.availability",
      conversation_id: null,
      outcome: "bad_payload",
    });
  });

  it("logs actor.availability actor_error and rethrows when the storage read fails", async () => {
    await expect(
      brokenStorageHotel().availability({
        check_in: "2026-12-25",
        check_out: "2026-12-28",
        conversation_id: "conv-a-3",
      }),
    ).rejects.toThrow("storage down");

    expect(stderrLines).toHaveLength(1);
    expect(parsedLines()[0]).toMatchObject({
      level: "error",
      event: "actor.availability",
      conversation_id: "conv-a-3",
      outcome: "actor_error",
    });
    expect(String(parsedLines()[0].error)).toContain("storage down");
  });

  it("logs one actor.get_booking line per lookup: ok for found, not_found for missing or wrong surname", async () => {
    const hotel = await seededHotel();
    await hotel.getBooking({
      booking_ref: "TV-ABCD",
      guest_last_name: "Smith",
      conversation_id: "conv-g-1",
    });
    await hotel.getBooking({
      booking_ref: "TV-ABCD",
      guest_last_name: "Jones",
      conversation_id: "conv-g-1",
    });

    expect(stdoutLines).toHaveLength(2);
    expect(parsedLines().map((line) => line.outcome)).toEqual([
      "ok",
      "not_found",
    ]);
    expect(
      parsedLines().every((line) => line.conversation_id === "conv-g-1"),
    ).toBe(true);
    for (const line of [...stdoutLines, ...stderrLines]) {
      expect(line).not.toContain("Smith");
      expect(line).not.toContain("Jones");
    }
  });

  it("logs actor.get_booking bad_payload but still answers not_found for a ref outside the format", async () => {
    const result = await emptyHotel().getBooking({
      booking_ref: "constructor",
      guest_last_name: "Smith",
      conversation_id: "conv-g-2",
    });

    expect(result).toEqual({ status: "not_found" });
    expect(stderrLines).toHaveLength(1);
    expect(parsedLines()[0]).toMatchObject({
      level: "warn",
      event: "actor.get_booking",
      conversation_id: null,
      node: "hotel",
      outcome: "bad_payload",
    });
  });

  it("logs actor.get_booking actor_error and rethrows when the storage read fails", async () => {
    await expect(
      brokenStorageHotel().getBooking({
        booking_ref: "TV-ABCD",
        guest_last_name: "Smith",
        conversation_id: "conv-g-3",
      }),
    ).rejects.toThrow("storage down");

    expect(stderrLines).toHaveLength(1);
    expect(parsedLines()[0]).toMatchObject({
      level: "error",
      event: "actor.get_booking",
      conversation_id: "conv-g-3",
      outcome: "actor_error",
    });
  });

  it("logs a null conversation id when the read calls carry none", async () => {
    await emptyHotel().availability({
      check_in: "2026-12-25",
      check_out: "2026-12-28",
    });
    expect(parsedLines()[0].conversation_id).toBeNull();
  });
});

describe("HotelInventory book logging", () => {
  let stdoutLines: string[];
  let stderrLines: string[];

  beforeEach(() => {
    stdoutLines = [];
    stderrLines = [];
    vi.spyOn(console, "log").mockImplementation((line) =>
      stdoutLines.push(String(line)),
    );
    vi.spyOn(console, "error").mockImplementation((line) =>
      stderrLines.push(String(line)),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Parsed log lines, stdout and stderr together, in order. */
  function parsedLines(): Record<string, unknown>[] {
    return [...stdoutLines, ...stderrLines].map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
  }

  /** Parsed actor.book lines, stdout and stderr together, in call order. */
  function bookLines(): Record<string, unknown>[] {
    return parsedLines().filter(
      (entry) => entry.event === "actor.book" && entry.node === "hotel",
    );
  }

  it("names the outcome that happened instead of ok for all (O2)", async () => {
    const { hotel } = await emptyHotelWithStorage();
    const stay = {
      room_type: "DELUXE_KING",
      check_in: "2026-12-25",
      check_out: "2026-12-26",
      guest_last_name: "Marek",
    };
    await hotel.book({ ...stay, conversation_id: "conv-b-1" });
    await hotel.book({ ...stay, conversation_id: "conv-b-1" });
    await hotel.book({
      ...stay,
      conversation_id: "conv-b-1",
      check_in: "2026-12-27",
      check_out: "2026-12-28",
    });
    await hotel.book({
      ...stay,
      guest_last_name: "Nowak",
      conversation_id: "conv-b-2",
    });
    await hotel.book({
      ...stay,
      guest_last_name: "Ortiz",
      conversation_id: "conv-b-3",
    });
    await hotel.book({
      ...stay,
      check_in: "2026-12-19",
      check_out: "2026-12-20",
      conversation_id: "conv-b-4",
    });
    await hotel.book({
      ...stay,
      conversation_id: "conv-b-5",
      room_type: "PENTHOUSE",
    });

    expect(bookLines()).toHaveLength(7);
    expect(
      bookLines().map((line) => [
        line.outcome,
        line.conversation_id,
        line.node,
      ]),
    ).toEqual([
      ["confirmed", "conv-b-1", "hotel"],
      ["confirmed", "conv-b-1", "hotel"],
      ["duplicate", "conv-b-1", "hotel"],
      ["confirmed", "conv-b-2", "hotel"],
      ["unavailable", "conv-b-3", "hotel"],
      ["invalid", "conv-b-4", "hotel"],
      ["bad_payload", null, "hotel"],
    ]);
    for (const line of [...stdoutLines, ...stderrLines]) {
      expect(line).not.toContain("Marek");
      expect(line).not.toContain("Nowak");
    }
  });

  it("keeps bad_payload on stderr at warn and the rest on stdout at info", async () => {
    const { hotel } = await emptyHotelWithStorage();
    const stay = {
      room_type: "DELUXE_KING",
      check_in: "2026-12-25",
      check_out: "2026-12-26",
      guest_last_name: "Petit",
    };
    await hotel.book({ ...stay, conversation_id: "conv-b-6" });
    await hotel.book({
      ...stay,
      conversation_id: "conv-b-7",
      room_type: "PENTHOUSE",
    });

    expect(stdoutLines).toHaveLength(1);
    expect(JSON.parse(stdoutLines[0])).toMatchObject({
      level: "info",
      event: "actor.book",
      outcome: "confirmed",
    });
    expect(stderrLines).toHaveLength(1);
    expect(JSON.parse(stderrLines[0])).toMatchObject({
      level: "warn",
      event: "actor.book",
      outcome: "bad_payload",
    });
  });
});

describe("pruneState", () => {
  // The pinned clock's Sydney date, so the prune window is exact.
  const TODAY = "2026-12-20";

  /** A stored booking checking out on checkOut, one night long. */
  function storedBooking(
    ref: string,
    checkOut: string,
    conversationId: string,
  ) {
    return {
      booking_ref: ref,
      room_type: "STANDARD_QUEEN" as const,
      check_in: addDays(checkOut, -1),
      check_out: checkOut,
      guest_last_name: "Okada",
      conversation_id: conversationId,
    };
  }

  it("drops yesterday's night counter and keeps today's and future ones", () => {
    const next = pruneState(
      {
        booked: {
          "2026-12-19|STANDARD_QUEEN": 1,
          "2026-12-20|DELUXE_KING": 2,
          "2026-12-21|HARBOUR_SUITE": 1,
        },
        bookings: {},
        byConversation: {},
      },
      TODAY,
    );
    expect(next?.booked).toEqual({
      "2026-12-20|DELUXE_KING": 2,
      "2026-12-21|HARBOUR_SUITE": 1,
    });
  });

  it("drops a booking whose check_out is past retention, keeps check_out exactly today-7", () => {
    // Retention edge: RETENTION_DAYS ago is still kept, one day older goes.
    const old = storedBooking(
      "TV-OLD1",
      addDays(TODAY, -RETENTION_DAYS - 1),
      "conv-old",
    );
    const kept = storedBooking(
      "TV-KEPT",
      addDays(TODAY, -RETENTION_DAYS),
      "conv-kept",
    );
    const future = storedBooking("TV-NEW1", addDays(TODAY, 1), "conv-new");
    const next = pruneState(
      {
        booked: {},
        bookings: { "TV-OLD1": old, "TV-KEPT": kept, "TV-NEW1": future },
        byConversation: {
          "conv-old": "TV-OLD1",
          "conv-kept": "TV-KEPT",
          "conv-new": "TV-NEW1",
        },
      },
      TODAY,
    );
    expect(next?.bookings).toEqual({ "TV-KEPT": kept, "TV-NEW1": future });
    expect(next?.byConversation).toEqual({
      "conv-kept": "TV-KEPT",
      "conv-new": "TV-NEW1",
    });
  });

  it("drops a byConversation entry only when its booking is gone", () => {
    // An index entry outliving its booking is removed even though the
    // booking it points at was never eligible by date.
    const next = pruneState(
      {
        booked: {},
        bookings: {
          "TV-KEPT": storedBooking(
            "TV-KEPT",
            addDays(TODAY, -RETENTION_DAYS),
            "conv-kept",
          ),
        },
        byConversation: { "conv-orphan": "TV-GONE", "conv-kept": "TV-KEPT" },
      },
      TODAY,
    );
    expect(next?.byConversation).toEqual({ "conv-kept": "TV-KEPT" });
  });

  it("returns null on an already-pruned state, so pruning twice removes nothing twice", () => {
    const clean = {
      booked: { [`${TODAY}|STANDARD_QUEEN`]: 1 },
      bookings: {
        "TV-KEPT": storedBooking(
          "TV-KEPT",
          addDays(TODAY, -RETENTION_DAYS),
          "conv-kept",
        ),
      },
      byConversation: { "conv-kept": "TV-KEPT" },
    };
    expect(pruneState(clean, TODAY)).toBeNull();

    const dirty = {
      booked: { "2026-12-18|DELUXE_KING": 1, ...clean.booked },
      bookings: {
        "TV-OLD1": storedBooking(
          "TV-OLD1",
          addDays(TODAY, -RETENTION_DAYS - 1),
          "conv-old",
        ),
        ...clean.bookings,
      },
      byConversation: { "conv-old": "TV-OLD1", ...clean.byConversation },
    };
    const once = pruneState(dirty, TODAY);
    expect(once).not.toBeNull();
    expect(pruneState(once!, TODAY)).toBeNull();
  });

  it("does not mutate its input", () => {
    const input = {
      booked: { "2026-12-19|STANDARD_QUEEN": 1 },
      bookings: {
        "TV-OLD1": storedBooking(
          "TV-OLD1",
          addDays(TODAY, -RETENTION_DAYS - 1),
          "conv-old",
        ),
      },
      byConversation: { "conv-old": "TV-OLD1" },
    };
    const before = structuredClone(input);
    pruneState(input, TODAY);
    expect(input).toEqual(before);
  });
});

describe("HotelInventory alarm", () => {
  let stdoutLines: string[];
  let stderrLines: string[];

  beforeEach(() => {
    stdoutLines = [];
    stderrLines = [];
    vi.spyOn(console, "log").mockImplementation((line) =>
      stdoutLines.push(String(line)),
    );
    vi.spyOn(console, "error").mockImplementation((line) =>
      stderrLines.push(String(line)),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function parsedLines(): Record<string, unknown>[] {
    return [...stdoutLines, ...stderrLines].map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
  }

  /** Storage seeded so one audit has work to do and a second has none. */
  async function hotelWithPastData() {
    return hotelWithState({
      booked: { "2026-12-19|STANDARD_QUEEN": 1, "2026-12-20|DELUXE_KING": 2 },
      bookings: {
        "TV-OLD1": {
          booking_ref: "TV-OLD1",
          room_type: "STANDARD_QUEEN",
          check_in: "2026-12-11",
          check_out: "2026-12-12",
          guest_last_name: "Petrov",
          conversation_id: "conv-old",
        },
        "TV-KEEP": {
          booking_ref: "TV-KEEP",
          room_type: "DELUXE_KING",
          check_in: "2026-12-12",
          check_out: "2026-12-13",
          guest_last_name: "Quinn",
          conversation_id: "conv-keep",
        },
      },
      byConversation: { "conv-old": "TV-OLD1", "conv-keep": "TV-KEEP" },
    });
  }

  it("prunes the stored past in one put and re-arms at nextRunAt, logging pruned", async () => {
    const { hotel, storage } = await hotelWithPastData();
    const putSpy = vi.spyOn(storage, "put");
    const setAlarmSpy = vi.spyOn(storage, "setAlarm");

    await hotel.alarm();

    const stored = (await storage.get(HOTEL_STATE_KEY)) as {
      booked: Record<string, unknown>;
      bookings: Record<string, unknown>;
      byConversation: Record<string, unknown>;
    };
    expect(Object.keys(stored.booked)).toEqual(["2026-12-20|DELUXE_KING"]);
    expect(Object.keys(stored.bookings)).toEqual(["TV-KEEP"]);
    expect(Object.keys(stored.byConversation)).toEqual(["conv-keep"]);
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(setAlarmSpy).toHaveBeenCalledWith(
      nextRunAt(new Date("2026-12-20T01:00:00Z")),
    );
    expect(stdoutLines).toHaveLength(1);
    expect(parsedLines()[0]).toMatchObject({
      level: "info",
      event: "actor.alarm",
      conversation_id: null,
      node: "hotel",
      outcome: "pruned",
      latency_ms: expect.any(Number),
    });
  });

  it("writes nothing on a second run and logs ok", async () => {
    const { hotel, storage } = await hotelWithPastData();
    const putSpy = vi.spyOn(storage, "put");

    await hotel.alarm();
    await hotel.alarm();

    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(parsedLines().map((line) => line.outcome)).toEqual(["pruned", "ok"]);
  });

  it("resolves, logs actor_error and re-arms an hour out when the storage read throws", async () => {
    const storage = makeStorage();
    vi.spyOn(storage, "get").mockRejectedValue(new Error("storage down"));
    const setAlarmSpy = vi.spyOn(storage, "setAlarm");
    const hotel = new TestHotel({ storage } as never, {} as never);

    await expect(hotel.alarm()).resolves.toBeUndefined();

    expect(stdoutLines).toHaveLength(0);
    expect(parsedLines()).toHaveLength(1);
    expect(parsedLines()[0]).toMatchObject({
      level: "error",
      event: "actor.alarm",
      conversation_id: null,
      node: "hotel",
      outcome: "actor_error",
      latency_ms: expect.any(Number),
    });
    expect(String(parsedLines()[0].error)).toContain("storage down");
    expect(setAlarmSpy).toHaveBeenCalledTimes(1);
    expect(setAlarmSpy).toHaveBeenCalledWith(
      Date.parse("2026-12-20T01:00:00Z") + 60 * 60_000,
    );
  });
});

describe("HotelInventory ping", () => {
  let stderrLines: string[];

  beforeEach(() => {
    stderrLines = [];
    vi.spyOn(console, "error").mockImplementation((line) =>
      stderrLines.push(String(line)),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns ok and arms the first alarm two minutes out when none is set", async () => {
    const { hotel, storage } = await emptyHotelWithStorage();
    const setAlarmSpy = vi.spyOn(storage, "setAlarm");

    await expect(hotel.ping()).resolves.toBe("ok");

    expect(setAlarmSpy).toHaveBeenCalledTimes(1);
    expect(setAlarmSpy).toHaveBeenCalledWith(
      Date.parse("2026-12-20T01:00:00Z") + 2 * 60_000,
    );
  });

  it("leaves an existing alarm untouched", async () => {
    const { hotel, storage } = await emptyHotelWithStorage();
    const existing = nextRunAt(new Date("2026-12-20T01:00:00Z"));
    await storage.setAlarm(existing);
    const setAlarmSpy = vi.spyOn(storage, "setAlarm");

    await expect(hotel.ping()).resolves.toBe("ok");

    expect(setAlarmSpy).not.toHaveBeenCalled();
    expect(await storage.getAlarm()).toBe(existing);
  });

  it("still returns ok and logs actor_error when getAlarm throws", async () => {
    const storage = makeStorage();
    vi.spyOn(storage, "getAlarm").mockRejectedValue(new Error("alarm down"));
    const hotel = new TestHotel({ storage } as never, {} as never);

    await expect(hotel.ping()).resolves.toBe("ok");

    expect(stderrLines).toHaveLength(1);
    const line = JSON.parse(stderrLines[0]) as Record<string, unknown>;
    expect(line).toMatchObject({
      level: "error",
      event: "actor.alarm",
      node: "hotel",
      outcome: "actor_error",
    });
    expect(String(line.error)).toContain("alarm down");
  });
});

describe("hotel helpers", () => {
  it("addDays crosses a month and a year boundary", () => {
    expect(addDays("2026-11-30", 1)).toBe("2026-12-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("nextRunAt is always after now and on the next Sydney date at 03:00+10:00", () => {
    const morning = new Date("2026-12-20T01:00:00Z"); // Sydney 2026-12-20 12:00
    expect(nextRunAt(morning)).toBe(Date.parse("2026-12-21T03:00:00+10:00"));
    expect(nextRunAt(morning)).toBeGreaterThan(morning.getTime());
    // Just after a run: Sydney is already on the next date, so the alarm
    // targets the day after that, never backwards.
    const afterRun = new Date("2026-12-20T17:30:00Z"); // Sydney 2026-12-21 04:30
    expect(nextRunAt(afterRun)).toBe(Date.parse("2026-12-22T03:00:00+10:00"));
    expect(nextRunAt(afterRun)).toBeGreaterThan(afterRun.getTime());
  });
});
