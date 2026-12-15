# ADR-0003 Deterministic routing with variable-comparison edges, not prompt rules

## Status: Accepted · Date: 2026-12-15

## Context

Routing decisions that depend on flags or statuses (booking paused or not, lookup result) must be predictable, but the same graph also contains LLM edges. Prompt-based "do not call tools" rules looked like a way to keep turns in their node.

## Options

- A — Enforce flow and safety rules in node prompts ("do not call tools here").
- B — Route determinism through variable-comparison edges; keep safety rules in the global instructions and enforce tool order on the MCP server.

## Decision

B. Deterministic routing uses variable-comparison edges; prompts never say "do not call tools" (AGENTS D3), and safety rules live in the global instructions and on the server (D5).

## Why

- Telnyx workflows docs, <https://developers.telnyx.com/docs/inference/ai-assistants/workflows> (Evaluation order): _"Variable-comparison edges are evaluated by Telnyx in declaration order, and the first one that is true wins."_ The same section adds that _"a variable-comparison edge takes precedence over an LLM edge on calls regardless of where each sits in the `edges` array."_
- The docs also warn that on calls, instructions that tell the assistant never to call tools _"can also stop workflow edges from firing"_ — LLM edges fire through a tool call.
- Issue I-11 (docs/debug-log.md:129): node-level "do not call" rules were not enforced because MCP tools are available in every node — Anna booked straight from the intent node. Fix moved the read-back rules to the global instructions; the retest call read back and waited for "Yes, that's right" before `book_room`.

## Consequences

- Flags and statuses route with variable comparisons; only genuine conversational decisions stay LLM edges.
- Tool sequencing and identity are enforced by the MCP server (edge/src/mcp.ts), not by prompts (AGENTS A5, D5).
- Workflow tests assert edge order; speak → speak chains are avoided (docs/platform-shapes.md).
