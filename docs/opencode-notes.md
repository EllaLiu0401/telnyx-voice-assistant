# Telnyx Inference with OpenCode: notes

How I used Telnyx Inference through the `@telnyx/opencode` plugin on this project: which models I chose, what worked, and what did not.

## Setup

- OpenCode **1.19.6** (pinned), with `@telnyx/opencode` **0.1.6**.
- Configuration is project-scoped: `.opencode/opencode.json` in this repo.
- Main model: `telnyx/zai-org/GLM-5.3`. Small model: `GLM-5.3-Flash`.

## Model allocation

I decided the allocation on 2026-12-14 from `GET /v2/ai/models` prices (USD per 1M tokens).

| Work                         | Model         | in / out / cached    | Why                                              |
| ---------------------------- | ------------- | -------------------- | ------------------------------------------------ |
| Edge code                    | GLM-5.3       | 1.25 / 4.00 / 0.24   | Proven on this repo                              |
| Assistant config and scripts | Kimi-K2.6     | 0.665 / 4.00 / 0.08  | Cached reads 3x cheaper; second model to compare |
| Commits, small edits, docs   | GLM-5.3-Flash | 0.135 / 0.45 / 0.027 | About 9x cheaper                                 |
| Design comparison            | Kimi-K3       | 2.70 / 13.50 / 0.27  | Strongest; used only in short sessions           |

## Issues found

Feedback for the Telnyx team (login echo, stale "Recommended 5" preset, missing `/telnyx` TUI command, silent fallback outside the repo, plugin failure on OpenCode 2.5.1, `/review` shadowed, the reasoning-budget stall, spend visibility) now lives in [process/opencode-feedback.md](process/opencode-feedback.md). The stall is kept here because it shaped the config:

### 7. GLM-5.3 "stalls" — the most impactful finding

**What happened.** GLM-5.3 thought for 1-3 minutes and ended without writing anything. It happened about 8 times across M0 and M3.

**Evidence.** The local OpenCode DB showed `finish=length`, `reasoning=8192`, `output=0`.

**Root cause.** When a request omits `max_tokens`, Telnyx Inference defaults GLM-5.3 to 8192 tokens, and reasoning and output share that budget. Plugin 0.1.6 clears OpenCode's `maxOutputTokens`; its no-thinking variant does not apply to GLM-5.3; GLM-5.3 reports `supported_reasoning_efforts: null`, so reasoning effort cannot be lowered either.

**Fix.** In `.opencode/opencode.json` I set `agent.build` / `plan` / `general` `max_tokens` to 32768. Context is 1,048,576, so this is safe.

**Verification.** The exact prompt that stalled before finished on the first try afterwards: first step reasoning 9,623 tokens, 7 steps, 86/86 tests passing.

**Workaround before the fix.** Splitting each prompt into about 40 lines of new code.

## Spend so far

See [process/token-usage.md](process/token-usage.md) for the model-by-window plan, the spend table and the token breakdown.

## What worked well

GLM-5.3 followed AGENTS.md rules and the repo contracts closely, wrote tests first when asked, and verified its own config change by reading the OpenCode source before claiming it.
