# Telnyx Inference with OpenCode: notes

How I used Telnyx Inference through the `@telnyx/opencode` plugin on this project: which models I chose, what worked, and what did not.

## Setup

- OpenCode **1.19.6** (pinned), with `@telnyx/opencode` **0.1.6**.
- Configuration is project-scoped: `.opencode/opencode.json` in this repo.
- Main model: `telnyx/zai-org/GLM-5.3`. Small model: `GLM-5.3-Flash`.

## Model allocation

I decided the allocation on 2026-12-16 from `GET /v2/ai/models` prices (USD per 1M tokens).

| Work                         | Model         | in / out / cached    | Why                                              |
| ---------------------------- | ------------- | -------------------- | ------------------------------------------------ |
| Edge code                    | GLM-5.3       | 1.25 / 4.00 / 0.24   | Proven on this repo                              |
| Assistant config and scripts | Kimi-K2.6     | 0.665 / 4.00 / 0.08  | Cached reads 3x cheaper; second model to compare |
| Commits, small edits, docs   | GLM-5.3-Flash | 0.135 / 0.45 / 0.027 | About 9x cheaper                                 |
| Design comparison            | Kimi-K3       | 2.70 / 13.50 / 0.27  | Strongest; used only in short sessions           |

## Issues found

Each entry: what happened, evidence, workaround, product feedback.

### 1. Login echoes the API key in plain text

**What happened.** The first key prompt echoed the key in plain text. Also, `--method` takes a method name ("API Key"), not the key itself.

**Evidence.** The login prompt itself.

**Workaround.** Cleared the terminal before sharing any output, and would revoke and recreate the key if it ever leaked.

**Product feedback.** Mask the key as typed, and make it obvious that `--method` expects a method name, not the key.

### 2. "Recommended 5" preset is stale

**What happened.** The "Recommended 5" enabled only 5 models, 2 of them retired; GLM-5.3, GLM-5.3-Flash and Kimi-K3 were not in it.

**Evidence.** The model list OpenCode showed after login.

**Workaround.** Edited `~/.config/opencode/telnyx-models.json` to add the missing models.

**Product feedback.** The preset should list current models and include the flagships.

### 3. `/telnyx` TUI command missing

**What happened.** The `/telnyx` command did not appear in the TUI on OpenCode 1.19.6 + plugin 0.1.6.

**Evidence.** The command palette had no `/telnyx`.

**Workaround.** Edited the config files directly (see #2).

**Product feedback.** Test the plugin's TUI surface against the pinned OpenCode version.

### 4. Project-scoped plugin, silent fallback

**What happened.** Outside the repo the plugin is not loaded: `Provider not found: telnyx`. Worse, starting OpenCode outside the repo silently used OpenCode's default model (big-pickle) instead of Telnyx.

**Evidence.** The error string, and the model name shown in the session.

**Workaround.** A shell alias that `cd`s into the repo first, plus the plugin in the global config.

**Product feedback.** The silent fallback is the dangerous part: a session can run on a non-Telnyx model with no hint. Fail loudly instead.

### 5. Plugin 0.1.6 fails on OpenCode 2.5.1

**What happened.** The plugin failed to load on OpenCode 2.5.1: `PluginModule.LoadError: Plugin must export a default definition with an id and an effect or setup function`.

**Evidence.** The load error above.

**Workaround.** Stayed on OpenCode 1.19.6.

**Product feedback.** The error names the missing contract precisely; a plugin release matching 2.x is needed.

### 6. Custom `/review` shadowed

**What happened.** A project command named `/review` was shadowed by OpenCode's built-in `/review`, with no warning.

**Evidence.** The built-in command ran instead of mine.

**Workaround.** Renamed the project command to `/audit`.

**Product feedback.** Warn or refuse on command-name collisions.

### 7. GLM-5.3 "stalls" — the biggest issue

**What happened.** GLM-5.3 thought for 1-3 minutes and ended without writing anything. It happened about 8 times across M0 and M3.

**Evidence.** The local OpenCode DB showed `finish=length`, `reasoning=8192`, `output=0`.

**Root cause.** When a request omits `max_tokens`, Telnyx Inference defaults GLM-5.3 to 8192 tokens, and reasoning and output share that budget. Plugin 0.1.6 clears OpenCode's `maxOutputTokens`; its no-thinking variant does not apply to GLM-5.3; GLM-5.3 reports `supported_reasoning_efforts: null`, so reasoning effort cannot be lowered either.

**Fix.** In `.opencode/opencode.json` I set `agent.build` / `plan` / `general` `max_tokens` to 32768. Context is 1,048,576, so this is safe.

**Verification.** The exact prompt that stalled before finished on the first try afterwards: first step reasoning 9,623 tokens, 7 steps, 86/86 tests passing.

**Workaround before the fix.** Splitting each prompt into about 40 lines of new code.

### 8. Cached reads dominate spend

**What happened.** About 2/3 of inference spend was cached-prompt reads, because every step resends the whole session.

**Habit.** Starting a new session per step is the cheapest habit.

**Product feedback.** Show the cached-token share in the spend view.

## Spend so far

About 11 USD of inference over two days. My balance went 55.00 → 40.34 USD, including a 3.16 USD phone number.

## What worked well

GLM-5.3 followed AGENTS.md rules and the repo contracts closely, wrote tests first when asked, and verified its own config change by reading the OpenCode source before claiming it.
