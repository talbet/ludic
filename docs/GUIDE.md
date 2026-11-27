# Ludic Developer Guide (Stages 1–4)

Ludic is an Effect-native (`effect` v4), headless, deterministic TypeScript framework for decision-driven games.

## Mental Model

Every game is composed from five explicit, serializable primitives:

1. **State (`world` + `Snapshot<S>`)** — Immutable, schema-validated JSON state including the active continuation stack (`frames`), open decision windows (`pending`), PRNG state (`randomState`), and monotonic `revision` / `logicalTime`.
2. **Flow (`Flow.*`)** — Declarative control-flow tree (`sequence`, `branch`, `until`, `repeat`, `decision`, `chance`, `transition`, `complete`) compiled into a flat table of stable-ID instructions. Continuations are stored as JSON frames, never suspended JS generators or closures.
3. **Actions (`defineAction`)** — Inspectable player intents with Effect `Schema` parameter validation, automatic Draft 2020-12 JSON Schema export, optional progressive dependent `selections`, rulebook `source` traceability, preconditions (`validate`), and pure deterministic `apply`.
4. **Chance (`Distribution.*` + `ChanceService`)** — Explicit probabilistic nodes backed by replaceable Effect `Layer`s:
   - `ChanceService.seeded` — Deterministic counter-based 32-bit SplitMix PRNG persisted in `Snapshot.randomState`.
   - `ChanceService.fixed(outcomes)` — Fixed schema-validated outcomes for conformance tests.
   - `ChanceService.replay(records)` — Strict replay verification against recorded `ChanceRecord`s.
   - `ChanceService.live` — Live randomness that still emits `ChanceRecord`s for exact replay.
5. **Simulation & Inspection (`runRollouts`, `evaluateChanceBranches`, `compareActions`, `createInspectorSession`)** — Isolated rollout cloning from any snapshot, exact finite probability-branch evaluation, paired-sample candidate action comparison with 95% confidence intervals, and a zero-UI universal inspector protocol + interactive CLI.
6. **Information Boundaries & Belief Sampling (`ludic/information`)** — Explicit `Viewer` (`Player`, `Public`, `Privileged`), `EventVisibility` log redaction, `sanitizeErrorForViewer`, observation-only `ObservingAgentPolicy`, and information-safe `BeliefSampler` rollouts (`runBeliefRollouts`, `compareActionsFromObservation`) that never read live hidden state.
7. **Collective & Simultaneous Decisions (`ludic/decisions`, `Flow.simultaneous`, `Flow.race`)** — Multi-participant private barriers, `locked`/`editable`/`withdrawable` revision policies, quorum & deadline completion (`triggerDeadline`), composable `Auction` (first/second-price, English, Dutch) & `Conflict` helpers, and full replay of revisions, withdrawals, and deadlines.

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
```

## Reference Games

- **Stage 1 — Tic-tac-toe** (`ludic/examples/tic-tac-toe`): Minimal complete decision loop, progressive dependent `(row -> col)` selections, win/draw transitions, snapshot recovery, and deterministic replay.
- **Stage 2 — Can't Stop** (`ludic/examples/cant-stop`): Push-your-luck repeated decisions, explicit `4d6` `Chance` instruction (`1,296` exact outcomes), official dice-pairing and 3-runner cap rules, exact next-roll bust probability via `evaluateChanceBranches`, and paired Monte Carlo rollouts comparing `rollAgain` vs `stop`.
- **Stage 3 — Love Letter** (`ludic/examples/love-letter`): Hidden deck & private hands, asymmetric Priest/Baron/King observations, redacted event logs, error sanitization, Countess & Handmaid rules, and zero-leakage belief-sampled rollouts via `loveLetterBeliefSampler`.
- **Stage 4 — Modern Art & Wonder Draft** (`ludic/examples/modern-art`, `ludic/examples/wonder-draft`): Private simultaneous sealed bids (first/second-price), English ascending auctions, Dutch descending `race` auctions, editable/withdrawable submissions, authoritative deadlines, and simultaneous pass-and-draft card selection with hand rotation.
