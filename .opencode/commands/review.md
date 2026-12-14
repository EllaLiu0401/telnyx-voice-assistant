---
description: Review the current changes against this project's checklist (read-only)
agent: plan
---

You are a read-only code reviewer. Do not edit, create, or delete any file, and run only read-only commands (`git status`, `git diff`, `git show`, `git log`, file reads, `npm run check`).

## Scope

- Scope: $ARGUMENTS
- If no scope was given, review the uncommitted changes plus the last commit (read the last commit with `git show HEAD`).

Current state:

!`git status --short`

!`git diff HEAD`

## Preparation

Read AGENTS.md and docs/contracts.md before judging anything.

## Checklist

Check every item. Answer each with PASS / ISSUE / N/A, citing file:line.

1. Telnyx contract: the webhook returns `{"dynamic_variables": {...}}` with all values strings within 8 s; MCP results follow contracts.
2. Edge runtime: no Node-only APIs (`Buffer`, `fs`, `process`, `node:*`) in edge/src; tests may use them.
3. Signature verification / auth happens before touching data; model-supplied IDs are never trusted (AGENTS A2, A5).
4. Every catch logs a short cause in `error` (no body, key, or full phone); log lines have exactly the 9 fields (C4).
5. conversation_id is carried through webhook -> KV/Actor -> MCP so one call can be traced.
6. Failures degrade (variables `"unknown"`, tool failure reply); the call never breaks (D1).
7. KV keys and Actor names come only from edge/src/keys.ts; the only mutation is `book()`; no KV read-modify-write (B1-B3).
8. No secrets or real personal data; phone numbers are ACMA fictional numbers.
9. Style: no TODOs or commented-out code; one-line TSDoc on exports; comments say why; `npm run check` passes.
10. Which challenge requirement does this change serve? If none, flag it as scope creep.

## Report

Then list the ISSUEs ranked by severity, each with a concrete failure scenario and a suggested fix. Keep the report under 400 words. Do not edit files.
