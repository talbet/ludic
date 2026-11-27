import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect, Exit, Schema } from "effect"
import {
  ChanceService,
  compareActions,
  createInspectorSession,
  createPrngState,
  createSession,
  deserializeSnapshot,
  Distribution,
  evaluateChanceBranches,
  forkPrng,
  initGame,
  legalActionsForPlayer,
  nextIntInRange,
  replayGame,
  runRollouts,
  serializeSnapshot,
  submitCommand,
  type Json
} from "../src/index.js"
import {
  CantStopGame,
  cantStopThresholdPolicy,
  COLUMN_HEIGHTS,
  computeLegalPairings,
  createCantStopWorld,
  evaluateCantStopUtility,
  exactBustProbability,
  exactNextRollAnalysis,
  Roll4d6Distribution
} from "../src/examples/cant-stop.js"

test("Stage 2: produces deterministic PRNG sequences and independent forked streams", () => {
    const s1 = createPrngState(123456)
    const s2 = createPrngState(123456)

    const seq1: number[] = []
    const seq2: number[] = []
    let a = s1
    let b = s2
    for (let i = 0; i < 20; i++) {
      const r1 = nextIntInRange(a, 1, 6)
      const r2 = nextIntInRange(b, 1, 6)
      seq1.push(r1.value)
      seq2.push(r2.value)
      a = r1.nextState
      b = r2.nextState
    }
    assert.deepEqual(seq1, seq2)

    const forkA = forkPrng(s1, 0)
    const forkB = forkPrng(s1, 1)
    assert.notEqual(forkA.seed, forkB.seed)
  })

test("Stage 2: enumerates explicit distributions with exact probabilities summing to 1", () => {
    const d6 = Distribution.uniformInt("d6", 1, 6)
    const d6Enum = d6.enumerate()!
    assert.equal(d6Enum.length, 6)
    const d6Sum = d6Enum.reduce((acc, x) => acc + x.probability, 0)
    assert.ok(Math.abs(d6Sum - 1) < 1e-12)

    const fourD6 = Roll4d6Distribution.enumerate()!
    assert.equal(fourD6.length, 1296)
    const fourD6Sum = fourD6.reduce((acc, x) => acc + x.probability, 0)
    assert.ok(Math.abs(fourD6Sum - 1) < 1e-12)

    const coin = Distribution.bernoulli("coin", 0.3)
    assert.deepEqual(coin.enumerate(), [
      { outcome: true, probability: 0.3 },
      { outcome: false, probability: 0.7 }
    ])

    const cat = Distribution.categorical(
      "loot",
      [
        { value: "common", weight: 7 },
        { value: "rare", weight: 3 }
      ],
      Schema.Literals(["common", "rare"]) as unknown as Schema.Codec<
        "common" | "rare",
        Json,
        never,
        never
      >
    )
    const prod = Distribution.product("d6xLoot", d6, cat)
    const prodEnum = prod.enumerate()!
    assert.equal(prodEnum.length, 12)
    const prodSum = prodEnum.reduce((acc, x) => acc + x.probability, 0)
    assert.ok(Math.abs(prodSum - 1) < 1e-12)

    // Exact EV of a single d6 is 3.5
    const evD6 = evaluateChanceBranches(d6, (n) => n)!
    assert.ok(Math.abs(evD6.expectedValue - 3.5) < 1e-12)

    // S8: zero-probability branches are excluded from min/max and branchCount, and maxOutcomes is honored
    const sure = Distribution.bernoulli("sure", 1)
    assert.equal(sure.enumerate(1), null)
    const evSure = evaluateChanceBranches(sure, (b) => (b ? 1 : 0))!
    assert.equal(evSure.branchCount, 1)
    assert.equal(evSure.min, 1)
    assert.equal(evSure.max, 1)
    assert.equal(evSure.expectedValue, 1)
    assert.equal(evSure.variance, 0)
  })

test("Stage 2: computes official Can't Stop pairing rules including 3-runner cap and single-column split", () => {
    // 2 active runners on 6 and 7; rolling [1, 1, 6, 6] gives partitions (2,12) and (7,7).
    // For (2, 12), both are new columns while 2 runners exist -> player must pick [2] or [12], NOT [2, 12].
    // For (7, 7), 7 is already a runner -> [7, 7].
    const world = {
      ...createCantStopWorld(["P1", "P2"]),
      runners: { "6": 2, "7": 3 }
    }
    const pairings = computeLegalPairings(world, [1, 1, 6, 6])
    assert.deepEqual(pairings, [[7, 7], [2], [12]])

    // 3 active runners on 2, 3, 12; rolling [3, 4, 4, 5] only makes sums 7,8,9 -> BUST!
    const lockedWorld = {
      ...createCantStopWorld(["P1", "P2"]),
      runners: { "2": 1, "3": 1, "12": 1 }
    }
    assert.deepEqual(computeLegalPairings(lockedWorld, [3, 4, 4, 5]), [])

    // Column height cap: runner at height - 1 on column 2 (height 3, pos 2) rolling double 2 -> [2] only
    const topWorld = {
      ...createCantStopWorld(["P1", "P2"]),
      runners: { "2": COLUMN_HEIGHTS[2]! - 1 }
    }
    const topPairings = computeLegalPairings(topWorld, [1, 1, 1, 1])
    assert.deepEqual(topPairings, [[2]])
  })

test("Stage 2: computes exact 4d6 Can't Stop bust probabilities over all 1,296 outcomes", () => {
    const freshWorld = createCantStopWorld(["P1", "P2"])
    assert.equal(exactBustProbability(freshWorld), 0)

    // With runners on [6, 7, 8], bust probability is famously low (~8.02%, 104/1296)
    const strongRunners = {
      ...freshWorld,
      runners: { "6": 1, "7": 1, "8": 1 }
    }
    const strongAnalysis = exactNextRollAnalysis(strongRunners)
    assert.equal(strongAnalysis.branchCount, 1296)
    assert.ok(Math.abs(strongAnalysis.bustProbability - 104 / 1296) < 1e-12)

    // With runners on [2, 3, 12], exact bust probability is 728/1296 (~56.17%)
    const weakRunners = {
      ...freshWorld,
      runners: { "2": 1, "3": 1, "12": 1 }
    }
    const weakBust = exactBustProbability(weakRunners)
    assert.ok(Math.abs(weakBust - 728 / 1296) < 1e-12)
    assert.ok(weakBust > strongAnalysis.bustProbability)
  })

test("Stage 2: exercises Can't Stop claim, opponent-clear, bust, and 3-column victory via ChanceService.fixed", async () => {
    // Fixed sequence of 4d6 rolls:
    // Roll 1 (P1): [1,1,6,6] -> pick [2,12] (runners: 2->1, 12->1), rollAgain
    // Roll 2 (P1): [1,1,6,6] -> pick [2,12] (runners: 2->2, 12->2), rollAgain
    // Roll 3 (P1): [1,1,6,6] -> pick [2,12] (runners: 2->3, 12->3), STOP -> P1 claims columns 2 and 12!
    // Roll 4 (P2): [1,2,1,2] -> sums 3,3 (runners: 3->2), rollAgain
    // Roll 5 (P2): [2,3,2,3] -> sums 5,5 (runners: 3->2, 5->2), rollAgain
    // Roll 6 (P2): [3,3,4,4] -> sums 6,8 -> 2 runners exist so pick [6] (runners: 3->2, 5->2, 6->1), rollAgain
    // Roll 7 (P2): [5,5,5,5] -> sums 10,10 -> BUST! P2 loses all temporary progress!
    // Roll 8 (P1): [1,2,1,2] -> pick [3,3] (runners: 3->2), rollAgain
    // Roll 9 (P1): [1,2,1,2] -> pick [3,3] (runners: 3->4), rollAgain
    // Roll 10 (P1): [1,2,6,6] -> 12 is claimed so only [3] legal (runners: 3->5), STOP -> P1 claims 3rd column & WINS!
    const fixedRolls: Json[] = [
      [1, 1, 6, 6],
      [1, 1, 6, 6],
      [1, 1, 6, 6],
      [1, 2, 1, 2],
      [2, 3, 2, 3],
      [3, 3, 4, 4],
      [5, 5, 5, 5],
      [1, 2, 1, 2],
      [1, 2, 1, 2],
      [1, 2, 6, 6]
    ]

    const program = Effect.gen(function* () {
      const session = yield* createSession(CantStopGame)

      const act = (playerId: string, actionId: string, payload: Json, id: string) =>
        Effect.gen(function* () {
          const snap = yield* session.getSnapshot()
          const win = snap.pending[0]!
          return yield* session.submit({
            id,
            windowId: win.windowId,
            playerId,
            actionId,
            payload
          })
        })

      // P1 turn 1: advance 2 and 12 three times, then stop
      yield* act("P1", "choosePairing", { columns: [2, 12] }, "c1")
      yield* act("P1", "rollAgain", {}, "c2")
      yield* act("P1", "choosePairing", { columns: [2, 12] }, "c3")
      yield* act("P1", "rollAgain", {}, "c4")
      yield* act("P1", "choosePairing", { columns: [2, 12] }, "c5")
      yield* act("P1", "stop", {}, "c6")

      const afterP1 = yield* session.getSnapshot()
      assert.equal(afterP1.world.claimed["2"], "P1")
      assert.equal(afterP1.world.claimed["12"], "P1")
      assert.equal(afterP1.world.players[afterP1.world.activePlayerIndex], "P2")

      // P2 turn 1: builds 3 runners then busts on [5,5,5,5]
      yield* act("P2", "choosePairing", { columns: [3, 3] }, "c7")
      yield* act("P2", "rollAgain", {}, "c8")
      yield* act("P2", "choosePairing", { columns: [5, 5] }, "c9")
      yield* act("P2", "rollAgain", {}, "c10")
      yield* act("P2", "choosePairing", { columns: [6] }, "c11")
      const bustAck = yield* act("P2", "rollAgain", {}, "c12")

      assert.ok(bustAck.result.events.some((e) => e.type === "PlayerBusted"))
      const afterBust = yield* session.getSnapshot()
      assert.equal(afterBust.world.players[afterBust.world.activePlayerIndex], "P1")
      assert.deepEqual(afterBust.world.permanent["P2"], {})

      // P1 turn 2: claims column 3 and wins
      yield* act("P1", "choosePairing", { columns: [3, 3] }, "c13")
      yield* act("P1", "rollAgain", {}, "c14")
      yield* act("P1", "choosePairing", { columns: [3, 3] }, "c15")
      yield* act("P1", "rollAgain", {}, "c16")
      yield* act("P1", "choosePairing", { columns: [3] }, "c17")
      yield* act("P1", "stop", {}, "c18")

      const finalSnap = yield* session.getSnapshot()
      const events = yield* session.getEvents()
      const log = yield* session.getReplayLog()
      return { finalSnap, events, log }
    })

    const { finalSnap, events, log } = await Effect.runPromise(
      program.pipe(Effect.provide(ChanceService.fixed(fixedRolls)))
    )

    assert.equal(finalSnap.status, "finished")
    assert.equal(finalSnap.world.winner, "P1")
    assert.equal(finalSnap.world.claimed["3"], "P1")

    // Exact replay from ReplayLog must match bit-for-bit without needing ChanceService.fixed
    const replayed = await Effect.runPromise(replayGame(CantStopGame, log))
    assert.deepEqual(replayed.snapshot, finalSnap)
    assert.deepEqual(replayed.events, events)
  })

test("Stage 2: replays live-random games identically and resumes seeded games seamlessly across snapshots", async () => {
    // 1. Live random session replays identically
    const liveRun = Effect.gen(function* () {
      const session = yield* createSession(CantStopGame)
      for (let i = 0; i < 6; i++) {
        const snap = yield* session.getSnapshot()
        if (snap.status !== "waiting") break
        const win = snap.pending[0]!
        const playerId = win.participants[0]!
        const legal = legalActionsForPlayer(CantStopGame, snap, playerId)
        const group = legal[0]!
        yield* session.submit({
          id: `live-${i}`,
          windowId: group.windowId,
          playerId,
          actionId: group.actionId,
          payload: group.payloads[0]!.payload
        })
      }
      return {
        snapshot: yield* session.getSnapshot(),
        log: yield* session.getReplayLog()
      }
    })

    const { snapshot: liveSnap, log: liveLog } = await Effect.runPromise(
      liveRun.pipe(Effect.provide(ChanceService.live))
    )
    const replayedLive = await Effect.runPromise(replayGame(CantStopGame, liveLog))
    assert.deepEqual(replayedLive.snapshot, liveSnap)

    // 2. Seeded snapshot serialization preserves PRNG continuation identically
    const init = await Effect.runPromise(
      initGame(CantStopGame, { seed: 2026 }).pipe(Effect.provide(ChanceService.seeded))
    )
    const serialized = await Effect.runPromise(
      serializeSnapshot(CantStopGame, init.snapshot)
    )
    const restored = await Effect.runPromise(
      deserializeSnapshot(CantStopGame, serialized)
    )

    const legal = legalActionsForPlayer(CantStopGame, init.snapshot, "P1")
    const pairCmd = {
      id: "pair-1",
      windowId: init.snapshot.pending[0]!.windowId,
      playerId: "P1",
      actionId: "choosePairing",
      payload: legal[0]!.payloads[0]!.payload
    }

    const after1A = await Effect.runPromise(
      submitCommand(CantStopGame, init.snapshot, pairCmd).pipe(
        Effect.provide(ChanceService.seeded)
      )
    )
    const after1B = await Effect.runPromise(
      submitCommand(CantStopGame, restored, pairCmd).pipe(
        Effect.provide(ChanceService.seeded)
      )
    )

    const rollCmd = {
      id: "roll-again-1",
      windowId: after1A.snapshot.pending[0]!.windowId,
      playerId: "P1",
      actionId: "rollAgain",
      payload: {}
    }

    const after2A = await Effect.runPromise(
      submitCommand(CantStopGame, after1A.snapshot, rollCmd).pipe(
        Effect.provide(ChanceService.seeded)
      )
    )
    const after2B = await Effect.runPromise(
      submitCommand(CantStopGame, after1B.snapshot, rollCmd).pipe(
        Effect.provide(ChanceService.seeded)
      )
    )
    assert.deepEqual(after2A.snapshot, after2B.snapshot)
    assert.deepEqual(after2A.chanceRecords, after2B.chanceRecords)
  })

test("Stage 2: rejects corrupted Chance replay logs and schema-invalid fixed chance outcomes", async () => {
    // Invalid die face (7 on d6) rejected by ChanceService.fixed
    const badFixed = await Effect.runPromiseExit(
      initGame(CantStopGame).pipe(
        Effect.provide(ChanceService.fixed([[1, 2, 3, 7]]))
      )
    )
    assert.equal(Exit.isFailure(badFixed), true)
    assert.match(String(badFixed), /ChanceError/)

    // Mismatched distributionId in replay log rejected
    const session = await Effect.runPromise(
      createSession(CantStopGame, { seed: 5 }).pipe(
        Effect.provide(ChanceService.seeded)
      )
    )
    const log = await Effect.runPromise(session.getReplayLog())
    const corruptedLog = {
      ...log,
      entries: log.entries.map((e) =>
        e._tag === "Chance"
          ? {
              ...e,
              record: { ...e.record, distributionId: "wrong-dist" }
            }
          : e
      )
    }
    const replayExit = await Effect.runPromiseExit(
      replayGame(CantStopGame, corruptedLog)
    )
    assert.equal(Exit.isFailure(replayExit), true)
  })

test("Stage 2: runs isolated rollouts and paired action comparisons without mutating live snapshots", async () => {
    // Construct a decisive Can't Stop position: P1 already claimed 2 & 12 and has permanent progress 4 on column 3 (height 5).
    // Rolling [1, 2, 2, 4] and picking [3, 6] puts runner 3 at height 5 (claimable!).
    // Stopping wins IMMEDIATELY (1.0 utility); rolling again risks busting!
    const nearWinWorld = {
      ...createCantStopWorld(["P1", "P2"]),
      claimed: { "2": "P1", "12": "P1" },
      permanent: { P1: { "2": 3, "12": 3, "3": 4 }, P2: {} }
    }

    const session = await Effect.runPromise(
      createSession(CantStopGame, { initialWorld: nearWinWorld }).pipe(
        Effect.provide(ChanceService.fixed([[1, 2, 2, 4]])) // sums 3 and 6 -> advances 3 to 5!
      )
    )

    // Pick [3, 6] so runner 3 reaches height 5 (claimable!)
    const snapBeforePair = await Effect.runPromise(session.getSnapshot())
    await Effect.runPromise(
      session
        .submit({
          id: "pick-win",
          windowId: snapBeforePair.pending[0]!.windowId,
          playerId: "P1",
          actionId: "choosePairing",
          payload: { columns: [3, 6] }
        })
        .pipe(Effect.provide(ChanceService.seeded))
    )

    const decisionSnap = await Effect.runPromise(session.getSnapshot())
    const decisionSnapCopy = JSON.stringify(decisionSnap)

    // Compare `stop` vs `rollAgain` using paired rollouts
    const comparison = await Effect.runPromise(
      compareActions(CantStopGame, decisionSnap, {
        windowId: decisionSnap.pending[0]!.windowId,
        perspectivePlayerId: "P1",
        samples: 40,
        baseSeed: 777,
        maxDecisions: 120,
        policy: cantStopThresholdPolicy(3),
        evaluate: evaluateCantStopUtility
      })
    )

    // Base snapshot must be completely untouched
    assert.equal(JSON.stringify(decisionSnap), decisionSnapCopy)
    assert.equal(comparison.sharedSeeds, true)
    assert.equal(comparison.candidates.length, 2)

    const stopEval = comparison.candidates.find((c) => c.actionId === "stop")!
    const rollEval = comparison.candidates.find((c) => c.actionId === "rollAgain")!

    // Stopping wins 100% immediately!
    assert.equal(stopEval.summary.stats.mean, 1)
    assert.equal(stopEval.summary.winRate, 1)
    assert.equal(stopEval.summary.assumptions.exact, false)
    assert.equal(stopEval.summary.stats.samples, 40)

    // Rolling again has strictly lower or equal mean utility than guaranteed immediate victory
    assert.ok(stopEval.summary.stats.mean >= rollEval.summary.stats.mean)

    // Standalone rollouts are reproducible under the same seed
    const r1 = await Effect.runPromise(
      runRollouts(CantStopGame, decisionSnap, {
        perspectivePlayerId: "P1",
        samples: 20,
        baseSeed: 55,
        maxDecisions: 150,
        policy: cantStopThresholdPolicy(4),
        evaluate: evaluateCantStopUtility
      })
    )
    const r2 = await Effect.runPromise(
      runRollouts(CantStopGame, decisionSnap, {
        perspectivePlayerId: "P1",
        samples: 20,
        baseSeed: 55,
        maxDecisions: 150,
        policy: cantStopThresholdPolicy(4),
        evaluate: evaluateCantStopUtility
      })
    )
    assert.deepEqual(r1, r2)
  })

test("Stage 2: drives Can't Stop through the exact same generic Universal Inspector", async () => {
    const inspector = await Effect.runPromise(
      createInspectorSession(CantStopGame, { seed: 42 }).pipe(
        Effect.provide(ChanceService.seeded)
      )
    )

    const v0 = await Effect.runPromise(inspector.view())
    assert.equal(v0.gameId, "cant-stop")
    assert.equal(v0.activePlayer, "P1")
    assert.equal(v0.legalActions[0]!.actionId, "choosePairing")

    // Play pairing then evaluate rollAgain vs stop through inspector
    await Effect.runPromise(
      inspector
        .submit({
          windowId: v0.pendingWindows[0]!.windowId,
          playerId: "P1",
          actionId: "choosePairing",
          payload: v0.legalActions[0]!.payloads[0]!.payload
        })
        .pipe(Effect.provide(ChanceService.seeded))
    )

    const v1 = await Effect.runPromise(inspector.view())
    assert.deepEqual(
      v1.legalActions.map((g) => g.actionId).sort(),
      ["rollAgain", "stop"]
    )

    const ev = await Effect.runPromise(
      inspector.evaluateActions({
        samples: 15,
        maxDecisions: 80,
        policy: cantStopThresholdPolicy(4),
        evaluate: evaluateCantStopUtility
      })
    )
    assert.ok(ev !== null)
    assert.equal(ev!.candidates.length, 2)

    const replayCheck = await Effect.runPromise(inspector.verifyReplay())
    assert.equal(replayCheck.ok, true)
    assert.equal(replayCheck.snapshotEqual, true)
    assert.equal(replayCheck.eventsEqual, true)

    // S1: replayed seeded snapshot restores post-draw PRNG state and continues identically
    const liveSnap = await Effect.runPromise(inspector.session.getSnapshot())
    const log = await Effect.runPromise(inspector.getReplayLog())
    const replayed = await Effect.runPromise(replayGame(CantStopGame, log))
    assert.deepEqual(replayed.snapshot.randomState, liveSnap.randomState)

    const nextRollCmd = {
      id: "continue-seeded",
      windowId: liveSnap.pending[0]!.windowId,
      playerId: "P1",
      actionId: "rollAgain",
      payload: {}
    }
    const nextLive = await Effect.runPromise(
      submitCommand(CantStopGame, liveSnap, nextRollCmd).pipe(
        Effect.provide(ChanceService.seeded)
      )
    )
    const nextFromReplay = await Effect.runPromise(
      submitCommand(CantStopGame, replayed.snapshot, nextRollCmd).pipe(
        Effect.provide(ChanceService.seeded)
      )
    )
    assert.deepEqual(nextFromReplay.snapshot, nextLive.snapshot)
  })

test("Stage 2: ChanceService.fixed rolls back cleanly on failed transitions and snapshot restores", async () => {
  // S4: fixed cursor lives in snapshot.randomState so budget exhaustion or snapshot restore does not skip outcomes
  const fixedLayer = ChanceService.fixed([
    [1, 1, 6, 6],
    [2, 2, 5, 5]
  ])

  const init = await Effect.runPromise(
    initGame(CantStopGame).pipe(Effect.provide(fixedLayer))
  )
  assert.deepEqual(init.snapshot.world.lastRoll, [1, 1, 6, 6])

  const afterPair = await Effect.runPromise(
    submitCommand(CantStopGame, init.snapshot, {
      id: "f1",
      windowId: init.snapshot.pending[0]!.windowId,
      playerId: "P1",
      actionId: "choosePairing",
      payload: { columns: [2, 12] }
    }).pipe(Effect.provide(fixedLayer))
  )

  const preRollSnapshot = await Effect.runPromise(
    serializeSnapshot(CantStopGame, afterPair.snapshot)
  )

  // Fail rollAgain with an intentionally tiny step budget (budget: 2 fails before completing decision open)
  const failedRoll = await Effect.runPromiseExit(
    submitCommand(
      CantStopGame,
      afterPair.snapshot,
      {
        id: "f2-fail",
        windowId: afterPair.snapshot.pending[0]!.windowId,
        playerId: "P1",
        actionId: "rollAgain",
        payload: {}
      },
      { budget: 2 }
    ).pipe(Effect.provide(fixedLayer))
  )
  assert.equal(Exit.isFailure(failedRoll), true)

  // Retrying on the pre-command snapshot (or a restored copy) must still draw the 2nd fixed roll [2,2,5,5]
  const restored = await Effect.runPromise(
    deserializeSnapshot(CantStopGame, preRollSnapshot)
  )
  const retryRoll = await Effect.runPromise(
    submitCommand(CantStopGame, restored, {
      id: "f2-ok",
      windowId: restored.pending[0]!.windowId,
      playerId: "P1",
      actionId: "rollAgain",
      payload: {}
    }).pipe(Effect.provide(fixedLayer))
  )
  assert.deepEqual(retryRoll.snapshot.world.lastRoll, [2, 2, 5, 5])
})
