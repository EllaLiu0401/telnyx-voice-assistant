/**
 * Health monitor for the Edge deployment: GET <BASE_URL>/health/deep every
 * 60 s with a 5 s per-probe timeout, print one line per probe (time, status,
 * latency), and print a clear ALERT line after two failures in a row.
 *
 * Run with npx tsx; stop with Ctrl-C; no secrets involved (/health/deep is
 * unauthenticated and answers no data, AGENTS.md A8):
 *   BASE_URL=https://telnyxview-hotel-...telnyxcompute.com npx tsx scripts/probe-health.ts
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Gap between probes. */
const PROBE_INTERVAL_MS = 60_000;

/** Timeout for one probe; /health/deep should easily answer within seconds. */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * Failures in a row that raise the alert: one tells nothing, two in a row
 * is an outage worth acting on.
 */
const ALERT_AFTER_CONSECUTIVE_FAILURES = 2;

/** Result of one probe attempt; a null status means the fetch never answered. */
interface ProbeResult {
  ok: boolean;
  status: number | null;
  latencyMs: number;
  error: string | null;
}

/**
 * Fold one probe outcome into the consecutive-failure streak: a pass resets
 * the streak, a failure grows it, and alert fires exactly when the streak
 * reaches the alert threshold (once per streak, never repeatedly).
 */
export function foldProbeResult(
  consecutiveFailures: number,
  healthy: boolean,
): { consecutiveFailures: number; alert: boolean } {
  if (healthy) {
    return { consecutiveFailures: 0, alert: false };
  }
  const next = consecutiveFailures + 1;
  return {
    consecutiveFailures: next,
    alert: next === ALERT_AFTER_CONSECUTIVE_FAILURES,
  };
}

/** One probe round-trip; timeouts, transport errors and 5xx all count as failures. */
async function probeOnce(baseUrl: string): Promise<ProbeResult> {
  const startedAt = Date.now();
  try {
    const response = await fetch(`${baseUrl}/health/deep`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return {
      ok: response.ok,
      status: response.status,
      latencyMs: Date.now() - startedAt,
      error: response.ok ? null : `HTTP ${response.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: null,
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : "unknown error",
    };
  }
}

/** BASE_URL from the environment, trailing slashes dropped. */
function requireBaseUrl(): string {
  const baseUrl = process.env.BASE_URL;
  if (!baseUrl) {
    throw new Error(
      "BASE_URL is not set. Export the Edge function base URL in your environment, e.g. https://...telnyxcompute.com",
    );
  }
  return baseUrl.replace(/\/+$/, "");
}

/** The monitor loop: one line per probe, ALERT after two failures in a row. */
async function monitor(baseUrl: string): Promise<void> {
  let consecutiveFailures = 0;
  for (;;) {
    const result = await probeOnce(baseUrl);
    const stamp = new Date().toISOString();
    const status =
      result.status === null
        ? `status=none error=${result.error}`
        : `status=${result.status}`;
    console.log(`${stamp} ${status} latency=${result.latencyMs}ms`);

    const folded = foldProbeResult(consecutiveFailures, result.ok);
    consecutiveFailures = folded.consecutiveFailures;
    if (folded.alert) {
      console.log(
        `ALERT: /health/deep has failed ${consecutiveFailures} probes in a row (${stamp}); the deployment looks unhealthy.`,
      );
    }

    await new Promise((resolve) => setTimeout(resolve, PROBE_INTERVAL_MS));
  }
}

async function main(): Promise<void> {
  await monitor(requireBaseUrl());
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
