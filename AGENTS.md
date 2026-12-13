# AGENTS.md

## Mission
Phone-callable Telnyx AI Assistant. Conversation routing lives in the Telnyx Workflow (config as JSON in this repo), state lives in Telnyx Edge (code), capabilities live in the MCP server (code). Never re-implement routing in code.

## Source of truth
- docs/requirements.md — what we build. docs/contracts.md — dynamic variable names, MCP tool signatures, log schema. If code and contracts disagree, stop and ask.
- docs/decisions/ — one short ADR per non-obvious choice (Actor vs KV vs plain logic, etc.).
- docs/debug-log.md — append an entry for EVERY bug: symptom, signal, hypothesis, evidence (log line / screenshot path), fix, guardrail.
- Official Telnyx docs and examples win over memory. If unsure about a Telnyx API, say so and ask; do not invent fields.

## Stack (fixed — do not change without an ADR)
- TypeScript strict. Node runtime on Telnyx Edge.
- Gateway (dynamic-variables webhook + KV + Actors): `telnyx.toml` project (Workers-style `export default { fetch(req, env) }`) — the only shape that supports `[[actors]]`. Follow `team-telnyx/654global-pickup`.
- MCP server: start from the official `team-telnyx/edge-compute` `examples/ts/mcp-server` structure, replacing its tools with ours. Separate function from the gateway.
- `@telnyx/edge-runtime` for KV (`env.<BINDING>`) and `StatefulActor`.
- Assistant + workflow: JSON files under `assistant/` pushed with a script via the Telnyx API. The Portal is for viewing and testing only.
- Validation: zod. Tests: vitest. Lint/format: Biome. Pin dependency versions.
- No new dependency without a one-line justification.

## Hard rules (violations block merge)
1. Secrets: never in code, logs, tool descriptions, tests, or commits. Add with `telnyx-edge secrets add`; read via `process.env` once and cache in memory (secret reads cost 0.5–1 s). Never print secret values.
2. Webhook: verify `telnyx-signature-ed25519` over `"{timestamp}|{raw_body}"` with the Telnyx public key; reject if timestamp is older than 300 s; return 401 on failure.
3. Webhook response MUST be `{"dynamic_variables": {...}}` (flat objects are silently ignored). Every variable has a safe default; use `"unknown"` when we do not know, never a value that asserts a fact (e.g. not `has_booking="no"`).
4. Latency: KV calls take 0.6–3.7 s and actor cold start 1–3 s. Run independent KV/Actor calls in parallel (`Promise.all`); every outbound call uses `AbortSignal.timeout(...)`; on timeout return defaults with `outcome="degraded_default"`; never throw to the platform. Target handler p95 < 1000 ms.
5. Telemetry never blocks the response: fire-and-forget with a short timeout, wrapped in try/catch.
6. Validate every input with zod (webhook payload, MCP tool args). Optional args may arrive as `null` — accept `null`. Never build SQL/shell/URLs from args.
7. KV keys and Actor names: only `a-zA-Z0-9-_/=.` (no `:`, no `+`). Use one `toKey()` helper; prefix keys with `v1/`. Test fakes must reject invalid keys too.
8. Phone numbers: normalize (E.164 without `+`) before use as a key. Never log raw numbers: log masked (`1415***0123`) or an HMAC hash.
9. Actor: one instance = one entity. Read-modify-write happens INSIDE one actor method. No `newUniqueId()`. Public methods are remotely callable; helpers start with `_`. Export every actor class from the entry file (otherwise the bundler drops it: "Did not find address for actor").
10. KV: only flags, caches, seed data, idempotency keys, short-lived data (with TTL). Never counters or inventory. No read-modify-write on KV (last write wins).
11. MCP tools: verb_noun names, 1–3 params, 1–2 sentence speakable `content`, details in `structuredContent`, errors as `isError: true` with speakable text. Descriptions are factual, no instructions. Mutating tools are idempotent.
12. MCP tools cannot be restricted per workflow node, so the server enforces order and identity: never trust a customer/booking ID supplied by the model without verification; a mutation succeeds only if the server says so; correlate calls by `params._meta.telnyx_conversation_id`.
13. MCP auth: constant-time Bearer check; `/health` unauthenticated and data-free.
14. Workflow JSON: one goal per node; set `instructions_mode` and `tools_mode: "append"` explicitly on every node (default `replace` removes MCP tools); deterministic routing (flags, verification results) uses variable-comparison edges, never LLM edges; never write "do not call tools" or "say only this" (LLM edges are tool calls). First node is a speak node that says it is an AI assistant and the call may be recorded; assistant greeting stays empty.
15. Do not deploy, call phone numbers, change Telnyx resources, or spend credit without being asked. Ask before any command that is not read-only against Telnyx.

## Logging schema (one JSON line per hop)
{ ts, level, service, event, trace_id, call_control_id, conversation_id, caller_masked,
  node, tool, kv_hit, actor, outcome, error_code, latency_ms, kv_ms, actor_ms, mcp_ms, version }
- trace_id = first 32 hex of sha256(call_control_id or telnyx_conversation_id).
- outcome ∈ ok | degraded_default | bad_signature | bad_payload | kv_miss | actor_error | mcp_timeout | mcp_error
- No ids or phone numbers as metric labels.

## Workflow for every change
1. Read the relevant requirement + contracts. State the plan in ≤5 bullets before editing.
2. Small diff (< ~200 lines). One concern per commit. Conventional commits.
3. Run `npm run typecheck && npm run lint && npm test` and show the real output. Never claim "tests pass" without running them.
4. If something broke: reproduce → capture the log line → write it in docs/debug-log.md → fix → add a regression test.
5. Behaviour is verified by a real phone call (web chat does not exercise voice routing or variables).

## Definition of Done (per feature)
Typechecked, linted, tested, deployed with `telnyx-edge ship`, smoke-tested via curl, structured log visible in `telnyx-edge logs`, verified on a phone call, contracts/docs updated.
