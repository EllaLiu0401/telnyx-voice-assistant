# Debug log

Every bug gets an entry here (AGENTS.md rule E2). Copy the template below for each entry — newest last.

## Entry template

```markdown
### <YYYY-MM-DD> — <short title>

- Date:
- Symptom:
- Signal (log line / metric):
- Hypothesis:
- Evidence:
- Fix:
- Guardrail:
```

Entries from I-15 onward use these six headings, matching README "Hardest bug": What we found (the signal) / How we fixed it / Evidence / Why it happened / What we would improve next / What it taught us.

### 2026-12-14 — TypeScript 7 did not auto-discover @types/node

- Date: 2026-12-14
- Symptom: `npm run typecheck` failed on scripts/lib/telnyx.ts with `error TS2591: Cannot find name 'process'` even though `@types/node` was installed.
- Signal (log line / metric): `scripts/lib/telnyx.ts(3,16): error TS2591: Cannot find name 'process'. Do you need to install type definitions for node?`
- Hypothesis: TypeScript 7.0.2 (new major) does not auto-include packages from `node_modules/@types` the way TS 5.x did in this setup.
- Evidence: `npx tsc --version` → 7.0.2; adding `"types": ["node"]` to tsconfig made typecheck pass with no other change.
- Fix: added `"types": ["node"]` to `compilerOptions` in tsconfig.json.
- Guardrail: typecheck must pass on a clean checkout; `process` is the first thing any new script touches.

### 2026-12-14 — connection_id does not belong on PATCH /phone_numbers/{id}/voice

- Date: 2026-12-14
- Symptom: push-assistant plan said to set the phone number's voice `connection_id` via PATCH `/v2/phone_numbers/{id}/voice`, but that endpoint cannot do it.
- Signal (log line / metric): official OpenAPI for `UpdatePhoneNumberVoiceSettingsRequest` (developers.telnyx.com, "Update a phone number with voice settings") has no `connection_id` in the request body — the SDK's `VoiceUpdateParams` matches. `connection_id` appears in that endpoint's response only.
- Hypothesis: the field was remembered from `PATCH /v2/phone_numbers/{id}` ("Update a phone number"), whose `UpdatePhoneNumberRequest` does accept `connection_id`.
- Evidence: fetched both official OpenAPI schemas; `telnyx.phoneNumbers.update(id, { connection_id })` is typed for it, `telnyx.phoneNumbers.voice.update` is not.
- Fix: push-assistant.ts sets the connection via `telnyx.phoneNumbers.update(id, { connection_id: texmlAppId })` (user approved).
- Guardrail: never send `connection_id` to `/phone_numbers/{id}/voice`; inventing request fields violates AGENTS A-rules. The "browse AI assistant by phone" flow needs only the assistant's `default_texml_app_id`.

### 2026-12-14 — Does the official SDK signature check run on Telnyx Edge?

- Date: 2026-12-14
- Symptom: risk raised in review that the SDK could fail on Edge and make every real call look like a forgery.
- Signal (log line / metric): verify.ts returns "verifier_error" (level error) for non-SDK errors, "verification_failed" (warn) for bad signatures.
- Hypothesis: the official `telnyx` SDK signature verification either runs on Edge or fails in a way distinguishable from a bad signature.
- Evidence: after deploy, POST /webhook/dynamic-vars with telnyx-timestamp = now and a random 64-byte base64 telnyx-signature-ed25519 returned 401, and `telnyx-edge logs telnyxview-hotel` showed {"outcome":"bad_signature","error":"verification_failed","latency_ms":5} — the SDK reached the Ed25519 check and rejected it, no verifier_error.
- Fix: none needed.
- Guardrail: keep the verifier_error vs verification_failed split; a burst of verifier_error after a deploy means the runtime, not an attacker.

### 2026-12-15 — Root `npm run check` never typechecked edge/

- Date: 2026-12-15
- Symptom: an Edge type error would pass the repo-root gate — `npm run check` typechecked only scripts/ and test/, not edge/.
- Signal (log line / metric): the /audit review flagged that the root tsconfig `include` is `["scripts", "test"]`, so root `tsc --noEmit` silently skipped all of edge/.
- Hypothesis: the gate was written before edge/ existed and was never extended when the Edge project was added.
- Evidence: root tsconfig.json lists only scripts/ and test/ in `include`; `npm run typecheck` at the repo root passed even while `npm --prefix edge run typecheck` was never invoked by any root script.
- Fix: root package.json `typecheck` now runs `tsc --noEmit && npm --prefix edge run typecheck`.
- Guardrail: an Edge type error must fail `npm run check`; anyone adding a new package to the repo must wire its typecheck into the root gate the same way.

### 2026-12-15 — getBooking("constructor") threw: plain-object lookup hit a built-in

- Date: 2026-12-15
- Symptom: calling getBooking with booking_ref "constructor" made it throw — `state.bookings["constructor"]` returned Object's constructor function instead of undefined, and the surname read off it crashed.
- Signal (log line / metric): found in review before commit; no production log existed yet.
- Hypothesis: values coming back from Actor storage are ordinary objects, so bracket access walks the prototype chain and "constructor", "toString" and friends resolve to built-ins rather than missing keys.
- Evidence: `({}).constructor` is a function while `Object.hasOwn({}, "constructor")` is false; the throw reproduced against a mock state before the fix.
- Fix: getBookingArgs rejects refs outside the `TV-[A-Z2-7]{4}` format, so "constructor" fails validation before any state read, and every record lookup goes through own(), which checks Object.hasOwn first.
- Guardrail: never index stored records directly — plain records are only read through own(), and wire input outside the contract format never reaches state (AGENTS A4/A5).

### 2026-12-15 — HOTEL_ACTOR_NAME used "/", which Telnyx actor names do not allow

- Date: 2026-12-15
- Symptom: the actor instance name `v1/hotel/sydney` would be passed to idFromName unchanged, but Telnyx stateful-actor instance names allow only [A-Za-z0-9._-], so the name was invalid on the platform side.
- Signal (log line / metric): user review against the Telnyx stateful-actors namespace docs; nothing at runtime — idFromName does not escape or check the name.
- Hypothesis: the actor name reused the KV `v1/` prefix convention without checking the stricter actor-name charset.
- Evidence: Telnyx stateful-actors namespace docs restrict instance names to [A-Za-z0-9._-]; "/" is not in that set, and idFromName performs no validation that would surface the mistake.
- Fix: HOTEL_ACTOR_NAME is now `v1.hotel.sydney` (dots keep the v1 versioning), and keys.test.ts checks actor names against [A-Za-z0-9._-] separately from the KV-key pattern.
- Guardrail: actor instance names use only [A-Za-z0-9._-]; never spell an actor name with a KV-style "/" path.

### 2026-12-15 — Hangup tool creation failed with 10015 because SDK type omits `hangup`

- Date: 2026-12-15
- Symptom: `npm run push:assistant` failed with 400 `{"code":"10015","detail":"Tool must have a hangup if type is a 'hangup'"}` when creating the shared hangup tool.
- Signal (log line / metric): the push script's error body — `10015` on `telnyx.ai.tools.create({ display_name: "telnyxview-hangup", type: "hangup" })`.
- Hypothesis: the API requires a `hangup` description object on creation, but `ToolCreateParams` in the SDK does not include a `hangup` field (`HangupToolParams` exists in `assistants.d.ts` but is not wired into the tool-create param).
- Evidence: the SDK type for `ToolCreateParams` has `display_name`, `type`, `client_side_tool` and `function` only; calling without `hangup` reproduces 10015 every time.
- Fix: `buildHangupToolPayload()` returns the full payload including `hangup: { description: "..." }` and is cast to `ToolCreateParams` before passing to `telnyx.ai.tools.create()` with a one-line comment explaining the SDK gap.
- Guardrail: `test/push-assistant.test.ts` asserts that `buildHangupToolPayload().hangup.description` is present; a future SDK fix that adds the field will not break the cast.

### 2026-12-15 — MCP server list pagination threw because API shape disagrees with SDK

- Date: 2026-12-15
- Symptom: `npm run push:assistant` threw `page.getPaginatedItems is not a function or its return value is not iterable` at `resolveMcpServerId`.
- Signal (log line / metric): the push script's stack trace — the `for await` over `telnyx.ai.mcpServers.list()` failed before any update/create call.
- Hypothesis: the live `GET /v2/ai/mcp_servers` response wraps the list in `{ data: [...], meta: {...} }`, but the SDK's `DefaultFlatPaginationTopLevelArray` expects a top-level array, so the paginator cannot iterate.
- Evidence: read the live API with `curl` and confirmed `{ data: [...] }`; the SDK `.list()` signature returns a `PagePromise` that assumes an array shape.
- Fix: `resolveMcpServerId` now calls `telnyx.get<unknown>("/ai/mcp_servers")` directly and passes the raw response through `extractMcpServers()`, which accepts both a top-level array and `{ data: [...] }` and returns `[]` for anything else. `extractId()` handles both bare and `{ data: {...} }` create/update responses.
- Guardrail: `test/push-assistant.test.ts` covers `extractMcpServers` (array, wrapped, unexpected shape) and `extractId` (bare, wrapped, missing); any regression in SDK pagination breakage is caught by the script tests, and the shape guards mean a future SDK fix will not crash the script.

### 2026-12-15 — I-3: web-call SIP callers were logged as KV errors

- Date: 2026-12-15
- Symptom: every confirmed booking made from a web call logged {"event":"kv.write","node":"guest","outcome":"kv_error","error":"invalid caller phone"} at error level, indistinguishable from real KV failures.
- Signal (log line / metric): the same `kv_error` + "invalid caller phone" line on every web-call booking in live testing, while the bookings themselves succeeded.
- Hypothesis: a web call's `_meta.caller` is a SIP address, not a phone number; normalizePhone correctly rejects it (< 8 digits), but the recorder classified the expectedly skipped write as a KV failure at error level.
- Evidence: live web-call tests (finding I-3); edge/src/guest.ts wrote `{"level":"error","outcome":"kv_error","error":"invalid caller phone"}` on the null-phone path.
- Fix: a missing or non-phone caller skips the write and logs outcome `skipped_no_phone` at info (edge/src/guest.ts); real write failures still log `kv_error` at error.
- Guardrail: `kv_error` is only for failed KV operations; an input-shape skip logs its own outcome at info (docs/contracts.md, Log).

### 2026-12-15 — I-5: MCP logs could not tell "booking not found" from "booking confirmed"

- Date: 2026-12-15
- Symptom: every MCP request logged only its `mcp.request` line, so a not-found lookup and a confirmed booking looked identical in `telnyx-edge logs`.
- Signal (log line / metric): {"event":"mcp.request","outcome":"ok"} repeated unchanged for both a `get_booking` not_found and a `book_room` confirmed during live testing.
- Hypothesis: the only MCP log line was per request, so per-tool outcomes never reached the logs.
- Evidence: live web-call tests (finding I-5); edge/src/mcp.ts logged exactly one line per request, and the SDK answers zod-invalid tool args before handlers run, so the handler is the only vantage point for per-tool results.
- Fix: one `mcp.tool` line per tool call — node = tool name, outcome = a fixed per-tool result set (docs/contracts.md, Log) — alongside the unchanged `mcp.request` line; no surname, phone number or booking reference in the line.
- Guardrail: per-tool outcomes come only from the fixed sets in docs/contracts.md and the `Outcome` union; a new label must be added to both before it can be logged.

### 2026-12-15 — W11: booking-paused route ended without the pause message

- Date: 2026-12-15
- Symptom: with `booking_enabled` false, the caller heard the greeting, then the call hung up without the "bookings are paused" message, and lookups were impossible.
- Signal (log line / metric): Portal transcript — greeting 14:40:04 → hangup tool 14:40:14, no paused message in between; Edge webhook log shows `booking_enabled` read ok.
- Hypothesis: the route was greeting speak → booking_paused speak → hangup, and in a speak → speak chain the second speak message is not played (observed, not confirmed by docs).
- Evidence: observed live in this call; no docs statement covers speak → speak chaining, so the cause stays unconfirmed (docs/platform-shapes.md, Speak-to-speak chaining).
- Fix: booking_paused is a prompt node reached from intent after the lookup edge; it explains the pause and offers lookup.
- Guardrail: workflow tests assert edge order; avoid speak → speak chains (docs/platform-shapes.md).

### 2026-12-15 — I-11: read-back rules now live in the global instructions

- Date: 2026-12-15
- Symptom: Anna booked right after "the first one, please" and looked up bookings without reading back the reference, although the booking and lookup nodes said to read back and wait for yes.
- Signal (log line / metric): Edge `mcp.tool` lines show `book_room`/`get_booking` called from turns that Portal shows ran in the intent node.
- Hypothesis: MCP tools are callable from every prompt node, so the model called them from intent and the intent → booking / intent → lookup LLM edges never fired.
- Evidence: Portal shows the active node per turn; across all of today's calls every booking/lookup turn ran in intent rather than in booking or lookup.
- Fix: the safety rules (spell and read back the surname, read back room/dates/total, explicit yes in a separate turn, read back the reference before get_booking) moved to the global instructions; retest call 11b85ee0 read back then waited for "Yes, that's right" before book_room.
- Guardrail: rules that must hold before a tool call live in global instructions, not in node instructions.

### 2026-12-15 — I-13: greeting disclosure and early caller speech

- Date: 2026-12-15
- Symptom: in two calls the caller spoke within the opening 0.2–0.5 s; the greeting stopped at "I'm" / "I'm Anna, the" and the AI identity + call-recording disclosure was not spoken (PH1; status PARTIAL, scoped limit).
- Signal (log line / metric): conversations 0ddae197 and 7ba479a2, both truncated at the same words; `disable_greeting_interruption=true` was live in the pushed assistant.
- Hypothesis: Telnyx documents `disable_greeting_interruption` for the assistant greeting; our greeting is a workflow speak node, which it did not protect in two calls.
- Evidence: PH1 in docs/test-report.md (section 4); conversations 0ddae197, 7ba479a2.
- Fix: scoped known limit — the greeting is a workflow speak node, so it is delivered verbatim; `disable_greeting_interruption` applies to the top-level greeting only. Observed twice on voice on 2026-12-15 (0ddae197, 7ba479a2: the caller spoke within 0.5 s, before the disclosure); after the M8 wording change the AI disclosure comes first, and in web call 98d34093 "AI assistant" was heard while "this call may be recorded" was cut. Next step: move the disclosure into the top-level greeting field with `disable_greeting_interruption`, or confirm the behaviour with Telnyx.
- Guardrail: every call must open with the AI identity + recording disclosure before the first caller turn (AGENTS D4). Observed retest: web 98d34093 heard "AI assistant" first, and "this call may be recorded" can still be cut by speech in the first second.

### 2026-12-15 — I-14: booking flag enforced on the server

- Date: 2026-12-15
- Symptom: with `booking_enabled="false"` and the call routed to booking_paused, the model still called `check_availability`, and on one call went on through spelling, read-back and yes to `book_room` (PH7, routing PASS / prompt FAIL).
- Signal (log line / metric): conv 16e25ac9 — `mcp.tool book_room paused` (server-side block), no `actor.book`, no booking reference; conv cf59a7c9 — `check_availability` called inside booking_paused.
- Hypothesis: MCP tools are callable from every prompt node (node-level `tools: []` does not remove MCP tools — same class as I-11), so the booking_paused prompt alone cannot stop tool calls; the server-side block was the working backstop.
- Evidence: PH7 and PH7 (server-side) in docs/test-report.md (section 4); conversations cf59a7c9, 16e25ac9.
- Fix: server-side gate in code — check_availability and book_room answer `paused` when the flag is false (unit test "does not call the actor and answers with the paused text when the flag is false (I-14)" in edge/test/mcp.test.ts); book_room `paused` observed live in 16e25ac9; the check_availability gate has not been retested on a live call.
- Guardrail: the flag gate lives server-side (defense-in-depth), never only in prompts; PH7 retest must show check_availability refused server-side while the flag is off.

### 2026-12-15 — I-15: guest_status reaches the model through routing

- What we found (the signal): the `webhook.dynamic_vars` line computed `guest_status="booked"` correctly (conv ac157096 in docs/evidence/edge-logs-phone-2026-12-15.json; the 2026-12-16 calls 4473f42b and 63b67498 repeat it), with no lookup offered by Anna — a returning guest saying "I'm just calling again" was treated as new (PH10, PARTIAL).
- How we fixed it: commit 690540e added a prompt node `returning` reached by an expression edge on `guest_status == "booked"` (placed before the default edge from the greeting), so routing, not prompt text, carries the variable to the model.
- Evidence: calls aa8b9321 and a29156e1 (docs/evidence/calls-transcripts-2026-12-16.json) — the flow went greeting → returning and the first reply offered the lookup.
- Why it happened: the correct webhook value ruled out the KV guest index, the HMAC and the webhook itself; the flow transition showed the routing was configured; that left the prompt layer — `{{guest_status}}` inside prompt-node instructions. Telnyx docs describe `{{variable}}` interpolation for assistant-level instructions, greeting, tools and messages, while the global `{{today_sydney}}` works — most likely cause, not confirmed by docs.
- What we would improve next: confirm with Telnyx whether prompt-node instructions interpolate `{{variables}}`, and record the answer in docs/platform-shapes.md.
- What it taught us: computed variables reach the model through deterministic routing (expression edges, AGENTS D3) or global instructions, not through prompt-node text.

### 2026-12-15 — I-16: read-back rules on voice confirmed by retest

- Date: 2026-12-15
- Symptom: on a phone booking, `book_room` fired 2 s after the caller said "Tyler, t a y l o r" with `guest_last_name:"Tyler"` — no surname read-back, no summary, no yes; on a later lookup the reference was read back once, then skipped on the next two attempts (PH11 FAIL, PH12 PARTIAL).
- Signal (log line / metric): conv 83b41e19 — `book_room` stored the STT surname 2 s after the corrected spelling; conv d076c0e3 — TV-P4RX + Tyler found, + Taylor not_found (the stored wrong surname propagating).
- Hypothesis: intermittent regression of the I-1 / I-2 / I-6 rules (moved to global instructions under I-11); the same evening the web call 7ba479a2 followed every rule, so the behavior is unstable rather than a missing rule.
- Evidence: PH11 and PH12 in docs/test-report.md (section 4); conversations 83b41e19, d076c0e3.
- Fix: PASS 2 of 2 so far — web call eaba56f1 on 2026-12-15 (booking TV-3DZS) and phone call 89a58e06 on 2026-12-16 (booking TV-OBXJ) both repeated the full flow; more calls build confidence.
- Guardrail: PH11 retest must repeat the full flow (spell → read back → summary → separate yes); intermittency means a single passing call is not evidence.

### 2026-12-15 — I-17: Edge KV slow and intermittently 503

- Date: 2026-12-15
- Symptom: KV flag reads took 0.8–2.2 s with one 2.5 s timeout, so one webhook degraded to `unknown` and that greeting started 2.5 s late; `book_room` took 2.2–4.2 s, almost entirely KV (flag read + guest-index write) (PH0, OBS).
- Signal (log line / metric): `kv.read` timeout line ("kv.flag timed out after 2500ms", conv 0ddae197) and `webhook.dynamic_vars` with `booking_enabled="unknown"`; `mcp.tool book_room` at 4168 ms (conv 4294b863); 7× `/health/deep` 503 between 08:51–09:02Z, all pre-test.
- Hypothesis: platform-side KV performance, not an application bug; the timeouts and degraded defaults behaved as designed.
- Evidence: docs/evidence/edge-logs-phone-2026-12-15.json and docs/evidence/edge-invocations-phone-2026-12-15.json; PH0 and PH14 in docs/test-report.md (section 4).
- Fix: accepted (platform-side; surfaced by `/health/deep` — a positive R5 example).
- Guardrail: keep the timeouts and degraded defaults (AGENTS D1); a failing `/health/deep` is the early-warning signal for this class of KV degradation.

### 2026-12-15 — I-18: minor routing and log-order issues

- Date: 2026-12-15
- Symptom: three small issues in one session: the in_house caller's booking request was handled inline by Anna (the `in_house → booking` edge did not fire); goodbyes spoken in intent did not hang up; the "One moment" holding line was timestamped after the tool returned (PH12, I-18, Low).
- Signal (log line / metric): conversations d076c0e3, 0ddae197, cf59a7c9.
- Hypothesis: best current explanation: intent has no edge to hangup, so goodbyes keep the call alive; the in_house prompt absorbed the booking request before an LLM edge could fire; the holding-line timestamp is likely a log-order artifact (unconfirmed).
- Evidence: PH12 and I-18 in docs/test-report.md (section 4); conversations d076c0e3, 0ddae197, cf59a7c9.
- Fix: accepted.
- Guardrail: no action required; if routing nodes change, edges stay deterministic variable comparisons (AGENTS D3).

### 2026-12-16 — I-19: lookup uses the spelled surname and repairs the TV prefix

- What we found (the signal): call aa8b9321 — `mcp.tool get_booking not_found` on {TV-OBXJ, "Tyler"}, then `mcp.tool get_booking invalid` when the retry turned the spoken "T V" into "TB-OBXJ"; the transcript shows the caller said "Tyler" and spelled T-A-Y-L-O-R.
- How we fixed it: commits 381040c (surname helpers extracted to edge/src/surname.ts), 59af4d2 (get_booking uses the spelled letters and repairs a misheard TV prefix) and 394bdc0 (the lookup node collects the spelling). Backward compatible: `spelled_last_name` is optional, so matching only widens; a wrong ref or surname still answers the identical `not_found` (AGENTS A5); stored data unchanged.
- Evidence: 132f488c (phone, STT heard "Tyler", spelling passed, get_booking found TV-OBXJ), c66e4fbf (web, same repair through chat), a29156e1 (phone, one confirmation round).
- Why it happened: get_booking used the spoken name although the caller had already spelled it, and the hotel only issues TV- references, so any other two-letter prefix is a misheard TV.
- What we would improve next: allow lookup by caller number plus spelled surname — needs a privacy decision first (ADR-0006).
- What it taught us: tools treat raw speech recognition as untrusted for identifiers; they use the caller's confirmed spelling.

### 2026-12-16 — I-20: identifiers over phone audio and replies tied to tool results

- What we found (the signal): call 228907fc — the transcript shows speech recognition turned the reference letters into "t b", "o p x j" and "b for boy", Anna's read-back dropped a letter, and no get_booking call was made; the 2026-12-16 chat round repeated it in text — `8c07599a` answered a lookup with booking details beyond the tool result and `2d702b06` mentioned a confirmation email the hotel does not send.
- How we fixed it: commit 087bb1c (ask only for the four characters after TV, NATO read-back, lookups need reference plus surname, and the prompt rules out capabilities the tools lack; transcription eot_threshold 0.9 / eager_eot_threshold 0.8 so pauses mid-sentence no longer end the turn, voice_speed 0.85) and d20af8e (after a tool returns, replies repeat only the tool result; the hotel sends no confirmation email).
- Evidence: a29156e1 (phone: four characters after TV read back with NATO words plus the spelled surname, one confirmation, get_booking found), b044561d (web: "Can I talk to a person?" answered with "this line can't transfer calls"; the lost-reference question answered honestly), and the chat runs (5 of 5 lookups repeated the tool result, 2 of 2 no-reference answers honest) in docs/evidence/guardrails-chat-m9-final-2026-12-16.json.
- Why it happened: short letter names are hard to tell apart on phone audio, and a small runtime model fills gaps unless a rule ties its reply to the tool result.
- What we would improve next: run lookup turns on GLM-5.2, which the Telnyx assistant docs suggest for record lookups; kept on GLM-5.3-Flash for now to keep one runtime model.
- What it taught us: confirm identifiers with NATO words, and state in the prompt what the system does not do.
