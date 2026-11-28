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

## Web, Client & Multiplayer Contracts (Stage 9)

| ID | Critical | Status | Rules Version | Evidence | Known Limitations |
|---|---|---|---|---|---|
| `WEB-TRANSPORT` | Yes | `tested` | `1.0.0` | `test/stage9-client-server-web.test.ts` — identical canonical outcomes on Tic-Tac-Toe & Sealed Auction across `LocalClientTransport`, `GatewayClientTransport`, and live `WebSocketClientTransport` | Web Worker transport not yet bundled |
| `WEB-LOBBY` | No | `tested` | `1.0.0` | `test/stage9-client-server-web.test.ts` — `MatchServer` public/private lobbies, invite codes, ready states, bot seats, spectator joins, and HTTP Lobby API across multiple games with zero game-specific lobby code | Social/account/ranking systems intentionally out of scope |
| `WEB-INSPECTOR` | No | `tested` | `1.0.0` | `test/stage9-client-server-web.test.ts` + `src/web/studio.ts` — schema-driven `DOMInspectorController` plays Tic-Tac-Toe and Sealed Auction from scratch via `GameClient` | None |
| `WEB-RULES` | Yes | `tested` | `1.0.0` | `test/stage9-client-server-web.test.ts` — progressive `queryActionChoices`, viewer-safe `expectedRevision` `StaleRevisionError` rejection, idempotent retries, and server-authenticated seat binding | None |
| `WEB-RECOVERY` | Yes | `tested` | `1.0.0` | `test/stage9-client-server-web.test.ts` — disconnect `Active -> Dormant`, WebSocket reconnect cursor resume, offline deadline sweep while `Dormant`, and full server restart recovery via `JsonFileSessionStore` + `JsonFileMatchMetadataStore` | None |
| `WEB-SCENARIO` | No | `tested` | `1.0.0` | `test/stage9-client-server-web.test.ts` — `Scenario.fromActions` / `Scenario.fromSnapshot` / `ScenarioRegistry` direct launch, read-only `ReplayClientTransport` step scrubbing, and isolated `SimulationBranchTransport` | None |
| `WEB-RENDER` | No | `tested` | `1.0.0` | `test/stage9-client-server-web.test.ts` — `DOMInspectorController` and `SvgRendererController` drive Tic-Tac-Toe & Sealed Auction over the exact same `GameClient` contract with zero rules logic in renderers | PixiJS/Three.js renderers optional future consumers |
| `WEB-AUTHOR` | No | `implemented` | `1.0.0` | Public `ludic/client`, `ludic/server`, `ludic/server/ws`, `ludic/web` API docs (`docs/site/index.html`), `docs/GUIDE.md`, and `scripts/dev-studio.ts` (`bun run dev:studio`) | Independent external-authoring trial pending |
| `WEB-PRIVATE` | Yes | `tested` | `1.0.0` | `test/stage9-client-server-web.test.ts` — inspects RAW WebSocket wire frames sent to opponents and spectators during Sealed Auction bidding and Love Letter hidden hands; zero unauthorized private state leaks | Timing side-channel auditing is host-dependent |
