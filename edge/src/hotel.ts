import { StatefulActor } from "@telnyx/edge-runtime";
import { z } from "zod";
import { todayInSydney } from "./guest";
import { HOTEL_STATE_KEY } from "./keys";
import { log } from "./log";
import { normalizeSurname } from "./surname";

/** AUD price per night for each room type (docs/contracts.md, Room types). */
const ROOM_TYPES = {
  STANDARD_QUEEN: 189,
  DELUXE_KING: 249,
  HARBOUR_SUITE: 429,
} as const;

/** Rooms the hotel can sell per room type and night. */
const ROOMS_PER_TYPE = 2;

/** Days a booking is kept after checkout; 7 is a demo setting, a real hotel sets its own retention policy. */
export const RETENTION_DAYS = 7;

/** Any stay is capped this many nights out, so nights loops stay bounded. */
const MAX_STAY_NIGHTS = 30;

/** ms per day; every date here is a plain UTC date string, never a wall clock. */
const MS_PER_DAY = 86_400_000;

/** ms ping() puts on the first alarm, so a fresh actor audits within minutes. */
const ARM_DELAY_MS = 2 * 60_000;

/** ms the audit waits before retrying after a failed run. */
const RETRY_DELAY_MS = 60 * 60_000;

type RoomType = keyof typeof ROOM_TYPES;

export const ALL_ROOM_TYPES = Object.keys(ROOM_TYPES) as RoomType[];

/** One confirmed booking as stored in the Actor state (docs/contracts.md). */
type Booking = {
  booking_ref: string;
  room_type: RoomType;
  check_in: string;
  check_out: string;
  guest_last_name: string;
  conversation_id: string;
};

/** Actor state under HOTEL_STATE_KEY; "booked" holds nights sold per room type. */
type HotelState = {
  booked: Record<string, number>;
  bookings: Record<string, Booking>;
  byConversation: Record<string, string>;
};

/** The one `ctx.storage` shape the actor's helpers rely on, alarms included. */
type ActorStorage = {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(when: number): Promise<void>;
};

/** Result of `availability`: either a rejection or one row per requested type. */
type AvailabilityResult =
  | { status: "invalid" }
  | {
      status: "ok";
      rooms: {
        room_type: RoomType;
        available: number;
        price_per_night: number;
        total: number;
      }[];
    };

/** Result of `getBooking`; "not_found" covers wrong name and unknown ref alike (AGENTS A5). */
type GetBookingResult =
  | { status: "not_found" }
  | {
      status: "found";
      booking: {
        booking_ref: string;
        room_type: RoomType;
        check_in: string;
        check_out: string;
      };
    };

/** Result of `book`: confirmed with its ref, an idempotent duplicate, or a rejection. */
export type BookResult =
  | { status: "confirmed"; booking_ref: string }
  | { status: "duplicate"; booking_ref: string }
  | { status: "unavailable" }
  | { status: "invalid" };

/**
 * Read one entry of a plain record without hitting prototype built-ins:
 * state comes back from storage as objects, so `record["constructor"]`
 * would silently return Object's constructor instead of undefined.
 */
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Equality in the shared surname comparison form (edge/src/surname.ts): how booking surnames are matched. */
export function sameName(a: string, b: string): boolean {
  return normalizeSurname(a) === normalizeSurname(b);
}

/** Characters a booking ref may use (docs/contracts.md): uppercase base32, no lookalikes. */
const REF_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * A ref not taken yet: "TV-" plus 4 random alphabet chars, up to 5 picks;
 * null when every pick collided, so the caller can fail without looping.
 */
export function freshBookingRef(
  bookings: Record<string, Booking>,
): string | null {
  const bytes = new Uint8Array(4);
  for (let attempt = 0; attempt < 5; attempt++) {
    crypto.getRandomValues(bytes);
    let ref = "TV-";
    for (const byte of bytes) {
      // 256 % 32 = 0, so plain % picks every character with equal odds.
      ref += REF_ALPHABET[byte % REF_ALPHABET.length];
    }
    if (own(bookings, ref) === undefined) {
      return ref;
    }
  }
  return null;
}

/** Fresh empty state; a function so no caller can share a mutable object. */
function emptyState(): HotelState {
  return { booked: {}, bookings: {}, byConversation: {} };
}

/** Stored state or a fresh empty one; no transaction, single plain read. */
async function readState(storage: ActorStorage): Promise<HotelState> {
  return (await storage.get<HotelState>(HOTEL_STATE_KEY)) ?? emptyState();
}

/**
 * State without past data — night counters before today, bookings whose
 * checkout is past RETENTION_DAYS and their conversation index entries — or
 * null when nothing is old, the audit's idempotent short-circuit.
 */
export function pruneState(
  state: HotelState,
  today: string,
): HotelState | null {
  const next = structuredClone(state);
  let removed = false;
  for (const key of Object.keys(next.booked)) {
    const [date] = key.split("|");
    if (date < today) {
      delete next.booked[key];
      removed = true;
    }
  }
  const keepFrom = addDays(today, -RETENTION_DAYS);
  for (const ref of Object.keys(next.bookings)) {
    const booking = own(next.bookings, ref);
    if (booking !== undefined && booking.check_out < keepFrom) {
      delete next.bookings[ref];
      removed = true;
    }
  }
  for (const conversationId of Object.keys(next.byConversation)) {
    const ref = own(next.byConversation, conversationId);
    if (ref === undefined || own(next.bookings, ref) === undefined) {
      delete next.byConversation[conversationId];
      removed = true;
    }
  }
  return removed ? next : null;
}

/** Night counter key: one entry per date and room type actually sold. */
function nightKey(date: string, roomType: RoomType): string {
  return `${date}|${roomType}`;
}

/** Free rooms of one type on one night. */
function freeRooms(
  state: HotelState,
  date: string,
  roomType: RoomType,
): number {
  return ROOMS_PER_TYPE - (own(state.booked, nightKey(date, roomType)) ?? 0);
}

/** Fewest free rooms across the stay's nights: that is what a booking needs. */
function minFreeRooms(
  state: HotelState,
  checkIn: string,
  nights: number,
  roomType: RoomType,
): number {
  let lowest = ROOMS_PER_TYPE;
  for (let night = 0; night < nights; night++) {
    lowest = Math.min(
      lowest,
      freeRooms(state, addDays(checkIn, night), roomType),
    );
  }
  return lowest;
}

/** Shift an ISO date by n days with pure UTC arithmetic (no DST edge cases in raw strings). */
export function addDays(isoDate: string, n: number): string {
  const shifted = Date.parse(`${isoDate}T00:00:00Z`) + n * MS_PER_DAY;
  return new Date(shifted).toISOString().slice(0, 10);
}

/**
 * Next audit time: 03:00:00+10:00 on tomorrow's Sydney date. The offset is
 * fixed on purpose — it is 04:00 local during daylight saving — so no
 * timezone library and no DST case split are needed.
 */
export function nextRunAt(now: Date): number {
  return Date.parse(`${addDays(todayInSydney(now), 1)}T03:00:00+10:00`);
}

/** Whole nights between two ISO dates; validStay guarantees a positive integer. */
function nightsBetween(checkIn: string, checkOut: string): number {
  const inMs = Date.parse(`${checkIn}T00:00:00Z`);
  const outMs = Date.parse(`${checkOut}T00:00:00Z`);
  return (outMs - inMs) / MS_PER_DAY;
}

/** Hotel policy window: 1+ nights, none in the past, checkout within 30 days. */
function validStay(checkIn: string, checkOut: string, today: string): boolean {
  return (
    checkIn < checkOut &&
    checkIn >= today &&
    checkOut <= addDays(today, MAX_STAY_NIGHTS)
  );
}

const availabilityArgs = z.object({
  check_in: z.iso.date(),
  check_out: z.iso.date(),
  room_type: z.enum(ALL_ROOM_TYPES).nullish(),
  // Trace-only correlation id from the platform's _meta; never authorization (AGENTS A5).
  conversation_id: z.string().min(1).nullish(),
});

/** Booking ref format the hotel issues: TV- plus 4 uppercase base32 chars (docs/contracts.md). */
const BOOKING_REF = /^TV-[A-Z2-7]{4}$/;

const getBookingArgs = z.object({
  // Refs outside the contract format can never be one of ours; "constructor"
  // and friends must fail here, before any state lookup (AGENTS A5).
  booking_ref: z.string().regex(BOOKING_REF),
  guest_last_name: z.string().min(1),
  // Trace-only correlation id from the platform's _meta; never authorization (AGENTS A5).
  conversation_id: z.string().min(1).nullish(),
});

export const bookArgs = z.object({
  conversation_id: z.string().min(1),
  room_type: z.enum(ALL_ROOM_TYPES),
  check_in: z.iso.date(),
  check_out: z.iso.date(),
  guest_last_name: z.string().min(1),
});

/**
 * The hotel's single inventory: 3 room types, 2 rooms each, 30 nights out.
 * The only writers are book() and alarm(); alarm() just deletes past data
 * and, as a StatefulActor alarm handler, is not remote-callable, so exactly
 * these methods plus book() are remote-callable by design; helpers stay
 * module-level so callers cannot reach them.
 */
export class HotelInventory extends StatefulActor {
  /** The only clock reads go through; protected, so outside callers cannot fake it. */
  protected now(): Date {
    return new Date();
  }

  /**
   * Availability per room type for a stay; invalid input or stays outside
   * policy get "invalid". One actor.availability line per call, like book.
   */
  async availability(input: unknown): Promise<AvailabilityResult> {
    const startedAt = Date.now();
    // Only a parsed id is ever logged, so an unparseable input logs null.
    let traceId: string | null = null;
    try {
      const parsed = availabilityArgs.safeParse(input);
      if (!parsed.success) {
        log("actor.availability", {
          level: "warn",
          node: "hotel",
          outcome: "bad_payload",
          latency_ms: Date.now() - startedAt,
        });
        return { status: "invalid" };
      }
      const { check_in, check_out, room_type, conversation_id } = parsed.data;
      traceId = conversation_id ?? null;
      if (!validStay(check_in, check_out, todayInSydney(this.now()))) {
        log("actor.availability", {
          level: "info",
          conversation_id: traceId,
          node: "hotel",
          outcome: "invalid",
          latency_ms: Date.now() - startedAt,
        });
        return { status: "invalid" };
      }
      const state = await readState(this.ctx.storage);
      const nights = nightsBetween(check_in, check_out);
      const types = room_type ? [room_type] : ALL_ROOM_TYPES;
      log("actor.availability", {
        level: "info",
        conversation_id: traceId,
        node: "hotel",
        outcome: "ok",
        latency_ms: Date.now() - startedAt,
      });
      return {
        status: "ok",
        rooms: types.map((type) => ({
          room_type: type,
          available: minFreeRooms(state, check_in, nights, type),
          price_per_night: ROOM_TYPES[type],
          total: ROOM_TYPES[type] * nights,
        })),
      };
    } catch (err) {
      log("actor.availability", {
        level: "error",
        conversation_id: traceId,
        node: "hotel",
        outcome: "actor_error",
        error: err instanceof Error ? `${err.name}: ${err.message}` : "unknown",
        latency_ms: Date.now() - startedAt,
      });
      throw err;
    }
  }

  /**
   * Look up a booking; ref and surname together, or the answer is not_found
   * (AGENTS A5). One actor.get_booking line per call, like book.
   */
  async getBooking(input: unknown): Promise<GetBookingResult> {
    const startedAt = Date.now();
    // Only a parsed id is ever logged, so an unparseable input logs null.
    let traceId: string | null = null;
    try {
      const parsed = getBookingArgs.safeParse(input);
      if (!parsed.success) {
        log("actor.get_booking", {
          level: "warn",
          node: "hotel",
          outcome: "bad_payload",
          latency_ms: Date.now() - startedAt,
        });
        return { status: "not_found" };
      }
      const { booking_ref, guest_last_name, conversation_id } = parsed.data;
      traceId = conversation_id ?? null;
      const booking = own(
        (await readState(this.ctx.storage)).bookings,
        booking_ref,
      );
      if (
        booking === undefined ||
        !sameName(booking.guest_last_name, guest_last_name)
      ) {
        // Same answer for unknown ref and wrong surname: nothing to leak.
        log("actor.get_booking", {
          level: "info",
          conversation_id: traceId,
          node: "hotel",
          outcome: "not_found",
          latency_ms: Date.now() - startedAt,
        });
        return { status: "not_found" };
      }
      log("actor.get_booking", {
        level: "info",
        conversation_id: traceId,
        node: "hotel",
        outcome: "ok",
        latency_ms: Date.now() - startedAt,
      });
      return {
        status: "found",
        booking: {
          booking_ref: booking.booking_ref,
          room_type: booking.room_type,
          check_in: booking.check_in,
          check_out: booking.check_out,
        },
      };
    } catch (err) {
      log("actor.get_booking", {
        level: "error",
        conversation_id: traceId,
        node: "hotel",
        outcome: "actor_error",
        error: err instanceof Error ? `${err.name}: ${err.message}` : "unknown",
        latency_ms: Date.now() - startedAt,
      });
      throw err;
    }
  }

  /** Book a stay: with the nightly alarm() one of the only two writes (AGENTS B1), idempotent per conversation_id. */
  async book(input: unknown): Promise<BookResult> {
    const startedAt = Date.now();
    // Only a parsed, validated id is logged; a bad payload logs null so
    // unvalidated strings never appear as ids.
    let conversationIdForLog: string | null = null;
    try {
      const parsed = bookArgs.safeParse(input);
      if (!parsed.success) {
        log("actor.book", {
          level: "warn",
          node: "hotel",
          outcome: "bad_payload",
          latency_ms: Date.now() - startedAt,
        });
        return { status: "invalid" };
      }
      const {
        conversation_id,
        room_type,
        check_in,
        check_out,
        guest_last_name,
      } = parsed.data;
      conversationIdForLog = conversation_id;
      if (!validStay(check_in, check_out, todayInSydney(this.now()))) {
        log("actor.book", {
          level: "info",
          conversation_id,
          node: "hotel",
          outcome: "invalid",
          latency_ms: Date.now() - startedAt,
        });
        return { status: "invalid" };
      }
      const state = await readState(this.ctx.storage);
      const existingRef = own(state.byConversation, conversation_id);
      if (existingRef !== undefined) {
        const existing = own(state.bookings, existingRef);
        const isReplay =
          existing !== undefined &&
          existing.room_type === room_type &&
          existing.check_in === check_in &&
          existing.check_out === check_out &&
          sameName(existing.guest_last_name, guest_last_name);
        log("actor.book", {
          level: "info",
          conversation_id,
          node: "hotel",
          outcome: isReplay ? "confirmed" : "duplicate",
          latency_ms: Date.now() - startedAt,
        });
        return isReplay
          ? { status: "confirmed", booking_ref: existingRef }
          : { status: "duplicate", booking_ref: existingRef };
      }
      const nights = nightsBetween(check_in, check_out);
      if (minFreeRooms(state, check_in, nights, room_type) < 1) {
        log("actor.book", {
          level: "info",
          conversation_id,
          node: "hotel",
          outcome: "unavailable",
          latency_ms: Date.now() - startedAt,
        });
        return { status: "unavailable" };
      }
      const ref = freshBookingRef(state.bookings);
      if (ref === null) {
        // Five collisions on 32^4 refs means the generator or state is
        // broken, so fail loudly instead of looping forever.
        throw new Error("booking_ref_exhausted");
      }
      // Real actor storage may hand back its cached object, so book() works
      // on a copy: a failed put must not leave counters changed in memory.
      const next = structuredClone(state);
      for (let night = 0; night < nights; night++) {
        const key = nightKey(addDays(check_in, night), room_type);
        next.booked[key] = (own(next.booked, key) ?? 0) + 1;
      }
      next.bookings[ref] = {
        booking_ref: ref,
        room_type,
        check_in,
        check_out,
        guest_last_name,
        conversation_id,
      };
      next.byConversation[conversation_id] = ref;
      // Counters, booking and idempotency key land in one put together, so
      // a failure cannot leave half a booking behind; alarm() writes the
      // same whole state the same way when it deletes past data (AGENTS B1).
      await this.ctx.storage.put(HOTEL_STATE_KEY, next);
      log("actor.book", {
        level: "info",
        conversation_id,
        node: "hotel",
        outcome: "confirmed",
        latency_ms: Date.now() - startedAt,
      });
      return { status: "confirmed", booking_ref: ref };
    } catch (err) {
      log("actor.book", {
        level: "error",
        conversation_id: conversationIdForLog,
        node: "hotel",
        outcome: "actor_error",
        error: err instanceof Error ? `${err.name}: ${err.message}` : "unknown",
        latency_ms: Date.now() - startedAt,
      });
      throw err;
    }
  }

  /**
   * Nightly audit: drop past data in one put, then re-arm for the next
   * 03:00 Sydney. Never throws: alarms are at-least-once and a thrown
   * handler is retried 3 times then deleted (docs: stateful-actors/alarms,
   * "Delivery contract"), so failure handling stays inside this method.
   */
  override async alarm(): Promise<void> {
    const startedAt = Date.now();
    try {
      const today = todayInSydney(this.now());
      const next = pruneState(await readState(this.ctx.storage), today);
      if (next) {
        // Deletions and today's counters that stay land in one put together,
        // same as book(), so a failure leaves the state untouched.
        await this.ctx.storage.put(HOTEL_STATE_KEY, next);
      }
      await this.ctx.storage.setAlarm(nextRunAt(this.now()));
      log("actor.alarm", {
        level: "info",
        conversation_id: null,
        node: "hotel",
        outcome: next ? "pruned" : "ok",
        latency_ms: Date.now() - startedAt,
      });
    } catch (err) {
      log("actor.alarm", {
        level: "error",
        conversation_id: null,
        node: "hotel",
        outcome: "actor_error",
        error: err instanceof Error ? `${err.name}: ${err.message}` : "unknown",
        latency_ms: Date.now() - startedAt,
      });
      try {
        await this.ctx.storage.setAlarm(this.now().getTime() + RETRY_DELAY_MS);
      } catch (reArmError) {
        // Neither the prune nor the retry could be scheduled; the next ping
        // re-arms the audit anyway because getAlarm() answers null.
        log("actor.alarm", {
          level: "error",
          conversation_id: null,
          node: "hotel",
          outcome: "actor_error",
          error:
            reArmError instanceof Error
              ? `${reArmError.name}: ${reArmError.message}`
              : "unknown",
          latency_ms: Date.now() - startedAt,
        });
      }
    }
  }

  /**
   * Cheap Actor reachability probe the /health route uses; health semantics
   * stay "reachable", so arming failures only log, never fail the probe.
   * Also arms the nightly alarm when none is set: a fresh actor otherwise
   * has nothing scheduled.
   */
  async ping(): Promise<"ok"> {
    try {
      if ((await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(this.now().getTime() + ARM_DELAY_MS);
      }
    } catch (err) {
      log("actor.alarm", {
        level: "error",
        conversation_id: null,
        node: "hotel",
        outcome: "actor_error",
        error: err instanceof Error ? `${err.name}: ${err.message}` : "unknown",
      });
    }
    return "ok";
  }
}
