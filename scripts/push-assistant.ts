import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import type {
  AssistantCreateParams,
  AssistantUpdateParams,
  InferenceEmbedding,
} from "telnyx/resources/ai/assistants";
import { telnyx } from "./lib/telnyx";

const assistantConfigSchema = z.object({
  name: z.string().min(1),
  model: z.string().min(1),
  greeting: z.string(),
  instructions: z.string().min(1),
  dynamic_variables_webhook_url: z.string().url().optional(),
  dynamic_variables_webhook_timeout_ms: z
    .number()
    .int()
    .min(1)
    .max(10000)
    .optional(),
  dynamic_variables: z.record(z.string(), z.string()).optional(),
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

/** The shape of a validated assistant JSON config file. */
export type AssistantConfig = z.infer<typeof assistantConfigSchema>;

/** Reads and validates the assistant JSON config file at `path`. */
export function loadAssistantConfig(path: string): AssistantConfig {
  return assistantConfigSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

/** Returns the first assistant in `assistants` whose name is `name`. */
export function findExistingAssistant<T extends { name: string }>(
  assistants: readonly T[],
  name: string,
): T | undefined {
  return assistants.find((assistant) => assistant.name === name);
}

/**
 * Replaces every exact string occurrence of `placeholder` with `replacement`
 * inside `config` and re-validates the result.
 */
export function replaceHangupPlaceholder(
  config: AssistantConfig,
  placeholder: string,
  replacement: string,
): AssistantConfig {
  const clone = JSON.parse(JSON.stringify(config)) as unknown;

  const walk = (obj: unknown): void => {
    if (obj !== null && typeof obj === "object") {
      if (Array.isArray(obj)) {
        for (const item of obj) walk(item);
      } else {
        for (const key of Object.keys(obj)) {
          const value = (obj as Record<string, unknown>)[key];
          if (value === placeholder) {
            (obj as Record<string, unknown>)[key] = replacement;
          } else {
            walk(value);
          }
        }
      }
    }
  };

  walk(clone);
  const validated = assistantConfigSchema.parse(clone);

  if (JSON.stringify(validated).includes(placeholder)) {
    throw new Error(
      `Placeholder "${placeholder}" is still present after replacement.`,
    );
  }

  return validated;
}

/** Finds or creates the org-level hangup tool and returns its id. */
async function resolveHangupToolId(): Promise<string> {
  const tools = telnyx.ai.tools.list({
    "filter[name]": "telnyxview-hangup",
    "filter[type]": "hangup",
  });
  for await (const tool of tools) {
    if (tool.display_name === "telnyxview-hangup") {
      return tool.id;
    }
  }
  const created = await telnyx.ai.tools.create({
    display_name: "telnyxview-hangup",
    type: "hangup",
  });
  return created.id;
}

/** Creates the assistant on first push and updates it on every push after. */
async function upsertAssistant(
  config: AssistantConfig,
): Promise<InferenceEmbedding> {
  const list = await telnyx.ai.assistants.list();
  const existing = findExistingAssistant(list.data, config.name);
  // The zod schema models nodes and edges as generic records, which is wider
  // than the SDK's param types, so the schema-validated config is cast through
  // `unknown` instead of mirroring every SDK field in zod.
  return existing
    ? await telnyx.ai.assistants.update(
        existing.id,
        config as unknown as AssistantUpdateParams,
      )
    : await telnyx.ai.assistants.create(
        config as unknown as AssistantCreateParams,
      );
}

/** Returns the assistant's default TeXML app id or throws when it has none. */
function requireTexmlAppId(assistant: InferenceEmbedding): string {
  const texmlAppId = assistant.telephony_settings?.default_texml_app_id;
  if (!texmlAppId) {
    throw new Error(
      "The assistant has no telephony_settings.default_texml_app_id, so there is no TeXML app to point the phone number at.",
    );
  }
  return texmlAppId;
}

/** Requires the PHONE_NUMBER env var in full E.164 format (starts with `+`). */
function requirePhoneNumber(): string {
  const phoneNumber = process.env.PHONE_NUMBER;
  if (!phoneNumber || !phoneNumber.startsWith("+")) {
    throw new Error(
      "PHONE_NUMBER is not set or is not in full E.164 format (e.g. +61283607010).",
    );
  }
  return phoneNumber;
}

/** Returns the id of the account phone number that equals `phoneNumber`. */
async function findPhoneNumberId(phoneNumber: string): Promise<string> {
  for await (const candidate of telnyx.phoneNumbers.list({
    filter: { phone_number: phoneNumber },
  })) {
    if (candidate.phone_number === phoneNumber) {
      return candidate.id;
    }
  }
  throw new Error("PHONE_NUMBER was not found in the account's phone numbers.");
}

/** Points the phone number at the assistant's TeXML app. */
async function bindNumberToTexmlApp(phoneNumberId: string, texmlAppId: string) {
  // Telnyx delivers inbound calls to the number's `connection_id`, and
  // assistant telephony runs as a TeXML app, so binding the number to that
  // app id is how callers reach the assistant.
  return telnyx.phoneNumbers.update(phoneNumberId, {
    connection_id: texmlAppId,
  });
}

/** Pushes the assistant config to Telnyx and points PHONE_NUMBER at it. */
async function main(): Promise<void> {
  const configPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../assistant/assistant.json",
  );
  const config = loadAssistantConfig(configPath);
  // Resolve the phone number before any write, so a missing or unknown
  // PHONE_NUMBER fails fast instead of after the live assistant was changed.
  const phoneNumberId = await findPhoneNumberId(requirePhoneNumber());
  const hangupToolId = await resolveHangupToolId();
  const resolvedConfig = replaceHangupPlaceholder(
    config,
    "HANGUP_TOOL_ID",
    hangupToolId,
  );
  const assistant = await upsertAssistant(resolvedConfig);
  const texmlAppId = requireTexmlAppId(assistant);
  const updated = await bindNumberToTexmlApp(phoneNumberId, texmlAppId);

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
