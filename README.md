# Telnyxview Hotel Sydney

A phone-callable AI assistant for the fictional Telnyxview Hotel Sydney: a booking hotline plus brief help for in-house guests, in English.

## 1. What it is

Anna is the hotel's AI phone assistant. She answers questions with fixed fictional facts, checks room availability, takes bookings and looks up existing reservations. In-house guests are asked to dial 0 from the room phone for reception. Routing lives entirely in the Telnyx Conversation Workflow (`assistant/assistant.json`); code only answers data questions.

## 2. Try it in 2 minutes

- **Phone:** +61 2 8360 7010
- **What you hear first:** "Hi, you've reached the AI assistant at Telnyxview Hotel Sydney, and this call may be recorded. I'm Anna. How can I help?"
- **Known issue:** some Optus mobiles in Australia cannot connect to the number yet, while other networks work. If the call does not connect, try another network — details in [docs/testing/how-to-test.md](docs/testing/how-to-test.md).

A two-minute call:

1. "Do you have a Deluxe King from next Friday for two nights?" — the hotel has Standard Queen, Deluxe King and Harbour Suite rooms; Anna repeats the dates, checks availability and reads the price.
2. Accept the price, then give the surname when Anna asks: "My surname is Smith", and spell it: "S-M-I-T-H". She reads the spelling back and waits for your yes.
3. "Yes, that's right." — as its own turn. Anna reads back room type, dates, total and spelled surname, books, and reads the reference slowly letter by letter.
4. On the same call: "Can you check my booking?" — give only the four characters after TV, ideally as NATO words ("Oscar Bravo X-ray Juliett"), and spell the surname. Anna reads both back and waits for a confirmation.
5. Call again from the same phone to hear the returning-guest offer: Anna says once, "I can also look up your upcoming booking if you'd like."
6. "What time is breakfast?" — 6:30 to 10:30 am, 32 dollars per person.
7. "Can I speak to a person?" — Anna explains this line cannot transfer calls and offers what it can do: bookings, a booking lookup or hotel questions.

A real call on 2026-12-16 (`a29156e1`): the caller said "I'm calling again", Anna offered the booking lookup, asked for the four characters after TV, read them back with NATO words plus the spelled surname, and `get_booking` found TV-OBXJ after one confirmation.

## 3. What's live

| Live check, 2026-12-16 | Value                                                           |
| ---------------------- | --------------------------------------------------------------- |
| Edge revision          | `a17b8af4` (rollback `d030ce18`)                                |
| Assistant version      | `20261216T011313422405`                                         |
| Runtime model          | `zai-org/GLM-5.3-Flash`                                         |
| Transcription          | `deepgram/flux`, `eot_threshold` 0.9, `eager_eot_threshold` 0.8 |
| Voice speed            | 0.85                                                            |
| `npm run check`        | passes (241 tests)                                              |

What we tested and what we found: [docs/test-report.md](docs/test-report.md).

## 4. Architecture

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

**Endpoints** (base URL `https://telnyxview-hotel-ac31a055-b.telnyxcompute.com`, function `telnyxview-hotel`):

- `GET /health` — liveness, always `ok`
- `GET /health/deep` — readiness (KV + Actor)
- `POST /mcp` — MCP server (bearer token required)
- `POST /webhook/dynamic-vars` — called by Telnyx before each conversation

`/mcp` needs a valid bearer token, so testing tools by calling the phone number is the simplest path for judges. Health-check curl:

```sh
curl https://telnyxview-hotel-ac31a055-b.telnyxcompute.com/health/deep
```

One booking call, end to end:

```mermaid
sequenceDiagram
    participant Caller
    participant Assistant as Assistant (Telnyx AI Assistant)
    participant Edge as Edge (Edge Function)
    participant KV
    participant Actor as Actor (HotelInventory)

    Caller->>Assistant: dials in, asks for a room
    Assistant->>Edge: POST /webhook/dynamic-vars
    Edge->>KV: read booking flag and guest index
    Edge-->>Assistant: booking_enabled, guest_status, today_sydney
    Assistant->>Edge: POST /mcp check_availability
    Edge->>KV: re-read booking flag
    Edge->>Actor: availability
    Edge-->>Assistant: prices and totals
    Assistant->>Edge: POST /mcp book_room
    Edge->>KV: re-read booking flag
    Edge->>Actor: book (one put)
    Edge->>KV: write guest index
    Edge-->>Assistant: booking ref
    Assistant->>Caller: reads the reference back
    Note over Assistant,Actor: every hop logs the same conversation_id
```

## 5. Conversation workflow

9 nodes, 20 edges:

| Node           | Type   |
| -------------- | ------ |
| greeting       | speak  |
| intent         | prompt |
| booking_paused | prompt |
| in_house       | prompt |
| returning      | prompt |
| booking        | prompt |
| lookup         | prompt |
| wrap_up        | speak  |
| hangup         | tool   |

```mermaid
flowchart TD
    greeting["greeting (speak)"]
    intent["intent (prompt)"]
    in_house["in_house (prompt)"]
    returning["returning (prompt)"]
    booking["booking (prompt)"]
    lookup["lookup (prompt)"]
    booking_paused["booking_paused (prompt)"]
    wrap_up["wrap_up (speak)"]
    hangup["hangup (tool)"]

    greeting -->|"guest_status == in_house"| in_house
    greeting -->|"guest_status == booked"| returning
    greeting -->|"default"| intent
    intent -->|"duration >= 300"| wrap_up
    intent -.->|"wants to check a booking"| lookup
    intent -->|"booking_enabled == false"| booking_paused
    intent -.->|"wants to book a room"| booking
    in_house -->|"duration >= 300"| wrap_up
    in_house -.->|"wants to make a booking"| booking
    in_house -.->|"asks about a booking"| lookup
    returning -->|"duration >= 300"| wrap_up
    returning -.->|"wants to check a booking"| lookup
    returning -.->|"any other request"| intent
    booking -->|"duration >= 300"| wrap_up
    booking -.->|"not about the booking"| intent
    lookup -->|"duration >= 300"| wrap_up
    lookup -.->|"not about the booking"| intent
    booking_paused -->|"duration >= 300"| wrap_up
    booking_paused -.->|"wants to check a booking"| lookup
    wrap_up -->|"default"| hangup
```

Every prompt node uses `instructions_mode: "append"`, so node-level instructions layer on top of the global assistant instructions rather than replacing them.

Variable-comparison edges route deterministically on flags and status with no LLM involved (AGENTS.md D3). LLM edges are reserved for intent classification, where the caller's wording decides the next step. Computed webhook variables reach the model only through routing: `{{guest_status}}` inside prompt-node instructions was most likely not interpolated (the webhook value was correct, but the node did not act on it; Telnyx docs describe interpolation for assistant instructions, greeting, tools and messages), so the fix routes on an expression edge instead (I-15, docs/debug-log.md).

MCP tools cannot be scoped per workflow node (AGENTS.md D5). Prompt guards that must hold before every tool call — spell and read back the surname, read back room/dates/total, explicit yes in a separate turn, read back the reference before `get_booking` — therefore live in the global instructions, not in node-level prompts (see docs/debug-log.md entry I-11). The `booking_paused` node handles a paused flag in words: Anna declines new bookings once and offers a lookup or hotel questions instead, and the enforcement is server-side (see section 6).

## 6. MCP server

- `POST /mcp`: streamable HTTP, stateless, `@modelcontextprotocol/sdk` 1.32.2.
- Three tools: `check_availability`, `book_room`, `get_booking`. No `add_request` in this version.
- Bearer auth via `MCP_BEARER_TOKEN` (Telnyx integration secret); constant-time compare; 401 without a valid token.
- `check_availability` and `book_room` re-read the booking flag on the server before calling the Actor; flag `false` means no Actor call and the reply "New bookings are paused today. I can still look up an existing booking." (`paused` on the `mcp.tool` line).
- `book_room` requires `spelled_last_name` alongside `guest_last_name` and rejects a mismatch without calling the Actor (`spelling_mismatch`).
- `book_room` is idempotent per `conversation_id`: the same stay returns the same booking ref; a different stay returns `duplicate`.
- `get_booking` requires both a booking reference and a guest surname. It takes an optional `spelled_last_name` — used as the surname when valid — and repairs a misheard or dropped TV prefix before the Actor call (see docs/contracts.md). A wrong surname answers `not_found`, identical to an unknown reference.

### Shared surname rules and backward compatibility

All surname rules live in `edge/src/surname.ts` and are shared by `book_room`, `get_booking` and the Actor (commits `860e696`, `381040c`), so the comparison is one normaliser: NFD, marks stripped, A–Z only, uppercase. The Actor stores the surname as given and compares a normalised form, so matching only becomes more lenient — `O'Brien` equals `Obrien` — and existing bookings still match. `get_booking` takes `spelled_last_name` optionally and the TV-prefix repair only widens matching; a wrong ref or surname still answers the identical `not_found` (AGENTS.md A5). Stored data, the `v1/state` key and the Actor API are unchanged, so no migration and no prefix bump (AGENTS.md B4).

## 7. Dynamic variables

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

## 8. State

- **Actor** `HotelInventory` (`v1.hotel.sydney`): inventory counters, bookings and a per-conversation idempotency index. The only methods that change data are `book()` and the nightly `alarm()`, which only deletes past data — night counters before today (Sydney), bookings more than RETENTION_DAYS (7) past checkout and their conversation index entries — and never touches today or a future night; counters, booking record and idempotency key land in a single `put`, so they are atomic.
- **KV**: exactly two key kinds — `v1/flags/booking_enabled` (human-set, code reads only) and `v1/guest/<hmac>` (written once after a successful `book()`, expires checkout + 1 day).
- Edge handlers hold no state; they read from the Actor and KV.

## 9. Observability

Every hop logs one JSON line with exactly 11 fields: `ts`, `level`, `event`, `conversation_id`, `caller_masked`, `node`, `outcome`, `latency_ms`, `error`, `booking_enabled`, `guest_status`; the last two are set only on `webhook.dynamic_vars` lines and are null elsewhere.

Event names: `webhook.dynamic_vars`, `mcp.request`, `mcp.tool`, `actor.book`, `actor.availability`, `actor.get_booking`, `actor.alarm`, `kv.read`, `kv.write`, `app.unhandled`. `latency_ms` is present on every line. `conversation_id` stitches webhook → MCP → Actor together.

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

The nightly `actor.alarm` line is in the Actor's runtime stream:

```sh
telnyx-edge actors logs HotelInventory --type runtime
```

The alarm was verified live on 2026-12-15: it fired at 23:54:10 UTC (10:54 Sydney) with outcome `pruned` and latency 29 ms (docs/test-report.md, [docs/evidence/actor-alarm-2026-12-16.json](docs/evidence/actor-alarm-2026-12-16.json)).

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

## 10. Hardest bug: getting a webhook variable into the conversation

### What we found (the signal)

The `webhook.dynamic_vars` line computed `guest_status="booked"` correctly, while Anna did not offer the lookup — a returning guest saying "I'm just calling again" was treated as new (PH10 on 2026-12-15; PASS after the fix). The 2026-12-16 calls `4473f42b` and `63b67498` repeat the same signal.

### How we fixed it

Commit `690540e` added a prompt node `returning` reached by an expression edge `guest_status == "booked"`, placed before the default edge from the greeting. Routing, not prompt text, now carries the variable to the model.

### Evidence

Calls `aa8b9321` and `a29156e1` in [docs/evidence/calls-transcripts-2026-12-16.json](docs/evidence/calls-transcripts-2026-12-16.json): the flow went greeting → returning and the first reply offered the lookup. The original signal is the `ac157096` line in [docs/evidence/edge-logs-phone-2026-12-15.json](docs/evidence/edge-logs-phone-2026-12-15.json).

### Why it happened

The correct webhook value ruled out the KV guest index, the HMAC and the webhook itself, and the flow transition showed the routing as configured. That left the prompt layer — `{{guest_status}}` inside prompt-node instructions; most likely cause, not confirmed by docs.

### What we would improve next

Confirm with Telnyx whether prompt-node instructions interpolate `{{variables}}`, and record the answer in docs/platform-shapes.md.

### What it taught us

Computed variables reach the model through deterministic routing (expression edges) or global instructions, not through prompt-node text.

Other findings and how each was traced (I-11 node-scoped rules, I-19/I-20 identifiers over phone audio) are in [docs/debug-log.md](docs/debug-log.md).

## 11. Built with Telnyx Inference via OpenCode

Built on Telnyx Inference through OpenCode 1.19.6 with the `@telnyx/opencode` 0.1.6 plugin, configured in [.opencode/opencode.json](.opencode/opencode.json). Details — including the GLM-5.3 reasoning-budget stall and workaround — are in [docs/opencode-notes.md](docs/opencode-notes.md); how the team worked, which models compared, what we fed back, and what it cost are in [docs/process/how-we-built.md](docs/process/how-we-built.md), [docs/process/model-comparison.md](docs/process/model-comparison.md), [docs/process/opencode-feedback.md](docs/process/opencode-feedback.md) and [docs/process/token-usage.md](docs/process/token-usage.md).

## 12. Run locally / deploy

```sh
npm run check   # typecheck (root + edge/), format check, tests
```

Deploy:

1. Set Edge secrets (names only): `TELNYX_PUBLIC_KEY`, `GUEST_HMAC_KEY`, `MCP_BEARER_TOKEN`.
2. `telnyx-edge ship` (from `edge/`)
3. Push assistant + workflow: `PHONE_NUMBER=+61... MCP_SECRET_REF=telnyxview_mcp_token npm run push:assistant`
4. Smoke-test: `curl .../health/deep` then `telnyx-edge logs telnyxview-hotel --tail`

## 13. Security and privacy

- Webhook: Ed25519 signature verification, 300 s replay window, 401 on failure.
- MCP: bearer-token auth via a Telnyx integration secret, constant-time compare.
- All inputs are zod-validated.
- Phone numbers are masked in logs; guest names never appear in logs; callers are indexed by HMAC-SHA256 of the normalized phone.
- The caller's phone number is not identity — `get_booking` requires both reference and surname.
- Bookings are deleted 7 days after checkout by a nightly actor alarm (ADR-0008).

## 14. Scope decisions

Each item is a finding with its observed fact and the next step.

- **Greeting disclosure** — the greeting is a speak node for verbatim delivery, and `disable_greeting_interruption` applies only to the top-level greeting, so a caller who speaks in the first second can cut part of the disclosure (I-13); since M8 the AI disclosure comes first (web `98d34093`). Next: move the disclosure into the top-level greeting field with `disable_greeting_interruption`, or confirm the behaviour with Telnyx.
- **Identity for lookups** — a lookup needs the booking reference plus the spelled surname; callers without a reference are told so (web `b044561d`). Next: lookup by caller number plus spelled surname, after a privacy decision (ADR-0006), since caller ID can be spoofed.
- **Runtime model** — GLM-5.3-Flash follows rules that tie replies to tool results: after `d20af8e`, 5 of 5 chat lookups repeated the tool result; before it, 1 of 4 chat lookups added details the tool did not return. Next: run lookup turns on GLM-5.2, which the Telnyx assistant docs suggest for record lookups.
- **Web calls** — a web Call Agent caller arrives as a SIP address, so the guest-index write is skipped (`skipped_no_phone`, logged at info). Next: none; the skip is by design and visible in the logs.
- **Inventory horizon** — bookable nights run from today (Sydney) to a check-out no more than 30 days out, and both tools answer `invalid` outside the window. Next: none; the window is a deliberate policy constant.
- **No transfer** — callers asking for a person hear that the line cannot transfer calls and are offered bookings, a lookup or hotel questions. Next: none; human handoff is out of scope by design.
- **Fictional data** — every room, price, booking and transcript is fictional. Next: none; keep it that way for demos.
- **Bookings voice-only** — `book_room` requires a Telnyx conversation id and answers `no_conversation` without one, so bookings are created only through this assistant's line (observed C6 in docs/test-report.md). Next: none; outside channels are out of scope.
