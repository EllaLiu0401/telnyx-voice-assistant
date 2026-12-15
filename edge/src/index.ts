import { env } from "@telnyx/edge-runtime";
import { z } from "zod";
import { readBookingFlag } from "./flag";
import {
  guestHmac,
  guestStatus,
  makeGuestRecorder,
  normalizePhone,
  todayInSydney,
} from "./guest";
import type { HotelInventory } from "./hotel";
import { FLAG_BOOKING_ENABLED, guestKey, HOTEL_ACTOR_NAME } from "./keys";
import { log, maskPhone } from "./log";
import { handleMcp } from "./mcp";
import { withTimeout } from "./timeout";
import { verifySignature } from "./verify";

// The platform discovers Actor classes only through the entry file's exports (AGENTS D2);
// binding HOTEL in telnyx.toml stays in sync with this name.
export { HotelInventory } from "./hotel";

type SecretLookup =
  | { ok: true; key: string }
  | { ok: false; cause: "secret_missing" | "secret_read_failed" };

type SecretReader = () => Promise<SecretLookup>;

/**
 * The HotelInventory calls this app makes: the three MCP methods plus the
 * health probe. idFromName() hands back the stub synchronously, but every
 * call on it crosses an RPC boundary, so even ping returns a Promise.
 */
export type HotelClient = Pick<
  HotelInventory,
  "availability" | "getBooking" | "book"
> & {
  ping(): Promise<"ok">;
};

/** Read-only Actor calls share one budget; a hung Actor must not stall the tools (AGENTS C2). */
const ACTOR_READ_TIMEOUT_MS = 3000;

/** book() gets a longer budget: its idempotency by conversation_id makes one timed-out try recoverable. */
const ACTOR_BOOK_TIMEOUT_MS = 5000;

/**
 * Wrap every HotelInventory call with its RPC budget; ping stays bare
 * because the /health/deep probe already runs under its own shorter budget.
 */
function withActorTimeouts(hotel: HotelClient): HotelClient {
  return {
    availability: (input) =>
      withTimeout(
        hotel.availability(input),
        ACTOR_READ_TIMEOUT_MS,
        "hotel.availability",
      ),
    getBooking: (input) =>
      withTimeout(
        hotel.getBooking(input),
        ACTOR_READ_TIMEOUT_MS,
        "hotel.getBooking",
      ),
    book: (input) =>
      withTimeout(hotel.book(input), ACTOR_BOOK_TIMEOUT_MS, "hotel.book"),
    ping: () => hotel.ping(),
  };
}

/** Dependencies injected into the app so route handling stays testable. */
export interface AppDeps {
  getPublicKey: SecretReader;
  /** Reader for the GUEST_HMAC_KEY secret; same caching shape as getPublicKey. */
  getHmacKey: SecretReader;
  /** Reader for the MCP_BEARER_TOKEN secret; a failed lookup becomes a 401 (AGENTS A3). */
  getMcpToken: SecretReader;
  /**
   * KV store backing the flag and guest reads plus the single guest write;
   * the deployed app uses env.HOTEL_KV.
   */
  kv: {
    get(key: string, options: { type: "json" }): Promise<unknown>;
    put(
      key: string,
      value: string,
      options: { expirationTtl: number },
    ): Promise<unknown>;
  };
  /** HotelInventory actor stub; built lazily like kv, never awaited itself. */
  hotel: HotelClient;
  /** Clock source; the guest read uses it for "today" in Sydney. */
  now: () => Date;
}

type Route = {
  /** "*" routes every method to the handler; the handler answers the rest. */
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
  todaySydney: "today_sydney",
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
  // Every tool-facing Actor call leaves through the budget wrapper, so a
  // hung RPC degrades to a tool error instead of stalling the caller.
  const budgeted: AppDeps = { ...deps, hotel: withActorTimeouts(deps.hotel) };
  const routes: Route[] = [
    {
      method: "POST",
      path: "/webhook/dynamic-vars",
      handler: (req) => handleDynamicVars(req, budgeted),
    },
    // Exact route first: /health/deep must not fall into the /health subtree.
    {
      method: "GET",
      path: "/health/deep",
      handler: () => handleHealthDeep(budgeted),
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
      // Every method reaches handleMcp; it rejects anything but POST itself.
      method: "*",
      path: "/mcp",
      handler: (req) => handleMcpRequest(req, budgeted),
    },
  ];

  return {
    async fetch(req: Request): Promise<Response> {
      // One catch-all round the whole table: every handler degrades itself,
      // so reaching here is a bug; answer a bare 500 with one log line and
      // no internals (AGENTS D1).
      try {
        const pathname = new URL(req.url).pathname;
        const route = routes.find(
          (candidate) =>
            (candidate.method === "*" || candidate.method === req.method) &&
            (candidate.path === pathname ||
              (candidate.subtree === true &&
                pathname.startsWith(candidate.path + "/"))),
        );
        if (!route) {
          return new Response("not found", { status: 404 });
        }
        return await route.handler(req);
      } catch (err) {
        log("app.unhandled", {
          level: "error",
          outcome: "bad_payload",
          error: shortError(err),
        });
        return new Response(null, { status: 500 });
      }
    },
  };
}

/** Probe budget: a hung dependency must not hold the platform's readiness check. */
const HEALTH_PROBE_TIMEOUT_MS = 2000;

/**
 * Readiness probe: the KV flag read and the Actor ping run in parallel, each
 * under a short timeout; 200 only when both answer (AGENTS A8).
 */
async function handleHealthDeep(deps: AppDeps): Promise<Response> {
  const [kvOk, actorOk] = await Promise.all([
    probeDependency("kv", "kv_error", () =>
      deps.kv.get(FLAG_BOOKING_ENABLED, { type: "json" }),
    ),
    probeDependency("actor", "actor_error", () => deps.hotel.ping()),
  ]);
  return Response.json(
    { kv: kvOk ? "ok" : "fail", actor: actorOk ? "ok" : "fail" },
    { status: kvOk && actorOk ? 200 : 503 },
  );
}

/** Probe one dependency under the budget; exactly one log line, never a throw. */
async function probeDependency(
  node: "kv" | "actor",
  failureOutcome: "kv_error" | "actor_error",
  run: () => Promise<unknown>,
): Promise<boolean> {
  const startedAt = Date.now();
  try {
    await withTimeout(run(), HEALTH_PROBE_TIMEOUT_MS, `health.${node}`);
    log("health.deep", {
      level: "info",
      node,
      outcome: "ok",
      latency_ms: Date.now() - startedAt,
    });
    return true;
  } catch (err) {
    log("health.deep", {
      level: "error",
      node,
      outcome: failureOutcome,
      error: shortError(err),
      latency_ms: Date.now() - startedAt,
    });
    return false;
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
): Promise<"new" | "booked" | "in_house" | "unknown"> {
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

/** The safe answer for any failure: every variable "unknown" (AGENTS D1) — except today, which never depends on KV. */
function unknownVariables(todaySydney: string): {
  dynamic_variables: Record<string, string>;
} {
  return {
    dynamic_variables: {
      [DYNAMIC_VARIABLES.bookingEnabled]: "unknown",
      [DYNAMIC_VARIABLES.guestStatus]: "unknown",
      [DYNAMIC_VARIABLES.todaySydney]: todaySydney,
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

  // The date comes from the injected clock alone, so every answered path —
  // live, degraded or default — returns it, never "unknown" (AGENTS D1).
  const todaySydney = todayInSydney(deps.now());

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
      return Response.json(unknownVariables(todaySydney));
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
        booking_enabled: bookingEnabled,
        guest_status: guestStatusValue,
      });
      return Response.json({
        dynamic_variables: {
          [DYNAMIC_VARIABLES.bookingEnabled]: bookingEnabled,
          [DYNAMIC_VARIABLES.guestStatus]: guestStatusValue,
          [DYNAMIC_VARIABLES.todaySydney]: todaySydney,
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
      return Response.json(unknownVariables(todaySydney));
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
    return Response.json(unknownVariables(todaySydney));
  }
}

/**
 * Assemble the per-request MCP deps: a failed secret lookup degrades to
 * undefined — the caller then sees a 401 and the guest write is skipped —
 * instead of the request crashing (AGENTS A3, D1).
 */
async function handleMcpRequest(
  req: Request,
  deps: AppDeps,
): Promise<Response> {
  const [mcpToken, hmacSecret] = await Promise.all([
    deps.getMcpToken(),
    deps.getHmacKey(),
  ]);
  return handleMcp(req, {
    hotel: deps.hotel,
    bearerToken: mcpToken.ok ? mcpToken.key : undefined,
    readBookingFlag: (conversationId, callerMasked) =>
      readBookingFlag(deps.kv, conversationId, callerMasked),
    rememberGuest: makeGuestRecorder({
      kv: deps.kv,
      getHmacKey: () => (hmacSecret.ok ? hmacSecret.key : undefined),
      now: deps.now,
    }),
  });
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
  getMcpToken: () => cachedSecret("MCP_BEARER_TOKEN"),
  // Lazy on purpose: touching env.HOTEL_KV at module load would crash every
  // route on a binding problem; here the failure surfaces as a logged
  // kv_error inside the handlers instead.
  kv: {
    get: (key, options) => env.HOTEL_KV.get(key, options),
    put: (key, value, options) => env.HOTEL_KV.put(key, value, options),
  },
  // idFromName() is synchronous, so the stub is never awaited; the failure
  // of a broken binding likewise surfaces inside the calling handler.
  hotel: {
    availability: (input) =>
      env.HOTEL.idFromName(HOTEL_ACTOR_NAME).availability(input),
    getBooking: (input) =>
      env.HOTEL.idFromName(HOTEL_ACTOR_NAME).getBooking(input),
    book: (input) => env.HOTEL.idFromName(HOTEL_ACTOR_NAME).book(input),
    ping: () => env.HOTEL.idFromName(HOTEL_ACTOR_NAME).ping(),
  },
  now: () => new Date(),
});

/** The deployed entry whose fetch(req) the Telnyx Edge runtime calls. */
export default {
  fetch(req: Request): Promise<Response> {
    return app.fetch(req);
  },
};
