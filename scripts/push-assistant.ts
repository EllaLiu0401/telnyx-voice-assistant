import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import type {
  AssistantCreateParams,
  AssistantUpdateParams,
} from "telnyx/resources/ai/assistants";
import { telnyx } from "./lib/telnyx";

const assistantConfigSchema = z.object({
  name: z.string().min(1),
  model: z.string().min(1),
  greeting: z.string(),
  instructions: z.string().min(1),
  voice_settings: z
    .object({
      voice: z.string().min(1),
      voice_speed: z.number().min(0.6).max(1.5).optional(),
    })
    .optional(),
  transcription: z
    .object({
      model: z.string().min(1),
      language: z.string().optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  conversation_flow: z.object({
    start_node_id: z.string().min(1),
    nodes: z.array(z.record(z.string(), z.unknown())).min(1),
    edges: z.array(z.record(z.string(), z.unknown())).optional(),
  }),
});

export type AssistantConfig = z.infer<typeof assistantConfigSchema>;

export function loadAssistantConfig(path: string): AssistantConfig {
  return assistantConfigSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

export function findExistingAssistant<T extends { name: string }>(
  assistants: readonly T[],
  name: string,
): T | undefined {
  return assistants.find((assistant) => assistant.name === name);
}

async function main(): Promise<void> {
  const configPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../assistant/assistant.json",
  );
  const config = loadAssistantConfig(configPath);

  const list = await telnyx.ai.assistants.list();
  const existing = findExistingAssistant(list.data, config.name);

  const assistant = existing
    ? await telnyx.ai.assistants.update(
        existing.id,
        config as unknown as AssistantUpdateParams,
      )
    : await telnyx.ai.assistants.create(
        config as unknown as AssistantCreateParams,
      );

  const texmlAppId = assistant.telephony_settings?.default_texml_app_id;
  if (!texmlAppId) {
    throw new Error(
      "The assistant has no telephony_settings.default_texml_app_id, so there is no TeXML app to point the phone number at.",
    );
  }

  const phoneNumber = process.env.PHONE_NUMBER;
  if (!phoneNumber || !phoneNumber.startsWith("+")) {
    throw new Error(
      "PHONE_NUMBER is not set or is not in full E.164 format (e.g. +61283607010).",
    );
  }

  let target: { id: string } | undefined;
  for await (const candidate of telnyx.phoneNumbers.list({
    filter: { phone_number: phoneNumber },
  })) {
    if (candidate.phone_number === phoneNumber) {
      target = candidate;
      break;
    }
  }
  if (!target) {
    throw new Error(
      "PHONE_NUMBER was not found in the account's phone numbers.",
    );
  }

  const updated = await telnyx.phoneNumbers.update(target.id, {
    connection_id: texmlAppId,
  });

  console.log(`assistant_id=${assistant.id}`);
  console.log(`texml_app_id=${texmlAppId}`);
  console.log(`phone_number_status=${updated.data?.status ?? "unknown"}`);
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
