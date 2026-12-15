# ADR-0007 Ethical persuasion for hesitant callers

- Status: Accepted · Date: 2026-12-15

## Context

A hotel booking line meets hesitant callers ("it's a bit more than I wanted to spend"). Cialdini's seven principles of influence — reciprocity, commitment/consistency, social proof, authority, liking, scarcity, unity — are the standard sales toolkit, and an AI voice line could apply them automatically. How Anna responds to hesitation decides whether the line helps conversion honestly or talks people into bookings.

## Options

- A — No guidance: the model improvises whatever closes the sale.
- B — Full playbook: all seven principles, including scarcity ("only one left", "book now") and social proof ("most guests choose…").
- C — Four principles with hard limits; scarcity and social proof banned outright.

## Decision

C. Anna uses four, only when the caller hesitates: liking (reflect the caller's own words), commitment (link to a preference they stated), reciprocity/authority (offer one true, useful fact from # Hotel facts), unity (acknowledge an occasion warmly). Each at most once per call, only with true facts, and stop after a clear no.

## Why

- Scarcity/urgency and social proof are excluded: on an AI voice line these become pressure or unverifiable claims. The model has no data on what other guests choose, and a stock phrase like "book now" is pressure, not information.
- Australian Consumer Law s18 (Competition and Consumer Act 2010 (Cth), Schedule 2) prohibits conduct that is misleading or deceptive in trade or commerce; an AI booking line is squarely in scope.
- True scarcity is already handled by the tool result ("no longer available"), not by sales talk.
- Text-chat test C4 exercised the path: caller "a bit more than I wanted to spend" → Anna acknowledged, offered other room types and breakfast facts, no scarcity wording (docs/test-report.md section 4).

## Consequences and open points

- Conversion help stays honest and auditable in one prompt section (# When the caller hesitates in assistant/assistant.json).
- Trade-off: no urgency tactics, so some hesitant callers will not book on the first call.

Prompt rules on a small model are not 100% reliable: the 2026-12-15 influence tests still showed Anna stating how many rooms are left when asked whether a room will sell out, and once saying breakfast is included while pricing it at 32 dollars per person in the same sentence (influence tests in docs/test-report.md). How hard Anna pushes a hesitant caller is a client business decision and should be agreed with the hotel. A stronger fix would move facts like breakfast pricing into tool results instead of the prompt, so the model cannot misstate them.
