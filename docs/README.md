# Documentation index

One line per file: the question it answers. Root AGENTS.md holds the project rules; docs/contracts.md is the source of truth for names and shapes.

## Who should read what

| Reader          | Start here                               | Why                                                               |
| --------------- | ---------------------------------------- | ----------------------------------------------------------------- |
| Sales / VP      | docs/test-report.md, docs/decisions/     | What works today, what was decided and why                        |
| Engineer        | AGENTS.md, docs/contracts.md             | Rules, exact names, routes, KV keys, tool shapes                  |
| Telnyx reviewer | docs/decisions/, docs/platform-shapes.md | Why each platform choice was made, which shapes are verified live |
| AI agent        | [AGENTS.md](../AGENTS.md)                | Full project rules every fresh session must follow                |

## Architecture & decisions

| File                                                                                                                                             | Answers                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| [decisions/0001-where-state-lives-edge-function-kv-or-actor.md](decisions/0001-where-state-lives-edge-function-kv-or-actor.md)                   | Where does each piece of state live, and what prevents two callers booking the last room?        |
| [decisions/0002-pin-opencode-1-19-6-v1-not-2x.md](decisions/0002-pin-opencode-1-19-6-v1-not-2x.md)                                               | Which OpenCode version does this project run, and why not 2.x?                                   |
| [decisions/0003-deterministic-routing-with-variable-comparison-edges.md](decisions/0003-deterministic-routing-with-variable-comparison-edges.md) | How is routing kept deterministic, and where do safety rules live?                               |
| [decisions/0004-assistant-configuration-as-code.md](decisions/0004-assistant-configuration-as-code.md)                                           | Why are the assistant and workflow JSON files pushed by script instead of clicked in the Portal? |
| [decisions/0005-one-edge-function-for-webhook-and-mcp.md](decisions/0005-one-edge-function-for-webhook-and-mcp.md)                               | Why one Edge function for the webhook and the MCP server, and how is MCP protected?              |
| [decisions/0008-nightly-audit-alarm.md](decisions/0008-nightly-audit-alarm.md)                                                                   | How long are bookings kept after checkout, and what deletes them? (ADR-0008)                     |

## Testing & evidence

| File                                             | Answers                                                                 |
| ------------------------------------------------ | ----------------------------------------------------------------------- |
| [test-report.md](test-report.md)                 | Which conversation and security tests were run, and what did they show? |
| [testing/how-to-test.md](testing/how-to-test.md) | How do I run the checks and reproduce a call test?                      |
| evidence/ _(planned)_                            | Raw results of the live race-book test (see ADR-0001)                   |

## Issues & debugging

| File                                     | Answers                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------ |
| [debug-log.md](debug-log.md)             | What broke, what was the symptom, and what guardrail came out of it?           |
| [platform-shapes.md](platform-shapes.md) | Which exact Telnyx shapes does this repo rely on, and which are verified live? |

## Process (OpenCode, tokens)

| File                                                         | Answers                                                                    |
| ------------------------------------------------------------ | -------------------------------------------------------------------------- |
| [process/how-we-built.md](process/how-we-built.md)           | How did the team actually work with OpenCode to build this?                |
| [opencode-notes.md](opencode-notes.md)                       | Which models were used, and what worked or did not with the Telnyx plugin? |
| [process/opencode-feedback.md](process/opencode-feedback.md) | What feedback goes upstream to OpenCode or the Telnyx plugin?              |
| [process/token-usage.md](process/token-usage.md)             | Where did tokens go across milestones?                                     |
| [process/model-comparison.md](process/model-comparison.md)   | How did the models in use compare on the same tasks?                       |
