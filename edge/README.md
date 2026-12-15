# telnyxview-hotel (Telnyx Edge function)

Telnyxview Hotel voice-assistant backend: `POST /webhook/dynamic-vars`
(dynamic variables for call routing), `GET /health` (liveness),
`GET /health/deep` (deep check) and `POST /mcp` (MCP server, streamable
HTTP, Bearer auth).

- Typecheck: `npm run typecheck` — Tests: `npm test` — Binding types: `npm run types`
- Secrets are set with `telnyx-edge secrets` and never committed.
- Routes, KV keys, tools, log schema: [docs/contracts.md](../docs/contracts.md)
