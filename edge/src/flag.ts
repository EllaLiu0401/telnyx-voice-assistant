import { FLAG_BOOKING_ENABLED } from "./keys";
import { log } from "./log";
import { withTimeout } from "./timeout";

/** The booking switch as every consumer sees it; exactly these three values (docs/contracts.md, Dynamic variables). */
export type BookingFlag = "true" | "false" | "unknown";

/** KV read surface the flag reader needs; matches the app's kv binding. */
export interface FlagKv {
  get(key: string, options: { type: "json" }): Promise<unknown>;
}

/** ms budget for one flag read; one constant because the webhook and book_room share the failure policy. */
const FLAG_READ_TIMEOUT_MS = 2500;

/**
 * Read the human-set booking flag and normalize it; any failure degrades to
 * "unknown" instead of throwing (AGENTS D1). One implementation for both
 * consumers: the webhook variable and the book_room pause check, which both
 * fail open on "unknown".
 */
export async function readBookingFlag(
  kv: FlagKv,
  conversationId: string | null,
  callerMasked: string | null,
): Promise<BookingFlag> {
  const startedAt = Date.now();
  const logFields = {
    conversation_id: conversationId,
    caller_masked: callerMasked,
    node: "flag",
  };
  try {
    const value = await withTimeout(
      kv.get(FLAG_BOOKING_ENABLED, { type: "json" }),
      FLAG_READ_TIMEOUT_MS,
      "kv.flag",
    );
    log("kv.read", {
      ...logFields,
      level: "info",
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
      ...logFields,
      level: "error",
      outcome: "kv_error",
      error:
        err instanceof Error
          ? `${err.name}: ${err.message}`.slice(0, 120)
          : "unknown",
      latency_ms: Date.now() - startedAt,
    });
    return "unknown";
  }
}
