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
