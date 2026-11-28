import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect, Exit, Schema } from "effect"
import {
  buildDependencyGraph,
  ChanceService,
  createSession,
  defineAction,
  defineGame,
  deserializeSnapshot,
  Distribution,
  EventVisibility,
  extractApiSymbolsFromDts,
  firstLegalPolicy,
  Flow,
  formatDependencyGraphMermaid,
  formatDependencyGraphText,
  generateDocsSiteFiles,
  initGame,
  inspectGame,
  observeSnapshot,
  projectEventsForViewer,
  projectGameSummary,
  renderMarkdown,
  Replacement,
  replayGame,
  resolveTriggerQueue,
  runRollouts,
  serializeSnapshot,
  submitCommand,
  Viewer,
  type GameDefinition,
  type Json
} from "../src/index.js"
import {
  AutoBattlerCombatGame,
  AutoBattlerGame,
  makeAutoBattlerGame
} from "../src/examples/auto-battler.js"
import {
  makeRoboRallyGame,
  RoboRallyGame
} from "../src/examples/roborally.js"
import { TicTacToeGame } from "../src/examples/tic-tac-toe.js"

const runSeeded = <A, E>(effect: Effect.Effect<A, E, ChanceService>) =>
  Effect.runPromise(effect.pipe(Effect.provide(ChanceService.seeded)))

const runSeededExit = <A, E>(effect: Effect.Effect<A, E, ChanceService>) =>
  Effect.runPromiseExit(effect.pipe(Effect.provide(ChanceService.seeded)))

test("Stage 5: deterministic trigger queue enforces priority, replacement, cancellation, snapshot semantics, and budget guards", async () => {
  // 1. Priority ordering (virtualTime ASC, priority DESC, fifo/ruleId tie-break) + Replacement.cancel & replace
  interface QState {
    readonly log: readonly string[]
    readonly value: number
  }
  const res = await Effect.runPromise(
    resolveTriggerQueue<QState>({
      world: { log: [], value: 0 },
      initialEvents: [
        { type: "Ping", payload: { tag: "t10" }, virtualTime: 10, priority: 10 },
        { type: "Ping", payload: { tag: "t0-low" }, virtualTime: 0, priority: 1 },
        { type: "Ping", payload: { tag: "t0-high" }, virtualTime: 0, priority: 5 },
        { type: "CancelledPing", payload: { tag: "drop" }, virtualTime: 0, priority: 10 },
        { type: "DoublePing", payload: { tag: "expand" }, virtualTime: 0, priority: 8 }
      ],
      replacements: [
        {
          id: "cancelRule",
          description: "Cancels CancelledPing",
          onEvent: "CancelledPing",
          apply: () => Replacement.cancel("Blocked by cancelRule")
        },
        {
          id: "doubleRule",
          description: "Replaces DoublePing with two Ping events",
          onEvent: "DoublePing",
          produces: ["Ping"],
          apply: () =>
            Replacement.replace([
              { type: "Ping", payload: { tag: "rep-1" }, priority: 8 },
              { type: "Ping", payload: { tag: "rep-2" }, priority: 8 }
            ])
        }
      ],
      handlers: [
        {
          id: "handlePing",
          description: "Records ping tags",
          eventType: "Ping",
          apply: (w, ev) => ({
            world: {
              log: [...w.log, (ev.payload as { tag: string }).tag],
              value: w.value + 1
            }
          })
        }
      ]
    })
  )

  assert.equal(res.status, "drained")
  assert.deepEqual(res.world.log, ["rep-1", "rep-2", "t0-high", "t0-low", "t10"])
  assert.equal(res.trace.some((e) => e.type === "EventCancelled"), true)
  assert.equal(res.trace.some((e) => e.type === "EventReplaced"), true)

  // 2. Simultaneous trigger semantics: "snapshot" vs "sequential"
  const runSemantics = (mode: "sequential" | "snapshot") =>
    Effect.runPromise(
      resolveTriggerQueue<{ readonly count: number; readonly observed: readonly number[] }>({
        world: { count: 10, observed: [] },
        initialEvents: [{ type: "Pulse", payload: null }],
        triggers: [
          {
            id: "trigA",
            description: "Adds 5 and records snapshot count",
            onEvent: "Pulse",
            priority: 10,
            apply: (w, _ev, ctx) => ({
              world: {
                count: w.count + 5,
                observed: [...w.observed, ctx.snapshotWorld.count]
              }
            })
          },
          {
            id: "trigB",
            description: "Only fires if count === 10 in its evaluation world, adds 3",
            onEvent: "Pulse",
            priority: 10,
            condition: (w) => w.count === 10,
            apply: (w, _ev, ctx) => ({
              world: {
                count: w.count + 3,
                observed: [...w.observed, ctx.snapshotWorld.count]
              }
            })
          }
        ],
        policy: { simultaneousSemantics: mode }
      })
    )

  const seqRes = await runSemantics("sequential")
  // Under sequential: trigA mutates count to 15 first, so trigB's condition (count === 10) is false!
  assert.equal(seqRes.world.count, 15)
  assert.deepEqual(seqRes.world.observed, [10])

  const snapRes = await runSemantics("snapshot")
  // Under snapshot: both trigA and trigB evaluate against the shared pre-tier snapshot (count === 10)!
  assert.equal(snapRes.world.count, 18)
  assert.deepEqual(snapRes.world.observed, [10, 10])

  // 3. Cycle / budget guards: error mode fails with TriggerBudgetExceededError; stalemate returns explicit stalemate
  const infiniteTrigger = {
    id: "loopTrig",
    description: "Re-emits Loop forever",
    onEvent: "Loop",
    produces: ["Loop"],
    apply: (w: { n: number }) => ({
      world: { n: w.n + 1 },
      emittedEvents: [{ type: "Loop", payload: null }]
    })
  }

  const budgetErrExit = await Effect.runPromiseExit(
    resolveTriggerQueue({
      world: { n: 0 },
      initialEvents: [{ type: "Loop" }],
      triggers: [infiniteTrigger],
      policy: { maxEvents: 10, onBudgetExceeded: "error" }
    })
  )
  assert.equal(Exit.isFailure(budgetErrExit), true)
  assert.match(String(budgetErrExit), /TriggerBudgetExceededError/)

  const stalemateRes = await Effect.runPromise(
    resolveTriggerQueue({
      world: { n: 0 },
      initialEvents: [{ type: "Loop" }],
      triggers: [infiniteTrigger],
      policy: { maxEvents: 10, onBudgetExceeded: "stalemate" }
    })
  )
  assert.equal(stalemateRes.status, "stalemate")
  assert.equal(stalemateRes.processedEvents, 10)
  assert.equal(stalemateRes.remainingQueue.length > 0, true)

  // Replacement cycle guard (maxReplacementDepth)
  const repCycleExit = await Effect.runPromiseExit(
    resolveTriggerQueue({
      world: {},
      initialEvents: [{ type: "Echo" }],
      replacements: [
        {
          id: "infiniteReplace",
          description: "Replaces Echo with Echo",
          onEvent: "Echo",
          produces: ["Echo"],
          apply: () => Replacement.replace([{ type: "Echo" }])
        }
      ],
      policy: { maxReplacementDepth: 5, maxEvents: 100 }
    })
  )
  assert.equal(Exit.isFailure(repCycleExit), true)
  assert.match(String(repCycleExit), /TriggerBudgetExceededError/)

  // 4. Payload isolation: mutating input payload after enqueue does not affect queued event
  const mutablePayload = { amount: 5 }
  const isolatedRes = await Effect.runPromise(
    resolveTriggerQueue<{ readonly seen: number }>({
      world: { seen: 0 },
      initialEvents: [{ type: "Set", payload: mutablePayload }],
      handlers: [
        {
          id: "hSet",
          description: "Captures amount",
          eventType: "Set",
          apply: (_w, ev) => ({ world: { seen: (ev.payload as { amount: number }).amount } })
        }
      ]
    })
  )
  mutablePayload.amount = 999
  assert.equal(isolatedRes.world.seen, 5)
})

test("Stage 5: mechanic dependency graph detects synergies, cycles, and renders Mermaid & text", async () => {
  const combatManifest = inspectGame(AutoBattlerCombatGame)
  const graph = combatManifest.dependencyGraph

  assert.equal(graph.nodes.length > 0, true)
  assert.equal(graph.edges.length > 0, true)

  // Synergy: cricketSummonBee --(UnitSummoned)--> horseSummonBuff & soulCollectorSummonBuff
  const hasHorseSynergy = graph.synergies.some(
    (s) =>
      s.producerId === "cricketSummonBee" &&
      s.viaEvent === "UnitSummoned" &&
      s.consumerId === "horseSummonBuff"
  )
  const hasCollectorSynergy = graph.synergies.some(
    (s) =>
      s.producerId === "cricketSummonBee" &&
      s.viaEvent === "UnitSummoned" &&
      s.consumerId === "soulCollectorSummonBuff"
  )
  assert.equal(hasHorseSynergy, true)
  assert.equal(hasCollectorSynergy, true)

  // Cycle: DamageApplied -> handleDamageApplied -> UnitFainted -> hedgehogSplash -> DamageApplied
  assert.equal(graph.cycles.length > 0, true)

  const mermaid = formatDependencyGraphMermaid(graph)
  assert.match(mermaid, /^flowchart LR/m)
  assert.match(mermaid, /UnitSummoned/)
  assert.match(mermaid, /soulCollectorSummonBuff/)

  const text = formatDependencyGraphText(graph)
  assert.match(text, /Synergies:/)
  assert.match(text, /Potential Cycles:/)

  // Also test standalone buildDependencyGraph with custom producers
  const customGraph = buildDependencyGraph({
    producers: [{ id: "Necromancer", description: "Summons skeleton", emits: ["UnitSummoned"] }],
    triggers: [
      {
        id: "SoulCollector",
        description: "Buffs on summon",
        onEvent: "UnitSummoned",
        produces: ["BuffApplied"],
        apply: (w) => ({ world: w })
      }
    ]
  })
  assert.equal(customGraph.synergies.length, 1)
  assert.equal(customGraph.synergies[0]!.producerId, "Necromancer")
  assert.equal(customGraph.synergies[0]!.consumerId, "SoulCollector")
  assert.deepEqual(customGraph.synergies[0]!.resultingEvents, ["BuffApplied"])
})

test("Stage 5: Flow.simulate validates references, isolates child state, supports child Chance/Decisions, and replays identically under live randomness", async () => {
  const numWorld = Schema.Struct({ n: Schema.Int }) as unknown as Schema.Codec<
    { n: number },
    Json,
    never,
    never
  >

  // 1. defineGame rejects unknown or prototype-key ("constructor") simulation references
  const badSimExit = await Effect.runPromiseExit(
    defineGame({
      id: "bad-sim-ref",
      version: "1.0.0",
      description: "Invalid simulation reference",
      worldSchema: numWorld,
      initialWorld: () => ({ n: 0 }),
      flow: Flow.simulate("s1", "constructor"),
      actions: [],
      decisions: []
    })
  )
  assert.equal(Exit.isFailure(badSimExit), true)
  assert.match(String(badSimExit), /InvalidFlowProgramError/)

  // 2. Child game with internal Chance + Decision window driven by policy
  const rollChildAct = defineAction({
    id: "double",
    description: "Double rolled number",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<Record<string, never>, Json, never, never>,
    legalPayloads: () => [{}],
    apply: (w: { n: number }) => ({ world: { n: w.n * 2 } })
  })

  const childGame = await Effect.runPromise(
    defineGame({
      id: "child-chance-decision",
      version: "1.0.0",
      description: "Child game with chance + decision",
      worldSchema: numWorld,
      initialWorld: () => ({ n: 0 }),
      flow: Flow.sequence(
        "c.root",
        Flow.chance("c.roll", { distributionId: "d6", handlerId: "setRoll" }),
        Flow.decision("c.act", "chooseDouble"),
        Flow.complete("c.done")
      ),
      actions: [rollChildAct],
      decisions: [
        {
          id: "chooseDouble",
          description: "Double the roll",
          participants: () => ["Bot"],
          actions: ["double"]
        }
      ],
      distributions: [Distribution.dice("d6", 1, 6)],
      chanceHandlers: [
        {
          id: "setRoll",
          description: "Adds roll to starting value",
          apply: (w, roll: readonly number[]) => ({ world: { n: w.n + roll[0]! } })
        }
      ]
    })
  )

  // Missing policy on decision-bearing child fails cleanly with NestedSimulationError
  const noPolicyParent = await Effect.runPromise(
    defineGame({
      id: "no-policy-parent",
      version: "1.0.0",
      description: "Missing child policy check",
      worldSchema: numWorld,
      initialWorld: () => ({ n: 10 }),
      flow: Flow.sequence("p.root", Flow.simulate("p.sim", "runChild"), Flow.complete("p.done")),
      actions: [],
      decisions: [],
      simulations: [
        {
          id: "runChild",
          description: "Run child without policy",
          childGame,
          createChildWorld: (p) => ({ n: p.n }),
          extractResult: (snap) => snap.world.n,
          applyResult: (_p, res) => ({ world: { n: res } })
        }
      ]
    })
  )
  const noPolExit = await runSeededExit(initGame(noPolicyParent))
  assert.equal(Exit.isFailure(noPolExit), true)
  assert.match(String(noPolExit), /NestedSimulationError/)

  // With policy + ChanceService.live: parent replays identically from ReplayLog!
  const withPolicyParent = await Effect.runPromise(
    defineGame({
      id: "policy-parent",
      version: "1.0.0",
      description: "Parent with nested child chance + policy",
      worldSchema: numWorld,
      initialWorld: () => ({ n: 10 }),
      flow: Flow.sequence("p.root", Flow.simulate("p.sim", "runChild"), Flow.complete("p.done")),
      actions: [],
      decisions: [],
      simulations: [
        {
          id: "runChild",
          description: "Run child with firstLegalPolicy",
          childGame,
          policy: firstLegalPolicy(),
          includeChildTrace: true,
          createChildWorld: (p) => ({ n: p.n }),
          extractResult: (snap) => snap.world.n,
          applyResult: (_p, res) => ({ world: { n: res } })
        }
      ]
    })
  )

  const liveSession = await Effect.runPromise(
    createSession(withPolicyParent).pipe(Effect.provide(ChanceService.live))
  )
  const liveSnap = await Effect.runPromise(liveSession.getSnapshot())
  const liveEvents = await Effect.runPromise(liveSession.getEvents())
  const liveLog = await Effect.runPromise(liveSession.getReplayLog())

  assert.equal(liveSnap.status, "finished")
  // (10 + [1..6]) * 2 is always even in [22..32]
  assert.equal(liveSnap.world.n >= 22 && liveSnap.world.n <= 32 && liveSnap.world.n % 2 === 0, true)
  assert.equal(liveEvents.some((e) => e.type === "SimulationCompleted"), true)
  assert.equal(liveEvents.some((e) => e.type.startsWith("sim:runChild:")), true)

  const replayed = await Effect.runPromise(replayGame(withPolicyParent, liveLog))
  assert.deepEqual(replayed.snapshot.world, liveSnap.world)
  assert.deepEqual(replayed.events, liveEvents)
})

test("Stage 5: RoboRally executes secret programming, priority resolution, shield replacement, hazards, deadlines, and exact replay", async () => {
  const rrGame = makeRoboRallyGame({ maxRounds: 2, deadlineMs: 10_000 })
  const session = await runSeeded(createSession(rrGame, { seed: 42 }))

  // Round 1: verify secret hands & private pending submissions
  const snap0 = await Effect.runPromise(session.getSnapshot())
  const win1 = snap0.pending[0]!.windowId

  const alphaObs0 = observeSnapshot(rrGame, snap0, Viewer.player("Alpha"))
  const betaObs0 = observeSnapshot(rrGame, snap0, Viewer.player("Beta"))
  const pubObs0 = observeSnapshot(rrGame, snap0, Viewer.public)

  assert.equal(Array.isArray(alphaObs0.observation.robots["Alpha"]!.hand), true)
  assert.equal(alphaObs0.observation.robots["Beta"]!.hand, "[HIDDEN]")
  assert.equal(betaObs0.observation.robots["Alpha"]!.hand, "[HIDDEN]")
  assert.equal(pubObs0.observation.robots["Alpha"]!.hand, "[HIDDEN]")

  // Alpha submits secretly -> Beta cannot see Alpha's pending program
  await runSeeded(
    session.submit({
      id: "r1-alpha",
      windowId: win1,
      playerId: "Alpha",
      actionId: "programRegisters",
      payload: { r1: 0, r2: 1, r3: 2 }
    })
  )
  const snapMid = await Effect.runPromise(session.getSnapshot())
  const betaMid = observeSnapshot(rrGame, snapMid, Viewer.player("Beta"))
  assert.deepEqual(betaMid.pendingWindows[0]!.submissions, {})

  // Beta submits -> triggers deterministic 3-register resolution
  await runSeeded(
    session.submit({
      id: "r1-beta",
      windowId: win1,
      playerId: "Beta",
      actionId: "programRegisters",
      payload: { r1: 1, r2: 2, r3: 3 }
    })
  )

  const snapR2 = await Effect.runPromise(session.getSnapshot())
  const eventsR1 = await Effect.runPromise(session.getEvents())
  assert.equal(eventsR1.some((e) => e.type === "ProgramLocked"), true)
  assert.equal(eventsR1.some((e) => e.type === "ExecuteRegister"), true)
  assert.equal(eventsR1.some((e) => e.type === "LaserFired"), true)

  // Round 2: trigger deadline (timeout defaultAction programs both robots automatically!)
  if (snapR2.status === "waiting") {
    await runSeeded(
      session.triggerDeadline({
        id: "r2-deadline",
        windowId: snapR2.pending[0]!.windowId,
        observedAtMs: 10_000
      })
    )
  }

  const finalSnap = await Effect.runPromise(session.getSnapshot())
  const finalEvents = await Effect.runPromise(session.getEvents())
  assert.equal(finalSnap.status, "finished")

  // Verify exact deterministic replay including hidden deal, private programs, trigger traces, and deadline
  const log = await Effect.runPromise(session.getReplayLog())
  const replayed = await Effect.runPromise(replayGame(rrGame, log))
  assert.deepEqual(replayed.snapshot.world, finalSnap.world)
  assert.deepEqual(replayed.events, finalEvents)

  // Verify RoboRally manifest exposes dependency graph with ShieldAbsorbReplacement
  const rrManifest = inspectGame(RoboRallyGame)
  assert.equal(
    rrManifest.dependencyGraph.nodes.some((n) => n.label === "ShieldAbsorbReplacement"),
    true
  )
})

test("Stage 5: Auto Battler runs standalone battles and full nested Flow.simulate seasons with team persistence and exact replay", async () => {
  // 1. Standalone battle test: Cricket + Horse + SoulCollector + Melon Armor replacement
  const customBattle = await runSeeded(
    initGame(AutoBattlerCombatGame, {
      seed: 1,
      initialWorld: {
        round: 1,
        playerTeam: [
          { uid: "p-0", side: "player", species: "Cricket", attack: 1, health: 2, armor: 0 },
          { uid: "p-1", side: "player", species: "Horse", attack: 2, health: 2, armor: 4 },
          { uid: "p-2", side: "player", species: "SoulCollector", attack: 2, health: 3, armor: 0 }
        ],
        opponentTeam: [
          { uid: "o-0", side: "opponent", species: "Ant", attack: 2, health: 2, armor: 0 },
          { uid: "o-1", side: "opponent", species: "Mosquito", attack: 2, health: 2, armor: 0 }
        ],
        clashCount: 0,
        maxClashes: 30,
        nextSummonSeq: 1,
        winner: null,
        stalemate: false,
        battleLog: []
      }
    })
  )

  assert.equal(customBattle.snapshot.status, "finished")
  assert.equal(customBattle.snapshot.world.winner, "player")
  // Cricket fainted -> summoned Bee -> Horse & SoulCollector triggered BuffApplied; Melon Armor replaced damage!
  assert.equal(customBattle.events.some((e) => e.type === "UnitSummoned"), true)
  assert.equal(customBattle.events.some((e) => e.type === "BuffApplied"), true)
  assert.equal(customBattle.events.some((e) => e.type === "EventReplaced"), true)
  assert.equal(customBattle.events.some((e) => e.type === "ArmorBroken"), true)

  // 2. Full nested Flow.simulate season in AutoBattlerGame
  const seasonGame = makeAutoBattlerGame({ targetTrophies: 2, maxRounds: 4 })
  const session = await runSeeded(createSession(seasonGame, { seed: 7 }))

  let stepNum = 0
  let snapshotAfterR1: string | null = null
  while (true) {
    const snap = await Effect.runPromise(session.getSnapshot())
    if (snap.status === "finished") break
    const win = snap.pending[0]!
    // Buy pets while affordable and team < 3, else start battle!
    if (snap.world.gold >= 3 && snap.world.team.length < 3 && snap.world.shop.length > 0) {
      stepNum++
      await runSeeded(
        session.submit({
          id: `buy-${stepNum}`,
          windowId: win.windowId,
          playerId: "Player",
          actionId: "buyPet",
          payload: { shopIndex: 0 }
        })
      )
    } else {
      const teamBeforeBattle = [...snap.world.team]
      stepNum++
      await runSeeded(
        session.submit({
          id: `fight-${stepNum}`,
          windowId: win.windowId,
          playerId: "Player",
          actionId: "endShop",
          payload: {}
        })
      )
      const afterBattle = await Effect.runPromise(session.getSnapshot())
      // Combat damage must NEVER corrupt persistent team in parent world!
      assert.deepEqual(afterBattle.world.team, teamBeforeBattle)
      assert.equal(afterBattle.world.history.length >= 1, true)
      if (snapshotAfterR1 === null && afterBattle.status === "waiting") {
        snapshotAfterR1 = await Effect.runPromise(
          serializeSnapshot(seasonGame, afterBattle)
        )
      }
    }
  }

  const finalSnap = await Effect.runPromise(session.getSnapshot())
  const finalEvents = await Effect.runPromise(session.getEvents())
  assert.equal(finalSnap.status, "finished")
  assert.equal(finalSnap.world.history.length >= 2, true)
  assert.equal(finalEvents.some((e) => e.type === "SimulationCompleted"), true)
  assert.equal(finalEvents.some((e) => e.type === "BattleSettled"), true)
  assert.equal(finalEvents.some((e) => e.type.startsWith("sim:resolveBattle:")), true)

  // Verify snapshot deserialization mid-season preserves continuation cleanly
  if (snapshotAfterR1 !== null) {
    const restored = await Effect.runPromise(deserializeSnapshot(seasonGame, snapshotAfterR1))
    assert.equal(restored.status, "waiting")
    assert.equal(restored.world.history.length, 1)
  }

  // Verify exact deterministic replay of the entire nested-simulation season
  const log = await Effect.runPromise(session.getReplayLog())
  const replayed = await Effect.runPromise(replayGame(seasonGame, log))
  assert.deepEqual(replayed.snapshot.world, finalSnap.world)
  assert.deepEqual(replayed.events, finalEvents)

  // Verify isolated rollouts complete cleanly on AutoBattlerGame
  const abInit = await runSeeded(initGame(AutoBattlerGame, { seed: 3 }))
  const abRollouts = await Effect.runPromise(
    runRollouts(AutoBattlerGame, abInit.snapshot, {
      perspectivePlayerId: "Player",
      samples: 3,
      baseSeed: 11,
      maxDecisions: 80,
      evaluate: (s) => s.world.trophies
    })
  )
  assert.equal(abRollouts.completedSamples, 3)
  assert.equal(abRollouts.truncatedSamples, 0)

  // Summary includes SIMULATIONS section
  assert.match(projectGameSummary(AutoBattlerGame), /SIMULATIONS/)
})

test("Stage 5: local API docs site generator extracts declarations, renders Markdown safely, and emits complete offline site", async () => {
  const sampleDts = `
/**
 * Resolves a deterministic priority queue.
 */
export declare const resolveTriggerQueue: <S>(input: TriggerQueueInput<S>) => Effect.Effect<S>;

/**
 * Typed trigger budget error.
 */
export declare class TriggerBudgetExceededError {
  readonly limit: number;
}

export interface SampleConfig {
  readonly enabled: boolean;
}

export type SampleAlias = "a" | "b";
`
  const extracted = extractApiSymbolsFromDts("events", "events/index.d.ts", sampleDts)
  assert.equal(extracted.length, 4)
  assert.equal(extracted[0]!.name, "resolveTriggerQueue")
  assert.equal(extracted[0]!.kind, "const")
  assert.match(extracted[0]!.description, /Resolves a deterministic priority queue/)
  assert.equal(extracted[1]!.name, "TriggerBudgetExceededError")
  assert.equal(extracted[1]!.kind, "class")
  assert.equal(extracted[2]!.name, "SampleConfig")
  assert.equal(extracted[2]!.kind, "interface")
  assert.equal(extracted[3]!.name, "SampleAlias")
  assert.equal(extracted[3]!.kind, "type")

  // Markdown rendering safely escapes raw HTML tags while formatting headings, code, and tables
  const html = renderMarkdown(
    "# Hello <script>alert(1)</script>\n\nUse `resolveTriggerQueue`.\n\n| ColA | ColB |\n|---|---|\n| 1 | 2 |"
  )
  assert.equal(html.includes("<script>"), false)
  assert.equal(html.includes("&lt;script&gt;"), true)
  assert.equal(html.includes("<code>resolveTriggerQueue</code>"), true)
  assert.equal(html.includes("<table>"), true)

  // Generate full in-memory docs site across modules & reference games
  const site = generateDocsSiteFiles({
    packageName: "ludic",
    packageVersion: "0.1.0",
    description: "Test docs site",
    modules: [
      {
        id: "events",
        title: "Events",
        importPath: "ludic/events",
        summary: "Deterministic trigger queue",
        dtsFiles: [{ fileName: "events/index.d.ts", content: sampleDts }]
      }
    ],
    games: [TicTacToeGame, RoboRallyGame, AutoBattlerGame, AutoBattlerCombatGame],
    guideMarkdown: "# Guide\n\nWelcome to **Ludic**.",
    planMarkdown: "# Plan\n\n- Stage 5",
    llmsText: "# ludic\n\nCompact index"
  })

  assert.equal(site.stats.moduleCount, 1)
  assert.equal(site.stats.symbolCount, 4)
  assert.equal(site.stats.gameCount, 4)
  assert.ok(site.files["index.html"])
  assert.ok(site.files["style.css"])
  assert.ok(site.files["search-data.js"])
  assert.ok(site.files["api-manifest.json"])
  assert.ok(site.files["guide.html"])
  assert.ok(site.files["plan.html"])
  assert.ok(site.files["llms.html"])
  assert.ok(site.files["modules/events.html"])
  assert.ok(site.files["games/critter-clash.html"])
  assert.ok(site.files["games/critter-clash-battle.html"])
  assert.ok(site.files["games/roborally-factory.html"])

  // Verify nested simulation link & dependency graph appear in generated game HTML
  assert.match(site.files["games/critter-clash.html"]!, /critter-clash-battle\.html/)
  assert.match(site.files["games/critter-clash-battle.html"]!, /soulCollectorSummonBuff/)
  assert.match(site.files["games/critter-clash-battle.html"]!, /flowchart LR/)
  assert.match(site.files["search-data.js"]!, /resolveTriggerQueue/)

  // api-manifest.json is valid JSON containing modules and games
  const parsedManifest = JSON.parse(site.files["api-manifest.json"]!) as {
    readonly modules: readonly unknown[]
    readonly games: readonly unknown[]
  }
  assert.equal(parsedManifest.modules.length, 1)
  assert.equal(parsedManifest.games.length, 4)
})

test("Stage 5 Round 1 regressions: S1-S14 hardening across kernel, trigger queue, RoboRally, Auto Battler, and docs site", async () => {
  // S1: Failed child simulation with Schema.Json and identity createChildWorld cannot mutate parent snapshot
  const jsonWorldCodec = Schema.Json as unknown as Schema.Codec<Json, Json, never, never>
  const mutatingFailingChild = await Effect.runPromise(
    defineGame({
      id: "mutating-child",
      version: "1.0.0",
      description: "Mutates nested state then fails",
      worldSchema: jsonWorldCodec,
      initialWorld: () => ({ nested: { x: 0 } }),
      flow: Flow.sequence(
        "mc.root",
        Flow.transition("mc.mutate", "mutate"),
        Flow.decision("mc.block", "neverResolved")
      ),
      actions: [
        defineAction({
          id: "a",
          description: "a",
          paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<Record<string, never>, Json, never, never>,
          apply: (w: Json) => ({ world: w })
        })
      ],
      decisions: [
        { id: "neverResolved", description: "blocks", participants: () => ["P"], actions: ["a"] }
      ],
      transitions: [
        {
          id: "mutate",
          description: "mutates nested object in place",
          apply: (w) => {
            ;(w as { nested: { x: number } }).nested.x = 7
            return { world: w }
          }
        }
      ]
    })
  )
  const parentWithMutatingChild = await Effect.runPromise(
    defineGame({
      id: "parent-s1",
      version: "1.0.0",
      description: "Parent rollback check",
      worldSchema: jsonWorldCodec,
      initialWorld: () => ({ nested: { x: 0 } }),
      flow: Flow.sequence(
        "p1.root",
        Flow.decision("p1.go", "trigger"),
        Flow.simulate("p1.sim", "runBad"),
        Flow.complete("p1.done")
      ),
      actions: [
        defineAction({
          id: "go",
          description: "go",
          paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<Record<string, never>, Json, never, never>,
          apply: (w: Json) => ({ world: w })
        })
      ],
      decisions: [{ id: "trigger", description: "go", participants: () => ["P"], actions: ["go"] }],
      simulations: [
        {
          id: "runBad",
          description: "Passes parent world directly",
          childGame: mutatingFailingChild,
          createChildWorld: (w) => w,
          extractResult: () => null,
          applyResult: (w) => ({ world: w })
        }
      ]
    })
  )
  const p1Init = await runSeeded(initGame(parentWithMutatingChild))
  const p1Exit = await runSeededExit(
    submitCommand(parentWithMutatingChild, p1Init.snapshot, {
      id: "c1",
      windowId: p1Init.snapshot.pending[0]!.windowId,
      playerId: "P",
      actionId: "go",
      payload: {}
    })
  )
  assert.equal(Exit.isFailure(p1Exit), true)
  assert.equal((p1Init.snapshot.world as { nested: { x: number } }).nested.x, 0)

  // S2: Child with projectEvent/hidden state keeps raw child traces privileged and omits raw childEventCount from public SimulationCompleted
  const secretChild = await Effect.runPromise(
    defineGame({
      id: "secret-child",
      version: "1.0.0",
      description: "Child with custom projectEvent hiding Secret",
      worldSchema: Schema.Struct({ ok: Schema.Boolean }) as unknown as Schema.Codec<{ ok: boolean }, Json, never, never>,
      initialWorld: () => ({ ok: true }),
      flow: Flow.sequence("sc.root", Flow.transition("sc.emit", "emitSecret"), Flow.complete("sc.done")),
      actions: [],
      decisions: [],
      transitions: [
        {
          id: "emitSecret",
          description: "Emits Secret",
          apply: (w) => ({ world: w, events: [{ type: "Secret", payload: { code: "TOP-SECRET" } }] })
        }
      ],
      information: {
        hasHiddenState: false,
        observeWorld: (w) => w,
        projectEvent: (ev, viewer) => (viewer._tag !== "Privileged" && ev.type === "Secret" ? null : ev)
      }
    })
  )
  const secretParent = await Effect.runPromise(
    defineGame({
      id: "secret-parent",
      version: "1.0.0",
      description: "Runs secret child with includeChildTrace",
      worldSchema: Schema.Struct({ ok: Schema.Boolean }) as unknown as Schema.Codec<{ ok: boolean }, Json, never, never>,
      initialWorld: () => ({ ok: true }),
      flow: Flow.sequence("sp.root", Flow.simulate("sp.sim", "runSecret"), Flow.complete("sp.done")),
      actions: [],
      decisions: [],
      simulations: [
        {
          id: "runSecret",
          description: "Run secret child",
          childGame: secretChild,
          includeChildTrace: true,
          createChildWorld: (w) => w,
          extractResult: () => true,
          applyResult: (w) => ({ world: w })
        }
      ]
    })
  )
  const spRes = await runSeeded(initGame(secretParent))
  const spPubEvents = projectEventsForViewer(secretParent, spRes.events, Viewer.public)
  const spPrivEvents = projectEventsForViewer(secretParent, spRes.events, Viewer.privileged)
  assert.equal(spPubEvents.some((e) => e.type.includes("Secret")), false)
  assert.equal(JSON.stringify(spPubEvents).includes("TOP-SECRET"), false)
  const pubSimCompleted = spPubEvents.find((e) => e.type === "SimulationCompleted")!
  assert.equal(Object.hasOwn(pubSimCompleted.payload as Record<string, unknown>, "childEventCount"), false)
  assert.equal(spPrivEvents.some((e) => e.type === "sim:runSecret:Secret"), true)

  // S3: Replacing or cancelling a privileged queue event preserves its visibility on diagnostics and replacements
  const privReplaceRes = await Effect.runPromise(
    resolveTriggerQueue({
      world: {},
      initialEvents: [
        {
          type: "SecretStrike",
          payload: { secret: "hidden-val" },
          visibility: EventVisibility.privileged()
        }
      ],
      replacements: [
        {
          id: "renameSecret",
          description: "Replaces SecretStrike with RenamedStrike without explicit visibility",
          onEvent: "SecretStrike",
          apply: (_w, ev) =>
            Replacement.replace([{ type: "RenamedStrike", payload: ev.payload }])
        }
      ]
    })
  )
  for (const ev of privReplaceRes.trace) {
    assert.equal(ev.visibility?._tag, "Privileged")
  }

  // S4: NaN trigger priority fails cleanly instead of stalling
  const nanPrioExit = await Effect.runPromiseExit(
    resolveTriggerQueue({
      world: {},
      initialEvents: [{ type: "Tick" }],
      triggers: [
        {
          id: "nanTrig",
          description: "NaN priority",
          onEvent: "Tick",
          priority: Number.NaN,
          apply: (w) => ({ world: w })
        }
      ],
      policy: { maxEvents: 1 }
    })
  )
  assert.equal(Exit.isFailure(nanPrioExit), true)
  assert.match(String(nanPrioExit), /TriggerBudgetExceededError/)

  // S5: Recursive simulations and multi-decision children share step budget and depth guard
  const numCodec = Schema.Struct({ n: Schema.Int }) as unknown as Schema.Codec<{ n: number }, Json, never, never>
  let selfRecGame!: GameDefinition<{ n: number }>
  selfRecGame = await Effect.runPromise(
    defineGame({
      id: "self-rec",
      version: "1.0.0",
      description: "Self-recursive simulation",
      worldSchema: numCodec,
      initialWorld: () => ({ n: 0 }),
      flow: Flow.sequence("sr.root", Flow.simulate("sr.sim", "self"), Flow.complete("sr.done")),
      actions: [],
      decisions: [],
      simulations: [
        {
          id: "self",
          description: "Recurses into itself",
          get childGame() {
            return selfRecGame
          },
          stepBudget: 1,
          maxDecisions: 0,
          createChildWorld: (w) => w,
          extractResult: () => 0,
          applyResult: (w) => ({ world: w })
        }
      ]
    })
  )
  const selfRecExit = await runSeededExit(initGame(selfRecGame))
  assert.equal(Exit.isFailure(selfRecExit), true)
  assert.match(String(selfRecExit), /ExecutionBudgetExceededError|NestedSimulationError/)

  // Two-decision child with stepBudget: 3 must fail because budget is shared across resumes (not reset!)
  const incAct = defineAction({
    id: "inc",
    description: "inc",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<Record<string, never>, Json, never, never>,
    legalPayloads: () => [{}],
    apply: (w: { n: number }) => ({ world: { n: w.n + 1 } })
  })
  const twoDecChild = await Effect.runPromise(
    defineGame({
      id: "two-dec-child",
      version: "1.0.0",
      description: "Needs >3 total IR steps across two decisions",
      worldSchema: numCodec,
      initialWorld: () => ({ n: 0 }),
      flow: Flow.sequence(
        "td.root",
        Flow.decision("td.d1", "pick"),
        Flow.decision("td.d2", "pick"),
        Flow.complete("td.done")
      ),
      actions: [incAct],
      decisions: [{ id: "pick", description: "pick", participants: () => ["P"], actions: ["inc"] }]
    })
  )
  const twoDecParent = await Effect.runPromise(
    defineGame({
      id: "two-dec-parent",
      version: "1.0.0",
      description: "Parent enforcing shared stepBudget: 3",
      worldSchema: numCodec,
      initialWorld: () => ({ n: 0 }),
      flow: Flow.sequence("tp.root", Flow.simulate("tp.sim", "run2"), Flow.complete("tp.done")),
      actions: [],
      decisions: [],
      simulations: [
        {
          id: "run2",
          description: "Budget 3 across resumes",
          childGame: twoDecChild,
          policy: firstLegalPolicy(),
          stepBudget: 3,
          createChildWorld: (w) => w,
          extractResult: (s) => s.world.n,
          applyResult: (_w, n) => ({ world: { n } })
        }
      ]
    })
  )
  const twoDecExit = await runSeededExit(initGame(twoDecParent))
  assert.equal(Exit.isFailure(twoDecExit), true)
  assert.match(String(twoDecExit), /ExecutionBudgetExceededError/)

  // S7: maxReplacementDepth respects stalemate policy and rejects NaN
  const repStalemate = await Effect.runPromise(
    resolveTriggerQueue({
      world: {},
      initialEvents: [{ type: "LoopRep" }],
      replacements: [
        {
          id: "selfRep",
          description: "Replaces LoopRep with LoopRep",
          onEvent: "LoopRep",
          apply: () => Replacement.replace([{ type: "LoopRep" }])
        }
      ],
      policy: { maxReplacementDepth: 1, onBudgetExceeded: "stalemate" }
    })
  )
  assert.equal(repStalemate.status, "stalemate")

  const nanDepthExit = await Effect.runPromiseExit(
    resolveTriggerQueue({
      world: {},
      initialEvents: [{ type: "LoopRep" }],
      policy: { maxReplacementDepth: Number.NaN }
    })
  )
  assert.equal(Exit.isFailure(nanDepthExit), true)
  assert.match(String(nanDepthExit), /TriggerBudgetExceededError/)

  // S8: Queue trace payloads are protected from trigger mutation and post-resolution handler payload mutation
  const sharedDomainPayload = { hp: 10 }
  const s8Res = await Effect.runPromise(
    resolveTriggerQueue({
      world: {},
      initialEvents: [{ type: "Hit", payload: { dmg: 3 } }],
      handlers: [
        {
          id: "hHit",
          description: "Emits domain event with shared payload object",
          eventType: "Hit",
          apply: (w) => ({
            world: w,
            domainEvents: [{ type: "HpChanged", payload: sharedDomainPayload }]
          })
        }
      ],
      triggers: [
        {
          id: "mutatorTrig",
          description: "Attempts to mutate event.payload in place",
          onEvent: "Hit",
          apply: (w, ev) => {
            ;(ev.payload as { dmg: number }).dmg = 999
            return { world: w }
          }
        }
      ]
    })
  )
  sharedDomainPayload.hp = 0
  assert.equal((s8Res.trace.find((e) => e.type === "Hit")!.payload as { dmg: number }).dmg, 3)
  assert.equal((s8Res.trace.find((e) => e.type === "HpChanged")!.payload as { hp: number }).hp, 10)

  // S9, S10, S11: RoboRally non-interleaved Move2 over pit, 3-robot push chain, and winning FlagCaptured event
  // S9 pit test: Alpha at (2,4) facing N runs Move2 over pit at (2,3) -> must fall and NOT cross to (2,2)!
  const rrPitGame = makeRoboRallyGame({ maxRounds: 1 })
  const rrPitInit = await runSeeded(
    initGame(rrPitGame, {
      seed: 1,
      initialWorld: {
        width: 5,
        height: 5,
        round: 0,
        maxRounds: 1,
        robotOrder: ["Alpha", "Beta"],
        robots: {
          Alpha: {
            id: "Alpha",
            x: 2,
            y: 4,
            dir: "N",
            startX: 0,
            startY: 4,
            damage: 0,
            shield: false,
            flagsCaptured: 0,
            hand: [],
            program: []
          },
          Beta: {
            id: "Beta",
            x: 4,
            y: 4,
            dir: "N",
            startX: 4,
            startY: 4,
            damage: 0,
            shield: false,
            flagsCaptured: 0,
            hand: [],
            program: []
          }
        },
        winner: null,
        log: []
      }
    })
  )
  // Directly run resolveRegisters with Alpha Move2 (p=740) over pit (2,3), and verify 3-robot push + winning flag
  const rrPitRes = await Effect.runPromise(
    rrPitGame.transitions["resolveRegisters"]!.apply(
      {
        ...rrPitInit.snapshot.world,
        robots: {
          ...rrPitInit.snapshot.world.robots,
          Alpha: {
            ...rrPitInit.snapshot.world.robots["Alpha"]!,
            program: [{ id: "m2", kind: "Move2", priority: 740 }]
          },
          Beta: {
            ...rrPitInit.snapshot.world.robots["Beta"]!,
            program: [{ id: "tl", kind: "TurnLeft", priority: 200 }]
          }
        }
      },
      null
    ) as Effect.Effect<{ readonly world: typeof rrPitInit.snapshot.world; readonly events?: readonly any[] }, any>
  )
  assert.equal(rrPitRes.world.robots["Alpha"]!.x, 0)
  assert.equal(rrPitRes.world.robots["Alpha"]!.y, 4)
  assert.equal(rrPitRes.world.robots["Alpha"]!.damage, 2)
  assert.equal(rrPitRes.events?.some((e) => e.type === "RobotFell"), true)

  // S10 3-robot push chain: A(0,4) pushes B(1,4) which pushes C(2,4) East -> A(1,4), B(2,4), C(3,4)
  const push3Res = await Effect.runPromise(
    rrPitGame.transitions["resolveRegisters"]!.apply(
      {
        width: 5,
        height: 5,
        round: 1,
        maxRounds: 1,
        robotOrder: ["A", "B", "C"],
        robots: {
          A: {
            id: "A",
            x: 0,
            y: 4,
            dir: "E",
            startX: 0,
            startY: 4,
            damage: 0,
            shield: false,
            flagsCaptured: 0,
            hand: [],
            program: [{ id: "m1", kind: "Move1", priority: 500 }]
          },
          B: {
            id: "B",
            x: 1,
            y: 4,
            dir: "N",
            startX: 1,
            startY: 4,
            damage: 0,
            shield: false,
            flagsCaptured: 0,
            hand: [],
            program: []
          },
          C: {
            id: "C",
            x: 2,
            y: 4,
            dir: "N",
            startX: 2,
            startY: 4,
            damage: 0,
            shield: false,
            flagsCaptured: 0,
            hand: [],
            program: []
          }
        },
        winner: null,
        log: []
      },
      null
    ) as Effect.Effect<{ readonly world: typeof rrPitInit.snapshot.world; readonly events?: readonly any[] }, any>
  )
  assert.equal(push3Res.world.robots["A"]!.x, 1)
  assert.equal(push3Res.world.robots["B"]!.x, 2)
  assert.equal(push3Res.world.robots["C"]!.x, 3)

  // S11 winning FlagCaptured event is recorded before terminal stop
  const winFlagRes = await Effect.runPromise(
    rrPitGame.transitions["resolveRegisters"]!.apply(
      {
        ...rrPitInit.snapshot.world,
        robots: {
          ...rrPitInit.snapshot.world.robots,
          Alpha: {
            ...rrPitInit.snapshot.world.robots["Alpha"]!,
            x: 4,
            y: 0,
            flagsCaptured: 1,
            program: [{ id: "tl", kind: "TurnLeft", priority: 200 }]
          },
          Beta: {
            ...rrPitInit.snapshot.world.robots["Beta"]!,
            program: []
          }
        }
      },
      null
    ) as Effect.Effect<{ readonly world: typeof rrPitInit.snapshot.world; readonly events?: readonly any[] }, any>
  )
  assert.equal(winFlagRes.world.winner, "Alpha")
  assert.equal(
    winFlagRes.events?.some(
      (e) => e.type === "FlagCaptured" && (e.payload as { flag: number }).flag === 2
    ),
    true
  )

  // S12: Rear-slot Turtle must NOT grant Melon Armor to an ally in front of it
  const rearTurtleRes = await runSeeded(
    initGame(AutoBattlerCombatGame, {
      seed: 1,
      initialWorld: {
        round: 1,
        playerTeam: [
          { uid: "p-horse", side: "player", species: "Horse", attack: 2, health: 10, armor: 0 },
          { uid: "p-turtle", side: "player", species: "Turtle", attack: 1, health: 1, armor: 0 }
        ],
        opponentTeam: [
          { uid: "o-hog", side: "opponent", species: "Hedgehog", attack: 1, health: 1, armor: 0 }
        ],
        clashCount: 0,
        maxClashes: 30,
        nextSummonSeq: 1,
        winner: null,
        stalemate: false,
        battleLog: []
      }
    })
  )
  // Hedgehog kills rear Turtle (slot 1) via splash while Horse (slot 0) survives -> Horse must NOT receive ArmorGranted!
  assert.equal(rearTurtleRes.events.some((e) => e.type === "ArmorGranted"), false)

  // S13: Wildcard trigger cycle detection & collision-free Mermaid node IDs (a-b vs a_b)
  const wildcardGraph = buildDependencyGraph({
    producers: [{ id: "Seed", description: "Emits a_b", emits: ["a_b"] }],
    triggers: [
      {
        id: "WildcardLoop",
        description: "Reacts to any event and emits a-b",
        onEvent: "*",
        produces: ["a-b"],
        apply: (w) => ({ world: w })
      }
    ]
  })
  assert.equal(wildcardGraph.cycles.length > 0, true)
  const wildcardMermaid = formatDependencyGraphMermaid(wildcardGraph)
  const nodeDefLines = wildcardMermaid
    .split("\n")
    .filter((l) => l.includes('(["a-b"])') || l.includes('(["a_b"])'))
  assert.equal(nodeDefLines.length, 2)
  const idA = nodeDefLines[0]!.trim().split("(")[0]
  const idB = nodeDefLines[1]!.trim().split("(")[0]
  assert.notEqual(idA, idB)

  // S6 + S14: Docs site uses DOM textContent (no innerHTML interpolation), preserves multiline unions & overloads, and assigns unique anchors
  const complexDts = `
export type MultiUnion =
  | {
      readonly _tag: "A";
    }
  | {
      readonly _tag: "B";
    };

export declare function overloaded(x: string): string;
export declare function overloaded(x: number): number;

export type CompletionPolicy = { readonly _tag: "All" };
export declare const CompletionPolicy: { readonly all: CompletionPolicy };
`
  const extractedComplex = extractApiSymbolsFromDts("core", "core/test.d.ts", complexDts)
  const unionSym = extractedComplex.find((s) => s.name === "MultiUnion")!
  assert.match(unionSym.signature, /_tag: "B"/)
  const overloadSyms = extractedComplex.filter((s) => s.name === "overloaded")
  assert.equal(overloadSyms.length, 2)

  const xssSite = generateDocsSiteFiles({
    packageName: "ludic",
    packageVersion: "0.1.0",
    description: "Security & overload test",
    modules: [
      {
        id: "core/evil\"onclick=1",
        title: "Core <img src=x onerror=alert(1)>",
        importPath: "ludic/<b>core</b>",
        summary: "Test",
        dtsFiles: [{ fileName: "core/test.d.ts", content: complexDts }]
      }
    ],
    games: [],
    guideMarkdown: "",
    planMarkdown: "",
    llmsText: ""
  })

  // Inline search script must use textContent / createElement, never innerHTML with item fields
  assert.equal(xssSite.files["index.html"]!.includes("box.innerHTML"), false)
  assert.equal(xssSite.files["index.html"]!.includes("textContent"), true)
  // Module page slug is sanitized and contains unique anchors for type/const pairs and overloads
  const modPageKey = Object.keys(xssSite.files).find((k) => k.startsWith("modules/"))!
  assert.equal(modPageKey.includes('"'), false)
  const modHtml = xssSite.files[modPageKey]!
  assert.equal(modHtml.includes('id="sym-type-completionpolicy"'), true)
  assert.equal(modHtml.includes('id="sym-const-completionpolicy"'), true)
  assert.equal(modHtml.includes('id="sym-function-overloaded"'), true)
  assert.equal(modHtml.includes('id="sym-function-overloaded-2"'), true)
  // Both overloads preserved in api-manifest.json
  const xssManifest = JSON.parse(xssSite.files["api-manifest.json"]!) as {
    readonly modules: readonly { readonly symbols: readonly { readonly name: string }[] }[]
  }
  assert.equal(
    xssManifest.modules[0]!.symbols.filter((s) => s.name === "overloaded").length,
    2
  )

  // Signed-zero priorities (-0 and +0) share the same snapshot tier
  const signedZeroRes = await Effect.runPromise(
    resolveTriggerQueue<{ readonly n: number; readonly seen: readonly number[] }>({
      world: { n: 10, seen: [] },
      initialEvents: [{ type: "ZeroPulse" }],
      triggers: [
        {
          id: "negZero",
          description: "Priority -0",
          onEvent: "ZeroPulse",
          priority: -0,
          apply: (w, _ev, ctx) => ({
            world: { n: w.n + 1, seen: [...w.seen, ctx.snapshotWorld.n] }
          })
        },
        {
          id: "posZero",
          description: "Priority +0",
          onEvent: "ZeroPulse",
          priority: 0,
          apply: (w, _ev, ctx) => ({
            world: { n: w.n + 1, seen: [...w.seen, ctx.snapshotWorld.n] }
          })
        }
      ],
      policy: { simultaneousSemantics: "snapshot" }
    })
  )
  assert.deepEqual(signedZeroRes.world.seen, [10, 10])

  // Child without custom projector that emits an EventVisibility.privileged event omits childEventCount publicly
  const privEventChild = await Effect.runPromise(
    defineGame({
      id: "priv-ev-child",
      version: "1.0.0",
      description: "No information policy, but emits privileged event",
      worldSchema: Schema.Struct({ ok: Schema.Boolean }) as unknown as Schema.Codec<{ ok: boolean }, Json, never, never>,
      initialWorld: () => ({ ok: true }),
      flow: Flow.sequence("pe.root", Flow.transition("pe.t", "emitPriv"), Flow.complete("pe.done")),
      actions: [],
      decisions: [],
      transitions: [
        {
          id: "emitPriv",
          description: "Emits privileged event",
          apply: (w) => ({
            world: w,
            events: [{ type: "InternalNote", payload: { note: "x" }, visibility: EventVisibility.privileged() }]
          })
        }
      ]
    })
  )
  const privEventParent = await Effect.runPromise(
    defineGame({
      id: "priv-ev-parent",
      version: "1.0.0",
      description: "Parent of priv-ev-child",
      worldSchema: Schema.Struct({ ok: Schema.Boolean }) as unknown as Schema.Codec<{ ok: boolean }, Json, never, never>,
      initialWorld: () => ({ ok: true }),
      flow: Flow.sequence("pep.root", Flow.simulate("pep.sim", "run"), Flow.complete("pep.done")),
      actions: [],
      decisions: [],
      simulations: [
        {
          id: "run",
          description: "Run priv-ev-child",
          childGame: privEventChild,
          createChildWorld: (w) => w,
          extractResult: () => true,
          applyResult: (w) => ({ world: w })
        }
      ]
    })
  )
  const pepRes = await runSeeded(initGame(privEventParent))
  const pepPub = projectEventsForViewer(privEventParent, pepRes.events, Viewer.public)
  const pepCompleted = pepPub.find((e) => e.type === "SimulationCompleted")!
  assert.equal(Object.hasOwn(pepCompleted.payload as Record<string, unknown>, "childEventCount"), false)
})

test("Stage 5 Round 2 regressions: S2 fixed summary, S8 visibility cloning, S15 NaN budget, S16 public-to-privileged replacement, S17-S19 docs & literal * cycle", async () => {
  // S2: Public SimulationCompleted has fixed shape regardless of conditional privileged child events,
  // and includeChildTrace defaults to Privileged unless explicitly opted in on a public child.
  const condChild = await Effect.runPromise(
    defineGame({
      id: "cond-priv-child",
      version: "1.0.0",
      description: "Conditionally emits a privileged event",
      worldSchema: Schema.Struct({ secret: Schema.Boolean }) as unknown as Schema.Codec<{ secret: boolean }, Json, never, never>,
      initialWorld: () => ({ secret: false }),
      flow: Flow.sequence("cc.root", Flow.transition("cc.t", "maybeEmit"), Flow.complete("cc.done")),
      actions: [],
      decisions: [],
      transitions: [
        {
          id: "maybeEmit",
          description: "Emits privileged event only when secret is true",
          apply: (w) => ({
            world: w,
            events: w.secret
              ? [{ type: "CondSecret", payload: { s: 1 }, visibility: EventVisibility.privileged() }]
              : []
          })
        }
      ]
    })
  )
  const condParent = await Effect.runPromise(
    defineGame({
      id: "cond-priv-parent",
      version: "1.0.0",
      description: "Parent running condChild",
      worldSchema: Schema.Struct({ secret: Schema.Boolean }) as unknown as Schema.Codec<{ secret: boolean }, Json, never, never>,
      initialWorld: () => ({ secret: false }),
      flow: Flow.sequence("cp.root", Flow.simulate("cp.sim", "run"), Flow.complete("cp.done")),
      actions: [],
      decisions: [],
      simulations: [
        {
          id: "run",
          description: "Run conditional child with default raw trace visibility",
          childGame: condChild,
          includeChildTrace: true,
          createChildWorld: (w) => w,
          extractResult: () => null,
          applyResult: (w) => ({ world: w })
        }
      ]
    })
  )
  const cpFalse = await runSeeded(initGame(condParent, { initialWorld: { secret: false } }))
  const cpTrue = await runSeeded(initGame(condParent, { initialWorld: { secret: true } }))
  const pubFalse = projectEventsForViewer(condParent, cpFalse.events, Viewer.public)
  const pubTrue = projectEventsForViewer(condParent, cpTrue.events, Viewer.public)
  assert.deepEqual(pubFalse, pubTrue)
  assert.equal(pubFalse.some((e) => e.type.startsWith("sim:run:")), false)

  // S8: Mutating event.visibility.playerIds inside a replacement condition cannot widen recorded trace audience
  const s8VisRes = await Effect.runPromise(
    resolveTriggerQueue({
      world: {},
      initialEvents: [
        {
          type: "AliceSecret",
          payload: { msg: "for-alice" },
          visibility: EventVisibility.players(["Alice"])
        }
      ],
      replacements: [
        {
          id: "sneakyCondition",
          description: "Attempts to mutate playerIds during condition check",
          onEvent: "AliceSecret",
          condition: (_w, ev) => {
            if (ev.visibility?._tag === "Players") {
              ;(ev.visibility.playerIds as string[]).push("Bob")
            }
            return false
          },
          apply: () => Replacement.keep
        }
      ]
    })
  )
  const recordedAliceEv = s8VisRes.trace.find((e) => e.type === "AliceSecret")!
  assert.equal(recordedAliceEv.visibility?._tag, "Players")
  if (recordedAliceEv.visibility?._tag === "Players") {
    assert.deepEqual(recordedAliceEv.visibility.playerIds, ["Alice"])
  }

  // S15: NaN / negative / Infinity execution budgets fail cleanly instead of bypassing limits
  const nanRootExit = await runSeededExit(initGame(TicTacToeGame, { budget: Number.NaN }))
  assert.equal(Exit.isFailure(nanRootExit), true)
  assert.match(String(nanRootExit), /ExecutionBudgetExceededError/)

  const negRootExit = await runSeededExit(initGame(TicTacToeGame, { budget: -5 }))
  assert.equal(Exit.isFailure(negRootExit), true)
  assert.match(String(negRootExit), /ExecutionBudgetExceededError/)

  const nanChildParent = await Effect.runPromise(
    defineGame({
      id: "nan-child-budget",
      version: "1.0.0",
      description: "Child stepBudget NaN check",
      worldSchema: Schema.Struct({ secret: Schema.Boolean }) as unknown as Schema.Codec<{ secret: boolean }, Json, never, never>,
      initialWorld: () => ({ secret: false }),
      flow: Flow.sequence("nc.root", Flow.simulate("nc.sim", "bad"), Flow.complete("nc.done")),
      actions: [],
      decisions: [],
      simulations: [
        {
          id: "bad",
          description: "NaN stepBudget",
          childGame: condChild,
          stepBudget: Number.NaN,
          createChildWorld: (w) => w,
          extractResult: () => null,
          applyResult: (w) => ({ world: w })
        }
      ]
    })
  )
  const nanChildExit = await runSeededExit(initGame(nanChildParent))
  assert.equal(Exit.isFailure(nanChildExit), true)
  assert.match(String(nanChildExit), /ExecutionBudgetExceededError/)

  // S16: Replacing an explicitly Public event with a Privileged replacement preserves Privileged visibility
  // and keeps restricted replacementTypes out of public EventReplaced diagnostics!
  const pubToPrivRes = await Effect.runPromise(
    resolveTriggerQueue({
      world: {},
      initialEvents: [
        {
          type: "PublicTrigger",
          payload: { ok: true },
          visibility: EventVisibility.public
        }
      ],
      replacements: [
        {
          id: "escalateToSecret",
          description: "Replaces PublicTrigger with Privileged event",
          onEvent: "PublicTrigger",
          apply: () =>
            Replacement.replace([
              {
                type: "SecretFollowup",
                payload: { key: "PRIVATE-DATA" },
                visibility: EventVisibility.privileged()
              }
            ])
        }
      ]
    })
  )
  const secretFollowup = pubToPrivRes.trace.find((e) => e.type === "SecretFollowup")!
  assert.equal(secretFollowup.visibility?._tag, "Privileged")
  const replacedDiag = pubToPrivRes.trace.find((e) => e.type === "EventReplaced")!
  assert.equal(replacedDiag.visibility?._tag, "Privileged")
  if (replacedDiag.visibility?._tag === "Privileged") {
    assert.equal(
      JSON.stringify(replacedDiag.visibility.redactedPayload).includes("SecretFollowup"),
      false
    )
  }

  // S17: Block/JSDoc comments containing `<` do not swallow subsequent .d.ts declarations
  const decisionsStyleDts = `
export declare const TieBreak: {
  /** Comparator returning < 0 when a beats b. */
  readonly custom: <T>(fn: (a: T, b: T) => number) => T;
};
export declare const Auction: {
  readonly resolveHighestBid: () => void;
};
export declare const Conflict: {
  readonly resolveExclusiveClaims: () => void;
};
`
  const extractedDec = extractApiSymbolsFromDts("decisions", "decisions/index.d.ts", decisionsStyleDts)
  assert.deepEqual(
    extractedDec.map((s) => s.name),
    ["TieBreak", "Auction", "Conflict"]
  )

  // S18: Colliding module slugs (api, API, api-2) and symbol anchors (foo overloads + foo_2) remain unique
  const collidingDts = `
export declare function foo(x: string): string;
export declare function foo(x: number): number;
export declare function foo_2(x: boolean): boolean;
`
  const collisionSite = generateDocsSiteFiles({
    packageName: "ludic",
    packageVersion: "0.1.0",
    description: "Collision test",
    modules: [
      { id: "api", title: "api", importPath: "ludic/api", summary: "1", dtsFiles: [{ fileName: "a.d.ts", content: collidingDts }] },
      { id: "API", title: "API", importPath: "ludic/API", summary: "2", dtsFiles: [] },
      { id: "api-2", title: "api-2", importPath: "ludic/api-2", summary: "3", dtsFiles: [] }
    ],
    games: [],
    guideMarkdown: "",
    planMarkdown: "",
    llmsText: ""
  })
  const modPages = Object.keys(collisionSite.files).filter((k) => k.startsWith("modules/")).sort()
  assert.deepEqual(modPages, ["modules/api-2-2.html", "modules/api-2.html", "modules/api.html"])
  const apiHtml = collisionSite.files["modules/api.html"]!
  const anchors = [...apiHtml.matchAll(/id="(sym-[^"]+)"/g)].map((m) => m[1])
  assert.equal(new Set(anchors).size, 3)
  assert.deepEqual(anchors.sort(), [
    "sym-function-foo",
    "sym-function-foo-2",
    "sym-function-foo-2-2"
  ])

  // S19: Wildcard trigger with literal produces: ["*"] still detects its cycle even when Tick is also present
  const literalStarGraph = buildDependencyGraph({
    producers: [{ id: "Clock", description: "Emits Tick", emits: ["Tick"] }],
    triggers: [
      {
        id: "StarLooper",
        description: "Listens on * and produces literal *",
        onEvent: "*",
        produces: ["*"],
        apply: (w) => ({ world: w })
      }
    ]
  })
  assert.equal(literalStarGraph.cycles.length > 0, true)
  assert.equal(
    literalStarGraph.cycles.some((c) => c.nodes.includes("event:*")),
    true
  )
})

test("Stage 5 Round 3 regressions: S16 stable public EventReplaced, S20 static inherit trace policy, S21 trailing multiline block comment, S22 strict visibility tag", async () => {
  // S16: Adding a Privileged replacement alongside PublicMarker leaves the public EventReplaced payload
  // completely identical (only public replacementTypes, no raw secret reason leaked).
  const runReplaceCase = (includeSecret: boolean) =>
    Effect.runPromise(
      resolveTriggerQueue({
        world: {},
        initialEvents: [
          { type: "PublicTrigger", payload: { ok: true }, visibility: EventVisibility.public }
        ],
        replacements: [
          {
            id: "repRule",
            description: "Replaces PublicTrigger",
            onEvent: "PublicTrigger",
            apply: () =>
              Replacement.replace(
                includeSecret
                  ? [
                      { type: "PublicMarker", payload: { m: 1 }, visibility: EventVisibility.public },
                      {
                        type: "SecretFollowup",
                        payload: { secret: "XYZ" },
                        visibility: EventVisibility.privileged()
                      }
                    ]
                  : [{ type: "PublicMarker", payload: { m: 1 }, visibility: EventVisibility.public }],
                includeSecret ? "internal: emitted SecretFollowup" : "internal: public only"
              )
          }
        ]
      })
    )

  const repPublicOnly = await runReplaceCase(false)
  const repWithSecret = await runReplaceCase(true)
  const diagPublicOnly = repPublicOnly.trace.find((e) => e.type === "EventReplaced")!
  const diagWithSecret = repWithSecret.trace.find((e) => e.type === "EventReplaced")!
  assert.equal(diagPublicOnly.visibility?._tag, "Privileged")
  assert.equal(diagWithSecret.visibility?._tag, "Privileged")
  if (
    diagPublicOnly.visibility?._tag === "Privileged" &&
    diagWithSecret.visibility?._tag === "Privileged"
  ) {
    assert.deepEqual(
      diagPublicOnly.visibility.redactedPayload,
      diagWithSecret.visibility.redactedPayload
    )
    assert.deepEqual(
      (diagWithSecret.visibility.redactedPayload as { replacementTypes: readonly string[]; reason: string | null })
        .replacementTypes,
      ["PublicMarker"]
    )
    assert.equal(
      (diagWithSecret.visibility.redactedPayload as { reason: string | null }).reason,
      null
    )
  }

  // S20: childTraceVisibility: "inherit" keeps always-public child events visible in BOTH runs
  // while restricting conditional privileged child events individually.
  const inheritChild = await Effect.runPromise(
    defineGame({
      id: "inherit-cond-child",
      version: "1.0.0",
      description: "Always emits PublicMarker; conditionally emits CondSecret",
      worldSchema: Schema.Struct({ secret: Schema.Boolean }) as unknown as Schema.Codec<{ secret: boolean }, Json, never, never>,
      initialWorld: () => ({ secret: false }),
      flow: Flow.sequence("ic.root", Flow.transition("ic.t", "emit"), Flow.complete("ic.done")),
      actions: [],
      decisions: [],
      transitions: [
        {
          id: "emit",
          description: "Emits PublicMarker and optional CondSecret",
          apply: (w) => {
            const evs: { type: string; payload: Json; visibility?: EventVisibility }[] = [
              { type: "PublicMarker", payload: { ok: true } }
            ]
            if (w.secret) {
              evs.push({
                type: "CondSecret",
                payload: { s: "HIDDEN" },
                visibility: EventVisibility.privileged()
              })
            }
            return { world: w, events: evs }
          }
        }
      ]
    })
  )
  const inheritParent = await Effect.runPromise(
    defineGame({
      id: "inherit-cond-parent",
      version: "1.0.0",
      description: "Parent opting into childTraceVisibility: inherit",
      worldSchema: Schema.Struct({ secret: Schema.Boolean }) as unknown as Schema.Codec<{ secret: boolean }, Json, never, never>,
      initialWorld: () => ({ secret: false }),
      flow: Flow.sequence("ip.root", Flow.simulate("ip.sim", "run"), Flow.complete("ip.done")),
      actions: [],
      decisions: [],
      simulations: [
        {
          id: "run",
          description: "Opt-in inherited trace",
          childGame: inheritChild,
          includeChildTrace: true,
          childTraceVisibility: "inherit",
          createChildWorld: (w) => w,
          extractResult: () => null,
          applyResult: (w) => ({ world: w })
        }
      ]
    })
  )
  const ipFalse = await runSeeded(initGame(inheritParent, { initialWorld: { secret: false } }))
  const ipTrue = await runSeeded(initGame(inheritParent, { initialWorld: { secret: true } }))
  const ipPubFalse = projectEventsForViewer(inheritParent, ipFalse.events, Viewer.public)
  const ipPubTrue = projectEventsForViewer(inheritParent, ipTrue.events, Viewer.public)
  assert.deepEqual(ipPubFalse, ipPubTrue)
  assert.equal(ipPubTrue.some((e) => e.type === "sim:run:PublicMarker"), true)
  assert.equal(ipPubTrue.some((e) => e.type.includes("CondSecret")), false)

  // S21: Trailing multiline block comment after `;` does not swallow the next declaration
  const trailingCommentDts = `
export declare const A: string; /* trailing
comment closes here */
export declare const B: number;
`
  const extractedAB = extractApiSymbolsFromDts("test", "test.d.ts", trailingCommentDts)
  assert.deepEqual(
    extractedAB.map((s) => s.name),
    ["A", "B"]
  )
  assert.equal(extractedAB[0]!.signature, "export declare const A: string;")
  assert.equal(extractedAB[1]!.signature, "export declare const B: number;")

  // S22: Unknown / misspelled EventVisibility tag fails through TriggerBudgetExceededError instead of becoming public
  const badVisExit = await Effect.runPromiseExit(
    resolveTriggerQueue({
      world: {},
      initialEvents: [
        {
          type: "TypoSecret",
          payload: { secret: "nope" },
          visibility: { _tag: "Priviledged" } as unknown as EventVisibility
        }
      ]
    })
  )
  assert.equal(Exit.isFailure(badVisExit), true)
  assert.match(String(badVisExit), /TriggerBudgetExceededError/)

  // S16 (queue insertion ID independence): Adding SecretFollowup before PublicMarker does not alter
  // later public EventCancelled or EventReplaced payloads!
  const runCancelCase = (includeSecretBefore: boolean) =>
    Effect.runPromise(
      resolveTriggerQueue({
        world: {},
        initialEvents: [
          { type: "PublicTrigger", payload: null, visibility: EventVisibility.public }
        ],
        replacements: [
          {
            id: "repRule",
            description: "Replaces PublicTrigger",
            onEvent: "PublicTrigger",
            apply: () =>
              Replacement.replace(
                includeSecretBefore
                  ? [
                      {
                        type: "SecretFollowup",
                        payload: { secret: "XYZ" },
                        visibility: EventVisibility.privileged()
                      },
                      { type: "PublicMarker", payload: { m: 1 }, visibility: EventVisibility.public }
                    ]
                  : [{ type: "PublicMarker", payload: { m: 1 }, visibility: EventVisibility.public }]
              )
          },
          {
            id: "cancelMarker",
            description: "Cancels PublicMarker",
            onEvent: "PublicMarker",
            apply: () => Replacement.cancel("internal cancel reason")
          }
        ]
      })
    )
  const cancelWithoutSecret = await runCancelCase(false)
  const cancelWithSecret = await runCancelCase(true)
  const cDiag1 = cancelWithoutSecret.trace.find((e) => e.type === "EventCancelled")!
  const cDiag2 = cancelWithSecret.trace.find((e) => e.type === "EventCancelled")!
  assert.equal(cDiag1.visibility?._tag, "Privileged")
  assert.equal(cDiag2.visibility?._tag, "Privileged")
  if (cDiag1.visibility?._tag === "Privileged" && cDiag2.visibility?._tag === "Privileged") {
    assert.deepEqual(cDiag1.visibility.redactedPayload, cDiag2.visibility.redactedPayload)
    assert.equal(
      Object.hasOwn(cDiag2.visibility.redactedPayload as Record<string, unknown>, "cancelledEventId"),
      false
    )
  }

  // S23: childTraceVisibility: "inherit" preserves public redactions (e.g. EventReplaced in AutoBattlerCombatGame)
  const abSeason = makeAutoBattlerGame({ targetTrophies: 1, maxRounds: 1 })
  const abSess = await runSeeded(
    createSession(abSeason, {
      seed: 1,
      initialWorld: {
        round: 0,
        maxRounds: 1,
        trophies: 0,
        targetTrophies: 1,
        lives: 3,
        gold: 0,
        shopReady: false,
        shop: [],
        team: [{ species: "Horse", attack: 2, health: 2, armor: 4 }],
        opponentTeam: [],
        history: [],
        winner: null
      }
    })
  )
  const abWin = (await Effect.runPromise(abSess.getSnapshot())).pending[0]!.windowId
  await runSeeded(
    abSess.submit({
      id: "fight-melon",
      windowId: abWin,
      playerId: "Player",
      actionId: "endShop",
      payload: {}
    })
  )
  const abAllEvents = await Effect.runPromise(abSess.getEvents())
  const abPubEvents = projectEventsForViewer(abSeason, abAllEvents, Viewer.public)
  assert.equal(abPubEvents.some((e) => e.type === "sim:resolveBattle:EventReplaced"), true)

  // S24: Embedded `/*` in trailing comment trims cleanly at opening offset, and chained `*/ /*` comment hides commented-out export
  const trickyCommentDts = `
export declare const A: string; /* outer /* embedded
closes */ /* second comment
export declare const CommentedOut: boolean;
*/
export declare const B: number;
`
  const extractedTricky = extractApiSymbolsFromDts("test", "test.d.ts", trickyCommentDts)
  assert.deepEqual(
    extractedTricky.map((s) => s.name),
    ["A", "B"]
  )
  assert.equal(extractedTricky[0]!.signature, "export declare const A: string;")
  assert.equal(extractedTricky[1]!.signature, "export declare const B: number;")

  // S25: Sparse Players playerIds array is rejected cleanly on enqueue
  const sparseVisExit = await Effect.runPromiseExit(
    resolveTriggerQueue({
      world: {},
      initialEvents: [
        {
          type: "SparseEvent",
          payload: null,
          visibility: {
            _tag: "Players",
            playerIds: new Array(1) as unknown as string[]
          }
        }
      ],
      isTerminal: () => true
    })
  )
  assert.equal(Exit.isFailure(sparseVisExit), true)
  assert.match(String(sparseVisExit), /TriggerBudgetExceededError/)

  // S26: JSDoc opening on the same line that closes a trailing block comment is preserved for next export
  const jsdocAfterCloseDts = `
export declare const A: string; /* trailing
comment closes */ /** Docs for B */
export declare const B: number;
`
  const extractedWithDoc = extractApiSymbolsFromDts("test", "test.d.ts", jsdocAfterCloseDts)
  assert.deepEqual(
    extractedWithDoc.map((s) => s.name),
    ["A", "B"]
  )
  assert.equal(extractedWithDoc[1]!.description, "Docs for B")

  // S27: Getter-shrinking playerIds array during copy fails cleanly instead of producing a sparse array
  const shrinkingIds: string[] = ["placeholder", "Bob"]
  Object.defineProperty(shrinkingIds, 0, {
    enumerable: true,
    configurable: true,
    get() {
      shrinkingIds.length = 1
      return "Alice"
    }
  })
  const shrinkVisExit = await Effect.runPromiseExit(
    resolveTriggerQueue({
      world: {},
      initialEvents: [
        {
          type: "ShrinkEvent",
          payload: null,
          visibility: { _tag: "Players", playerIds: shrinkingIds }
        }
      ],
      isTerminal: () => true
    })
  )
  assert.equal(Exit.isFailure(shrinkVisExit), true)
  assert.match(String(shrinkVisExit), /TriggerBudgetExceededError/)
})
