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

const webhookBodySchema = z.object({
  data: z
    .object({
      payload: z
        .object({
          telnyx_conversation_id: z.string().nullish(),
          call_control_id: z.string().nullish(),
          telnyx_end_user_target: z.string().nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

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

  try {
    const rawBody = await req.text();
    const publicKey = await getPublicKey();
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

    try {
      const body = webhookBodySchema.parse(JSON.parse(rawBody));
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
    } catch {
      log("webhook.dynamic_vars", {
        level: "warn",
        node: "dynamic_vars",
        outcome: "bad_payload",
        latency_ms: latencyMs(),
      });
      return Response.json(unknownVariables());
    }
  } catch {
    // The call must survive any unexpected failure with usable defaults (AGENTS D1).
    log("webhook.dynamic_vars", {
      level: "error",
      node: "dynamic_vars",
      outcome: "degraded_default",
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
