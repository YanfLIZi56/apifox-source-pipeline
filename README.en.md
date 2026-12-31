# apifox-source-pipeline

An agent skill that turns source code into precise, field-level Apifox API documentation, tests, and multi-step scenarios.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[中文](README.md) | English

## What it does

AI coding agents (OpenCode, Claude Code, Codex-compatible agents that load `SKILL.md`) read your codebase, reason about APIs, and produce:

- **Field-level API docs in Apifox**: request bodies are analyzed **per operation** — only fields actually used by that endpoint are included, with type, `required`, `nullable`, constraints, examples, and `file:line` evidence. Nested objects are pruned recursively.
- **Token-friendly differential mechanisms**: structurally-similar modules are read via a representative-exemplar + similarity-gate strategy (verify similarity cheaply, never assume it); analysis artifacts support a differential form (per-operation fields inherit model definitions; boilerplate exclusions are declared once via `exclusionDefaults`) — the validator checks the resolved view and the compiled OpenAPI is byte-identical to the absolute form.
- **Layered descriptions**: keep evidence in analysis files and describe consumer-visible behavior in the contract (`SKILL.md`, Phase 2).
- **Source impact**: use relative file references and list extra per-operation `dependencies`. Review all routes in changed files. Missing or ambiguous evidence requires full review. Only `--record` advances the reviewed baseline.
- **Idempotent writes**: use `apply-payloads.mjs` exclusively for cases and scenarios. Keep stable design IDs and per-target registries. A preflight alone performs no writes.
- **Source-verified auth discovery**: no hard-coded `data.access_token` or `Authorization: Bearer`. The agent reads token issuing code (body field / `Set-Cookie` / response header) and the guard code (interceptor, filter, security chain, middleware, FastAPI dependency, Nest guard...) to learn where credentials live and how protected endpoints consume them; an optional positive probe validates the assumption on a test environment.
- **DDL-first required fields**: for MyBatis/generated CRUD code, `NOT NULL` columns without defaults are hard requirements — the DDL is scanned before marking any field optional.
- **Single-endpoint test cases**: business-driven positive / negative / boundary / security (IDOR, privilege escalation) / idempotency / state-transition tests, created and run in Apifox.
- **Multi-step scenarios**: login → extract token to variables → inject credentials per `auth-analysis` → pass ids across steps → cleanup; endpoints whose query params contain characters the CLI fails to URL-encode (e.g. RuoYi's `params[beginXxx]`) can be declared as `customHttp` steps.
- **Incremental doc sync with drift protection**: the first sync imports everything and records `firstSync`; later syncs use Git history + contract diff, print a change report, ask for confirmation, then import only changed operations and delete removed endpoints by id; environment baseUrls and endpoint serverId are auto-aligned after import. **Manual edits are protected**: every incremental sync compares cloud export vs post-sync snapshot vs normalized expectation (six-state classification) — human-modified/conflicting endpoints are skipped and reported (`--force-drift` to override, `--drift-check` for a zero-write full audit, `pendingDrift` prevents silent overwrites after snapshot adoption), interrupted retries classify as already-written and skip re-imports; the confirmation summary always prints project name / branch / cloud endpoint count / snapshot count to catch wrong-target mistakes. The normalization manifest is validated against real cloud by `tests/roundtrip.mjs` (re-run after CLI upgrades); stripped fields are documented, explicit blind spots.
- **Pitfall playbook**: Apifox AI write permissions / AI branches, module-scoped baseUrl `http:///`, empty endpoint serverId, CLI sending unencoded bracket params, Windows console encoding traps, etc.
- **Multi-language guidance**: Spring Boot, FastAPI, NestJS/Express, Go Gin, etc. The agent reads code directly — no fixed scanner.
- **Zero-dependency helper scripts**: artifact validator, OpenAPI compiler, semantic diff, sync gate, and design→payload renderers for test cases & scenarios.

## How it works

- **Agent**: reads source and call chain, decides which DTO fields each endpoint needs (`required` / `nullable` / excluded), discovers auth mechanics, designs tests & scenarios (all judgment lives in `design.json`), triages failures, asks the user when needed.
- **Generic scripts** (`scripts/`): validate artifacts & cross-references, resolve differential analysis into a full view, compile analysis JSON to OpenAPI 3.0, diff OpenAPI contracts, manage first/incremental sync state and confirmation gates, and render design files into Apifox payloads. Renderers make zero write decisions — unknown structures fail loudly with the offending entry printed. No project-specific constants.
- **Existing Apifox skills** (optional): consult `references/apifox-cli.md` for commands, recovery and payload shapes.

Token discipline throughout: read differentially (exemplar first, then targeted scans through a similarity gate), dump large CLI output to disk and grep key lines instead of reloading it into context, keep descriptions to non-obvious facts.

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
node scripts/gen-case-payloads.mjs .apifox-agent        # tests/design.json -> test-case-create payloads
node scripts/gen-scenario-payloads.mjs .apifox-agent     # scenario designs -> test-scenario-update payloads
node scripts/apply-payloads.mjs .apifox-agent --cases --scenarios  # select types; add --yes only after approval
node scripts/source-impact.mjs .apifox-agent            # partial: read tmp/source-focus.json; --record only after review
node tests/benchmark.mjs                               # offline reading and synthetic impact benchmark
node tests/cli-schema.mjs                              # local CLI validation of six payload schemas; remote operations are mocked
```

See [README.md](README.md) (Chinese, primary) and `SKILL.md` for the full workflow, references, and schemas.

## License

[MIT](LICENSE) © 2026 Li Ziyang
