import { env } from "@telnyx/edge-runtime";
import { z } from "zod";
import { log, maskPhone } from "./log";
import { verifySignature } from "./verify";

type GetPublicKey = () => Promise<string | null>;

/** Dependencies injected into the app so route handling stays testable. */
export interface AppDeps {
  getPublicKey: GetPublicKey;
}

type Route = {
  method: string;
  path: string;
  handler: (req: Request) => Promise<Response>;
};

/** Dynamic-variable names in one place; M3 wires live values into the responses. */
const DYNAMIC_VARIABLES = {
  bookingEnabled: "booking_enabled",
  guestStatus: "guest_status",
} as const;

// Webhook payloads are a few hundred bytes; anything bigger is refused before
// the body is ever read into memory.
const MAX_WEBHOOK_BODY_BYTES = 65536;

// Lenient on purpose: a single field with an unexpected type loses only that
// field, so the call continues instead of degrading to "unknown" (AGENTS D1).
const webhookBodySchema = z.object({
  data: z
    .object({
      payload: z
        .object({
          telnyx_conversation_id: z.string().nullish().catch(null),
          call_control_id: z.string().nullish().catch(null),
          telnyx_end_user_target: z.string().nullish().catch(null),
        })
        .nullish()
        .catch(null),
    })
    .nullish()
    .catch(null),
});

/** Short cause for a log field; only the error text, never the body or the key. */
function shortError(err: unknown): string {
  if (err instanceof Error) {
    return `${err.name}: ${err.message}`.slice(0, 120);
  }
  return "unknown";
}

/** Build the app; the one route table (AGENTS C3) lives only here. */
export function createApp(deps: AppDeps): {
  fetch(req: Request): Promise<Response>;
} {
  const routes: Route[] = [
    {
      method: "POST",
      path: "/webhook/dynamic-vars",
      handler: (req) => handleDynamicVars(req, deps.getPublicKey),
    },
    {
      method: "GET",
      path: "/health",
      handler: async () => new Response("ok", { status: 200 }),
    },
    {
      method: "POST",
      path: "/mcp",
      handler: async () => new Response("not implemented", { status: 501 }),
    },
  ];

  return {
    async fetch(req: Request): Promise<Response> {
      const route = routes.find(
        (candidate) =>
          candidate.method === req.method &&
          candidate.path === new URL(req.url).pathname,
      );
      if (!route) {
        return new Response("not found", { status: 404 });
      }
      return route.handler(req);
    },
  };
}

/** Placeholder dynamic variables for M2; M3 replaces them with live KV reads. */
function fixedVariables(): { dynamic_variables: Record<string, string> } {
  return {
    dynamic_variables: {
      [DYNAMIC_VARIABLES.bookingEnabled]: "true",
      [DYNAMIC_VARIABLES.guestStatus]: "unknown",
    },
  };
}

/** The safe answer for any failure: every variable "unknown" (AGENTS D1). */
function unknownVariables(): { dynamic_variables: Record<string, string> } {
  return {
    dynamic_variables: {
      [DYNAMIC_VARIABLES.bookingEnabled]: "unknown",
      [DYNAMIC_VARIABLES.guestStatus]: "unknown",
    },
  };
}

async function handleDynamicVars(
  req: Request,
  getPublicKey: GetPublicKey,
): Promise<Response> {
  const startedAt = Date.now();
  const latencyMs = (): number => Date.now() - startedAt;

  const contentLength = Number(req.headers.get("content-length"));
  if (contentLength > MAX_WEBHOOK_BODY_BYTES) {
    log("webhook.dynamic_vars", {
      level: "warn",
      node: "dynamic_vars",
      outcome: "bad_payload",
      error: "too_large",
      latency_ms: latencyMs(),
    });
    return new Response("payload too large", { status: 413 });
  }

  // A failing read answers exactly like a bad signature, so callers learn
  // nothing about what broke on our side.
  let rawBody: string;
  let publicKey: string | null;
  try {
    rawBody = await req.text();
    publicKey = await getPublicKey();
  } catch {
    log("webhook.dynamic_vars", {
      level: "error",
      node: "dynamic_vars",
      outcome: "unauthorized",
      latency_ms: latencyMs(),
    });
    return Response.json({ error: "invalid signature" }, { status: 401 });
  }

  if (!publicKey) {
    // Answer exactly like a bad signature so callers learn nothing about our configuration.
    log("webhook.dynamic_vars", {
      level: "error",
      node: "dynamic_vars",
      outcome: "unauthorized",
      latency_ms: latencyMs(),
    });
    return Response.json({ error: "invalid signature" }, { status: 401 });
  }

  const verified = await verifySignature(rawBody, req.headers, publicKey);
  if (!verified.ok) {
    log("webhook.dynamic_vars", {
      level: "warn",
      node: "dynamic_vars",
      outcome: "bad_signature",
      error: verified.reason,
      latency_ms: latencyMs(),
    });
    return Response.json({ error: "invalid signature" }, { status: 401 });
  }

  // Only post-verification work runs inside this catch-all (AGENTS D1).
  try {
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch (err) {
      log("webhook.dynamic_vars", {
        level: "warn",
        node: "dynamic_vars",
        outcome: "bad_payload",
        error: `json:${shortError(err)}`,
        latency_ms: latencyMs(),
      });
      return Response.json(unknownVariables());
    }

    try {
      const body = webhookBodySchema.parse(parsedBody);
      const payload = body.data?.payload;
      const conversationId =
        payload?.telnyx_conversation_id ?? payload?.call_control_id ?? null;
      log("webhook.dynamic_vars", {
        conversation_id: conversationId,
        caller_masked: maskPhone(payload?.telnyx_end_user_target),
        node: "dynamic_vars",
        outcome: "ok",
        latency_ms: latencyMs(),
      });
      return Response.json(fixedVariables());
    } catch (err) {
      log("webhook.dynamic_vars", {
        level: "warn",
        node: "dynamic_vars",
        outcome: "bad_payload",
        error: `schema:${shortError(err)}`,
        latency_ms: latencyMs(),
      });
      return Response.json(unknownVariables());
    }
  } catch (err) {
    // The call must survive any unexpected failure with usable defaults (AGENTS D1).
    log("webhook.dynamic_vars", {
      level: "error",
      node: "dynamic_vars",
      outcome: "degraded_default",
      error: shortError(err),
      latency_ms: latencyMs(),
    });
    return Response.json(unknownVariables());
  }
}

let cachedPublicKey: string | null = null;

/** Read the webhook public key once and cache it in module memory (AGENTS A1); failed reads count as missing. */
async function getPublicKey(): Promise<string | null> {
  if (cachedPublicKey !== null) {
    return cachedPublicKey;
  }
  try {
    const key = await env.SECRETS.get("TELNYX_PUBLIC_KEY");
    if (key) {
      cachedPublicKey = key;
      return key;
    }
  } catch {
    // A rejected secret read behaves like a missing secret, so the webhook answers 401 instead of crashing.
  }
  return null;
}

const app = createApp({ getPublicKey });

/** The deployed entry whose fetch(req) the Telnyx Edge runtime calls. */
export default {
  fetch(req: Request): Promise<Response> {
    return app.fetch(req);
  },
};
