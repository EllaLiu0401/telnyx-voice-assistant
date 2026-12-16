import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("../scripts/lib/telnyx", () => ({ telnyx: {} }));

import {
  buildHangupToolPayload,
  buildMcpServerPayload,
  buildMcpServerUrl,
  extractId,
  extractMcpServers,
  findExistingAssistant,
  findExistingMcpServer,
  loadAssistantConfig,
  replaceHangupPlaceholder,
} from "../scripts/push-assistant";

const assistantJsonPath = fileURLToPath(
  new URL("../assistant/assistant.json", import.meta.url),
);

const tmpDir = mkdtempSync(join(tmpdir(), "push-assistant-test-"));

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("loadAssistantConfig", () => {
  it("loads and validates the real assistant config", () => {
    const config = loadAssistantConfig(assistantJsonPath);

    expect(config.name).toBe("Telnyxview Hotel Sydney");
    expect(config.greeting).toBe("");
    expect(config.instructions.length).toBeGreaterThan(0);
    expect(config.conversation_flow.start_node_id).toBe("greeting");
    expect(config.conversation_flow.nodes).toHaveLength(9);
  });

  it("keeps voice_settings and transcription from the real assistant config", () => {
    const config = loadAssistantConfig(assistantJsonPath);

    expect(config.voice_settings?.voice).toBe(
      "Telnyx.Ultra.f786b574-daa5-4673-aa0c-cbe3e8534c02",
    );
    expect(config.voice_settings?.voice_speed).toBe(0.85);
    expect(config.voice_settings?.tool_call_audio).toEqual({
      type: "predefined_media",
      value: "typing",
      volume: 0.3,
    });
    expect((config as Record<string, unknown>).interruption_settings).toEqual({
      disable_greeting_interruption: true,
    });
    expect(config.transcription?.model).toBe("deepgram/flux");
    expect(config.transcription?.language).toBe("en");
    expect(config.transcription?.settings?.eot_threshold).toBe(0.9);
    expect(config.transcription?.settings?.eager_eot_threshold).toBe(0.8);
    expect(config.transcription?.settings?.keyterm).toBe(
      "Telnyxview,Sydney,harbour,suite,check-in,check-out,booking",
    );
  });

  it("keeps the dynamic variables webhook fields from the real assistant config", () => {
    const config = loadAssistantConfig(assistantJsonPath);

    expect(config.dynamic_variables_webhook_url).toBe(
      "https://telnyxview-hotel-ac31a055-b.telnyxcompute.com/webhook/dynamic-vars",
    );
    expect(config.dynamic_variables_webhook_timeout_ms).toBe(8000);
  });

  it("keeps dynamic_variables from the real assistant config", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    expect(config.dynamic_variables).toEqual({
      booking_enabled: "unknown",
      guest_status: "unknown",
      today_sydney: "unknown",
    });
  });

  it("rejects a config with missing required fields", () => {
    const invalidPath = join(tmpDir, "invalid-assistant.json");
    writeFileSync(invalidPath, JSON.stringify({ name: "No instructions" }));

    expect(() => loadAssistantConfig(invalidPath)).toThrow();
  });

  it("rejects a conversation flow with no nodes", () => {
    const invalidPath = join(tmpDir, "empty-flow.json");
    writeFileSync(
      invalidPath,
      JSON.stringify({
        name: "Telnyxview Hotel Sydney",
        model: "zai-org/GLM-5.3-Flash",
        greeting: "",
        instructions: "x",
        conversation_flow: { start_node_id: "greeting", nodes: [] },
      }),
    );

    expect(() => loadAssistantConfig(invalidPath)).toThrow();
  });
});

describe("conversation_flow structure", () => {
  it("has greeting edges in the order in_house, returning, then default", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const edges = (config.conversation_flow.edges ?? []) as Array<
      Record<string, unknown>
    >;
    const greetingEdges = edges.filter(
      (e) => (e as { start_node_id: string }).start_node_id === "greeting",
    );
    expect(greetingEdges).toHaveLength(3);

    const firstCondition = (
      greetingEdges[0] as { condition: Record<string, unknown> }
    ).condition;
    expect(firstCondition.type).toBe("expression");
    expect((firstCondition.expression as Record<string, unknown>).op).toBe(
      "==",
    );
    expect(
      (
        (firstCondition.expression as Record<string, unknown>).left as Record<
          string,
          unknown
        >
      ).name,
    ).toBe("guest_status");
    expect(
      (
        (firstCondition.expression as Record<string, unknown>).right as Record<
          string,
          unknown
        >
      ).value,
    ).toBe("in_house");
    expect(
      (greetingEdges[0] as { target: Record<string, unknown> }).target.node_id,
    ).toBe("in_house");

    const secondCondition = (
      greetingEdges[1] as { condition: Record<string, unknown> }
    ).condition;
    expect(secondCondition.type).toBe("expression");
    expect((secondCondition.expression as Record<string, unknown>).op).toBe(
      "==",
    );
    expect(
      (
        (secondCondition.expression as Record<string, unknown>).left as Record<
          string,
          unknown
        >
      ).name,
    ).toBe("guest_status");
    expect(
      (
        (secondCondition.expression as Record<string, unknown>).right as Record<
          string,
          unknown
        >
      ).value,
    ).toBe("booked");
    expect(
      (greetingEdges[1] as { target: Record<string, unknown> }).target.node_id,
    ).toBe("returning");

    const thirdCondition = (
      greetingEdges[2] as { condition: Record<string, unknown> }
    ).condition;
    expect(thirdCondition.type).toBe("default");
    expect(
      (greetingEdges[2] as { target: Record<string, unknown> }).target.node_id,
    ).toBe("intent");
  });

  it("has 20 edges total", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const edges = config.conversation_flow.edges ?? [];
    expect(edges).toHaveLength(20);
  });

  it("has exactly one default edge on every speak node with outgoing edges", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const nodes = config.conversation_flow.nodes as Array<
      Record<string, unknown> & { id: string; type: string }
    >;
    const edges = (config.conversation_flow.edges ?? []) as Array<
      Record<string, unknown> & {
        start_node_id: string;
        condition: { type: string };
      }
    >;

    const speakNodes = nodes.filter((n) => n.type === "speak");
    for (const node of speakNodes) {
      const outgoing = edges.filter((e) => e.start_node_id === node.id);
      if (outgoing.length > 0) {
        const defaults = outgoing.filter((e) => e.condition.type === "default");
        expect(defaults).toHaveLength(1);
      }
    }
  });

  it("has no default edge on any prompt node", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const nodes = config.conversation_flow.nodes as Array<
      Record<string, unknown> & { id: string; type: string }
    >;
    const edges = (config.conversation_flow.edges ?? []) as Array<
      Record<string, unknown> & {
        start_node_id: string;
        condition: { type: string };
      }
    >;

    const promptIds = new Set(
      nodes.filter((n) => n.type === "prompt").map((n) => n.id),
    );
    const defaults = edges.filter(
      (e) => promptIds.has(e.start_node_id) && e.condition.type === "default",
    );
    expect(defaults).toHaveLength(0);
  });

  it("has every edge pointing to a real node", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const nodeIds = new Set(
      config.conversation_flow.nodes.map(
        (n) => (n as Record<string, unknown> & { id: string }).id,
      ),
    );
    const edges = (config.conversation_flow.edges ?? []) as Array<
      Record<string, unknown> & {
        target: { type: string; node_id?: string };
      }
    >;

    for (const edge of edges) {
      if (edge.target.type === "node") {
        expect(nodeIds.has(edge.target.node_id!)).toBe(true);
      }
    }
  });

  it("does not contain the old 'coming soon' booking sentence", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    expect(config.instructions).not.toContain("booking tools are coming soon");
  });

  it("has booking and lookup prompt nodes", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const nodes = config.conversation_flow.nodes as Array<
      Record<string, unknown> & { id: string; type: string }
    >;
    const booking = nodes.find((n) => n.id === "booking");
    const lookup = nodes.find((n) => n.id === "lookup");
    expect(booking).toBeDefined();
    expect(booking?.type).toBe("prompt");
    expect((booking as Record<string, unknown>).instructions_mode).toBe(
      "append",
    );
    expect(lookup).toBeDefined();
    expect(lookup?.type).toBe("prompt");
    expect((lookup as Record<string, unknown>).instructions_mode).toBe(
      "append",
    );
  });

  it("has booking_paused as a prompt node", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const nodes = config.conversation_flow.nodes as Array<
      Record<string, unknown> & { id: string; type: string }
    >;
    const paused = nodes.find((n) => n.id === "booking_paused");
    expect(paused).toBeDefined();
    expect(paused?.type).toBe("prompt");
    expect((paused as Record<string, unknown>).instructions_mode).toBe(
      "append",
    );
  });

  it("has LLM edges from intent to booking and lookup", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const edges = (config.conversation_flow.edges ?? []) as Array<
      Record<string, unknown> & {
        start_node_id: string;
        target: { node_id: string };
        condition: { type: string; prompt?: string };
      }
    >;
    const intentToBooking = edges.find(
      (e) =>
        e.start_node_id === "intent" &&
        e.target.node_id === "booking" &&
        e.condition.type === "llm",
    );
    const intentToLookup = edges.find(
      (e) =>
        e.start_node_id === "intent" &&
        e.target.node_id === "lookup" &&
        e.condition.type === "llm",
    );
    expect(intentToBooking).toBeDefined();
    expect(intentToBooking?.condition.prompt).toBe(
      "The caller wants to book a new room or check room availability.",
    );
    expect(intentToLookup).toBeDefined();
    expect(intentToLookup?.condition.prompt).toBe(
      "The caller wants to check an existing booking.",
    );
  });

  it("has intent edges in order: wrap_up, lookup, booking_paused, booking", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const edges = (config.conversation_flow.edges ?? []) as Array<
      Record<string, unknown> & {
        start_node_id: string;
        target: { node_id: string };
        condition: {
          type: string;
          prompt?: string;
          expression?: Record<string, unknown>;
        };
      }
    >;
    const intentEdges = edges.filter((e) => e.start_node_id === "intent");
    expect(intentEdges).toHaveLength(4);

    expect(intentEdges[0].target.node_id).toBe("wrap_up");
    expect(intentEdges[0].condition.type).toBe("expression");

    expect(intentEdges[1].target.node_id).toBe("lookup");
    expect(intentEdges[1].condition.type).toBe("llm");
    expect(intentEdges[1].condition.prompt).toBe(
      "The caller wants to check an existing booking.",
    );

    expect(intentEdges[2].target.node_id).toBe("booking_paused");
    expect(intentEdges[2].condition.type).toBe("expression");
    expect(
      (intentEdges[2].condition.expression as Record<string, unknown>).op,
    ).toBe("==");
    expect(
      (
        (intentEdges[2].condition.expression as Record<string, unknown>)
          .left as Record<string, unknown>
      ).name,
    ).toBe("booking_enabled");
    expect(
      (
        (intentEdges[2].condition.expression as Record<string, unknown>)
          .right as Record<string, unknown>
      ).value,
    ).toBe("false");

    expect(intentEdges[3].target.node_id).toBe("booking");
    expect(intentEdges[3].condition.type).toBe("llm");
    expect(intentEdges[3].condition.prompt).toBe(
      "The caller wants to book a new room or check room availability.",
    );
  });

  it("has booking_paused edges in order: wrap_up, then lookup", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const edges = (config.conversation_flow.edges ?? []) as Array<
      Record<string, unknown> & {
        start_node_id: string;
        target: { node_id: string };
        condition: { type: string; prompt?: string };
      }
    >;
    const pausedEdges = edges.filter(
      (e) => e.start_node_id === "booking_paused",
    );
    expect(pausedEdges).toHaveLength(2);

    expect(pausedEdges[0].target.node_id).toBe("wrap_up");
    expect(pausedEdges[0].condition.type).toBe("expression");

    expect(pausedEdges[1].target.node_id).toBe("lookup");
    expect(pausedEdges[1].condition.type).toBe("llm");
    expect(pausedEdges[1].condition.prompt).toBe(
      "The caller wants to check an existing booking.",
    );
  });

  it("has in_house edges in order: wrap_up, booking, lookup", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const edges = (config.conversation_flow.edges ?? []) as Array<
      Record<string, unknown> & {
        start_node_id: string;
        target: { node_id: string };
        condition: { type: string; prompt?: string };
      }
    >;
    const houseEdges = edges.filter((e) => e.start_node_id === "in_house");
    expect(houseEdges).toHaveLength(3);

    expect(houseEdges[0].target.node_id).toBe("wrap_up");
    expect(houseEdges[0].condition.type).toBe("expression");

    expect(houseEdges[1].target.node_id).toBe("booking");
    expect(houseEdges[1].condition.type).toBe("llm");
    expect(houseEdges[1].condition.prompt).toBe(
      "The caller wants to make a new booking.",
    );

    expect(houseEdges[2].target.node_id).toBe("lookup");
    expect(houseEdges[2].condition.type).toBe("llm");
    expect(houseEdges[2].condition.prompt).toBe(
      "The caller asks about an existing booking.",
    );
  });

  it("has returning as a prompt node", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const nodes = config.conversation_flow.nodes as Array<
      Record<string, unknown> & { id: string; type: string }
    >;
    const returning = nodes.find((n) => n.id === "returning");
    expect(returning).toBeDefined();
    expect(returning?.type).toBe("prompt");
    expect((returning as Record<string, unknown>).instructions_mode).toBe(
      "append",
    );
  });

  it("has greeting-to-returning before greeting-to-intent", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const edges = (config.conversation_flow.edges ?? []) as Array<
      Record<string, unknown> & { id: string; start_node_id: string }
    >;
    const returningIndex = edges.findIndex(
      (e) => e.id === "greeting-to-returning",
    );
    const intentIndex = edges.findIndex((e) => e.id === "greeting-to-intent");
    expect(returningIndex).toBeGreaterThan(-1);
    expect(intentIndex).toBeGreaterThan(-1);
    expect(returningIndex).toBeLessThan(intentIndex);
  });

  it("has returning edges in order: wrap_up, lookup, intent", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const edges = (config.conversation_flow.edges ?? []) as Array<
      Record<string, unknown> & {
        start_node_id: string;
        target: { node_id: string };
        condition: { type: string; prompt?: string };
      }
    >;
    const returningEdges = edges.filter((e) => e.start_node_id === "returning");
    expect(returningEdges).toHaveLength(3);

    expect(returningEdges[0].target.node_id).toBe("wrap_up");
    expect(returningEdges[0].condition.type).toBe("expression");

    expect(returningEdges[1].target.node_id).toBe("lookup");
    expect(returningEdges[1].condition.type).toBe("llm");
    expect(returningEdges[1].condition.prompt).toBe(
      "The caller wants to check an existing booking.",
    );

    expect(returningEdges[2].target.node_id).toBe("intent");
    expect(returningEdges[2].condition.type).toBe("llm");
    expect(returningEdges[2].condition.prompt).toBe(
      "The caller has any other request, such as a new booking or a hotel question.",
    );
  });

  it("has LLM edges from booking and lookup back to intent", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const edges = (config.conversation_flow.edges ?? []) as Array<
      Record<string, unknown> & {
        start_node_id: string;
        target: { node_id: string };
        condition: { type: string; prompt?: string };
      }
    >;
    const bookingToIntent = edges.find(
      (e) =>
        e.start_node_id === "booking" &&
        e.target.node_id === "intent" &&
        e.condition.type === "llm",
    );
    const lookupToIntent = edges.find(
      (e) =>
        e.start_node_id === "lookup" &&
        e.target.node_id === "intent" &&
        e.condition.type === "llm",
    );
    expect(bookingToIntent).toBeDefined();
    expect(bookingToIntent?.condition.prompt).toBe(
      "The caller has a different request that is not about this booking.",
    );
    expect(lookupToIntent).toBeDefined();
    expect(lookupToIntent?.condition.prompt).toBe(
      "The caller has a different request that is not about this booking.",
    );
  });

  it("has a 300-second wrap_up edge on every prompt node", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const nodes = config.conversation_flow.nodes as Array<
      Record<string, unknown> & { id: string; type: string }
    >;
    const edges = (config.conversation_flow.edges ?? []) as Array<
      Record<string, unknown> & {
        start_node_id: string;
        target: { node_id: string };
        condition: { type: string; expression?: Record<string, unknown> };
      }
    >;
    const promptIds = new Set(
      nodes.filter((n) => n.type === "prompt").map((n) => n.id),
    );
    for (const id of promptIds) {
      const wrapUpEdge = edges.find(
        (e) =>
          e.start_node_id === id &&
          e.target.node_id === "wrap_up" &&
          e.condition.type === "expression" &&
          (e.condition.expression as Record<string, unknown>)?.op === ">=",
      );
      expect(wrapUpEdge).toBeDefined();
    }
  });
});

describe("replaceHangupPlaceholder", () => {
  it("replaces the placeholder in every tool node", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    const replaced = replaceHangupPlaceholder(
      config,
      "HANGUP_TOOL_ID",
      "real-tool-id-123",
    );
    const toolNodes = (
      replaced.conversation_flow.nodes as Array<
        Record<string, unknown> & { type: string; shared_tool_id?: string }
      >
    ).filter((n) => n.type === "tool");
    expect(toolNodes.length).toBeGreaterThan(0);
    for (const node of toolNodes) {
      expect(node.shared_tool_id).toBe("real-tool-id-123");
    }
    expect(JSON.stringify(replaced)).not.toContain("HANGUP_TOOL_ID");
  });

  it("throws when the placeholder is still present after replacement", () => {
    const config = loadAssistantConfig(assistantJsonPath);
    expect(() =>
      replaceHangupPlaceholder(config, "HANGUP_TOOL_ID", "HANGUP_TOOL_ID"),
    ).toThrow(/still present/);
  });
});

describe("findExistingAssistant", () => {
  const assistants = [
    { id: "a1", name: "Front Desk Bot" },
    { id: "a2", name: "Telnyxview Hotel Sydney" },
    { id: "a3", name: "Telnyxview Hotel Sydney" },
  ];

  it("returns the first assistant with a matching name", () => {
    const found = findExistingAssistant(assistants, "Telnyxview Hotel Sydney");

    expect(found?.id).toBe("a2");
  });

  it("returns undefined when no assistant matches", () => {
    expect(findExistingAssistant(assistants, "Spa Concierge")).toBeUndefined();
  });

  it("returns undefined for an empty list", () => {
    expect(
      findExistingAssistant([], "Telnyxview Hotel Sydney"),
    ).toBeUndefined();
  });
});

describe("findExistingMcpServer", () => {
  const servers = [
    { id: "m1", name: "Other" },
    { id: "m2", name: "telnyxview-hotel-mcp" },
    { id: "m3", name: "telnyxview-hotel-mcp" },
  ];

  it("returns the first MCP server with a matching name", () => {
    const found = findExistingMcpServer(servers, "telnyxview-hotel-mcp");
    expect(found?.id).toBe("m2");
  });

  it("returns undefined when no server matches", () => {
    expect(findExistingMcpServer(servers, "Missing")).toBeUndefined();
  });

  it("returns undefined for an empty list", () => {
    expect(findExistingMcpServer([], "telnyxview-hotel-mcp")).toBeUndefined();
  });
});

describe("buildMcpServerUrl", () => {
  it("strips the path from a webhook URL and appends /mcp", () => {
    const url = buildMcpServerUrl(
      "https://telnyxview-hotel-ac31a055-b.telnyxcompute.com/webhook/dynamic-vars",
    );
    expect(url).toBe(
      "https://telnyxview-hotel-ac31a055-b.telnyxcompute.com/mcp",
    );
  });

  it("handles a webhook URL that already ends with a slash", () => {
    const url = buildMcpServerUrl("https://example.com/webhook/");
    expect(url).toBe("https://example.com/mcp");
  });

  it("handles a webhook URL with no path", () => {
    const url = buildMcpServerUrl("https://example.com");
    expect(url).toBe("https://example.com/mcp");
  });
});

describe("buildMcpServerPayload", () => {
  it("returns the correct payload with extra_meta", () => {
    const payload = buildMcpServerPayload(
      "https://example.com/mcp",
      "my-secret-ref",
    );
    expect(payload.name).toBe("telnyxview-hotel-mcp");
    expect(payload.type).toBe("http");
    expect(payload.url).toBe("https://example.com/mcp");
    expect(payload.api_key_ref).toBe("my-secret-ref");
    expect(payload.allowed_tools).toEqual([
      "check_availability",
      "book_room",
      "get_booking",
    ]);
    expect(payload.extra_meta).toEqual({
      caller: "{{telnyx_end_user_target}}",
    });
  });
});

describe("buildHangupToolPayload", () => {
  it("returns a hangup tool with a description", () => {
    const payload = buildHangupToolPayload();
    expect(payload.display_name).toBe("telnyxview-hangup");
    expect(payload.type).toBe("hangup");
    expect(payload.hangup.description).toBe(
      "End the call after the closing message has been spoken.",
    );
  });
});

describe("extractMcpServers", () => {
  it("returns the array when the response is a top-level array", () => {
    const servers = [{ name: "telnyxview-hotel-mcp", id: "m1" }];
    expect(extractMcpServers(servers)).toEqual(servers);
  });

  it("unwraps data when the response is { data: [...] }", () => {
    const servers = [{ name: "telnyxview-hotel-mcp", id: "m1" }];
    expect(extractMcpServers({ data: servers })).toEqual(servers);
  });

  it("returns an empty array for an unexpected shape", () => {
    expect(extractMcpServers(null)).toEqual([]);
    expect(extractMcpServers({})).toEqual([]);
    expect(extractMcpServers("unexpected")).toEqual([]);
  });
});

describe("extractId", () => {
  it("returns the id from a bare object", () => {
    expect(extractId({ id: "bare-id" })).toBe("bare-id");
  });

  it("returns the id from { data: { id } }", () => {
    expect(extractId({ data: { id: "wrapped-id" } })).toBe("wrapped-id");
  });

  it("throws when no string id is found", () => {
    expect(() => extractId({})).toThrow(/did not contain a string id/);
    expect(() => extractId({ data: {} })).toThrow(
      /did not contain a string id/,
    );
    expect(() => extractId(null)).toThrow(/did not contain a string id/);
  });
});
