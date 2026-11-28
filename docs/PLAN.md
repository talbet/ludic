# Ludic — Staged Implementation Plan

This plan translates [game-engine-manifesto-implementation.md](../game-engine-manifesto-implementation.md) into concrete, verifiable delivery stages.

## Architectural Decisions

- **Effect TS v4 (`effect@^4.1`)**: Uses Effect v4 `Context.Service`, `Layer`, `Schema`, `Schema.TaggedError`, `Schema.toJsonSchemaDocument`, `Match.tagsExhaustive`, `Ref`, and `PubSub`.
- **JS-Engine Agnostic**: Core modules (`core`, `flow`, `actions`, `probability`, `simulation`, `devtools` protocol, and `examples`) use pure standard ECMAScript + `effect` with zero Bun-specific or Node-specific APIs. Only the interactive CLI entrypoint (`src/devtools/cli.ts`, `src/devtools/play.ts`) uses standard `node:readline/promises` / `node:process`, which run identically in Bun and Node.
- **Single Package with Subpath Exports**: Follows manifesto §13 ("start with fewer physical packages until APIs stabilise") with clean subpath exports (`ludic`, `ludic/core`, `ludic/flow`, `ludic/actions`, `ludic/probability`, `ludic/simulation`, `ludic/devtools`, `ludic/devtools/cli`, `ludic/examples/*`).
- **Dual-Runtime Verification**: Every stage runs the full test suite under both **Bun** (`bun test`) and **Node.js** (`node --test` against compiled ESM output) plus strict TypeScript checking (`tsc --noEmit` and `tsc -p tsconfig.build.json`).
- **Sol-Loop Verification**: Each milestone is reviewed through `sol-loop` before handoff.

---

## Stage 1 — Kernel, Flow, Actions, Replay & Inspector (Implemented in this milestone)

**Reference game:** Tic-tac-toe (`ludic/examples/tic-tac-toe`)

### Deliverables
1. **Serializable Continuation Kernel (`src/core/`)**:
   - JSON-serializable `Snapshot<S>` containing `gameId`, `gameVersion`, `revision`, `logicalTime`, `status`, `world`, `frames`, `pending` (`DecisionWindow[]`), `queue` (`ScheduledEvent[]`), `randomState`, and `nextEventSeq`.
   - Pure step interpreter with exhaustive `Match.tagsExhaustive` instruction dispatch and explicit execution budget enforcement (`ExecutionBudgetExceededError`).
   - Authoritative `Session` service/handle built on Effect `Ref` + `PubSub` with command idempotency (`command.id`), strict `windowId` validation, atomic commit, snapshot export/import, and event streaming.
   - Deterministic `replay()` from `ReplayLog` (initial snapshot + commands + chance records).
   - Typed errors via `Schema.TaggedError` leaving state unchanged on every invalid input.
2. **Inspectable Flow IR (`src/flow/`)**:
   - Data-first flow combinators (`sequence`, `branch`, `until`, `repeat`, `decision`, `chance`, `transition`, `complete`) compiled into a flat, validated `FlowProgram` keyed by stable instruction IDs. No closures or suspended generators in game state.
3. **Inspectable Actions & Progressive Selections (`src/actions/`)**:
   - `ActionSpec` with Effect `Schema` validation, JSON Schema export (`Schema.toJsonSchemaDocument`), rulebook source traceability (`RuleSource`), progressive dependent selection queries (`querySelectionStep`), and bounded legal-action enumeration (`discoverLegalPayloads`).
4. **Universal Inspector & Playable CLI (`src/devtools/`)**:
   - Headless `InspectorSession` protocol: inspect IR/summary, view state, inspect open decision windows, query legal actions and progressive choices, view action JSON Schemas, submit commands, export/import snapshots, and verify replay.
   - Interactive terminal CLI (`play:ttt`, `play:cant-stop`) driven purely by the generic inspector protocol with zero game-specific UI code.
5. **Reference Game & Starter Docs (`src/examples/tic-tac-toe.ts`, `docs/`)**:
   - Complete Tic-tac-toe using declarative flow, progressive `(row, col)` selections, win/draw transitions, and rulebook source annotations.
   - Starter human + LLM-readable docs (`docs/GUIDE.md`, `docs/llms.txt`).

### Verification Criteria
- Full game play through to X win, O win, and draw.
- Snapshot round-trip (`JSON.stringify` -> `JSON.parse` -> `deserializeSnapshot`) at every blocking decision boundary produces identical future trajectories.
- Duplicate commands return idempotent acknowledgements; illegal/stale/unauthorized commands fail with typed errors and leave state unchanged.
- Replay from `ReplayLog` matches final snapshot and event sequence byte-for-byte.
- Execution budget exhaustion raises `ExecutionBudgetExceededError` cleanly.

---

## Stage 2 — Chance, Distributions, Rollouts & Expected-Value Analysis (Implemented in this milestone)

**Reference game:** Can't Stop (`ludic/examples/cant-stop`)

### Deliverables
1. **Explicit Probability & `ChanceService` (`src/probability/`)**:
   - Deterministic 32-bit PRNG (`SplitMix32`) stored directly in `Snapshot.randomState` with `forkPrng` for independent rollout streams.
   - Inspectable `Distribution` constructors: `uniformInt`, `dice`, `bernoulli`, `categorical`, `product`, with Effect `Schema` validation and exact finite enumeration (`enumerate`).
   - `ChanceService` (`Context.Service`) with replaceable Effect `Layer`s: `ChanceService.seeded`, `ChanceService.fixed`, `ChanceService.replay`, and `ChanceService.live`.
2. **Isolated Simulation & EV Analysis (`src/simulation/`)**:
   - `AgentPolicy` protocol (uniform interface for random, heuristic, and future LLM/search agents).
   - `runRollouts`: isolated Monte Carlo simulation from any snapshot with independent per-rollout seeds (never mutating the source snapshot), returning win rates, mean utility, variance, standard error, 95% confidence interval, sample count, and explicit assumptions.
   - `evaluateChanceBranches`: exact probability-weighted expectation over finite `Distribution` branches (e.g., exact bust probability & expected column progress for Can't Stop's 1,296 `4d6` outcomes!).
   - `compareActions`: paired-sample comparison of candidate actions from a decision point (e.g., `rollAgain` vs `stop` in Can't Stop) with shared seeds for variance reduction and explicit uncertainty reporting.
3. **Reference Game (`src/examples/cant-stop.ts`)**:
   - Faithful Can't Stop: columns 2–12 with standard heights (3, 5, 7, 9, 11, 13, 11, 9, 7, 5, 3), first to claim 3 columns wins, explicit `4d6` `Chance` instruction, legal dice-pairing discovery (including 3-runner cap and single-column pairing rules), automatic bust resolution, and push-your-luck `rollAgain` / `stop` repeated decision loop.
   - Inspector CLI integration (`ev` and `rollout` commands work generically on any game!).

### Verification Criteria
- Exact `4d6` enumeration yields 1,296 outcomes with probabilities summing to 1 and matches theoretical Can't Stop bust probabilities (e.g., 0% bust with <3 active runners on open columns; exact known bust rate when locked to 3 runners like `[2, 3, 12]`).
- Seeded runs are 100% deterministic across Bun and Node; live runs replay identically via `ChanceService.replay`.
- Fixed-dice test fixtures deterministically exercise: normal pairing, single-column split when 2 runners active, bust clearing temporary progress while preserving permanent progress, claiming a column clearing opponents' markers, and winning on 3rd claimed column.
- Rollout simulations never mutate the base snapshot and report consistent statistics under fixed seeds.

---

## Stage 3 — Information Boundaries & Hidden State (Implemented in this milestone)
**Reference game:** Love Letter (`ludic/examples/love-letter`)

### Deliverables
1. **Information & Visibility Layer (`src/information/`)**:
   - `Viewer` (`Viewer.player(id)`, `Viewer.public`, `Viewer.privileged`) and `EventVisibility` (`Public`, `Players`, `Privileged` with optional `redactedPayload`).
   - `InformationPolicy<S, Obs>` on `GameDefinition`: `hasHiddenState`, `observeWorld`, `formatObservation`, `projectEvent`, `sanitizeError`.
   - `observeSnapshot`: projects state, pending windows, legal actions, and event logs per viewer — never leaking `world`, `randomState`, `frames`, other players' legal actions, or hidden `ChanceResolved` outcomes.
   - `sanitizeErrorForViewer`: prevents hidden-state or participant leakage through error channels.
   - `ObservingAgentPolicy<Obs>` (`observingRandomPolicy`, `toSimulationPolicy`): observation-only agent protocol.
   - `BeliefSampler<S, Obs>`, `verifyDeterminizationConsistency`, `runBeliefRollouts`, and `compareActionsFromObservation`: information-safe rollouts taking only `PlayerObservation<Obs>`, failing explicitly with `MissingBeliefModelError` if no belief model is supplied and `InconsistentBeliefError` if a sampled world contradicts the viewer's observation.
2. **Permutation Chance Distribution (`src/probability/`)**:
   - `Distribution.permutation` for unbiased Fisher-Yates shuffling with exact multiset schema validation and bounded enumeration, plus `ChanceHandlerSpec.chanceEventVisibility` to redact secret shuffles/draws from player and public logs while keeping replay deterministic.
3. **Reference Game & Inspector Views (`src/examples/love-letter.ts`, `src/devtools/`)**:
   - Complete 16-card Love Letter (Guard, Priest, Baron, Handmaid, Prince, King, Countess, Princess, burned card, 2p face-up removal, asymmetric Priest/Baron/King knowledge, showdown tiebreakers) plus `loveLetterBeliefSampler` and `loveLetterHeuristicPolicy`.
   - Universal Inspector `observe(viewer)`, `eventsFor(viewer)`, `evaluateActionsFromObservation`, `runBeliefRollouts`, and CLI `view <privileged|public|playerId|auto>` perspective switching (`bun run play:love-letter`).

### Verification Criteria
- Player/Public observations never contain deck order, burned card, opponents' hands, `randomState`, or off-turn legal actions.
- Asymmetric Priest/Baron/King events reveal secrets only to authorized participants and redact them for others.
- Error sanitization strips hidden window IDs and participant lists for non-privileged viewers.
- Information-safe belief rollouts produce bit-for-bit identical output across two worlds differing only in hidden state unavailable to the viewer, reject missing belief models (`MissingBeliefModelError`), and reject inconsistent determinizations (`InconsistentBeliefError`).
- Full Love Letter games replay identically via `replayGame` across Bun and Node.js.

## Stage 4 — Collective & Simultaneous Decisions (Implemented in this milestone)
**Reference games:** Modern Art (`ludic/examples/modern-art`), Wonder Draft (`ludic/examples/wonder-draft`)

### Deliverables
1. **Collective & Simultaneous Decision Windows (`src/core/`, `src/flow/`)**:
   - Extended `DecisionWindow` & `DecisionSpec` with `mode` (`single | simultaneous | race`), `visibility` (`public | private`), `revisionPolicy` (`locked | editable | withdrawable`), `completion` (`All | Quorum | FirstValid | DeadlineOnly`), `deadlineAtMs`, `timeoutPolicy` (`Pass | DefaultAction`), and `resolveJoint`.
   - Added `Flow.simultaneous(id, specId)` and `Flow.race(id, specId)` with `defineGame` cross-validation of mode & timeout action references.
   - Added `withdrawSubmission` and `triggerDeadline` in the pure kernel and atomic, idempotent `session.withdraw` / `session.triggerDeadline` with full `ReplayLog` (`Deadline`, `Withdraw`) deterministic replay.
   - Redacted private simultaneous `window.submissions` and `nextSubmissionOrder` in `observeSnapshot` and omitted other players' private `DecisionSubmitted` / `SubmissionWithdrawn` events.
2. **Composable Auction & Conflict Helpers (`src/decisions/`)**:
   - `TieBreak` (`firstSubmitted`, `seatOrder`, `noWinnerOnTie`, `custom`), `Auction.resolveHighestBid` (first-price & second-price/Vickrey with reserve & floor), `Auction.bidsFromSubmissions`, and `Conflict.resolveExclusiveClaims`.
3. **Reference Games & Inspector/CLI (`src/examples/modern-art.ts`, `src/examples/wonder-draft.ts`, `src/devtools/`)**:
   - Modern Art–style multi-format auction gallery composing sealed first-price, sealed second-price, English ascending, and Dutch descending `race` auctions in one game (`bun run play:modern-art`).
   - 7 Wonders–style 3-player simultaneous private drafting with editable/withdrawable picks, deadlines, hand rotation, and Civic/Science/Military/Gold scoring (`bun run play:wonder-draft`).
   - Inspector & CLI `withdraw` and `deadline [ms]` commands plus simultaneous `view auto` participant stepping.

### Verification Criteria
- Sealed bids remain strictly invisible to other players and public viewers (in both observations and event logs) until joint resolution.
- Editable revisions overwrite prior submissions before close; withdrawable submissions retract cleanly; locked submissions reject re-submission (`SubmissionLockedError`).
- Authoritative `triggerDeadline` rejects premature calls (`DeadlineNotReachedError`), fills missing choices per `timeoutPolicy`, prevents double resolution against concurrent late `submit` calls, and replays identically.
- First-price, second-price, English ascending, Dutch descending race, tie-breaking, and simultaneous 5-round Wonder Draft games complete cleanly with exact replay and mid-window snapshot round-trip equivalence across Bun and Node.js.

## Stage 5 — Automated Resolution, Triggers, Nested Simulation & Local API Docs (Implemented in this milestone)
**Reference games:** RoboRally Factory Arena (`ludic/examples/roborally`), Critter Clash Auto Battler (`ludic/examples/auto-battler`)

### Deliverables
1. **Deterministic Event & Trigger Queue (`src/events/`)**:
   - `resolveTriggerQueue` with `(virtualTime ASC, priority DESC, fifo/ruleId)` ordering, `Replacement` (`keep`, `cancel`, `replace`) with `maxReplacementDepth` guard, primary `EventHandler`s, reactive `TriggerRule`s, `"sequential"` and `"snapshot"` simultaneous semantics, and explicit `maxEvents` budget guards (`TriggerBudgetExceededError` or explicit `stalemate`).
   - Static mechanic dependency graph (`buildDependencyGraph`, `formatDependencyGraphMermaid`, `formatDependencyGraphText`) indexing producers, handlers, replacements, and triggers into synergy hypotheses and potential cycles, exposed directly on `GameManifest` and `projectGameSummary`.
2. **Nested Simulation (`Flow.simulate`, `SimulationSpec`)**:
   - First-class `Flow.simulate(id, simulationId)` instruction running standalone `GameDefinition` child games in complete isolation with deterministic replay-recorded seed derivation, optional child policy execution, bounded steps/decisions (`NestedSimulationError`), and explicit `extractResult`/`applyResult` parent mapping.
3. **Reference Games (`src/examples/roborally.ts`, `src/examples/auto-battler.ts`)**:
   - RoboRally Factory Arena: secret simultaneous 3-register programming, priority execution, push chains, conveyors, gears, factory laser + `ShieldAbsorbReplacement`, pit hazards, and flag checkpoints (`bun run play:roborally`).
   - Critter Clash Auto Battler: standalone `AutoBattlerCombatGame` (snapshot clashes, Melon Armor replacement, Cricket/Horse/SoulCollector/Hedgehog trigger chains) nested inside persistent shop/season `AutoBattlerGame` via `Flow.simulate` (`bun run play:auto-battler`).
4. **Local Static API Documentation Site (`src/devtools/docs-site.ts`, `scripts/generate-docs.ts`)**:
   - `bun run docs:generate` builds a zero-dependency, offline-openable, searchable HTML documentation site (`docs/site/index.html`) extracting TypeScript signatures/JSDoc from all compiled module declarations, live `inspectGame()` manifests & dependency graphs for all reference games, `api-manifest.json`, and rendered guides.

## Stage 6 — Complex Flow, Persistence & Multiplayer (Implemented in this milestone)
**Reference games:** Fantasy Skirmish (`ludic/examples/fantasy-skirmish`), Fantasy Racing Manager (`ludic/examples/fantasy-racing`)

### Deliverables
1. **Complex Flow & Virtual Clock (`src/flow/`, `src/core/`)**:
   - `Flow.tick(id, amount)` advancing `Snapshot.virtualTime` independently of `logicalTime` and wall-clock deadlines.
   - `Flow.interrupt(id, { predicateId?, specId, cancelledPredicateId, body, onCancel? })` opening guarded reaction windows (with optional deadlines/timeouts) that either cancel into `onCancel` or proceed to `body`, fully serializable mid-interrupt.
   - `Flow.parallel(id, { branches, mergeId })` executing independent sub-flows concurrently from a cloned base world, tagging open branch windows (`parallelBranchId`), sharing parent execution budgets, routing submissions/withdrawals/deadlines/legal-action queries to each branch's isolated world, and joining via explicit `MergePolicySpec` (`MergePolicy.disjointFields`, `MergePolicy.byBranchOrder`, `MergePolicy.custom`, failing cleanly with `ParallelMergeConflictError` on conflict).
2. **Durable Persistence (`src/persistence/index.ts`, `src/persistence/fs.ts`)**:
   - `SessionStore` Effect `Context.Service` (`SessionStore.memory`, `makeMemorySessionStore`, and atomic temp-file + rename `makeJsonFileSessionStore` in `ludic/persistence/fs`).
   - Persist-before-publish `createPersistentSession` with optimistic `storageRevision` concurrency control (`PersistenceError`), full restart recovery (`recoverPersistentSession`, preserving persisted command idempotency acknowledgements), and timeline branching (`forkPersistentSession`).
3. **Transport-Agnostic Multiplayer Adapter (`src/multiplayer/index.ts`)**:
   - Typed JSON wire protocol (`ClientMessageSchema`, `ServerMessageSchema`), pluggable `MultiplayerAuthenticator` (`tokenAuthenticator`), non-spoofable player identity, `createMultiplayerGateway` (viewer-projected `SnapshotSync`, leak-free `EventsBatch` fan-out, cursor-based `sinceEventSeq` catchup/reconnect, sanitized `ErrorReply`, host-authorized `TriggerDeadline`, progressive `QueryActionChoices`), and JSON-wire `createLocalTransportHub`.
4. **Reference Games (`src/examples/fantasy-skirmish.ts`, `src/examples/fantasy-racing.ts`)**:
   - Fantasy Skirmish: 2-player tactical duel with `Flow.interrupt` reactions (`parry`, `counterspell`, timed `passReaction`), `onCancel` ripostes/drains, and mid-interrupt snapshot recovery (`bun run play:skirmish`).
   - Fantasy Racing Manager: Manifesto §6 hybrid composing private sealed recruitment auctions (`Flow.simultaneous`), concurrent training & pari-mutuel betting (`Flow.parallel` + custom `MergePolicy`), and virtual-time automated races (`Flow.simulate` + `Flow.tick`) (`bun run play:racing`).

### Verification Criteria
- `Flow.tick` updates `Snapshot.virtualTime` deterministically without mutating wall-clock deadlines; `Flow.parallel` takes `max` virtual time across concurrent branches.
- `Flow.interrupt` skips reaction windows when guard is false, cancels into `onCancel` on Parry/Counterspell, proceeds to `body` on pass or deadline timeout, and recovers cleanly from mid-interrupt JSON snapshots.
- `Flow.parallel` merges disjoint fields, fails atomically with `ParallelMergeConflictError` on overlapping writes, supports interleaved multi-branch commands/withdrawals/deadlines/snapshot round-trips, enforces shared execution budgets, and replays identically.
- `createPersistentSession` leaves state & event streams unchanged when `SessionStore.save` fails, enforces optimistic `VersionConflict`, recovers full state + idempotency deduplication across restarts (both memory and atomic disk JSON files), and supports independent `forkPersistentSession` timelines.
- `createMultiplayerGateway` & `createLocalTransportHub` reject unauthenticated tokens, prevent player impersonation, isolate hidden state & private submissions across clients, deliver zero wire frames to uninvolved viewers during private submissions, support disconnect/reconnect cursor catchup, and sanitize errors over JSON wire frames.

## Stage 7 — Generalisation & Rulebook-to-Prototype Benchmark (Implemented in this milestone)
**Reference scenarios:** Independently maintained held-out rulebooks (`docs/benchmarks/`)

### Deliverables
1. **Stable Versioned IR, Compact LLM DSL & Primitive Catalog (`src/ir/index.ts`, `ludic/ir`)**:
   - Schema-validated `GameIR` (`GAME_IR_SCHEMA_VERSION = "1.0.0"`, `GameIRSchema`, `extractGameIR`, `decodeGameIR`) capturing world JSON Schema, capabilities, flow program, actions, decisions, distributions, chance handlers, simulations, merges, typed dependency graph, and rulebook citations.
   - Token-efficient human/LLM DSL projection (`projectGameDsl`) with optional rule citations and automatic non-privileged redaction of privileged and private-context ticks.
   - Machine-readable `PRIMITIVE_CATALOG` (`PrimitiveCatalogSchema`) and `renderLlmsFullText` generating `docs/llms-full.txt` and `docs/site/primitive-catalog.json`.
2. **Provider-Neutral Playing-Agent Tool Surface (`src/agents/index.ts`, `ludic/agents`)**:
   - `AGENT_TOOL_DEFINITIONS` (Draft 2020-12 JSON Schemas for LLM tool-calling adapters) and `createAgentToolbox` exposing 8 unified tools: `observe`, `legalActions`, `actionChoices`, `inspect`, `explainRule`, `simulate`, `compare`, and `commit`.
   - Enforces frozen viewer identity, detached observations, strict runtime input validation, host-controlled simulation work caps, viewer-safe commit acknowledgements (no raw `Snapshot` leakage), sanitized errors, and `MissingBeliefModelError` whenever hidden state, restricted event history, or private execution contexts exist without a `BeliefSampler`.
3. **Automated Rulebook-to-Prototype Evaluation Harness (`src/benchmark/index.ts`, `ludic/benchmark`)**:
   - Structured `RulebookSpec` (`RuleRequirement`, `AmbiguityRecord`, `ConformanceFixture`) plus `evaluatePrototype`, `runBenchmarkSuite`, and `formatBenchmarkReport`.
   - Automatically verifies IR schema validity, rule traceability coverage, independent rulebook fixtures (requiring every required rulebook requirement to be exercised by passing fixtures), complete simulated playthroughs, mid-game snapshot round-trip equivalence, deterministic replay, error & idempotency safety, structural information-boundary & private-window toolbox isolation, and inspector/agent-toolbox interoperability.
4. **Held-Out Benchmark Runner & Updated Docs (`scripts/run-benchmark.ts`, `docs/benchmarks/`)**:
   - Standalone held-out rulebook specifications withheld from released LLM docs (`docs/llms-full.txt` and `docs/site/`), plus an external candidate CLI runner (`bun run benchmark -- --rulebook <key> --candidate <module-path> [--export <name>]`).

### Verification Criteria
- `extractGameIR` and `decodeGameIR` round-trip cleanly across all reference games and reject malformed, cyclic, dangling, or mismatched-version IR documents.
- `createAgentToolbox` enforces viewer boundaries, detached outputs, input validation, and work limits across all 8 tools, never leaks raw snapshots or hidden state, and runs belief-sampled `simulate` / `compare` safely on hidden-information games.
- `evaluatePrototype` passes with 100/100 score and 100% rulebook/fixture coverage on conforming prototypes and core reference games, while reliably flagging broken fixtures, zero/partial fixture sets, unverified private-window probes, or uncovered requirements.
- `bun run test`, `bun run benchmark`, `bun run docs:generate`, and CLI smoke checks pass identically under Bun and Node.js ESM.

---

## Stage 8 — Verification Suite, Acceptance Contracts, Oracles & Mutation Testing (Implemented)

### Deliverables
1. **Acceptance Contract Ledger & Scorecard (`src/verification/index.ts`, `docs/ACCEPTANCE.md`)**:
   - 22 stable contracts (`VISION-HEADLESS`..`VISION-RULEBOOK` and `WEB-TRANSPORT`..`WEB-PRIVATE`) with non-offsetting critical gates (`evaluateAcceptanceScorecard`, `formatAcceptanceMarkdown`).
2. **Verification Harness (`ludic/verification`)**:
   - Lossless canonical serializer (`canonicalJsonString`), deterministic seeded property runner with shrinking (`runPropertyCheck`), exhaustive finite BFS explorer (`exploreFiniteGameGraph`), independent differential oracles (`solveTicTacToeMinimax`, `independentVickreyOracle`, `independentCallMarketOracle`), observational-equivalence privacy auditor (`auditObservationalEquivalence`), and baseline-verified domain mutation suite (`runMutationChecks`).
3. **Dual-Runtime Verification Suite & Performance Baselines (`test/stage8-verification-oracles-properties.test.ts`, `scripts/bench-perf.ts`)**:
   - Exhaustive 5,478-state Tic-Tac-Toe verification, metamorphic checks (player renaming, arrival-order permutation, persistence substitution, human-vs-agent equivalence), fault injection, cross-game composition, and domain mutation kills.

---

## Stage 9 — Framework-Neutral GameClient, Durable MatchServer, Live WebSocket & Dual-Renderer Web Studio (Implemented)

### Deliverables
1. **Framework-Neutral Client Protocol & Scenarios (`src/client/index.ts`, `ludic/client`)**:
   - `GameClient` (`createGameClient` / `GameClient.make`) with explicit `ClientCapabilities`, reactive subscription, viewer-safe `expectedRevision` checks, `queryActionChoices`, and 5 pluggable transports: `LocalClientTransport`, `GatewayClientTransport`, `WebSocketClientTransport`, read-only `ReplayClientTransport`, and isolated `SimulationBranchTransport`.
   - Declarative `Scenario` fixtures (`Scenario.make`, `Scenario.fromSnapshot`, `Scenario.fromActions`, `createScenarioRegistry`).
2. **Durable MatchServer & Live WebSocket Adapter (`src/server/index.ts`, `src/server/ws.ts`)**:
   - `MatchServer` (`createMatchServer` / `GameApplication.make`) managing `Lobby -> Active -> Dormant -> Completed -> Archived` lifecycle, public/private lobbies with invite codes, bot seats running strictly on `observeSnapshot`, spectator joins, offline deadline sweeping (`sweepDeadlines`), and full server-restart recovery via `makeJsonFileSessionStore` + `makeJsonFileMatchMetadataStore`.
   - `startLudicServer` (`ludic/server/ws`) providing HTTP Lobby/Studio APIs and first-frame authenticated WebSocket rooms (`/ws`) over `MultiplayerGateway`.
3. **Dual Zero-Rules Renderers & Web Studio (`src/web/studio.ts`, `scripts/dev-studio.ts`)**:
   - `createDomInspectorController` (generic schema-driven DOM Inspector) and `createSvgRendererController` (interactive SVG board/auction renderer) both driving the exact same `GameClient` protocol with zero rules logic, plus `bun run dev:studio`.

### Verification Criteria (`test/stage9-client-server-web.test.ts`)
- Identical canonical outcomes across Local, Gateway, and live WebSocket transports on both Tic-Tac-Toe and Sealed-Bid Auction (`WEB-TRANSPORT`).
- Generic public/private lobbies, invite codes, ready states, bot seats, spectators, HTTP endpoints, and cross-match token isolation (`WEB-LOBBY`).
- Progressive `queryActionChoices`, viewer-safe `expectedRevision` `StaleRevisionError` rejection, idempotent retries, and spectator submission enforcement (`WEB-RULES`).
- Disconnect to `Dormant`, full server restart recovery from disk, offline deadline firing while `Dormant`, reconnect, and archiving (`WEB-RECOVERY`).
- Direct scenario loading, read-only replay scrubbing, and isolated simulation branching (`WEB-SCENARIO`).
- Dual renderers (`DOMInspectorController` + `SvgRendererController`) driving games through one `GameClient` protocol (`WEB-RENDER`, `WEB-INSPECTOR`).
- Raw WebSocket wire-frame privacy inspection confirming zero leaked sealed bids or hidden hands to opponents or spectators (`WEB-PRIVATE`).
