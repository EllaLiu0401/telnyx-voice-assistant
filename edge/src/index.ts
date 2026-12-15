import { env } from "@telnyx/edge-runtime";
import { z } from "zod";
import { guestHmac, guestStatus, normalizePhone, todayInSydney } from "./guest";
import { FLAG_BOOKING_ENABLED, guestKey } from "./keys";
import { log, maskPhone } from "./log";
import { withTimeout } from "./timeout";
import { verifySignature } from "./verify";

// The platform discovers Actor classes only through the entry file's exports (AGENTS D2);
// binding HOTEL in telnyx.toml stays in sync with this name.
export { HotelInventory } from "./hotel";

type SecretLookup =
  | { ok: true; key: string }
  | { ok: false; cause: "secret_missing" | "secret_read_failed" };

type SecretReader = () => Promise<SecretLookup>;

/** Dependencies injected into the app so route handling stays testable. */
export interface AppDeps {
  getPublicKey: SecretReader;
  /** Reader for the GUEST_HMAC_KEY secret; same caching shape as getPublicKey. */
  getHmacKey: SecretReader;
  /** KV store backing flag and guest reads; the deployed app uses env.HOTEL_KV. */
  kv: { get(key: string, options: { type: "json" }): Promise<unknown> };
  /** Clock source; the guest read uses it for "today" in Sydney. */
  now: () => Date;
}

type Route = {
  method: string;
  path: string;
  /** Match path and everything below it; the liveness probe family shares one handler (AGENTS C3). */
  subtree?: boolean;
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
      handler: (req) => handleDynamicVars(req, deps),
    },
    // Exact route first: /health/deep must not fall into the /health subtree.
    {
      method: "GET",
      path: "/health/deep",
      handler: () => handleHealthDeep(deps),
    },
    // Liveness answers before any binding is read, so a broken KV cannot
    // fail the platform's /health/liveness and /health/readiness probes (AGENTS A8).
    {
      method: "GET",
      path: "/health",
      subtree: true,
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
      const pathname = new URL(req.url).pathname;
      const route = routes.find(
        (candidate) =>
          candidate.method === req.method &&
          (candidate.path === pathname ||
            (candidate.subtree === true &&
              pathname.startsWith(candidate.path + "/"))),
      );
      if (!route) {
        return new Response("not found", { status: 404 });
      }
      return route.handler(req);
    },
  };
}

/**
 * Readiness probe: one KV flag read under a short timeout; the Actor
 * reachability check joins here in the next milestone step (AGENTS A8).
 */
async function handleHealthDeep(deps: AppDeps): Promise<Response> {
  const startedAt = Date.now();
  try {
    await withTimeout(
      deps.kv.get(FLAG_BOOKING_ENABLED, { type: "json" }),
      2000,
      "health.kv",
    );
    log("health.deep", {
      level: "info",
      node: "health",
      outcome: "ok",
      latency_ms: Date.now() - startedAt,
    });
    return Response.json({ kv: "ok" });
  } catch (err) {
    log("health.deep", {
      level: "error",
      node: "health",
      outcome: "kv_error",
      error: shortError(err),
      latency_ms: Date.now() - startedAt,
    });
    return Response.json({ kv: "fail" }, { status: 503 });
  }
}

/**
 * Read the human-set booking flag and normalize it to "true"/"false"/"unknown";
 * any failure degrades to "unknown" instead of throwing (AGENTS D1).
 */
async function readBookingFlag(
  kv: AppDeps["kv"],
  conversationId: string | null,
  callerMasked: string | null,
): Promise<string> {
  const startedAt = Date.now();
  try {
    const value = await withTimeout(
      kv.get(FLAG_BOOKING_ENABLED, { type: "json" }),
      2500,
      "kv.flag",
    );
    log("kv.read", {
      level: "info",
      conversation_id: conversationId,
      caller_masked: callerMasked,
      node: "flag",
      outcome: "ok",
      latency_ms: Date.now() - startedAt,
    });
    if (value === "true" || value === true) {
      return "true";
    }
    if (value === "false" || value === false) {
      return "false";
    }
    return "unknown";
  } catch (err) {
    log("kv.read", {
      level: "error",
      conversation_id: conversationId,
      caller_masked: callerMasked,
      node: "flag",
      outcome: "kv_error",
      latency_ms: Date.now() - startedAt,
      error: shortError(err),
    });
    return "unknown";
  }
}

/**
 * Look up the caller's guest record and classify it; any failure degrades to
 * "unknown" instead of throwing (AGENTS D1). The result routes and greets only,
 * never authorizes (AGENTS A5).
 */
async function readGuestStatus(
  deps: AppDeps,
  callerRaw: string | null,
  conversationId: string | null,
  callerMasked: string | null,
): Promise<string> {
  const phone = normalizePhone(callerRaw);
  if (phone === null) {
    // Nothing identifiable to look up and nothing worth a log line.
    return "unknown";
  }
  const startedAt = Date.now();
  try {
    const secret = await deps.getHmacKey();
    if (!secret.ok) {
      log("kv.read", {
        level: "error",
        conversation_id: conversationId,
        caller_masked: callerMasked,
        node: "guest",
        outcome: "kv_error",
        error: secret.cause,
        latency_ms: Date.now() - startedAt,
      });
      return "unknown";
    }
    const guestRecordKey = guestKey(await guestHmac(phone, secret.key));
    const record = await withTimeout(
      deps.kv.get(guestRecordKey, { type: "json" }),
      2500,
      "kv.guest",
    );
    const status = guestStatus(record, todayInSydney(deps.now()));
    log("kv.read", {
      level: "info",
      conversation_id: conversationId,
      caller_masked: callerMasked,
      node: "guest",
      outcome: "ok",
      latency_ms: Date.now() - startedAt,
    });
    return status;
  } catch (err) {
    // The phone, HMAC, key and record never reach a log line (AGENTS A6).
    log("kv.read", {
      level: "error",
      conversation_id: conversationId,
      caller_masked: callerMasked,
      node: "guest",
      outcome: "kv_error",
      error: shortError(err),
      latency_ms: Date.now() - startedAt,
    });
    return "unknown";
  }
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
  deps: AppDeps,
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
  let secret: SecretLookup;
  try {
    rawBody = await req.text();
    secret = await deps.getPublicKey();
  } catch (err) {
    log("webhook.dynamic_vars", {
      level: "error",
      node: "dynamic_vars",
      outcome: "unauthorized",
      error: shortError(err),
      latency_ms: latencyMs(),
    });
    return Response.json({ error: "invalid signature" }, { status: 401 });
  }

  if (!secret.ok) {
    // Answer exactly like a bad signature so callers learn nothing about our configuration;
    // the log still tells ops whether the secret is absent or its binding is broken.
    log("webhook.dynamic_vars", {
      level: "error",
      node: "dynamic_vars",
      outcome: "unauthorized",
      error: secret.cause,
      latency_ms: latencyMs(),
    });
    return Response.json({ error: "invalid signature" }, { status: 401 });
  }

  const verified = await verifySignature(rawBody, req.headers, secret.key);
  if (!verified.ok) {
    log("webhook.dynamic_vars", {
      // level error, not warn: a plain Error inside the verifier means our side is broken, not an attack.
      level: verified.reason === "verifier_error" ? "error" : "warn",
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
      const callerRaw = payload?.telnyx_end_user_target ?? null;
      const callerMasked = maskPhone(callerRaw);
      // Both reads degrade to "unknown" instead of throwing, so one slow or
      // broken read cannot break the other (AGENTS D1).
      const [bookingEnabled, guestStatusValue] = await Promise.all([
        readBookingFlag(deps.kv, conversationId, callerMasked),
        readGuestStatus(deps, callerRaw, conversationId, callerMasked),
      ]);
      // A Telnyx payload change would otherwise vanish as silent null IDs in "ok" lines.
      const missingIds = conversationId === null;
      log("webhook.dynamic_vars", {
        level: missingIds ? "warn" : "info",
        conversation_id: conversationId,
        caller_masked: callerMasked,
        node: "dynamic_vars",
        outcome: "ok",
        error: missingIds ? "missing_ids" : undefined,
        latency_ms: latencyMs(),
      });
      return Response.json({
        dynamic_variables: {
          [DYNAMIC_VARIABLES.bookingEnabled]: bookingEnabled,
          [DYNAMIC_VARIABLES.guestStatus]: guestStatusValue,
        },
      });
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

// Tied to telnyx-env.d.ts, so `telnyx-edge types` regenerations keep it in sync.
type SecretName = Parameters<typeof env.SECRETS.get>[0];

const cachedSecrets = new Map<string, string>();

/** Read a secret once and cache it in module memory (AGENTS A1); a hung read degrades via withTimeout, failures are returned as a cause, never thrown. */
async function cachedSecret(name: SecretName): Promise<SecretLookup> {
  const cached = cachedSecrets.get(name);
  if (cached !== undefined) {
    return { ok: true, key: cached };
  }
  try {
    const key = await withTimeout(
      env.SECRETS.get(name),
      2500,
      "secrets." + name,
    );
    if (key) {
      cachedSecrets.set(name, key);
      return { ok: true, key };
    }
    return { ok: false, cause: "secret_missing" };
  } catch {
    // A rejected or hung secret read behaves like a missing secret, so the webhook answers instead of crashing.
    return { ok: false, cause: "secret_read_failed" };
  }
}

const app = createApp({
  getPublicKey: () => cachedSecret("TELNYX_PUBLIC_KEY"),
  getHmacKey: () => cachedSecret("GUEST_HMAC_KEY"),
  // Lazy on purpose: touching env.HOTEL_KV at module load would crash every
  // route on a binding problem; here the failure surfaces as a logged
  // kv_error inside readBookingFlag instead.
  kv: {
    get: (key, options) => env.HOTEL_KV.get(key, options),
  },
  now: () => new Date(),
});

/** The deployed entry whose fetch(req) the Telnyx Edge runtime calls. */
export default {
  fetch(req: Request): Promise<Response> {
    return app.fetch(req);
  },
};
