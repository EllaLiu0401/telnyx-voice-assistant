# Model comparison: /audit on the same diff

The same uncommitted M7 diff was reviewed by `/audit` (read-only, Plan mode, fresh session, same 13-item checklist) once with GLM-5.3 and once with Kimi-K2.6. "Confirmed" means checked against the code after the run.

| Model     | Time  | Messages | Tokens in / out / reasoning / cache-read | Issues reported | Confirmed vs code | Verdicts not confirmed by the code |
| --------- | ----- | -------- | ---------------------------------------- | --------------- | ----------------- | ---------------------------------- |
| GLM-5.3   | 117 s | 12       | 76,969 / 2,328 / 11,056 / 873,920        | 3               | 3 of 3            | 0                                  |
| Kimi-K2.6 | 213 s | 11       | 46,867 / 1,503 / 9,853 / 592,096         | 0               | -                 | 2                                  |

What GLM-5.3 found (all 3 confirmed):

- docs/contracts.md misses the two `in_house` edges.
- New assistant settings not yet verified live (AGENTS.md E5).
- Race-script caller is not an ACMA fictional number.

Where Kimi-K2.6's verdicts differed from the code (2 verdicts not confirmed by the code):

- Said the docs were in sync (they were not).
- Said 61400000000 is an ACMA fictional number (it is not).

## Lessons

- GLM-5.3 is our reviewer of choice.
- Both models only checked the 13 checklist items and missed issues outside it, so the checklist is the ceiling of `/audit`.

See [token-usage.md](token-usage.md) for how models are allocated, and [opencode-notes.md](../opencode-notes.md) for model notes.
