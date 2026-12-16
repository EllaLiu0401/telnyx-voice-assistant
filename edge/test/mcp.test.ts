import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleMcp, type McpDeps, type McpHotel } from "../src/mcp";
import { TimeoutError } from "../src/timeout";

const TOKEN = "mcp-bearer-token-only-for-tests";
const MCP_URL = "https://telnyxview-hotel.example/mcp";
const CONVERSATION_ID = "conv-4a-1";
/** Surname used in these tests, so no log line may ever contain it. */
const SURNAME = "Alvarez";

/** Tool names the server registers, in registration order. */
type ToolName = "check_availability" | "book_room" | "get_booking";

/** Result types pulled from the real actor surface, so fakes cannot drift. */
type Availability = Awaited<ReturnType<McpHotel["availability"]>>;
type GetBooking = Awaited<ReturnType<McpHotel["getBooking"]>>;
type Book = Awaited<ReturnType<McpHotel["book"]>>;

/** One row per room type, the shape availability answers with. */
const AVAILABLE_ALL_TYPES: Availability = {
  status: "ok",
  rooms: [
    {
      room_type: "STANDARD_QUEEN",
      available: 2,
      price_per_night: 189,
      total: 378,
    },
    {
      room_type: "DELUXE_KING",
      available: 1,
      price_per_night: 249,
      total: 498,
    },
    {
      room_type: "HARBOUR_SUITE",
      available: 0,
      price_per_night: 429,
      total: 858,
    },
  ],
};

/** Fake hotel with defaults; any method can be overridden per test. */
function fakeHotel(
  overrides: Partial<
    Pick<McpHotel, "availability" | "getBooking" | "book">
  > = {},
): McpHotel {
  return {
    availability: vi.fn(async (input: unknown): Promise<Availability> => {
      const roomType = (input as { room_type?: unknown } | null | undefined)
        ?.room_type;
      if (typeof roomType === "string") {
        if (
          AVAILABLE_ALL_TYPES.status !== "ok" ||
          !AVAILABLE_ALL_TYPES.rooms.some((row) => row.room_type === roomType)
        ) {
          return { status: "invalid" };
        }
        return {
          status: "ok",
          rooms: AVAILABLE_ALL_TYPES.rooms.filter(
            (row) => row.room_type === roomType,
          ),
        };
      }
      return AVAILABLE_ALL_TYPES;
    }),
    getBooking: vi.fn(async (_input: unknown): Promise<GetBooking> => ({
      status: "not_found",
    })),
    book: vi.fn(async (_input: unknown): Promise<Book> => ({
      status: "unavailable",
    })),
    ...overrides,
  };
}

/** Dependency stub over a fake hotel; the bearer token is always explicit. */
function depsWith(
  hotel: McpHotel,
  bearerToken: string | undefined,
  readBookingFlag: McpDeps["readBookingFlag"] = async () => "true",
): McpDeps {
  return { hotel, bearerToken, readBookingFlag };
}

/** Authorization header with the valid test token, unless overridden. */
const authorized = { authorization: `Bearer ${TOKEN}` } as const;

/** A real Request carrying one JSON-RPC message, Telnyx-style headers included. */
function mcpPost(body: unknown, headers: Record<string, string>): Request {
  return new Request(MCP_URL, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function initializeRequest(
  headers: Record<string, string> = authorized,
): Request {
  return mcpPost(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "vitest", version: "1.0.0" },
      },
    },
    headers,
  );
}

function toolsListRequest(
  headers: Record<string, string> = authorized,
): Request {
  return mcpPost(
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    headers,
  );
}

/** A tools/call request; conversationId null sends no _meta at all. */
function callToolRequest(
  name: ToolName,
  args: Record<string, unknown>,
  options: {
    headers?: Record<string, string>;
    conversationId?: string | null;
    caller?: string;
  } = {},
): Request {
  const callId = options.conversationId === undefined ? 3 : 5;
  const params: Record<string, unknown> = { name, arguments: args };
  if (options.conversationId !== null) {
    const meta: Record<string, unknown> = {
      telnyx_conversation_id: options.conversationId ?? CONVERSATION_ID,
    };
    if (options.caller !== undefined) {
      meta.caller = options.caller;
    }
    params._meta = meta;
  }
  return mcpPost(
    { jsonrpc: "2.0", id: callId, method: "tools/call", params },
    options.headers ?? authorized,
  );
}

/** The arguments of a stay, shared by booking tests. */
function stayArgs(): Record<string, unknown> {
  return {
    room_type: "DELUXE_KING",
    check_in: "2026-12-25",
    check_out: "2026-12-27",
    guest_last_name: SURNAME,
    spelled_last_name: "A-L-V-A-R-E-Z",
  };
}

/** Parse a successful MCP response and hand back its JSON-RPC result. */
async function jsonRpcResult(
  response: Response,
): Promise<Record<string, unknown>> {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  const body = (await response.json()) as Record<string, unknown>;
  expect(body.jsonrpc).toBe("2.0");
  expect(body.error).toBeUndefined();
  expect(body.result).toBeDefined();
  return body.result as Record<string, unknown>;
}

/** The text blocks of a tools/call result. */
function textBlocks(result: Record<string, unknown>): { text: string }[] {
  const content = result.content as
    { type: string; text: string }[] | undefined;
  expect(content).toBeDefined();
  expect(content?.every((block) => block.type === "text")).toBe(true);
  return content ?? [];
}

/** Parsed log lines, stdout and stderr together, in order. */
function logLines(lines: string[]): Record<string, unknown>[] {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Parsed lines carrying the given event, stdout and stderr together. */
function logLinesFor(
  stdout: string[],
  stderr: string[],
  event: string,
): Record<string, unknown>[] {
  return [...stdout, ...stderr]
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.event === event);
}

describe("handleMcp", () => {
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
    // Neither the bearer token nor a guest surname may ever be logged.
    for (const line of [...stdoutLines, ...stderrLines]) {
      expect(line).not.toContain(TOKEN);
      expect(line).not.toContain(SURNAME);
    }
  });

  const deps = () => depsWith(fakeHotel(), TOKEN);

  it("answers a GET with 405", async () => {
    const response = await handleMcp(
      new Request(MCP_URL, { method: "GET" }),
      deps(),
    );
    expect(response.status).toBe(405);
    expect(stderrLines).toHaveLength(1);
    expect(logLines(stderrLines)[0]).toMatchObject({
      event: "mcp.request",
      outcome: "bad_payload",
    });
  });

  it("answers a POST without a bearer token with an empty 401", async () => {
    const withoutBearer: Record<string, string> = {};
    const response = await handleMcp(initializeRequest(withoutBearer), deps());
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("");
    expect(stderrLines).toHaveLength(1);
    expect(logLines(stderrLines)[0]).toMatchObject({
      level: "warn",
      event: "mcp.request",
      outcome: "unauthorized",
    });
  });

  it("answers a POST with a wrong bearer token with 401", async () => {
    const response = await handleMcp(
      initializeRequest({ authorization: "Bearer not-the-token" }),
      deps(),
    );
    expect(response.status).toBe(401);
  });

  it("answers 401 when no bearer token is configured", async () => {
    const response = await handleMcp(
      initializeRequest(),
      depsWith(fakeHotel(), undefined),
    );
    expect(response.status).toBe(401);
  });

  it("initializes and then lists all three tools", async () => {
    const initialized = await handleMcp(initializeRequest(), deps());
    const initResult = await jsonRpcResult(initialized);
    expect(initResult.serverInfo).toMatchObject({ name: "telnyxview-hotel" });

    const listed = await handleMcp(toolsListRequest(), deps());
    const listResult = await jsonRpcResult(listed);
    const tools = listResult.tools as Record<string, unknown>[];
    expect(tools.map((tool) => tool.name)).toEqual([
      "check_availability",
      "book_room",
      "get_booking",
    ]);
    const byName = new Map(
      tools.map((tool) => [
        tool.name as string,
        tool.inputSchema as {
          properties?: Record<string, unknown>;
          required?: string[];
        },
      ]),
    );
    expect(
      Object.keys(byName.get("check_availability")?.properties ?? {}),
    ).toEqual(["check_in", "check_out", "room_type"]);
    expect(byName.get("check_availability")?.required).toEqual([
      "check_in",
      "check_out",
    ]);
    expect(Object.keys(byName.get("book_room")?.properties ?? {})).toEqual([
      "room_type",
      "check_in",
      "check_out",
      "guest_last_name",
      "spelled_last_name",
    ]);
    expect(byName.get("book_room")?.required).toEqual([
      "room_type",
      "check_in",
      "check_out",
      "guest_last_name",
      "spelled_last_name",
    ]);
    expect(Object.keys(byName.get("get_booking")?.properties ?? {})).toEqual([
      "booking_ref",
      "guest_last_name",
      "spelled_last_name",
    ]);
    expect(byName.get("get_booking")?.required).toEqual([
      "booking_ref",
      "guest_last_name",
    ]);
  });

  it("answers a check_availability call with speakable text", async () => {
    const response = await handleMcp(
      callToolRequest("check_availability", {
        check_in: "2026-12-25",
        check_out: "2026-12-27",
      }),
      deps(),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(textBlocks(result)[0]?.text).toBe(
      "Standard Queen: 2 rooms available at 189 dollars per night, 378 dollars in total. " +
        "Deluxe King: 1 room available at 249 dollars per night, 498 dollars in total. " +
        "Harbour Suite: no rooms available for those dates.",
    );
    expect(result.structuredContent).toMatchObject({ status: "ok" });

    expect(stdoutLines).toHaveLength(2);
    const logged = logLines(stdoutLines);
    expect(logged[0]).toMatchObject({
      level: "info",
      event: "mcp.tool",
      node: "check_availability",
      outcome: "available",
      conversation_id: CONVERSATION_ID,
    });
    expect(logged[1]).toMatchObject({
      event: "mcp.request",
      outcome: "ok",
      conversation_id: CONVERSATION_ID,
      node: "mcp",
    });
    for (const line of stdoutLines) {
      expect(line).not.toContain("TV-AB2C");
    }
  });

  it("reads the booking flag once per availability check with the conversation id and the masked caller (I-14)", async () => {
    const readBookingFlag = vi.fn(async () => "true" as const);
    await handleMcp(
      callToolRequest(
        "check_availability",
        {
          check_in: "2026-12-25",
          check_out: "2026-12-27",
        },
        { caller: "+61 491 570 006" },
      ),
      depsWith(fakeHotel(), TOKEN, readBookingFlag),
    );
    await handleMcp(
      callToolRequest("check_availability", {
        check_in: "2026-12-25",
        check_out: "2026-12-27",
      }),
      depsWith(fakeHotel(), TOKEN, readBookingFlag),
    );
    expect(readBookingFlag).toHaveBeenCalledTimes(2);
    expect(readBookingFlag).toHaveBeenNthCalledWith(
      1,
      CONVERSATION_ID,
      "***006",
    );
    expect(readBookingFlag).toHaveBeenNthCalledWith(2, CONVERSATION_ID, null);
  });

  it("does not call the actor and answers with the paused text when the flag is false (I-14)", async () => {
    const availability = vi.fn(
      async (_input: unknown): Promise<Availability> => AVAILABLE_ALL_TYPES,
    );
    const response = await handleMcp(
      callToolRequest("check_availability", {
        check_in: "2026-12-25",
        check_out: "2026-12-27",
      }),
      depsWith(fakeHotel({ availability }), TOKEN, async () => "false"),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(availability).not.toHaveBeenCalled();
    expect(textBlocks(result)[0]?.text).toBe(
      "New bookings are paused today. I can still look up an existing booking.",
    );
    expect(result.structuredContent).toMatchObject({ status: "paused" });
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "check_availability",
      outcome: "paused",
      conversation_id: CONVERSATION_ID,
    });
  });

  it("fails open and still checks availability when the flag read degrades to unknown", async () => {
    const availability = vi.fn(
      async (_input: unknown): Promise<Availability> => AVAILABLE_ALL_TYPES,
    );
    const response = await handleMcp(
      callToolRequest("check_availability", {
        check_in: "2026-12-25",
        check_out: "2026-12-27",
      }),
      depsWith(fakeHotel({ availability }), TOKEN, async () => "unknown"),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(availability).toHaveBeenCalledTimes(1);
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "check_availability",
      outcome: "available",
      conversation_id: CONVERSATION_ID,
    });
  });

  it("logs an all-sold-out availability check as unavailable", async () => {
    const response = await handleMcp(
      callToolRequest("check_availability", {
        check_in: "2026-12-25",
        check_out: "2026-12-27",
      }),
      depsWith(
        fakeHotel({
          availability: vi.fn(
            async (_input: unknown): Promise<Availability> => ({
              status: "ok",
              rooms: [
                {
                  room_type: "HARBOUR_SUITE",
                  available: 0,
                  price_per_night: 429,
                  total: 858,
                },
              ],
            }),
          ),
        }),
        TOKEN,
      ),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "check_availability",
      outcome: "unavailable",
      conversation_id: CONVERSATION_ID,
    });
  });

  it("logs an out-of-policy-window availability check as invalid", async () => {
    const response = await handleMcp(
      callToolRequest("check_availability", {
        check_in: "2026-12-25",
        check_out: "2026-12-27",
      }),
      depsWith(
        fakeHotel({
          availability: vi.fn(
            async (_input: unknown): Promise<Availability> => ({
              status: "invalid",
            }),
          ),
        }),
        TOKEN,
      ),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "check_availability",
      outcome: "invalid",
      conversation_id: CONVERSATION_ID,
    });
  });

  it("still shows only the requested room type when room_type is given", async () => {
    const response = await handleMcp(
      callToolRequest("check_availability", {
        check_in: "2026-12-25",
        check_out: "2026-12-27",
        room_type: "HARBOUR_SUITE",
      }),
      deps(),
    );
    const result = await jsonRpcResult(response);
    const text = textBlocks(result)[0]?.text;
    expect(text).toContain("Harbour Suite");
    expect(text).not.toContain("Standard Queen");
    expect(text).not.toContain("Deluxe King");
  });

  it("answers an unavailable actor with an isError result and status 200", async () => {
    const response = await handleMcp(
      callToolRequest("check_availability", {
        check_in: "2026-12-25",
        check_out: "2026-12-27",
      }),
      depsWith(
        fakeHotel({
          availability: vi.fn(
            async (_input: unknown): Promise<Availability> => {
              throw new Error("actor unreachable");
            },
          ),
        }),
        TOKEN,
      ),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]?.text).toContain(
      "could not be checked right now",
    );

    expect(stderrLines).toHaveLength(2);
    const logged = logLines(stderrLines);
    expect(logged[0]).toMatchObject({
      level: "error",
      event: "mcp.tool",
      node: "check_availability",
      outcome: "tool_error",
      conversation_id: CONVERSATION_ID,
    });
    expect(logged[1]).toMatchObject({
      event: "mcp.request",
      outcome: "tool_error",
      conversation_id: CONVERSATION_ID,
      error: "Error: actor unreachable",
    });
  });

  it("answers a confirmed book_room call with the spoken booking reference", async () => {
    const book = vi.fn(async (_input: unknown): Promise<Book> => ({
      status: "confirmed",
      booking_ref: "TV-AB2C",
    }));
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs()),
      depsWith(fakeHotel({ book }), TOKEN),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(textBlocks(result)[0]?.text).toBe(
      "Booked: Deluxe King, 2026-12-25 to 2026-12-27. Your booking reference is TV-AB2C.",
    );
    expect(result.structuredContent).toMatchObject({
      status: "confirmed",
      booking_ref: "TV-AB2C",
    });
    expect(book).toHaveBeenCalledWith({
      conversation_id: CONVERSATION_ID,
      room_type: "DELUXE_KING",
      check_in: "2026-12-25",
      check_out: "2026-12-27",
      guest_last_name: SURNAME,
    });
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "book_room",
      outcome: "confirmed",
      conversation_id: CONVERSATION_ID,
    });
    for (const line of [...stdoutLines, ...stderrLines]) {
      expect(line).not.toContain("TV-AB2C");
    }
  });

  it("answers a duplicate book_room call with the existing booking reference", async () => {
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs()),
      depsWith(
        fakeHotel({
          book: vi.fn(async (_input: unknown): Promise<Book> => ({
            status: "duplicate",
            booking_ref: "TV-XYZ2",
          })),
        }),
        TOKEN,
      ),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(textBlocks(result)[0]?.text).toBe(
      "This call already has booking TV-XYZ2. Changes are not possible on this line.",
    );
    expect(result.structuredContent).toMatchObject({
      status: "duplicate",
      booking_ref: "TV-XYZ2",
    });
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "book_room",
      outcome: "duplicate",
      conversation_id: CONVERSATION_ID,
    });
  });

  it("answers an unavailable book_room call apologetically", async () => {
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs()),
      deps(),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(textBlocks(result)[0]?.text).toBe(
      "Sorry, that room is no longer available for those dates.",
    );
    expect(result.structuredContent).toMatchObject({ status: "unavailable" });
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "book_room",
      outcome: "unavailable",
      conversation_id: CONVERSATION_ID,
    });
  });

  it("answers a book_room call outside the policy window like check_availability", async () => {
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs()),
      depsWith(
        fakeHotel({
          book: vi.fn(async (_input: unknown): Promise<Book> => ({
            status: "invalid",
          })),
        }),
        TOKEN,
      ),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(textBlocks(result)[0]?.text).toBe(
      "Those dates do not work for a stay: check-in must be today or later, and check-out within the next 30 days.",
    );
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "book_room",
      outcome: "invalid",
      conversation_id: CONVERSATION_ID,
    });
  });

  it("refuses to book without a conversation id, never calling the actor", async () => {
    const book = vi.fn(async (_input: unknown): Promise<Book> => ({
      status: "confirmed",
      booking_ref: "TV-AB2C",
    }));
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs(), { conversationId: null }),
      depsWith(fakeHotel({ book }), TOKEN),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]?.text).toBe(
      "I can't complete a booking on this line right now.",
    );
    expect(book).not.toHaveBeenCalled();

    expect(stderrLines).toHaveLength(2);
    const logged = logLines(stderrLines);
    expect(logged[0]).toMatchObject({
      level: "error",
      event: "mcp.tool",
      node: "book_room",
      outcome: "no_conversation",
      conversation_id: null,
    });
    expect(logged[1]).toMatchObject({
      event: "mcp.request",
      outcome: "tool_error",
      error: "missing telnyx_conversation_id",
    });
  });

  it("answers an actor throw inside book_room with an isError result", async () => {
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs()),
      depsWith(
        fakeHotel({
          book: vi.fn(async (_input: unknown): Promise<Book> => {
            throw new Error("actor unreachable");
          }),
        }),
        TOKEN,
      ),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]?.text).toContain(
      "could not be made right now",
    );
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")).toHaveLength(1);
    expect(
      logLinesFor(stdoutLines, stderrLines, "mcp.request")[0],
    ).toMatchObject({ outcome: "tool_error" });
  });

  it("answers a book timeout with an error text asking for one retry with the same details", async () => {
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs()),
      depsWith(
        fakeHotel({
          book: vi.fn(async (_input: unknown): Promise<Book> => {
            throw new TimeoutError("hotel.book timed out after 5000ms");
          }),
        }),
        TOKEN,
      ),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]?.text).toBe(
      "The booking request timed out before the hotel answered. Call book_room once more with exactly the same details; if the first attempt went through, the retry returns the same booking.",
    );
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "book_room",
      outcome: "tool_error",
      conversation_id: CONVERSATION_ID,
    });
  });

  it("keeps the generic apology for a non-timeout error from a tool that has timeout text", async () => {
    // The retry instruction is tied to idempotency: a random actor failure is
    // not, so its text stays the generic one even inside book_room.
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs()),
      depsWith(
        fakeHotel({
          book: vi.fn(async (): Promise<Book> => {
            throw new Error("actor unreachable");
          }),
        }),
        TOKEN,
      ),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]?.text).toBe(
      "The booking could not be made right now. Please try again shortly.",
    );
  });

  it("books a matching letter-by-letter spelling, passing only the name to the actor (I-16)", async () => {
    const book = vi.fn(async (_input: unknown): Promise<Book> => ({
      status: "confirmed",
      booking_ref: "TV-AB2C",
    }));
    const response = await handleMcp(
      callToolRequest("book_room", {
        ...stayArgs(),
        guest_last_name: "Taylor",
        spelled_last_name: "T-A-Y-L-O-R",
      }),
      depsWith(fakeHotel({ book }), TOKEN),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(book).toHaveBeenCalledTimes(1);
    expect(book).toHaveBeenCalledWith(
      expect.objectContaining({ guest_last_name: "Taylor" }),
    );
    expect(
      (book.mock.calls[0] as [Record<string, unknown>])[0],
    ).not.toHaveProperty("spelled_last_name");
    expect(result.structuredContent).toMatchObject({
      status: "confirmed",
      booking_ref: "TV-AB2C",
    });
  });

  it("answers spelling_mismatch for Tyler booked as T-A-Y-L-O-R, never reading the flag or the actor (I-16)", async () => {
    const book = vi.fn(async (_input: unknown): Promise<Book> => ({
      status: "confirmed",
      booking_ref: "TV-AB2C",
    }));
    const readBookingFlag = vi.fn(async () => "true" as const);
    const response = await handleMcp(
      callToolRequest("book_room", {
        ...stayArgs(),
        guest_last_name: "Tyler",
        spelled_last_name: "T-A-Y-L-O-R",
      }),
      depsWith(fakeHotel({ book }), TOKEN, readBookingFlag),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(textBlocks(result)[0]?.text).toBe(
      "The spelled surname does not match the name. Read the spelling back to the caller letter by letter, get a clear yes, then call book_room again with matching guest_last_name and spelled_last_name.",
    );
    expect(result.structuredContent).toMatchObject({
      status: "spelling_mismatch",
    });
    expect(readBookingFlag).not.toHaveBeenCalled();
    expect(book).not.toHaveBeenCalled();
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      level: "info",
      node: "book_room",
      outcome: "spelling_mismatch",
      conversation_id: CONVERSATION_ID,
    });
  });

  it("rejects spellings that are not one letter per token or under two letters", async () => {
    for (const spelled of ["Alvarez", "T", "T-A-Y-L-4-R", "T-A-YL-O-R"]) {
      const book = vi.fn(async (_input: unknown): Promise<Book> => ({
        status: "confirmed",
        booking_ref: "TV-AB2C",
      }));
      const response = await handleMcp(
        callToolRequest("book_room", {
          ...stayArgs(),
          spelled_last_name: spelled,
        }),
        depsWith(fakeHotel({ book }), TOKEN),
      );
      const result = await jsonRpcResult(response);
      expect(result.isError).toBeUndefined();
      expect(book).not.toHaveBeenCalled();
      expect(textBlocks(result)[0]?.text).toBe(
        "The spelled surname does not match the name. Read the spelling back to the caller letter by letter, get a clear yes, then call book_room again with matching guest_last_name and spelled_last_name.",
      );
      const logged = logLinesFor(stdoutLines, stderrLines, "mcp.tool");
      expect(logged.at(-1)).toMatchObject({
        node: "book_room",
        outcome: "spelling_mismatch",
      });
    }
  });

  it("matches apostrophe and hyphen names without their punctuation (I-16)", async () => {
    const book = vi.fn(async (_input: unknown): Promise<Book> => ({
      status: "confirmed",
      booking_ref: "TV-AB2C",
    }));
    for (const [guest_last_name, spelled_last_name] of [
      ["O'Brien", "O-'-B-R-I-E-N"],
      ["Obrien", "O-B-R-I-E-N"],
      ["Smith-Jones", "S M I T H - J O N E S"],
    ] as const) {
      const response = await handleMcp(
        callToolRequest("book_room", {
          ...stayArgs(),
          guest_last_name,
          spelled_last_name,
        }),
        depsWith(fakeHotel({ book }), TOKEN),
      );
      const result = await jsonRpcResult(response);
      expect(result.isError).toBeUndefined();
      expect(textBlocks(result)[0]?.text).toBe(
        "Booked: Deluxe King, 2026-12-25 to 2026-12-27. Your booking reference is TV-AB2C.",
      );
    }
    expect(book).toHaveBeenCalledTimes(3);
  });

  it("matches a lowercase, space-separated spelling", async () => {
    const book = vi.fn(async (_input: unknown): Promise<Book> => ({
      status: "confirmed",
      booking_ref: "TV-AB2C",
    }));
    const response = await handleMcp(
      callToolRequest("book_room", {
        ...stayArgs(),
        guest_last_name: "Taylor",
        spelled_last_name: "t a y l o r",
      }),
      depsWith(fakeHotel({ book }), TOKEN),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(book).toHaveBeenCalledTimes(1);
  });

  it("matches a marked name spelled with plain letters: Muñoz == M-U-N-O-Z", async () => {
    const book = vi.fn(async (_input: unknown): Promise<Book> => ({
      status: "confirmed",
      booking_ref: "TV-AB2C",
    }));
    const response = await handleMcp(
      callToolRequest("book_room", {
        ...stayArgs(),
        guest_last_name: "Muñoz",
        spelled_last_name: "M-U-N-O-Z",
      }),
      depsWith(fakeHotel({ book }), TOKEN),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(book).toHaveBeenCalledTimes(1);
    expect(book).toHaveBeenCalledWith(
      expect.objectContaining({ guest_last_name: "Muñoz" }),
    );
  });

  it("rejects a guest_last_name that is itself a spelled form, before the flag read", async () => {
    for (const surname of ["T-A-Y-L-O-R", "v a s q u e z", "T-A Y-L-O-R"]) {
      const book = vi.fn(async (_input: unknown): Promise<Book> => ({
        status: "confirmed",
        booking_ref: "TV-AB2C",
      }));
      const readBookingFlag = vi.fn(async () => "true" as const);
      const response = await handleMcp(
        callToolRequest("book_room", {
          ...stayArgs(),
          guest_last_name: surname,
          spelled_last_name: surname,
        }),
        depsWith(fakeHotel({ book }), TOKEN, readBookingFlag),
      );
      const result = await jsonRpcResult(response);
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        status: "spelling_mismatch",
      });
      expect(readBookingFlag).not.toHaveBeenCalled();
      expect(book).not.toHaveBeenCalled();
      expect(
        logLinesFor(stdoutLines, stderrLines, "mcp.tool").at(-1),
      ).toMatchObject({
        node: "book_room",
        outcome: "spelling_mismatch",
      });
    }
  });

  it("does not call the actor and answers with the paused text when the flag is false", async () => {
    const book = vi.fn(async (_input: unknown): Promise<Book> => ({
      status: "confirmed",
      booking_ref: "TV-AB2C",
    }));
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs()),
      depsWith(fakeHotel({ book }), TOKEN, async () => "false"),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(book).not.toHaveBeenCalled();
    expect(textBlocks(result)[0]?.text).toBe(
      "New bookings are paused today. I can still look up an existing booking.",
    );
    expect(result.structuredContent).toMatchObject({ status: "paused" });
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "book_room",
      outcome: "paused",
      conversation_id: CONVERSATION_ID,
    });
  });

  it("books when the booking flag is true", async () => {
    const book = vi.fn(async (_input: unknown): Promise<Book> => ({
      status: "confirmed",
      booking_ref: "TV-AB2C",
    }));
    const readBookingFlag = vi.fn(async () => "true" as const);
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs()),
      depsWith(fakeHotel({ book }), TOKEN, readBookingFlag),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(book).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toMatchObject({
      status: "confirmed",
      booking_ref: "TV-AB2C",
    });
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "book_room",
      outcome: "confirmed",
    });
  });

  it("fails open and books when the flag read degrades to unknown (KV error)", async () => {
    const book = vi.fn(async (_input: unknown): Promise<Book> => ({
      status: "confirmed",
      booking_ref: "TV-AB2C",
    }));
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs()),
      depsWith(fakeHotel({ book }), TOKEN, async () => "unknown"),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(book).toHaveBeenCalledTimes(1);
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "book_room",
      outcome: "confirmed",
    });
  });

  it("reads the flag once per booking with the conversation id and the masked caller", async () => {
    const readBookingFlag = vi.fn(async () => "true" as const);
    await handleMcp(
      callToolRequest("book_room", stayArgs(), { caller: "+61 491 570 006" }),
      depsWith(fakeHotel(), TOKEN, readBookingFlag),
    );
    await handleMcp(
      callToolRequest("book_room", stayArgs()),
      depsWith(fakeHotel(), TOKEN, readBookingFlag),
    );
    expect(readBookingFlag).toHaveBeenCalledTimes(2);
    expect(readBookingFlag).toHaveBeenNthCalledWith(
      1,
      CONVERSATION_ID,
      "***006",
    );
    expect(readBookingFlag).toHaveBeenNthCalledWith(2, CONVERSATION_ID, null);
  });

  it("answers a found get_booking call with room, dates and reference", async () => {
    const response = await handleMcp(
      callToolRequest("get_booking", {
        booking_ref: "TV-AB2C",
        guest_last_name: SURNAME,
      }),
      depsWith(
        fakeHotel({
          getBooking: vi.fn(async (_input: unknown): Promise<GetBooking> => ({
            status: "found",
            booking: {
              booking_ref: "TV-AB2C",
              room_type: "HARBOUR_SUITE",
              check_in: "2026-12-25",
              check_out: "2026-12-27",
            },
          })),
        }),
        TOKEN,
      ),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(textBlocks(result)[0]?.text).toBe(
      "Your booking TV-AB2C is a Harbour Suite, checking in 2026-12-25 and checking out 2026-12-27.",
    );
    expect(result.structuredContent).toMatchObject({ status: "found" });
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "get_booking",
      outcome: "found",
      conversation_id: CONVERSATION_ID,
    });
    for (const line of [...stdoutLines, ...stderrLines]) {
      expect(line).not.toContain("TV-AB2C");
    }
  });

  it("answers get_booking the same way for an unknown or mismatched booking", async () => {
    const response = await handleMcp(
      callToolRequest("get_booking", {
        booking_ref: "TV-QQQQ",
        guest_last_name: SURNAME,
      }),
      deps(),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(textBlocks(result)[0]?.text).toBe(
      "I couldn't find a booking with that reference and surname.",
    );
    expect(result.structuredContent).toMatchObject({ status: "not_found" });
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "get_booking",
      outcome: "not_found",
      conversation_id: CONVERSATION_ID,
    });
  });

  it("logs a garbled booking ref as invalid but still answers not_found", async () => {
    const response = await handleMcp(
      callToolRequest("get_booking", {
        booking_ref: "BBQ123",
        guest_last_name: SURNAME,
      }),
      deps(),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(textBlocks(result)[0]?.text).toBe(
      "I couldn't find a booking with that reference and surname.",
    );
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "get_booking",
      outcome: "invalid",
      conversation_id: CONVERSATION_ID,
    });
  });

  it("answers an actor throw inside get_booking with an isError result", async () => {
    const response = await handleMcp(
      callToolRequest("get_booking", {
        booking_ref: "TV-AB2C",
        guest_last_name: SURNAME,
      }),
      depsWith(
        fakeHotel({
          getBooking: vi.fn(async (_input: unknown): Promise<GetBooking> => {
            throw new Error("actor unreachable");
          }),
        }),
        TOKEN,
      ),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]?.text).toContain(
      "could not be checked right now",
    );
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")).toHaveLength(1);
    expect(
      logLinesFor(stdoutLines, stderrLines, "mcp.request")[0],
    ).toMatchObject({ outcome: "tool_error" });
  });

  /** Deps whose actor confirms bookings, with an optional guest recorder. */
  function confirmedDeps(rememberGuest?: McpDeps["rememberGuest"]): McpDeps {
    return {
      hotel: fakeHotel({
        book: vi.fn(async (_input: unknown): Promise<Book> => ({
          status: "confirmed",
          booking_ref: "TV-AB2C",
        })),
      }),
      bearerToken: TOKEN,
      readBookingFlag: async () => "true",
      rememberGuest,
    };
  }

  it("remembers the guest with _meta.caller after a confirmed booking", async () => {
    const rememberGuest = vi.fn(async () => {});
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs(), { caller: "+61 491 570 006" }),
      confirmedDeps(rememberGuest),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(textBlocks(result)[0]?.text).toBe(
      "Booked: Deluxe King, 2026-12-25 to 2026-12-27. Your booking reference is TV-AB2C.",
    );
    expect(rememberGuest).toHaveBeenCalledTimes(1);
    expect(rememberGuest).toHaveBeenCalledWith(
      "+61 491 570 006",
      {
        booking_ref: "TV-AB2C",
        check_in: "2026-12-25",
        check_out: "2026-12-27",
      },
      CONVERSATION_ID,
    );
  });

  it("does not remember the guest on duplicate bookings", async () => {
    const rememberGuest = vi.fn(async () => {});
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs(), { caller: "+61 491 570 006" }),
      {
        hotel: fakeHotel({
          book: vi.fn(async (_input: unknown): Promise<Book> => ({
            status: "duplicate",
            booking_ref: "TV-XYZ2",
          })),
        }),
        bearerToken: TOKEN,
        readBookingFlag: async () => "true",
        rememberGuest,
      },
    );
    await jsonRpcResult(response);
    expect(rememberGuest).not.toHaveBeenCalled();
  });

  it("does not remember the guest on unavailable bookings", async () => {
    const rememberGuest = vi.fn(async () => {});
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs(), { caller: "+61 491 570 006" }),
      {
        hotel: fakeHotel(),
        bearerToken: TOKEN,
        readBookingFlag: async () => "true",
        rememberGuest,
      },
    );
    await jsonRpcResult(response);
    expect(rememberGuest).not.toHaveBeenCalled();
  });

  it("does not remember the guest when _meta.caller is absent or empty", async () => {
    for (const request of [
      callToolRequest("book_room", stayArgs()),
      callToolRequest("book_room", stayArgs(), { caller: "" }),
    ]) {
      const rememberGuest = vi.fn(async () => {});
      const response = await handleMcp(request, confirmedDeps(rememberGuest));
      await jsonRpcResult(response);
      expect(rememberGuest).not.toHaveBeenCalled();
    }
  });

  it("keeps the confirmed booking intact even if remembering the guest fails", async () => {
    const rememberGuest = vi.fn(async (): Promise<void> => {
      throw new Error("recorder bug");
    });
    const response = await handleMcp(
      callToolRequest("book_room", stayArgs(), { caller: "+61 491 570 006" }),
      confirmedDeps(rememberGuest),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(textBlocks(result)[0]?.text).toBe(
      "Booked: Deluxe King, 2026-12-25 to 2026-12-27. Your booking reference is TV-AB2C.",
    );
    expect(logLines(stderrLines)[0]).toMatchObject({
      event: "mcp.remember_guest",
      outcome: "kv_error",
    });
  });

  it("normalizes spoken booking refs before looking them up", async () => {
    const getBooking = vi.fn(async (_input: unknown): Promise<GetBooking> => ({
      status: "found",
      booking: {
        booking_ref: "TV-ABCD",
        room_type: "HARBOUR_SUITE",
        check_in: "2026-12-25",
        check_out: "2026-12-27",
      },
    }));
    const deps = depsWith(fakeHotel({ getBooking }), TOKEN);
    const expectedText =
      "Your booking TV-ABCD is a Harbour Suite, checking in 2026-12-25 and checking out 2026-12-27.";
    for (const spoken of ["tv abcd", "TVABCD", "TV-ABCD"]) {
      const response = await handleMcp(
        callToolRequest("get_booking", {
          booking_ref: spoken,
          guest_last_name: SURNAME,
        }),
        deps,
      );
      const result = await jsonRpcResult(response);
      expect(getBooking).toHaveBeenLastCalledWith({
        booking_ref: "TV-ABCD",
        guest_last_name: SURNAME,
        conversation_id: CONVERSATION_ID,
      });
      expect(textBlocks(result)[0]?.text).toBe(expectedText);
    }
  });

  it("re-prefixes a misheard TV and a bare four-character suffix before the actor call (I-19)", async () => {
    const getBooking = vi.fn(async (_input: unknown): Promise<GetBooking> => ({
      status: "found",
      booking: {
        booking_ref: "TV-OBXJ",
        room_type: "HARBOUR_SUITE",
        check_in: "2026-12-25",
        check_out: "2026-12-27",
      },
    }));
    const deps = depsWith(fakeHotel({ getBooking }), TOKEN);
    for (const spoken of ["TB-OBXJ", "O B X J"]) {
      const response = await handleMcp(
        callToolRequest("get_booking", {
          booking_ref: spoken,
          guest_last_name: SURNAME,
        }),
        deps,
      );
      const result = await jsonRpcResult(response);
      expect(getBooking).toHaveBeenLastCalledWith({
        booking_ref: "TV-OBXJ",
        guest_last_name: SURNAME,
        conversation_id: CONVERSATION_ID,
      });
      expect(textBlocks(result)[0]?.text).toBe(
        "Your booking TV-OBXJ is a Harbour Suite, checking in 2026-12-25 and checking out 2026-12-27.",
      );
    }
  });

  it("finds a Taylor booking from T-A-Y-L-O-R when the spoken name was misheard as Tyler (I-19)", async () => {
    const getBooking = vi.fn(async (input: unknown): Promise<GetBooking> => {
      // The actor side of the story: sameName compares normalised letters,
      // so only the spelled form matches a booking made as "Taylor".
      const { guest_last_name } = input as { guest_last_name: string };
      return guest_last_name === "TAYLOR"
        ? {
            status: "found",
            booking: {
              booking_ref: "TV-OBXJ",
              room_type: "HARBOUR_SUITE",
              check_in: "2026-12-25",
              check_out: "2026-12-27",
            },
          }
        : { status: "not_found" };
    });
    const response = await handleMcp(
      callToolRequest("get_booking", {
        booking_ref: "TV-OBXJ",
        guest_last_name: "Tyler",
        spelled_last_name: "T-A-Y-L-O-R",
      }),
      depsWith(fakeHotel({ getBooking }), TOKEN),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBeUndefined();
    expect(getBooking).toHaveBeenCalledWith({
      booking_ref: "TV-OBXJ",
      guest_last_name: "TAYLOR",
      conversation_id: CONVERSATION_ID,
    });
    expect(textBlocks(result)[0]?.text).toBe(
      "Your booking TV-OBXJ is a Harbour Suite, checking in 2026-12-25 and checking out 2026-12-27.",
    );
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")[0]).toMatchObject({
      node: "get_booking",
      outcome: "found",
      conversation_id: CONVERSATION_ID,
    });
  });

  it("falls back to the spoken surname when spelled_last_name is missing, null or invalid (I-19)", async () => {
    const getBooking = vi.fn(async (_input: unknown): Promise<GetBooking> => ({
      status: "not_found",
    }));
    for (const spelled of [undefined, null, "Tyler", "T-A-Y-L-4-R", "T"]) {
      const response = await handleMcp(
        callToolRequest("get_booking", {
          booking_ref: "TV-AB2C",
          guest_last_name: "Taylor",
          ...(spelled === undefined ? {} : { spelled_last_name: spelled }),
        }),
        depsWith(fakeHotel({ getBooking }), TOKEN),
      );
      const result = await jsonRpcResult(response);
      expect(result.isError).toBeUndefined();
      expect(getBooking).toHaveBeenLastCalledWith(
        expect.objectContaining({ guest_last_name: "Taylor" }),
      );
    }
  });

  it("answers wrong spelled letters with the same not_found text as a wrong surname (I-19)", async () => {
    const getBooking = vi.fn(async (_input: unknown): Promise<GetBooking> => ({
      status: "not_found",
    }));
    const deps = depsWith(fakeHotel({ getBooking }), TOKEN);
    const answerTexts: string[] = [];
    for (const args of [
      { booking_ref: "TV-QQQQ", guest_last_name: "Tyler" },
      {
        booking_ref: "TV-OBXJ",
        guest_last_name: "Taylor",
        spelled_last_name: "T-Y-L-E-R",
      },
    ]) {
      const response = await handleMcp(
        callToolRequest("get_booking", args),
        deps,
      );
      const result = await jsonRpcResult(response);
      expect(result.isError).toBeUndefined();
      answerTexts.push(textBlocks(result)[0]?.text ?? "");
    }
    expect(new Set(answerTexts).size).toBe(1);
    expect(answerTexts[0]).toBe(
      "I couldn't find a booking with that reference and surname.",
    );
    // The repair only fixes a misheard TV prefix, never a wrong surname:
    // the wrong letters reached the actor in place of the spoken name.
    expect(getBooking).toHaveBeenLastCalledWith(
      expect.objectContaining({ guest_last_name: "TYLER" }),
    );
    expect(logLinesFor(stdoutLines, stderrLines, "mcp.tool")).toHaveLength(2);
    for (const line of logLinesFor(stdoutLines, stderrLines, "mcp.tool")) {
      expect(line).toMatchObject({ node: "get_booking", outcome: "not_found" });
    }
  });

  it("passes the conversation id into the availability and lookup actor calls for tracing", async () => {
    const availability = vi.fn(
      async (_input: unknown): Promise<Availability> => AVAILABLE_ALL_TYPES,
    );
    const getBooking = vi.fn(async (_input: unknown): Promise<GetBooking> => ({
      status: "not_found",
    }));
    const deps = depsWith(fakeHotel({ availability, getBooking }), TOKEN);

    await handleMcp(
      callToolRequest("check_availability", {
        check_in: "2026-12-25",
        check_out: "2026-12-27",
      }),
      deps,
    );
    await handleMcp(
      callToolRequest("get_booking", {
        booking_ref: "TV-AB2C",
        guest_last_name: SURNAME,
      }),
      deps,
    );

    expect(availability).toHaveBeenCalledWith({
      check_in: "2026-12-25",
      check_out: "2026-12-27",
      room_type: null,
      conversation_id: CONVERSATION_ID,
    });
    expect(getBooking).toHaveBeenCalledWith({
      booking_ref: "TV-AB2C",
      guest_last_name: SURNAME,
      conversation_id: CONVERSATION_ID,
    });
  });

  it("passes a null conversation id into the actor calls when _meta carries none", async () => {
    const availability = vi.fn(
      async (_input: unknown): Promise<Availability> => AVAILABLE_ALL_TYPES,
    );
    const response = await handleMcp(
      callToolRequest(
        "check_availability",
        {
          check_in: "2026-12-25",
          check_out: "2026-12-27",
        },
        { conversationId: null },
      ),
      depsWith(fakeHotel({ availability }), TOKEN),
    );
    await jsonRpcResult(response);
    expect(availability).toHaveBeenCalledWith({
      check_in: "2026-12-25",
      check_out: "2026-12-27",
      room_type: null,
      conversation_id: null,
    });
  });
});
