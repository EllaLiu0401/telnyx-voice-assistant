# Token usage on this project

How we planned and spent inference tokens while building the Telnyxview Hotel assistant on Telnyx Inference (OpenCode 1.19.6, `@telnyx/opencode` 0.1.6). Feedback for the Telnyx team: [opencode-feedback.md](opencode-feedback.md). Model notes: [../opencode-notes.md](../opencode-notes.md).

## Model per window

| Window                            | Model         | Why                                                                      |
| --------------------------------- | ------------- | ------------------------------------------------------------------------ |
| Edge code                         | GLM-5.3       | Follows AGENTS.md rules and repo contracts closely; proven on this repo. |
| Assistant config, scripts, README | Kimi-K2.6     | Cached reads 3x cheaper; second model to compare output quality.         |
| Commits, small edits, docs        | GLM-5.3-Flash | About 9x cheaper; enough for short, well-scoped work.                    |
| Design comparison only            | Kimi-K3       | Strongest model; used only in short sessions because of cost.            |

## Controls

- `agent.max_tokens` 32768 for build/plan/general in `.opencode/opencode.json` (root cause and fix in [../opencode-notes.md](../opencode-notes.md)).
- New session after about 100K context, after a stall, or when switching area (e.g. `edge/` to `assistant/`).
- Small prompts touching 1-2 files; larger features split into steps.

## Spend (USD, from the Telnyx usage API)

_To be updated at submission._

| When (UTC)                    | Cumulative inference charges (USD) |
| ----------------------------- | ---------------------------------- |
| 2026-12-13 (start of project) | 0.00 — starting balance 55.00      |
| 2026-12-14 04:00              | 1.80                               |
| 2026-12-14 09:00              | 3.66                               |
| 2026-12-14 12:00              | 5.39                               |
| 2026-12-14 14:00              | 10.70                              |
| 2026-12-15 03:00              | 17.62                              |

- One-off: phone number purchase 3.16 USD.
- Remaining balance at the last sample: 55.00 - 3.16 - 17.62 = 34.22 USD.

## Tokens, 2026-12-15 daytime (M3 finish to M5)

| Model         | Input   | Output | Reasoning |
| ------------- | ------- | ------ | --------- |
| GLM-5.3       | 298,802 | 52,313 | 155,356   |
| Kimi-K2.6     | 405,685 | 27,835 | 46,739    |
| GLM-5.3-Flash | 629,089 | 19,835 | 64,722    |

## Lesson

Most waste came from reasoning stalls before the `max_tokens` fix: whole turns went into reasoning with zero visible output. After setting `agent.max_tokens` to 32768, the same prompts finished on the first try.
