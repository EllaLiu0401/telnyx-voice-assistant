# ADR-0006 Surname-only identity for bookings

- Status: Accepted · Date: 2026-12-15

## Context

The hotel booking line collects guest identity over a voice call. We want to minimise personal data exposure and misheard fields.

## Options

- A — Collect full name, email, phone and remember returning guests by name.
- B — Identify bookings by booking reference + last name only, collected at the end of the flow, spelled letter by letter and verified by the server.

## Decision

B. Bookings are identified by reference + last name only, collected last, spelled and read back. The server checks the spelling matches letter for letter; guests are not remembered by name.

## Why

- Least personal data on a voice line: only the last name is spoken, and it is collected only after the caller has accepted the price. The caller's phone number is never asked for, but it is stored as an HMAC-SHA256 key in the KV guest index (AGENTS A6) to set guest_status.
- Fewer misheard fields: spelling the surname once and reading it back catches transcription errors before the booking is written.
- Two guests with the same surname rely on the unique booking reference for look-ups, which is acceptable for a small hotel.
- Aligns with AGENTS A5 (never trust IDs supplied by the model) and A6 (privacy, mask names): the server enforces the spelling match via `spelled_last_name` and rejects with label `spelling_mismatch`, preventing a misheard name from creating a booking the guest cannot look up.
- `assistant/assistant.json` updated: the booking node waits for price acceptance before asking for the surname, reads the spelling back, and confirms a second time if the server reports `spelling_mismatch`.

## Consequences

- The assistant must collect `spelled_last_name` and pass it to `book_room`.
- The MCP server must validate that `spelled_last_name` matches `guest_last_name` letters only, case-insensitive, ignoring apostrophes and hyphens, and reject with `spelling_mismatch` if not (A4).
- Guests are not greeted by name or remembered across calls; the KV guest key is an HMAC of the phone number (A6), not a name.
