# Ludic Developer Guide (Stages 1–7)

Ludic is an Effect-native (`effect` v4), headless, deterministic TypeScript framework for decision-driven games.

## Mental Model

Every game is composed from explicit, serializable primitives:

1. **State (`world` + `Snapshot<S>`)** — Immutable, schema-validated JSON state including the active continuation stack (`frames`), open decision windows (`pending`), PRNG state (`randomState`), monotonic `revision` / `logicalTime`, and optional simulation `virtualTime`.
2. **Flow (`Flow.*`)** — Declarative control-flow tree (`sequence`, `branch`, `until`, `repeat`, `decision`, `simultaneous`, `race`, `chance`, `transition`, `simulate`, `tick`, `interrupt`, `parallel`, `complete`) compiled into a flat table of stable-ID instructions. Continuations are stored as JSON frames, never suspended JS generators or closures.
3. **Actions (`defineAction`)** — Inspectable player intents with Effect `Schema` parameter validation, automatic Draft 2020-12 JSON Schema export, optional progressive dependent `selections`, rulebook `source` traceability, preconditions (`validate`), and pure deterministic `apply`.
4. **Chance (`Distribution.*` + `ChanceService`)** — Explicit probabilistic nodes backed by replaceable Effect `Layer`s:
   - `ChanceService.seeded` — Deterministic counter-based 32-bit SplitMix PRNG persisted in `Snapshot.randomState`.
   - `ChanceService.fixed(outcomes)` — Fixed schema-validated outcomes for conformance tests.
   - `ChanceService.replay(records)` — Strict replay verification against recorded `ChanceRecord`s.
   - `ChanceService.live` — Live randomness that still emits `ChanceRecord`s for exact replay.
5. **Simulation & Inspection (`runRollouts`, `evaluateChanceBranches`, `compareActions`, `createInspectorSession`)** — Isolated rollout cloning from any snapshot, exact finite probability-branch evaluation, paired-sample candidate action comparison with 95% confidence intervals, and a zero-UI universal inspector protocol + interactive CLI.
6. **Information Boundaries & Belief Sampling (`ludic/information`)** — Explicit `Viewer` (`Player`, `Public`, `Privileged`), `EventVisibility` log redaction, `sanitizeErrorForViewer`, observation-only `ObservingAgentPolicy`, and information-safe `BeliefSampler` rollouts (`runBeliefRollouts`, `compareActionsFromObservation`) that never read live hidden state.
7. **Collective & Simultaneous Decisions (`ludic/decisions`, `Flow.simultaneous`, `Flow.race`)** — Multi-participant private barriers, `locked`/`editable`/`withdrawable` revision policies, quorum & deadline completion (`triggerDeadline`), composable `Auction` (first/second-price, English, Dutch) & `Conflict` helpers, and full replay of revisions, withdrawals, and deadlines.
8. **Deterministic Triggers, Nested Simulations & Dependency Graphs (`ludic/events`, `Flow.simulate`)** — Priority-ordered deterministic event queues with `Replacement` (keep/cancel/replace), `"sequential"` or `"snapshot"` simultaneous trigger semantics, explicit `maxEvents`/`maxReplacementDepth` cycle guards (`TriggerBudgetExceededError` or explicit `stalemate`), isolated nested `Flow.simulate` sub-games with typed result mapping, and static `buildDependencyGraph` synergy/cycle inspection.
9. **Complex Flow, Virtual Clock, Persistence & Multiplayer (`Flow.tick`, `Flow.interrupt`, `Flow.parallel`, `ludic/persistence`, `ludic/multiplayer`)** — Explicit virtual simulation time (`Snapshot.virtualTime`), guarded reaction/interrupt windows with `onCancel`, concurrent parallel branches joined via explicit `MergePolicy` specs (`disjointFields`, `byBranchOrder`, `custom`), persist-before-publish durable sessions (`SessionStore`, optimistic concurrency, crash recovery, session forking, atomic JSON file adapter), and a transport-agnostic authenticated `MultiplayerGateway` with viewer-projected fan-out and cursor reconnect.
10. **Versioned Game IR, Agent Toolbox & Rulebook Benchmark (`ludic/ir`, `ludic/agents`, `ludic/benchmark`)** — Schema-validated `GameIR` (`1.0.0`), compact token-efficient LLM DSL projection (`projectGameDsl`), machine-readable `PRIMITIVE_CATALOG` & `docs/llms-full.txt`, provider-neutral 8-tool playing-agent surface (`createAgentToolbox`), and automated `evaluatePrototype` / `runBenchmarkSuite` conformance harness.
11. **Local API Documentation Site (`bun run docs:generate`)** — Generates a browsable, offline, searchable static HTML API documentation site in `docs/site/index.html` directly from compiled TypeScript declarations, live `inspectGame()` manifests, compact DSL projections, dependency graphs, `llms-full.txt`, `primitive-catalog.json`, and developer guides.

## Defining a Game

```ts
import { Schema } from "effect"
import { defineAction, defineGameSync, Flow, type Json } from "ludic"

const WorldSchema = Schema.Struct({
  score: Schema.Int,
  done: Schema.Boolean
})
type World = typeof WorldSchema["Type"]

const Increment = defineAction({
  id: "increment",
  description: "Add 1 to score",
  paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<Record<string, never>, Json, never, never>,
  apply: (world: World) => ({
    world: { ...world, score: world.score + 1, done: world.score + 1 >= 3 },
    events: [{ type: "Incremented", payload: { score: world.score + 1 } }]
  })
})

export const CounterGame = defineGameSync<World>({
  id: "counter",
  version: "1.0.0",
  description: "Minimal counter example",
  worldSchema: WorldSchema as unknown as Schema.Codec<World, Json, never, never>,
  initialWorld: () => ({ score: 0, done: false }),
  flow: Flow.sequence(
    "root",
    Flow.until("loop", {
      predicateId: "isDone",
      body: Flow.decision("step", "chooseIncrement")
    }),
    Flow.complete("done")
  ),
  actions: [Increment],
  decisions: [
    { id: "chooseIncrement", description: "Choose increment", participants: () => ["P1"], actions: ["increment"] }
  ],
  predicates: [
    { id: "isDone", description: "Score reached 3", evaluate: (w) => w.done }
  ]
})
```

## Running & Playing

```bash
# Typecheck, build ESM declarations, and run tests in BOTH Bun and Node.js
bun run test

# Play Tic-tac-toe in the universal inspector CLI
bun run play:ttt

# Play Can't Stop (with exact bust probabilities and rollout EV analysis)
bun run play:cant-stop

# Play Love Letter (with player/public/privileged view switching & belief-sampled EV)
bun run play:love-letter

# Play Modern Art multi-format auctions (sealed, English, Dutch race + deadlines)
bun run play:modern-art

# Play Wonder Draft (7 Wonders-style simultaneous private card drafting)
bun run play:wonder-draft

# Play RoboRally Factory Arena (secret programming + deterministic trigger queue)
bun run play:roborally

# Play Critter Clash Auto Battler (shop preparation + nested Flow.simulate battles)
bun run play:auto-battler

# Play Fantasy Skirmish (tactical duel with Flow.interrupt reactions & deadlines)
bun run play:skirmish

# Play Fantasy Racing Manager (sealed auctions + Flow.parallel + nested virtual-time races)
bun run play:racing

# Evaluate a candidate prototype against a held-out rulebook specification (docs/benchmarks/*.md)
bun run benchmark -- --rulebook <rulebook-key> --candidate <path-to-prototype.ts>

# Run performance baselines across transitions, discovery, rollouts, enumeration, replay & IR
bun run bench:perf

# Launch the interactive Web Studio (HTTP + WebSocket MatchServer + DOM Inspector & SVG Renderer)
bun run dev:studio -- --port 4173 --scenario tic-tac-toe:final-turn

# Generate the local searchable HTML API documentation site (docs/site/index.html) & docs/llms-full.txt
bun run docs:generate
```

## Client Protocol, MatchServer & Web Studio (Stages 8–9)

Ludic separates authoritative rules execution from networking and presentation:

- **`ludic/verification`**: 22 stable acceptance contracts (`ACCEPTANCE_CONTRACTS`, `evaluateAcceptanceScorecard`), seeded property testing with shrinking (`runPropertyCheck`), exhaustive finite BFS exploration (`exploreFiniteGameGraph`), independent differential oracles (`solveTicTacToeMinimax`, `independentVickreyOracle`, `independentCallMarketOracle`), observational-equivalence privacy audits (`auditObservationalEquivalence`), and domain mutation testing (`runMutationChecks`).
- **`ludic/client`**: Framework-neutral `GameClient` (`createGameClient`) with explicit `ClientCapabilities` (`mode`, `isReadOnly`, `isIsolated`, `canSubmit`, `canSwitchViewer`, `canStepReplay`) and pluggable transports (`createLocalClientTransport`, `createGatewayClientTransport`, `createWebSocketClientTransport`, `createReplayClientTransport`, `createSimulationBranchTransport`) plus declarative `Scenario` fixtures (`Scenario.make`, `Scenario.fromSnapshot`, `Scenario.fromActions`, `createScenarioRegistry`).
- **`ludic/server` & `ludic/server/ws`**: Durable `MatchServer` (`createMatchServer` / `GameApplication.make`) implementing the `Lobby -> Active -> Dormant -> Completed -> Archived` lifecycle with public/private lobbies, invite codes, bot seats, spectator joins, offline deadline sweeping (`sweepDeadlines`), disk-backed restart recovery (`makeJsonFileMatchMetadataStore` + `makeJsonFileSessionStore`), and live HTTP+WebSocket transport (`startLudicServer`).
- **`ludic/web`**: Two zero-rules renderers consuming the exact same `GameClient` protocol — `createDomInspectorController` (schema-driven Universal DOM Inspector) and `createSvgRendererController` (interactive SVG board/auction renderer) — plus the standalone Web Studio shell (`renderStudioShellHtml`).

## Reference Games

- **Stage 1 — Tic-tac-toe** (`ludic/examples/tic-tac-toe`): Minimal complete decision loop, progressive dependent `(row -> col)` selections, win/draw transitions, snapshot recovery, and deterministic replay.
- **Stage 2 — Can't Stop** (`ludic/examples/cant-stop`): Push-your-luck repeated decisions, explicit `4d6` `Chance` instruction (`1,296` exact outcomes), official dice-pairing and 3-runner cap rules, exact next-roll bust probability via `evaluateChanceBranches`, and paired Monte Carlo rollouts comparing `rollAgain` vs `stop`.
- **Stage 3 — Love Letter** (`ludic/examples/love-letter`): Hidden deck & private hands, asymmetric Priest/Baron/King observations, redacted event logs, error sanitization, Countess & Handmaid rules, and zero-leakage belief-sampled rollouts via `loveLetterBeliefSampler`.
- **Stage 4 — Modern Art & Wonder Draft** (`ludic/examples/modern-art`, `ludic/examples/wonder-draft`): Private simultaneous sealed bids (first/second-price), English ascending auctions, Dutch descending `race` auctions, editable/withdrawable submissions, authoritative deadlines, and simultaneous pass-and-draft card selection with hand rotation.
- **Stage 5 — RoboRally & Critter Clash Auto Battler** (`ludic/examples/roborally`, `ludic/examples/auto-battler`): Secret simultaneous 3-register programming, deterministic trigger queue with push chains, conveyors, lasers, shield/Melon Armor replacements, snapshot-semantics combat clashes, standalone nested `Flow.simulate` battles, and static mechanic dependency graphs.
- **Stage 6 — Fantasy Skirmish & Fantasy Racing Manager** (`ludic/examples/fantasy-skirmish`, `ludic/examples/fantasy-racing`): Tactical duel with `Flow.interrupt` reaction windows (`parry`, `counterspell`, timed passes, `onCancel`), plus Manifesto §6 hybrid manager composing private sealed recruitment auctions (`Flow.simultaneous`), concurrent training & pari-mutuel betting (`Flow.parallel` + custom `MergePolicy`), and virtual-time automated races (`Flow.simulate` + `Flow.tick`).
