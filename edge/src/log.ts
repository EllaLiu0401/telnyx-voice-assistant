/**
 * Outcome values every log entry may carry (docs/contracts.md, Log): request
 * hops, guest-record writes, the nightly audit, and the fixed per-tool
 * result labels the mcp.tool line reports.
 */
export type Outcome =
  | "ok"
  | "degraded_default"
  | "bad_signature"
  | "bad_payload"
  | "unauthorized"
  | "actor_error"
  | "kv_error"
  | "tool_error"
  | "available"
  | "unavailable"
  | "invalid"
  | "confirmed"
  | "duplicate"
  | "paused"
  | "spelling_mismatch"
  | "no_conversation"
  | "found"
  | "not_found"
  | "pruned"
  | "skipped_no_phone";

/**
 * Severity: info prints to console.log, warn/error to console.error.
 */
export type LogLevel = "info" | "warn" | "error";

/**
 * Per-event context; every field may be omitted or null (logs as null).
 */
export interface LogFields {
  level: LogLevel;
  conversation_id: string | null;
  caller_masked: string | null;
  node: string | null;
  outcome: Outcome | null;
  latency_ms: number | null;
  error: string | null;
  /**
   * The booking switch as computed for the response, carried on
   * webhook.dynamic_vars lines; null on every other event and on lines the
   * handler answered before computing anything (docs/contracts.md, Log).
   */
  booking_enabled: "true" | "false" | "unknown" | null;
  /**
   * The guest classification as computed for the response; null on every
   * other event and on lines the handler answered before computing anything.
   * The raw phone number never reaches this schema, only caller_masked.
   */
  guest_status: "new" | "booked" | "in_house" | "unknown" | null;
}

/**
 * Print exactly one JSON line with the schema fields from AGENTS.md C4 plus
 * the two webhook-only variables, in schema order.
 */
export function log(event: string, fields: Partial<LogFields> = {}): void {
  const entry = {
    ts: new Date().toISOString(),
    level: fields.level ?? "info",
    event,
    conversation_id: fields.conversation_id ?? null,
    caller_masked: fields.caller_masked ?? null,
    node: fields.node ?? null,
    outcome: fields.outcome ?? null,
    latency_ms: fields.latency_ms ?? null,
    error: fields.error ?? null,
    booking_enabled: fields.booking_enabled ?? null,
    guest_status: fields.guest_status ?? null,
  };
  const line = JSON.stringify(entry);
  // Warnings and errors go to stderr so they can be filtered apart from normal traffic.
  if (entry.level === "info") {
    console.log(line);
  } else {
    console.error(line);
  }
}

/**
 * Reduce a phone number to its last 3 digits, or null when unusable.
 */
export function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) {
    return null;
  }
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 3) {
    return null;
  }
  return `***${digits.slice(-3)}`;
}
