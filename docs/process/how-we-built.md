# How we built this with OpenCode

How the team used OpenCode (pinned to 1.19.6, see ADR-0002) to build the Telnyxview Hotel assistant.

- **Rules first.** Every fresh session reads [AGENTS.md](../../AGENTS.md) (project rules) and [docs/contracts.md](../contracts.md) (one source of truth for names and shapes). If code and contracts disagree, the session stops and asks.
- **Two custom commands** (both in [.opencode/commands/](../../.opencode/commands/)):
  - [/commit](../../.opencode/commands/commit.md) — small conventional commits, scope required, `Milestone:` line, only after a human says "yes", never pushes, no AI co-author trailer.
  - [/audit](../../.opencode/commands/audit.md) — read-only, 13-item checklist, PASS/ISSUE per item with file:line, report under 400 words.
- **One gate.** `npm run check` (typecheck, format check, all tests) before every commit; the real output is shown, never claimed.
- **Small steps.** Each prompt touches 1–2 files. Design-bearing steps compared two independent designs before coding; reviews were compared against a second independent review using the same checklist.
- **Parallel windows** with fixed file ownership and one model per window:

  | Window              | Files owned              | Model         |
  | ------------------- | ------------------------ | ------------- |
  | Edge                | `edge/`                  | GLM-5.3       |
  | Assistant & scripts | `assistant/`, `scripts/` | Kimi-K2.6     |
  | Docs & commits      | `docs/`, commits         | GLM-5.3-Flash |

- **Humans decide.** Deploys, secrets and credit spend need explicit approval (AGENTS A9); agents never call Telnyx write APIs on their own.

See also [opencode-notes.md](../opencode-notes.md) for model choices and what worked; feedback and token numbers live in [process/opencode-feedback.md](opencode-feedback.md), [process/token-usage.md](token-usage.md) and [process/model-comparison.md](model-comparison.md).
