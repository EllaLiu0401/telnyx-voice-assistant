import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { HotelInventory } from "./hotel";
import { log } from "./log";

/** Server identity the initialize response announces (Implementation). */
const SERVER_NAME = "telnyxview-hotel";
const SERVER_VERSION = "0.1.0";

/** The three room types HotelInventory sells; keep in sync with hotel.ts. */
const ROOM_TYPES = ["STANDARD_QUEEN", "DELUXE_KING", "HARBOUR_SUITE"] as const;

/** Room type names as they are spoken to a caller. */
const ROOM_TYPE_NAMES: Record<(typeof ROOM_TYPES)[number], string> = {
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

/** Input contract of check_availability (docs/contracts.md, MCP tools). */
const checkAvailabilityInput = {
  check_in: z.iso.date().describe("Check-in date, YYYY-MM-DD."),
  check_out: z.iso
    .date()
    .describe("Check-out date, YYYY-MM-DD; the last night is the one before."),
  room_type: z
    .enum(ROOM_TYPES)
    .nullish()
    .describe(
      "Room type to check: STANDARD_QUEEN, DELUXE_KING or HARBOUR_SUITE. All room types when omitted.",
    ),
};

/** Register this step's one tool on the freshly built server. */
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
      outcome.conversation_id = conversationIdFrom(extra);
      try {
        const result = await deps.hotel.availability({
          check_in: args.check_in,
          check_out: args.check_out,
          room_type: args.room_type ?? null,
        });
        if (result.status === "invalid") {
          return reply(
            "Those dates do not work for a stay: check-in must be today or later, and check-out within the next 30 days.",
            { status: "invalid" },
          );
        }
        return reply(availabilityText(result.rooms), result);
      } catch (err) {
        // An actor error is an answer, not a crash: the call must keep going.
        outcome.toolFailed = true;
        outcome.toolError =
          err instanceof Error ? `${err.name}: ${err.message}` : "unknown";
        return fail(
          "Availability could not be checked right now. Please try again shortly.",
        );
      }
    },
  );
}

/**
 * Handle one request to /mcp: 405 for anything but POST, 401 without the
 * bearer token, then a stateless MCP server built fresh for this request.
 * Writes exactly one log line per request (AGENTS.md C4).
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
