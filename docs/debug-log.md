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
