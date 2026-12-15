# ADR-0004 Assistant configuration as code

- Status: Accepted · Date: 2026-12-15

## Context

The assistant, its tools and its workflow are configuration. Clicking them into the Portal made every change unreviewable and unreproducible.

## Options

- A — Configure by Portal clicks: fast by hand, but no diffs, no history, no replay.
- B — Assistant and workflow as JSON in `assistant/`, pushed by a script through the API.

## Decision

B. `assistant/assistant.json` is the single source; `scripts/push-assistant.ts` pushes it through the one official SDK client in `scripts/lib/telnyx.ts` (AGENTS C1). The Portal is for viewing and testing only.

## Why

- `assistant/assistant.json` and `scripts/push-assistant.ts` exist in this repo and are reviewed like code; every change is a reviewable git diff.
- Deploys are repeatable: the same file produces the same assistant, and every push goes through one client (`scripts/lib/telnyx.ts`), never a hand-written fetch.
- The workflow shape is testable: edge order and speak-node-first structure are asserted in tests and checked by `/audit` (checklist item 9), instead of living only in someone's Portal setup.

## Consequences

- Changes to routing or prompts are code changes: same review, same commit gate (`npm run check`), same conventional-commit rules.
- Portal-only edits can drift from the repo; the rule is that the pushed file wins and the Portal is not edited by hand.
- Pushing is a write to a live Telnyx resource, so it needs explicit human approval (AGENTS A9).
