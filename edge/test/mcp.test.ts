import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleMcp, type McpDeps, type McpHotel } from "../src/mcp";

const TOKEN = "mcp-bearer-token-only-for-tests";
const MCP_URL = "https://telnyxview-hotel.example/mcp";
const CONVERSATION_ID = "conv-4a-1";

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

/** Dependency stub over a fake hotel; the bearer token is always explicit. */
function depsWith(hotel: McpHotel, bearerToken: string | undefined): McpDeps {
  return { hotel, bearerToken };
}

/** Fake hotel whose availability answers the given result, honouring a room_type filter like the actor does. */
function hotelWithAvailability(result: Availability): McpHotel {
  const availability = vi.fn(async (input: unknown): Promise<Availability> => {
    const roomType = (input as { room_type?: unknown } | null | undefined)
      ?.room_type;
    if (typeof roomType === "string") {
      if (
        result.status !== "ok" ||
        !result.rooms.some((row) => row.room_type === roomType)
      ) {
        return { status: "invalid" };
      }
      return {
        status: "ok",
        rooms: result.rooms.filter((row) => row.room_type === roomType),
      };
    }
    return result;
  });
  return {
    availability,
    getBooking: vi.fn(async (_input: unknown): Promise<GetBooking> => ({
      status: "not_found",
    })),
    book: vi.fn(async (_input: unknown): Promise<Book> => ({
      status: "unavailable",
    })),
  };
}

/** Fake hotel whose availability throws, as a remotely failed actor does. */
function throwingHotel(): McpHotel {
  const hotel = hotelWithAvailability(AVAILABLE_ALL_TYPES);
  hotel.availability = vi.fn(async (_input: unknown): Promise<Availability> => {
    throw new Error("actor unreachable");
  });
  return hotel;
}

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

/** Authorization header with the valid test token, unless the test overrides it. */
const authorized = { authorization: `Bearer ${TOKEN}` } as const;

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

function callCheckAvailabilityRequest(
  args: Record<string, unknown>,
  headers: Record<string, string> = authorized,
): Request {
  return mcpPost(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "check_availability",
        arguments: args,
        _meta: { telnyx_conversation_id: CONVERSATION_ID },
      },
    },
    headers,
  );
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
    // The bearer token must never appear in any log line (AGENTS.md A1/A6).
    for (const line of [...stdoutLines, ...stderrLines]) {
      expect(line).not.toContain(TOKEN);
    }
  });

  const deps = () =>
    depsWith(hotelWithAvailability(AVAILABLE_ALL_TYPES), TOKEN);

  it("answers a GET with 405", async () => {
    const response = await handleMcp(
      new Request(MCP_URL, { method: "GET" }),
      deps(),
    );
    expect(response.status).toBe(405);
    expect(stderrLines).toHaveLength(1);
    expect(JSON.parse(stderrLines[0] as string)).toMatchObject({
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
    expect(JSON.parse(stderrLines[0] as string)).toMatchObject({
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
      depsWith(hotelWithAvailability(AVAILABLE_ALL_TYPES), undefined),
    );
    expect(response.status).toBe(401);
  });

  it("initializes and then lists check_availability", async () => {
    const initialized = await handleMcp(initializeRequest(), deps());
    const initResult = await jsonRpcResult(initialized);
    expect(initResult.serverInfo).toMatchObject({ name: "telnyxview-hotel" });

    const listed = await handleMcp(toolsListRequest(), deps());
    const listResult = await jsonRpcResult(listed);
    const tools = listResult.tools as Record<string, unknown>[];
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ name: "check_availability" });
    const inputSchema = tools[0]?.inputSchema as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(Object.keys(inputSchema.properties ?? {})).toEqual([
      "check_in",
      "check_out",
      "room_type",
    ]);
    expect(inputSchema.required).toEqual(["check_in", "check_out"]);
  });

  it("answers a check_availability call with speakable text", async () => {
    const response = await handleMcp(
      callCheckAvailabilityRequest({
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

    const logged = stdoutLines.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      event: "mcp.request",
      outcome: "ok",
      conversation_id: CONVERSATION_ID,
      node: "mcp",
    });
  });

  it("still shows only the requested room type when room_type is given", async () => {
    const response = await handleMcp(
      callCheckAvailabilityRequest({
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
      callCheckAvailabilityRequest({
        check_in: "2026-12-25",
        check_out: "2026-12-27",
      }),
      depsWith(throwingHotel(), TOKEN),
    );
    const result = await jsonRpcResult(response);
    expect(result.isError).toBe(true);
    expect(textBlocks(result)[0]?.text).toContain(
      "could not be checked right now",
    );

    const logged = stderrLines.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      event: "mcp.request",
      outcome: "tool_error",
      conversation_id: CONVERSATION_ID,
      error: "Error: actor unreachable",
    });
  });
});
