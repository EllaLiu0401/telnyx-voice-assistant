# Contracts

Source of truth for exact names and shapes. If code disagrees, stop and ask (AGENTS.md). Values are strings in webhook responses; `"unknown"` on any failure.

## Formats

| Kind             | Format                                      |
| ---------------- | ------------------------------------------- |
| Dates            | ISO `YYYY-MM-DD`                            |
| Normalized phone | E.164 digits without `+` (e.g. 61491570006) |

## Routes

| Method | Path                    | Purpose                                                                                                                                                                                                 |
| ------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/webhook/dynamic-vars` | Dynamic-variables webhook; returns `{"dynamic_variables": {...}}`                                                                                                                                       |
| ANY    | `/mcp`                  | MCP server (streamable HTTP, stateless); the handler answers 405 for anything but POST, 401 without the bearer token                                                                                    |
| GET    | `/health`               | Liveness check: always 200 `ok`, no I/O; answers `/health` and every `/health/<probe>` except `/health/deep` (the platform probes `/health/liveness` and `/health/readiness`). Unauthenticated, no data |
| GET    | `/health/deep`          | Deep (readiness) check: KV flag read and Actor `ping` in parallel, each under a 2000 ms timeout; 200 `{"kv":"ok","actor":"ok"}`, 503 as soon as either fails. Unauthenticated, no data                  |

Deployed base URL: https://telnyxview-hotel-ac31a055-b.telnyxcompute.com (Telnyx Edge, function telnyxview-hotel).

## Dynamic variables

| Variable          | Values                                       | Notes                                                                                                                                                                                                                  |
| ----------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `booking_enabled` | "true" \| "false" \| "unknown"               | From KV `v1/flags/booking_enabled`                                                                                                                                                                                     |
| `guest_status`    | "new" \| "booked" \| "in_house" \| "unknown" | `"in_house"` = today's date in Australia/Sydney is within `[check_in, check_out]` inclusive; `"booked"` = a guest index exists (an active or upcoming booking) but the guest is not in house; `"new"` = no guest index |
| `today_sydney`    | `YYYY-MM-DD`                                 | Today's date in Australia/Sydney, from the server clock; never `"unknown"`, even on degraded paths                                                                                                                     |

Assistant setting: `dynamic_variables_webhook_timeout_ms` = 8000.

## KV

| Key                        | Value                                       | Notes                                                                            |
| -------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------- |
| `v1/flags/booking_enabled` | "true" \| "false"                           | Set by a human; code only reads it                                               |
| `v1/guest/<hmac>`          | JSON `{ booking_ref, check_in, check_out }` | Written once after a successful `book()`; `expirationTtl` until checkout + 1 day |

`<hmac>` = HMAC-SHA256(normalized caller phone, `GUEST_HMAC_KEY`).

## Actor `HotelInventory` (single instance `v1.hotel.sydney`)

| Method                     | Args                                                                   | Returns / result                                                                                              | Notes                                                                                          |
| -------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `availability`             | `check_in, check_out, room_type?, conversation_id?`                    | `ok` with one row (`room_type`, `available`, `price_per_night`, `total`) per requested type, or `invalid`     | read-only; `invalid` on bad input or a stay outside the policy window                          |
| `getBooking`               | `booking_ref, guest_last_name, conversation_id?`                       | `found` with `booking_ref`, `room_type`, `check_in`, `check_out`, or `not_found`                              | read-only; requires both; a wrong surname answers the same `not_found` as an unknown ref       |
| `book` (the only mutation) | `{ conversation_id, room_type, check_in, check_out, guest_last_name }` | `{ status: "confirmed" \| "duplicate", booking_ref }`, `{ status: "unavailable" }` or `{ status: "invalid" }` | check inventory, decrement, write booking and write idempotency key all inside this one method |
| `ping`                     | none                                                                   | `"ok"`                                                                                                        | cheap Actor reachability probe for `/health`                                                   |

The optional `conversation_id` on `availability` and `getBooking` is trace-only: the platform's `_meta` id the MCP tool passes along so the actor line can be tied to its `mcp.tool` line. It never authorizes anything (AGENTS.md A5).

Inventory: 3 room types × 2 rooms per night. Nothing is initialised on first access: free rooms are computed on every read as the constant room count minus the nights recorded as sold, within the rolling window below.

Bookable nights: `check_in` today (Australia/Sydney) or later, `check_in < check_out`, and `check_out` no more than 30 days after today; both `availability` and `book` answer `invalid` outside that window.

`book` idempotency per `conversation_id`: the same stay (same `room_type`, `check_in`, `check_out`; `guest_last_name` equal trimmed and case-insensitively) returns `confirmed` again with the same ref; a different stay returns `duplicate` with the first booking's ref. `unavailable` = no room of that type free on at least one night of the stay.

Actor state: one object under storage key `v1/state` — night counters keyed `date|roomType`, bookings by ref, and a `conversation_id` → ref index. Each `book` does exactly one `put` of the whole state, so counters, booking and idempotency key land together or not at all.

Booking ref: `TV-` + 4 random characters from `ABCDEFGHIJKLMNOPQRSTUVWXYZ234567` (uppercase base32, no lookalikes); up to 5 picks against existing refs, and if every pick collides `book` fails with `booking_ref_exhausted`.

Client-side budgets on every Actor call the Edge app makes (code constants in `edge/src/index.ts`, AGENTS.md C2): `availability` and `getBooking` run under `ACTOR_READ_TIMEOUT_MS` = 3000 ms, `book` under `ACTOR_BOOK_TIMEOUT_MS` = 5000 ms. A timed-out call becomes a `tool_error` result; a `book` timeout answers an error text telling the assistant to call `book_room` once more with the same details — safe because `book` is idempotent per conversation id.

## Room types (code constants, AUD per night)

| Constant         | AUD per night |
| ---------------- | ------------- |
| `STANDARD_QUEEN` | 189           |
| `DELUXE_KING`    | 249           |
| `HARBOUR_SUITE`  | 429           |

## Hotel policy

- Check-in from 15:00, check-out by 11:00 (Australia/Sydney).

## Booking reference

Format: `TV-` + 4 uppercase base32 characters.

## MCP tools

| Tool                 | Args                                              | Notes                                                                                                                                                                                                                                                                                                 |
| -------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check_availability` | `check_in, check_out, room_type?`                 | reads `availability`                                                                                                                                                                                                                                                                                  |
| `book_room`          | `room_type, check_in, check_out, guest_last_name` | reads `v1/flags/booking_enabled` (2500 ms budget) before anything else: `false` → no Actor call and the reply "New bookings are paused today. I can still look up an existing booking." (`paused` on the `mcp.tool` line); `true` or `unknown` (KV failed, fail open like the webhook) → calls `book` |
| `get_booking`        | `booking_ref, guest_last_name`                    | requires both; never trust model-supplied IDs (AGENTS.md A5)                                                                                                                                                                                                                                          |

No other tool exists. In-house guest requests have no tool: the workflow's in_house prompt sends them to reception (dial 0 from the room phone).

Conversation id comes from `params._meta.telnyx_conversation_id`; the caller, used only for the guest KV index, from `params._meta.caller`.

## Secrets (names only)

| Name                | Used for                            |
| ------------------- | ----------------------------------- |
| `MCP_BEARER_TOKEN`  | MCP auth (A3)                       |
| `GUEST_HMAC_KEY`    | KV guest key HMAC (A6)              |
| `TELNYX_PUBLIC_KEY` | Webhook signature verification (A2) |

Stored in `telnyx-edge secrets` / Telnyx integration secrets; never in code or logs.

## Log

One JSON line per hop with exactly the 11 fields (AGENTS.md C4 names the original 9): `ts`, `level`, `event`, `conversation_id`, `caller_masked`, `node`, `outcome`, `latency_ms`, `error`, `booking_enabled`, `guest_status`. The last two carry the just-computed webhook variables on the `webhook.dynamic_vars` ok/missing_ids lines — including values that degraded to `"unknown"` — and are null everywhere else; lines answered before anything was computed (bad signature, bad payload, degraded default) log null. The raw phone never appears; the caller rides only in `caller_masked`.

`outcome` ∈ ok \| degraded_default \| bad_signature \| bad_payload \| unauthorized \| actor_error \| kv_error \| tool_error \| skipped_no_phone \| available \| unavailable \| invalid \| confirmed \| duplicate \| paused \| no_conversation \| found \| not_found.

### Event `mcp.tool`

One line per MCP tool call, in addition to the request's `mcp.request` line (I-5). `node` = the tool name, `outcome` = the result from a small fixed set; `no_conversation` and `tool_error` log at error level, everything else at info. The line never carries a surname, phone number or booking reference.

| Tool (`node`)        | `outcome`                                                                                                                                                                                    |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check_availability` | `available` (a requested room type is free) \| `unavailable` (every requested type sold out) \| `invalid` (stay outside the policy window) \| `tool_error`                                   |
| `book_room`          | `confirmed` \| `duplicate` \| `unavailable` \| `invalid` \| `paused` (booking flag false; the Actor is never called) \| `no_conversation` (platform sent no conversation id) \| `tool_error` |
| `get_booking`        | `found` \| `not_found` \| `invalid` (booking ref outside the `TV-` base32 format; the spoken answer stays not_found) \| `tool_error`                                                         |

### Event `kv.write` (guest recorder)

`outcome` `skipped_no_phone` at info: the caller is missing or not a phone number (a web call arrives with a SIP address), so the write is skipped. `kv_error` stays reserved for real write failures: missing HMAC key, unusable record, or a KV failure.

### Events `actor.availability` and `actor.get_booking`

One line per read Actor call, mirroring `actor.book`: `node` = "hotel", `outcome` = `bad_payload` (warn; unparseable input), `invalid` (info; `availability` stay outside the policy window), `ok` (info; `availability` answered, or `getBooking` found), `not_found` (info; `getBooking` — a missing ref or wrong surname) or `actor_error` (error; the storage failed and the error is rethrown to the tool layer). Both log the input's optional `conversation_id` for Function → MCP → Actor tracing; null when the caller sent none, and only a parsed id is ever logged.

## Workflow

The pushed conversation flow (assistant/assistant.json): 8 nodes — speak `greeting` (AI assistant + call may be recorded), prompt `intent`, prompt `booking_paused`, prompt `in_house`, prompt `booking`, prompt `lookup`, speak `wrap_up`, tool `hangup` (the shared hangup tool).

| From                  | Edge / condition                                                          | To                    |
| --------------------- | ------------------------------------------------------------------------- | --------------------- |
| speak greeting        | expression: `guest_status == "in_house"`                                  | prompt in_house       |
| speak greeting        | `default`                                                                 | prompt intent         |
| prompt intent         | expression: `telnyx_conversation_duration_secs >= 300`                    | speak wrap_up         |
| prompt intent         | LLM: "The caller wants to check an existing booking."                     | prompt lookup         |
| prompt intent         | expression: `booking_enabled == "false"`                                  | prompt booking_paused |
| prompt intent         | LLM: "The caller wants to book a new room or check room availability."    | prompt booking        |
| prompt in_house       | expression: `telnyx_conversation_duration_secs >= 300`                    | speak wrap_up         |
| prompt in_house       | LLM: "The caller wants to make a new booking."                            | prompt booking        |
| prompt in_house       | LLM: "The caller asks about an existing booking."                         | prompt lookup         |
| prompt booking        | expression: `telnyx_conversation_duration_secs >= 300`                    | speak wrap_up         |
| prompt booking        | LLM: "The caller has a different request that is not about this booking." | prompt intent         |
| prompt lookup         | expression: `telnyx_conversation_duration_secs >= 300`                    | speak wrap_up         |
| prompt lookup         | LLM: "The caller has a different request that is not about this booking." | prompt intent         |
| prompt booking_paused | expression: `telnyx_conversation_duration_secs >= 300`                    | speak wrap_up         |
| prompt booking_paused | LLM: "The caller wants to check an existing booking."                     | prompt lookup         |
| speak wrap_up         | `default`                                                                 | tool hangup           |

Conditioned edges are checked in array order (docs/platform-shapes.md), so on prompt intent the duration cap outranks the LLM edges and `booking_enabled == "false"` outranks booking.
