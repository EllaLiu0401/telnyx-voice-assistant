import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("../scripts/lib/telnyx", () => ({ telnyx: {} }));

import {
  findExistingAssistant,
  loadAssistantConfig,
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
    expect(config.conversation_flow.nodes).toHaveLength(2);
  });

  it("keeps voice_settings and transcription from the real assistant config", () => {
    const config = loadAssistantConfig(assistantJsonPath);

    expect(config.voice_settings?.voice).toBe(
      "Telnyx.Ultra.f786b574-daa5-4673-aa0c-cbe3e8534c02",
    );
    expect(config.voice_settings?.voice_speed).toBe(0.9);
    expect(config.transcription?.model).toBe("deepgram/flux");
    expect(config.transcription?.language).toBe("en");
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
