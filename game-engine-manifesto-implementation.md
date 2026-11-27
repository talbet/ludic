# An Effect-native game engine

## Manifesto and architectural plan

**Status:** Implementation-oriented working design proposal — 27 November 2026. Principles agreed in discussion; APIs, implementation choices and milestones remain proposals until validated.

## 1. Vision

Build a TypeScript-first, headless, deterministic framework for decision-driven games. A game definition should be equally useful for live multiplayer, automated simulation, replay, testing, strategic analysis and AI participation. The framework should support traditional board games, auctions, simultaneous planning, auto battlers and management simulations without treating any of these as fundamentally different engines.

The north star is rulebook-to-prototype: an LLM equipped with a human-readable rulebook and the framework documentation should be able to produce a functioning, verifiable, playable headless implementation, without bespoke networking, UI or AI integration. Human intervention should concentrate on ambiguous rules and design decisions rather than infrastructure.

## 2. Foundational principles

1. **Effect-native.** Effect TS is a foundational dependency. Boardgame.io, Boardzilla, OpenSpiel, Ludii and XState are references, not required runtime dependencies.
2. **Headless by design.** Rules are independent of rendering, transport, storage and presentation timing.
3. **Decision-centric.** Turns are compositions of primitives, not a privileged engine concept.
4. **TypeScript-first.** Idiomatic, strongly typed TypeScript is the canonical authoring language.
5. **Inspectable by construction.** Standard primitives describe mechanics as structured data, enabling analysis and export.
6. **Deterministic and simulatable.** Given the same version, initial state, inputs and chance outcomes, execution produces the same result.
7. **Information-aware.** Players and agents operate on permitted knowledge, including in hypothetical simulations.
8. **Documentation-first.** Documentation for humans and LLMs is part of the public interface and a release requirement.
9. **AI-native.** Humans, LLMs and conventional algorithms share a decision protocol.
10. **Rulebook to prototype.** Autonomous implementation from documentation and a rulebook is a measurable acceptance criterion.
11. **Playable without bespoke UI.** A universal inspector should expose any conforming game for development and verification.
12. **Progressive expressiveness.** Prefer reusable declarative primitives, while allowing custom TypeScript with explicit limits on introspection.

## 3. Scope and boundaries

Target discrete-event and decision-driven games: board and card games, tactical skirmishes, drafting, auctions, economic games, simultaneous programming, auto battlers, sports and racing management, asynchronous strategy and bounded tick-based simulations. Hybrid games should compose these patterns naturally.

Do not attempt to replace physics engines or rendering frameworks. High-frequency real-time action and physics-heavy games are outside the initial scope. External visual engines can consume the strategic engine's state and events.

### Architectural stress-test catalogue

The target is a common rules engine, not a collection of genre-specific engines. Use these reference patterns to challenge the abstractions; they are not commitments to reproduce commercial games in full.

| Reference | Distinct architectural requirement |
| --- | --- |
| Tic-tac-toe | Minimal complete decision loop |
| Can't Stop | Push-your-luck, explicit chance, repeated choices |
| Love Letter | Private hands, targeting and asymmetric observations |
| Modern Art | Multiple auction formats and valuation |
| 7 Wonders | Simultaneous drafting |
| RoboRally | Secret programming followed by automated execution |
| Super Auto Pets | Shopping, positioning, nested combat and ability synergies |
| Magic: The Gathering | Priority, replacement effects, reactions and effect stacks |
| Diplomacy | Negotiation, hidden orders and collective conflict resolution |
| Blood Bowl | Spatial rules, chance and reactive decisions |
| Football Manager | Persistent management and virtual-time simulation |
| Race for the Galaxy | Shared phase selection and conditional participation |

Incremental games and real-time economic markets may also fit when expressed as discrete events. Continuous physics and high-frequency real-time strategy are not primary targets.

## 4. Prior art and dependency policy

| Project | Role |
| --- | --- |
| [Effect TS](https://effect.website/) | Required foundation: schemas, typed errors, dependency injection, compositional execution, testing and service boundaries |
| [Boardgame.io](https://boardgame.io/) | Deterministic transitions, multiplayer, player views, replay and AI enumeration |
| [Boardzilla](https://boardzilla.io/) | Semantic game entities, spaces, dependent action selections and ergonomic flow |
| [OpenSpiel](https://github.com/google-deepmind/open_spiel) | Game trees, chance nodes, information sets and agent evaluation |
| [Ludii](https://ludii.games/) | Composable, declarative mechanics and game descriptions |
| [XState](https://stately.ai/docs) | Hierarchical and parallel state machines |

These references inform design; they do not imply API compatibility or adoption of their code. Keep pure computations pure, particularly in simulation hot paths. Effect should provide meaningful composition and infrastructure rather than unnecessary wrapping of every arithmetic operation.

Additional research references, not dependencies: [PettingZoo](https://pettingzoo.farama.org/) for multi-agent environments, [Gymnasium](https://gymnasium.farama.org/) for environment interfaces, and [Fireplace](https://github.com/jleclanche/fireplace) for complex card-game rules. These are leads for further investigation rather than claims of verified API suitability.

### System context

```mermaid
flowchart TD
  TS[TypeScript game definitions] --> IR[Inspectable game program]
  IR --> K[Deterministic interpreter]
  K --> S[Authoritative session]
  K --> SIM[Isolated simulation]
  K --> R[Replay and tests]
  IR --> D[Derived DSL and documentation]
  S --> V[Player-specific observation and decisions]
  V --> H[Human client or inspector]
  V --> A[LLM or search agent]
  A --> SIM
  H -->|Commands| S
  A -->|Commands| S
  S --> P[Persistence and transport adapters]
```

The simulation service in this diagram accepts authorised hypotheses, not unrestricted live state. Effect supplies service composition and execution infrastructure; the arrows are logical dependencies, not necessarily network calls.

## 5. Core model

Five foundational concepts:

| Primitive | Responsibility |
| --- | --- |
| State | Serializable facts about the game world and execution progress |
| Decision | A request for one or more participants to choose among valid possibilities |
| Chance | Explicit probabilistic outcomes |
| Transition | A deterministic change given state and resolved inputs |
| Flow | Composition, ordering and coordination of the other primitives |

An interpreter advances the game until a blocking decision, scheduled event or terminal condition. Automatic transitions and chance resolution can proceed without player intervention. Game flow, mechanics and conflict resolution remain separate concerns.

```text
State -> interpret flow -> decision / chance / automatic / wait
      -> resolve inputs -> transition -> next state -> repeat
```

Authoritative state includes the flow continuation, pending decisions, scheduled events and random-state information needed to resume execution. Do not rely on suspended JavaScript generators or fibers as durable game state. Store serializable instruction references and parameters tied to a game-definition version.

### Interpreter state and durable continuation

```mermaid
stateDiagram-v2
  [*] --> Advance
  Advance --> Advance: automatic transition or chance
  Advance --> Waiting: decision or deadline
  Waiting --> Waiting: partial submission
  Waiting --> Advance: completion policy satisfied
  Advance --> Finished: terminal condition
  Advance --> Fault: invariant or execution budget failure
  Finished --> [*]
```

Illustrative internal types (not a public API):

```typescript
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type Frame = { instructionId: string; cursor: number; locals: Json }
type Snapshot<S> = {
  gameVersion: string
  revision: number
  world: S
  frames: readonly Frame[]
  pending: readonly DecisionWindow[]
  queue: readonly ScheduledEvent[]
  randomState: Json
  logicalTime: number
}
type Instruction =
  | { _tag: "Decision"; specId: string }
  | { _tag: "Chance"; distributionId: string }
  | { _tag: "Transition"; mechanicId: string; args: Json }
  | { _tag: "Sequence"; children: string[] }
  | { _tag: "Branch"; predicateId: string; yes: string; no: string }
  | { _tag: "Simulation"; gameId: string }
  | { _tag: "Wait"; deadlineId: string }
  | { _tag: "Complete" }
```

DecisionWindow and ScheduledEvent are intentionally unspecified here. Persist stable IDs, not closures. A loop frame retains its iteration and local bindings; an interrupt pushes a frame and returns to its parent when complete. Exhaustive tagged-union matching (including Effect Match where appropriate) should make unsupported instructions explicit.

### Actions and selections

Actions are inspectable intents, not merely arbitrary reducers. An action definition should expose identity, description, typed parameters, dependent selections, preconditions, costs and resolution. Selection queries can be progressive: select an attacker, then a valid target, then an available weapon. Avoid enumerating an enormous Cartesian product where a bounded query suffices.

The same definition supports validation, legal-action discovery, UI affordances, agent tools, history and simulation. Server-side validation is authoritative; generated UI controls are not a security boundary.

### Flow and decision collection

Proposed combinators include sequence, branch, repeat, until, forEach, parallel, simultaneous, race, interrupt, resolve, simulate and await. Parallel flows must have explicit state merge or conflict policies; runtime scheduling must not determine game outcomes accidentally.

Decision collection should independently configure participants, ordering, visibility, completion criteria, revision policy, timeout and resolution. Simultaneous decisions generally validate against a shared snapshot and resolve collectively under explicit conflict rules. Deadlines and submissions must be durable, idempotent and ordered authoritatively.

### Proposed flow vocabulary

| Combinator | Semantics |
| --- | --- |
| sequence | Ordered execution |
| branch | State-dependent choice of flow |
| repeat / until | Bounded or condition-driven repetition |
| forEach | Iterate over participants or entities |
| parallel | Independent flows with explicit merge semantics |
| simultaneous | Collect inputs before joint resolution |
| race | First qualifying input wins under authoritative ordering |
| interrupt | Suspend and resume a flow for a reaction |
| resolve | Apply automatic rules |
| simulate | Run a bounded nested game |
| await | Block on a decision, event or deadline |

Decision policies include single players, subsets, teams or all participants; sequential, simultaneous or first-response ordering; public, private or partially revealed submissions; all, quorum, first-valid or deadline completion; locked, editable or withdrawable choices; individual, collective or priority-based resolution; and timeout policies such as pass, default action, AI takeover or elimination. All are composable policies, not mandatory features of every game.

For example, a secret planning phase collects orders privately against a shared snapshot, permits revisions until a deadline, then resolves orders together. The same primitive can implement voting, bidding, drafting and programmed movement.

### Simultaneous submission protocol

```mermaid
sequenceDiagram
  participant A as Player A
  participant B as Player B
  participant S as Authoritative session
  participant P as Durable store
  S->>P: Persist window and base snapshot
  A->>S: Submit private choice
  S->>P: Validate and persist submission
  S-->>A: Acknowledge own submission
  B->>S: Submit private choice
  S->>P: Validate and persist submission
  S->>S: Evaluate completion policy
  S->>S: Resolve jointly in rule-defined order
  S->>P: Atomically commit outcome and close window
  S-->>A: Project permitted outcome
  S-->>B: Project permitted outcome
```

```text
submit(command):
  atomically load session
  if command.id already accepted: return recorded acknowledgement
  require open window and authorised participant
  validate choice against window base snapshot and revision policy
  persist choice without revealing it to other participants
  if completion policy satisfied:
    fill missing choices according to timeout policy, if applicable
    resolve joint choices using explicit conflict and tie policies
    close window and advance interpreter
  commit snapshot, records and command acknowledgement together
```

A deadline is an authoritative input, not a client timer. A duplicate or late command must not resolve a window twice. A window ID and per-player revision policy are preferable to rejecting every simultaneous submission merely because another participant has submitted.

### Illustrative action definition

```typescript
// Conceptual only: names and signatures are not settled.
const Attack = Action.make("Attack", {
  description: "Attack an enemy with an available weapon",
  selections: {
    attacker: Select.entity(/* controlled units */),
    target: Select.entity(/* depends on attacker */),
    weapon: Select.from(/* depends on attacker and target */)
  },
  requirements: AttackRequirements,
  resolve: ResolveAttack
})
```

Selection cardinality, ordering, cancellation, confirmation and conditional availability must be discoverable. Distinguish action definitions from concrete legal action instances; not every legal action space is finite or cheaply enumerable.

## 6. Mechanics, events and time

Provide composable mechanics for entities, spaces, ownership, cards, resources, markets, bidding, combat, scoring, modifiers and triggered abilities. Add higher-level mechanics only when repeated use justifies them.

Distinguish commands (requests), events (committed facts) and triggers (rules that schedule further effects). Use a deterministic event scheduler with explicit priority, tie-breaking, replacement, cancellation, reaction windows and termination safeguards. Effect Stream or PubSub can distribute committed events, but asynchronous delivery must not determine rules resolution.

Expose three independent clocks: logical game order, virtual simulation time and real-world deadlines. Rendering and animation consume event traces and never delay authoritative simulation. Record externally observed time as input when it affects outcomes.

### Auctions

Support ascending public bids, sealed bids, descending-price auctions and custom variants through decision collection, time, visibility and resolution policies. Higher-level auction helpers should compose the same core primitives. Explicitly model payment rules, tie-breaking, budget constraints, withdrawal, deadlines and information disclosure.

### Auto battlers and nested games

Treat preparation, opponent matching, combat and settlement as distinct flows. A combat simulation can have its own state, event queue, virtual clock, chance model and termination condition. It returns a typed outcome to the parent game, which determines what persists. Combat damage may reset while wins, experience and rewards persist.

```text
Refresh shop -> collect preparation decisions -> lock teams
-> match opponents -> simulate battles -> apply outcomes -> next round
```

Nested simulations should be independently executable, testable and replayable. The same battle definition powers live resolution, AI experiments and balance analysis. Bound execution and define behaviour for nonterminating trigger chains.

### Trigger semantics and reusable rules

A damage event may cause a defeat event, which schedules both a summon and an adjacent-ally buff. Resolve these through an explicit deterministic queue, not asynchronous subscribers. Define whether simultaneous effects observe a common snapshot or sequentially updated state, and how priority ties are settled. Status effects such as poison should express their duration, trigger, condition, target and effect, including expiry and stacking policy where relevant.

A mechanic dependency graph can link summon-producing abilities (e.g. Necromancer and Broodmother) to summon-triggered abilities (e.g. Soul Collector). Costs, timing and conditions still determine whether the synergy is useful.

### Hybrid reference scenario: fantasy racing manager

A single persistent game can combine recruitment auctions, stable management (training, equipment and resources), secret race tactics, a deadline-driven pari-mutuel betting market, automated virtual-time races, settlement (winnings, injuries, reputation and progression), and season advancement. This demonstrates why turns, auctions and simulations should not be separate engines. Agents can combine valuation, resource planning, opponent modelling and race rollouts.

### Auction example

```typescript
// Illustrative only.
const ArtifactAuction = Auction.make({
  participants: Players.active,
  lot: Market.currentArtifact,
  bidding: Bidding.sealed({ currency: "gold", minimum: 1 }),
  resolution: Auction.highestBid({
    payment: "second-price", ties: TieBreak.random
  }),
  deadline: Deadline.hours(24)
})
```

An English auction repeats public ascending bids until the rules close bidding; a sealed auction collects private choices behind a barrier; a Dutch auction combines scheduled price decreases with first-valid acceptance. First-price and second-price payment are independent of collection policy. An agent may estimate item value, opportunity cost, opponent bids, future opportunities and synergies. In a first-price auction with fixed private value v, bid b and estimated win probability p, a simple risk-neutral utility is p × (v − b), assuming zero utility on loss. More complex models need explicit assumptions.

### Auto battler example

```typescript
// Illustrative only.
const Battle = Simulation.make({
  initialState: BattleState.fromTeams,
  flow: BattleFlow,
  termination: BattleRules.isComplete,
  result: BattleRules.getOutcome
})
const Round = Flow.sequence(
  Flow.resolve(RefreshShop),
  Flow.simultaneous(Players.active, PreparationPhase),
  Flow.resolve(MatchOpponents),
  Flow.simulate(Battle),
  Flow.resolve(ApplyBattleResults),
  Flow.resolve(AdvanceRound)
)
```

Preparation supports buying, selling, upgrading, equipping, rerolling and reordering. Independent shops can progress concurrently; shared inventory requires explicit conflict rules. Combat emits semantic events such as BattleStarted, UnitAttacked, DamageApplied, UnitDefeated, AbilityTriggered, UnitSummoned and BattleEnded. Clients may animate, skip, accelerate or step through the same trace. A headless rollout need not retain every presentation event when not required for correctness or replay.

### Nested simulation and trigger execution

```mermaid
flowchart TD
  P[Persistent preparation state] --> L[Lock teams and select opponents]
  L --> B[Create isolated battle state]
  B --> Q[Deterministic event queue]
  Q --> E[Resolve next event]
  E --> T[Evaluate ordered triggers]
  T --> C{Battle finished?}
  C -->|No| Q
  C -->|Yes| O[Outcome and event trace]
  O --> M[Apply explicit persistent rewards]
  M --> P
  O --> UI[Optional presentation playback]
```

```text
resolveBattle(input, chanceSource, limits):
  battle = initialise(copy(input))
  while not terminal(battle):
    require eventCount < limits.maxEvents
    event = queue.popByRuleDefinedPriority()
    if no event: return explicit stalemate or rules fault
    event = applyReplacementRules(event, battle)
    if cancelled(event): continue
    battle, facts = applyEvent(battle, event, chanceSource)
    for fact in facts:
      append fact to trace
      enqueue matching triggers in deterministic order
  return outcome(battle), trace
```

The priority key might include virtual time, rule priority and a stable insertion sequence; the exact policy is game-specific. Define whether simultaneous effects use a common pre-effect snapshot. Budget exhaustion is an explicit fault or declared game outcome, never a silent victory. Parent state changes only through the result mapping. For synergy analysis, index declared event producers and consumers; treat edges as hypotheses, not proof of strategic value.

```mermaid
flowchart LR
  N[Necromancer] --> S[UnitSummoned]
  B[Broodmother] --> S
  S --> C[Soul Collector trigger]
  C --> A[Attack buff]
  C --> H[Health buff]
```

## 7. TypeScript authoring and derived representations

TypeScript is the source of truth. Do not require developers to learn a second authoring language. Standard primitives should construct typed, inspectable descriptions rather than opaque closures. A build step traverses trusted definitions and emits a versioned intermediate representation (IR).

```typescript
// Illustrative API, not an implemented interface.
const Fireball = Ability.make({
  id: "fireball",
  cost: Resources.spend("mana", 3),
  target: Select.enemies({ range: 6, maximum: 1 }),
  effect: Damage.apply({ amount: Dice.d6(), type: "fire" })
})
```

A compact LLM-facing projection might be:

```text
ABILITY fireball
  COST 3 mana
  TARGET 1 enemy within 6
  DAMAGE 1d6 fire
```

The structured IR is distinct from this textual DSL. It can support execution, validation, documentation, dependency graphs and simulator interoperability. Generate compact DSL, JSON Schema/tool definitions and human-readable summaries from it. Avoid attempting to reverse-engineer arbitrary TypeScript into a complete semantic model.

Custom TypeScript remains an escape hatch. Registered custom mechanics can execute and simulate when deterministic, but portable export, exact probability analysis and static introspection require additional metadata or an equivalent declarative implementation. Mark unsupported capabilities explicitly; never silently pretend a partial export is complete. Version the IR and mechanic registry. Evaluate only trusted code during extraction, or isolate untrusted definitions.

### Structured representation example

The Fireball example could produce an IR node such as:

```json
{
  "id": "fireball",
  "type": "ability",
  "cost": {"resource": "mana", "amount": 3},
  "target": {"relationship": "enemy", "range": 6, "maximum": 1},
  "effect": {
    "type": "damage", "damageType": "fire",
    "amount": {"distribution": "uniform", "minimum": 1, "maximum": 6}
  }
}
```

This is a conceptual projection, not a fixed wire format. TypeScript, structured IR, compact DSL, natural-language rules and tool schemas must derive from consistent semantics. The build step should emit diagnostics for opaque mechanics and unsupported projections. Runtime legality still depends on current state; a static rule manifest alone cannot enumerate legal moves.

### Extraction pipeline and custom mechanics

```mermaid
flowchart TD
  TS[Trusted TypeScript definitions] --> REG[Primitive and mechanic registry]
  REG --> VAL[Validate IDs schemas and references]
  VAL --> IR[Versioned structured IR]
  IR --> DSL[Compact LLM DSL]
  IR --> DOC[Game reference and dependency graph]
  IR --> RUN[Runtime interpreter]
  REG --> CUSTOM[Registered custom TypeScript handlers]
  CUSTOM --> RUN
```

```text
build(definition):
  evaluate trusted definition in isolated build environment
  traverse declared instruction and mechanic descriptors
  validate unique stable IDs, schemas and references
  mark custom handlers with declared capability metadata
  emit canonical IR, schema manifest and compact DSL
  record definition version and content hash
  reject unsupported portable-export requests explicitly
```

Custom handlers should declare which capabilities are supported: deterministic execution, replay, simulation, exact enumeration, dependency inspection and portable export. Do not infer these guarantees from arbitrary TypeScript. A simulator sharing the TypeScript runtime may execute registered handlers even when a portable external interpreter cannot. The compact DSL is a projection, not a second source of truth.

## 8. Execution modes and infrastructure

Use one authoritative rules semantics across live execution, simulation, replay and testing. Analysis and documentation can inspect the same definitions without executing a full game. Exact enumeration is available only where choices and chance branches are tractable and represented explicitly.

Use Effect Schema for runtime validation and typed serialization; Match for exhaustive tagged variants; Context and Layer for replaceable services; typed errors for invalid actions and infrastructure failures; Stream for event delivery; controlled clocks and random services for testing. Use Ref or equivalent state coordination at the session boundary, not as hidden mutable state in game rules.

Persist snapshots and a versioned command/event history, including chance outcomes and external inputs. Support branching from snapshots, deterministic replay, reconnect and recovery. Separate authoritative session execution from transport adapters and storage. Ensure duplicate or stale submissions cannot cause double resolution. Avoid network, filesystem or ambient randomness in deterministic rules.

### Interpreter contract

A conceptual transition boundary is `execute(state, command): Effect<Transition, GameError, GameServices>`. Keep state immutable and serializable, with mutable coordination restricted to session infrastructure. A tagged instruction model may distinguish Decision, Chance, Transition, Simulation, Wait, Branch, Parallel and Complete; this is not yet a fixed instruction set.

| Mode | Interpretation |
| --- | --- |
| Live | Accept authenticated participant inputs |
| Simulation | Supply inputs through policies and sampled chance |
| Enumeration | Explore supported decision and chance branches |
| Replay | Consume recorded inputs and chance outcomes |
| Testing | Inject controlled choices, clocks and outcomes |
| Analysis | Inspect mechanics and dependencies |
| Documentation | Project definitions into reference material |

Random services should support seeded live execution, fixed test inputs, recorded replay and sampled simulation. Exact enumeration requires explicit probability distributions and branch semantics; swapping a random service alone does not provide it. Keep independent random streams or equivalent reproducible seed management for parallel rollouts. Use Effect fibers for independent work, not for implicit rules ordering.

### Execution boundary and Effect services

```typescript
// Illustrative signatures; service definitions and Effect version TBD.
interface Kernel<S> {
  step(snapshot: Snapshot<S>, input: ResolvedInput): Transition<S>
  inspect(snapshot: Snapshot<S>): Instruction
}
interface Transition<S> {
  snapshot: Snapshot<S>
  events: readonly GameEvent[]
}
// Infrastructure composition, not an actual exported API:
// Effect<Transition<S>, GameError, ChanceService | ClockService | Registry>
```

```text
advance(snapshot, mode, budget):
  while budget remains:
    inspect next instruction
    if terminal: return finished(snapshot)
    if unresolved decision or wait: return blocked(snapshot)
    if chance: obtain explicit outcome from mode's chance provider
    otherwise: resolve deterministic instruction input
    apply kernel transition and append ordered events
  return budgetExceeded(snapshot)
```

Use Effect Context/Layer to substitute live, seeded, fixed and replay services; use Schema at trust boundaries, typed errors for expected failures, and TestClock for infrastructure tests. Ref can coordinate an in-memory session but is not durable persistence. Stream/PubSub may publish committed events; neither should decide rules ordering. Persist before publication, with retryable delivery and stable event IDs. Replay must pin game version and record external inputs, including deadlines and chance outcomes.

## 9. Information and AI

Separate authoritative state from player observations, public observations and privileged developer views. Apply visibility rules to legal actions, logs, errors, events, derived rule metadata and simulations as well as state. A player-facing simulator must not reveal hidden cards or sealed bids through privileged rollouts. Sample plausible worlds from the player's information set; game-specific belief models may be necessary.

All participants use a common decision protocol. An agent can observe, discover legal actions, query dependent choices, inspect permitted rules, simulate hypothetical actions, compare candidates and commit a decision. Hypothetical execution never mutates the live session.

Distinguish chance distributions from utility. Exact expected damage or reward may be calculable; strategic expected value depends on an evaluation function, opponent model, horizon and available information. Expose uncertainty, sample sizes and assumptions. Use Monte Carlo, minimax or MCTS where appropriate, rather than calling an LLM at every search node. LLMs can propose strategies, interpret synergies and trade off short-term and long-term objectives; competitiveness must be measured.

Inspectable triggers and effects can form a mechanic dependency graph, useful for finding potential synergies, circular chains and relevant rules. A graph identifies possible interactions, not proof of strategic value.

Two distinct LLM roles:

- **Developer agent:** receives framework documentation, rulebook, examples and compiler/test feedback; produces TypeScript, tests and assumptions.
- **Playing agent:** receives game-specific derived rules, permitted observations, legal decisions and analysis tools; produces valid strategic choices without needing framework source code.

### Agent tools and evaluation

A provider-neutral tool surface may expose `observe`, `legalActions`, `actionChoices`, `inspect`, `explainRule`, `simulate`, `compare`, `search` and `commit`. Tools must respect the same visibility and validation rules as human clients. Use bounded, paginated or progressive choice queries where action spaces are large.

Evaluation can combine victory points, material, board control, resource value and game-specific objectives. Distinguish immediate outcomes from long-term strategic utility. Compare candidate auto battler purchases or formations against the same sampled opponent population where practical, report uncertainty, and allow agents to explore synergy hypotheses rather than assume the highest immediate win rate is optimal. An agent could request 1,000 battle rollouts, compare formations, or inspect potential synergies between its team and available shop units. The LLM proposes and interprets strategies; the engine performs reliable quantitative work. Neither strong play nor exact strategic expected value is guaranteed.

Additional applications include automated playtesting, balancing, coaching, tutorials, rapid rules prototyping, and AI-assisted content generation. Semantic abilities may eventually support custom miniature rosters and ability-cost analysis, but deriving fair point values is a separate empirical problem, not an automatic consequence of inspectability.

### Information-safe agent and simulation protocol

```mermaid
sequenceDiagram
  participant A as Agent
  participant G as Authorised gateway
  participant B as Belief sampler
  participant S as Isolated simulator
  A->>G: Observe and discover legal choices
  G-->>A: Permitted observation and action schemas
  A->>G: Compare candidate choices
  G->>B: Sample worlds consistent with observation
  B->>S: Hypothetical worlds and candidate policies
  S-->>G: Aggregate outcomes and uncertainty
  G-->>A: Permitted analysis
  A->>G: Commit selected action
  G->>G: Revalidate against live state
```

```text
compare(observation, candidates, belief, seeds):
  for seed in seeds:
    world = belief.sample(observation, seed)
    for candidate in candidates:
      result = rollout(clone(world), candidate, opponentPolicy, seed)
      accumulate utility and outcome statistics
  return means, uncertainty, sample counts and assumptions
```

Never initialise this routine from hidden authoritative facts unavailable to the player. If no suitable belief model exists, report that limitation rather than silently using privileged state. Shared samples can reduce comparison variance; uncertainty estimates must account for the sampling design. Exact expected utility requires explicit probabilities and a utility function; Monte Carlo estimates are not exact values. Agent timeouts, token budgets and simulation limits belong outside the rules kernel.

## 10. Documentation as a product surface

The documentation site is a first-class deliverable, not an afterthought. Organise it around the mental model and practical problems:

- Foundations and architectural guarantees.
- Exhaustive primitive/API reference with semantics, constraints and examples.
- Mechanics cookbook: auctions, combat, drafting, markets, reactions and scoring.
- Game patterns: sequential, simultaneous, asynchronous and automated simulation.
- Complete executable reference games with rule-to-code explanations.
- AI integration, information boundaries, simulation and evaluation.
- Custom mechanics, limitations, debugging and anti-patterns.

Publish versioned Markdown, llms.txt and llms-full.txt, searchable API manifests and machine-readable primitive metadata. Compile and test documentation examples in CI. Generate reference material from schemas and metadata where useful, but hand-author conceptual explanations and design guidance. Keep documentation and release versions aligned.

## 11. Rulebook-to-prototype workflow

1. Identify entities, state, objectives, decisions and resolution order from the rulebook.
2. Map rules to documented primitives and implement necessary custom mechanics.
3. Record ambiguous rules, assumptions and source references; request human clarification where material.
4. Generate TypeScript definitions and tests from worked examples and invariants.
5. Compile, validate and run complete simulated games.
6. Expose the result through the generic inspector and attach agents through the standard protocol.

Rules should optionally carry source document, page, section and stable identifiers. Link tests and execution traces to these identifiers to support coverage reviews, explanations and rulebook revisions. Compilation and successful simulations do not establish rulebook conformance; independent tests and human review remain important.

### Illustrative rule trace

```typescript
const EndOfRoundScoring = Rule.make({
  id: "scoring.endOfRound",
  source: { document: "rulebook", page: 12, section: "Scoring Objectives" },
  description: "Players gain two victory points per controlled objective.",
  resolve: Scoring.awardPerControlledObjective(2)
})
```

Traceability should help identify unimplemented rules, missing tests, assumptions, affected mechanics after revisions and explanations of actual outcomes. Source references are evidence links, not proof of correctness.

### Implementation-agent verification loop

```mermaid
flowchart TD
  R[Rulebook] --> M[Rule inventory and ambiguity log]
  D[Versioned framework docs] --> I[TypeScript implementation]
  M --> I
  M --> T[Independent rule fixtures]
  I --> C[Compile and validate IR]
  C --> V[Conformance and invariant tests]
  T --> V
  V -->|Failure| I
  V -->|Pass| S[Simulate complete games]
  S -->|Failure| I
  S -->|Pass| P[Playable generic inspector]
  M -->|Material ambiguity| H[Human clarification]
  H --> M
```

Example conformance fixture (pseudocode):

```typescript
scenario("sealed bids remain private until resolution", () => {
  const session = fixtureAuction({ balances: [10, 10] })
  submit(session, "A", { bid: 4 })
  assertNotVisible(observe(session, "B"), { player: "A", bid: 4 })
  submit(session, "B", { bid: 7 })
  assertWinner(session, "B")
  assertPayment(session, "B", 4) // second-price fixture
  assertReplayEquivalent(session)
})
```

Also test duplicate submissions, snapshot recovery at every blocking boundary, illegal choices leaving state unchanged, tie policies, random-outcome replay, hidden information in errors and logs, trigger cycles and nested simulation isolation. These fixtures are illustrative, not executed tests.

## 12. Universal inspector and tooling

Provide a generic development client or CLI that exposes permitted state, entities, pending decisions, dependent selections, event history and simulation controls. Generate inputs from schemas: numeric controls, entity selection, enums, coordinates, ordering and confirmation. It is the game equivalent of an interactive API explorer, not a replacement for bespoke game UX.

Developer tools should eventually support snapshots, replay, branching, rule traces, trigger graphs, probability analysis, automated playtesting and balance experiments. Privileged inspection must be explicitly separate from player-facing views.

The inspector should support generic entity lists, numeric inputs, enums, multi-select, coordinates or grids, reorderable lists and confirmation/cancellation. A game with unusual spatial requirements may need a custom visual adapter, but basic rules interaction should remain possible through the common protocol. If the inspector cannot discover a decision, investigate whether agents face the same limitation.

## 13. Proposed module boundaries

These are conceptual boundaries; start with fewer physical packages until APIs stabilise.

```text
core/           state, instruction model, transition semantics
flow/           resumable game programs and scheduling
decisions/      collection, validation and conflict resolution
actions/        typed intents and dependent selections
events/         deterministic event and trigger queue
mechanics/      reusable domain primitives
probability/    distributions and chance resolution
simulation/     branching, nested execution and rollouts
evaluation/     utility, heuristics and metrics
information/    observations, visibility and beliefs
agents/         common participant protocol
agents-llm/     provider-neutral LLM integration
agents-search/  conventional search policies
multiplayer/    authoritative sessions and transport adapters
persistence/    snapshots, logs and recovery
build/          IR extraction and projections
devtools/       inspector, replay and analysis
docs/           human and machine-readable documentation
examples/       executable reference games and conformance tests
```

No rendering framework or model provider belongs in the core. Turns, auctions and battles should be compositions rather than separate engines.

## 14. Delivery roadmap

| Stage | Reference games or scenarios | Acceptance focus |
| --- | --- | --- |
| 1. Kernel | Tic-tac-toe | Typed state, legal actions, deterministic replay, generic inspector, minimal docs |
| 2. Chance | Can't Stop | Repeated decisions, explicit dice, rollouts and expected-value analysis |
| 3. Information | Love Letter | Hidden state, player views, information-safe agents and logs |
| 4. Collective decisions | Modern Art; 7 Wonders-style drafting | Auction formats, simultaneous collection, deadlines and conflict resolution |
| 5. Automated resolution | RoboRally; Super Auto Pets-style battle | Secret programming, nested simulation, triggers and event traces |
| 6. Complex flow | Small fantasy skirmish; racing manager | Reactions, interrupts, hybrid mechanics, persistence and asynchronous multiplayer |
| 7. Generalisation | Independently selected rulebooks | Rulebook-to-prototype benchmark, stable IR, improved docs and agent tooling |

Documentation, conformance tests and basic agent support should develop alongside each stage, not wait until the end. Reference games may be reduced original test fixtures inspired by these patterns where licensing or scope warrants it.

## 15. Success measures

Benchmark multiple coding agents using only a rulebook and released documentation, without access to reference implementations. Measure compilation, independent rule-conformance tests, complete games, invalid API calls, custom code required, human interventions, elapsed time and token usage. Use held-out games to reduce overfitting to examples.

For playing agents, measure legal-action rate, win rates against baselines, simulation throughput, latency, token cost and information-boundary compliance. For the engine, test replay equivalence, snapshot recovery, deterministic trigger order, concurrent submissions, hidden-information leakage, termination and performance. Treat documentation failures as API feedback.

## 16. Open questions and risks

- How much of the IR should be executable independently of TypeScript, and how should custom mechanics declare capabilities?
- What is the smallest useful flow instruction set, and how are continuations versioned across game updates?
- How should simultaneous effects, replacement effects, nested interrupts and conflicting parallel flows be ordered?
- Which probability representations support exact enumeration without excessive complexity?
- How should belief models and information-safe simulation be specified and tested?
- What are the performance costs of Effect and immutable state in large rollouts? Profile before optimising.
- How should untrusted game definitions and LLM-generated code be isolated?
- Which mechanics deserve core abstractions versus cookbook examples?
- How much generic UI is necessary to validate spatial or highly specialised games?
- How should independently authored rule-conformance tests and ambiguous rule interpretations be maintained?

The APIs and package layout are unvalidated proposals. The primary risk is overengineering a universal DSL before proving the kernel on representative games. Prototype serializable continuations, simultaneous resolution, deterministic triggers and information-safe simulation early. Expand the abstraction set only when real implementations expose a need.

## 17. Definition of success

A human or LLM can author a game in TypeScript using documented primitives, derive an inspectable game representation, run it headlessly, play it through a generic client, attach human or AI participants, simulate alternatives and replay outcomes — without reimplementing infrastructure for each game.

The framework should be easy for an LLM to understand because it is explicit, composable and predictable, not because it sacrifices the expressiveness or ergonomics of TypeScript. That same quality should make it an exceptionally productive framework for human developers.


## Appendix: implementation guidance status

The diagrams and pseudocode elaborate the existing architecture; they do not introduce new agreed public APIs. Mermaid diagrams have not been rendered or syntax-tested, TypeScript snippets are illustrative and not compiled, and the linked prior-art project URLs have not been live-verified. Validate these during the kernel prototype.
