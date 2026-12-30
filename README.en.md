# apifox-source-pipeline

An agent skill that turns source code into precise, field-level Apifox API documentation, tests, and multi-step scenarios.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[中文](README.md) | English

## What it does

AI coding agents (OpenCode, Claude Code, Codex-compatible agents that load `SKILL.md`) read your codebase, reason about APIs, and produce:

- **Field-level API docs in Apifox**: request bodies are analyzed **per operation** — only fields actually used by that endpoint are included, with type, `required`, `nullable`, constraints, examples, and `file:line` evidence. Nested objects are pruned recursively.
- **Source-verified auth discovery**: no hard-coded `data.access_token` or `Authorization: Bearer`. The agent reads token issuing code (body field / `Set-Cookie` / response header) and the guard code (interceptor, filter, security chain, middleware, FastAPI dependency, Nest guard...) to learn where credentials live and how protected endpoints consume them; an optional positive probe validates the assumption on a test environment.
- **Single-endpoint test cases**: business-driven positive / negative / boundary / security (IDOR, privilege escalation) / idempotency / state-transition tests, created and run in Apifox.
- **Multi-step scenarios**: login → extract token to variables → inject credentials per `auth-analysis` → pass ids across steps → cleanup.
- **Incremental doc sync**: the first sync imports everything and records `firstSync` (time + Git commit + OpenAPI baseline); later syncs use Git history + contract diff, print a change report (breaking/compatible, impacted tests/scenarios), ask for confirmation, then import only changed operations and delete removed endpoints by id.
- **Pitfall playbook**: Apifox AI write permissions / AI branches, module-scoped baseUrl `http:///`, noisy CLI output, dropped headers on API-bound scenario steps, Apifox IDEA plugin flattening DTOs, etc.
- **Multi-language guidance**: Spring Boot, FastAPI, NestJS/Express, Go Gin, etc. The agent reads code directly — no fixed scanner.
- **Zero-dependency helper scripts**: artifact validator, OpenAPI compiler, semantic diff, sync gate.

## How it works

- **Agent**: reads source and call chain, decides which DTO fields each endpoint needs (`required` / `nullable` / excluded), discovers auth mechanics, designs tests & scenarios, triages failures, asks the user when needed.
- **Generic scripts** (`scripts/`): validate artifacts & cross-references, compile analysis JSON to OpenAPI 3.0, diff OpenAPI contracts, manage first/incremental sync state and confirmation gates. No project-specific constants.
- **Existing Apifox skills** (optional): CLI details and resource write rules stay in official `apifox-*` skills; `references/apifox-cli-map.md` is a fallback map.

## Install

Copy/clone this folder into your agent's skills directory, e.g.:

```bash
git clone <this repo> ~/.agents/skills/apifox-source-pipeline
# Windows: C:\Users\<you>\.agents\skills\apifox-source-pipeline
```

Requirements: Node.js ≥ 18, Apifox CLI logged in (`apifox --version`), Git (optional but recommended). Optional: official `apifox-*` skills in the same skills directory.

Run offline self-tests (fixture validation, OpenAPI build/diff, validator edge cases, and sync flows against a mock CLI; no network/cloud access):

```bash
cd ~/.agents/skills/apifox-source-pipeline
node tests/selftest.mjs
```

## Usage

Simply ask your agent, e.g. “write my project's APIs into Apifox with complex DTO request bodies pruned per endpoint”, “generate tests for the order module including authorization and idempotency”, “add a register → order → query scenario”, or “sync my API changes incrementally to Apifox”. The skill guides the agent through preflight → source/auth analysis → field verdicts → validation/review → sync → tests → scenarios → report, writing all artifacts under `.apifox-agent/`.

Helper scripts:

```bash
node scripts/validate.mjs .apifox-agent
node scripts/build-openapi.mjs .apifox-agent
node scripts/openapi-diff.mjs old.json new.json --json
node scripts/sync-apifox.mjs .apifox-agent --plan-only
node scripts/sync-apifox.mjs .apifox-agent --yes
```

See [README.md](README.md) (Chinese, primary) and `SKILL.md` for the full workflow, references, and schemas.

## License

[MIT](LICENSE) © 2026 Li Ziyang
