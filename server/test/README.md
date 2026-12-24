# Backend Tests (`server/test/`)

Backend unit, integration, and static gatekeeper tests live under `server/test/` and are executed recursively via `npm test` (`scripts/test-suite.mjs`, scanning `server/test/**/*.test.mjs`).

## Directory Structure

### Fixed Root Anchors

These files remain at the `server/test/` root because test runners, boundary tooling, and downstream sync/acceptance scripts reference them at fixed paths:

- `global-setup.mjs` — Global `node --test` setup hook (`--test-global-setup=server/test/global-setup.mjs`).
- `community-ownership.mjs` — Single ownership table for public / LAN / closed-source boundaries.
- `community-boundary.test.mjs` — Boundary gatekeeper suite (`G1`–`G10`).
- `fake-runner.mjs` — Built-in fake Agent runner loaded at a fixed path when `PROMPTCUT_AI_FAKE_RUNNER=1`.

### Support Layers

- `_helpers/` — Shared test kits, fakes, stubs, child scripts, and JSON baselines (`fake-ws-kit.mjs`, `auth-kit.mjs`, `free-ports.mjs`, `fake-asset-service.mjs`, `c10-fake-idb.mjs`, etc.).
- `smoke/` — Standalone manual/integration smoke runners (`*-smoke.mjs`).
- `fixtures/` — Static test fixtures, stub scripts, and fixture self-tests (e.g. `http-proxy-stream.test.mjs`, `remotion-style/`).

### Domain Test Subdirectories

All `*.test.mjs` suites (other than the root anchor `community-boundary.test.mjs` and fixture self-tests) are grouped by domain:

| Directory | Scope |
| --- | --- |
| `agent/` | Agent runtime, CLI runners, skills, cloud-agent tools, vision, perception, voice, STT, and media collection |
| `asset/` | Asset service, asset store, blob store, media tiers/hashing/serving, quotas, and recovery storage |
| `auth/` | Authentication, accounts, credentials, encrypted config, OAuth callbacks, and join verification |
| `bakery/` | Frame bakery, export pipeline, audio mixing/muxing, capture, cuts, filters, and frame cache |
| `cards/` | Built-in and user cards, card sync/cache/locks, style snapshots, and card authoring rules |
| `docservice/` | Document service, real-time sync operations, project snapshots, HTTP/WS transports, and session links |
| `lan/` | LAN discovery, LAN sharing, shared-project routing/boundaries, and probe coordination |
| `mcp/` | MCP server/bridge, tool schemas, call IDs, skill-MCP integration, and runner MCP permissions |
| `online/` | Online-mode build/API gates, IndexedDB L2 cache, stage/cost planning, and invites |
| `policy/` | Static gatekeepers and infrastructure invariants (syntax, dependency direction, user-dir scrubbing, ports, process hygiene) |
| `render/` | Distributed render nodes, prerender queues, stream scheduling, artifact transfer, and playhead/ready state |

## Naming Conventions for New Tests

- Place new backend test suites in the matching domain subdirectory (`server/test/<domain>/<feature>.test.mjs`).
- Name files after the **feature or invariant being tested** (for example `render/playhead-keepalive.test.mjs` or `auth/oauth-callback.test.mjs`).
- Avoid historical milestone or ticket prefixes such as `c10-*`, `c65-*`, `c66-*`, `m6c-*`, `m7-*`, `ht-*`, `sp-*`, or `accept-018-*` for new files.
- Put reusable test helpers, fakes, and baselines in `_helpers/` instead of at the `server/test/` root.
- If a test intentionally imports from `scripts/`, register its repository-relative path in `ALLOWED_SCRIPT_IMPORTERS` inside `server/test/policy/bakery-deps.test.mjs`.

## Running Tests

```bash
# Full suite (backend + frontend)
npm test

# Single domain or file
node scripts/test-suite.mjs 'server/test/bakery/*.test.mjs'
node scripts/test-suite.mjs server/test/policy/bakery-deps.test.mjs
```
