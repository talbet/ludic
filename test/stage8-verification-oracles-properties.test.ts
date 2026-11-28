import test from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect, Exit, Schema } from "effect"
import {
  ACCEPTANCE_CONTRACTS,
  AcceptanceScorecardSchema,
  Auction,
  auditObservationalEquivalence,
  canonicalJsonString,
  ChanceService,
  CompletionPolicy,
  createAgentToolbox,
  createPersistentSession,
  createSession,
  defineAction,
  defineGameSync,
  deserializeSnapshot,
  encodeSnapshot,
  evaluateAcceptanceScorecard,
  evaluatePrototype,
  exploreFiniteGameGraph,
  Flow,
  formatAcceptanceMarkdown,
  independentCallMarketOracle,
  independentVickreyOracle,
  initGame,
  legalActionsForPlayer,
  makeMemorySessionStore,
  nextIntInRange,
  observeSnapshot,
  recoverPersistentSession,
  replayGame,
  resolveTriggerQueue,
  runMutationChecks,
  runPropertyCheck,
  serializeSnapshot,
  SessionStore,
  solveTicTacToeMinimax,
  submitCommand,
  TieBreak,
  TimeoutPolicy,
  Viewer,
  type ContractAssessmentInput,
  type Json,
  type SessionStoreService
} from "../src/index.js"
import { makeJsonFileSessionStore } from "../src/persistence/fs.js"
import { CantStopGame, exactBustProbability } from "../src/examples/cant-stop.js"
import { CoupLiteGame, CoupLiteRulebook, makeCoupLiteGame } from "../src/examples/coup-lite.js"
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
import { makeSealedAuctionFixture } from "../src/examples/modern-art.js"
import { TicTacToeGame } from "../src/examples/tic-tac-toe.js"

test("Stage 8 Contracts: 22 stable acceptance contracts enforce non-offsetting critical gates, reject blank evidence/versions, and reject duplicate/unknown IDs", () => {
  assert.equal(ACCEPTANCE_CONTRACTS.length, 22)
  assert.equal(ACCEPTANCE_CONTRACTS.filter((c) => c.domain === "vision").length, 13)
  assert.equal(ACCEPTANCE_CONTRACTS.filter((c) => c.domain === "web").length, 9)

  // All 13 VISION contracts passing -> vision-scoped releaseReady = true
  const allVisionPass: ContractAssessmentInput[] = ACCEPTANCE_CONTRACTS.filter(
    (c) => c.domain === "vision"
  ).map((c) => ({
    id: c.id,
    status: "tested",
    passed: true,
    rulesVersion: "1.0.0",
    evidence: ["test/stage8-verification-oracles-properties.test.ts"]
  }))
  const visionScorecard = evaluateAcceptanceScorecard(allVisionPass, { domains: ["vision"] })
  const decoded = Schema.decodeUnknownSync(AcceptanceScorecardSchema)(visionScorecard)
  assert.equal(decoded.releaseReady, true)
  assert.equal(decoded.aggregateScore, 100)
  assert.deepEqual(decoded.criticalFailures, [])
  assert.ok(formatAcceptanceMarkdown(decoded).includes("VISION-PRIVATE"))

  // Critical failure (VISION-PRIVATE) CANNOT be offset even when 21/22 (95%) pass
  const mostlyPassButPrivacyFail: ContractAssessmentInput[] = ACCEPTANCE_CONTRACTS.map((c) => ({
    id: c.id,
    status: "tested",
    passed: c.id !== "VISION-PRIVATE",
    rulesVersion: "1.0.0",
    evidence: ["audit"]
  }))
  const failedGate = evaluateAcceptanceScorecard(mostlyPassButPrivacyFail)
  assert.equal(failedGate.aggregateScore, 95)
  assert.equal(failedGate.releaseReady, false)
  assert.deepEqual(failedGate.criticalFailures, ["VISION-PRIVATE"])

  // S6: whitespace-only evidence or blank/unassigned rulesVersion cannot earn a pass
  const blankEvidenceScorecard = evaluateAcceptanceScorecard(
    ACCEPTANCE_CONTRACTS.map((c) => ({
      id: c.id,
      status: "tested",
      passed: true,
      rulesVersion: "1.0.0",
      evidence: ["   "]
    }))
  )
  assert.equal(blankEvidenceScorecard.releaseReady, false)
  assert.equal(blankEvidenceScorecard.passedContracts, 0)

  const blankVersionScorecard = evaluateAcceptanceScorecard(
    ACCEPTANCE_CONTRACTS.map((c) => ({
      id: c.id,
      status: "tested",
      passed: true,
      rulesVersion: "  ",
      evidence: ["real-evidence"]
    }))
  )
  assert.equal(blankVersionScorecard.releaseReady, false)
  assert.equal(blankVersionScorecard.passedContracts, 0)

  // Rejects unknown or duplicate contract IDs
  assert.throws(() =>
    evaluateAcceptanceScorecard([
      {
        id: "VISION-UNKNOWN",
        status: "tested",
        passed: true,
        rulesVersion: "1.0.0",
        evidence: ["x"]
      }
    ])
  )
  assert.throws(() =>
    evaluateAcceptanceScorecard([
      {
        id: "VISION-HEADLESS",
        status: "tested",
        passed: true,
        rulesVersion: "1.0.0",
        evidence: ["a"]
      },
      {
        id: "VISION-HEADLESS",
        status: "tested",
        passed: true,
        rulesVersion: "1.0.0",
        evidence: ["b"]
      }
    ])
  )
})

test("Stage 8 Exhaustive Verification & Minimax Oracle: Tic-Tac-Toe checks all 5,478 states, every successor board, illegal moves, simultaneous BFS, and no-outcome flag", async () => {
  const init = await Effect.runPromise(
    initGame(TicTacToeGame, { seed: 1 }).pipe(Effect.provide(ChanceService.seeded))
  )

  // S3: Verify EVERY discovered legal move and EVERY successor board against board-derived expectations
  const expectedMovesPerBoard = new Map<string, Set<string>>()
  const sampledReachableBoards: typeof init.snapshot[] = []

  const report = await Effect.runPromise(
    exploreFiniteGameGraph(TicTacToeGame, init.snapshot, {
      maxStates: 10_000,
      onTransition: ({ from, playerId, actionId, payload, to }) => {
        assert.equal(actionId, "placeMark")
        assert.equal(playerId, from.world.activePlayer)
        const { row, col } = payload as { readonly row: number; readonly col: number }
        const idx = row * 3 + col
        assert.equal(from.world.board[idx], null, `Move (${row},${col}) targeted occupied cell`)
        // Check exact board mutation: ONLY cell `idx` changed from null to playerId
        for (let i = 0; i < 9; i++) {
          const expectedCell: string | null = i === idx ? playerId : from.world.board[i]!
          assert.equal(
            to.world.board[i],
            expectedCell,
            `Successor cell ${i} mismatch after (${row},${col})`
          )
        }
        const bKey = from.world.board.map((c) => c ?? ".").join("")
        let seen = expectedMovesPerBoard.get(bKey)
        if (!seen) {
          seen = new Set()
          expectedMovesPerBoard.set(bKey, seen)
          if (sampledReachableBoards.length < 25 && from.world.turnCount >= 1) {
            sampledReachableBoards.push(from)
          }
        }
        seen.add(`${row},${col}`)
      }
    })
  )

  // Canonical mathematical state counts of 3x3 Tic-Tac-Toe (X first, stop on win):
  assert.equal(report.truncated, false)
  assert.equal(report.truncatedActionDiscovery, false)
  assert.equal(report.reachableStates, 5478)
  assert.equal(report.nonTerminalStates, 4520)
  assert.equal(report.terminalStates, 958)
  assert.equal(report.winsByPlayer["X"], 626)
  assert.equal(report.winsByPlayer["O"], 316)
  assert.equal(report.draws, 16)
  assert.equal(report.allTerminalStatesHaveOutcome, true)
  assert.equal(expectedMovesPerBoard.size, 4520)

  // Verify every non-terminal board discovered EXACTLY its empty cells
  for (const [bKey, moves] of expectedMovesPerBoard.entries()) {
    const emptyCount = [...bKey].filter((c) => c === ".").length
    assert.equal(moves.size, emptyCount)
  }

  // S3: Verify illegal moves (occupied cell, wrong player, out-of-bounds) reject without mutation on reachable boards
  for (const snap of sampledReachableBoards) {
    const win = snap.pending[0]!
    const occupiedIdx = snap.world.board.findIndex((c) => c !== null)
    const occRow = Math.floor(occupiedIdx / 3)
    const occCol = occupiedIdx % 3
    const before = canonicalJsonString(await Effect.runPromise(encodeSnapshot(TicTacToeGame, snap)))

    const occExit = await Effect.runPromiseExit(
      submitCommand(TicTacToeGame, snap, {
        id: "ill-occ",
        windowId: win.windowId,
        playerId: snap.world.activePlayer,
        actionId: "placeMark",
        payload: { row: occRow, col: occCol }
      }).pipe(Effect.provide(ChanceService.seeded))
    )
    assert.equal(Exit.isFailure(occExit), true)

    const wrongPlayer = snap.world.activePlayer === "X" ? "O" : "X"
    const emptyIdx = snap.world.board.findIndex((c) => c === null)
    const wrongExit = await Effect.runPromiseExit(
      submitCommand(TicTacToeGame, snap, {
        id: "ill-player",
        windowId: win.windowId,
        playerId: wrongPlayer,
        actionId: "placeMark",
        payload: { row: Math.floor(emptyIdx / 3), col: emptyIdx % 3 }
      }).pipe(Effect.provide(ChanceService.seeded))
    )
    assert.equal(Exit.isFailure(wrongExit), true)

    const oobExit = await Effect.runPromiseExit(
      submitCommand(TicTacToeGame, snap, {
        id: "ill-oob",
        windowId: win.windowId,
        playerId: snap.world.activePlayer,
        actionId: "placeMark",
        payload: { row: 9, col: 0 }
      }).pipe(Effect.provide(ChanceService.seeded))
    )
    assert.equal(Exit.isFailure(oobExit), true)

    assert.equal(
      canonicalJsonString(await Effect.runPromise(encodeSnapshot(TicTacToeGame, snap))),
      before
    )
  }

  // S3 regression: a transposed-opening mutant MUST be caught by the exact same onTransition check!
  const transposedMutant = {
    ...TicTacToeGame,
    actions: {
      ...TicTacToeGame.actions,
      placeMark: {
        ...TicTacToeGame.actions["placeMark"]!,
        apply: (w: any, pid: string, p: { readonly row: number; readonly col: number }) =>
          TicTacToeGame.actions["placeMark"]!.apply(
            w,
            pid,
            w.turnCount === 0 ? { row: p.col, col: p.row } : p
          )
      }
    }
  }
  const mutantExit = await Effect.runPromiseExit(
    exploreFiniteGameGraph(transposedMutant, init.snapshot, {
      maxStates: 20,
      onTransition: ({ from, playerId, payload, to }) => {
        const { row, col } = payload as { readonly row: number; readonly col: number }
        if (to.world.board[row * 3 + col] !== playerId) {
          throw new Error(`Transposed move detected at (${row},${col})`)
        }
      }
    })
  )
  assert.equal(Exit.isFailure(mutantExit), true)

  // Independent board-only minimax oracle proves optimal play from empty board is a draw (0)
  assert.equal(solveTicTacToeMinimax(init.snapshot.world.board, "X"), 0)

  let cur = init.snapshot
  let moveNo = 0
  while (cur.status === "waiting") {
    moveNo++
    const turn = cur.world.activePlayer
    const win = cur.pending[0]!
    const legal = legalActionsForPlayer(TicTacToeGame, cur, turn)[0]!.payloads
    let bestPayload = legal[0]!.payload as { readonly row: number; readonly col: number }
    let bestVal = turn === "X" ? -2 : 2
    for (const p of legal) {
      const coords = p.payload as { readonly row: number; readonly col: number }
      const idx = coords.row * 3 + coords.col
      const nextBoard = cur.world.board.map((cell, i) => (i === idx ? turn : cell))
      const val = solveTicTacToeMinimax(nextBoard, turn === "X" ? "O" : "X")
      if ((turn === "X" && val > bestVal) || (turn === "O" && val < bestVal)) {
        bestVal = val
        bestPayload = coords
      }
    }
    const step = await Effect.runPromise(
      submitCommand(TicTacToeGame, cur, {
        id: `opt-${moveNo}`,
        windowId: win.windowId,
        playerId: turn,
        actionId: "placeMark",
        payload: bestPayload
      }).pipe(Effect.provide(ChanceService.seeded))
    )
    cur = step.snapshot
  }
  assert.equal(cur.status, "finished")
  assert.equal(TicTacToeGame.getOutcome!(cur.world).isDraw, true)

  // S2: Simultaneous 3-player deterministic sealed auction traverses all participants & reaches terminal states
  const smallAuction = makeSealedAuctionFixture({
    balances: { A: 2, B: 2, C: 2 },
    payment: "second-price"
  })
  const aucInit = await Effect.runPromise(
    initGame(smallAuction, { seed: 1 }).pipe(Effect.provide(ChanceService.seeded))
  )
  const aucReport = await Effect.runPromise(
    exploreFiniteGameGraph(smallAuction, aucInit.snapshot, { maxStates: 2000 })
  )
  assert.equal(aucReport.truncated, false)
  assert.ok(aucReport.reachableStates > 1)
  assert.ok(aucReport.terminalStates > 0)

  // S11: Game without getOutcome hook reports allTerminalStatesHaveOutcome = false
  const NoOutcomeSchema = Schema.Struct({ done: Schema.Boolean })
  const NoOutcomeGame = defineGameSync<{ readonly done: boolean }>({
    id: "no-outcome-game",
    version: "1.0.0",
    description: "Finishes immediately without getOutcome",
    worldSchema: NoOutcomeSchema as unknown as Schema.Codec<{ readonly done: boolean }, Json, never, never>,
    initialWorld: () => ({ done: true }),
    flow: Flow.complete("end"),
    actions: [],
    decisions: []
  })
  const noOutInit = await Effect.runPromise(
    initGame(NoOutcomeGame, { seed: 1 }).pipe(Effect.provide(ChanceService.seeded))
  )
  const noOutReport = await Effect.runPromise(
    exploreFiniteGameGraph(NoOutcomeGame, noOutInit.snapshot)
  )
  assert.equal(noOutReport.terminalStates, 1)
  assert.equal(noOutReport.allTerminalStatesHaveOutcome, false)
})

test("Stage 8 Properties & Shrinking: seeded property runner checks determinism, replay, snapshot equivalence, conservation, and shrinks counterexamples", async () => {
  const marketProp = await Effect.runPromise(
    runPropertyCheck({
      name: "market-maker-conservation-determinism-replay",
      seed: 202601,
      iterations: 15,
      generate: (prng) => nextIntInRange(prng, 1, 10000).value,
      check: (seed) =>
        Effect.gen(function* () {
          const runOnce = () =>
            Effect.gen(function* () {
              const session = yield* createSession(MarketMakerGame, { seed })
              const initSnap = yield* session.getSnapshot()
              const initialGold = Object.values(initSnap.world.merchants).reduce(
                (a, m) => a + m.gold,
                0
              )
              const initialSpice = Object.values(initSnap.world.merchants).reduce(
                (a, m) => a + m.spice,
                0
              )
              let pPrng = { seed, step: 0 }
              let stepIdx = 0
              while (stepIdx < 30) {
                stepIdx++
                const snap = yield* session.getSnapshot()
                if (snap.status !== "waiting") break
                const w = snap.pending[0]!
                const unsubmitted = w.participants.filter(
                  (pid) => !w.submissions || !Object.hasOwn(w.submissions, pid)
                )
                const actor = unsubmitted[0]
                if (!actor) break
                const legal = legalActionsForPlayer(MarketMakerGame, snap, actor)[0]!.payloads
                const pick = nextIntInRange(pPrng, 0, legal.length - 1)
                pPrng = pick.nextState
                const payload = legal[pick.value]!.payload

                const rawJson = yield* serializeSnapshot(MarketMakerGame, snap)
                const restored = yield* deserializeSnapshot(
                  MarketMakerGame,
                  JSON.parse(rawJson) as Json
                )
                const cmd = {
                  id: `p-${stepIdx}`,
                  windowId: w.windowId,
                  playerId: actor,
                  actionId: "postOrder",
                  payload
                }
                const liveAck = yield* session.submit(cmd)
                const restStep = yield* submitCommand(MarketMakerGame, restored, cmd)
                assert.equal(
                  canonicalJsonString(yield* encodeSnapshot(MarketMakerGame, liveAck.result.snapshot)),
                  canonicalJsonString(yield* encodeSnapshot(MarketMakerGame, restStep.snapshot))
                )
              }
              const finalSnap = yield* session.getSnapshot()
              assert.equal(finalSnap.status, "finished")
              const finalGold = Object.values(finalSnap.world.merchants).reduce(
                (a, m) => a + m.gold,
                0
              )
              const finalSpice = Object.values(finalSnap.world.merchants).reduce(
                (a, m) => a + m.spice,
                0
              )
              assert.equal(finalGold, initialGold, "Total gold must be conserved")
              assert.equal(finalSpice, initialSpice, "Total spice must be conserved")

              const log = yield* session.getReplayLog()
              const replayed = yield* replayGame(MarketMakerGame, log)
              assert.equal(
                canonicalJsonString(yield* encodeSnapshot(MarketMakerGame, finalSnap)),
                canonicalJsonString(yield* encodeSnapshot(MarketMakerGame, replayed.snapshot))
              )
              return yield* encodeSnapshot(MarketMakerGame, finalSnap)
            }).pipe(Effect.provide(ChanceService.seeded))

          const runA = yield* runOnce()
          const runB = yield* runOnce()
          assert.equal(canonicalJsonString(runA), canonicalJsonString(runB))
        })
    })
  )
  assert.equal(marketProp.passed, true)
  assert.equal(marketProp.iterationsRun, 15)

  const shrinkRes = await Effect.runPromise(
    runPropertyCheck<number>({
      name: "shrinking-finds-threshold",
      seed: 99,
      iterations: 20,
      generate: (prng) => nextIntInRange(prng, 10, 100).value,
      shrink: (n) => (n > 0 ? [Math.floor(n / 2), n - 1] : []),
      check: (n) => {
        if (n >= 7) throw new Error(`Value ${n} >= 7`)
      }
    })
  )
  assert.equal(shrinkRes.passed, false)
  assert.equal(shrinkRes.shrunkCounterexample, 7)
  assert.ok(shrinkRes.shrinkSteps > 0)
})

test("Stage 8 Metamorphic Verification: player renaming, simultaneous arrival-order permutation, persistence substitution, and human-vs-agent equivalence", async () => {
  // 1. Arrival-order permutation invariance for order-independent sealed bids
  const runMarketWithArrivalOrder = async (arrivalOrder: readonly ("m1" | "m2" | "m3")[]) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const orders = {
          m1: { side: "buy", limitPrice: 9, quantity: 1 },
          m2: { side: "sell", limitPrice: 5, quantity: 1 },
          m3: { side: "hold", limitPrice: 0, quantity: 0 }
        } as const
        const session = yield* createSession(MarketMakerGame)
        const snap0 = yield* session.getSnapshot()
        const winId = snap0.pending[0]!.windowId
        for (const pid of arrivalOrder) {
          yield* session.submit({
            id: `perm-${pid}`,
            windowId: winId,
            playerId: pid,
            actionId: "postOrder",
            payload: orders[pid]
          })
        }
        const afterDay1 = yield* session.getSnapshot()
        return {
          merchants: afterDay1.world.merchants,
          tradeTape: afterDay1.world.tradeTape,
          referencePrice: afterDay1.world.referencePrice
        }
      }).pipe(Effect.provide(ChanceService.fixed(["steady", "steady", "steady"])))
    )

  const orderABC = await runMarketWithArrivalOrder(["m1", "m2", "m3"])
  const orderCBA = await runMarketWithArrivalOrder(["m3", "m2", "m1"])
  const orderBAC = await runMarketWithArrivalOrder(["m2", "m1", "m3"])
  assert.deepEqual(orderABC, orderCBA)
  assert.deepEqual(orderABC, orderBAC)

  // 2. Player ID renaming invariance
  const gameDefault = makeMarketMakerGame({ players: ["m1", "m2", "m3"], maxDays: 1 })
  const gameRenamed = makeMarketMakerGame({ players: ["alpha", "beta", "gamma"], maxDays: 1 })
  const runRenamed = async (
    g: ReturnType<typeof makeMarketMakerGame>,
    ids: readonly [string, string, string]
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const session = yield* createSession(g)
        const w = (yield* session.getSnapshot()).pending[0]!
        yield* session.submit({
          id: "r1",
          windowId: w.windowId,
          playerId: ids[0],
          actionId: "postOrder",
          payload: { side: "buy", limitPrice: 8, quantity: 1 }
        })
        yield* session.submit({
          id: "r2",
          windowId: w.windowId,
          playerId: ids[1],
          actionId: "postOrder",
          payload: { side: "sell", limitPrice: 4, quantity: 1 }
        })
        yield* session.submit({
          id: "r3",
          windowId: w.windowId,
          playerId: ids[2],
          actionId: "postOrder",
          payload: { side: "hold", limitPrice: 0, quantity: 0 }
        })
        const fin = yield* session.getSnapshot()
        const out = g.getOutcome!(fin.world)
        return {
          referencePrice: fin.world.referencePrice,
          goldBySeat: ids.map((id) => fin.world.merchants[id]!.gold),
          spiceBySeat: ids.map((id) => fin.world.merchants[id]!.spice),
          winnerSeatIndex: out.winner ? ids.indexOf(out.winner) : -1
        }
      }).pipe(Effect.provide(ChanceService.fixed(["steady"])))
    )
  assert.deepEqual(
    await runRenamed(gameDefault, ["m1", "m2", "m3"]),
    await runRenamed(gameRenamed, ["alpha", "beta", "gamma"])
  )

  // 3. Persistence backend substitution equivalence
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ludic-stage8-meta-"))
  try {
    const runWithStore = async (store: SessionStoreService, sessionId: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const ps = yield* createPersistentSession(TicTacToeGame, {
            sessionId,
            seed: 42
          })
          const moves = [
            { p: "X", row: 0, col: 0 },
            { p: "O", row: 1, col: 1 },
            { p: "X", row: 0, col: 1 },
            { p: "O", row: 2, col: 2 },
            { p: "X", row: 0, col: 2 }
          ]
          for (let i = 0; i < moves.length; i++) {
            const w = (yield* ps.getSnapshot()).pending[0]!
            yield* ps.submit({
              id: `m-${i}`,
              windowId: w.windowId,
              playerId: moves[i]!.p,
              actionId: "placeMark",
              payload: { row: moves[i]!.row, col: moves[i]!.col }
            })
          }
          const recovered = yield* recoverPersistentSession(TicTacToeGame, sessionId)
          return yield* encodeSnapshot(TicTacToeGame, yield* recovered.getSnapshot())
        }).pipe(Effect.provide(ChanceService.seeded), Effect.provideService(SessionStore, store))
      )

    const memSnap = await runWithStore(makeMemorySessionStore(), "meta-mem")
    const fsSnap = await runWithStore(makeJsonFileSessionStore(tmpDir), "meta-fs")
    assert.deepEqual(memSnap, fsSnap)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  // 4. Human session.submit vs AgentToolbox.commit identical-command equivalence
  const [humanEnd, agentEnd] = await Effect.runPromise(
    Effect.gen(function* () {
      const sHuman = yield* createSession(TicTacToeGame, { seed: 7 })
      const sAgent = yield* createSession(TicTacToeGame, { seed: 7 })
      const xBox = createAgentToolbox(sAgent, { viewer: Viewer.player("X") })
      const oBox = createAgentToolbox(sAgent, { viewer: Viewer.player("O") })

      const script = [
        { p: "X" as const, row: 1, col: 1 },
        { p: "O" as const, row: 0, col: 0 },
        { p: "X" as const, row: 0, col: 2 },
        { p: "O" as const, row: 2, col: 0 },
        { p: "X" as const, row: 2, col: 2 },
        { p: "O" as const, row: 1, col: 0 }
      ]
      for (let i = 0; i < script.length; i++) {
        const m = script[i]!
        const wh = (yield* sHuman.getSnapshot()).pending[0]!
        yield* sHuman.submit({
          id: `eq-${i}`,
          windowId: wh.windowId,
          playerId: m.p,
          actionId: "placeMark",
          payload: { row: m.row, col: m.col }
        })
        const box = m.p === "X" ? xBox : oBox
        const obs = yield* box.observe()
        const res = yield* box.commit({
          commandId: `eq-${i}`,
          windowId: obs.pendingWindows[0]!.windowId,
          actionId: "placeMark",
          payload: { row: m.row, col: m.col }
        })
        assert.equal(res.ok, true)
      }
      return [
        yield* encodeSnapshot(TicTacToeGame, yield* sHuman.getSnapshot()),
        yield* encodeSnapshot(TicTacToeGame, yield* sAgent.getSnapshot())
      ] as const
    }).pipe(Effect.provide(ChanceService.seeded))
  )
  assert.deepEqual(humanEnd, agentEnd)
})

test("Stage 8 Differential Oracles & Hidden-Information Observational Equivalence (incl. S1/S7/S8/S9)", async () => {
  // 1. Differential Vickrey auction oracle across randomized tables + S7 edge cases
  const vickreyProp = await Effect.runPromise(
    runPropertyCheck({
      name: "vickrey-differential-oracle",
      seed: 4444,
      iterations: 40,
      generate: (prng) => {
        let cur = prng
        const reserveDraw = nextIntInRange(cur, 1, 5)
        cur = reserveDraw.nextState
        const minDraw = nextIntInRange(cur, 1, 4)
        cur = minDraw.nextState
        const bids: { readonly playerId: string; readonly amount: number; readonly order: number }[] =
          []
        for (let i = 0; i < 4; i++) {
          const amt = nextIntInRange(cur, 0, 12)
          cur = amt.nextState
          bids.push({ playerId: `P${i + 1}`, amount: amt.value, order: i + 1 })
        }
        return { bids, reservePrice: reserveDraw.value, minimumBid: minDraw.value }
      },
      check: ({ bids, reservePrice, minimumBid }) => {
        const oracle = independentVickreyOracle(bids, reservePrice, minimumBid)
        const engine = Auction.resolveHighestBid(bids, {
          payment: "second-price",
          minimumBid,
          reservePrice,
          tieBreak: TieBreak.firstSubmitted
        })
        assert.equal(engine.winner, oracle.winner)
        assert.equal(engine.payment, oracle.payment)
      }
    })
  )
  assert.equal(vickreyProp.passed, true)

  // S7 edge case 1: sole bidder at 5, reserve 1, minimumBid 3 -> both oracle and engine charge 1
  const soleBid = [{ playerId: "P1", amount: 5, order: 1 }]
  const soleOracle = independentVickreyOracle(soleBid, 1, 3)
  const soleEngine = Auction.resolveHighestBid(soleBid, {
    payment: "second-price",
    reservePrice: 1,
    minimumBid: 3,
    tieBreak: TieBreak.firstSubmitted
  })
  assert.equal(soleOracle.winner, "P1")
  assert.equal(soleOracle.payment, 1)
  assert.equal(soleEngine.payment, soleOracle.payment)

  // S7 edge case 2: winner's own second bid does NOT set payment; opponent's highest bid sets payment
  const multiBidSameWinner = [
    { playerId: "P1", amount: 10, order: 1 },
    { playerId: "P1", amount: 8, order: 2 },
    { playerId: "P2", amount: 4, order: 3 }
  ]
  const multiOracle = independentVickreyOracle(multiBidSameWinner, 1, 1)
  const multiEngine = Auction.resolveHighestBid(multiBidSameWinner, {
    payment: "second-price",
    reservePrice: 1,
    minimumBid: 1,
    tieBreak: TieBreak.firstSubmitted
  })
  assert.equal(multiOracle.winner, "P1")
  assert.equal(multiOracle.payment, 4)
  assert.equal(multiEngine.payment, multiOracle.payment)

  // 2. Differential call-market clearing oracle verifying per-merchant fills & deltas (S8)
  const verifyCallMarketBook = (
    orders: readonly {
      readonly playerId: string
      readonly side: "buy" | "sell" | "hold"
      readonly limitPrice: number
      readonly quantity: number
      readonly order: number
    }[]
  ) =>
    Effect.gen(function* () {
      const oracle = independentCallMarketOracle(orders)
      const init = yield* initGame(MarketMakerGame)
      const beforeMerchants = init.snapshot.world.merchants
      let snap = init.snapshot
      const winId = snap.pending[0]!.windowId
      for (const o of orders) {
        const step = yield* submitCommand(MarketMakerGame, snap, {
          id: `cm-${o.playerId}`,
          windowId: winId,
          playerId: o.playerId,
          actionId: "postOrder",
          payload: { side: o.side, limitPrice: o.limitPrice, quantity: o.quantity }
        })
        snap = step.snapshot
      }
      const clearedVolume = snap.world.tradeTape.reduce((a, t) => a + t.quantity, 0)
      const clearingPrice = snap.world.tradeTape[0]?.price ?? null
      assert.equal(clearedVolume, oracle.clearedVolume)
      assert.equal(clearingPrice, oracle.clearingPrice)
      // Verify every single merchant's gold & spice deltas match the independent oracle!
      for (const pid of ["m1", "m2", "m3"] as const) {
        const expected = oracle.fillsByMerchant[pid]!
        assert.equal(
          snap.world.merchants[pid]!.gold - beforeMerchants[pid]!.gold,
          expected.goldDelta,
          `Gold delta mismatch for ${pid}`
        )
        assert.equal(
          snap.world.merchants[pid]!.spice - beforeMerchants[pid]!.spice,
          expected.spiceDelta,
          `Spice delta mismatch for ${pid}`
        )
      }
    }).pipe(Effect.provide(ChanceService.fixed(["steady", "steady", "steady"])))

  const callMarketProp = await Effect.runPromise(
    runPropertyCheck({
      name: "call-market-per-merchant-oracle",
      seed: 5555,
      iterations: 25,
      generate: (prng) => {
        let cur = prng
        const sides = ["buy", "sell", "hold"] as const
        return (["m1", "m2", "m3"] as const).map((pid, idx) => {
          const sDraw = nextIntInRange(cur, 0, 2)
          cur = sDraw.nextState
          const side = sides[sDraw.value]!
          const pDraw = nextIntInRange(cur, 2, 10)
          cur = pDraw.nextState
          const qDraw = nextIntInRange(cur, 1, 2)
          cur = qDraw.nextState
          return {
            playerId: pid,
            side,
            limitPrice: side === "hold" ? 0 : pDraw.value,
            quantity: side === "hold" ? 0 : qDraw.value,
            order: idx + 1
          }
        })
      },
      check: verifyCallMarketBook
    })
  )
  assert.equal(callMarketProp.passed, true)

  // S8 explicit tied-price insufficient-supply fixture: m1 & m2 both bid 8g for 1 unit, m3 sells only 1 unit at 4g
  // Price-time priority must award the single fill at 6g to m1 (earlier submitter) and 0 to m2!
  await Effect.runPromise(
    verifyCallMarketBook([
      { playerId: "m1", side: "buy", limitPrice: 8, quantity: 1, order: 1 },
      { playerId: "m2", side: "buy", limitPrice: 8, quantity: 1, order: 2 },
      { playerId: "m3", side: "sell", limitPrice: 4, quantity: 1, order: 3 }
    ])
  )

  // 3. Analytic 4d6 Can't Stop probability oracle check
  const dist4d6 = CantStopGame.distributions["roll4d6"]!
  const support = dist4d6.enumerate()!
  assert.equal(support.length, 1296)
  const probSum = support.reduce((acc, o) => acc + o.probability, 0)
  assert.ok(Math.abs(probSum - 1) < 1e-12)
  let independentBusts = 0
  for (let a = 1; a <= 6; a++) {
    for (let b = 1; b <= 6; b++) {
      for (let c = 1; c <= 6; c++) {
        for (let d = 1; d <= 6; d++) {
          const sums = [a + b, c + d, a + c, b + d, a + d, b + c]
          if (!sums.some((s) => s === 2 || s === 3 || s === 12)) independentBusts++
        }
      }
    }
  }
  const csInit = await Effect.runPromise(
    initGame(CantStopGame, { seed: 1 }).pipe(Effect.provide(ChanceService.seeded))
  )
  const engineBust = exactBustProbability({
    ...csInit.snapshot.world,
    runners: { "2": 1, "3": 1, "12": 1 }
  })
  assert.ok(Math.abs(engineBust - independentBusts / 1296) < 1e-12)

  // 4. Hidden-information observational equivalence audit on Love Letter (incl. S9 validation & null check)
  await Effect.runPromise(
    Effect.gen(function* () {
      const deckA = [
        "Guard",
        "Priest",
        "Baron",
        "Handmaid",
        "Prince",
        "King",
        "Countess",
        "Princess",
        "Guard",
        "Guard",
        "Guard",
        "Guard",
        "Priest",
        "Baron",
        "Handmaid",
        "Prince"
      ]
      const deckB = [...deckA]
      deckB[5] = deckA[7]!
      deckB[7] = deckA[5]!

      const initA = yield* initGame(LoveLetterGame).pipe(
        Effect.provide(ChanceService.fixed([deckA]))
      )
      const initB = yield* initGame(LoveLetterGame).pipe(
        Effect.provide(ChanceService.fixed([deckB]))
      )

      // S9: without BeliefSampler, beliefRolloutsMatch is null (unassessed)
      const obsOnly = yield* auditObservationalEquivalence(LoveLetterGame, {
        snapshotA: initA.snapshot,
        eventsA: initA.events,
        snapshotB: initB.snapshot,
        eventsB: initB.events,
        viewer: Viewer.player("p1")
      })
      assert.equal(obsOnly.observationsMatch, true)
      assert.equal(obsOnly.beliefRolloutsMatch, null)

      // S9: rolloutSamples: NaN fails cleanly instead of passing with 0 samples
      const nanExit = yield* Effect.exit(
        auditObservationalEquivalence(LoveLetterGame, {
          snapshotA: initA.snapshot,
          eventsA: initA.events,
          snapshotB: initB.snapshot,
          eventsB: initB.events,
          viewer: Viewer.player("p1"),
          belief: loveLetterBeliefSampler,
          rolloutSamples: Number.NaN
        })
      )
      assert.equal(Exit.isFailure(nanExit), true)

      // Full audit with valid belief sampler passes
      const audit = yield* auditObservationalEquivalence(LoveLetterGame, {
        snapshotA: initA.snapshot,
        eventsA: initA.events,
        snapshotB: initB.snapshot,
        eventsB: initB.events,
        viewer: Viewer.player("p1"),
        belief: loveLetterBeliefSampler,
        observingPolicy: loveLetterHeuristicPolicy,
        evaluate: evaluateLoveLetterUtility,
        rolloutSamples: 6,
        baseSeed: 8080
      })
      assert.equal(audit.observationsMatch, true, audit.details)
      assert.equal(audit.legalActionsMatch, true, audit.details)
      assert.equal(audit.beliefRolloutsMatch, true, audit.details)
    })
  )

  // S1: canonicalJsonString preserves own "__proto__" key, catching a leak under "__proto__" even with identical formatted text
  const ProtoLeakSchema = Schema.Struct({ secret: Schema.String })
  type ProtoLeakWorld = typeof ProtoLeakSchema["Type"]
  const ProtoLeakGame = defineGameSync<ProtoLeakWorld, Record<string, unknown>>({
    id: "proto-leak-audit",
    version: "1.0.0",
    description: "Leaks private value under own __proto__ property with identical formatted text",
    worldSchema: ProtoLeakSchema as unknown as Schema.Codec<ProtoLeakWorld, Json, never, never>,
    initialWorld: () => ({ secret: "alpha" }),
    flow: Flow.complete("end"),
    actions: [],
    decisions: [],
    information: {
      hasHiddenState: true,
      observeWorld: (w) => {
        const obj: Record<string, unknown> = {}
        Object.defineProperty(obj, "__proto__", {
          value: w.secret,
          enumerable: true,
          configurable: true,
          writable: true
        })
        return obj
      },
      formatObservation: () => "identical-public-summary"
    }
  })
  const protoA = await Effect.runPromise(
    initGame(ProtoLeakGame, { initialWorld: { secret: "secret-A" } }).pipe(
      Effect.provide(ChanceService.seeded)
    )
  )
  const protoB = await Effect.runPromise(
    initGame(ProtoLeakGame, { initialWorld: { secret: "secret-B" } }).pipe(
      Effect.provide(ChanceService.seeded)
    )
  )
  const protoAudit = await Effect.runPromise(
    auditObservationalEquivalence(ProtoLeakGame, {
      snapshotA: protoA.snapshot,
      snapshotB: protoB.snapshot,
      viewer: Viewer.public
    })
  )
  assert.equal(protoAudit.observationsMatch, false)
})

test("Stage 8 Fault Injection & Cross-Game Mechanic Composition", async () => {
  // 1. Mid-auction restart + offline deadline resolution
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ludic-stage8-fault-"))
  try {
    const fileStore = makeJsonFileSessionStore(tmpDir)
    const sealedAuction = makeSealedAuctionFixture({
      balances: { A: 20, B: 20, C: 20 },
      payment: "second-price",
      deadlineMs: 5000
    })

    await Effect.runPromise(
      Effect.gen(function* () {
        const s1 = yield* createPersistentSession(sealedAuction, {
          sessionId: "auction-crash-1",
          seed: 10
        })
        const w = (yield* s1.getSnapshot()).pending[0]!
        yield* s1.submit({
          id: "bid-a",
          windowId: w.windowId,
          playerId: "A",
          actionId: "submitSealedBid",
          payload: { bid: 6 }
        })
        const recovered = yield* recoverPersistentSession(sealedAuction, "auction-crash-1")
        const dup = yield* recovered.submit({
          id: "bid-a",
          windowId: w.windowId,
          playerId: "A",
          actionId: "submitSealedBid",
          payload: { bid: 6 }
        })
        assert.equal(dup.deduplicated, true)
        yield* recovered.submit({
          id: "bid-b",
          windowId: w.windowId,
          playerId: "B",
          actionId: "submitSealedBid",
          payload: { bid: 9 }
        })
        const dl = yield* recovered.triggerDeadline({
          id: "dl-close",
          windowId: w.windowId,
          observedAtMs: w.deadlineAtMs!
        })
        assert.equal(dl.result.snapshot.status, "finished")
        assert.equal(sealedAuction.getOutcome!(dl.result.snapshot.world).winner, "B")
      }).pipe(Effect.provide(ChanceService.seeded), Effect.provideService(SessionStore, fileStore))
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  // 2. Non-terminating trigger loop hits TriggerBudgetExceededError cleanly
  const loopQueueExit = await Effect.runPromiseExit(
    resolveTriggerQueue({
      world: { count: 0 },
      initialEvents: [{ type: "Ping", payload: {} }],
      triggers: [
        {
          id: "infinite-ping",
          description: "Always re-emits Ping",
          onEvent: "Ping",
          apply: (w) => ({
            world: { count: w.count + 1 },
            emittedEvents: [{ type: "Ping", payload: {} }]
          })
        }
      ],
      policy: { maxEvents: 15, onBudgetExceeded: "error" }
    })
  )
  assert.equal(Exit.isFailure(loopQueueExit), true)

  // 3. Cross-game mechanic composition: private sealed auction whose winner receives a Flow.interrupt reaction
  const HybridSchema = Schema.Struct({
    bidsResolved: Schema.Boolean,
    auctionWinner: Schema.NullOr(Schema.String),
    countered: Schema.Boolean,
    resolved: Schema.Boolean
  })
  type HybridWorld = typeof HybridSchema["Type"]
  const BidAct = defineAction<HybridWorld, { readonly amount: number }>({
    id: "bid",
    description: "Submit sealed bid",
    paramsSchema: Schema.Struct({ amount: Schema.Int }) as unknown as Schema.Codec<
      { readonly amount: number },
      Json,
      never,
      never
    >,
    legalPayloads: () => [{ amount: 3 }, { amount: 7 }],
    apply: (w) => ({ world: w })
  })
  const CounterAct = defineAction<HybridWorld, Record<string, never>>({
    id: "counter",
    description: "Winner uses auctioned interrupt token to counter",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<
      Record<string, never>,
      Json,
      never,
      never
    >,
    apply: (w) => ({ world: { ...w, countered: true } })
  })
  const PassAct = defineAction<HybridWorld, Record<string, never>>({
    id: "pass",
    description: "Pass interrupt",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<
      Record<string, never>,
      Json,
      never,
      never
    >,
    apply: (w) => ({ world: w })
  })
  const ComposedAuctionInterruptGame = defineGameSync<HybridWorld>({
    id: "composed-auction-interrupt",
    version: "1.0.0",
    description: "Sealed auction winner receives an interrupt reaction window",
    worldSchema: HybridSchema as unknown as Schema.Codec<HybridWorld, Json, never, never>,
    initialWorld: () => ({
      bidsResolved: false,
      auctionWinner: null,
      countered: false,
      resolved: false
    }),
    flow: Flow.sequence(
      "root",
      Flow.simultaneous("auctionStep", "sealedInterruptAuction"),
      Flow.interrupt("winnerInterrupt", {
        specId: "winnerReaction",
        cancelledPredicateId: "wasCountered",
        body: Flow.transition("applyBody", "markResolved"),
        onCancel: Flow.transition("applyCancel", "markCancelled")
      }),
      Flow.complete("done")
    ),
    actions: [BidAct, CounterAct, PassAct],
    decisions: [
      {
        id: "sealedInterruptAuction",
        description: "Sealed auction for interrupt priority",
        participants: () => ["P1", "P2"],
        actions: ["bid"],
        mode: "simultaneous",
        visibility: "private",
        completion: CompletionPolicy.all,
        resolveJoint: (world, subs) => {
          const res = Auction.resolveHighestBid(
            subs.map((s) => ({
              playerId: s.playerId,
              amount: (s.decodedPayload as { readonly amount: number }).amount,
              order: s.order
            })),
            { payment: "second-price", tieBreak: TieBreak.firstSubmitted }
          )
          return {
            world: { ...world, bidsResolved: true, auctionWinner: res.winner }
          }
        }
      },
      {
        id: "winnerReaction",
        description: "Auction winner may counter the effect",
        participants: (w) => (w.auctionWinner ? [w.auctionWinner] : ["P1"]),
        actions: ["counter", "pass"]
      }
    ],
    predicates: [
      { id: "wasCountered", description: "Effect countered", evaluate: (w) => w.countered }
    ],
    transitions: [
      {
        id: "markResolved",
        description: "Mark body resolved",
        apply: (w) => ({ world: { ...w, resolved: true } })
      },
      {
        id: "markCancelled",
        description: "Mark body cancelled",
        apply: (w) => ({ world: { ...w, resolved: false } })
      }
    ]
  })

  await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(ComposedAuctionInterruptGame, { seed: 1 })
      const w0 = (yield* session.getSnapshot()).pending[0]!
      yield* session.submit({
        id: "c1",
        windowId: w0.windowId,
        playerId: "P1",
        actionId: "bid",
        payload: { amount: 3 }
      })
      yield* session.submit({
        id: "c2",
        windowId: w0.windowId,
        playerId: "P2",
        actionId: "bid",
        payload: { amount: 7 }
      })
      const afterAuction = yield* session.getSnapshot()
      assert.equal(afterAuction.world.auctionWinner, "P2")
      assert.deepEqual(afterAuction.pending[0]!.participants, ["P2"])
      yield* session.submit({
        id: "c3",
        windowId: afterAuction.pending[0]!.windowId,
        playerId: "P2",
        actionId: "counter",
        payload: {}
      })
      const finalSnap = yield* session.getSnapshot()
      assert.equal(finalSnap.status, "finished")
      assert.equal(finalSnap.world.countered, true)
      assert.equal(finalSnap.world.resolved, false)
    }).pipe(Effect.provide(ChanceService.seeded))
  )
})

test("Stage 8 Domain-Specific Mutation Suite: verifies baselines pass, kills all 6 production resolver/rule mutants, and reports unexpected errors separately (S4/S5)", async () => {
  // Shared invariant checks reused identically on baseline AND mutated targets
  const checkAuctionTieBreak = (
    resolver: (bids: readonly { readonly playerId: string; readonly amount: number; readonly order: number }[]) => {
      readonly winner: string | null
      readonly payment: number
    }
  ): boolean => {
    const tiedBids = [
      { playerId: "A", amount: 5, order: 1 },
      { playerId: "B", amount: 5, order: 2 }
    ]
    const oracle = independentVickreyOracle(tiedBids, 1, 1)
    const actual = resolver(tiedBids)
    return actual.winner === oracle.winner && actual.payment === oracle.payment
  }

  const checkTriggerPriority = (
    queueRunner: typeof resolveTriggerQueue
  ): Effect.Effect<boolean, unknown> =>
    queueRunner({
      world: { order: [] as string[] },
      initialEvents: [{ type: "Go", payload: {} }],
      triggers: [
        {
          id: "low",
          description: "Low priority rule",
          onEvent: "Go",
          priority: 1,
          apply: (w) => ({ world: { order: [...w.order, "low"] } })
        },
        {
          id: "high",
          description: "High priority rule",
          onEvent: "Go",
          priority: 100,
          apply: (w) => ({ world: { order: [...w.order, "high"] } })
        }
      ]
    }).pipe(Effect.map((res) => res.world.order[0] === "high" && res.world.order[1] === "low"))

  const checkUpfrontAssassinateFee = (game: typeof CoupLiteGame): Effect.Effect<boolean, unknown> => {
    const fixedDeck = [
      "Duke",
      "Contessa",
      "Assassin",
      "Captain",
      "Duke",
      "Duke",
      "Assassin",
      "Assassin",
      "Captain",
      "Captain",
      "Contessa",
      "Contessa"
    ]
    return Effect.gen(function* () {
      const init = yield* initGame(game)
      const s1 = yield* submitCommand(game, init.snapshot, {
        id: "m-as1",
        windowId: init.snapshot.pending[0]!.windowId,
        playerId: "p1",
        actionId: "income",
        payload: {}
      })
      const s2 = yield* submitCommand(game, s1.snapshot, {
        id: "m-as2",
        windowId: s1.snapshot.pending[0]!.windowId,
        playerId: "p2",
        actionId: "income",
        payload: {}
      })
      const s3 = yield* submitCommand(game, s2.snapshot, {
        id: "m-as3",
        windowId: s2.snapshot.pending[0]!.windowId,
        playerId: "p1",
        actionId: "assassinate",
        payload: {}
      })
      const obs = observeSnapshot(game, s3.snapshot, Viewer.public, s3.events).observation
      return obs.players["p1"]!.coins === 0
    }).pipe(Effect.provide(ChanceService.fixed([fixedDeck])))
  }

  const checkHiddenHandsIsolation = (game: typeof CoupLiteGame): Effect.Effect<boolean, unknown> =>
    Effect.gen(function* () {
      const init = yield* initGame(game, { seed: 1 })
      const p1Obs = observeSnapshot(game, init.snapshot, Viewer.player("p1"), init.events).observation
      return p1Obs.players["p2"]!.cards.every((c) => c.role === "HIDDEN")
    }).pipe(Effect.provide(ChanceService.seeded))

  const checkSimultaneousBarrier = (game: typeof MarketMakerGame): Effect.Effect<boolean, unknown> =>
    Effect.gen(function* () {
      const init = yield* initGame(game)
      const win = init.snapshot.pending[0]!
      const afterM1 = yield* submitCommand(game, init.snapshot, {
        id: "m-bar-1",
        windowId: win.windowId,
        playerId: "m1",
        actionId: "postOrder",
        payload: { side: "buy", limitPrice: 7, quantity: 1 }
      })
      // Strictly test window completion barrier alone (unrelated to window visibility)
      return afterM1.snapshot.pending.some((w) => w.windowId === win.windowId)
    }).pipe(Effect.provide(ChanceService.fixed(["steady", "steady", "steady"])))

  const checkMandatoryCoupAt10 = (game: typeof CoupLiteGame): Effect.Effect<boolean, unknown> => {
    const fixedDeck = [
      "Duke",
      "Contessa",
      "Assassin",
      "Captain",
      "Duke",
      "Duke",
      "Assassin",
      "Assassin",
      "Captain",
      "Captain",
      "Contessa",
      "Contessa"
    ]
    return Effect.gen(function* () {
      let cur = yield* initGame(game)
      for (let i = 0; i < 3; i++) {
        cur = yield* submitCommand(game, cur.snapshot, {
          id: `mc-t-${i}`,
          windowId: cur.snapshot.pending[0]!.windowId,
          playerId: "p1",
          actionId: "tax",
          payload: {}
        })
        cur = yield* submitCommand(game, cur.snapshot, {
          id: `mc-a-${i}`,
          windowId: cur.snapshot.pending[0]!.windowId,
          playerId: "p2",
          actionId: "acceptClaim",
          payload: {}
        })
        cur = yield* submitCommand(game, cur.snapshot, {
          id: `mc-p2-${i}`,
          windowId: cur.snapshot.pending[0]!.windowId,
          playerId: "p2",
          actionId: "income",
          payload: {}
        })
      }
      const p1Obs = observeSnapshot(game, cur.snapshot, Viewer.player("p1"), cur.events)
      const legalIds = p1Obs.legalActions.map((g) => g.actionId)
      return legalIds.length === 1 && legalIds[0] === "coup"
    }).pipe(Effect.provide(ChanceService.fixed([fixedDeck])))
  }

  const report = await Effect.runPromise(
    runMutationChecks([
      {
        id: "mutant-tie-break-last-submitted",
        description: "Mutating Auction.resolveHighestBid tie-break policy to favor later submission instead of firstSubmitted",
        targetInvariant: "Auction.resolveHighestBid TieBreak.firstSubmitted",
        verifyBaseline: () =>
          checkAuctionTieBreak((bids) =>
            Auction.resolveHighestBid(bids, {
              payment: "second-price",
              reservePrice: 1,
              tieBreak: TieBreak.firstSubmitted
            })
          ),
        runSuiteAgainstMutant: () =>
          checkAuctionTieBreak((bids) =>
            Auction.resolveHighestBid(bids, {
              payment: "second-price",
              reservePrice: 1,
              tieBreak: TieBreak.custom("mutated-last-submitted", (a, b) => b.order - a.order)
            })
          )
      },
      {
        id: "mutant-skip-fee-deduction",
        description: "Skipping 3-coin Assassinate upfront deduction in Crown & Dagger",
        targetInvariant: "Crown & Dagger upfront 3-coin Assassinate deduction",
        verifyBaseline: () => checkUpfrontAssassinateFee(CoupLiteGame),
        runSuiteAgainstMutant: () =>
          checkUpfrontAssassinateFee({
            ...CoupLiteGame,
            actions: {
              ...CoupLiteGame.actions,
              assassinate: {
                ...CoupLiteGame.actions["assassinate"]!,
                apply: (w: any, pid: string, p: any) => {
                  const r = CoupLiteGame.actions["assassinate"]!.apply(w, pid, p) as any
                  return {
                    ...r,
                    world: {
                      ...r.world,
                      stateByPlayer: {
                        ...r.world.stateByPlayer,
                        [pid]: {
                          ...r.world.stateByPlayer[pid],
                          coins: r.world.stateByPlayer[pid].coins + 3
                        }
                      }
                    }
                  }
                }
              }
            }
          })
      },
      {
        id: "mutant-leak-hidden-hand",
        description: "Leaking opponent's unrevealed influence cards in Crown & Dagger observeWorld",
        targetInvariant: "Crown & Dagger hidden-hand visibility boundary",
        verifyBaseline: () => checkHiddenHandsIsolation(CoupLiteGame),
        runSuiteAgainstMutant: () =>
          checkHiddenHandsIsolation({
            ...makeCoupLiteGame(),
            information: {
              ...CoupLiteGame.information!,
              observeWorld: (w: any) =>
                CoupLiteGame.information!.observeWorld(w, Viewer.privileged)
            }
          })
      },
      {
        id: "mutant-drop-simultaneous-barrier",
        description: "Changing Market Maker simultaneous window completion from All to FirstValid",
        targetInvariant: "Spice Guild simultaneous barrier holds until all merchants act",
        verifyBaseline: () => checkSimultaneousBarrier(MarketMakerGame),
        runSuiteAgainstMutant: () =>
          checkSimultaneousBarrier({
            ...MarketMakerGame,
            decisions: {
              ...MarketMakerGame.decisions,
              dailyCallAuction: {
                ...MarketMakerGame.decisions["dailyCallAuction"]!,
                completion: CompletionPolicy.firstValid
              }
            }
          })
      },
      {
        id: "mutant-invert-trigger-priority",
        description: "Inverting trigger priority comparator in queue resolution (ascending instead of descending)",
        targetInvariant: "resolveTriggerQueue deterministic priority ordering",
        verifyBaseline: () => checkTriggerPriority(resolveTriggerQueue),
        runSuiteAgainstMutant: () =>
          checkTriggerPriority(((input: any) =>
            resolveTriggerQueue({
              ...input,
              triggers: (input.triggers ?? []).map((t: any) => ({
                ...t,
                priority: -(t.priority ?? 0)
              }))
            })) as typeof resolveTriggerQueue)
      },
      {
        id: "mutant-bypass-10-coin-validation",
        description: "Removing >=10 coin mandatory Coup guard on Income in Crown & Dagger",
        targetInvariant: "Crown & Dagger mandatory Coup legality at >=10 coins",
        verifyBaseline: () => checkMandatoryCoupAt10(CoupLiteGame),
        runSuiteAgainstMutant: () =>
          checkMandatoryCoupAt10({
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
          })
      }
    ])
  )

  assert.equal(report.totalCount, 6)
  assert.equal(report.killedCount, 6)
  assert.equal(report.survivedCount, 0)
  assert.equal(report.errorCount, 0)
  assert.equal(report.allKilled, true)
  assert.deepEqual(report.survivingMutantIds, [])

  // S5: Unexpected exception inside mutant check is reported as status="error" (NOT killed!)
  const errorReport = await Effect.runPromise(
    runMutationChecks([
      {
        id: "mutant-throws-setup-error",
        description: "Broken fixture throwing unexpected error",
        targetInvariant: "Runner error separation",
        runSuiteAgainstMutant: () => {
          throw new Error("boom: broken fixture setup")
        }
      }
    ])
  )
  assert.equal(errorReport.allKilled, false)
  assert.equal(errorReport.killedCount, 0)
  assert.equal(errorReport.errorCount, 1)
  assert.equal(errorReport.results[0]!.status, "error")
})

test("Stage 8 Round 2 regressions (S2/S13/S14/S15): DeadlineOnly exploration, Date & unsupported-object privacy audit, __proto__ IDs, bounded integer oracle quantities", async () => {
  // S2: Deterministic DeadlineOnly game reaches its terminal state via exploreFiniteGameGraph
  const DlSchema = Schema.Struct({ done: Schema.Boolean })
  type DlWorld = typeof DlSchema["Type"]
  const PingAct = defineAction<DlWorld, Record<string, never>>({
    id: "ping",
    description: "Ping",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<Record<string, never>, Json, never, never>,
    apply: (w) => ({ world: w })
  })
  const DeadlineOnlyGame = defineGameSync<DlWorld>({
    id: "deadline-only-bfs",
    version: "1.0.0",
    description: "Completes only via deadline trigger",
    worldSchema: DlSchema as unknown as Schema.Codec<DlWorld, Json, never, never>,
    initialWorld: () => ({ done: false }),
    flow: Flow.sequence("root", Flow.simultaneous("waitDl", "dlSpec"), Flow.complete("end")),
    actions: [PingAct],
    decisions: [
      {
        id: "dlSpec",
        description: "Deadline-only simultaneous window",
        participants: () => ["__proto__"],
        actions: ["ping"],
        mode: "simultaneous",
        completion: CompletionPolicy.deadlineOnly,
        deadlineAtMs: () => 5000,
        resolveJoint: (w) => ({ world: { ...w, done: true } })
      }
    ],
    getOutcome: () => ({
      winner: "__proto__",
      isDraw: false,
      summary: "__proto__ won"
    })
  })
  const dlInit = await Effect.runPromise(
    initGame(DeadlineOnlyGame, { seed: 1 }).pipe(Effect.provide(ChanceService.seeded))
  )
  const dlReport = await Effect.runPromise(
    exploreFiniteGameGraph(DeadlineOnlyGame, dlInit.snapshot, { maxStates: 50 })
  )
  assert.equal(dlReport.terminalStates, 1)
  assert.equal(dlReport.truncated, false)
  // S14: Winner named "__proto__" is preserved cleanly in winsByPlayer
  assert.equal(dlReport.winsByPlayer["__proto__"], 1)

  // S13: Different Date values in observation with identical formatted text MUST fail privacy audit
  const DateWorldSchema = Schema.Struct({ ts: Schema.Int })
  type DateWorld = typeof DateWorldSchema["Type"]
  const DateLeakGame = defineGameSync<DateWorld, { readonly when: Date }>({
    id: "date-leak-audit",
    version: "1.0.0",
    description: "Exposes Date objects in observation",
    worldSchema: DateWorldSchema as unknown as Schema.Codec<DateWorld, Json, never, never>,
    initialWorld: () => ({ ts: 1 }),
    flow: Flow.complete("end"),
    actions: [],
    decisions: [],
    information: {
      hasHiddenState: true,
      observeWorld: (w) => ({ when: new Date(w.ts) }),
      formatObservation: () => "identical-summary"
    }
  })
  const dA = await Effect.runPromise(
    initGame(DateLeakGame, { initialWorld: { ts: 1700000000000 } }).pipe(
      Effect.provide(ChanceService.seeded)
    )
  )
  const dB = await Effect.runPromise(
    initGame(DateLeakGame, { initialWorld: { ts: 1700086400000 } }).pipe(
      Effect.provide(ChanceService.seeded)
    )
  )
  const dateAudit = await Effect.runPromise(
    auditObservationalEquivalence(DateLeakGame, {
      snapshotA: dA.snapshot,
      snapshotB: dB.snapshot,
      viewer: Viewer.public
    })
  )
  assert.equal(dateAudit.observationsMatch, false)

  // S13: Unsupported custom class without toJSON fails explicitly instead of collapsing to {}
  class OpaqueBox {
    constructor(public readonly secret: string) {}
  }
  const OpaqueGame = defineGameSync<DateWorld, { readonly box: OpaqueBox }>({
    id: "opaque-class-audit",
    version: "1.0.0",
    description: "Returns opaque class instance",
    worldSchema: DateWorldSchema as unknown as Schema.Codec<DateWorld, Json, never, never>,
    initialWorld: () => ({ ts: 1 }),
    flow: Flow.complete("end"),
    actions: [],
    decisions: [],
    information: {
      hasHiddenState: true,
      observeWorld: (w) => ({ box: new OpaqueBox(String(w.ts)) }),
      formatObservation: () => "same"
    }
  })
  const oA = await Effect.runPromise(
    initGame(OpaqueGame, { initialWorld: { ts: 1 } }).pipe(Effect.provide(ChanceService.seeded))
  )
  const oB = await Effect.runPromise(
    initGame(OpaqueGame, { initialWorld: { ts: 2 } }).pipe(Effect.provide(ChanceService.seeded))
  )
  const opaqueExit = await Effect.runPromiseExit(
    auditObservationalEquivalence(OpaqueGame, {
      snapshotA: oA.snapshot,
      snapshotB: oB.snapshot,
      viewer: Viewer.public
    })
  )
  assert.equal(Exit.isFailure(opaqueExit), true)

  // S14: Merchant named "__proto__" is preserved in independentCallMarketOracle().fillsByMerchant
  const protoMarket = independentCallMarketOracle([
    { playerId: "__proto__", side: "buy", limitPrice: 8, quantity: 1, order: 1 },
    { playerId: "seller", side: "sell", limitPrice: 4, quantity: 1, order: 2 }
  ])
  assert.equal(protoMarket.clearedVolume, 1)
  assert.equal(protoMarket.clearingPrice, 6)
  assert.equal(Object.hasOwn(protoMarket.fillsByMerchant, "__proto__"), true)
  assert.equal(protoMarket.fillsByMerchant["__proto__"]!.goldDelta, -6)
  assert.equal(protoMarket.fillsByMerchant["__proto__"]!.spiceDelta, 1)

  // S15 & S16: Fractional, infinite, and MAX_VALUE prices/quantities throw explicitly;
  // safe-integer midpoint and offsetting intermediate settlement deltas succeed cleanly;
  // net settlement overflow throws explicitly.
  assert.throws(() =>
    independentCallMarketOracle([
      { playerId: "m1", side: "buy", limitPrice: 8, quantity: 1.5, order: 1 },
      { playerId: "m2", side: "sell", limitPrice: 4, quantity: 1, order: 2 }
    ])
  )
  assert.throws(() =>
    independentCallMarketOracle([
      { playerId: "m1", side: "buy", limitPrice: 8, quantity: Number.POSITIVE_INFINITY, order: 1 }
    ])
  )
  assert.throws(() =>
    independentCallMarketOracle([
      { playerId: "m1", side: "buy", limitPrice: Number.MAX_VALUE, quantity: 1, order: 1 },
      { playerId: "m2", side: "sell", limitPrice: Number.MAX_VALUE, quantity: 1, order: 2 }
    ])
  )
  // Safe-input midpoint at MAX_SAFE_INTEGER boundary (naive Math.floor((bid + ask) / 2) rounds to MAX_SAFE_INTEGER - 1!)
  const highMidpoint = independentCallMarketOracle([
    { playerId: "buyer", side: "buy", limitPrice: Number.MAX_SAFE_INTEGER, quantity: 1, order: 1 },
    { playerId: "seller", side: "sell", limitPrice: Number.MAX_SAFE_INTEGER - 3, quantity: 1, order: 2 }
  ])
  assert.equal(highMidpoint.clearedVolume, 1)
  assert.equal(highMidpoint.clearingPrice, Number.MAX_SAFE_INTEGER - 2)
  assert.equal(highMidpoint.fillsByMerchant["buyer"]!.goldDelta, -(Number.MAX_SAFE_INTEGER - 2))
  assert.equal(highMidpoint.fillsByMerchant["seller"]!.goldDelta, Number.MAX_SAFE_INTEGER - 2)
  // S16 (Round 4): Intermediate balance crosses MAX_SAFE_INTEGER, but final net settlement is 0 (safe)
  const offsettingSettlement = independentCallMarketOracle([
    { playerId: "A", side: "buy", limitPrice: Number.MAX_SAFE_INTEGER, quantity: 2, order: 1 },
    { playerId: "B", side: "sell", limitPrice: Number.MAX_SAFE_INTEGER, quantity: 1, order: 2 },
    { playerId: "D", side: "sell", limitPrice: Number.MAX_SAFE_INTEGER, quantity: 1, order: 3 },
    { playerId: "C", side: "buy", limitPrice: Number.MAX_SAFE_INTEGER, quantity: 1, order: 4 },
    { playerId: "E", side: "buy", limitPrice: Number.MAX_SAFE_INTEGER, quantity: 1, order: 5 },
    { playerId: "A", side: "sell", limitPrice: Number.MAX_SAFE_INTEGER, quantity: 2, order: 6 }
  ])
  assert.equal(offsettingSettlement.clearedVolume, 4)
  assert.equal(offsettingSettlement.clearingPrice, Number.MAX_SAFE_INTEGER)
  assert.equal(offsettingSettlement.fillsByMerchant["A"]!.goldDelta, 0)
  assert.equal(offsettingSettlement.fillsByMerchant["B"]!.goldDelta, Number.MAX_SAFE_INTEGER)
  assert.equal(offsettingSettlement.fillsByMerchant["D"]!.goldDelta, Number.MAX_SAFE_INTEGER)
  assert.equal(offsettingSettlement.fillsByMerchant["C"]!.goldDelta, -Number.MAX_SAFE_INTEGER)
  assert.equal(offsettingSettlement.fillsByMerchant["E"]!.goldDelta, -Number.MAX_SAFE_INTEGER)
  // Final settlement exceeding safe integer range MUST throw
  assert.throws(() =>
    independentCallMarketOracle([
      { playerId: "whale", side: "buy", limitPrice: Number.MAX_SAFE_INTEGER, quantity: 2, order: 1 },
      { playerId: "s1", side: "sell", limitPrice: Number.MAX_SAFE_INTEGER, quantity: 1, order: 2 },
      { playerId: "s2", side: "sell", limitPrice: Number.MAX_SAFE_INTEGER, quantity: 1, order: 3 }
    ])
  )

  // S13 (Round 3 & 4): Date vs plain { $date }, typed-array constructors, and extra own properties on Date/Array/Map
  assert.notEqual(
    canonicalJsonString(new Date(0)),
    canonicalJsonString({ $date: "1970-01-01T00:00:00.000Z" })
  )
  const u8 = new Uint8Array([1, 0])
  const u16 = new Uint16Array(u8.buffer.slice(0))
  assert.notEqual(canonicalJsonString(u8), canonicalJsonString(u16))
  assert.notEqual(
    canonicalJsonString(Object.assign(new Date(0), { secret: "A" })),
    canonicalJsonString(Object.assign(new Date(0), { secret: "B" }))
  )
  assert.notEqual(
    canonicalJsonString(Object.assign([1, 2], { secret: "A" })),
    canonicalJsonString(Object.assign([1, 2], { secret: "B" }))
  )
  // S13 (Round 5 & 6): global registered symbols distinguish values, non-registered local symbols throw
  // (preventing false privacy passes on same-description symbol swaps), enumerable undefined properties
  // are preserved, DataView own numeric keys are preserved (even with spoofed length / cross-realm),
  // and own enumerable toJSON getters are read only once.
  const globalSym = Symbol.for("ludic.stage8.hidden")
  assert.notEqual(
    canonicalJsonString(Object.assign(new Date(0), { [globalSym]: "A" })),
    canonicalJsonString(Object.assign(new Date(0), { [globalSym]: "B" }))
  )
  const localSymA = Symbol("same")
  const localSymB = Symbol("same")
  assert.throws(() => canonicalJsonString(Object.assign(new Date(0), { [localSymA]: "A", [localSymB]: "B" })))
  assert.notEqual(
    canonicalJsonString(Object.assign(new Date(0), { flag: undefined })),
    canonicalJsonString(new Date(0))
  )
  const dvA = Object.assign(new DataView(new ArrayBuffer(2)), { length: 1, 0: "A" })
  const dvB = Object.assign(new DataView(new ArrayBuffer(2)), { length: 1, 0: "B" })
  assert.notEqual(canonicalJsonString(dvA), canonicalJsonString(dvB))
  class WithOwnToJson {
    readonly toJSON: () => { readonly ok: boolean }
    constructor(readonly label: string) {
      this.toJSON = () => ({ ok: true })
    }
  }
  assert.notEqual(
    canonicalJsonString(new WithOwnToJson("A")),
    canonicalJsonString(new WithOwnToJson("B"))
  )
  class WithOneShotToJsonGetter {
    reads = 0
    constructor(readonly label: string) {
      Object.defineProperty(this, "toJSON", {
        enumerable: true,
        get: () => {
          this.reads += 1
          if (this.reads > 1) throw new Error("toJSON getter read more than once")
          return () => ({ ok: true })
        }
      })
    }
  }
  const oneShot = new WithOneShotToJsonGetter("once")
  assert.ok(canonicalJsonString(oneShot).includes("once"))
  assert.equal(oneShot.reads, 1)
  const DatePropLeakGame = defineGameSync<DateWorld, { readonly stamped: Date }>({
    id: "date-extra-prop-leak",
    version: "1.0.0",
    description: "Leaks secret as an extra enumerable property on a Date object",
    worldSchema: DateWorldSchema as unknown as Schema.Codec<DateWorld, Json, never, never>,
    initialWorld: () => ({ ts: 0 }),
    flow: Flow.complete("done"),
    actions: [],
    decisions: [],
    information: {
      hasHiddenState: true,
      observeWorld: (w) => ({ stamped: Object.assign(new Date(0), { secret: w.ts }) }),
      formatObservation: () => "constant-summary"
    }
  })
  const dpA = await Effect.runPromise(
    initGame(DatePropLeakGame, { seed: 1, initialWorld: { ts: 1 } }).pipe(
      Effect.provide(ChanceService.seeded)
    )
  )
  const dpB = await Effect.runPromise(
    initGame(DatePropLeakGame, { seed: 1, initialWorld: { ts: 2 } }).pipe(
      Effect.provide(ChanceService.seeded)
    )
  )
  const dpAudit = await Effect.runPromise(
    auditObservationalEquivalence(DatePropLeakGame, {
      snapshotA: dpA.snapshot,
      snapshotB: dpB.snapshot,
      viewer: Viewer.public
    })
  )
  assert.equal(dpAudit.observationsMatch, false)

  // S2 (Round 3 & 4): submit -> withdraw -> deadline default submission requires nextSubmissionOrder >= 2
  // (cannot be reached by submitting twice without withdrawing because timedOut must be true!)
  const WdOrderSchema = Schema.Struct({ wonByTimedOutOrder2: Schema.Boolean })
  type WdOrderWorld = typeof WdOrderSchema["Type"]
  const ActOnce = defineAction<WdOrderWorld, Record<string, never>>({
    id: "act",
    description: "Submit",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<Record<string, never>, Json, never, never>,
    apply: (w) => ({ world: w })
  })
  const WithdrawOrderGame = defineGameSync<WdOrderWorld>({
    id: "withdraw-order-bfs",
    version: "1.0.0",
    description: "Wins iff a timed-out default submission has order >= 2 (submit -> withdraw -> deadline)",
    worldSchema: WdOrderSchema as unknown as Schema.Codec<WdOrderWorld, Json, never, never>,
    initialWorld: () => ({ wonByTimedOutOrder2: false }),
    flow: Flow.sequence("root", Flow.simultaneous("w", "wdSpec"), Flow.complete("end")),
    actions: [ActOnce],
    decisions: [
      {
        id: "wdSpec",
        description: "Withdrawable deadline-only window with default timeout action",
        participants: () => ["P1"],
        actions: ["act"],
        mode: "simultaneous",
        revisionPolicy: "withdrawable",
        completion: CompletionPolicy.deadlineOnly,
        timeoutPolicy: TimeoutPolicy.defaultAction("act", () => ({})),
        deadlineAtMs: () => 5000,
        resolveJoint: (w, subs) => ({
          world: { ...w, wonByTimedOutOrder2: subs.some((s) => s.timedOut === true && s.order >= 2) }
        })
      }
    ],
    getOutcome: (w) => ({
      winner: w.wonByTimedOutOrder2 ? "P1" : null,
      isDraw: !w.wonByTimedOutOrder2,
      summary: w.wonByTimedOutOrder2 ? "P1 won via timedOut order>=2" : "draw"
    })
  })
  const wdInit = await Effect.runPromise(
    initGame(WithdrawOrderGame, { seed: 1 }).pipe(Effect.provide(ChanceService.seeded))
  )
  const wdReport = await Effect.runPromise(
    exploreFiniteGameGraph(WithdrawOrderGame, wdInit.snapshot, { maxStates: 20 })
  )
  assert.ok((wdReport.winsByPlayer["P1"] ?? 0) >= 1)
  // Prove the fixture fails to find the win when nextSubmissionOrder is omitted from the state key
  const wdWithoutOrderKey = await Effect.runPromise(
    exploreFiniteGameGraph(WithdrawOrderGame, wdInit.snapshot, {
      maxStates: 20,
      stateKey: (s) =>
        canonicalJsonString({
          status: s.status,
          world: s.world,
          pending: s.pending.map((w) => ({
            specId: w.specId,
            submissions: w.submissions
              ? Object.entries(w.submissions).map(([pid, sub]) => [pid, sub.actionId, sub.payload, sub.order])
              : []
          }))
        })
    })
  )
  assert.equal(wdWithoutOrderKey.winsByPlayer["P1"] ?? 0, 0)
})
