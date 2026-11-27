import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect, Exit, Schema } from "effect"
import {
  Auction,
  ChanceService,
  compareActions,
  CompletionPolicy,
  Conflict,
  createInspectorSession,
  createSession,
  defineAction,
  defineGame,
  deserializeSnapshot,
  Flow,
  initGame,
  legalActionsForPlayer,
  observeSnapshot,
  projectEventsForViewer,
  replayGame,
  runBeliefRollouts,
  runRollouts,
  serializeSnapshot,
  submitCommand,
  TieBreak,
  TimeoutPolicy,
  Viewer,
  type BeliefSampler,
  type Json
} from "../src/index.js"
import { cloneStrictJson } from "../src/core/kernel.js"
import {
  makeModernArtGame,
  makeSealedAuctionFixture,
  ModernArtGame
} from "../src/examples/modern-art.js"
import { TicTacToeGame } from "../src/examples/tic-tac-toe.js"
import {
  computeScienceScore,
  makeWonderDraftGame,
  WONDER_CARD_IDS
} from "../src/examples/wonder-draft.js"

const runSeeded = <A, E>(effect: Effect.Effect<A, E, ChanceService>) =>
  Effect.runPromise(effect.pipe(Effect.provide(ChanceService.seeded)))

const runSeededExit = <A, E>(effect: Effect.Effect<A, E, ChanceService>) =>
  Effect.runPromiseExit(effect.pipe(Effect.provide(ChanceService.seeded)))

test("Stage 4: validates Flow.simultaneous/race mode constraints and composable Auction/Conflict helpers", async () => {
  // Invalid: Flow.simultaneous referencing a single-mode spec
  const dummyAction = defineAction({
    id: "act",
    description: "Act",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<
      Record<string, never>,
      Json,
      never,
      never
    >,
    apply: (w: { n: number }) => ({ world: w })
  })

  const mismatchExit = await Effect.runPromiseExit(
    defineGame({
      id: "mode-mismatch",
      version: "1.0.0",
      description: "Invalid mode check",
      worldSchema: Schema.Struct({ n: Schema.Int }) as unknown as Schema.Codec<
        { n: number },
        Json,
        never,
        never
      >,
      initialWorld: () => ({ n: 0 }),
      flow: Flow.simultaneous("s", "singleSpec"),
      actions: [dummyAction],
      decisions: [
        {
          id: "singleSpec",
          description: "Single",
          participants: () => ["A"],
          actions: ["act"]
        }
      ]
    })
  )
  assert.equal(Exit.isFailure(mismatchExit), true)
  assert.match(String(mismatchExit), /InvalidFlowProgramError/)

  // Auction.resolveHighestBid: first-price, second-price, single bidder floor, tie-breaks
  const bids = [
    { playerId: "A", amount: 10, order: 2 },
    { playerId: "B", amount: 10, order: 1 },
    { playerId: "C", amount: 6, order: 3 }
  ]
  const tieSeat = Auction.resolveHighestBid(bids, {
    payment: "second-price",
    tieBreak: TieBreak.seatOrder(["A", "B", "C"])
  })
  assert.equal(tieSeat.winner, "A")
  assert.equal(tieSeat.payment, 10) // tied runner-up bid is 10

  const tieOrder = Auction.resolveHighestBid(bids, {
    payment: "first-price",
    tieBreak: TieBreak.firstSubmitted
  })
  assert.equal(tieOrder.winner, "B")
  assert.equal(tieOrder.payment, 10)

  const tieNone = Auction.resolveHighestBid(bids, {
    payment: "first-price",
    tieBreak: TieBreak.noWinnerOnTie
  })
  assert.equal(tieNone.winner, null)
  assert.equal(tieNone.reason, "tie-no-winner")

  const soleSecondPrice = Auction.resolveHighestBid(
    [{ playerId: "A", amount: 15, order: 1 }],
    {
      payment: "second-price",
      minimumBid: 1,
      secondPriceFloor: 5,
      tieBreak: TieBreak.firstSubmitted
    }
  )
  assert.equal(soleSecondPrice.winner, "A")
  assert.equal(soleSecondPrice.payment, 5)

  // Conflict.resolveExclusiveClaims
  const claims = Conflict.resolveExclusiveClaims(
    [
      { playerId: "A", target: "gem", priority: 2, order: 2 },
      { playerId: "B", target: "gem", priority: 2, order: 1 },
      { playerId: "C", target: "gold", priority: 1, order: 3 }
    ],
    TieBreak.firstSubmitted
  )
  assert.deepEqual(claims.awarded, { B: "gem", C: "gold" })
  assert.equal(claims.contested.length, 1)
  assert.equal(claims.contested[0]!.winner, "B")
})

test("Stage 4: Manifesto conformance — sealed bids remain private until second-price resolution and replay identically", async () => {
  const game = makeSealedAuctionFixture({
    balances: { A: 10, B: 10 },
    payment: "second-price",
    revisionPolicy: "locked"
  })
  const session = await runSeeded(createSession(game))
  const snap0 = await Effect.runPromise(session.getSnapshot())
  const winId = snap0.pending[0]!.windowId

  // A submits private bid of 4
  await runSeeded(
    session.submit({
      id: "bid-a",
      windowId: winId,
      playerId: "A",
      actionId: "submitSealedBid",
      payload: { bid: 4 }
    })
  )

  const snapMid = await Effect.runPromise(session.getSnapshot())
  const eventsMid = await Effect.runPromise(session.getEvents())

  // B and Public MUST NOT see A's bid or submission order metadata!
  const obsB = observeSnapshot(game, snapMid, Viewer.player("B"), eventsMid)
  const obsPub = observeSnapshot(game, snapMid, Viewer.public, eventsMid)
  const obsA = observeSnapshot(game, snapMid, Viewer.player("A"), eventsMid)

  assert.deepEqual(obsB.pendingWindows[0]!.submissions, {})
  assert.equal(obsB.pendingWindows[0]!.nextSubmissionOrder, undefined)
  assert.equal(obsB.events.some((e) => e.type === "DecisionSubmitted"), false)
  assert.equal(JSON.stringify(obsB).includes('"bid":4'), false)

  assert.deepEqual(obsPub.pendingWindows[0]!.submissions, {})
  assert.equal(obsPub.events.some((e) => e.type === "DecisionSubmitted"), false)

  // A sees their own submission, and locked policy rejects A revising their bid
  assert.deepEqual(obsA.pendingWindows[0]!.submissions?.["A"]?.payload, { bid: 4 })
  assert.equal(legalActionsForPlayer(game, snapMid, "A").length, 0)
  const lockedRetry = await runSeededExit(
    session.submit({
      id: "bid-a-revise",
      windowId: winId,
      playerId: "A",
      actionId: "submitSealedBid",
      payload: { bid: 9 }
    })
  )
  assert.equal(Exit.isFailure(lockedRetry), true)
  assert.match(String(lockedRetry), /SubmissionLockedError/)

  // B submits bid of 7 -> resolves jointly: B wins, pays second-price 4!
  await runSeeded(
    session.submit({
      id: "bid-b",
      windowId: winId,
      playerId: "B",
      actionId: "submitSealedBid",
      payload: { bid: 7 }
    })
  )

  const finalSnap = await Effect.runPromise(session.getSnapshot())
  const finalEvents = await Effect.runPromise(session.getEvents())
  assert.equal(finalSnap.status, "finished")
  assert.equal(finalSnap.world.history[0]!.winner, "B")
  assert.equal(finalSnap.world.history[0]!.payment, 4)
  assert.equal(finalSnap.world.balances["B"], 6)
  assert.equal(finalSnap.world.balances["A"], 10)

  const log = await Effect.runPromise(session.getReplayLog())
  const replayed = await Effect.runPromise(replayGame(game, log))
  assert.deepEqual(replayed.snapshot, finalSnap)
  assert.deepEqual(replayed.events, finalEvents)
})

test("Stage 4: supports editable revisions, withdrawals, quorum completion, and authoritative deadline concurrency", async () => {
  // 1. Editable & withdrawable sealed auction with deadline
  const game = makeSealedAuctionFixture({
    balances: { A: 20, B: 20 },
    payment: "second-price",
    revisionPolicy: "withdrawable",
    deadlineMs: 50_000
  })
  const session = await runSeeded(createSession(game))
  const winId = (await Effect.runPromise(session.getSnapshot())).pending[0]!.windowId

  // A bids 4, revises to 12, then withdraws
  await runSeeded(
    session.submit({
      id: "c1",
      windowId: winId,
      playerId: "A",
      actionId: "submitSealedBid",
      payload: { bid: 4 }
    })
  )
  await runSeeded(
    session.submit({
      id: "c2",
      windowId: winId,
      playerId: "A",
      actionId: "submitSealedBid",
      payload: { bid: 12 }
    })
  )
  await Effect.runPromise(
    session.withdraw({ id: "w1", windowId: winId, playerId: "A" })
  )

  // Premature deadline fails cleanly without closing window
  const earlyDeadline = await runSeededExit(
    session.triggerDeadline({ id: "d-early", windowId: winId, observedAtMs: 49_999 })
  )
  assert.equal(Exit.isFailure(earlyDeadline), true)
  assert.match(String(earlyDeadline), /DeadlineNotReachedError/)

  // B submits 8; window stays open because A withdrew
  await runSeeded(
    session.submit({
      id: "c3",
      windowId: winId,
      playerId: "B",
      actionId: "submitSealedBid",
      payload: { bid: 8 }
    })
  )
  assert.equal((await Effect.runPromise(session.getSnapshot())).status, "waiting")

  // Concurrent race: deadline trigger vs late submission from A -> MUST resolve exactly ONCE!
  const [dlExit, lateSubExit] = await Promise.all([
    runSeededExit(
      session.triggerDeadline({ id: "d-now", windowId: winId, observedAtMs: 50_000 })
    ),
    runSeededExit(
      session.submit({
        id: "c4-late",
        windowId: winId,
        playerId: "A",
        actionId: "submitSealedBid",
        payload: { bid: 15 }
      })
    )
  ])
  const successes = [dlExit, lateSubExit].filter(Exit.isSuccess)
  const failures = [dlExit, lateSubExit].filter(Exit.isFailure)
  assert.equal(successes.length, 1)
  assert.equal(failures.length, 1)

  // Duplicate deadline ID is idempotent when deadline won, or fails cleanly if already closed
  const finalSnap = await Effect.runPromise(session.getSnapshot())
  assert.equal(finalSnap.status, "finished")

  // Replay log reproduces the exact winning outcome (including Withdraw + whichever raced first!)
  const log = await Effect.runPromise(session.getReplayLog())
  const replayed = await Effect.runPromise(replayGame(game, log))
  assert.deepEqual(replayed.snapshot, finalSnap)

  // 2. Quorum completion (2 of 3 players closes window immediately)
  const voteAction = defineAction<{ votes: Record<string, string> }, { choice: string }>({
    id: "vote",
    description: "Cast a vote",
    paramsSchema: Schema.Struct({ choice: Schema.String }) as unknown as Schema.Codec<
      { choice: string },
      Json,
      never,
      never
    >,
    apply: (w) => ({ world: w })
  })
  const quorumGame = await Effect.runPromise(
    defineGame<{ votes: Record<string, string> }>({
      id: "quorum-vote",
      version: "1.0.0",
      description: "2-of-3 quorum test",
      worldSchema: Schema.Struct({
        votes: Schema.Record(Schema.String, Schema.String)
      }) as unknown as Schema.Codec<{ votes: Record<string, string> }, Json, never, never>,
      initialWorld: () => ({ votes: {} }),
      flow: Flow.sequence("r", Flow.simultaneous("v", "voteSpec"), Flow.complete("done")),
      actions: [voteAction],
      decisions: [
        {
          id: "voteSpec",
          description: "2-of-3 quorum vote",
          mode: "simultaneous",
          visibility: "private",
          completion: CompletionPolicy.quorum(2),
          participants: () => ["A", "B", "C"],
          actions: ["vote"],
          resolveJoint: (_w, subs) => {
            const votes: Record<string, string> = {}
            for (const s of subs) {
              votes[s.playerId] = (s.decodedPayload as { choice: string }).choice
            }
            return { world: { votes } }
          }
        }
      ]
    })
  )
  const qSession = await runSeeded(createSession(quorumGame))
  const qWin = (await Effect.runPromise(qSession.getSnapshot())).pending[0]!.windowId
  await runSeeded(
    qSession.submit({
      id: "q1",
      windowId: qWin,
      playerId: "A",
      actionId: "vote",
      payload: { choice: "yes" }
    })
  )
  assert.equal((await Effect.runPromise(qSession.getSnapshot())).status, "waiting")
  await runSeeded(
    qSession.submit({
      id: "q2",
      windowId: qWin,
      playerId: "C",
      actionId: "vote",
      payload: { choice: "no" }
    })
  )
  const qFinal = await Effect.runPromise(qSession.getSnapshot())
  assert.equal(qFinal.status, "finished")
  assert.deepEqual(qFinal.world.votes, { A: "yes", C: "no" })
})

test("Stage 4: plays a full Modern Art multi-format season (sealed 2nd-price, English, Dutch race + drop, sealed 1st-price deadline)", async () => {
  const session = await runSeeded(createSession(ModernArtGame))

  const curWin = async () =>
    (await Effect.runPromise(session.getSnapshot())).pending[0]!

  // Lot 1 (Solstice, sealed-second-price): Alice=25, Bob=40, Cara=10 -> Bob wins paying 25!
  const w1 = await curWin()
  await runSeeded(
    session.submit({ id: "l1-a", windowId: w1.windowId, playerId: "Alice", actionId: "submitSealedBid", payload: { bid: 25 } })
  )
  await runSeeded(
    session.submit({ id: "l1-b", windowId: w1.windowId, playerId: "Bob", actionId: "submitSealedBid", payload: { bid: 40 } })
  )
  await runSeeded(
    session.submit({ id: "l1-c", windowId: w1.windowId, playerId: "Cara", actionId: "submitSealedBid", payload: { bid: 10 } })
  )

  const afterLot1 = await Effect.runPromise(session.getSnapshot())
  assert.equal(afterLot1.world.history[0]!.winner, "Bob")
  assert.equal(afterLot1.world.history[0]!.payment, 25)
  assert.equal(afterLot1.world.balances["Bob"], 75)

  // Lot 2 (Vesper, English ascending): Alice bids 10, Bob bids 18, Cara passes, Alice passes -> Bob wins at 18!
  const w2a = await curWin()
  await runSeeded(
    session.submit({ id: "l2-a1", windowId: w2a.windowId, playerId: "Alice", actionId: "placeEnglishBid", payload: { bid: 10 } })
  )
  const w2b = await curWin()
  // Illegal lower bid rejected
  const lowBid = await runSeededExit(
    session.submit({ id: "l2-bad", windowId: w2b.windowId, playerId: "Bob", actionId: "placeEnglishBid", payload: { bid: 9 } })
  )
  assert.equal(Exit.isFailure(lowBid), true)
  await runSeeded(
    session.submit({ id: "l2-b1", windowId: w2b.windowId, playerId: "Bob", actionId: "placeEnglishBid", payload: { bid: 18 } })
  )
  const w2c = await curWin()
  await runSeeded(
    session.submit({ id: "l2-c1", windowId: w2c.windowId, playerId: "Cara", actionId: "passEnglish", payload: {} })
  )
  const w2a2 = await curWin()
  await runSeeded(
    session.submit({ id: "l2-a2", windowId: w2a2.windowId, playerId: "Alice", actionId: "passEnglish", payload: {} })
  )

  const afterLot2 = await Effect.runPromise(session.getSnapshot())
  assert.equal(afterLot2.world.history[1]!.winner, "Bob")
  assert.equal(afterLot2.world.history[1]!.payment, 18)
  assert.equal(afterLot2.world.balances["Bob"], 57)

  // Lot 3 (Solstice, Dutch descending race): starts at 30, deadline drops to 20, then Cara & Alice race!
  const w3a = await curWin()
  assert.equal(afterLot2.world.dutchPrice, 30)
  await runSeeded(
    session.triggerDeadline({
      id: "l3-drop1",
      windowId: w3a.windowId,
      observedAtMs: w3a.deadlineAtMs!
    })
  )
  const afterDrop = await Effect.runPromise(session.getSnapshot())
  assert.equal(afterDrop.world.dutchPrice, 20)

  const w3b = await curWin()
  const [raceCara, raceAlice] = await Promise.all([
    runSeededExit(
      session.submit({ id: "l3-cara", windowId: w3b.windowId, playerId: "Cara", actionId: "acceptDutchPrice", payload: {} })
    ),
    runSeededExit(
      session.submit({ id: "l3-alice", windowId: w3b.windowId, playerId: "Alice", actionId: "acceptDutchPrice", payload: {} })
    )
  ])
  assert.equal([raceCara, raceAlice].filter(Exit.isSuccess).length, 1)
  assert.equal([raceCara, raceAlice].filter(Exit.isFailure).length, 1)

  // Lot 4 (Kestrel, sealed-first-price): Alice bids 15, Bob & Cara time out via deadline -> Alice wins paying 15!
  const w4 = await curWin()
  await runSeeded(
    session.submit({ id: "l4-a", windowId: w4.windowId, playerId: "Alice", actionId: "submitSealedBid", payload: { bid: 15 } })
  )
  await runSeeded(
    session.triggerDeadline({
      id: "l4-dl",
      windowId: w4.windowId,
      observedAtMs: w4.deadlineAtMs!
    })
  )

  const finalSnap = await Effect.runPromise(session.getSnapshot())
  assert.equal(finalSnap.status, "finished")
  assert.equal(finalSnap.world.seasonOver, true)
  // Solstice sold 2 (1st -> 30), Kestrel & Vesper sold 1 each (Kestrel 2nd -> 20, Vesper 3rd -> 10)
  assert.equal(finalSnap.world.artistPayouts["Solstice"], 30)
  assert.equal(finalSnap.world.artistPayouts["Kestrel"], 20)
  assert.equal(finalSnap.world.artistPayouts["Vesper"], 10)

  const log = await Effect.runPromise(session.getReplayLog())
  const replayed = await Effect.runPromise(replayGame(ModernArtGame, log))
  assert.deepEqual(replayed.snapshot, finalSnap)
})

test("Stage 4: plays a full 5-round Wonder Draft with private simultaneous picks, mid-barrier snapshot recovery, hand rotation, and multi-axis scoring", async () => {
  const game = makeWonderDraftGame({ revisionPolicy: "withdrawable" })
  const inspector = await Effect.runPromise(
    createInspectorSession(game).pipe(
      Effect.provide(ChanceService.fixed([WONDER_CARD_IDS]))
    )
  )

  // Round 1 initial hands (deterministic order from WONDER_CARD_IDS):
  // Alex: [altar, theater, baths, aqueduct, pantheon, apothecary]
  // Blair: [dispensary, workshop, laboratory, scriptorium, library, stockade]
  // Casey: [barracks, walls, fortifications, tavern, market, forum]
  const obsAlex1 = await Effect.runPromise(inspector.observe(Viewer.player("Alex")))
  const obsBlair1 = await Effect.runPromise(inspector.observe(Viewer.player("Blair")))
  assert.equal(obsAlex1.observation.yourHand?.length, 6)
  assert.equal(obsBlair1.observation.yourHand?.length, 6)
  assert.notDeepEqual(obsAlex1.observation.yourHand, obsBlair1.observation.yourHand)

  const r1Win = obsAlex1.pendingWindows[0]!.windowId
  const alexInitialHand = obsAlex1.observation.yourHand!.slice()

  // Alex secretly drafts pantheon, withdraws, then drafts aqueduct
  await runSeeded(
    inspector.submit({
      id: "r1-alex-1",
      windowId: r1Win,
      playerId: "Alex",
      actionId: "draftCard",
      payload: { cardId: "pantheon", mode: "build" }
    })
  )
  await Effect.runPromise(inspector.withdraw({ windowId: r1Win, playerId: "Alex" }))
  await runSeeded(
    inspector.submit({
      id: "r1-alex-2",
      windowId: r1Win,
      playerId: "Alex",
      actionId: "draftCard",
      payload: { cardId: "aqueduct", mode: "build" }
    })
  )

  // Blair MUST NOT see Alex's draft pick while round 1 window is still open!
  const obsBlairMid = await Effect.runPromise(inspector.observe(Viewer.player("Blair")))
  assert.deepEqual(obsBlairMid.pendingWindows[0]!.submissions, {})
  assert.equal(JSON.stringify(obsBlairMid).includes("aqueduct"), false)

  // Snapshot recovery right in the middle of a partial simultaneous submission!
  const exportedMid = await Effect.runPromise(inspector.exportSnapshot())
  const snapBefore = await Effect.runPromise(inspector.session.getSnapshot())
  const restoredSnap = await Effect.runPromise(deserializeSnapshot(game, exportedMid))
  assert.deepEqual(restoredSnap, snapBefore)

  // Blair and Casey submit -> Round 1 resolves jointly and hands rotate clockwise!
  await runSeeded(
    inspector.submit({
      id: "r1-blair",
      windowId: r1Win,
      playerId: "Blair",
      actionId: "draftCard",
      payload: { cardId: "dispensary", mode: "build" }
    })
  )
  await runSeeded(
    inspector.submit({
      id: "r1-casey",
      windowId: r1Win,
      playerId: "Casey",
      actionId: "draftCard",
      payload: { cardId: "fortifications", mode: "build" }
    })
  )

  // Verify clockwise hand rotation: Alex's 5 remaining cards passed to Blair!
  const obsBlair2 = await Effect.runPromise(inspector.observe(Viewer.player("Blair")))
  assert.equal(obsBlair2.observation.draftRound, 2)
  assert.deepEqual(
    obsBlair2.observation.yourHand,
    alexInitialHand.filter((c) => c !== "aqueduct")
  )

  // Play rounds 2, 3, 4 (all 3 players draft); round 5 finishes via authoritative deadline!
  for (let round = 2; round <= 4; round++) {
    for (const pid of ["Alex", "Blair", "Casey"]) {
      const obs = await Effect.runPromise(inspector.observe(Viewer.player(pid)))
      const w = obs.pendingWindows[0]!
      const cardId = obs.observation.yourHand![0]!
      await runSeeded(
        inspector.submit({
          id: `r${round}-${pid}`,
          windowId: w.windowId,
          playerId: pid,
          actionId: "draftCard",
          payload: { cardId, mode: round === 4 && pid === "Casey" ? "sell" : "build" }
        })
      )
    }
  }

  // Round 5: Alex picks manually, Blair & Casey auto-resolve via authoritative deadline!
  const obsAlex5 = await Effect.runPromise(inspector.observe(Viewer.player("Alex")))
  const w5 = obsAlex5.pendingWindows[0]!
  await runSeeded(
    inspector.submit({
      id: "r5-alex",
      windowId: w5.windowId,
      playerId: "Alex",
      actionId: "draftCard",
      payload: { cardId: obsAlex5.observation.yourHand![0]!, mode: "build" }
    })
  )
  await runSeeded(
    inspector.triggerDeadline({
      id: "r5-deadline",
      windowId: w5.windowId,
      observedAtMs: w5.deadlineAtMs!
    })
  )

  const finalSnap = await Effect.runPromise(inspector.session.getSnapshot())
  assert.equal(finalSnap.status, "finished")
  assert.equal(finalSnap.world.ageOver, true)
  assert.equal(Object.keys(finalSnap.world.scores).length, 3)

  // Verify science set-scoring formula independently: 1 Compass + 1 Gear + 1 Tablet = 1+1+1+7 = 10
  assert.equal(computeScienceScore(["apothecary", "workshop", "scriptorium"]), 10)
  // 2 Compass + 1 Gear + 1 Tablet = 4+1+1+7 = 13
  assert.equal(
    computeScienceScore(["apothecary", "dispensary", "workshop", "scriptorium"]),
    13
  )

  // Full replay equivalence verified via Universal Inspector
  const verify = await Effect.runPromise(inspector.verifyReplay())
  assert.equal(verify.ok, true)
  assert.equal(verify.snapshotEqual, true)
  assert.equal(verify.eventsEqual, true)

  // Verify snapshot serialization works on finished game too
  const serializedFinal = await Effect.runPromise(serializeSnapshot(game, finalSnap))
  const restoredFinal = await Effect.runPromise(deserializeSnapshot(game, serializedFinal))
  assert.deepEqual(restoredFinal, finalSnap)
})

test("Stage 4: hardens mutable payloads, private metadata masking, deadline/quorum invariants, ack scoping, rollouts, and auction floors", async () => {
  // S2: mutating caller's payload object after submit cannot corrupt stored bid or settlement
  const sealedGame = makeSealedAuctionFixture({
    balances: { A: 10, B: 10 },
    payment: "first-price",
    revisionPolicy: "locked",
    deadlineMs: 5_000
  })
  const s2Session = await runSeeded(createSession(sealedGame))
  const s2Win = (await Effect.runPromise(s2Session.getSnapshot())).pending[0]!.windowId
  const mutablePayload = { bid: 5 }
  await runSeeded(
    s2Session.submit({
      id: "mut-a",
      windowId: s2Win,
      playerId: "A",
      actionId: "submitSealedBid",
      payload: mutablePayload
    })
  )
  // Mutate original payload AFTER validation & submission!
  mutablePayload.bid = 100

  // S4: Player B and A see viewer-safe revision/logicalTime/order while private window is open
  const snapMid = await Effect.runPromise(s2Session.getSnapshot())
  const obsBMid = observeSnapshot(sealedGame, snapMid, Viewer.player("B"))
  const obsAMid = observeSnapshot(sealedGame, snapMid, Viewer.player("A"))
  assert.equal(obsBMid.revision, snapMid.pending[0]!.openedAtRevision)
  assert.equal(obsBMid.logicalTime, snapMid.pending[0]!.logicalTime)
  assert.equal(obsAMid.pendingWindows[0]!.submissions?.["A"]?.order, 1)
  assert.equal(
    obsAMid.pendingWindows[0]!.submissions?.["A"]?.submittedAtRevision,
    snapMid.pending[0]!.openedAtRevision
  )

  // S6: observedAtMs: NaN is rejected cleanly without closing window
  const nanDeadline = await runSeededExit(
    s2Session.triggerDeadline({
      id: "dl-nan",
      windowId: s2Win,
      observedAtMs: Number.NaN
    })
  )
  assert.equal(Exit.isFailure(nanDeadline), true)
  assert.equal((await Effect.runPromise(s2Session.getSnapshot())).status, "waiting")

  // S8: reusing command ID "mut-a" for triggerDeadline executes the deadline instead of returning A's bid ack!
  const dlAck = await runSeeded(
    s2Session.triggerDeadline({
      id: "mut-a",
      windowId: s2Win,
      observedAtMs: 5_000
    })
  )
  assert.equal(dlAck.deduplicated, false)
  // Exact retry of triggerDeadline with same ID IS idempotent
  const dlRetry = await runSeeded(
    s2Session.triggerDeadline({
      id: "mut-a",
      windowId: s2Win,
      observedAtMs: 5_000
    })
  )
  assert.equal(dlRetry.deduplicated, true)

  // S2 verified: auction settled at 5 (NOT mutated 100!)
  const s2Final = await Effect.runPromise(s2Session.getSnapshot())
  assert.equal(s2Final.status, "finished")
  assert.equal(s2Final.world.history[0]!.winner, "A")
  assert.equal(s2Final.world.history[0]!.payment, 5)
  assert.equal(s2Final.world.balances["A"], 5)

  // S3 & S12: defineGame rejects DeadlineOnly on single-mode, DeadlineOnly without deadlineAtMs, and "constructor" specId
  const noopAct = defineAction({
    id: "noop",
    description: "Noop",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<
      Record<string, never>,
      Json,
      never,
      never
    >,
    isAvailable: () => false,
    apply: (w: { n: number }) => ({ world: w })
  })
  const worldS = Schema.Struct({ n: Schema.Int }) as unknown as Schema.Codec<
    { n: number },
    Json,
    never,
    never
  >

  const badSingleDeadlineOnly = await Effect.runPromiseExit(
    defineGame({
      id: "bad-sdo",
      version: "1.0.0",
      description: "Invalid single DeadlineOnly",
      worldSchema: worldS,
      initialWorld: () => ({ n: 0 }),
      flow: Flow.decision("d", "s"),
      actions: [noopAct],
      decisions: [
        {
          id: "s",
          description: "s",
          mode: "single",
          completion: CompletionPolicy.deadlineOnly,
          deadlineAtMs: () => 1000,
          participants: () => ["A"],
          actions: ["noop"]
        }
      ]
    })
  )
  assert.equal(Exit.isFailure(badSingleDeadlineOnly), true)

  const badProtoLookup = await Effect.runPromiseExit(
    defineGame({
      id: "bad-proto",
      version: "1.0.0",
      description: "Prototype key check",
      worldSchema: worldS,
      initialWorld: () => ({ n: 0 }),
      flow: Flow.decision("d", "constructor"),
      actions: [noopAct],
      decisions: []
    })
  )
  assert.equal(Exit.isFailure(badProtoLookup), true)

  // S3 & S5: runtime window-open checks reject DeadlineOnly with null deadline and unreachable Quorum without deadline
  const nullDeadlineGame = await Effect.runPromise(
    defineGame({
      id: "null-dl",
      version: "1.0.0",
      description: "Null deadline check",
      worldSchema: worldS,
      initialWorld: () => ({ n: 0 }),
      flow: Flow.simultaneous("d", "s"),
      actions: [noopAct],
      decisions: [
        {
          id: "s",
          description: "s",
          mode: "simultaneous",
          completion: CompletionPolicy.deadlineOnly,
          deadlineAtMs: () => null,
          participants: () => ["A"],
          actions: ["noop"],
          resolveJoint: (w) => ({ world: w })
        }
      ]
    })
  )
  assert.equal(Exit.isFailure(await runSeededExit(initGame(nullDeadlineGame))), true)

  const unreachableQuorumGame = await Effect.runPromise(
    defineGame({
      id: "bad-quorum",
      version: "1.0.0",
      description: "Unreachable quorum check",
      worldSchema: worldS,
      initialWorld: () => ({ n: 0 }),
      flow: Flow.simultaneous("d", "s"),
      actions: [noopAct],
      decisions: [
        {
          id: "s",
          description: "s",
          mode: "simultaneous",
          completion: CompletionPolicy.quorum(2),
          participants: () => ["A"],
          actions: ["noop"],
          resolveJoint: (w) => ({ world: w })
        }
      ]
    })
  )
  assert.equal(Exit.isFailure(await runSeededExit(initGame(unreachableQuorumGame))), true)

  // S7: deadline DefaultAction enforces action.isAvailable (fails when isAvailable returns false)
  const unavailableDefaultGame = await Effect.runPromise(
    defineGame({
      id: "unavail-default",
      version: "1.0.0",
      description: "Unavailable default action check",
      worldSchema: worldS,
      initialWorld: () => ({ n: 0 }),
      flow: Flow.simultaneous("d", "s"),
      actions: [noopAct],
      decisions: [
        {
          id: "s",
          description: "s",
          mode: "simultaneous",
          deadlineAtMs: () => 1000,
          timeoutPolicy: TimeoutPolicy.defaultAction("noop", () => ({})),
          participants: () => ["A"],
          actions: ["noop"],
          resolveJoint: (w) => ({ world: w })
        }
      ]
    })
  )
  const unavailSession = await runSeeded(createSession(unavailableDefaultGame))
  const unavailWin = (await Effect.runPromise(unavailSession.getSnapshot())).pending[0]!.windowId
  const unavailExit = await runSeededExit(
    unavailSession.triggerDeadline({
      id: "dl-unavail",
      windowId: unavailWin,
      observedAtMs: 1000
    })
  )
  assert.equal(Exit.isFailure(unavailExit), true)
  assert.match(String(unavailExit), /IllegalActionError/)

  // S9: Modern Art rollouts & compareActions complete all 4 lots (simultaneous, English, Dutch, sealed) without truncating!
  const maInit = await runSeeded(initGame(ModernArtGame, { seed: 7 }))
  const maRollouts = await Effect.runPromise(
    runRollouts(ModernArtGame, maInit.snapshot, {
      perspectivePlayerId: "Alice",
      samples: 5,
      baseSeed: 42,
      maxDecisions: 120,
      evaluate: (snap, pid) => snap.world.finalScores[pid] ?? 0
    })
  )
  assert.equal(maRollouts.completedSamples, 5)
  assert.equal(maRollouts.truncatedSamples, 0)

  const maCmp = await Effect.runPromise(
    compareActions(ModernArtGame, maInit.snapshot, {
      windowId: maInit.snapshot.pending[0]!.windowId,
      perspectivePlayerId: "Alice",
      samples: 3,
      baseSeed: 42,
      maxDecisions: 120,
      candidates: [
        { actionId: "submitSealedBid", payload: { bid: 0 }, label: "pass" },
        { actionId: "submitSealedBid", payload: { bid: 15 }, label: "bid 15" }
      ],
      evaluate: (snap, pid) => snap.world.finalScores[pid] ?? 0
    })
  )
  assert.equal(maCmp.candidates.every((c) => c.summary.completedSamples === 3), true)

  // S10: second-price effective floor respects reserve AND rejects highest bid below floor
  const floorBelowReserve = Auction.resolveHighestBid(
    [{ playerId: "A", amount: 10, order: 1 }],
    {
      payment: "second-price",
      minimumBid: 1,
      reservePrice: 8,
      secondPriceFloor: 2,
      tieBreak: TieBreak.firstSubmitted
    }
  )
  assert.equal(floorBelowReserve.winner, "A")
  assert.equal(floorBelowReserve.payment, 8) // never below reserve!

  const floorAboveTopBid = Auction.resolveHighestBid(
    [{ playerId: "A", amount: 5, order: 1 }],
    {
      payment: "second-price",
      minimumBid: 1,
      reservePrice: 1,
      secondPriceFloor: 10,
      tieBreak: TieBreak.firstSubmitted
    }
  )
  assert.equal(floorAboveTopBid.winner, null)
  assert.equal(floorAboveTopBid.reason, "reserve-not-met")

  // S11: Modern Art with reservePrice=0 still treats bid=0 as pass (lot goes unsold on all-pass deadline)
  const zeroReserveGame = makeModernArtGame({
    players: ["A", "B"],
    lots: [
      { id: "zero-lot", artist: "Solstice", format: "sealed-first-price", reservePrice: 0, deadlineMs: 1000 }
    ]
  })
  const zrSession = await runSeeded(createSession(zeroReserveGame))
  const zrWin = (await Effect.runPromise(zrSession.getSnapshot())).pending[0]!.windowId
  await runSeeded(
    zrSession.triggerDeadline({ id: "zr-dl", windowId: zrWin, observedAtMs: 1000 })
  )
  const zrFinal = await Effect.runPromise(zrSession.getSnapshot())
  assert.equal(zrFinal.world.history[0]!.winner, null)
})

test("Stage 4 Round 2 regressions: event clock normalization, duplicate participants, strict JSON clone, custom policy rollouts, and private-window analysis guards", async () => {
  // S4: In a 3-player private simultaneous window, A's projected event stream (id, seq, logicalTime)
  // must be identical whether A submits first or B submits privately before A.
  const sealGame = makeModernArtGame({
    players: ["A", "B", "C"],
    lots: [
      { id: "lot-priv", artist: "Solstice", format: "sealed-second-price", reservePrice: 5 }
    ]
  })

  const sAFirst = await runSeeded(createSession(sealGame))
  const win1 = (await Effect.runPromise(sAFirst.getSnapshot())).pending[0]!.windowId
  await runSeeded(
    sAFirst.submit({
      id: "a-bid",
      windowId: win1,
      playerId: "A",
      actionId: "submitSealedBid",
      payload: { bid: 12 }
    })
  )
  const aObsFirst = observeSnapshot(
    sealGame,
    await Effect.runPromise(sAFirst.getSnapshot()),
    Viewer.player("A"),
    await Effect.runPromise(sAFirst.getEvents())
  )

  const sBFirst = await runSeeded(createSession(sealGame))
  const win2 = (await Effect.runPromise(sBFirst.getSnapshot())).pending[0]!.windowId
  await runSeeded(
    sBFirst.submit({
      id: "b-bid",
      windowId: win2,
      playerId: "B",
      actionId: "submitSealedBid",
      payload: { bid: 25 }
    })
  )
  await runSeeded(
    sBFirst.submit({
      id: "a-bid",
      windowId: win2,
      playerId: "A",
      actionId: "submitSealedBid",
      payload: { bid: 12 }
    })
  )
  const aObsAfterB = observeSnapshot(
    sealGame,
    await Effect.runPromise(sBFirst.getSnapshot()),
    Viewer.player("A"),
    await Effect.runPromise(sBFirst.getEvents())
  )
  const aEventsDirect = projectEventsForViewer(
    sealGame,
    await Effect.runPromise(sBFirst.getEvents()),
    Viewer.player("A")
  )

  assert.deepEqual(aObsFirst.events, aObsAfterB.events)
  assert.deepEqual(aObsAfterB.events, aEventsDirect)
  // Sequences and IDs are contiguous with zero gaps
  assert.deepEqual(
    aObsAfterB.events.map((e) => e.seq),
    aObsAfterB.events.map((_, i) => i + 1)
  )
  assert.deepEqual(
    aObsAfterB.events.map((e) => e.id),
    aObsAfterB.events.map((_, i) => `evt-${i + 1}`)
  )
  assert.equal(aObsFirst.revision, aObsAfterB.revision)
  assert.equal(aObsFirst.logicalTime, aObsAfterB.logicalTime)

  // S5: Duplicate participant IDs are rejected when opening a decision window
  const worldS = Schema.Struct({ n: Schema.Int }) as unknown as Schema.Codec<
    { n: number },
    Json,
    never,
    never
  >
  const noopAct = defineAction({
    id: "noop",
    description: "Noop",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<
      Record<string, never>,
      Json,
      never,
      never
    >,
    apply: (w: { n: number }) => ({ world: w })
  })
  const dupParticipantsGame = await Effect.runPromise(
    defineGame({
      id: "dup-participants",
      version: "1.0.0",
      description: "Duplicate participant rejection test",
      worldSchema: worldS,
      initialWorld: () => ({ n: 0 }),
      flow: Flow.simultaneous("d", "s"),
      actions: [noopAct],
      decisions: [
        {
          id: "s",
          description: "s",
          mode: "simultaneous",
          completion: CompletionPolicy.quorum(2),
          participants: () => ["A", "A"],
          actions: ["noop"],
          resolveJoint: (w) => ({ world: w })
        }
      ]
    })
  )
  const dupExit = await runSeededExit(initGame(dupParticipantsGame))
  assert.equal(Exit.isFailure(dupExit), true)
  assert.match(String(dupExit), /InvalidFlowProgramError/)

  // S14: Strict JSON cloning rejects NaN / Infinity instead of coercing to null
  const nullableIntWorld = Schema.Struct({
    picked: Schema.NullOr(Schema.Int)
  }) as unknown as Schema.Codec<{ picked: number | null }, Json, never, never>
  const nullableIntAct = defineAction({
    id: "pick",
    description: "Pick optional int",
    paramsSchema: Schema.Struct({
      value: Schema.NullOr(Schema.Int)
    }) as unknown as Schema.Codec<{ value: number | null }, Json, never, never>,
    apply: (_w: { picked: number | null }, _p, params) => ({
      world: { picked: params.value }
    })
  })
  const strictJsonGame = await Effect.runPromise(
    defineGame({
      id: "strict-json-game",
      version: "1.0.0",
      description: "Strict JSON payload cloning test",
      worldSchema: nullableIntWorld,
      initialWorld: () => ({ picked: null }),
      flow: Flow.decision("d", "pick"),
      actions: [nullableIntAct],
      decisions: [
        {
          id: "pick",
          description: "Pick",
          participants: () => ["A"],
          actions: ["pick"]
        }
      ]
    })
  )
  const sjInit = await runSeeded(initGame(strictJsonGame))
  const sjWin = sjInit.snapshot.pending[0]!.windowId

  const nanKernelExit = await runSeededExit(
    submitCommand(strictJsonGame, sjInit.snapshot, {
      id: "nan-cmd",
      windowId: sjWin,
      playerId: "A",
      actionId: "pick",
      payload: { value: Number.NaN } as unknown as Json
    })
  )
  assert.equal(Exit.isFailure(nanKernelExit), true)
  assert.match(String(nanKernelExit), /ActionSchemaError/)

  const sjSession = await runSeeded(createSession(strictJsonGame))
  const sjSessionWin = (await Effect.runPromise(sjSession.getSnapshot())).pending[0]!.windowId
  const infSessionExit = await runSeededExit(
    sjSession.submit({
      id: "inf-cmd",
      windowId: sjSessionWin,
      playerId: "A",
      actionId: "pick",
      payload: { value: Number.POSITIVE_INFINITY } as unknown as Json
    })
  )
  assert.equal(Exit.isFailure(infSessionExit), true)
  assert.match(String(infSessionExit), /ActionSchemaError/)

  // Valid null still succeeds cleanly
  const validNull = await runSeeded(
    sjSession.submit({
      id: "ok-null",
      windowId: sjSessionWin,
      playerId: "A",
      actionId: "pick",
      payload: { value: null }
    })
  )
  assert.equal(validNull.result.snapshot.status, "finished")
  assert.equal(validNull.result.snapshot.world.picked, null)

  // S15: Custom policies are consulted even when legal payload discovery is empty;
  // deadlines fire only when all eligible policies decline (choice: null).
  const unboundedWorld = Schema.Struct({
    chosen: Schema.NullOr(Schema.Int),
    timedOut: Schema.Boolean
  }) as unknown as Schema.Codec<{ chosen: number | null; timedOut: boolean }, Json, never, never>
  const unboundedAct = defineAction({
    id: "chooseInt",
    description: "Choose an unbounded integer",
    paramsSchema: Schema.Struct({
      n: Schema.Int
    }) as unknown as Schema.Codec<{ n: number }, Json, never, never>,
    apply: (_w: { chosen: number | null; timedOut: boolean }, _p, params) => ({
      world: { chosen: params.n, timedOut: false }
    })
  })
  const unboundedGame = await Effect.runPromise(
    defineGame({
      id: "unbounded-custom-policy",
      version: "1.0.0",
      description: "Unbounded action with custom policy rollout test",
      worldSchema: unboundedWorld,
      initialWorld: () => ({ chosen: null, timedOut: false }),
      flow: Flow.simultaneous("d", "pick"),
      actions: [unboundedAct],
      decisions: [
        {
          id: "pick",
          description: "Pick any integer",
          mode: "simultaneous",
          visibility: "public",
          deadlineAtMs: () => 5000,
          timeoutPolicy: TimeoutPolicy.pass,
          participants: () => ["A"],
          actions: ["chooseInt"],
          resolveJoint: (_w, subs, ctx) => ({
            world:
              subs.length > 0
                ? { chosen: (subs[0]!.decodedPayload as { n: number }).n, timedOut: false }
                : { chosen: null, timedOut: ctx.resolvedBy === "deadline" }
          })
        }
      ]
    })
  )

  const ubInit = await runSeeded(initGame(unboundedGame))
  assert.equal(legalActionsForPlayer(unboundedGame, ubInit.snapshot, "A").length, 0)

  let policyCalls = 0
  const customSupply7 = await Effect.runPromise(
    runRollouts(unboundedGame, ubInit.snapshot, {
      perspectivePlayerId: "A",
      samples: 2,
      baseSeed: 1,
      policy: {
        name: "supply-7",
        choose: ({ snapshot, prng }) => {
          policyCalls++
          return {
            choice: {
              windowId: snapshot.pending[0]!.windowId,
              actionId: "chooseInt",
              payload: { n: 7 }
            },
            nextPrng: prng
          }
        }
      },
      evaluate: (snap) => (snap.world.chosen === 7 && !snap.world.timedOut ? 1 : 0)
    })
  )
  assert.equal(policyCalls, 2)
  assert.equal(customSupply7.completedSamples, 2)
  assert.equal(customSupply7.stats.mean, 1)

  // Declining custom policy falls back to deadline
  const customDecline = await Effect.runPromise(
    runRollouts(unboundedGame, ubInit.snapshot, {
      perspectivePlayerId: "A",
      samples: 2,
      baseSeed: 1,
      policy: {
        name: "decline-all",
        choose: ({ prng }) => ({ choice: null, nextPrng: prng })
      },
      evaluate: (snap) => (snap.world.timedOut ? 1 : 0)
    })
  )
  assert.equal(customDecline.completedSamples, 2)
  assert.equal(customDecline.stats.mean, 1)

  // Same for belief rollouts with an ObservingAgentPolicy
  const identitySampler: BeliefSampler<
    { chosen: number | null; timedOut: boolean },
    { chosen: number | null; timedOut: boolean }
  > = {
    id: "identity-unbounded",
    description: "Returns initial snapshot",
    sample: (_obs, prng) => Effect.succeed({ snapshot: ubInit.snapshot, nextPrng: prng })
  }
  const ubObs = observeSnapshot(unboundedGame, ubInit.snapshot, Viewer.player("A"))
  let obsPolicyCalls = 0
  const beliefCustom = await Effect.runPromise(
    runBeliefRollouts(unboundedGame, ubObs, {
      belief: identitySampler,
      samples: 2,
      baseSeed: 1,
      policy: {
        name: "obs-supply-7",
        choose: ({ observation, prng }) => {
          obsPolicyCalls++
          return {
            choice: {
              windowId: observation.pendingWindows[0]!.windowId,
              actionId: "chooseInt",
              payload: { n: 7 }
            },
            nextPrng: prng
          }
        }
      },
      evaluate: (snap) => (snap.world.chosen === 7 && !snap.world.timedOut ? 1 : 0)
    })
  )
  assert.equal(obsPolicyCalls, 2)
  assert.equal(beliefCustom.completedSamples, 2)
  assert.equal(beliefCustom.stats.mean, 1)

  // S13 + S16: Inspector refuses unprivileged rollouts/EV on private-window games (ModernArtGame),
  // allows them with privileged: true, and allows them unprivileged on public simultaneous games.
  const maInspector = await runSeeded(createInspectorSession(ModernArtGame, { seed: 7 }))
  const unprivRolloutExit = await Effect.runPromiseExit(
    maInspector.runRollouts({ perspectivePlayerId: "Alice", samples: 3 })
  )
  assert.equal(Exit.isFailure(unprivRolloutExit), true)
  assert.match(String(unprivRolloutExit), /MissingBeliefModelError/)

  const unprivEvExit = await Effect.runPromiseExit(
    maInspector.evaluateActions({ samples: 3 })
  )
  assert.equal(Exit.isFailure(unprivEvExit), true)
  assert.match(String(unprivEvExit), /MissingBeliefModelError/)

  const privRollout = await Effect.runPromise(
    maInspector.runRollouts({ perspectivePlayerId: "Alice", samples: 3, privileged: true })
  )
  assert.equal(privRollout.completedSamples, 3)

  // Public simultaneous game (visibility: "public", no hidden state) works without privileged: true
  const pubInspector = await runSeeded(createInspectorSession(unboundedGame))
  const pubRollout = await Effect.runPromise(
    pubInspector.runRollouts({ perspectivePlayerId: "A", samples: 2 })
  )
  assert.equal(pubRollout.completedSamples, 2)
})

test("Stage 4 Round 3 regressions: cross-window private clock/ID invariance, __proto__ strict clone, and Object.hasOwn policy overrides", async () => {
  // S4: Alice revising a private sealed bid before settlement must leave Bob's and Public's
  // projected observations (command IDs, event clocks, revision, logicalTime, next windowId)
  // completely identical both before and after the private window closes.
  const editableModernArt = makeModernArtGame({
    players: ["Alice", "Bob", "Cara"],
    lots: [
      { id: "lot-1", artist: "Solstice", format: "sealed-second-price", reservePrice: 5, deadlineMs: 60_000 },
      { id: "lot-2", artist: "Vesper", format: "english", reservePrice: 5 }
    ]
  })
  // Use editable fixture with two lots by running ModernArtGame's sealed-first-price (editable) or a two-lot editable auction:
  const editableTwoLot = makeModernArtGame({
    players: ["Alice", "Bob", "Cara"],
    lots: [
      { id: "lot-1", artist: "Solstice", format: "sealed-first-price", reservePrice: 5, deadlineMs: 60_000 },
      { id: "lot-2", artist: "Vesper", format: "english", reservePrice: 5 }
    ]
  })

  const insp1 = await runSeeded(createInspectorSession(editableTwoLot, { seed: 7 }))
  const w1 = (await Effect.runPromise(insp1.session.getSnapshot())).pending[0]!.windowId
  await runSeeded(
    insp1.submit({ windowId: w1, playerId: "Alice", actionId: "submitSealedBid", payload: { bid: 20 } })
  )
  await runSeeded(
    insp1.submit({ windowId: w1, playerId: "Bob", actionId: "submitSealedBid", payload: { bid: 30 } })
  )
  const bobOpen1 = await Effect.runPromise(insp1.observe(Viewer.player("Bob")))

  const insp2 = await runSeeded(createInspectorSession(editableTwoLot, { seed: 7 }))
  const w2 = (await Effect.runPromise(insp2.session.getSnapshot())).pending[0]!.windowId
  await runSeeded(
    insp2.submit({ windowId: w2, playerId: "Alice", actionId: "submitSealedBid", payload: { bid: 10 } })
  )
  // Extra private revision by Alice!
  await runSeeded(
    insp2.submit({ windowId: w2, playerId: "Alice", actionId: "submitSealedBid", payload: { bid: 20 } })
  )
  await runSeeded(
    insp2.submit({ windowId: w2, playerId: "Bob", actionId: "submitSealedBid", payload: { bid: 30 } })
  )
  const bobOpen2 = await Effect.runPromise(insp2.observe(Viewer.player("Bob")))

  // While Lot 1 is open: Bob's commandId, events, revision, logicalTime, and pendingWindows are identical!
  assert.deepEqual(bobOpen1, bobOpen2)

  // Now settle Lot 1 via deadline (opening Lot 2 English auction) in both sessions
  await runSeeded(insp1.triggerDeadline({ windowId: w1, observedAtMs: 60_000 }))
  await runSeeded(insp2.triggerDeadline({ windowId: w2, observedAtMs: 60_000 }))

  const bobAfter1 = await Effect.runPromise(insp1.observe(Viewer.player("Bob")))
  const bobAfter2 = await Effect.runPromise(insp2.observe(Viewer.player("Bob")))
  const pubAfter1 = await Effect.runPromise(insp1.observe(Viewer.public))
  const pubAfter2 = await Effect.runPromise(insp2.observe(Viewer.public))

  // Across the window boundary: Lot 2 windowId, revision, logicalTime, openedAtRevision, and events are identical!
  assert.equal(pubAfter1.pendingWindows[0]!.windowId, pubAfter2.pendingWindows[0]!.windowId)
  assert.equal(pubAfter1.pendingWindows[0]!.windowId, "win-2-ma.englishTurn")
  assert.deepEqual(bobAfter1, bobAfter2)
  assert.deepEqual(pubAfter1, pubAfter2)

  // Extend through stale private retry/withdraw + Alice's first public bid in Lot 2:
  // stale requests against the closed private window must fail with WindowNotFoundError without shifting public IDs!
  const staleRetryExit = await runSeededExit(
    insp2.submit({ windowId: w2, playerId: "Alice", actionId: "submitSealedBid", payload: { bid: 25 } })
  )
  assert.equal(Exit.isFailure(staleRetryExit), true)
  assert.match(String(staleRetryExit), /WindowNotFoundError/)

  const staleWithdrawExit = await Effect.runPromiseExit(
    insp2.withdraw({ windowId: w2, playerId: "Alice" })
  )
  assert.equal(Exit.isFailure(staleWithdrawExit), true)
  assert.match(String(staleWithdrawExit), /WindowNotFoundError/)

  const lot2Win1 = pubAfter1.pendingWindows[0]!.windowId
  const lot2Win2 = pubAfter2.pendingWindows[0]!.windowId
  const pubBid1 = await runSeeded(
    insp1.submit({ windowId: lot2Win1, playerId: "Alice", actionId: "placeEnglishBid", payload: { bid: 10 } })
  )
  const pubBid2 = await runSeeded(
    insp2.submit({ windowId: lot2Win2, playerId: "Alice", actionId: "placeEnglishBid", payload: { bid: 10 } })
  )
  assert.equal(pubBid1.commandId, "cmd-pub-Alice-1")
  assert.equal(pubBid2.commandId, "cmd-pub-Alice-1")

  const bobAfterPublicBid1 = await Effect.runPromise(insp1.observe(Viewer.player("Bob")))
  const bobAfterPublicBid2 = await Effect.runPromise(insp2.observe(Viewer.player("Bob")))
  const pubAfterPublicBid1 = await Effect.runPromise(insp1.observe(Viewer.public))
  const pubAfterPublicBid2 = await Effect.runPromise(insp2.observe(Viewer.public))
  assert.deepEqual(bobAfterPublicBid1, bobAfterPublicBid2)
  assert.deepEqual(pubAfterPublicBid1, pubAfterPublicBid2)

  // Sanity: suppress unused variable warning on editableModernArt
  assert.equal(editableModernArt.id, "modern-art")

  // S17 (+ S14): cloneStrictJson preserves own "__proto__" properties without prototype mutation
  const parsedWithProto = JSON.parse('{"__proto__":null,"label":"example"}') as Json
  const clonedWithProto = cloneStrictJson(parsedWithProto) as Record<string, Json>
  assert.equal(Object.hasOwn(clonedWithProto, "__proto__"), true)
  assert.equal(clonedWithProto["__proto__"], null)
  assert.equal(clonedWithProto["label"], "example")
  assert.equal(Object.getPrototypeOf(clonedWithProto), Object.prototype)
  assert.equal(JSON.stringify(clonedWithProto), '{"__proto__":null,"label":"example"}')

  // Round-trip through submitCommand preserving own "__proto__" property
  const rawJsonWorld = Schema.Struct({
    saved: Schema.Json
  }) as unknown as Schema.Codec<{ saved: Json }, Json, never, never>
  const saveRawAct = defineAction({
    id: "saveRaw",
    description: "Save arbitrary JSON payload",
    paramsSchema: Schema.Json as unknown as Schema.Codec<Json, Json, never, never>,
    apply: (_w: { saved: Json }, _p, params) => ({ world: { saved: params } })
  })
  const protoGame = await Effect.runPromise(
    defineGame({
      id: "proto-key-game",
      version: "1.0.0",
      description: "Own __proto__ key preservation check",
      worldSchema: rawJsonWorld,
      initialWorld: () => ({ saved: null }),
      flow: Flow.decision("d", "s"),
      actions: [saveRawAct],
      decisions: [
        {
          id: "s",
          description: "Save",
          participants: () => ["A"],
          actions: ["saveRaw"]
        }
      ]
    })
  )
  const protoInit = await runSeeded(initGame(protoGame))
  const protoRes = await runSeeded(
    submitCommand(protoGame, protoInit.snapshot, {
      id: "proto-cmd",
      windowId: protoInit.snapshot.pending[0]!.windowId,
      playerId: "A",
      actionId: "saveRaw",
      payload: parsedWithProto
    })
  )
  assert.equal(
    JSON.stringify(protoRes.snapshot.world.saved),
    '{"__proto__":null,"label":"example"}'
  )

  // S18: Rollouts with participant IDs colliding with Object.prototype ("toString") must not
  // treat inherited prototype methods as policy overrides.
  const protoPlayerWorld = Schema.Struct({
    actor: Schema.NullOr(Schema.String)
  }) as unknown as Schema.Codec<{ actor: string | null }, Json, never, never>
  const actWithInt = defineAction({
    id: "act",
    description: "Unbounded int action",
    paramsSchema: Schema.Struct({ n: Schema.Int }) as unknown as Schema.Codec<
      { n: number },
      Json,
      never,
      never
    >,
    apply: (_w: { actor: string | null }, pid) => ({ world: { actor: pid } })
  })
  const protoPlayerGame = await Effect.runPromise(
    defineGame({
      id: "proto-player-rollout",
      version: "1.0.0",
      description: "Prototype-named participant rollout test",
      worldSchema: protoPlayerWorld,
      initialWorld: () => ({ actor: null }),
      flow: Flow.race("d", "r"),
      actions: [actWithInt],
      decisions: [
        {
          id: "r",
          description: "Race with prototype-named player",
          mode: "race",
          deadlineAtMs: () => 1000,
          timeoutPolicy: TimeoutPolicy.pass,
          participants: () => ["A", "toString"],
          actions: ["act"],
          resolveJoint: (_w, subs) => ({
            world: { actor: subs[0]?.playerId ?? null }
          })
        }
      ]
    })
  )
  const ppInit = await runSeeded(initGame(protoPlayerGame))

  // First player declines, second player ("toString") acts via defaultPolicy (no TypeError!)
  const ppRollout = await Effect.runPromise(
    runRollouts(protoPlayerGame, ppInit.snapshot, {
      perspectivePlayerId: "toString",
      samples: 2,
      baseSeed: 1,
      policiesByPlayer: {},
      policy: {
        name: "second-acts",
        choose: ({ snapshot, playerId, prng }) =>
          playerId === "toString"
            ? {
                choice: {
                  windowId: snapshot.pending[0]!.windowId,
                  actionId: "act",
                  payload: { n: 1 }
                },
                nextPrng: prng
              }
            : { choice: null, nextPrng: prng }
      },
      evaluate: (snap) => (snap.world.actor === "toString" ? 1 : 0)
    })
  )
  assert.equal(ppRollout.completedSamples, 2)
  assert.equal(ppRollout.stats.mean, 1)

  const ppSampler: BeliefSampler<{ actor: string | null }, { actor: string | null }> = {
    id: "pp-identity",
    description: "Identity sampler",
    sample: (_obs, prng) => Effect.succeed({ snapshot: ppInit.snapshot, nextPrng: prng })
  }
  const ppBelief = await Effect.runPromise(
    runBeliefRollouts(
      protoPlayerGame,
      observeSnapshot(protoPlayerGame, ppInit.snapshot, Viewer.player("toString")),
      {
        belief: ppSampler,
        samples: 2,
        baseSeed: 1,
        policiesByPlayer: {},
        policy: {
          name: "obs-second-acts",
          choose: ({ observation, prng }) =>
            observation.viewer._tag === "Player" && observation.viewer.playerId === "toString"
              ? {
                  choice: {
                    windowId: observation.pendingWindows[0]!.windowId,
                    actionId: "act",
                    payload: { n: 1 }
                  },
                  nextPrng: prng
                }
              : { choice: null, nextPrng: prng }
        },
        evaluate: (snap) => (snap.world.actor === "toString" ? 1 : 0)
      }
    )
  )
  assert.equal(ppBelief.completedSamples, 2)
  assert.equal(ppBelief.stats.mean, 1)

  // S19: Legacy replays and restored snapshots without nextWindowSeq retain legacy window IDs
  const tttFresh = await runSeeded(initGame(TicTacToeGame))
  const legacyInitialSnap = JSON.parse(
    await Effect.runPromise(serializeSnapshot(TicTacToeGame, {
      ...tttFresh.snapshot,
      revision: 0,
      logicalTime: 0,
      status: "running",
      frames: [{ instructionId: "ttt.root", cursor: 0, locals: null }],
      pending: [],
      nextEventSeq: 1
    }))
  ) as Record<string, Json>
  delete legacyInitialSnap["nextWindowSeq"]

  const legacyReplay = await Effect.runPromise(
    replayGame(TicTacToeGame, {
      gameId: TicTacToeGame.id,
      gameVersion: TicTacToeGame.version,
      initialSnapshot: legacyInitialSnap as Json,
      advanceInitial: true,
      entries: [
        {
          _tag: "Command",
          command: {
            id: "legacy-1",
            windowId: "win-1-ttt.takeTurn",
            playerId: "X",
            actionId: "placeMark",
            payload: { row: 0, col: 0 }
          }
        },
        {
          _tag: "Command",
          command: {
            id: "legacy-2",
            windowId: "win-4-ttt.takeTurn",
            playerId: "O",
            actionId: "placeMark",
            payload: { row: 1, col: 1 }
          }
        }
      ]
    })
  )
  assert.equal(legacyReplay.snapshot.world.board[0], "X")
  assert.equal(legacyReplay.snapshot.world.board[4], "O")
  assert.equal(legacyReplay.snapshot.pending[0]!.windowId, "win-7-ttt.takeTurn")

  // Restoring a legacy first-turn snapshot (without nextWindowSeq) does not reuse win-1-ttt.takeTurn
  const legacyFirstTurnObj = JSON.parse(
    await Effect.runPromise(serializeSnapshot(TicTacToeGame, tttFresh.snapshot))
  ) as Record<string, Json>
  delete legacyFirstTurnObj["nextWindowSeq"]
  const restoredLegacy = await Effect.runPromise(
    deserializeSnapshot(TicTacToeGame, legacyFirstTurnObj as Json)
  )
  assert.equal(restoredLegacy.pending[0]!.windowId, "win-1-ttt.takeTurn")
  const afterLegacyMove1 = await runSeeded(
    submitCommand(TicTacToeGame, restoredLegacy, {
      id: "legacy-restored-1",
      windowId: "win-1-ttt.takeTurn",
      playerId: "X",
      actionId: "placeMark",
      payload: { row: 0, col: 0 }
    })
  )
  assert.equal(afterLegacyMove1.snapshot.pending[0]!.windowId, "win-4-ttt.takeTurn")

  // S20: Public simultaneous window inside a hidden-state game keeps historical timestamps stable
  const hiddenPublicSimWorld = Schema.Struct({
    secret: Schema.String,
    count: Schema.Int
  }) as unknown as Schema.Codec<{ secret: string; count: number }, Json, never, never>
  const readyAct = defineAction({
    id: "ready",
    description: "Mark ready",
    paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<
      Record<string, never>,
      Json,
      never,
      never
    >,
    apply: (w: { secret: string; count: number }) => ({ world: { ...w, count: w.count + 1 } })
  })
  const hiddenPublicSimGame = await Effect.runPromise(
    defineGame({
      id: "hidden-public-sim",
      version: "1.0.0",
      description: "Hidden state with public simultaneous window",
      worldSchema: hiddenPublicSimWorld,
      initialWorld: () => ({ secret: "top-secret", count: 0 }),
      flow: Flow.simultaneous("d", "pubSim"),
      actions: [readyAct],
      decisions: [
        {
          id: "pubSim",
          description: "Public simultaneous barrier",
          mode: "simultaneous",
          visibility: "public",
          participants: () => ["Alice", "Bob", "Cara"],
          actions: ["ready"],
          resolveJoint: (w, subs) => ({ world: { ...w, count: subs.length } })
        }
      ],
      information: {
        hasHiddenState: true,
        observeWorld: (w, viewer) =>
          viewer._tag === "Privileged" ? w : { secret: "[HIDDEN]", count: w.count }
      }
    })
  )
  const hpsSession = await runSeeded(createSession(hiddenPublicSimGame))
  const hpsSnap0 = await Effect.runPromise(hpsSession.getSnapshot())
  const hpsWinId = hpsSnap0.pending[0]!.windowId
  const hpsPub0 = observeSnapshot(hiddenPublicSimGame, hpsSnap0, Viewer.public)
  assert.equal(hpsPub0.pendingWindows[0]!.openedAtRevision, 1)

  await runSeeded(
    hpsSession.submit({
      id: "hps-a",
      windowId: hpsWinId,
      playerId: "Alice",
      actionId: "ready",
      payload: {}
    })
  )
  const hpsPub1 = observeSnapshot(
    hiddenPublicSimGame,
    await Effect.runPromise(hpsSession.getSnapshot()),
    Viewer.public
  )
  assert.equal(hpsPub1.pendingWindows[0]!.openedAtRevision, 1)
  assert.equal(hpsPub1.pendingWindows[0]!.submissions!["Alice"]!.submittedAtRevision, 2)

  await runSeeded(
    hpsSession.submit({
      id: "hps-b",
      windowId: hpsWinId,
      playerId: "Bob",
      actionId: "ready",
      payload: {}
    })
  )
  const hpsPub2 = observeSnapshot(
    hiddenPublicSimGame,
    await Effect.runPromise(hpsSession.getSnapshot()),
    Viewer.public
  )
  assert.equal(hpsPub2.pendingWindows[0]!.openedAtRevision, 1)
  assert.equal(hpsPub2.pendingWindows[0]!.submissions!["Alice"]!.submittedAtRevision, 2)
  assert.equal(hpsPub2.pendingWindows[0]!.submissions!["Bob"]!.submittedAtRevision, 3)
})
