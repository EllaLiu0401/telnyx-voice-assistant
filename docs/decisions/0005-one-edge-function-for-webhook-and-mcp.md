# ADR-0005 One Edge function for the webhook and the MCP server

- Status: Accepted · Date: 2026-12-15

## Context

The dynamic-variables webhook and the assistant's tools both need a backend next to the platform. They also both need the same auth, validation and logging discipline.

## Options

- A — Separate functions for the webhook and MCP: more URLs and secrets to manage, duplicated auth and log plumbing.
- B — One Edge function, one route table, shared auth and validation; MCP protected by a bearer token stored as a Telnyx integration secret.

## Decision

B. One entry file (`edge/src/index.ts`), one route table: `/webhook/dynamic-vars`, `/mcp`, `/health` (C3). Auth and validation are shared functions. The MCP server requires a Bearer token (from the `MCP_BEARER_TOKEN` secret), constant-time compared, 401 without a valid token (A3).

## Why

- The `routes` table in `buildApp` (`edge/src/index.ts`) defines the three routes in one place; the `/health` fast-path stays dependency-free (A8).
- `bearerFrom` (`edge/src/mcp.ts`) extracts the Bearer token, and `handleMcp` (`edge/src/mcp.ts`) returns 401 when it is missing or wrong; the token is read as a secret via the `getMcpToken` dependency (`edge/src/index.ts`).
- Telnyx platform guidance supports one function serving multiple callbacks: the Edge AI-assistant guide points "both the dynamic variables webhook and the webhook tool call" at one function URL (<https://developers.telnyx.com/public/llms/compute/functions-full.txt>, guide "AI Assistants and Edge Compute").
- Shared auth means every route gets the same signature/bearer checks and the same `log()` fields (C4), and one stateless process shape is what the Actor pattern needs (D2).

## Consequences

- One URL to configure on the assistant, one deploy, one set of logs (`telnyx-edge logs`).
- MCP tools cannot be scoped per workflow node on the platform, so the server enforces order and identity itself (D5; see ADR-0003).
- Any new route must join the same table and reuse the shared auth/validation helpers; no side doors.
