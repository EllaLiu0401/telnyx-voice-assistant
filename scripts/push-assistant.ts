import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import type {
  AssistantCreateParams,
  AssistantUpdateParams,
  InferenceEmbedding,
} from "telnyx/resources/ai/assistants";
import type {
  McpServerCreateParams,
  McpServerUpdateParams,
} from "telnyx/resources/ai/mcp-servers";
import type { ToolCreateParams } from "telnyx/resources/ai/tools";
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
      tool_call_audio: z
        .object({
          type: z.string().min(1),
          value: z.string().min(1),
          volume: z.number().min(0).max(1).optional(),
        })
        .optional(),
    })
    .optional(),
  interruption_settings: z
    .object({
      disable_greeting_interruption: z.boolean().optional(),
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

/** Returns the first MCP server in `servers` whose name is `name`. */
export function findExistingMcpServer<T extends { name: string }>(
  servers: readonly T[],
  name: string,
): T | undefined {
  return servers.find((server) => server.name === name);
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

/** Derives the MCP server base URL from the dynamic-variables webhook URL. */
export function buildMcpServerUrl(webhookUrl: string): string {
  const url = new URL(webhookUrl);
  return `${url.origin}/mcp`;
}

/** Undocumented Telnyx field supported by the API but not in the SDK types. */
export type McpServerExtraMeta = Record<string, string>;

export type McpServerPayload = McpServerCreateParams & {
  extra_meta: McpServerExtraMeta;
};

/** Builds the payload for creating or updating the hotel's MCP server. */
export function buildMcpServerPayload(
  url: string,
  apiKeyRef: string,
): McpServerPayload {
  return {
    name: "telnyxview-hotel-mcp",
    type: "http",
    url,
    api_key_ref: apiKeyRef,
    allowed_tools: ["check_availability", "book_room", "get_booking"],
    extra_meta: { caller: "{{telnyx_end_user_target}}" },
  };
}

/** Builds the payload for creating the org-level hangup tool. */
export function buildHangupToolPayload(): ToolCreateParams & {
  hangup: { description: string };
} {
  return {
    display_name: "telnyxview-hangup",
    type: "hangup",
    hangup: {
      description: "End the call after the closing message has been spoken.",
    },
  };
}

/**
 * The live API returns either a top-level array or `{ data: [...] }`.
 * Accept either shape and fall back to `[]` for anything unexpected.
 */
export function extractMcpServers(
  response: unknown,
): Array<Record<string, unknown> & { name: string; id?: string }> {
  let raw: unknown[] = [];
  if (Array.isArray(response)) {
    raw = response;
  } else if (
    response !== null &&
    typeof response === "object" &&
    "data" in response &&
    Array.isArray((response as Record<string, unknown>).data)
  ) {
    raw = (response as Record<string, unknown>).data as unknown[];
  }
  return raw.filter(
    (item): item is Record<string, unknown> & { name: string; id?: string } =>
      item !== null &&
      typeof item === "object" &&
      typeof (item as Record<string, unknown>).name === "string",
  );
}

/**
 * The live API returns the resource either bare or wrapped in `{ data: {...} }`.
 * Extract a string `id` from either shape and throw if none is found.
 */
export function extractId(response: unknown): string {
  let candidate: unknown = response;
  if (
    candidate !== null &&
    typeof candidate === "object" &&
    "data" in candidate
  ) {
    candidate = (candidate as Record<string, unknown>).data;
  }
  if (
    candidate !== null &&
    typeof candidate === "object" &&
    typeof (candidate as Record<string, unknown>).id === "string"
  ) {
    return (candidate as Record<string, unknown>).id as string;
  }
  throw new Error("MCP server response did not contain a string id.");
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
  // The API requires `hangup` on create, but the SDK type omits it (SDK type gap).
  const payload = buildHangupToolPayload() as ToolCreateParams;
  const created = await telnyx.ai.tools.create(payload);
  return created.id;
}

/** Requires the MCP_SECRET_REF env var (identifier of a Telnyx integration secret). */
function requireMcpSecretRef(): string {
  const ref = process.env.MCP_SECRET_REF;
  if (!ref) {
    throw new Error(
      "MCP_SECRET_REF is not set. It must be the identifier of a Telnyx integration secret.",
    );
  }
  return ref;
}

/** Finds or creates the hotel MCP server and returns its id. */
async function resolveMcpServerId(
  config: AssistantConfig,
  apiKeyRef: string,
): Promise<string> {
  const webhookUrl = config.dynamic_variables_webhook_url;
  if (!webhookUrl) {
    throw new Error(
      "dynamic_variables_webhook_url is required to derive the MCP server URL.",
    );
  }
  const url = buildMcpServerUrl(webhookUrl);
  const payload = buildMcpServerPayload(url, apiKeyRef);

  // SDK pagination for mcpServers.list() breaks because the API returns
  // { data: [...] } while the SDK expects a top-level array.
  const listResponse = await telnyx.get<unknown>("/ai/mcp_servers");
  const servers = extractMcpServers(listResponse);
  const existing = findExistingMcpServer(servers, "telnyxview-hotel-mcp");
  if (existing?.id) {
    const updateResponse = await telnyx.ai.mcpServers.update(existing.id, {
      ...payload,
      extra_meta: payload.extra_meta,
    } as McpServerUpdateParams);
    return extractId(updateResponse);
  }
  const createResponse = await telnyx.ai.mcpServers.create({
    ...payload,
    extra_meta: payload.extra_meta,
  } as McpServerCreateParams);
  return extractId(createResponse);
}

/** Creates the assistant on first push and updates it on every push after. */
async function upsertAssistant(
  config: AssistantConfig,
  mcpServerId: string,
): Promise<InferenceEmbedding> {
  const list = await telnyx.ai.assistants.list();
  const existing = findExistingAssistant(list.data, config.name);
  const payload = {
    ...config,
    mcp_servers: [{ id: mcpServerId }],
  };
  // The zod schema models nodes and edges as generic records, which is wider
  // than the SDK's param types, so the schema-validated config is cast through
  // `unknown` instead of mirroring every SDK field in zod.
  return existing
    ? await telnyx.ai.assistants.update(
        existing.id,
        payload as unknown as AssistantUpdateParams,
      )
    : await telnyx.ai.assistants.create(
        payload as unknown as AssistantCreateParams,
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
  // Resolve all prerequisites before any write, so a missing env var or
  // unknown resource fails fast instead of after a live tool was created.
  const mcpSecretRef = requireMcpSecretRef();
  const phoneNumberId = await findPhoneNumberId(requirePhoneNumber());
  const hangupToolId = await resolveHangupToolId();
  const mcpServerId = await resolveMcpServerId(config, mcpSecretRef);
  const resolvedConfig = replaceHangupPlaceholder(
    config,
    "HANGUP_TOOL_ID",
    hangupToolId,
  );
  const assistant = await upsertAssistant(resolvedConfig, mcpServerId);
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
