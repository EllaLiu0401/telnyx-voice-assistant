# Telnyxview Hotel Sydney

A phone-callable Telnyx AI Assistant: booking hotline and in-house guest-request line for a fictional hotel.

## 1. What it is

A voice agent for the fictional Telnyxview Hotel Sydney, in English. A caller dials the hotel number and reaches an assistant that answers questions, checks room availability, takes bookings and passes in-house requests (towels, late checkout, repairs) to the front desk. Routing lives in the Telnyx Conversation Workflow (`assistant/assistant.json`, pushed by script); the dynamic-variables webhook, the MCP server and the `HotelInventory` Actor live in one Telnyx Edge project (`edge/telnyx.toml`). Routing is never re-implemented in code.

## 2. Try it

- Call the hotel: **+61 2 8360 7010**.
- Edge base URL (from contracts.md): `https://telnyxview-hotel-ac31a055-b.telnyxcompute.com` (function `telnyxview-hotel`).
- Endpoints: `GET /health` and `POST /mcp` (Telnyx itself calls `POST /webhook/dynamic-vars` before each call).

TODO (after M4/M5/M6): sample call transcript and a copy-paste MCP curl example.

## 3. Architecture

```mermaid
flowchart LR
    Caller[Caller] -->|phone call| Assistant["Telnyx AI Assistant<br/>(conversation workflow)"]
    Assistant -->|dynamic-variables webhook| Edge["Telnyx Edge Function<br/>telnyxview-hotel"]
    Assistant -->|MCP tool calls| Edge
    Edge --> KV[("KV HOTEL_KV")]
    Edge --> Actor["HotelInventory Actor<br/>v1.hotel.sydney"]
```

- One Edge project serves all three server roles (webhook, MCP server, Actor) from one entry file with one route table (`edge/src/index.ts`).
- `assistant/assistant.json` is the source of routing truth; edge code only answers data questions.
- Scripts push the assistant and the workflow through the official `telnyx` Node SDK only — no hand-written fetch to api.telnyx.com.

## 4. Conversation workflow

Nodes: `greeting` (speak), `intent` (prompt), `booking_paused` (speak), `in_house` (prompt), `wrap_up` (speak), `hangup` (tool). Edges: `greeting → in_house` on `guest_status == "in_house"`, `greeting → booking_paused` on `booking_enabled == "false"`, `greeting → intent` (default), `booking_paused → hangup` (default), `intent → wrap_up` and `in_house → wrap_up` on `telnyx_conversation_duration_secs >= 300`, `wrap_up → hangup` (default). The first node is the speak node that says this is an AI assistant and the call may be recorded; the assistant greeting itself stays empty.

Why: variable-comparison edges route deterministically on flag/status values with no LLM involved (AGENTS D3); LLM edges are reserved for intent, where the caller's wording decides.

TODO (after M5/M6): the `intent → booking / lookup` LLM edges from the contracts target shape.

## 5. MCP server

- `POST /mcp`: streamable HTTP, stateless (`sessionIdGenerator: undefined`), `@modelcontextprotocol/sdk` pinned 1.32.2.
- Three tools: `check_availability`, `book_room`, `get_booking` (`add_request` arrives in M5); results are built only with `reply(text, data)` / `fail(text)`.
- Bearer auth via `MCP_BEARER_TOKEN` (Telnyx integration secret, `api_key_ref`), compared in constant time; 401 without a valid token.

## 6. Dynamic webhook variables

`POST /webhook/dynamic-vars` returns `{"dynamic_variables": {...}}`: `booking_enabled` ("true"/"false") read from KV `v1/flags/booking_enabled`, and `guest_status` ("new"/"booked"/"in_house") derived from the guest index. The request is signature-verified with the official `telnyx` SDK (`TELNYX_PUBLIC_KEY`); timestamps older than 300 s are rejected and failure means 401. Every value is a string, and on any failure — bad signature aside — the fallback is `"unknown"`, so the call continues with defaults; the webhook timeout is 8000 ms and the KV reads run in parallel.

## 7. State

- **Actor** `HotelInventory` (single instance `v1.hotel.sydney`): inventory (3 room types × 2 rooms × next 30 nights), bookings, and per-conversation idempotency. `book()` is the ONLY mutating method — check inventory, decrement, write booking and write the idempotency key all land in a single `put` of the whole state, so counters, booking and key are atomic.
- **KV**: exactly two key kinds — `v1/flags/booking_enabled` (set by a human, code only reads it) and `v1/guest/<hmac>` (written once after a successful `book()`, `expirationTtl` until checkout + 1 day).
- **Plain functions**: the webhook, MCP handlers and health check hold no state of their own; they read the two stores above.

## 8. Observability

Every hop logs one JSON line with exactly 9 fields: `ts`, `level`, `event`, `conversation_id`, `caller_masked`, `node`, `outcome`, `latency_ms`, `error` (AGENTS C4); `outcome` ∈ ok | degraded_default | bad_signature | bad_payload | unauthorized | actor_error | kv_error | tool_error. `GET /health` is the liveness check: it always answers 200 `ok`, with no I/O. `GET /health/deep` checks KV and the Actor in parallel, each under a 2000 ms timeout, answering 200 `{"kv":"ok","actor":"ok"}` or 503; unauthenticated and with no data.

TODO (after M4/M5/M6): demonstrate "spot a problem within 1 minute" — what the demo watches and which log line gives it away.

## 9. Hardest bug

TODO: pick one from docs/debug-log.md once the demo is final (current candidates: the `getBooking("constructor")` prototype-chain throw, or the root `npm run check` that silently skipped `edge/`).

## 10. Built with Telnyx Inference via OpenCode

This repo was built on Telnyx Inference through OpenCode 1.19.6 with the `@telnyx/opencode` 0.1.6 plugin. GLM-5.3 wrote the Edge code, Kimi-K2.6 handled assistant config and scripts, GLM-5.3-Flash covered commits, small edits and docs, and Kimi-K3 was reserved for short design-comparison sessions. What worked and what did not — including the GLM-5.3 reasoning-budget stall — is documented in [docs/opencode-notes.md](docs/opencode-notes.md).

## 11. Run locally / deploy

```sh
npm run check   # repo gate: typecheck (root + edge/) and tests
```

TODO (after M4/M5/M6): local development steps and `telnyx-edge ship` deploy procedure (secrets first, then ship, then smoke-test with curl and `telnyx-edge logs`).

## 12. Security and privacy

- The webhook is signature-verified (Ed25519, 300 s replay window, 401 on failure); MCP is bearer-token gated; all inputs are zod-validated.
- Guests are indexed only by HMAC-SHA256 of the normalized phone number; logs mask phone numbers and never carry guest names, and the caller's phone number is not identity.
- The hotel, its rooms, prices and all data are fictional.
