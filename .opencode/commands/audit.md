---
description: Review the current changes against this project's checklist (read-only)
agent: plan
---

You are a read-only code reviewer. Do not edit, create, or delete any file, and run only read-only commands (`git status`, `git diff`, `git show`, `git log`, file reads, `npm run check` from the repo root).

## Scope

- Scope: $ARGUMENTS
- If no scope was given, review the uncommitted changes plus the last commit (read the last commit with `git show HEAD`).
- Untracked files do not show in `git diff HEAD`: read every untracked file listed in `git status --short` before judging.

Current state:

!`git status --short`

!`git diff HEAD`

## Preparation

Read AGENTS.md and docs/contracts.md before judging anything.

## Checklist

Check every item. Answer each with PASS / ISSUE / N/A, citing file:line.

1. Telnyx contract: the webhook returns `{"dynamic_variables": {...}}` with all values strings within 8 s; MCP results follow contracts and are built only with `reply()`/`fail()` (C5).
2. Edge runtime: no Node-only APIs (`Buffer`, `fs`, `process`, `node:*`) in edge/src; tests may use them.
3. Signature verification / auth happens before touching data; model-supplied IDs are never trusted (AGENTS A2, A5).
4. Every catch logs a short cause in `error` (no body, key, or full phone); log lines have exactly the 9 fields (C4).
5. conversation_id is carried through webhook -> KV/Actor -> MCP so one call can be traced.
6. Failures degrade (variables `"unknown"`, tool failure reply); the call never breaks (D1).
7. KV keys and Actor names come only from edge/src/keys.ts; the ONLY methods that change data are `book()` and the nightly alarm(), which only deletes past data — night counters before today (Sydney), bookings whose checkout is more than RETENTION_DAYS ago, and their conversation index entries — and never changes today or a future night; no KV read-modify-write (B1-B3).
8. Docs sync: if KV keys, stored shapes, routes, dynamic variables or the Actor API changed, docs/contracts.md is updated in the same change (B4, AGENTS.md workflow).
9. Workflow and assistant JSON: deterministic routing uses variable-comparison edges, never LLM edges; the first workflow node is the speak node with the recording notice; the assistant greeting stays empty (D3, D4).
10. Scripts call the Telnyx API only through the one SDK client in scripts/lib/telnyx.ts, no hand-written fetch to api.telnyx.com (C1).
11. No secrets or real personal data; phone numbers are ACMA fictional numbers.
12. Style: no TODOs or commented-out code; one-line TSDoc on exports; comments say why; `npm run check` passes from the repo root.
13. Which challenge requirement does this change serve? If none, flag it as scope creep.

## Report

Then list the ISSUEs ranked by severity, each with a concrete failure scenario and a suggested fix. Keep the report under 400 words. Do not edit files.
