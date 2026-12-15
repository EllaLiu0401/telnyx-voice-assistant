/**
 * Race evidence for HotelInventory.book: N concurrent MCP book_room calls for
 * the same room type and dates, each with its own conversation id (book is
 * idempotent per conversation id, so distinct ids mean distinct bookings).
 *
 * Run with npx tsx, against the live /mcp endpoint:
 *   MCP_URL=https://.../mcp MCP_BEARER_TOKEN=... \
 *     npx tsx scripts/race-book.ts --room DELUXE_KING \
 *       --check-in 2026-12-25 --check-out 2026-12-27 [--n 10] [--surname Racetest]
 *
 * This spends real inventory: each confirmed booking occupies a room until
 * its check-out date and is not released by this script.
 *
 * Expected result for a room type with 2 free rooms: exactly 2 successes
 * (the rest sold out), because book() decrements inside one serialised
 * state put. The summary and the evidence JSON land in docs/evidence/.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";

/** Room types the hotel sells (docs/contracts.md, Room types). */
const ROOM_TYPES = ["STANDARD_QUEEN", "DELUXE_KING", "HARBOUR_SUITE"] as const;

type RoomType = (typeof ROOM_TYPES)[number];

/**
 * Caller every race request carries in _meta: 61491570156, an ACMA number
 * reserved for fiction so the guest KV index can never collide with a real
 * caller — and deliberately a different fiction number from 61491570006,
 * which the edge tests use (edge/src/mcp.ts reads _meta.caller for exactly
 * this purpose).
 */
export const RACE_CALLER = "61491570156";

/** Per-request budget; well past the server's 5000 ms book timeout. */
const REQUEST_TIMEOUT_MS = 30_000;

/** One race run's inputs after validation; the bearer token is not part of it so it can never reach evidence or logs. */
export type RaceBookConfig = {
  url: string;
  roomType: RoomType;
  checkIn: string;
  checkOut: string;
  n: number;
  surname: string;
};

const cliSchema = z.object({
  room: z.enum(ROOM_TYPES, {
    error:
      "--room must be one of STANDARD_QUEEN, DELUXE_KING or HARBOUR_SUITE.",
  }),
  "check-in": z.iso.date({
    error: "--check-in is required as YYYY-MM-DD, e.g. --check-in 2026-12-25.",
  }),
  "check-out": z.iso.date({
    error:
      "--check-out is required as YYYY-MM-DD, e.g. --check-out 2026-12-27.",
  }),
  n: z.coerce
    .number({ error: "--n must be a positive whole number." })
    .int()
    .positive({ error: "--n must be a positive whole number." })
    .default(10),
  surname: z.string().min(1).default("Racetest"),
});

const envSchema = z.object({
  MCP_URL: z.url({ error: "MCP_URL must be the live /mcp endpoint URL." }),
  MCP_BEARER_TOKEN: z
    .string({
      error:
        "MCP_BEARER_TOKEN is not set. Export it in your environment; never store it in the repo.",
    })
    .min(1, {
      error:
        "MCP_BEARER_TOKEN is not set. Export it in your environment; never store it in the repo.",
    }),
});

const stayOrderSchema = z
  .object({ checkIn: z.string(), checkOut: z.string() })
  .refine((stay) => stay.checkIn < stay.checkOut, {
    error: "--check-in must be before --check-out.",
  });

/** Turn a zod failure into one plain Error line; never carries a secret value that was parsed. */
function toSingleError(error: z.ZodError): Error {
  return new Error(error.issues.map((issue) => issue.message).join("; "));
}

/** z.parse with the failure flattened to a single thrown Error. */
function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw toSingleError(parsed.error);
  }
  return parsed.data;
}

/**
 * Parse and validate the race script inputs: flags plus MCP_URL and
 * MCP_BEARER_TOKEN from the environment. Throws one Error naming the first
 * problem; suitable both for the CLI and for tests.
 */
export function parseRaceBookArgs(
  argv: string[],
  env: Record<string, string | undefined>,
): RaceBookConfig {
  const flags = parseArgs({
    args: argv,
    options: {
      room: { type: "string" },
      "check-in": { type: "string" },
      "check-out": { type: "string" },
      n: { type: "string" },
      surname: { type: "string" },
    },
  }).values;

  const cli = parseOrThrow(cliSchema, {
    room: flags.room ?? "MISSING",
    "check-in": flags["check-in"] ?? "MISSING",
    "check-out": flags["check-out"] ?? "MISSING",
    n: flags.n ?? "10",
    surname: flags.surname ?? "Racetest",
  });
  const environment = parseOrThrow(envSchema, env);
  const stay = parseOrThrow(stayOrderSchema, {
    checkIn: cli["check-in"],
    checkOut: cli["check-out"],
  });

  return {
    url: environment.MCP_URL,
    roomType: cli.room,
    checkIn: stay.checkIn,
    checkOut: stay.checkOut,
    n: cli.n,
    surname: cli.surname,
  };
}

/** The three outcomes one race attempt can land in; confirmed and unavailable are the only non-errors. */
type RaceOutcome = "succeeded" | "sold_out" | "errored";

/** What one request produced, kept for the evidence file and the console. */
type RaceAttempt = {
  conversation_id: string;
  outcome: RaceOutcome;
  status: string | null;
  booking_ref: string | null;
  error: string | null;
};

/** The MCP tools/call result shape the classifier reads. */
interface ToolCallResult {
  isError?: boolean;
  content?: { type?: string; text?: string }[];
  structuredContent?: { status?: unknown; booking_ref?: unknown };
}

/** Classify one tools/call result into the three race outcomes. */
function classifyResult(
  result: ToolCallResult,
): Omit<RaceAttempt, "conversation_id"> {
  if (result.isError) {
    return {
      outcome: "errored",
      status: null,
      booking_ref: null,
      error:
        result.content?.find(
          (block) => typeof block.text === "string" && block.text.length > 0,
        )?.text ?? "isError with no text",
    };
  }
  const status = result.structuredContent?.status;
  if (status === "confirmed" || status === "unavailable") {
    const bookingRef = result.structuredContent?.booking_ref;
    return {
      outcome: status === "confirmed" ? "succeeded" : "sold_out",
      status,
      booking_ref:
        status === "confirmed" && typeof bookingRef === "string"
          ? bookingRef
          : null,
      error: null,
    };
  }
  return {
    outcome: "errored",
    status: typeof status === "string" ? status : null,
    booking_ref: null,
    error:
      typeof status === "string" && status !== ""
        ? `unexpected result status: ${status}`
        : "no structured result status",
  };
}

/** Send one book_room request; a JSON-RPC answer is classified, anything else is errored. */
async function sendOne(
  config: RaceBookConfig,
  token: string,
  conversationId: string,
): Promise<RaceAttempt> {
  try {
    const response = await fetch(config.url, {
      method: "POST",
      headers: {
        // The server answers 405 for anything but POST, 401 without the token.
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "book_room",
          arguments: {
            room_type: config.roomType,
            check_in: config.checkIn,
            check_out: config.checkOut,
            guest_last_name: config.surname,
          },
          // Same _meta keys the Telnyx platform sends (edge/src/mcp.ts):
          // telnyx_conversation_id for idempotency, caller for the guest index.
          _meta: {
            telnyx_conversation_id: conversationId,
            caller: RACE_CALLER,
          },
        },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      return {
        conversation_id: conversationId,
        outcome: "errored",
        status: null,
        booking_ref: null,
        error: `HTTP ${response.status} (check MCP_URL and MCP_BEARER_TOKEN)`,
      };
    }
    const body = (await response.json()) as
      { error?: unknown; result?: ToolCallResult } | undefined;
    if (!body || typeof body !== "object") {
      return {
        conversation_id: conversationId,
        outcome: "errored",
        status: null,
        booking_ref: null,
        error: "response is not JSON",
      };
    }
    if (body.error !== undefined) {
      return {
        conversation_id: conversationId,
        outcome: "errored",
        status: null,
        booking_ref: null,
        error: `JSON-RPC error: ${JSON.stringify(body.error).slice(0, 200)}`,
      };
    }
    if (!body.result) {
      return {
        conversation_id: conversationId,
        outcome: "errored",
        status: null,
        booking_ref: null,
        error: "response has no result",
      };
    }
    return { conversation_id: conversationId, ...classifyResult(body.result) };
  } catch (err) {
    return {
      conversation_id: conversationId,
      outcome: "errored",
      status: null,
      booking_ref: null,
      error: err instanceof Error ? err.message : "unknown error",
    };
  }
}

/** Everything the run records, in the shape written to docs/evidence. */
type RaceEvidence = {
  timestamp: string;
  url: string;
  room_type: RoomType;
  check_in: string;
  check_out: string;
  surname: string;
  caller: string;
  n: number;
  succeeded: number;
  sold_out: number;
  errored: number;
  booking_refs: string[];
  requests: RaceAttempt[];
};

/** Run the race and record the evidence; the caller prints the warning first. */
async function runRace(
  config: RaceBookConfig,
  token: string,
): Promise<RaceEvidence> {
  const startedAt = new Date();
  const attempts = await Promise.all(
    Array.from({ length: config.n }, (_, index) =>
      sendOne(config, token, `race-book-${startedAt.getTime()}-${index}`),
    ),
  );
  const succeededAttempts = attempts.filter(
    (attempt) => attempt.outcome === "succeeded",
  );
  return {
    timestamp: startedAt.toISOString(),
    url: config.url,
    room_type: config.roomType,
    check_in: config.checkIn,
    check_out: config.checkOut,
    surname: config.surname,
    caller: RACE_CALLER,
    n: config.n,
    succeeded: succeededAttempts.length,
    sold_out: attempts.filter((attempt) => attempt.outcome === "sold_out")
      .length,
    errored: attempts.filter((attempt) => attempt.outcome === "errored").length,
    booking_refs: succeededAttempts
      .map((attempt) => attempt.booking_ref)
      .filter((ref): ref is string => ref !== null),
    requests: attempts,
  };
}

/** Path of the evidence file for a run started at the given time. */
function evidencePath(startedAt: Date): string {
  const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "../docs/evidence", `race-${stamp}.json`);
}

async function main(): Promise<void> {
  const config = parseRaceBookArgs(process.argv.slice(2), process.env);
  const token = process.env.MCP_BEARER_TOKEN ?? "";
  console.log(
    "WARNING: this run books real rooms and uses up live inventory; confirmed bookings are not released.",
  );
  console.log(
    `Sending ${config.n} concurrent book_room calls for ${config.roomType}, ${config.checkIn} to ${config.checkOut}, to ${config.url}.`,
  );

  const evidence = await runRace(config, token);
  console.log(`succeeded: ${evidence.succeeded}`);
  console.log(`sold out: ${evidence.sold_out}`);
  console.log(`errored: ${evidence.errored}`);
  if (evidence.booking_refs.length > 0) {
    console.log(`booking references: ${evidence.booking_refs.join(", ")}`);
  }
  for (const attempt of evidence.requests) {
    if (attempt.outcome === "errored") {
      console.log(`error ${attempt.conversation_id}: ${attempt.error}`);
    }
  }
  const path = evidencePath(new Date(evidence.timestamp));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(evidence, null, 2) + "\n");
  console.log(`result written to ${path}`);
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
