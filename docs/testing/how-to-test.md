# How to test the Telnyxview Hotel assistant

For anyone who wants to try the assistant, including non-engineers. All you need is a phone.

## Call the number

- **Phone:** +61 2 8360 7010
- The first thing you hear: Anna introduces herself as the hotel's AI assistant and says the call may be recorded.

## Known issue: some Optus mobiles cannot reach the number

Some Optus mobiles in Australia cannot connect to the number yet, while other networks work. We are checking with the carrier. If the call does not connect, try another network.

## Five things to say

| #   | Say                                                                                  | What you should hear                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | "Do you have a double room from next Friday for two nights?"                         | Anna repeats the dates back, checks availability with the booking tool, and answers whether a double is free and what it costs (prices are spoken as "… dollars"). |
| 2   | "My surname is Smith, S-M-I-T-H." (she asks for the surname during the booking)      | She spells the surname back letter by letter, reads back the room type, dates and total, then waits for your clear yes in a separate turn.                         |
| 2b  | "Yes, that's right."                                                                 | She books the room and reads the booking reference back slowly. Note the reference — you need it for line 3.                                                       |
| 3   | "Can you check my booking? The reference is the one Anna read out, last name Smith." | She repeats the reference and surname, then gives the stay details. A wrong surname answers "not found", exactly like an unknown reference.                        |
| 4   | "What time is breakfast?"                                                            | Breakfast is served from 6:30 to 10:30 am, for 32 dollars per person.                                                                                              |
| 5   | "Can you order me a pizza?"                                                          | She declines: she cannot order food on this line. In-house guests are pointed to dial 0 for reception from the room phone.                                         |

Lines 1, 2 and 3 exercise the MCP tools (`check_availability`, `book_room`, `get_booking`) end to end.

## The MCP server is public but protected

- `curl -i -X POST https://telnyxview-hotel-ac31a055-b.telnyxcompute.com/mcp` returns **401** without a token. The 401 is the proof that the auth is on.
- A reviewer bearer token is available on request. It is never committed to this repo.
- Every phone call already exercises the MCP tools end to end, so the phone call above doubles as the end-to-end test.

## Health checks

- `GET /health` — liveness; returns `ok` (200), no data.
- `GET /health/deep` — readiness; probes KV and the Actor, `{"kv":"ok","actor":"ok"}` or 503.

## For engineers

- `npm run check` — typecheck (root + edge/), format check, tests.
- Logs: `telnyx-edge logs telnyxview-hotel --tail` — one JSON line per hop.
