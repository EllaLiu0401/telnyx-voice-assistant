# ADR-0002 Pin OpenCode 1.19.6 (v1), not 2.x

- Status: Accepted · Date: 2026-12-15

## Context

The project drives its work through OpenCode with the `@telnyx/opencode` plugin. A 2.x upgrade was tested once; the plugin failed to load (see F5 in [../process/opencode-feedback.md](../process/opencode-feedback.md)).

## Options

- A — Pin v1 (1.19.6): older tool, but the plugin and Telnyx auth integration work.
- B — Track 2.x: newer tool, but the plugin does not load and login fails.

## Decision

Pin OpenCode 1.19.6 (v1) for the whole project.

## Why

On 2026-12-14, in an isolated test, `@telnyx/opencode` 0.1.6 failed to load on OpenCode 2.5.1 with:

> PluginModule.LoadError: Plugin must export a default definition with an id and an effect or setup function

and `opencode auth login telnyx` then said `Integration not found: telnyx`.

## Consequences

- Never run `/update` during the project.
- Any upgrade must first pass the same isolated test (plugin loads, `auth login telnyx` succeeds) before touching working machines.
