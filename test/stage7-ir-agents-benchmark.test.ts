import test from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { Effect, Exit, Schema } from "effect"
import * as AgentsModule from "../src/agents/index.js"
import {
  AGENT_TOOL_DEFINITIONS,
  BenchmarkReportSchema,
  ChanceService,
  CompletionPolicy,
  createAgentToolbox,
  createSession,
  decodeGameIR,
  defineAction,
  defineGameSync,
  evaluatePrototype,
  EventVisibility,
  extractGameIR,
  Flow,
  formatBenchmarkReport,
  GAME_IR_SCHEMA_VERSION,
  generateDocsSiteFiles,
  initGame,
  observeSnapshot,
  PRIMITIVE_CATALOG,
  PrimitiveCatalogSchema,
  projectGameDsl,
  renderLlmsFullText,
  replayGame,
  runBenchmarkSuite,
  submitCommand,
  Viewer,
  type GameDefinition,
  type Json,
  type RulebookSpec
} from "../src/index.js"
import { AutoBattlerCombatGame, AutoBattlerGame } from "../src/examples/auto-battler.js"
import { CantStopGame } from "../src/examples/cant-stop.js"
import { CoupLiteGame, CoupLiteRulebook, makeCoupLiteGame } from "../src/examples/coup-lite.js"
import { FantasyRaceSimGame, FantasyRacingGame } from "../src/examples/fantasy-racing.js"
import { FantasySkirmishGame } from "../src/examples/fantasy-skirmish.js"
import {
  evaluateLoveLetterUtility,
  loveLetterBeliefSampler,
  LoveLetterGame,
  loveLetterHeuristicPolicy
} from "../src/examples/love-letter.js"
import {
  makeMarketMakerGame,
  MarketMakerGame,
  MarketMakerRulebook
} from "../src/examples/market-maker.js"
import { ModernArtGame } from "../src/examples/modern-art.js"
import { RoboRallyGame } from "../src/examples/roborally.js"
import { TicTacToeGame } from "../src/examples/tic-tac-toe.js"
import { WonderDraftGame } from "../src/examples/wonder-draft.js"

const ALL_REFERENCE_GAMES: readonly GameDefinition<any, any>[] = [
  TicTacToeGame,
  CantStopGame,
  LoveLetterGame,
  ModernArtGame,
  WonderDraftGame,
  RoboRallyGame,
  AutoBattlerGame,
  AutoBattlerCombatGame,
  FantasySkirmishGame,
  FantasyRacingGame,
  FantasyRaceSimGame,
  CoupLiteGame,
  MarketMakerGame
]

test("Stage 7 IR: extractGameIR and decodeGameIR round-trip cleanly across all 13 reference games and reject invalid IR", async () => {
  for (const game of ALL_REFERENCE_GAMES) {
    const ir = extractGameIR(game)
    assert.equal(ir.irVersion, GAME_IR_SCHEMA_VERSION)
    assert.equal(ir.gameId, game.id)
    assert.equal(ir.gameVersion, game.version)
    assert.ok(Object.keys(ir.flow.instructions).length > 0)
    assert.equal(typeof ir.worldJsonSchema, "object")

    const decoded = await Effect.runPromise(decodeGameIR(JSON.stringify(ir)))
    assert.deepEqual(decoded, ir)
  }

  // Capabilities inference checks
  const tttCapIr = extractGameIR(TicTacToeGame)
  assert.equal(tttCapIr.capabilities.hasHiddenState, false)
  assert.equal(tttCapIr.capabilities.hasProgressiveSelections, true)

  const racingIr = extractGameIR(FantasyRacingGame)
  assert.equal(racingIr.capabilities.hasSimultaneousDecisions, true)
  assert.equal(racingIr.capabilities.hasParallelFlows, true)
  assert.equal(racingIr.capabilities.hasNestedSimulations, true)
  assert.equal(racingIr.capabilities.hasHiddenState, true)

  const coupIr = extractGameIR(CoupLiteGame)
  assert.equal(coupIr.capabilities.hasHiddenState, true)
  assert.equal(coupIr.capabilities.hasInterrupts, true)
  assert.equal(coupIr.capabilities.hasChance, true)

  const marketIr = extractGameIR(MarketMakerGame)
  assert.equal(marketIr.capabilities.hasSimultaneousDecisions, true)
  assert.equal(marketIr.capabilities.hasDeadlines, true)
  assert.equal(marketIr.capabilities.hasVirtualClock, true)

  // Reject wrong IR version, malformed IR, or dangling flow references
  const tttIr = extractGameIR(TicTacToeGame)
  const badVersion = await Effect.runPromiseExit(
    decodeGameIR({ ...(tttIr as unknown as Record<string, Json>), irVersion: "9.9.9" })
  )
  assert.equal(Exit.isFailure(badVersion), true)

  const malformed = await Effect.runPromiseExit(decodeGameIR({ not: "an-ir" }))
  assert.equal(Exit.isFailure(malformed), true)

  const dangling = await Effect.runPromiseExit(
    decodeGameIR({
      ...(tttIr as unknown as Record<string, Json>),
      flow: {
        entryId: "root",
        instructions: {
          root: { _tag: "Sequence", id: "root", children: ["missing-node"] }
        }
      }
    })
  )
  assert.equal(Exit.isFailure(dangling), true)
})

test("Stage 7 IR: projectGameDsl is compact, deterministic, redacts privileged ticks, and PRIMITIVE_CATALOG validates", () => {
  const catalog = Schema.decodeUnknownSync(PrimitiveCatalogSchema)(PRIMITIVE_CATALOG)
  assert.equal(catalog.catalogVersion, GAME_IR_SCHEMA_VERSION)
  assert.ok(catalog.primitives.length >= 12)

  // Compact & deterministic DSL projection
  const dsl1 = projectGameDsl(CoupLiteGame)
  const dsl2 = projectGameDsl(CoupLiteGame)
  assert.equal(dsl1, dsl2)
  assert.ok(dsl1.includes("GAME coup-lite@1.0.0"))
  assert.ok(dsl1.includes("FLOW"))
  assert.ok(dsl1.includes("ACTIONS"))
  assert.ok(dsl1.includes("CHANCE"))
  assert.ok(dsl1.includes("crown-and-dagger-rulebook"))
  assert.ok(dsl1.length < 3000)

  // Non-privileged DSL projection hides privileged ticks
  const SecretTickSchema = Schema.Struct({ done: Schema.Boolean })
  const SecretTickGame = defineGameSync({
    id: "secret-tick-dsl",
    version: "1.0.0",
    description: "Game with a privileged virtual tick",
    worldSchema: SecretTickSchema as unknown as Schema.Codec<{ readonly done: boolean }, Json, never, never>,
    initialWorld: () => ({ done: true }),
    flow: Flow.sequence(
      "root",
      Flow.tick("secret_wait", 99, { visibility: "privileged" }),
      Flow.complete("done")
    ),
    actions: [],
    decisions: []
  })
  const privilegedDsl = projectGameDsl(SecretTickGame, { viewer: Viewer.privileged })
  const publicDsl = projectGameDsl(SecretTickGame, { viewer: Viewer.public })
  assert.ok(privilegedDsl.includes("tick +99"))
  assert.ok(!publicDsl.includes("99"))
  assert.ok(publicDsl.includes("tick [privileged]"))
})

test("Stage 7 IR & Docs: renderLlmsFullText and generateDocsSiteFiles emit llms-full.txt, primitive-catalog.json, and game DSLs", () => {
  const llmsFull = renderLlmsFullText({
    packageVersion: "0.1.0",
    games: ALL_REFERENCE_GAMES,
    guideMarkdown: "# Guide\nTest guide body."
  })
  assert.ok(llmsFull.includes("Complete LLM Reference"))
  assert.ok(llmsFull.includes("defineGameSync"))
  assert.ok(llmsFull.includes("GAME coup-lite@1.0.0"))
  assert.ok(llmsFull.includes("GAME market-maker@1.0.0"))

  const site = generateDocsSiteFiles({
    packageName: "ludic",
    packageVersion: "0.1.0",
    description: "Test docs",
    modules: [],
    games: [CoupLiteGame, MarketMakerGame],
    guideMarkdown: "# Guide",
    planMarkdown: "# Plan",
    llmsText: "# llms",
    llmsFullText: llmsFull,
    primitiveCatalogJson: JSON.stringify(PRIMITIVE_CATALOG, null, 2)
  })
  assert.ok("llms-full.html" in site.files)
  assert.ok("llms-full.txt" in site.files)
  assert.ok("primitive-catalog.json" in site.files)
  assert.ok(site.files["games/coup-lite.html"]!.includes("projectGameDsl"))
  assert.ok(site.files["games/market-maker.html"]!.includes("GAME market-maker@1.0.0"))
})

test("Stage 7 Agents: createAgentToolbox exposes 8 tools, isolates hidden/private state, strips raw snapshots on commit, and enforces belief guards", async () => {
  assert.equal(AGENT_TOOL_DEFINITIONS.length, 8)
  const toolNames = AGENT_TOOL_DEFINITIONS.map((t) => t.name)
  assert.deepEqual(toolNames, [
    "observe",
    "legalActions",
    "actionChoices",
    "inspect",
    "explainRule",
    "simulate",
    "compare",
    "commit"
  ])

  // Test full-info game (TicTacToe): all 8 tools work cleanly
  const tttResult = await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(TicTacToeGame, { seed: 42 })
      const xBox = createAgentToolbox(session, {
        viewer: Viewer.player("X"),
        maxSimulationSamples: 12
      })
      const oBox = createAgentToolbox(session, {
        viewer: Viewer.player("O"),
        maxSimulationSamples: 12
      })

      const info = xBox.inspect()
      assert.equal(info.gameId, "tic-tac-toe")
      assert.ok(info.dsl.includes("GAME tic-tac-toe"))

      const explained = xBox.explainRule("placeMark")
      assert.ok(explained !== null)
      assert.equal(explained.id, "placeMark")
      assert.equal(xBox.explainRule("doesNotExist"), null)

      const obs = yield* xBox.observe()
      assert.equal(obs.pendingWindows.length, 1)
      const winId = obs.pendingWindows[0]!.windowId

      const legal = yield* xBox.legalActions()
      assert.equal(legal.length, 1)
      assert.equal(legal[0]!.payloads.length, 9)

      const step0 = yield* xBox.actionChoices({
        windowId: winId,
        actionId: "placeMark",
        partial: {}
      })
      assert.equal(step0.ok, true)

      // O cannot submit on X's turn (viewer identity is frozen to O)
      const wrongPlayerCommit = yield* oBox.commit({
        commandId: "o-bad-1",
        windowId: winId,
        actionId: "placeMark",
        payload: { row: 1, col: 1 }
      })
      assert.equal(wrongPlayerCommit.ok, false)

      // Simulate & compare work for full-info game without BeliefSampler
      const sim = yield* xBox.simulate({ samples: 6, baseSeed: 77 })
      assert.equal(sim.ok, true)
      const cmp = yield* xBox.compare({ windowId: winId, samples: 4, baseSeed: 77 })
      assert.equal(cmp.ok, true)

      // Commit succeeds and returns viewer-safe summary (NO raw snapshot field!)
      const committed = yield* xBox.commit({
        commandId: "x-move-1",
        windowId: winId,
        actionId: "placeMark",
        payload: { row: 1, col: 1 }
      })
      assert.equal(committed.ok, true)
      if (committed.ok) {
        assert.equal(committed.value.commandId, "x-move-1")
        assert.equal(committed.value.deduplicated, false)
        assert.equal("snapshot" in committed.value, false)
        assert.equal("ack" in committed.value, false)
      }

      // Duplicate commit is idempotent
      const dup = yield* xBox.commit({
        commandId: "x-move-1",
        windowId: winId,
        actionId: "placeMark",
        payload: { row: 1, col: 1 }
      })
      assert.equal(dup.ok, true)
      if (dup.ok) {
        assert.equal(dup.value.deduplicated, true)
      }

      return true
    }).pipe(Effect.provide(ChanceService.seeded))
  )
  assert.equal(tttResult, true)

  // Test private-window guard: missing BeliefSampler must fail cleanly
  await Effect.runPromise(
    Effect.gen(function* () {
      const marketSession = yield* createSession(MarketMakerGame, { seed: 9 })
      const m1Box = createAgentToolbox(marketSession, {
        viewer: Viewer.player("m1")
      })
      const obs = yield* m1Box.observe()
      const winId = obs.pendingWindows[0]!.windowId

      const simBlocked = yield* m1Box.simulate({ samples: 4 })
      assert.equal(simBlocked.ok, false)
      if (!simBlocked.ok) {
        assert.equal(simBlocked.error.code, "MissingBeliefModelError")
      }

      const cmpBlocked = yield* m1Box.compare({ windowId: winId, samples: 4 })
      assert.equal(cmpBlocked.ok, false)
      if (!cmpBlocked.ok) {
        assert.equal(cmpBlocked.error.code, "MissingBeliefModelError")
      }
    }).pipe(Effect.provide(ChanceService.seeded))
  )
})

test("Stage 7 Agents: createAgentToolbox executes belief-sampled simulate and compare on hidden-info LoveLetterGame", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(LoveLetterGame, { seed: 2026 })
      const obs0 = yield* session.getSnapshot().pipe(
        Effect.map((s) => observeSnapshot(LoveLetterGame, s, Viewer.privileged))
      )
      const activePlayer = obs0.pendingWindows[0]!.participants[0]!
      const box = createAgentToolbox(session, {
        viewer: Viewer.player(activePlayer),
        belief: loveLetterBeliefSampler,
        observingPolicy: loveLetterHeuristicPolicy,
        evaluate: evaluateLoveLetterUtility,
        maxSimulationSamples: 10
      })

      const playerObs = yield* box.observe()
      // Never leaks opponent hand or deck
      assert.equal("deck" in (playerObs.observation as unknown as Record<string, unknown>), false)

      const sim = yield* box.simulate({ samples: 6, baseSeed: 500 })
      assert.equal(sim.ok, true)
      if (sim.ok && "worldSamples" in sim.value) {
        assert.equal(sim.value.worldSamples, 6)
      }

      const cmp = yield* box.compare({
        windowId: playerObs.pendingWindows[0]!.windowId,
        samples: 4,
        baseSeed: 500
      })
      assert.equal(cmp.ok, true)
      if (cmp.ok) {
        assert.ok(cmp.value.candidates.length >= 1)
      }
    }).pipe(Effect.provide(ChanceService.seeded))
  )
})

test("Stage 7 Held-out Scenario 1 (Crown & Dagger): bluffing, challenges, mandatory Coup at >=10 coins, and exact replay", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const game = makeCoupLiteGame()
      const session = yield* createSession(game)

      // Fixed deck: p1=[Assassin, Captain] (no Duke!), p2=[Duke, Contessa]
      const initSnap = yield* session.getSnapshot()
      const p1Obs = observeSnapshot(game, initSnap, Viewer.player("p1"))
      assert.deepEqual(
        p1Obs.observation.players["p1"]!.cards.map((c) => c.role),
        ["Assassin", "Captain"]
      )
      assert.deepEqual(
        p1Obs.observation.players["p2"]!.cards.map((c) => c.role),
        ["HIDDEN", "HIDDEN"]
      )

      // Turn 1: p1 bluffs Duke Tax -> p2 challenges -> bluff caught!
      const w1 = initSnap.pending[0]!
      yield* session.submit({
        id: "t1-bluff",
        windowId: w1.windowId,
        playerId: "p1",
        actionId: "tax",
        payload: {}
      })
      const afterClaim = yield* session.getSnapshot()
      const wChallenge = afterClaim.pending[0]!
      assert.equal(wChallenge.specId, "respondToClaim")

      yield* session.submit({
        id: "t1-challenge",
        windowId: wChallenge.windowId,
        playerId: "p2",
        actionId: "challengeClaim",
        payload: {}
      })

      const afterCaught = yield* session.getSnapshot()
      assert.equal(afterCaught.world.stateByPlayer["p1"]!.coins, 2) // +3 cancelled
      assert.equal(
        afterCaught.world.stateByPlayer["p1"]!.cards.filter((c) => !c.revealed).length,
        1
      )

      // Turn 2: p2 truthfully claims Duke Tax -> p1 challenges -> p1 loses last card -> p2 wins!
      const w2 = afterCaught.pending[0]!
      yield* session.submit({
        id: "t2-truth-tax",
        windowId: w2.windowId,
        playerId: "p2",
        actionId: "tax",
        payload: {}
      })
      const afterP2Tax = yield* session.getSnapshot()
      const w2Challenge = afterP2Tax.pending[0]!
      yield* session.submit({
        id: "t2-bad-challenge",
        windowId: w2Challenge.windowId,
        playerId: "p1",
        actionId: "challengeClaim",
        payload: {}
      })

      const finalSnap = yield* session.getSnapshot()
      assert.equal(finalSnap.status, "finished")
      assert.equal(game.getOutcome!(finalSnap.world).winner, "p2")
      assert.equal(finalSnap.world.stateByPlayer["p2"]!.coins, 5) // 2 + 3

      // Exact deterministic replay verification
      const log = yield* session.getReplayLog()
      const replayed = yield* replayGame(game, log)
      assert.deepEqual(replayed.snapshot, finalSnap)
    }).pipe(
      Effect.provide(
        ChanceService.fixed([
          [
            "Assassin",
            "Captain",
            "Duke",
            "Contessa",
            "Duke",
            "Duke",
            "Assassin",
            "Assassin",
            "Captain",
            "Captain",
            "Contessa",
            "Contessa"
          ]
        ])
      )
    )
  )

  // Verify mandatory Coup rule at >= 10 coins
  await Effect.runPromise(
    Effect.gen(function* () {
      const game = makeCoupLiteGame()
      const init = yield* initGame(game, { seed: 11 })
      const richSnapshot = {
        ...init.snapshot,
        world: {
          ...init.snapshot.world,
          stateByPlayer: {
            ...init.snapshot.world.stateByPlayer,
            p1: { ...init.snapshot.world.stateByPlayer["p1"]!, coins: 10 }
          }
        }
      }
      const winId = richSnapshot.pending[0]!.windowId
      const illegalIncome = yield* Effect.exit(
        submitCommand(game, richSnapshot, {
          id: "illegal-income",
          windowId: winId,
          playerId: "p1",
          actionId: "income",
          payload: {}
        })
      )
      assert.equal(Exit.isFailure(illegalIncome), true)

      const legalCoup = yield* submitCommand(game, richSnapshot, {
        id: "forced-coup",
        windowId: winId,
        playerId: "p1",
        actionId: "coup",
        payload: {}
      })
      assert.equal(legalCoup.snapshot.world.stateByPlayer["p1"]!.coins, 3)
      assert.equal(
        legalCoup.snapshot.world.stateByPlayer["p2"]!.cards.filter((c) => !c.revealed).length,
        1
      )
    }).pipe(Effect.provide(ChanceService.seeded))
  )
})

test("Stage 7 Held-out Scenario 2 (Spice Guild Exchange): private editable orders, uniform midpoint clearing, deadline timeout, and exact replay", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const game = makeMarketMakerGame({ maxDays: 2 })
      const session = yield* createSession(game)

      // Day 1: initial referencePrice is 6; harvest="shortage" => 6 + 3 = 9
      const snap0 = yield* session.getSnapshot()
      assert.equal(snap0.world.referencePrice, 9)
      const w1 = snap0.pending[0]!
      assert.equal(w1.visibility, "private")
      assert.equal(w1.revisionPolicy, "editable")

      // m1 submits initial buy @ 6, then edits to buy @ 10 before close
      yield* session.submit({
        id: "d1-m1-v1",
        windowId: w1.windowId,
        playerId: "m1",
        actionId: "postOrder",
        payload: { side: "buy", limitPrice: 6, quantity: 1 }
      })
      const midSnap = yield* session.getSnapshot()
      // m2 cannot see m1's private order
      const m2Obs = observeSnapshot(game, midSnap, Viewer.player("m2"))
      assert.equal(Object.keys(m2Obs.pendingWindows[0]!.submissions ?? {}).length, 0)

      yield* session.submit({
        id: "d1-m1-v2",
        windowId: w1.windowId,
        playerId: "m1",
        actionId: "postOrder",
        payload: { side: "buy", limitPrice: 10, quantity: 1 }
      })

      // m2 submits sell @ 6
      yield* session.submit({
        id: "d1-m2",
        windowId: w1.windowId,
        playerId: "m2",
        actionId: "postOrder",
        payload: { side: "sell", limitPrice: 6, quantity: 1 }
      })

      // m3 times out at daily closing bell -> defaults to hold; clearing price = floor((10 + 6)/2) = 8
      yield* session.triggerDeadline({
        id: "d1-close",
        windowId: w1.windowId,
        observedAtMs: w1.deadlineAtMs!
      })

      const snapDay2 = yield* session.getSnapshot()
      assert.equal(snapDay2.world.tradeTape.length, 1)
      assert.equal(snapDay2.world.tradeTape[0]!.price, 8)
      assert.equal(snapDay2.world.merchants["m1"]!.gold, 12) // 20 - 8
      assert.equal(snapDay2.world.merchants["m1"]!.spice, 4) // 3 + 1
      assert.equal(snapDay2.world.merchants["m2"]!.gold, 30) // 22 + 8
      assert.equal(snapDay2.world.merchants["m2"]!.spice, 1) // 2 - 1
      assert.equal(snapDay2.virtualTime, 1)
      // Day 1 clearing price updated referencePrice to 8; Day 2 harvest="bumper" => 8 - 2 = 6
      assert.equal(snapDay2.world.referencePrice, 6)

      // Day 2: all hold via deadline -> game completes cleanly
      const w2 = snapDay2.pending[0]!
      yield* session.triggerDeadline({
        id: "d2-close",
        windowId: w2.windowId,
        observedAtMs: w2.deadlineAtMs!
      })

      const finalSnap = yield* session.getSnapshot()
      assert.equal(finalSnap.status, "finished")
      assert.equal(finalSnap.virtualTime, 2)

      // Exact replay check
      const log = yield* session.getReplayLog()
      const replayed = yield* replayGame(game, log)
      assert.deepEqual(replayed.snapshot, finalSnap)
    }).pipe(Effect.provide(ChanceService.fixed(["shortage", "bumper"])))
  )
})

test("Stage 7 Benchmark: evaluatePrototype passes 100/100 on held-out rulebooks, runs suite, and catches broken fixtures/missing coverage", async () => {
  const suite = await Effect.runPromise(
    runBenchmarkSuite([
      {
        game: CoupLiteGame,
        options: { rulebook: CoupLiteRulebook, simulatedGames: 3, baseSeed: 8100 }
      },
      {
        game: MarketMakerGame,
        options: { rulebook: MarketMakerRulebook, simulatedGames: 3, baseSeed: 8200 }
      },
      {
        game: TicTacToeGame,
        options: { simulatedGames: 3, baseSeed: 8300 }
      },
      {
        game: FantasySkirmishGame,
        options: { simulatedGames: 3, baseSeed: 8400 }
      }
    ])
  )

  assert.equal(suite.allPassed, true)
  assert.equal(suite.averageScore, 100)
  for (const report of suite.reports) {
    // Report satisfies BenchmarkReportSchema
    const decoded = Schema.decodeUnknownSync(BenchmarkReportSchema)(
      JSON.parse(JSON.stringify(report))
    )
    assert.equal(decoded.passed, true)
    assert.equal(decoded.score, 100)
    const formatted = formatBenchmarkReport(report)
    assert.ok(formatted.includes("PASS"))
  }

  // Verify the harness catches a failing fixture AND missing rulebook requirement coverage
  const brokenRulebook: RulebookSpec<any> = {
    id: "broken-spec",
    title: "Deliberately Failing Rulebook",
    summary: "Ensures evaluatePrototype accurately reports failures.",
    requirements: [
      {
        id: "req-missing",
        document: "nonexistent-rulebook",
        section: "99-missing",
        description: "Uncovered requirement"
      }
    ],
    ambiguities: [],
    fixtures: [
      {
        id: "fixture-always-fails",
        description: "Intentionally failing conformance check",
        requirementIds: ["req-missing"],
        run: () => Effect.fail("expected rule mismatch")
      }
    ]
  }

  const brokenReport = await Effect.runPromise(
    evaluatePrototype(TicTacToeGame, {
      rulebook: brokenRulebook,
      simulatedGames: 2,
      baseSeed: 8500
    })
  )
  assert.equal(brokenReport.passed, false)
  assert.ok(brokenReport.score < 100)
  assert.equal(
    brokenReport.checks.find((c) => c.name === "rule-traceability")?.passed,
    false
  )
  assert.equal(
    brokenReport.checks.find((c) => c.name === "rulebook-fixtures")?.passed,
    false
  )
})

test("Stage 7 Round 1 regressions (S1-S10): runtime validation, detached observations, private-context redaction & rollout guards, strict IR validation, benchmark integrity", async () => {
  // S10: unused helper removed
  assert.equal("getLegalActionsForToolbox" in AgentsModule, false)

  // S1 & S9: commit, actionChoices, simulate, compare validate runtime inputs & work budgets
  await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(TicTacToeGame, { seed: 42 })
      const xBox = createAgentToolbox(session, {
        viewer: Viewer.player("X"),
        maxSimulationSamples: 10,
        maxSimulationDecisions: 50,
        maxTotalSimulationWork: 100
      })
      const obs0 = yield* xBox.observe()
      const winId = obs0.pendingWindows[0]!.windowId

      // S1: missing commandId rejected cleanly and replay log remains readable
      const badCommit = yield* xBox.commit({
        commandId: undefined as unknown as string,
        windowId: winId,
        actionId: "placeMark",
        payload: { row: 0, col: 0 }
      })
      assert.equal(badCommit.ok, false)
      if (!badCommit.ok) assert.equal(badCommit.error.code, "InvalidToolInputError")

      const afterBad = yield* session.getSnapshot()
      assert.equal(afterBad.revision, 1) // unchanged
      const replayAfterBad = yield* replayGame(TicTacToeGame, yield* session.getReplayLog())
      assert.deepEqual(replayAfterBad.snapshot, afterBad)

      // S9: fractional maxDecisions, string baseSeed, excessive work rejected
      const fracSim = yield* xBox.simulate({ samples: 2, maxDecisions: 1.5 })
      assert.equal(fracSim.ok, false)
      if (!fracSim.ok) assert.equal(fracSim.error.code, "InvalidToolInputError")

      const strSeedSim = yield* xBox.simulate({
        samples: 2,
        baseSeed: "42" as unknown as number
      })
      assert.equal(strSeedSim.ok, false)
      if (!strSeedSim.ok) assert.equal(strSeedSim.error.code, "InvalidToolInputError")

      const overCapSim = yield* xBox.simulate({ samples: 5, maxDecisions: 30 }) // 5*30 = 150 > 100
      assert.equal(overCapSim.ok, false)
      if (!overCapSim.ok) assert.equal(overCapSim.error.code, "InvalidToolInputError")

      const badCmp = yield* xBox.compare({
        windowId: winId,
        samples: 2,
        maxDecisions: 2.5
      })
      assert.equal(badCmp.ok, false)
      if (!badCmp.ok) assert.equal(badCmp.error.code, "InvalidToolInputError")
    }).pipe(Effect.provide(ChanceService.seeded))
  )

  // S2: mutating observe() or actionChoices() output cannot mutate live session state
  await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(MarketMakerGame, { seed: 5 })
      const m1Box = createAgentToolbox(session, { viewer: Viewer.player("m1") })
      const obs = yield* m1Box.observe()
      const origGold = obs.observation.merchants["m1"]!.gold
      ;(obs.observation.merchants["m1"] as { gold: number }).gold = 999999
      const liveSnap = yield* session.getSnapshot()
      assert.equal(liveSnap.world.merchants["m1"]!.gold, origGold)
    }).pipe(Effect.provide(ChanceService.seeded))
  )

  // S3 & S4: privileged tick & private-interrupt tick blocked in public rollout & redacted in DSL
  const PrivInterruptWorldSchema = Schema.Struct({
    cancelled: Schema.Boolean,
    done: Schema.Boolean
  })
  type PrivInterruptWorld = typeof PrivInterruptWorldSchema["Type"]
  const NoopAction = defineAction<PrivInterruptWorld, Record<string, never>>({
    id: "noop",
    description: "Noop action",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<
      Record<string, never>,
      Json,
      never,
      never
    >,
    apply: (w) => ({ world: { ...w, done: true } })
  })
  const PrivInterruptGame = defineGameSync<PrivInterruptWorld>({
    id: "priv-interrupt-tick",
    version: "1.0.0",
    description: "Tests privileged tick & tick inside private interrupt",
    worldSchema: PrivInterruptWorldSchema as unknown as Schema.Codec<
      PrivInterruptWorld,
      Json,
      never,
      never
    >,
    initialWorld: () => ({ cancelled: false, done: false }),
    flow: Flow.sequence(
      "root",
      Flow.tick("secretTick", 42, { visibility: "privileged" }),
      Flow.interrupt("privInt", {
        specId: "privReact",
        cancelledPredicateId: "isCancelled",
        body: Flow.tick("innerPrivateTick", 99)
      }),
      Flow.decision("after", "publicStep"),
      Flow.complete("done")
    ),
    actions: [NoopAction],
    decisions: [
      {
        id: "privReact",
        description: "Private reaction window",
        participants: () => ["p1"],
        actions: ["noop"],
        visibility: "private"
      },
      {
        id: "publicStep",
        description: "Public step",
        participants: () => ["p1"],
        actions: ["noop"]
      }
    ],
    predicates: [
      {
        id: "isCancelled",
        description: "Cancelled check",
        evaluate: (w) => w.cancelled
      }
    ]
  })

  // S4: DSL redacts BOTH explicit privileged tick AND tick inside private interrupt for public viewer
  const pubDsl = projectGameDsl(PrivInterruptGame, { viewer: Viewer.public })
  const privDsl = projectGameDsl(PrivInterruptGame, { viewer: Viewer.privileged })
  assert.ok(!pubDsl.includes("42"))
  assert.ok(!pubDsl.includes("99"))
  assert.ok(privDsl.includes("tick +42"))
  assert.ok(privDsl.includes("tick +99"))

  // S3: public toolbox MUST NOT run authoritative rollout when privileged tick ran (even after private window closes)
  await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(PrivInterruptGame, { seed: 1 })
      const s0 = yield* session.getSnapshot()
      yield* session.submit({
        id: "c1",
        windowId: s0.pending[0]!.windowId,
        playerId: "p1",
        actionId: "noop",
        payload: {}
      })
      const pubBox = createAgentToolbox(session, {
        viewer: Viewer.public,
        evaluate: (snap) => snap.virtualTime ?? 0
      })
      const leakedSim = yield* pubBox.simulate({ samples: 1 })
      assert.equal(leakedSim.ok, false)
      if (!leakedSim.ok) {
        assert.equal(leakedSim.error.code, "MissingBeliefModelError")
      }
    }).pipe(Effect.provide(ChanceService.seeded))
  )

  // S5: decodeGameIR rejects nonexistent decision spec, self-cycle sequence, and numeric dependencyGraph
  const baseIr = extractGameIR(TicTacToeGame) as unknown as Record<string, Json>
  const missingSpecExit = await Effect.runPromiseExit(
    decodeGameIR({
      ...baseIr,
      flow: {
        entryId: "d1",
        instructions: {
          d1: { _tag: "Decision", id: "d1", specId: "doesNotExist" }
        }
      }
    })
  )
  assert.equal(Exit.isFailure(missingSpecExit), true)

  const selfCycleExit = await Effect.runPromiseExit(
    decodeGameIR({
      ...baseIr,
      flow: {
        entryId: "loopSeq",
        instructions: {
          loopSeq: { _tag: "Sequence", id: "loopSeq", children: ["loopSeq"] }
        }
      }
    })
  )
  assert.equal(Exit.isFailure(selfCycleExit), true)

  const badDepGraphExit = await Effect.runPromiseExit(
    decodeGameIR({
      ...baseIr,
      dependencyGraph: 12345
    })
  )
  assert.equal(Exit.isFailure(badDepGraphExit), true)

  // S6: docs/llms-full.txt withholds held-out benchmark scenarios and standalone rulebooks exist
  const llmsFullPath = path.resolve(process.cwd(), "docs", "llms-full.txt")
  if (fs.existsSync(llmsFullPath)) {
    const llmsFullContent = fs.readFileSync(llmsFullPath, "utf8")
    assert.equal(llmsFullContent.includes("GAME coup-lite@"), false)
    assert.equal(llmsFullContent.includes("GAME market-maker@"), false)
  }
  assert.equal(
    fs.existsSync(path.resolve(process.cwd(), "docs", "benchmarks", "crown-and-dagger.md")),
    true
  )
  assert.equal(
    fs.existsSync(path.resolve(process.cwd(), "docs", "benchmarks", "spice-guild-exchange.md")),
    true
  )

  // S7: rulebook with 0 fixtures fails conformance; untested required requirement fails conformance
  const zeroFixturesReport = await Effect.runPromise(
    evaluatePrototype(CoupLiteGame, {
      rulebook: { ...CoupLiteRulebook, fixtures: [] },
      simulatedGames: 1,
      baseSeed: 9001
    })
  )
  assert.equal(zeroFixturesReport.passed, false)
  assert.equal(
    zeroFixturesReport.checks.find((c) => c.name === "rulebook-fixtures")?.passed,
    false
  )

  const partialFixturesReport = await Effect.runPromise(
    evaluatePrototype(CoupLiteGame, {
      rulebook: { ...CoupLiteRulebook, fixtures: [CoupLiteRulebook.fixtures[0]!] },
      simulatedGames: 1,
      baseSeed: 9002
    })
  )
  assert.equal(partialFixturesReport.passed, false)
  assert.ok(partialFixturesReport.ruleCoverage.untestedRequirementIds.length > 0)

  // S8: game with a legitimate world field named `randomState` passes structural envelope check
  const RandomFieldWorldSchema = Schema.Struct({
    randomState: Schema.String,
    done: Schema.Boolean
  })
  type RandomFieldWorld = typeof RandomFieldWorldSchema["Type"]
  const FinishAction = defineAction<RandomFieldWorld, Record<string, never>>({
    id: "finish",
    description: "Finish",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<
      Record<string, never>,
      Json,
      never,
      never
    >,
    apply: (w) => ({ world: { ...w, done: true } })
  })
  const RandomFieldGame = defineGameSync<RandomFieldWorld>({
    id: "world-with-random-state-field",
    version: "1.0.0",
    description: "World with legitimate domain field named randomState",
    worldSchema: RandomFieldWorldSchema as unknown as Schema.Codec<
      RandomFieldWorld,
      Json,
      never,
      never
    >,
    initialWorld: () => ({ randomState: "sunny", done: false }),
    flow: Flow.sequence("root", Flow.decision("step", "pick"), Flow.complete("end")),
    actions: [FinishAction],
    decisions: [
      {
        id: "pick",
        description: "Pick finish",
        participants: () => ["p1"],
        actions: ["finish"],
        completion: CompletionPolicy.firstValid
      }
    ]
  })
  const randomFieldReport = await Effect.runPromise(
    evaluatePrototype(RandomFieldGame, { simulatedGames: 1, baseSeed: 9003 })
  )
  assert.equal(
    randomFieldReport.checks.find((c) => c.name === "information-boundaries")?.passed,
    true
  )
})

test("Stage 7 Round 2 regressions (S1/S3/S5/S6/S8/S9/S11/S12/S13): getter TOCTOU, restricted event history, chance handler validation, docs withholding, unverified private probe, compare candidate work cap, editable & 3-unit market fixtures, CLI flags", async () => {
  // S1: getter returning valid commandId on first read and undefined on second read must not corrupt session/replay
  await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(TicTacToeGame, { seed: 42 })
      const xBox = createAgentToolbox(session, { viewer: Viewer.player("X") })
      const obs0 = yield* xBox.observe()
      const winId = obs0.pendingWindows[0]!.windowId

      let reads = 0
      const trickyInput = {
        get commandId(): string {
          reads++
          return reads === 1 ? "stable-once" : (undefined as unknown as string)
        },
        windowId: winId,
        actionId: "placeMark",
        payload: { row: 0, col: 0 }
      }
      const committed = yield* xBox.commit(trickyInput)
      assert.equal(committed.ok, true)
      if (committed.ok) {
        assert.equal(committed.value.commandId, "stable-once")
      }
      // Replay log must remain cleanly readable and match snapshot
      const log = yield* session.getReplayLog()
      const replayed = yield* replayGame(TicTacToeGame, log)
      assert.deepEqual(replayed.snapshot, yield* session.getSnapshot())
    }).pipe(Effect.provide(ChanceService.seeded))
  )

  // S3: private event history or custom projectEvent blocks non-privileged authoritative rollout
  const EventLeakWorldSchema = Schema.Struct({ secretCount: Schema.Int, done: Schema.Boolean })
  type EventLeakWorld = typeof EventLeakWorldSchema["Type"]
  const StepAction = defineAction<EventLeakWorld, Record<string, never>>({
    id: "step",
    description: "Step",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<
      Record<string, never>,
      Json,
      never,
      never
    >,
    apply: (w) => ({ world: { ...w, done: true } })
  })
  const PrivateEventGame = defineGameSync<EventLeakWorld>({
    id: "private-event-history-game",
    version: "1.0.0",
    description: "Emits a privileged event during transition",
    worldSchema: EventLeakWorldSchema as unknown as Schema.Codec<
      EventLeakWorld,
      Json,
      never,
      never
    >,
    initialWorld: () => ({ secretCount: 1, done: false }),
    flow: Flow.sequence(
      "root",
      Flow.transition("emitSecret", "secretSetup"),
      Flow.decision("d1", "pickStep"),
      Flow.complete("done")
    ),
    actions: [StepAction],
    decisions: [
      {
        id: "pickStep",
        description: "Pick step",
        participants: () => ["p1"],
        actions: ["step"]
      }
    ],
    transitions: [
      {
        id: "secretSetup",
        description: "Emits privileged event",
        apply: (w) => ({
          world: w,
          events: [
            {
              type: "SecretNote",
              payload: { n: w.secretCount },
              visibility: EventVisibility.privileged()
            }
          ]
        })
      }
    ]
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const sessionWithSecret = yield* createSession(PrivateEventGame, { seed: 1 })
      const sessionWithoutSecret = yield* createSession(
        {
          ...PrivateEventGame,
          transitions: {
            secretSetup: {
              id: "secretSetup",
              description: "No privileged event",
              apply: (w) => ({ world: w, events: [] })
            }
          }
        },
        { seed: 1 }
      )
      const pubBoxWith = createAgentToolbox(sessionWithSecret, {
        viewer: Viewer.public,
        evaluate: (snap) => snap.nextEventSeq
      })
      const pubBoxWithout = createAgentToolbox(sessionWithoutSecret, {
        viewer: Viewer.public,
        evaluate: (snap) => snap.nextEventSeq
      })
      const simWith = yield* pubBoxWith.simulate({ samples: 2 })
      const simWithout = yield* pubBoxWithout.simulate({ samples: 2 })
      // Zero 1-bit oracle (both succeed identically) AND zero nextEventSeq leakage (identical rollout means)
      assert.equal(simWith.ok, true)
      assert.equal(simWithout.ok, true)
      if (simWith.ok && simWithout.ok) {
        assert.deepEqual(simWith.value, simWithout.value)
      }
      // Host can also explicitly force requireBeliefModel: true
      const forcedBeliefBox = createAgentToolbox(sessionWithSecret, {
        viewer: Viewer.public,
        requireBeliefModel: true
      })
      const forcedRes = yield* forcedBeliefBox.simulate({ samples: 1 })
      assert.equal(forcedRes.ok, false)
      if (!forcedRes.ok) assert.equal(forcedRes.error.code, "MissingBeliefModelError")
    }).pipe(Effect.provide(ChanceService.seeded))
  )

  // S5: decodeGameIR rejects Chance instruction referencing nonexistent handlerId
  const cantStopIr = extractGameIR(CantStopGame) as unknown as Record<string, Json>
  const clonedFlow = JSON.parse(JSON.stringify(cantStopIr["flow"])) as {
    entryId: string
    instructions: Record<string, Record<string, unknown>>
  }
  const chanceKey = Object.keys(clonedFlow.instructions).find(
    (k) => clonedFlow.instructions[k]!["_tag"] === "Chance"
  )!
  clonedFlow.instructions[chanceKey]!["handlerId"] = "does-not-exist"
  const badHandlerExit = await Effect.runPromiseExit(
    decodeGameIR({
      ...cantStopIr,
      flow: clonedFlow as unknown as Json
    })
  )
  assert.equal(Exit.isFailure(badHandlerExit), true)

  // S6: released docs site (plan.html, modules/benchmark.html) withhold held-out scenarios & contracts
  const siteDir = path.resolve(process.cwd(), "docs", "site")
  if (fs.existsSync(path.join(siteDir, "plan.html"))) {
    const planHtml = fs.readFileSync(path.join(siteDir, "plan.html"), "utf8")
    assert.equal(planHtml.includes("coup-lite"), false)
    assert.equal(planHtml.includes("market-maker"), false)
    assert.equal(planHtml.includes("Crown &amp; Dagger"), false)
    assert.equal(planHtml.includes("Spice Guild"), false)
  }
  if (fs.existsSync(path.join(siteDir, "modules", "benchmark.html"))) {
    const benchHtml = fs.readFileSync(path.join(siteDir, "modules", "benchmark.html"), "utf8")
    assert.equal(benchHtml.includes("CrownAndDagger"), false)
    assert.equal(benchHtml.includes("SpiceGuild"), false)
  }

  // S8: deadline-only market run without any private submission reports private-window probe unverified
  const deadlineOnlyPolicy = {
    choose: (input: { readonly prng: any }) => ({ choice: null, nextPrng: input.prng })
  }
  const deadlineOnlyReport = await Effect.runPromise(
    evaluatePrototype(MarketMakerGame, {
      simulatedGames: 1,
      baseSeed: 9101,
      policy: deadlineOnlyPolicy as unknown as any
    })
  )
  const infoCheck = deadlineOnlyReport.checks.find((c) => c.name === "information-boundaries")
  assert.equal(infoCheck?.passed, false)
  assert.ok(infoCheck?.details.includes("Unverified"))

  // S9: compare total work cap includes candidate count (9 candidates * 1 sample * 1 decision = 9 > 1)
  await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(TicTacToeGame, { seed: 42 })
      const xBox = createAgentToolbox(session, {
        viewer: Viewer.player("X"),
        maxSimulationSamples: 10,
        maxSimulationDecisions: 10,
        maxTotalSimulationWork: 1
      })
      const obs0 = yield* xBox.observe()
      const cmp = yield* xBox.compare({
        windowId: obs0.pendingWindows[0]!.windowId,
        samples: 1,
        maxDecisions: 1
      })
      assert.equal(cmp.ok, false)
      if (!cmp.ok) assert.equal(cmp.error.code, "InvalidToolInputError")
    }).pipe(Effect.provide(ChanceService.seeded))
  )

  // S11: locked-order Spice Guild candidate fails SpiceGuildRulebook's editable order fixture
  const lockedMarketGame = {
    ...MarketMakerGame,
    decisions: {
      ...MarketMakerGame.decisions,
      dailyCallAuction: {
        ...MarketMakerGame.decisions["dailyCallAuction"]!,
        revisionPolicy: "locked" as const
      }
    }
  }
  const lockedReport = await Effect.runPromise(
    evaluatePrototype(lockedMarketGame, {
      rulebook: MarketMakerRulebook,
      simulatedGames: 1,
      baseSeed: 9102
    })
  )
  assert.equal(lockedReport.passed, false)
  assert.equal(
    lockedReport.fixtures.find((f) => f.id === "fixture-order-secrecy-and-edit")?.passed,
    false
  )

  // S12: 3-unit affordable order clears in MarketMakerGame (verified via fixture-multi-unit-order)
  const validMarketReport = await Effect.runPromise(
    evaluatePrototype(MarketMakerGame, {
      rulebook: MarketMakerRulebook,
      simulatedGames: 1,
      baseSeed: 9103
    })
  )
  assert.equal(
    validMarketReport.fixtures.find((f) => f.id === "fixture-multi-unit-order")?.passed,
    true
  )

  // S13: incomplete --candidate CLI invocation exits nonzero instead of running bundled suite
  const cliRes = spawnSync(
    "bun",
    ["run", "scripts/run-benchmark.ts", "--rulebook", "spice-guild-exchange", "--candidate"],
    { cwd: process.cwd(), encoding: "utf8" }
  )
  if (!cliRes.error) {
    assert.notEqual(cliRes.status, 0)
  }
})

test("Stage 7 Round 3 regressions (S9/S14/S15/S16): single candidate discovery in compare, default compare on Tic-Tac-Toe opening, IR duplicate/edge validation, Crown & Dagger steal/assassinate coverage", async () => {
  // S14: default compare({ windowId }) succeeds on Tic-Tac-Toe opening (9 candidates under default 20,000 work cap)
  await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(TicTacToeGame, { seed: 42 })
      const xBox = createAgentToolbox(session, { viewer: Viewer.player("X") })
      const obs0 = yield* xBox.observe()
      const cmp = yield* xBox.compare({ windowId: obs0.pendingWindows[0]!.windowId })
      assert.equal(cmp.ok, true)
      if (cmp.ok) {
        assert.equal(cmp.value.candidates.length, 9)
      }
    }).pipe(Effect.provide(ChanceService.seeded))
  )

  // S9: stateful legalPayloads callback returning 1 candidate first and 2 second is only discovered ONCE under budget=1
  let discoveryCalls = 0
  const StatefulSchema = Schema.Struct({ done: Schema.Boolean })
  type StatefulWorld = typeof StatefulSchema["Type"]
  const StatefulAction = defineAction<StatefulWorld, { readonly k: number }>({
    id: "pickK",
    description: "Pick k",
    paramsSchema: Schema.Struct({ k: Schema.Int }) as unknown as Schema.Codec<
      { readonly k: number },
      Json,
      never,
      never
    >,
    legalPayloads: () => {
      discoveryCalls++
      return discoveryCalls === 1 ? [{ k: 1 }] : [{ k: 1 }, { k: 2 }]
    },
    apply: (w) => ({ world: { ...w, done: true } })
  })
  const StatefulGame = defineGameSync<StatefulWorld>({
    id: "stateful-discovery-game",
    version: "1.0.0",
    description: "Tests single-pass candidate discovery",
    worldSchema: StatefulSchema as unknown as Schema.Codec<StatefulWorld, Json, never, never>,
    initialWorld: () => ({ done: false }),
    flow: Flow.sequence("root", Flow.decision("d1", "pick"), Flow.complete("end")),
    actions: [StatefulAction],
    decisions: [
      { id: "pick", description: "Pick", participants: () => ["p1"], actions: ["pickK"] }
    ]
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(StatefulGame, { seed: 1 })
      const box = createAgentToolbox(session, {
        viewer: Viewer.player("p1"),
        maxTotalSimulationWork: 1
      })
      const snap = yield* session.getSnapshot()
      discoveryCalls = 0
      const cmp = yield* box.compare({
        windowId: snap.pending[0]!.windowId,
        samples: 1,
        maxDecisions: 1
      })
      assert.equal(cmp.ok, true)
      if (cmp.ok) {
        assert.equal(cmp.value.candidates.length, 1)
      }
    }).pipe(Effect.provide(ChanceService.seeded))
  )

  // S15: decodeGameIR rejects duplicate registry IDs and dependency edges referencing absent nodes
  const baseIr = extractGameIR(TicTacToeGame) as unknown as Record<string, Json>
  const dupActionExit = await Effect.runPromiseExit(
    decodeGameIR({
      ...baseIr,
      actions: [
        ...(baseIr["actions"] as readonly Json[]),
        ...(baseIr["actions"] as readonly Json[])
      ]
    })
  )
  assert.equal(Exit.isFailure(dupActionExit), true)

  const badEdgeExit = await Effect.runPromiseExit(
    decodeGameIR({
      ...baseIr,
      dependencyGraph: {
        nodes: [{ id: "nodeA", kind: "event", label: "A" }],
        edges: [{ from: "nodeA", to: "missingNode", relation: "triggers" }],
        cycles: [],
        synergies: []
      }
    })
  )
  assert.equal(Exit.isFailure(badEdgeExit), true)

  // S16: removing steal and assassinate from Crown & Dagger fails rulebook conformance
  const { steal: _s, assassinate: _a, ...reducedActions } = CoupLiteGame.actions
  const strippedCoupGame = {
    ...CoupLiteGame,
    actions: reducedActions,
    decisions: {
      ...CoupLiteGame.decisions,
      declareTurnAction: {
        ...CoupLiteGame.decisions["declareTurnAction"]!,
        actions: ["income", "tax", "coup"]
      }
    }
  }
  const strippedReport = await Effect.runPromise(
    evaluatePrototype(strippedCoupGame, {
      rulebook: CoupLiteRulebook,
      simulatedGames: 1,
      baseSeed: 9201
    })
  )
  assert.equal(strippedReport.passed, false)
  assert.equal(
    strippedReport.checks.find((c) => c.name === "rule-traceability")?.passed,
    false
  )
  assert.equal(
    strippedReport.checks.find((c) => c.name === "rulebook-fixtures")?.passed,
    false
  )
})

test("Stage 7 Round 4 regressions (S3/S16/S17): Flow.parallel restricted branch state requires BeliefSampler, requireBeliefModel=false cannot bypass hidden-state guard, Crown & Dagger 10-coin coup & upfront assassinate fee", async () => {
  // S17: requireBeliefModel: false MUST NOT bypass hidden-state guard on Love Letter
  await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(LoveLetterGame, { seed: 7 })
      const pubBox = createAgentToolbox(session, {
        viewer: Viewer.public,
        requireBeliefModel: false
      })
      const sim = yield* pubBox.simulate({ samples: 1 })
      assert.equal(sim.ok, false)
      if (!sim.ok) assert.equal(sim.error.code, "MissingBeliefModelError")
    }).pipe(Effect.provide(ChanceService.seeded))
  )

  // S3: Flow.parallel retaining a privileged branch event must require BeliefSampler identically across paired observations
  const ParWorldSchema = Schema.Struct({
    score: Schema.Int,
    done: Schema.Boolean
  })
  type ParWorld = typeof ParWorldSchema["Type"]
  const ParAction = defineAction<ParWorld, Record<string, never>>({
    id: "go",
    description: "Go",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<
      Record<string, never>,
      Json,
      never,
      never
    >,
    apply: (w) => ({ world: { ...w, done: true } })
  })
  const makeParGame = (emitPrivileged: boolean) =>
    defineGameSync<ParWorld>({
      id: "parallel-priv-event-test",
      version: "1.0.0",
      description: "Parallel branch retaining privileged event until merge",
      worldSchema: ParWorldSchema as unknown as Schema.Codec<ParWorld, Json, never, never>,
      initialWorld: () => ({ score: 0, done: false }),
      flow: Flow.sequence(
        "root",
        Flow.parallel("par", {
          mergeId: "mergeScore",
          branches: [
            {
              branchId: "b1",
              flow: Flow.sequence(
                "b1seq",
                Flow.transition("b1setup", "branchSetup"),
                Flow.decision("b1dec", "pickGo")
              )
            },
            {
              branchId: "b2",
              flow: Flow.decision("b2dec", "pickGo")
            }
          ]
        }),
        Flow.complete("done")
      ),
      actions: [ParAction],
      decisions: [
        { id: "pickGo", description: "Go", participants: () => ["p1"], actions: ["go"] }
      ],
      transitions: [
        {
          id: "branchSetup",
          description: "Optionally emits privileged event inside branch",
          apply: (w) => ({
            world: w,
            events: emitPrivileged
              ? [{ type: "HiddenBranchPing", payload: {}, visibility: EventVisibility.privileged() }]
              : []
          })
        }
      ],
      merges: [
        {
          id: "mergeScore",
          description: "Scores 1 if privileged event reached merge",
          merge: (baseWorld, branches) => {
            const sawPing = branches.some((b) =>
              b.events.some((e) => e.type === "HiddenBranchPing")
            )
            return {
              ok: true as const,
              world: { ...baseWorld, score: sawPing ? 1 : 0, done: true }
            }
          }
        }
      ],
      getOutcome: (w) => ({
        winner: null,
        isDraw: false,
        scores: { p1: w.score },
        summary: `score=${w.score}`
      })
    })

  await Effect.runPromise(
    Effect.gen(function* () {
      const gWith = makeParGame(true)
      const gWithout = makeParGame(false)
      const sWith = yield* createSession(gWith, { seed: 1 })
      const sWithout = yield* createSession(gWithout, { seed: 1 })
      const bWith = createAgentToolbox(sWith, { viewer: Viewer.player("p1") })
      const bWithout = createAgentToolbox(sWithout, { viewer: Viewer.player("p1") })

      const obsWith = yield* bWith.observe()
      const obsWithout = yield* bWithout.observe()
      assert.deepEqual(obsWith.observation, obsWithout.observation)

      // Both require BeliefSampler identically (zero leakage, zero 1-bit oracle)
      const simWith = yield* bWith.simulate({ samples: 1 })
      const simWithout = yield* bWithout.simulate({ samples: 1 })
      assert.equal(simWith.ok, false)
      assert.equal(simWithout.ok, false)
      if (!simWith.ok && !simWithout.ok) {
        assert.equal(simWith.error.code, "MissingBeliefModelError")
        assert.equal(simWithout.error.code, "MissingBeliefModelError")
      }
      const cmpWith = yield* bWith.compare({
        windowId: obsWith.pendingWindows[0]!.windowId,
        samples: 1
      })
      const cmpWithout = yield* bWithout.compare({
        windowId: obsWithout.pendingWindows[0]!.windowId,
        samples: 1
      })
      assert.equal(cmpWith.ok, false)
      assert.equal(cmpWithout.ok, false)
    }).pipe(Effect.provide(ChanceService.seeded))
  )

  // S16: Crown & Dagger variants that allow income at >=10 coins OR defer assassinate fee both fail rulebook fixtures
  const lenientIncomeGame = {
    ...CoupLiteGame,
    actions: {
      ...CoupLiteGame.actions,
      income: {
        ...CoupLiteGame.actions["income"]!,
        isAvailable: () => true,
        legalPayloads: () => [{}],
        validate: () => ({ ok: true as const })
      }
    }
  }
  const lenientIncomeReport = await Effect.runPromise(
    evaluatePrototype(lenientIncomeGame, {
      rulebook: CoupLiteRulebook,
      simulatedGames: 1,
      baseSeed: 9301
    })
  )
  assert.equal(lenientIncomeReport.passed, false)
  assert.equal(
    lenientIncomeReport.fixtures.find((f) => f.id === "fixture-coup-unchallengeable")?.passed,
    false
  )

  const deferredAssassinateGame = {
    ...CoupLiteGame,
    actions: {
      ...CoupLiteGame.actions,
      assassinate: {
        ...CoupLiteGame.actions["assassinate"]!,
        apply: (world: any, playerId: string, params: any) => {
          const res = CoupLiteGame.actions["assassinate"]!.apply(world, playerId, params) as {
            readonly world: any
            readonly events?: readonly any[]
          }
          // Refund the 3 coins during declaration so fee is not charged up front
          return {
            ...res,
            world: {
              ...res.world,
              stateByPlayer: {
                ...res.world.stateByPlayer,
                [playerId]: {
                  ...res.world.stateByPlayer[playerId],
                  coins: res.world.stateByPlayer[playerId].coins + 3
                }
              }
            }
          }
        }
      }
    }
  }
  const deferredFeeReport = await Effect.runPromise(
    evaluatePrototype(deferredAssassinateGame, {
      rulebook: CoupLiteRulebook,
      simulatedGames: 1,
      baseSeed: 9302
    })
  )
  assert.equal(deferredFeeReport.passed, false)
  assert.equal(
    deferredFeeReport.fixtures.find((f) => f.id === "fixture-assassinate-and-challenge")?.passed,
    false
  )

  // S3 (Round 5): nested SimulationSpec child sharing parent's id & version with hasHiddenState=true requires BeliefSampler
  const NestedWorldSchema = Schema.Struct({ done: Schema.Boolean })
  type NestedWorld = typeof NestedWorldSchema["Type"]
  const NestedAct = defineAction<NestedWorld, Record<string, never>>({
    id: "go",
    description: "Go",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<
      Record<string, never>,
      Json,
      never,
      never
    >,
    apply: (w) => ({ world: { ...w, done: true } })
  })
  const hiddenChildSameId = defineGameSync<NestedWorld>({
    id: "shared-sim-id",
    version: "1.0.0",
    description: "Hidden child sharing parent id & version",
    worldSchema: NestedWorldSchema as unknown as Schema.Codec<NestedWorld, Json, never, never>,
    initialWorld: () => ({ done: true }),
    flow: Flow.complete("childEnd"),
    actions: [],
    decisions: [],
    information: {
      hasHiddenState: true,
      observeWorld: (w) => w
    }
  })
  const parentSameId = defineGameSync<NestedWorld>({
    id: "shared-sim-id",
    version: "1.0.0",
    description: "Parent nesting hidden child with same id & version",
    worldSchema: NestedWorldSchema as unknown as Schema.Codec<NestedWorld, Json, never, never>,
    initialWorld: () => ({ done: false }),
    flow: Flow.sequence(
      "root",
      Flow.decision("d1", "pick"),
      Flow.simulate("runChild", "childSim"),
      Flow.complete("end")
    ),
    actions: [NestedAct],
    decisions: [
      { id: "pick", description: "Pick", participants: () => ["p1"], actions: ["go"] }
    ],
    simulations: [
      {
        id: "childSim",
        description: "Runs hidden child",
        childGame: hiddenChildSameId,
        createChildWorld: () => ({ done: true }),
        extractResult: (childSnap) => childSnap.world,
        applyResult: (parentWorld) => ({ world: parentWorld })
      }
    ]
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const s = yield* createSession(parentSameId, { seed: 1 })
      const box = createAgentToolbox(s, { viewer: Viewer.player("p1") })
      const obs = yield* box.observe()
      const sim = yield* box.simulate({ samples: 1 })
      const cmp = yield* box.compare({ windowId: obs.pendingWindows[0]!.windowId, samples: 1 })
      assert.equal(sim.ok, false)
      assert.equal(cmp.ok, false)
      if (!sim.ok) assert.equal(sim.error.code, "MissingBeliefModelError")
      if (!cmp.ok) assert.equal(cmp.error.code, "MissingBeliefModelError")
    }).pipe(Effect.provide(ChanceService.seeded))
  )

  // S16 (Round 5): Crown & Dagger variants allowing income at exactly 10g OR tax at 11g both fail fixture-coup-unchallengeable
  const allowAtExactly10Game = {
    ...CoupLiteGame,
    actions: {
      ...CoupLiteGame.actions,
      income: {
        ...CoupLiteGame.actions["income"]!,
        isAvailable: (w: any, pid: string) => (w.stateByPlayer[pid]?.coins ?? 0) <= 10,
        legalPayloads: (w: any, pid: string) => ((w.stateByPlayer[pid]?.coins ?? 0) <= 10 ? [{}] : []),
        validate: (w: any, pid: string) =>
          (w.stateByPlayer[pid]?.coins ?? 0) <= 10
            ? ({ ok: true as const })
            : ({ ok: false as const, reason: "Must Coup above 10" })
      }
    }
  }
  const allowAt10Report = await Effect.runPromise(
    evaluatePrototype(allowAtExactly10Game, {
      rulebook: CoupLiteRulebook,
      simulatedGames: 1,
      baseSeed: 9303
    })
  )
  assert.equal(
    allowAt10Report.fixtures.find((f) => f.id === "fixture-coup-unchallengeable")?.passed,
    false
  )

  const allowTaxAt11Game = {
    ...CoupLiteGame,
    actions: {
      ...CoupLiteGame.actions,
      tax: {
        ...CoupLiteGame.actions["tax"]!,
        isAvailable: () => true,
        legalPayloads: () => [{}],
        validate: () => ({ ok: true as const })
      }
    }
  }
  const allowTaxAt11Report = await Effect.runPromise(
    evaluatePrototype(allowTaxAt11Game, {
      rulebook: CoupLiteRulebook,
      simulatedGames: 1,
      baseSeed: 9304
    })
  )
  assert.equal(
    allowTaxAt11Report.fixtures.find((f) => f.id === "fixture-coup-unchallengeable")?.passed,
    false
  )

  // S18 (Round 6): candidate charging 0 coins for Coup at exactly 10g fails fixture-coup-unchallengeable
  const freeCoupAt10Game = {
    ...CoupLiteGame,
    actions: {
      ...CoupLiteGame.actions,
      coup: {
        ...CoupLiteGame.actions["coup"]!,
        apply: (world: any, playerId: string, params: any) => {
          const res = CoupLiteGame.actions["coup"]!.apply(world, playerId, params) as {
            readonly world: any
            readonly events?: readonly any[]
          }
          if (world.stateByPlayer[playerId].coins === 10) {
            return {
              ...res,
              world: {
                ...res.world,
                stateByPlayer: {
                  ...res.world.stateByPlayer,
                  [playerId]: {
                    ...res.world.stateByPlayer[playerId],
                    coins: 10
                  }
                }
              }
            }
          }
          return res
        }
      }
    }
  }
  const freeCoupReport = await Effect.runPromise(
    evaluatePrototype(freeCoupAt10Game, {
      rulebook: CoupLiteRulebook,
      simulatedGames: 1,
      baseSeed: 9305
    })
  )
  assert.equal(
    freeCoupReport.fixtures.find((f) => f.id === "fixture-coup-unchallengeable")?.passed,
    false
  )
})
