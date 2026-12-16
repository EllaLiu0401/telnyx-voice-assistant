# Telnyxview Hotel Sydney

A phone-callable AI assistant for the fictional Telnyxview Hotel Sydney: a booking hotline plus brief help for in-house guests, in English.

## 1. What it is

Anna is the hotel's AI phone assistant. She answers questions with fixed fictional facts, checks room availability, takes bookings and looks up existing reservations. In-house guests are asked to dial 0 from the room phone for reception. Routing lives entirely in the Telnyx Conversation Workflow (`assistant/assistant.json`); code only answers data questions.

## 2. Try it

- **Phone:** +61 2 8360 7010
- **Edge base URL:** `https://telnyxview-hotel-ac31a055-b.telnyxcompute.com` (function `telnyxview-hotel`)
- **Endpoints:**
  - `GET /health` — liveness, always `ok`
  - `GET /health/deep` — readiness (KV + Actor)
  - `POST /mcp` — MCP server (bearer token required)
  - `POST /webhook/dynamic-vars` — called by Telnyx before each conversation

Five things to say:

1. "Do you have a double room from next Friday for two nights?"
2. Book with "My surname is Smith, S-M-I-T-H" and confirm with "Yes, that's right."
3. "Can you check my booking? The reference is the one Anna read out, last name Smith."
4. "What time is breakfast?"
5. "Can you order me a pizza?"

`/mcp` needs a valid bearer token, so testing tools by calling the phone number is the simplest path for judges. Health-check curl:

```sh
curl https://telnyxview-hotel-ac31a055-b.telnyxcompute.com/health/deep
```

What we tested and what broke: [docs/test-report.md](docs/test-report.md). All test evidence (log captures, metrics, health probe, race test, influence transcripts) is in [docs/evidence/](docs/evidence/README.md), indexed by requirement.

## 3. Architecture

```mermaid
flowchart LR
    Caller[Caller] -->|phone call| Assistant["Telnyx AI Assistant<br/>(conversation workflow)"]
    Assistant -->|dynamic-variables webhook| Edge["Telnyx Edge Function<br/>telnyxview-hotel"]
    Assistant -->|MCP tool calls| Edge
    Edge --> KV[("KV HOTEL_KV<br/>flags + guest index")]
    Edge --> Actor["HotelInventory Actor<br/>v1.hotel.sydney"]
```

- One Edge project serves webhook, MCP server and Actor from a single entry file (`edge/src/index.ts`).
- `assistant/assistant.json` is the source of routing truth.
- `conversation_id` traces every call: webhook → MCP request → Actor method.
- The guest index in KV (`v1/guest/<hmac>`) powers the `guest_status` dynamic variable.

## 4. Conversation workflow

8 nodes, 14 edges:

| Node           | Type   |
| -------------- | ------ |
| greeting       | speak  |
| intent         | prompt |
| booking_paused | prompt |
| in_house       | prompt |
| booking        | prompt |
| lookup         | prompt |
| wrap_up        | speak  |
| hangup         | tool   |

Edges:

- greeting → in_house (`guest_status == "in_house"`)
- greeting → intent (default)
- intent → wrap_up (`duration >= 300`)
- intent → lookup (LLM)
- intent → booking_paused (`booking_enabled == "false"`)
- intent → booking (LLM)
- in_house → wrap_up (`duration >= 300`)
- booking → wrap_up (`duration >= 300`)
- booking → intent (LLM)
- lookup → wrap_up (`duration >= 300`)
- lookup → intent (LLM)
- booking_paused → wrap_up (`duration >= 300`)
- booking_paused → lookup (LLM)
- wrap_up → hangup (default)

Every prompt node uses `instructions_mode: "append"`, so node-level instructions layer on top of the global assistant instructions rather than replacing them.

Variable-comparison edges route deterministically on flags and status with no LLM involved (AGENTS.md D3). LLM edges are reserved for intent classification, where the caller's wording decides the next step.

MCP tools cannot be scoped per workflow node (AGENTS.md D5). Prompt guards that must hold before every tool call — spell and read back the surname, read back room/dates/total, explicit yes in a separate turn, read back the reference before `get_booking` — therefore live in the global instructions, not in node-level prompts (see docs/debug-log.md entry I-11). The `booking_paused` node still carries its own local rule ("do not call `check_availability` or `book_room`"), which layers on top of the global instructions via `instructions_mode: "append"`.

## 5. MCP server

- `POST /mcp`: streamable HTTP, stateless, `@modelcontextprotocol/sdk` 1.32.2.
- Three tools: `check_availability`, `book_room`, `get_booking`. No `add_request` in this version.
- Bearer auth via `MCP_BEARER_TOKEN` (Telnyx integration secret); constant-time compare; 401 without a valid token.
- `book_room` is idempotent per `conversation_id`: the same stay returns the same booking ref; a different stay returns `duplicate`.
- `get_booking` requires both a booking reference and a guest surname. A wrong surname answers `not_found`, identical to an unknown reference.

## 6. Dynamic variables

`POST /webhook/dynamic-vars` returns `{"dynamic_variables": {...}}`:

| Variable          | Values                                       | Source                          |
| ----------------- | -------------------------------------------- | ------------------------------- |
| `booking_enabled` | "true" \| "false" \| "unknown"               | KV `v1/flags/booking_enabled`   |
| `guest_status`    | "new" \| "booked" \| "in_house" \| "unknown" | guest index in KV               |
| `today_sydney`    | `YYYY-MM-DD`                                 | server clock (Australia/Sydney) |

The request is Ed25519-signature-verified with the official `telnyx` SDK (`TELNYX_PUBLIC_KEY`); timestamps older than 300 s are rejected (401). On any non-signature failure the values fall back to `"unknown"` except `today_sydney`, which always returns a date, so the call continues safely. KV reads run in parallel; webhook timeout is 8000 ms.

Flipping the flag changes routing without redeploying:

```sh
telnyx-edge storage kv key put c52f272d-e4bd-47bf-aaec-d5434167fef7 v1/flags/booking_enabled false
```

## 7. State

- **Actor** `HotelInventory` (`v1.hotel.sydney`): inventory counters, bookings and a per-conversation idempotency index. The only methods that change data are `book()` and the nightly `alarm()`, which only deletes past data — night counters before today (Sydney), bookings more than RETENTION_DAYS (7) past checkout and their conversation index entries — and never touches today or a future night; counters, booking record and idempotency key land in a single `put`, so they are atomic.
- **KV**: exactly two key kinds — `v1/flags/booking_enabled` (human-set, code reads only) and `v1/guest/<hmac>` (written once after a successful `book()`, expires checkout + 1 day).
- Edge handlers hold no state; they read from the Actor and KV.

## 8. Observability

Every hop logs one JSON line with exactly 11 fields: `ts`, `level`, `event`, `conversation_id`, `caller_masked`, `node`, `outcome`, `latency_ms`, `error`, `booking_enabled`, `guest_status`; the last two are set only on `webhook.dynamic_vars` lines and are null elsewhere.

Event names: `webhook.dynamic_vars`, `mcp.request`, `mcp.tool`, `actor.book`, `actor.alarm`, `kv.read`, `kv.write`, `app.unhandled`. `latency_ms` is present on every line. `conversation_id` stitches webhook → MCP → Actor together.

- `GET /health` — liveness, 200 `ok`, no I/O.
- `GET /health/deep` — readiness, probes KV and Actor in parallel under 2000 ms each; 200 `{"kv":"ok","actor":"ok"}` or 503.

### Know within a minute

```sh
telnyx-edge logs telnyxview-hotel --tail
```

Actor logs are a separate stream and do not appear in the function log:

```sh
telnyx-edge actors logs HotelInventory
```

An error looks like: `level: "error"`, `outcome` not `ok`, or `event: "mcp.tool"` with `outcome: "tool_error"`.

Check in order:

1. `GET /health/deep` — is the Edge function healthy?
2. Latest `webhook.dynamic_vars` line — did the caller get routed with the expected variables?
3. Portal conversation view — which node labels did the call actually traverse?

```sh
telnyx-edge metrics telnyxview-hotel --since 24h --json
telnyx-edge actors metrics HotelInventory --since 24h --json
```

Over 24 hours on 2026-12-15, the function served 888 requests with 98.1% 2xx — 9 client errors (our own 401 tests) and 8 server errors (all `/health/deep` 503 while KV was returning errors) — at p50 5 ms / p95 1.9 s ([edge metrics](docs/evidence/edge-metrics-24h-2026-12-15.json)), and the Actor handled 140 requests with 100% success at p50 3 ms / p95 25 ms ([actor metrics](docs/evidence/actor-metrics-24h-2026-12-15.json)).

All test evidence (log captures, metrics, health probe, race test, influence transcripts) is in [docs/evidence/](docs/evidence/README.md), indexed by requirement.

## 9. Hardest bug

**I-11 — read-back rules never applied.** We wrote the spell-back, read-back and explicit-yes safeguards inside the `booking` and `lookup` node instructions: "ask the caller to spell their last name... read back room, dates, total... wait for an explicit yes in a separate turn." In every call that day the Portal node label for the booking and lookup turns was `intent`, never `booking` or `lookup`, and `mcp.tool` logs showed `book_room` and `get_booking` being called from those `intent` turns. The LLM edges from `intent` to `booking` and `intent` to `lookup` never fired because the model simply called the tools from `intent` — MCP tools are callable from every prompt node. The fix moved the read-back and explicit-yes rules into the global assistant instructions, where they constrain every turn. Retest evidence: call `11b85ee0` shows Anna reading back the room, dates, total and spelled surname, then waiting for "Yes, that's right" at 15:55:00 before the `book_room` call at 15:55:01; `get_booking` was preceded by a read-back of the reference.

## 10. Built with Telnyx Inference via OpenCode

Built on Telnyx Inference through OpenCode 1.19.6 with the `@telnyx/opencode` 0.1.6 plugin. Details — including the GLM-5.3 reasoning-budget stall and workaround — are in [docs/opencode-notes.md](docs/opencode-notes.md).

## 11. Run locally / deploy

```sh
npm run check   # typecheck (root + edge/), format check, tests
```

Deploy:

1. Set Edge secrets (names only): `TELNYX_PUBLIC_KEY`, `GUEST_HMAC_KEY`, `MCP_BEARER_TOKEN`.
2. `telnyx-edge ship` (from `edge/`)
3. Push assistant + workflow: `PHONE_NUMBER=+61... MCP_SECRET_REF=telnyxview_mcp_token npm run push:assistant`
4. Smoke-test: `curl .../health/deep` then `telnyx-edge logs telnyxview-hotel --tail`

## 12. Security and privacy

- Webhook: Ed25519 signature verification, 300 s replay window, 401 on failure.
- MCP: bearer-token auth via a Telnyx integration secret, constant-time compare.
- All inputs are zod-validated.
- Phone numbers are masked in logs; guest names never appear in logs; callers are indexed by HMAC-SHA256 of the normalized phone.
- The caller's phone number is not identity — `get_booking` requires both reference and surname.
- Bookings are deleted 7 days after checkout by a nightly actor alarm (ADR-0008).

## 13. Limits

- Web calls have no caller number; the guest-index write is skipped (outcome `skipped_no_phone`).
- Inventory covers the next 30 nights only.
- No human handoff or call transfer.
- All hotel data is fictional.
- Spelled letters and references over phone audio are error-prone. The server repairs the TV prefix and trusts spelled surname letters; Anna confirms the four characters with NATO words. No lookup without a reference.
- **Next step:** lookup by caller number plus spelled surname for returning callers, using the existing HMAC guest index (the record already holds `booking_ref`). Not built because caller ID can be spoofed, so it needs a privacy decision (ADR-0006) and phone-only testing.
