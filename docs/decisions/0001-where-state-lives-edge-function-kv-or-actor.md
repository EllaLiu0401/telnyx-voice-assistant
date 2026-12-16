# ADR-0001 Where state lives: Edge Function vs KV vs Stateful Actor

- Status: Accepted · Date: 2026-12-15

## Context

The hotel needs inventory two concurrent callers cannot oversell, a booking flag an operator can flip without a redeploy, and a per-guest index for greetings. Where each lives decides the whole failure story.

## Options

- A — Edge Function module/global variables: fast, but instance identity is not guaranteed, so state is a cache at best.
- B — KV for everything: simple reads, but concurrent writers to one key are last-write-wins.
- C — Stateful Actor for serialized state; KV for operator-set flags and stale-tolerant reads.

## Decision

Split by rule: concurrent read-modify-write on one entity → Actor; read-heavy and staleness acceptable → KV; neither → plain function code. The Edge Function stays stateless and serves both the dynamic-variables webhook and the MCP server.

- KV: `v1/flags/booking_enabled` (read on every call, changed by an operator without a redeploy) and `v1/guest/<hmac>` (HMAC of the caller's phone, TTL until checkout + 1 day; a stale read only means a less personal greeting).
- Actor: one instance, `HotelInventory` (name `v1.hotel.sydney`), owns inventory and bookings. `book()` checks availability and writes counters, booking and idempotency key in one put. Persistence is a side effect; the point is serialization.

## Why

- Telnyx docs, <https://developers.telnyx.com/public/llms/compute/functions-full.txt> (KV guidance): _"Don't build counters, locks, or rate limiters on KV: it has no transactions or compare-and-swap, and concurrent writers to one key are last-write-wins."_
- Same doc (Actors): _"one instance per name, one call at a time. For counters, per-user state, and anything that needs a serialized owner."_
- `edge/src/keys.ts` — `FLAG_BOOKING_ENABLED` and `HOTEL_ACTOR_NAME`; the guest key (`guestKey`) and the `expirationTtl` write live in `makeGuestRecorder` (`edge/src/guest.ts`).
- `HotelInventory.book()` in `edge/src/hotel.ts` — availability check, the idempotency decision per `conversation_id`, and the single `put` that lands counters, booking and idempotency key together.
- Tests in `edge/test/hotel.test.ts`: "confirms two books on one night and reports the third unavailable", "replays the same conversation and stay as confirmed with the same ref, counting the room once", "answers duplicate with the first ref for the same conversation and other dates", "calls put exactly once per new booking".
- Read-back before booking: the global instructions in `assistant/assistant.json` (spell the surname, read back room/dates/total, explicit yes in a separate turn before `book_room`).

## Conflict prevention, three layers

1. The Actor serializes `book()`, so two callers cannot both get the last room.
2. `book()` is idempotent per `conversation_id`, so a retry after a timeout cannot double-book.
3. Anna reads the details back and needs a separate explicit yes before `book_room`, so a mis-heard name or date is caught before anything is written.

## Consequences

- The only mutation in the system is `book()` and the nightly alarm(), which only deletes past data (ADR-0008); KV is never read-modify-write (B2).
- Any change to a stored shape bumps the key prefix and updates docs/contracts.md (B4).
- A live race test (`scripts/race-book.ts`, results in `docs/evidence/`) is being added to confirm layer 1 against the real platform.
