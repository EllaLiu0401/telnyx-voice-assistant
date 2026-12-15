import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { BookingFlag } from "./flag";
import { ALL_ROOM_TYPES, type HotelInventory } from "./hotel";
import type { GuestRecord } from "./guest";
import { log, maskPhone, type Outcome } from "./log";
import { normalizeSurname } from "./surname";
import { TimeoutError } from "./timeout";

/** Server identity the initialize response announces (Implementation). */
const SERVER_NAME = "telnyxview-hotel";
const SERVER_VERSION = "0.1.0";

/** The room types HotelInventory sells; one source of truth with the actor. */
type RoomType = (typeof ALL_ROOM_TYPES)[number];

/** Room type names as they are spoken to a caller. */
const ROOM_TYPE_NAMES: Record<RoomType, string> = {
  STANDARD_QUEEN: "Standard Queen",
  DELUXE_KING: "Deluxe King",
  HARBOUR_SUITE: "Harbour Suite",
};

/** The actor surface the MCP server is allowed to call. */
export type McpHotel = Pick<
  HotelInventory,
  "availability" | "getBooking" | "book"
>;

/** Everything handleMcp needs; index.ts assembles this per request. */
export interface McpDeps {
  hotel: McpHotel;
  bearerToken: string | undefined;
  /**
   * Server-side booking switch for check_availability and book_room
   * (AGENTS D5): "false" pauses before the Actor is called; "true" and
   * "unknown" both continue, the same fail-open policy as the webhook's
   * default.
   */
  readBookingFlag: (
    conversationId: string | null,
    callerMasked: string | null,
  ) => Promise<BookingFlag>;
  /**
   * Optional guest-index writer (edge/src/guest.ts); undefined skips storing.
   * Carries the booking call's conversation id for the kv.write line (O3).
   */
  rememberGuest?: (
    callerPhone: string,
    booking: GuestRecord,
    conversationId: string | null,
  ) => Promise<void>;
}

/** Availability result type, reused from the actor so the shapes cannot drift. */
type AvailabilityResult = Awaited<ReturnType<McpHotel["availability"]>>;

/** One availability row: free rooms and prices of a single room type. */
type AvailabilityRow = Extract<
  AvailabilityResult,
  { status: "ok" }
>["rooms"][number];

/**
 * What the tool handler reports back so the single request log line can name
 * the conversation and flag the failed tool; per-request, never shared.
 */
type ToolOutcome = {
  conversation_id: string | null;
  toolFailed: boolean;
  toolError: string | null;
};

/** Result labels check_availability may write on its mcp.tool line (I-5). */
type AvailabilityLabel = "available" | "unavailable" | "invalid" | "paused";

/** Result labels book_room may write on its mcp.tool line (I-5). */
type BookLabel =
  | "confirmed"
  | "duplicate"
  | "unavailable"
  | "invalid"
  | "paused"
  | "spelling_mismatch";

/** Result labels get_booking may write on its mcp.tool line (I-5). */
type LookupLabel = "found" | "not_found" | "invalid";

/**
 * A tool body's answer: the isError-free reply to speak, plus the label the
 * per-tool mcp.tool line reports.
 */
interface ToolAnswer<L extends Outcome> {
  label: L;
  response: CallToolResult;
}

/**
 * A successful tool result: one text block the voice assistant reads out,
 * plus the raw data it summarizes.
 */
function reply(text: string, data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent: data };
}

/** A failed tool result: one text block and isError, never a 500. */
function fail(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/**
 * Constant-time bearer check: hash both sides so strings of different lengths
 * compare as fixed-length digests, and fold every byte before deciding.
 */
async function tokensMatch(
  provided: string,
  expected: string,
): Promise<boolean> {
  const encoder = new TextEncoder();
  const [providedDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const left = new Uint8Array(providedDigest);
  const right = new Uint8Array(expectedDigest);
  let diff = left.length ^ right.length;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left[i] ^ right[i];
  }
  return diff === 0;
}

/** The bearer token from the Authorization header, or null when absent. */
function bearerFrom(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header === null || !header.startsWith("Bearer ")) {
    return null;
  }
  return header.slice("Bearer ".length);
}

/** The Telnyx conversation id from request _meta, or null; only ever logged. */
function conversationIdFrom(extra: {
  _meta?: Record<string, unknown>;
}): string | null {
  const id = extra._meta?.["telnyx_conversation_id"];
  return typeof id === "string" ? id : null;
}

/** The caller number _meta carries, or null when absent or empty; never logged. */
function callerFrom(extra: { _meta?: Record<string, unknown> }): string | null {
  const caller = extra._meta?.["caller"];
  return typeof caller === "string" && caller.length > 0 ? caller : null;
}

/**
 * Bring a spoken booking ref to its canonical form: uppercase, drop spaces,
 * dots and dashes, and reinsert the single dash when TV plus the four base32
 * characters survive (docs/contracts.md, Booking reference). Everything else
 * reaches the actor unchanged and answers not_found like any unknown ref.
 */
function normalizeBookingRef(raw: string): string {
  const compact = raw.toUpperCase().replace(/[ .-]/g, "");
  if (compact.length === 6 && compact.startsWith("TV")) {
    return `TV-${compact.slice(2)}`;
  }
  return compact;
}

/** Fewest letters a spelled surname must carry to count as a spelling (I-16). */
const MIN_SPELLING_LETTERS = 2;

/** Tokens a spelled form splits into: on hyphens and spaces, empty ones dropped. */
function spellingTokens(raw: string): string[] {
  return raw
    .trim()
    .split(/[-\s]+/)
    .filter((token) => token.length > 0);
}

/**
 * Letters the caller spelled, uppercased, or null when the input is not one
 * letter per token (I-16): every token must be a single letter A-Z,
 * case-insensitive, with apostrophe tokens skipped (O'Brien); a standalone
 * hyphen drops out as a separator, so Smith-Jones spells without its own
 * hyphen.
 */
function spelledLetters(spelled: string): string | null {
  let letters = "";
  for (const token of spellingTokens(spelled)) {
    if (token === "'") {
      continue;
    }
    if (!/^[A-Za-z]$/.test(token)) {
      return null;
    }
    letters += token.toUpperCase();
  }
  return letters.length >= MIN_SPELLING_LETTERS ? letters : null;
}

/**
 * True when the value is itself a spelled form (I-16): two or more tokens,
 * every token one letter, e.g. "T-A-Y-L-O-R" or "t a y l o r". The model
 * put the spelling into guest_last_name, so it never reaches the Actor.
 */
function looksLikeSpelling(raw: string): boolean {
  const tokens = spellingTokens(raw);
  return (
    tokens.length >= MIN_SPELLING_LETTERS &&
    tokens.every((token) => /^[A-Za-z]$/.test(token))
  );
}

/** The booking-ref format the hotel issues (docs/contracts.md, Booking reference). */
const CANONICAL_BOOKING_REF = /^TV-[A-Z2-7]{4}$/;

/** Identical answer for an unknown ref and a wrong surname: nothing to leak (AGENTS A5). */
const BOOKING_NOT_FOUND_TEXT =
  "I couldn't find a booking with that reference and surname.";

/** One short row sentence per room type; the assistant reads the join aloud. */
function availabilityText(rooms: AvailabilityRow[]): string {
  return rooms
    .map((row) => {
      const name = ROOM_TYPE_NAMES[row.room_type];
      if (row.available === 0) {
        return `${name}: no rooms available for those dates.`;
      }
      const roomWord = row.available === 1 ? "room" : "rooms";
      return `${name}: ${row.available} ${roomWord} available at ${row.price_per_night} dollars per night, ${row.total} dollars in total.`;
    })
    .join(" ");
}

/**
 * Write the per-tool mcp.tool line (I-5): node names the tool, outcome the
 * fixed result label, so "booking not found" and "booking confirmed" are
 * distinguishable without logging any guest data.
 */
function logToolCall(
  tool: "check_availability" | "book_room" | "get_booking",
  label: Outcome,
  conversationId: string | null,
  startedAt: number,
): void {
  log("mcp.tool", {
    level:
      label === "tool_error" || label === "no_conversation" ? "error" : "info",
    conversation_id: conversationId,
    node: tool,
    outcome: label,
    latency_ms: Date.now() - startedAt,
  });
}

/**
 * Run one tool body: an exception becomes an isError result with the given
 * text and the label tool_error on the tool line, never a 500 to the caller.
 * A TimeoutError answers with timeoutText when given, so book_room can ask
 * the assistant for one idempotent replay instead of a generic apology.
 */
async function runTool<L extends Outcome>(
  outcome: ToolOutcome,
  failureText: string,
  body: () => Promise<ToolAnswer<L>>,
  timeoutText?: string,
): Promise<ToolAnswer<L | "tool_error">> {
  try {
    return await body();
  } catch (err) {
    // An actor error is an answer, not a crash: the call must keep going.
    outcome.toolFailed = true;
    outcome.toolError =
      err instanceof Error ? `${err.name}: ${err.message}` : "unknown";
    const isTimeout = err instanceof TimeoutError && timeoutText !== undefined;
    return {
      label: "tool_error",
      response: fail(isTimeout ? timeoutText : failureText),
    };
  }
}

/**
 * Store a confirmed booking for the caller via deps.rememberGuest; only the
 * platform's caller id makes the call, and nothing about the write — a
 * missing writer, a missing caller, even a writing bug — may change the
 * spoken booking result. The conversation id rides along so the kv.write
 * line names the call that stored the record (O3).
 */
async function rememberCallerBooking(
  deps: McpDeps,
  extra: { _meta?: Record<string, unknown> },
  conversationId: string | null,
  booking: GuestRecord,
): Promise<void> {
  const remember = deps.rememberGuest;
  const caller = callerFrom(extra);
  if (remember === undefined || caller === null) {
    return;
  }
  try {
    await remember(caller, booking, conversationId);
  } catch (err) {
    // The recorder contract says it never throws; if that is ever wrong,
    // the booking still stands and this stays out of the tool result.
    log("mcp.remember_guest", {
      level: "error",
      node: "mcp",
      outcome: "kv_error",
      error: err instanceof Error ? `${err.name}: ${err.message}` : "unknown",
    });
  }
}

/** Input contract of check_availability (docs/contracts.md, MCP tools). */
const checkAvailabilityInput = {
  check_in: z.iso.date().describe("Check-in date, YYYY-MM-DD."),
  check_out: z.iso
    .date()
    .describe("Check-out date, YYYY-MM-DD; the last night is the one before."),
  room_type: z
    .enum(ALL_ROOM_TYPES)
    .nullish()
    .describe(
      "Room type to check: STANDARD_QUEEN, DELUXE_KING or HARBOUR_SUITE. All room types when omitted.",
    ),
};

/** Input contract of book_room (docs/contracts.md, MCP tools). */
const bookRoomInput = {
  room_type: z
    .enum(ALL_ROOM_TYPES)
    .describe(
      "Room type to book: STANDARD_QUEEN, DELUXE_KING or HARBOUR_SUITE.",
    ),
  check_in: z.iso.date().describe("Check-in date, YYYY-MM-DD."),
  check_out: z.iso
    .date()
    .describe("Check-out date, YYYY-MM-DD; the last night is the one before."),
  guest_last_name: z
    .string()
    .min(1)
    .describe("The guest's last name as the caller gives it."),
  spelled_last_name: z
    .string()
    .min(1)
    .describe(
      "The caller's letter-by-letter spelling of the guest's last name, one letter per token separated by hyphens or spaces, e.g. T-A-Y-L-O-R. Apostrophe and hyphen tokens are allowed and ignored. Must match guest_last_name.",
    ),
};

/** Input contract of get_booking (docs/contracts.md, MCP tools). */
const getBookingInput = {
  booking_ref: z
    .string()
    .min(1)
    .describe("The booking reference to look up, like TV-ABCD."),
  guest_last_name: z
    .string()
    .min(1)
    .describe("The guest's last name matching the booking."),
};

/** Dates outside the booking window get the same explanation in both tools. */
const INVALID_DATES_TEXT =
  "Those dates do not work for a stay: check-in must be today or later, and check-out within the next 30 days.";

/** The server-side pause answer; a normal result, because nothing failed (KV flag false). */
const BOOKING_PAUSED_TEXT =
  "New bookings are paused today. I can still look up an existing booking.";

/** The spelling-check answer (I-16); a normal result, because the model, not the caller, must fix it. */
const SPELLING_MISMATCH_TEXT =
  "The spelled surname does not match the name. Read the spelling back to the caller letter by letter, get a clear yes, then call book_room again with matching guest_last_name and spelled_last_name.";

/**
 * A book timeout is recoverable: book() is idempotent per conversation_id, so
 * one replay with the same arguments returns the first booking instead of a
 * second one, whether or not the first attempt landed.
 */
const BOOK_TIMEOUT_TEXT =
  "The booking request timed out before the hotel answered. Call book_room once more with exactly the same details; if the first attempt went through, the retry returns the same booking.";

/** Register the availability tool on the freshly built server. */
function registerCheckAvailability(
  server: McpServer,
  deps: McpDeps,
  outcome: ToolOutcome,
): void {
  server.registerTool(
    "check_availability",
    {
      description:
        "Room availability at the Telnyxview Hotel Sydney for a stay: free rooms per room type, the per-night price and the stay total, in AUD.",
      inputSchema: checkAvailabilityInput,
    },
    async (args, extra) => {
      const startedAt = Date.now();
      const conversationId = conversationIdFrom(extra);
      outcome.conversation_id = conversationId;
      const answer = await runTool(
        outcome,
        "Availability could not be checked right now. Please try again shortly.",
        async (): Promise<ToolAnswer<AvailabilityLabel>> => {
          // The same pause check in the same position as book_room (I-14):
          // the workflow routes on the flag, but nodes cannot gate tools
          // (AGENTS D5), and a paused hotel must not quote availability
          // either; a failed read fails open like book_room.
          const flag = await deps.readBookingFlag(
            conversationId,
            maskPhone(callerFrom(extra)),
          );
          if (flag === "false") {
            return {
              label: "paused",
              response: reply(BOOKING_PAUSED_TEXT, { status: "paused" }),
            };
          }
          const result = await deps.hotel.availability({
            check_in: args.check_in,
            check_out: args.check_out,
            room_type: args.room_type ?? null,
            // Trace-only: the same id the mcp.tool line logs (AGENTS A5).
            conversation_id: conversationId,
          });
          if (result.status === "invalid") {
            return {
              label: "invalid",
              response: reply(INVALID_DATES_TEXT, { status: "invalid" }),
            };
          }
          return {
            label: result.rooms.some((row) => row.available > 0)
              ? "available"
              : "unavailable",
            response: reply(availabilityText(result.rooms), result),
          };
        },
      );
      logToolCall(
        "check_availability",
        answer.label,
        outcome.conversation_id,
        startedAt,
      );
      return answer.response;
    },
  );
}

/** Register the booking tool on the freshly built server. */
function registerBookRoom(
  server: McpServer,
  deps: McpDeps,
  outcome: ToolOutcome,
): void {
  server.registerTool(
    "book_room",
    {
      description:
        "Book a room at the Telnyxview Hotel Sydney: one room of a room type for a stay. guest_last_name and spelled_last_name are both required, and the spelled surname must match the guest's last name. Returns the booking reference, or a reason the stay could not be booked.",
      inputSchema: bookRoomInput,
    },
    async (args, extra) => {
      const startedAt = Date.now();
      outcome.conversation_id = conversationIdFrom(extra);
      const conversationId = conversationIdFrom(extra);
      // book() is idempotent per conversation; without the platform's id we
      // cannot book safely, so refuse rather than risk a double booking.
      if (conversationId === null) {
        outcome.toolFailed = true;
        outcome.toolError = "missing telnyx_conversation_id";
        logToolCall("book_room", "no_conversation", null, startedAt);
        return fail("I can't complete a booking on this line right now.");
      }
      const answer = await runTool(
        outcome,
        "The booking could not be made right now. Please try again shortly.",
        async (): Promise<ToolAnswer<BookLabel>> => {
          // The spelled-surname check runs first, before the flag read and
          // any Actor call (I-16): a name whose spelling was never read back
          // to the caller must not book, and neither may a guest_last_name
          // that is itself a spelled form, e.g. "T-A-Y-L-O-R".
          const surname = normalizeSurname(args.guest_last_name);
          const letters = spelledLetters(args.spelled_last_name);
          if (
            looksLikeSpelling(args.guest_last_name) ||
            letters === null ||
            letters !== surname
          ) {
            return {
              label: "spelling_mismatch",
              response: reply(SPELLING_MISMATCH_TEXT, {
                status: "spelling_mismatch",
              }),
            };
          }
          // The workflow routes on the flag, but nodes cannot gate tools
          // (AGENTS D5), so the server enforces the switch too: "false"
          // means no booking call at all, while a failed read fails open.
          const flag = await deps.readBookingFlag(
            conversationId,
            maskPhone(callerFrom(extra)),
          );
          if (flag === "false") {
            return {
              label: "paused",
              response: reply(BOOKING_PAUSED_TEXT, { status: "paused" }),
            };
          }
          const result = await deps.hotel.book({
            conversation_id: conversationId,
            room_type: args.room_type,
            check_in: args.check_in,
            check_out: args.check_out,
            guest_last_name: args.guest_last_name,
          });
          switch (result.status) {
            case "confirmed": {
              await rememberCallerBooking(deps, extra, conversationId, {
                booking_ref: result.booking_ref,
                check_in: args.check_in,
                check_out: args.check_out,
              });
              return {
                label: "confirmed",
                response: reply(
                  `Booked: ${ROOM_TYPE_NAMES[args.room_type]}, ${args.check_in} to ${args.check_out}. Your booking reference is ${result.booking_ref}.`,
                  result,
                ),
              };
            }
            case "duplicate":
              return {
                label: "duplicate",
                response: reply(
                  `This call already has booking ${result.booking_ref}. Changes are not possible on this line.`,
                  result,
                ),
              };
            case "unavailable":
              return {
                label: "unavailable",
                response: reply(
                  "Sorry, that room is no longer available for those dates.",
                  result,
                ),
              };
            case "invalid":
              return {
                label: "invalid",
                response: reply(INVALID_DATES_TEXT, result),
              };
          }
        },
        BOOK_TIMEOUT_TEXT,
      );
      logToolCall(
        "book_room",
        answer.label,
        outcome.conversation_id,
        startedAt,
      );
      return answer.response;
    },
  );
}

/** Register the booking lookup tool on the freshly built server. */
function registerGetBooking(
  server: McpServer,
  deps: McpDeps,
  outcome: ToolOutcome,
): void {
  server.registerTool(
    "get_booking",
    {
      description:
        "Look up one Telnyxview Hotel Sydney booking with its booking reference and the guest's last name. Returns the room type, check-in and check-out dates.",
      inputSchema: getBookingInput,
    },
    async (args, extra) => {
      const startedAt = Date.now();
      const conversationId = conversationIdFrom(extra);
      outcome.conversation_id = conversationId;
      const answer = await runTool(
        outcome,
        "Bookings could not be checked right now. Please try again shortly.",
        async (): Promise<ToolAnswer<LookupLabel>> => {
          const bookingRef = normalizeBookingRef(args.booking_ref);
          const result = await deps.hotel.getBooking({
            booking_ref: bookingRef,
            guest_last_name: args.guest_last_name,
            // Trace-only: the same id the mcp.tool line logs (AGENTS A5).
            conversation_id: conversationId,
          });
          if (result.status === "not_found") {
            // Wrong ref and wrong surname answer identically (AGENTS A5).
            // The tool line only separates a garbled ref from an unknown
            // one; the reply never distinguishes the two.
            return {
              label: CANONICAL_BOOKING_REF.test(bookingRef)
                ? "not_found"
                : "invalid",
              response: reply(BOOKING_NOT_FOUND_TEXT, result),
            };
          }
          const { booking } = result;
          return {
            label: "found",
            response: reply(
              `Your booking ${booking.booking_ref} is a ${ROOM_TYPE_NAMES[booking.room_type]}, checking in ${booking.check_in} and checking out ${booking.check_out}.`,
              result,
            ),
          };
        },
      );
      logToolCall(
        "get_booking",
        answer.label,
        outcome.conversation_id,
        startedAt,
      );
      return answer.response;
    },
  );
}

/**
 * Handle one request to /mcp: 405 for anything but POST, 401 without the
 * bearer token, then a stateless MCP server built fresh for this request.
 * Writes the mcp.request line per request (AGENTS.md C4); each tools/call
 * inside also writes its mcp.tool line (I-5).
 */
export async function handleMcp(
  req: Request,
  deps: McpDeps,
): Promise<Response> {
  const startedAt = Date.now();

  if (req.method !== "POST") {
    log("mcp.request", {
      level: "warn",
      node: "mcp",
      outcome: "bad_payload",
      latency_ms: Date.now() - startedAt,
    });
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }

  const provided = bearerFrom(req);
  if (
    provided === null ||
    deps.bearerToken === undefined ||
    !(await tokensMatch(provided, deps.bearerToken))
  ) {
    log("mcp.request", {
      level: "warn",
      node: "mcp",
      outcome: "unauthorized",
      latency_ms: Date.now() - startedAt,
    });
    return new Response(null, { status: 401 });
  }

  const outcome: ToolOutcome = {
    conversation_id: null,
    toolFailed: false,
    toolError: null,
  };
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerCheckAvailability(server, deps, outcome);
  registerBookRoom(server, deps, outcome);
  registerGetBooking(server, deps, outcome);
  try {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    // Stateless: a fresh server and transport per request, never reused.
    await server.connect(transport);
    const response = await transport.handleRequest(req);
    log("mcp.request", {
      level: outcome.toolFailed ? "error" : "info",
      conversation_id: outcome.conversation_id,
      node: "mcp",
      outcome: outcome.toolFailed ? "tool_error" : "ok",
      error: outcome.toolError,
      latency_ms: Date.now() - startedAt,
    });
    return response;
  } catch (err) {
    // The transport answers client mistakes itself; reaching here means a
    // payload even it could not process, so log it and hand back a bare 400.
    log("mcp.request", {
      level: "error",
      node: "mcp",
      outcome: "bad_payload",
      error: err instanceof Error ? `${err.name}: ${err.message}` : "unknown",
      latency_ms: Date.now() - startedAt,
    });
    return new Response(null, { status: 400 });
  }
}
