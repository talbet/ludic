# Ludic Acceptance Contract Ledger

Tracks the 22 stable acceptance contracts from the Verification, Frontend and Multiplayer specification. Critical correctness and information-security failures cannot be offset by aggregate scores (`evaluateAcceptanceScorecard` in `ludic/verification`).

## Vision Contracts (Core Engine & Verification — Stages 1–8)

| ID | Critical | Status | Rules Version | Evidence | Known Limitations |
|---|---|---|---|---|---|
| `VISION-HEADLESS` | Yes | `tested` | `1.0.0` | `test/stage1-kernel.test.ts`..`test/stage8-verification-oracles-properties.test.ts` (Bun + Node.js ESM) | None |
| `VISION-EFFECT` | No | `tested` | `1.0.0` | `ChanceService`, `SessionStore` layers; `scripts/bench-perf.ts` baselines | Hot-path profiling ongoing |
| `VISION-DECISION` | No | `tested` | `1.0.0` | `Flow.{decision,simultaneous,race,interrupt,parallel,simulate}` across 11 reference games | None |
| `VISION-TYPES` | No | `tested` | `1.0.0` | Strict `tsc --noEmit` + `tsc -p tsconfig.build.json` across all reference games | None |
| `VISION-INSPECT` | No | `tested` | `1.0.0` | `inspectGame`, `extractGameIR`, `projectGameDsl`, `queryActionChoices`, `PRIMITIVE_CATALOG` | Custom TS closures declare metadata rather than portable AST |
| `VISION-DETERMINISM` | Yes | `tested` | `1.0.0` | Exhaustive 5,478-state Tic-Tac-Toe BFS, property runner, exact replay across Bun & Node.js | None |
| `VISION-BRANCH` | Yes | `tested` | `1.0.0` | `runRollouts`, `compareActions`, `Flow.parallel`, `Flow.simulate`, `forkPersistentSession` | None |
| `VISION-PRIVATE` | Yes | `tested` | `1.0.0` | `auditObservationalEquivalence`, `AgentToolbox` static belief guards, `MultiplayerGateway` wire redaction | Timing side-channel auditing is host-dependent |
| `VISION-DURABLE` | Yes | `tested` | `1.0.0` | `createPersistentSession`, `recoverPersistentSession`, atomic `JsonFileSessionStore`, crash/offline-deadline fault injection | Schema migration tooling for breaking version upgrades is manual |
| `VISION-COMPOSE` | No | `tested` | `1.0.0` | Cross-game `Auction`/`TieBreak` + `Flow.interrupt` composition tests (`test/stage8-verification-oracles-properties.test.ts`) | None |
| `VISION-AGENTS` | No | `tested` | `1.0.0` | `createAgentToolbox` 8-tool surface, human-vs-agent metamorphic equivalence (`test/stage7-*`, `test/stage8-*`) | Conventional MCTS/ISMCTS search agents not yet bundled |
| `VISION-DOCS` | No | `implemented` | `1.0.0` | Offline API site (`docs/site/index.html`), `docs/GUIDE.md`, `docs/llms.txt`, `docs/llms-full.txt` | Independent blind coding-agent authoring trial pending |
| `VISION-RULEBOOK` | No | `implemented` | `1.0.0` | `evaluatePrototype`, standalone held-out specs (`docs/benchmarks/`), `--candidate` CLI runner | Independent blind rulebook-to-prototype trial pending |

## Web, Client & Multiplayer Contracts (Stage 9 — In Progress)

| ID | Critical | Status | Rules Version | Evidence | Known Limitations |
|---|---|---|---|---|---|
| `WEB-TRANSPORT` | Yes | `unassessed` | `unassigned` | Scheduled for Stage 9 (`ludic/client` + `ludic/server`) | Pending Stage 9 implementation |
| `WEB-LOBBY` | No | `unassessed` | `unassigned` | Scheduled for Stage 9 (`LobbyManager` / `MatchServer`) | Pending Stage 9 implementation |
| `WEB-INSPECTOR` | No | `unassessed` | `unassigned` | Scheduled for Stage 9 (Web Studio DOM Inspector) | Pending Stage 9 implementation |
| `WEB-RULES` | Yes | `unassessed` | `unassigned` | Scheduled for Stage 9 (`GameClient` progressive constraints + authoritative server) | Pending Stage 9 implementation |
| `WEB-RECOVERY` | Yes | `unassessed` | `unassigned` | Scheduled for Stage 9 (WebSocket reconnect + server restart recovery) | Pending Stage 9 implementation |
| `WEB-SCENARIO` | No | `unassessed` | `unassigned` | Scheduled for Stage 9 (`Scenario` registry + direct fixture loader) | Pending Stage 9 implementation |
| `WEB-RENDER` | No | `unassessed` | `unassigned` | Scheduled for Stage 9 (DOM Inspector + SVG Renderer on one client protocol) | Pending Stage 9 implementation |
| `WEB-AUTHOR` | No | `unassessed` | `unassigned` | Scheduled for Stage 9 (public client/web docs & examples) | Pending Stage 9 implementation |
| `WEB-PRIVATE` | Yes | `unassessed` | `unassigned` | Scheduled for Stage 9 (live WebSocket wire-frame privacy audit) | Pending Stage 9 implementation |
