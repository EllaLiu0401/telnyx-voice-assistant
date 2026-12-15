# ADR-0008 Nightly audit alarm prunes past hotel data

- Status: Accepted · Date: 2026-12-16

## Context

Actor state only ever grew: night counters for past dates stayed forever, and confirmed bookings — including guest surnames — were kept indefinitely. The KV guest index already expires at checkout + 1 day, so the actor was the one place personal data lived without a limit.

## Options

- A — Keep everything: cheapest, but guest surnames outlive their stays forever, and availability scans drift over an unbounded state.
- B — Delete on read: prune inside `availability`/`getBooking`/`book`. Every call pays for the clean-up, and nothing is ever deleted while nobody calls.
- C — Actor alarm: a nightly `alarm()` handler deletes past data and re-arms itself.

## Decision

C. A nightly alarm inside `HotelInventory`: `alarm()` drops night counters before today (Sydney), bookings whose `check_out` is more than `RETENTION_DAYS = 7` days past, and their `byConversation` index entries in one `put`, then re-arms for the next 03:00 AEST (+10:00 fixed; 04:00 local during daylight saving). `ping()`, called only by `/health/deep`, arms the first alarm 2 minutes out when none is set.

## Why

- This is the hotel's night audit, mirroring how a real hotel closes the books for a past date.
- Australian Privacy Principle 11.2 (APP 11.2): destroy or de-identify personal information when it is no longer needed. A surname is needed only until the stay (and a short lookup window) is over; 7 days is a demo setting, a real hotel sets its own retention policy.
- The alarm handler runs in the actor's single-threaded dispatch, the same lane as `book()`, so a prune cannot race a booking. Alarms are delivered at least once, so the prune is idempotent.
- No new Actor type, no KV changes, no stored-shape change (B4 untouched): only entries that are already past are deleted.
- The alarm is armed the first time `ping()` runs, and only `/health/deep` calls `ping()` (edge/src/index.ts `handleHealthDeep`), so a fresh actor audits without any operator step.

## Consequences

- `get_booking` answers `not_found` for bookings once their checkout is more than `RETENTION_DAYS` ago; guests are told the reference is unknown, same as any not-found (ADR-0006 surname identity makes this safe — nothing else is lost).
- Alarms are at-least-once, so `pruneState` is pure and idempotent: a retried run removes nothing the second time.
- The base `StatefulActor.alarm()` is a no-op, so a rollback is safe: with the base class restored, an armed alarm simply does nothing.
- `alarm()` never throws — a thrown handler would be retried and then deleted — so failures only log `actor.alarm` `actor_error` and re-arm an hour out; a lost alarm is re-armed by the next `ping` because `getAlarm()` answers null.
