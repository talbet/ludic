import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect, Exit, Schema } from "effect"
import {
  ChanceService,
  compareActionsFromObservation,
  createInspectorSession,
  createPrngState,
  createSession,
  deserializeSnapshot,
  Distribution,
  IllegalActionError,
  initGame,
  inspectGame,
  observeSnapshot,
  observingRandomPolicy,
  projectEventsForViewer,
  replayGame,
  runBeliefRollouts,
  sanitizeErrorForViewer,
  serializeSnapshot,
  submitCommand,
  UnauthorizedParticipantError,
  verifyDeterminizationConsistency,
  Viewer,
  WindowNotFoundError,
  type BeliefSampler,
  type Json,
  type ObservingAgentPolicy
} from "../src/index.js"
import { TicTacToeGame } from "../src/examples/tic-tac-toe.js"
import {
  CARD_VALUES,
  evaluateLoveLetterUtility,
  FULL_LOVE_LETTER_DECK,
  loveLetterBeliefSampler,
  LoveLetterGame,
  loveLetterHeuristicPolicy,
  makeLoveLetterGame,
  ShuffleLoveLetterDeckDistribution,
  type LoveLetterCard,
  type LoveLetterObservation,
  type LoveLetterWorld
} from "../src/examples/love-letter.js"

const runSeeded = <A, E>(effect: Effect.Effect<A, E, ChanceService>) =>
  Effect.runPromise(effect.pipe(Effect.provide(ChanceService.seeded)))

test("Stage 3: Distribution.permutation shuffles deterministically, validates multisets, and enumerates small multisets", async () => {
  const smallDist = Distribution.permutation(
    "smallPerm",
    ["A", "A", "B"] as const,
    Schema.Literals(["A", "B"]) as unknown as Schema.Codec<"A" | "B", Json, never, never>
  )
  const enumerated = smallDist.enumerate()!
  assert.equal(smallDist.exactSupportSize, 3)
  assert.equal(enumerated.length, 3)
  const probSum = enumerated.reduce((acc, x) => acc + x.probability, 0)
  assert.ok(Math.abs(probSum - 1) < 1e-12)

  // 16-card Love Letter deck is explicitly non-enumerable
  assert.equal(ShuffleLoveLetterDeckDistribution.enumerate(), null)

  // S8: structured permutation with differently ordered keys validates and enumerates cleanly
  const StructItem = Schema.Struct({ a: Schema.Int, b: Schema.Int })
  const structPerm = Distribution.permutation(
    "structPerm",
    [
      { b: 2, a: 1 },
      { a: 1, b: 2 },
      { b: 4, a: 3 }
    ],
    StructItem as unknown as Schema.Codec<{ a: number; b: number }, Json, never, never>
  )
  assert.equal(structPerm.exactSupportSize, 3)
  assert.equal(structPerm.enumerate()?.length, 3)
  const sampled = structPerm.sample(createPrngState(11)).outcome
  const decoded = Schema.decodeUnknownSync(structPerm.schema)(sampled)
  assert.equal(decoded.length, 3)

  // Invalid multiset (e.g. two Princesses instead of one) rejected by ChanceService.fixed
  const badDeck: LoveLetterCard[] = FULL_LOVE_LETTER_DECK.slice()
  badDeck[0] = "Princess"
  const badExit = await Effect.runPromiseExit(
    initGame(LoveLetterGame).pipe(Effect.provide(ChanceService.fixed([badDeck])))
  )
  assert.equal(Exit.isFailure(badExit), true)
  assert.match(String(badExit), /ChanceError/)
})

test("Stage 3: enforces observation, legal-action, event-log, and error visibility boundaries in Love Letter", async () => {
  // Deterministic 16-card deck order (3 players: Alice, Bob, Cara):
  // burned: "Princess"
  // deal: Alice="Priest", Bob="King", Cara="Baron"
  // Alice draws: "Guard" (Alice holds ["Priest", "Guard"])
  // remaining 11 cards in deck...
  const deck: LoveLetterCard[] = [
    "Princess", // burned (secret!)
    "Priest", // Alice initial
    "King", // Bob initial
    "Baron", // Cara initial
    "Guard", // Alice turn 1 draw
    "Handmaid", // Bob turn 2 draw
    "Prince",
    "Countess",
    "Guard",
    "Guard",
    "Guard",
    "Guard",
    "Priest",
    "Baron",
    "Handmaid",
    "Prince"
  ]

  const session = await Effect.runPromise(
    createSession(LoveLetterGame).pipe(Effect.provide(ChanceService.fixed([deck])))
  )
  const snap0 = await Effect.runPromise(session.getSnapshot())
  const rawEvents0 = await Effect.runPromise(session.getEvents())

  // 1. Authoritative vs Player vs Public observations
  const aliceObs = observeSnapshot(LoveLetterGame, snap0, Viewer.player("Alice"), rawEvents0)
  const bobObs = observeSnapshot(LoveLetterGame, snap0, Viewer.player("Bob"), rawEvents0)
  const publicObs = observeSnapshot(LoveLetterGame, snap0, Viewer.public, rawEvents0)
  const privObs = observeSnapshot(LoveLetterGame, snap0, Viewer.privileged, rawEvents0)

  // Alice sees ONLY her own hand; no deck, no burnedCard, no Bob/Cara hands, no randomState/frames
  assert.deepEqual(aliceObs.observation.yourHand, ["Priest", "Guard"])
  assert.equal(aliceObs.observation.deckCount, 11)
  assert.equal(aliceObs.observation.burnedCardPresent, true)
  assert.equal("deck" in (aliceObs.observation as unknown as Record<string, unknown>), false)
  assert.equal("burnedCard" in (aliceObs.observation as unknown as Record<string, unknown>), false)
  assert.equal("randomState" in (aliceObs as unknown as Record<string, unknown>), false)
  assert.equal(aliceObs.legalActions.length, 1)

  // Bob (off-turn) sees ONLY his own hand ("King"), zero pending windows, zero legal actions
  assert.deepEqual(bobObs.observation.yourHand, ["King"])
  assert.equal(bobObs.pendingWindows.length, 0)
  assert.equal(bobObs.legalActions.length, 0)

  // Public sees NO private hands and NO legal actions
  assert.equal(publicObs.observation.yourHand, null)
  assert.deepEqual(publicObs.observation.knownCards, {})
  assert.equal(publicObs.legalActions.length, 0)

  // Privileged sees full authoritative deck and burnedCard in formatted view
  assert.match(privObs.formattedObservation, /Burned: Princess/)

  // 2. Event redaction: shuffle outcome & other players' draws are redacted
  const aliceShuffle = aliceObs.events.find((e) => e.type === "ChanceResolved")!
  assert.equal((aliceShuffle.payload as { outcome: string }).outcome, "[SHUFFLED]")
  const aliceDealt = aliceObs.events.filter((e) => e.type === "CardDealt")
  assert.equal(
    (aliceDealt.find((e) => (e.payload as { player: string }).player === "Alice")!.payload as { card: string }).card,
    "Priest"
  )
  assert.equal(
    (aliceDealt.find((e) => (e.payload as { player: string }).player === "Bob")!.payload as { card: string }).card,
    "[HIDDEN]"
  )
  assert.equal(
    (aliceDealt.find((e) => (e.payload as { player: string }).player === "Cara")!.payload as { card: string }).card,
    "[HIDDEN]"
  )

  // 3. Asymmetric knowledge via Priest: Alice peeks at Bob's "King"; Cara must NOT see it!
  await Effect.runPromise(
    session
      .submit({
        id: "alice-priest",
        windowId: snap0.pending[0]!.windowId,
        playerId: "Alice",
        actionId: "playCard",
        payload: { card: "Priest", target: "Bob", guess: null }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )

  const snap1 = await Effect.runPromise(session.getSnapshot())
  const events1 = await Effect.runPromise(session.getEvents())

  const aliceObs1 = observeSnapshot(LoveLetterGame, snap1, Viewer.player("Alice"), events1)
  const bobObs1 = observeSnapshot(LoveLetterGame, snap1, Viewer.player("Bob"), events1)
  const caraObs1 = observeSnapshot(LoveLetterGame, snap1, Viewer.player("Cara"), events1)
  const pubEvents1 = projectEventsForViewer(LoveLetterGame, events1, Viewer.public)

  assert.equal(aliceObs1.observation.knownCards["Bob"], "King")
  assert.deepEqual(caraObs1.observation.knownCards, {})

  const alicePeekEv = aliceObs1.events.find((e) => e.type === "PriestPeeked")!
  const bobPeekEv = bobObs1.events.find((e) => e.type === "PriestPeeked")!
  const caraPeekEv = caraObs1.events.find((e) => e.type === "PriestPeeked")!
  const pubPeekEv = pubEvents1.find((e) => e.type === "PriestPeeked")!

  assert.equal((alicePeekEv.payload as { seenCard: string }).seenCard, "King")
  assert.equal((bobPeekEv.payload as { seenCard: string }).seenCard, "King")
  assert.equal((caraPeekEv.payload as { seenCard: string }).seenCard, "[HIDDEN]")
  assert.equal((pubPeekEv.payload as { seenCard: string }).seenCard, "[HIDDEN]")

  // S7 + S12: DecisionSubmitted is actor-only (omitted entirely for other players/public so neither actionId nor payload leaks)
  const aliceSubEv = aliceObs1.events.find((e) => e.type === "DecisionSubmitted")!
  const caraSubEv = caraObs1.events.find((e) => e.type === "DecisionSubmitted")
  const pubSubEv = pubEvents1.find((e) => e.type === "DecisionSubmitted")
  assert.deepEqual((aliceSubEv.payload as { payload: Json }).payload, {
    card: "Priest",
    target: "Bob",
    guess: null
  })
  assert.equal(caraSubEv, undefined)
  assert.equal(pubSubEv, undefined)

  // 4. Error sanitization hides internal window IDs, participant lists, and hidden-game validator reasons (S6)
  const unauthErr = new UnauthorizedParticipantError({
    playerId: "Cara",
    windowId: "win-3-ll.playCard",
    allowedParticipants: ["Bob"]
  })
  const safeUnauth = sanitizeErrorForViewer(LoveLetterGame, unauthErr, Viewer.player("Cara"))
  assert.equal(safeUnauth.message.includes("Bob"), false)

  const winErr = new WindowNotFoundError({
    windowId: "stale",
    openWindowIds: ["win-3-ll.playCard"]
  })
  const safeWin = sanitizeErrorForViewer(LoveLetterGame, winErr, Viewer.public)
  assert.equal(safeWin.message.includes("win-3-ll.playCard"), false)

  const illegalErr = new IllegalActionError({
    actionId: "playCard",
    playerId: "Alice",
    reason: "Secret detail about opponent holding Princess"
  })
  const safeIllegal = sanitizeErrorForViewer(LoveLetterGame, illegalErr, Viewer.player("Alice"))
  assert.equal(safeIllegal.message.includes("Princess"), false)
  const privIllegal = sanitizeErrorForViewer(LoveLetterGame, illegalErr, Viewer.privileged)
  assert.equal(privIllegal.message.includes("Princess"), true)

  // 5. Full deterministic replay works even when shuffle & draws were redacted from players
  const log = await Effect.runPromise(session.getReplayLog())
  const replayed = await Effect.runPromise(replayGame(LoveLetterGame, log))
  assert.deepEqual(replayed.snapshot, snap1)
  assert.deepEqual(replayed.events, events1)
})

test("Stage 3: enforces Love Letter Countess, Handmaid, Prince, Baron elimination, and keeps unplayed winner hand hidden", async () => {
  // 2-player fixture to exercise Countess, Handmaid, Baron, Prince->Princess, and burned card
  const ll2 = makeLoveLetterGame(["Alice", "Bob"])

  // Deck order for 2p (1 burned + 3 faceUpRemoved + 2 initial hands + 10 remaining):
  // burned: "Guard"
  // faceUpRemoved: ["Guard", "Guard", "Guard"]
  // deal: Alice="Countess", Bob="Handmaid"
  // Turn 1 (Alice draws "King"): holds ["Countess", "King"] -> MUST play Countess!
  // Turn 2 (Bob draws "Prince"): plays Handmaid (protected!)
  // Turn 3 (Alice draws "Guard"): Bob is protected -> Guard MUST have target=null, guess=null!
  // Turn 4 (Bob draws "Princess"): Bob plays Prince targeting Alice -> Alice discards King, draws "Priest"
  // Turn 5 (Alice draws "Baron"): Alice plays Baron targeting Bob (who holds Princess(8) vs Priest(2)) -> Alice eliminated, Bob wins!
  const deck: LoveLetterCard[] = [
    "Guard", // burned
    "Guard", // faceUp 1
    "Guard", // faceUp 2
    "Guard", // faceUp 3
    "Countess", // Alice initial
    "Handmaid", // Bob initial
    "King", // Alice draw 1 -> forces Countess!
    "Prince", // Bob draw 1 -> plays Handmaid
    "Guard", // Alice draw 2 -> Bob protected
    "Princess", // Bob draw 2 -> plays Prince on Alice
    "Priest", // Alice draws from Prince
    "Baron", // Alice draw 3 -> plays Baron on Bob, loses to Princess!
    "Priest",
    "Baron",
    "Handmaid",
    "Prince"
  ]

  const session = await Effect.runPromise(
    createSession(ll2).pipe(Effect.provide(ChanceService.fixed([deck])))
  )

  const snap1 = await Effect.runPromise(session.getSnapshot())
  // Countess rule: playing King while holding Countess must fail
  const illegalKing = await Effect.runPromiseExit(
    session
      .submit({
        id: "t1-illegal",
        windowId: snap1.pending[0]!.windowId,
        playerId: "Alice",
        actionId: "playCard",
        payload: { card: "King", target: "Bob", guess: null }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )
  assert.equal(Exit.isFailure(illegalKing), true)

  // Alice plays Countess
  await Effect.runPromise(
    session
      .submit({
        id: "t1",
        windowId: snap1.pending[0]!.windowId,
        playerId: "Alice",
        actionId: "playCard",
        payload: { card: "Countess", target: null, guess: null }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )

  // Bob plays Handmaid (becomes protected)
  const snap2 = await Effect.runPromise(session.getSnapshot())
  await Effect.runPromise(
    session
      .submit({
        id: "t2",
        windowId: snap2.pending[0]!.windowId,
        playerId: "Bob",
        actionId: "playCard",
        payload: { card: "Handmaid", target: null, guess: null }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )

  // Alice cannot target protected Bob with Guard; must use target=null
  const snap3 = await Effect.runPromise(session.getSnapshot())
  const illegalTargetBob = await Effect.runPromiseExit(
    session
      .submit({
        id: "t3-illegal",
        windowId: snap3.pending[0]!.windowId,
        playerId: "Alice",
        actionId: "playCard",
        payload: { card: "Guard", target: "Bob", guess: "Prince" }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )
  assert.equal(Exit.isFailure(illegalTargetBob), true)

  await Effect.runPromise(
    session
      .submit({
        id: "t3",
        windowId: snap3.pending[0]!.windowId,
        playerId: "Alice",
        actionId: "playCard",
        payload: { card: "Guard", target: null, guess: null }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )

  // Bob plays Prince on Alice (Alice discards King and draws Priest)
  const snap4 = await Effect.runPromise(session.getSnapshot())
  await Effect.runPromise(
    session
      .submit({
        id: "t4",
        windowId: snap4.pending[0]!.windowId,
        playerId: "Bob",
        actionId: "playCard",
        payload: { card: "Prince", target: "Alice", guess: null }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )

  // Snapshot round-trip mid-round preserves all hidden state identically
  const snap5 = await Effect.runPromise(session.getSnapshot())
  const serialized = await Effect.runPromise(serializeSnapshot(ll2, snap5))
  const restored = await Effect.runPromise(deserializeSnapshot(ll2, serialized))
  assert.deepEqual(restored, snap5)

  // Alice plays Baron targeting Bob -> Priest(2) < Princess(8) -> Alice eliminated, Bob wins!
  await Effect.runPromise(
    session
      .submit({
        id: "t5",
        windowId: snap5.pending[0]!.windowId,
        playerId: "Alice",
        actionId: "playCard",
        payload: { card: "Baron", target: "Bob", guess: null }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )

  const finalSnap = await Effect.runPromise(session.getSnapshot())
  assert.equal(finalSnap.status, "finished")
  assert.equal(finalSnap.world.winner, "Bob")
  assert.ok(finalSnap.world.eliminated.includes("Alice"))

  // S5: Last-player-standing win must NOT expose winner's unplayed card to public or eliminated players
  const pubFinal = observeSnapshot(ll2, finalSnap, Viewer.public)
  const aliceFinal = observeSnapshot(ll2, finalSnap, Viewer.player("Alice"))
  assert.equal(pubFinal.observation.revealedShowdownHands, null)
  assert.equal(aliceFinal.observation.revealedShowdownHands, null)
  assert.equal(pubFinal.formattedObservation.includes("Princess"), false)

  const log = await Effect.runPromise(session.getReplayLog())
  const replayed = await Effect.runPromise(replayGame(ll2, log))
  assert.deepEqual(replayed.snapshot, finalSnap)
})

test("Stage 3: exercises Love Letter King hand swap, Prince burned-card draw, and empty-deck showdown tiebreaker", async () => {
  // 2-player game played to empty deck exercising:
  // - T5: King hand swap (updates asymmetric knownCards for both swappers)
  // - T9: Prince on empty deck draws burnedCard ("Priest")
  // - Showdown tiebreaker: both hold Priest(2); Alice wins on discard sum (23 vs 17)
  const ll2 = makeLoveLetterGame(["Alice", "Bob"])
  const showdownDeck: LoveLetterCard[] = [
    "Priest", // burned -> drawn by Alice via Prince on T9
    "Guard", // faceUp 1
    "Guard", // faceUp 2
    "Princess", // faceUp 3
    "King", // Alice initial
    "Guard", // Bob initial
    "Countess", // deck[0]
    "Handmaid", // deck[1]
    "Baron", // deck[2]
    "Guard", // deck[3]
    "Handmaid", // deck[4]
    "Baron", // deck[5]
    "Guard", // deck[6]
    "Prince", // deck[7]
    "Priest", // deck[8]
    "Prince" // deck[9]
  ]

  const session = await Effect.runPromise(
    createSession(ll2).pipe(Effect.provide(ChanceService.fixed([showdownDeck])))
  )
  const play = async (id: string, playerId: string, card: LoveLetterCard, target: string | null = null, guess: "Priest" | "Princess" | null = null) => {
    const snap = await Effect.runPromise(session.getSnapshot())
    return Effect.runPromise(
      session
        .submit({
          id,
          windowId: snap.pending[0]!.windowId,
          playerId,
          actionId: "playCard",
          payload: { card, target, guess }
        })
        .pipe(Effect.provide(ChanceService.seeded))
    )
  }

  await play("m1", "Alice", "Countess")
  await play("m2", "Bob", "Handmaid")
  await play("m3", "Alice", "Baron")
  await play("m4", "Bob", "Guard", "Alice", "Princess")

  // T5: Alice plays King -> swaps Handmaid with Bob's Guard; both know each other's card
  await play("m5", "Alice", "King", "Bob")
  const afterKing = await Effect.runPromise(session.getSnapshot())
  const aliceAfterKing = observeSnapshot(ll2, afterKing, Viewer.player("Alice"))
  const bobAfterKing = observeSnapshot(ll2, afterKing, Viewer.player("Bob"))
  assert.equal(aliceAfterKing.observation.knownCards["Bob"], "Handmaid")
  assert.equal(bobAfterKing.observation.knownCards["Alice"], "Guard")

  await play("m6", "Bob", "Handmaid")
  await play("m7", "Alice", "Guard")
  await play("m8", "Bob", "Prince", "Bob")

  // T9: deck is empty; Alice plays Prince on herself and draws burnedCard ("Priest"), triggering showdown tiebreaker!
  const beforeFinal = await Effect.runPromise(session.getSnapshot())
  assert.equal(beforeFinal.world.deck.length, 0)
  assert.equal(beforeFinal.world.burnedCard, "Priest")
  await play("m9", "Alice", "Prince", "Alice")

  const finalSnap = await Effect.runPromise(session.getSnapshot())
  assert.equal(finalSnap.status, "finished")
  assert.equal(finalSnap.world.burnedCard, null)
  assert.equal(finalSnap.world.showdownOccurred, true)
  assert.equal(finalSnap.world.winner, "Alice") // Both hold Priest(2); Alice wins tiebreaker 23 vs 17

  const pubShowdown = observeSnapshot(ll2, finalSnap, Viewer.public)
  assert.deepEqual(pubShowdown.observation.revealedShowdownHands, {
    Alice: ["Priest"],
    Bob: ["Priest"]
  })
})

test("Stage 3: enforces information-safe belief rollouts, detects missing/inconsistent belief models, and proves zero hidden-state leakage", async () => {
  // Two live worlds with IDENTICAL observation for Alice, but DIFFERENT hidden hands for Bob & Cara!
  const deckA: LoveLetterCard[] = [
    "Countess", // burned
    "Guard", // Alice initial
    "Princess", // Bob initial (WORLD A)
    "King", // Cara initial (WORLD A)
    "Priest", // Alice draw 1 -> Alice holds ["Guard", "Priest"]
    "Baron",
    "Baron",
    "Handmaid",
    "Handmaid",
    "Prince",
    "Prince",
    "Guard",
    "Guard",
    "Guard",
    "Guard",
    "Priest"
  ]

  const deckB: LoveLetterCard[] = [
    "King", // burned (SWAPPED!)
    "Guard", // Alice initial (IDENTICAL for Alice)
    "Baron", // Bob initial (WORLD B - DIFFERENT!)
    "Princess", // Cara initial (WORLD B - DIFFERENT!)
    "Priest", // Alice draw 1 (IDENTICAL for Alice)
    "Countess",
    "Handmaid",
    "Handmaid",
    "Prince",
    "Prince",
    "Guard",
    "Guard",
    "Guard",
    "Guard",
    "Priest",
    "Baron"
  ]

  const initA = await Effect.runPromise(
    initGame(LoveLetterGame).pipe(Effect.provide(ChanceService.fixed([deckA])))
  )
  const initB = await Effect.runPromise(
    initGame(LoveLetterGame).pipe(Effect.provide(ChanceService.fixed([deckB])))
  )

  const obsA = observeSnapshot(LoveLetterGame, initA.snapshot, Viewer.player("Alice"), initA.events)
  const obsB = observeSnapshot(LoveLetterGame, initB.snapshot, Viewer.player("Alice"), initB.events)
  assert.deepEqual(obsA.observation, obsB.observation)

  // 1. Refuses simulation without explicit BeliefSampler (no silent privileged fallback!)
  const missingBelief = await Effect.runPromiseExit(
    runBeliefRollouts(LoveLetterGame, obsA, {
      samples: 5,
      evaluate: evaluateLoveLetterUtility
    })
  )
  assert.equal(Exit.isFailure(missingBelief), true)
  assert.match(String(missingBelief), /MissingBeliefModelError/)

  // Inspector also refuses unprivileged evaluateActions on hidden-info games
  const inspector = await runSeeded(createInspectorSession(LoveLetterGame, { seed: 7 }))
  const unprivEval = await Effect.runPromiseExit(inspector.evaluateActions({ samples: 5 }))
  assert.equal(Exit.isFailure(unprivEval), true)
  assert.match(String(unprivEval), /MissingBeliefModelError/)

  // 2. Detects an inconsistent BeliefSampler that contradicts the viewer's observation
  const cheatingSampler: BeliefSampler<LoveLetterWorld, LoveLetterObservation> = {
    id: "buggy-inconsistent",
    description: "Returns a world with a different hand for Alice",
    sample: (obs, prng) =>
      loveLetterBeliefSampler.sample(obs, prng).pipe(
        Effect.map(({ snapshot, nextPrng }) => ({
          snapshot: {
            ...snapshot,
            world: {
              ...snapshot.world,
              hands: {
                ...snapshot.world.hands,
                Alice: ["Princess", "Countess"] // contradicts obs.yourHand!
              }
            }
          },
          nextPrng
        }))
      )
  }
  const inconsistentExit = await Effect.runPromiseExit(
    runBeliefRollouts(LoveLetterGame, obsA, {
      belief: cheatingSampler,
      samples: 3,
      evaluate: evaluateLoveLetterUtility
    })
  )
  assert.equal(Exit.isFailure(inconsistentExit), true)
  assert.match(String(inconsistentExit), /InconsistentBeliefError/)

  // 3. ZERO-LEAKAGE PROOF: compareActionsFromObservation on World A vs World B yields IDENTICAL output!
  const cmpA = await Effect.runPromise(
    compareActionsFromObservation(LoveLetterGame, obsA, {
      windowId: obsA.pendingWindows[0]!.windowId,
      belief: loveLetterBeliefSampler,
      samples: 15,
      baseSeed: 999,
      maxDecisions: 40,
      policy: loveLetterHeuristicPolicy,
      evaluate: evaluateLoveLetterUtility,
      candidates: [
        { actionId: "playCard", payload: { card: "Priest", target: "Bob", guess: null }, label: "Priest->Bob" },
        { actionId: "playCard", payload: { card: "Guard", target: "Bob", guess: "Princess" }, label: "Guard->Bob(Princess)" }
      ]
    })
  )
  const cmpB = await Effect.runPromise(
    compareActionsFromObservation(LoveLetterGame, obsB, {
      windowId: obsB.pendingWindows[0]!.windowId,
      belief: loveLetterBeliefSampler,
      samples: 15,
      baseSeed: 999,
      maxDecisions: 40,
      policy: loveLetterHeuristicPolicy,
      evaluate: evaluateLoveLetterUtility,
      candidates: [
        { actionId: "playCard", payload: { card: "Priest", target: "Bob", guess: null }, label: "Priest->Bob" },
        { actionId: "playCard", payload: { card: "Guard", target: "Bob", guess: "Princess" }, label: "Guard->Bob(Princess)" }
      ]
    })
  )
  assert.deepEqual(cmpA, cmpB)
  assert.equal(cmpA.informationSafe, true)
  assert.equal(cmpA.beliefModel, "love-letter-uniform-unseen")

  // 4. Universal Inspector drives Love Letter with belief rollouts, observation views, and replay
  const manifest = inspectGame(LoveLetterGame)
  assert.equal(manifest.hasHiddenInformation, true)

  const vAlice = await Effect.runPromise(inspector.observe(Viewer.player("Alice")))
  assert.equal(vAlice.viewer._tag, "Player")
  assert.equal(vAlice.observation.yourHand?.length, 2)

  const beliefRollout = await Effect.runPromise(
    inspector.runBeliefRollouts({
      playerId: "Alice",
      belief: loveLetterBeliefSampler,
      samples: 10,
      baseSeed: 42,
      policy: observingRandomPolicy<LoveLetterObservation>(),
      evaluate: evaluateLoveLetterUtility
    })
  )
  assert.equal(beliefRollout.assumptions.informationSafe, true)
  assert.equal(beliefRollout.stats.samples, 10)

  const verify = await Effect.runPromise(inspector.verifyReplay())
  assert.equal(verify.ok, true)
})

test("Stage 3: covers off-turn belief rollouts, GuardMissed conditioning, full determinization consistency, and rollout event history", async () => {
  const deck: LoveLetterCard[] = [
    "Countess", // burned
    "Guard", // Alice initial
    "King", // Bob initial
    "Baron", // Cara initial
    "Priest", // Alice draw 1
    "Handmaid",
    "Handmaid",
    "Prince",
    "Prince",
    "Guard",
    "Guard",
    "Guard",
    "Guard",
    "Priest",
    "Baron",
    "Princess"
  ]

  const session = await Effect.runPromise(
    createSession(LoveLetterGame).pipe(Effect.provide(ChanceService.fixed([deck])))
  )
  const snap0 = await Effect.runPromise(session.getSnapshot())
  const events0 = await Effect.runPromise(session.getEvents())

  // S2: Off-turn belief rollouts for Bob during Alice's turn complete rounds instead of truncating at 0 decisions
  const bobOffTurnObs = observeSnapshot(LoveLetterGame, snap0, Viewer.player("Bob"), events0)
  assert.equal(bobOffTurnObs.pendingWindows.length, 0)
  const bobRollouts = await Effect.runPromise(
    runBeliefRollouts(LoveLetterGame, bobOffTurnObs, {
      belief: loveLetterBeliefSampler,
      samples: 5,
      baseSeed: 101,
      maxDecisions: 40,
      policy: loveLetterHeuristicPolicy,
      evaluate: evaluateLoveLetterUtility
    })
  )
  assert.equal(bobRollouts.completedSamples, 5)
  assert.equal(bobRollouts.truncatedSamples, 0)
  assert.ok(bobRollouts.averageDecisions >= 1)

  // S3: verifyDeterminizationConsistency rejects a sample with stripped pendingWindows (both on-turn AND off-turn!)
  const aliceObs = observeSnapshot(LoveLetterGame, snap0, Viewer.player("Alice"), events0)
  const strippedPending = { ...snap0, pending: [] }
  const strippedExit = await Effect.runPromiseExit(
    verifyDeterminizationConsistency(LoveLetterGame, aliceObs, strippedPending, "bad-window")
  )
  assert.equal(Exit.isFailure(strippedExit), true)
  assert.match(String(strippedExit), /InconsistentBeliefError/)

  const strippedOffTurnExit = await Effect.runPromiseExit(
    verifyDeterminizationConsistency(LoveLetterGame, bobOffTurnObs, strippedPending, "bad-offturn-window")
  )
  assert.equal(Exit.isFailure(strippedOffTurnExit), true)
  assert.match(String(strippedOffTurnExit), /InconsistentBeliefError/)

  const tttInit = await runSeeded(initGame(TicTacToeGame))
  const tttObs = observeSnapshot(TicTacToeGame, tttInit.snapshot, Viewer.player("X"))
  const tttBad = { ...tttInit.snapshot, pending: [] }
  const tttCheckExit = await Effect.runPromiseExit(
    verifyDeterminizationConsistency(TicTacToeGame, tttObs, tttBad, "ttt-bad")
  )
  assert.equal(Exit.isFailure(tttCheckExit), true)
  assert.match(String(tttCheckExit), /InconsistentBeliefError/)

  // S4: GuardMissed on Cara guessing Princess keeps exclusion on Cara's slot 0 EVEN AFTER Cara's ordinary draw!
  await Effect.runPromise(
    session
      .submit({
        id: "alice-miss-cara",
        windowId: snap0.pending[0]!.windowId,
        playerId: "Alice",
        actionId: "playCard",
        payload: { card: "Guard", target: "Cara", guess: "Princess" }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )
  const snapAfterMiss = await Effect.runPromise(session.getSnapshot())
  const eventsAfterMiss = await Effect.runPromise(session.getEvents())
  const bobObsAfterMiss = observeSnapshot(
    LoveLetterGame,
    snapAfterMiss,
    Viewer.player("Bob"),
    eventsAfterMiss
  )
  for (let seed = 1; seed <= 30; seed++) {
    const sample = await Effect.runPromise(
      loveLetterBeliefSampler.sample(bobObsAfterMiss, createPrngState(seed))
    )
    assert.equal(sample.snapshot.world.hands["Cara"]![0] === "Princess", false)
  }

  // Bob plays Handmaid -> now Cara draws on her turn (slot 1 appended; slot 0 STILL cannot be Princess!)
  await Effect.runPromise(
    session
      .submit({
        id: "bob-handmaid",
        windowId: snapAfterMiss.pending[0]!.windowId,
        playerId: "Bob",
        actionId: "playCard",
        payload: { card: "Handmaid", target: null, guess: null }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )
  const snapCaraTurn = await Effect.runPromise(session.getSnapshot())
  const eventsCaraTurn = await Effect.runPromise(session.getEvents())
  const aliceObsCaraTurn = observeSnapshot(
    LoveLetterGame,
    snapCaraTurn,
    Viewer.player("Alice"),
    eventsCaraTurn
  )
  assert.equal(aliceObsCaraTurn.observation.handCounts["Cara"], 2)
  for (let seed = 1; seed <= 30; seed++) {
    const sample = await Effect.runPromise(
      loveLetterBeliefSampler.sample(aliceObsCaraTurn, createPrngState(seed))
    )
    assert.equal(sample.snapshot.world.hands["Cara"]![0] === "Princess", false)
  }

  // S9: Event-aware rollout policy receives strictly increasing event sequences (no reused IDs or seq reset!)
  let sawOriginGuardMissed = false
  let sawSimulatedCardPlayed = false
  let strictlyMonotonicSeqs = true
  const eventSpyPolicy: ObservingAgentPolicy<LoveLetterObservation> = {
    name: "event-spy",
    choose: ({ observation, prng }) => {
      let prevSeq = 0
      const seenIds = new Set<string>()
      for (const ev of observation.events) {
        if (ev.seq <= prevSeq || seenIds.has(ev.id)) {
          strictlyMonotonicSeqs = false
        }
        prevSeq = ev.seq
        seenIds.add(ev.id)
      }
      if (
        observation.viewer._tag === "Player" &&
        observation.viewer.playerId === "Bob" &&
        observation.events.some((e) => e.type === "GuardMissed")
      ) {
        sawOriginGuardMissed = true
      }
      if (observation.events.some((e) => e.type === "CardPlayed")) {
        sawSimulatedCardPlayed = true
      }
      return loveLetterHeuristicPolicy.choose({ observation, prng })
    }
  }
  await Effect.runPromise(
    runBeliefRollouts(LoveLetterGame, bobObsAfterMiss, {
      belief: loveLetterBeliefSampler,
      samples: 2,
      baseSeed: 55,
      maxDecisions: 20,
      policy: eventSpyPolicy,
      evaluate: evaluateLoveLetterUtility
    })
  )
  assert.equal(sawOriginGuardMissed, true)
  assert.equal(sawSimulatedCardPlayed, true)
  assert.equal(strictlyMonotonicSeqs, true)

  // S11: After BaronTied between Alice and Bob, third-party Cara's belief samples require equal slot-0 cards for Alice & Bob (even after Bob draws!)
  const tieDeck: LoveLetterCard[] = [
    "Princess", // burned
    "Guard", // Alice initial (value 1)
    "Guard", // Bob initial (value 1 -> ties with Alice!)
    "King", // Cara initial
    "Baron", // Alice turn 1 draw -> plays Baron on Bob -> BaronTied!
    "Handmaid", // Bob turn 2 draw (appends to slot 1; slot 0 still equals Alice's slot 0!)
    "Countess",
    "Priest",
    "Priest",
    "Baron",
    "Handmaid",
    "Prince",
    "Prince",
    "Guard",
    "Guard",
    "Guard"
  ]
  const tieSession = await Effect.runPromise(
    createSession(LoveLetterGame).pipe(Effect.provide(ChanceService.fixed([tieDeck])))
  )
  const tieSnap0 = await Effect.runPromise(tieSession.getSnapshot())
  await Effect.runPromise(
    tieSession
      .submit({
        id: "alice-baron-tie",
        windowId: tieSnap0.pending[0]!.windowId,
        playerId: "Alice",
        actionId: "playCard",
        payload: { card: "Baron", target: "Bob", guess: null }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )
  const tieSnap1 = await Effect.runPromise(tieSession.getSnapshot())
  const tieEvents1 = await Effect.runPromise(tieSession.getEvents())
  const caraObsAfterTie = observeSnapshot(
    LoveLetterGame,
    tieSnap1,
    Viewer.player("Cara"),
    tieEvents1
  )
  assert.ok(caraObsAfterTie.events.some((e) => e.type === "BaronTied"))
  for (let seed = 1; seed <= 30; seed++) {
    const sample = await Effect.runPromise(
      loveLetterBeliefSampler.sample(caraObsAfterTie, createPrngState(seed))
    )
    assert.equal(
      sample.snapshot.world.hands["Alice"]![0],
      sample.snapshot.world.hands["Bob"]![0]
    )
  }

  // S13: After Alice peeks at Bob's King with Priest and Bob draws a 2nd card, Alice's sampler pins King to Bob's slot 0!
  const priestDeck: LoveLetterCard[] = [
    "Princess", // burned
    "Priest", // Alice initial
    "King", // Bob initial
    "Baron", // Cara initial
    "Guard", // Alice draw 1 -> plays Priest on Bob (Alice knows Bob has King!)
    "Handmaid", // Bob draw 1 -> Bob now has 2 cards [King, Handmaid]
    "Prince",
    "Countess",
    "Guard",
    "Guard",
    "Guard",
    "Guard",
    "Priest",
    "Baron",
    "Handmaid",
    "Prince"
  ]
  const priestSession = await Effect.runPromise(
    createSession(LoveLetterGame).pipe(Effect.provide(ChanceService.fixed([priestDeck])))
  )
  const pSnap0 = await Effect.runPromise(priestSession.getSnapshot())
  await Effect.runPromise(
    priestSession
      .submit({
        id: "alice-priest-s13",
        windowId: pSnap0.pending[0]!.windowId,
        playerId: "Alice",
        actionId: "playCard",
        payload: { card: "Priest", target: "Bob", guess: null }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )
  const pSnap1 = await Effect.runPromise(priestSession.getSnapshot())
  const pEvents1 = await Effect.runPromise(priestSession.getEvents())
  const aliceObsAfterBobDraw = observeSnapshot(
    LoveLetterGame,
    pSnap1,
    Viewer.player("Alice"),
    pEvents1
  )
  assert.equal(aliceObsAfterBobDraw.observation.handCounts["Bob"], 2)
  assert.equal(aliceObsAfterBobDraw.observation.knownCards["Bob"], "King")
  for (let seed = 1; seed <= 30; seed++) {
    const sample = await Effect.runPromise(
      loveLetterBeliefSampler.sample(aliceObsAfterBobDraw, createPrngState(seed))
    )
    assert.equal(sample.snapshot.world.hands["Bob"]![0], "King")
    assert.equal(sample.snapshot.world.hands["Bob"]!.length, 2)
  }

  // S14: After Alice defeats Bob with Baron revealing Bob's Priest(2), Cara's sampler enforces Alice slot-0 > 2,
  // and transfers that constraint to Cara if Cara plays King on Alice!
  const baronWinDeck: LoveLetterCard[] = [
    "Guard", // burned
    "Countess", // Alice initial (7)
    "Priest", // Bob initial (2)
    "King", // Cara initial (6)
    "Baron", // Alice draw 1 -> plays Baron on Bob -> Bob eliminated revealing Priest(2)!
    "Guard", // Cara draw 1 (Bob is out, so Cara goes next!)
    "Handmaid", // Alice draw 2
    "Handmaid",
    "Prince",
    "Prince",
    "Guard",
    "Guard",
    "Guard",
    "Priest",
    "Baron",
    "Princess"
  ]
  const bwSession = await Effect.runPromise(
    createSession(LoveLetterGame).pipe(Effect.provide(ChanceService.fixed([baronWinDeck])))
  )
  const bwSnap0 = await Effect.runPromise(bwSession.getSnapshot())
  await Effect.runPromise(
    bwSession
      .submit({
        id: "alice-baron-win",
        windowId: bwSnap0.pending[0]!.windowId,
        playerId: "Alice",
        actionId: "playCard",
        payload: { card: "Baron", target: "Bob", guess: null }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )
  const bwSnap1 = await Effect.runPromise(bwSession.getSnapshot())
  const bwEvents1 = await Effect.runPromise(bwSession.getEvents())
  const caraObsAfterBaronWin = observeSnapshot(
    LoveLetterGame,
    bwSnap1,
    Viewer.player("Cara"),
    bwEvents1
  )
  for (let seed = 1; seed <= 30; seed++) {
    const sample = await Effect.runPromise(
      loveLetterBeliefSampler.sample(caraObsAfterBaronWin, createPrngState(seed))
    )
    const aliceSlot0 = sample.snapshot.world.hands["Alice"]![0]!
    assert.ok(CARD_VALUES[aliceSlot0] > CARD_VALUES["Priest"])
  }

  // S15: After Alice beats Bob's Countess(7) with Baron (proving Alice holds Princess(8)),
  // when Alice later draws King and plays King swapping with Dani, third-party Cara's sampler
  // preserves Alice's >7 constraint through CardPlayed("King") and transfers it to Dani (30/30 Princess)!
  const ll4 = makeLoveLetterGame(["Alice", "Bob", "Cara", "Dani"])
  const kingSwapDeck: LoveLetterCard[] = [
    "Guard", // burned
    "Princess", // Alice initial (8)
    "Countess", // Bob initial (7)
    "Handmaid", // Cara initial (4)
    "Priest", // Dani initial (2)
    "Baron", // T1 Alice draws Baron -> beats Bob's Countess(7)! Alice slot0 > 7 (Princess)
    "Guard", // T2 Cara draws Guard (Bob out) -> misses Dani guessing Baron
    "Guard", // T3 Dani draws Guard -> misses Cara guessing Baron
    "King", // T4 Alice draws King -> plays King on Dani! King came from slot 1, so Dani gets Princess!
    "Priest", // T5 Cara draws Priest
    "Baron",
    "Handmaid",
    "Prince",
    "Prince",
    "Guard",
    "Guard"
  ]
  const ksSession = await Effect.runPromise(
    createSession(ll4).pipe(Effect.provide(ChanceService.fixed([kingSwapDeck])))
  )
  const ksPlay = async (
    id: string,
    playerId: string,
    card: LoveLetterCard,
    target: string | null = null,
    guess: "Baron" | null = null
  ) => {
    const snap = await Effect.runPromise(ksSession.getSnapshot())
    await Effect.runPromise(
      ksSession
        .submit({
          id,
          windowId: snap.pending[0]!.windowId,
          playerId,
          actionId: "playCard",
          payload: { card, target, guess }
        })
        .pipe(Effect.provide(ChanceService.seeded))
    )
  }
  await ksPlay("ks1", "Alice", "Baron", "Bob")
  await ksPlay("ks2", "Cara", "Guard", "Dani", "Baron")
  await ksPlay("ks3", "Dani", "Guard", "Cara", "Baron")
  await ksPlay("ks4", "Alice", "King", "Dani")

  const ksSnap = await Effect.runPromise(ksSession.getSnapshot())
  const ksEvents = await Effect.runPromise(ksSession.getEvents())
  const caraObsAfterSwap = observeSnapshot(ll4, ksSnap, Viewer.player("Cara"), ksEvents)
  for (let seed = 1; seed <= 30; seed++) {
    const sample = await Effect.runPromise(
      loveLetterBeliefSampler.sample(caraObsAfterSwap, createPrngState(seed))
    )
    assert.equal(sample.snapshot.world.hands["Dani"]![0], "Princess")
  }

  // S16: Live BaronTied excludes single-copy cards (King/Countess/Princess) from slot 0,
  // so when Alice later plays King on Dani (while Bob hasn't changed his hand),
  // King is proven to come from slot 1 and the tie carries through HandsSwapped to (Bob, Dani)!
  const ll4Tie = makeLoveLetterGame(["Bob", "Cara", "Dani", "Alice"])
  const tieKingDeck: LoveLetterCard[] = [
    "Princess", // burned
    "Priest", // Bob initial (2)
    "Handmaid", // Cara initial (4)
    "Guard", // Dani initial (1)
    "Priest", // Alice initial (2 -> ties with Bob!)
    "Baron", // T1 Bob draws Baron -> ties Alice!
    "Guard", // T2 Cara draws Guard -> misses Dani guessing Countess
    "Guard", // T3 Dani draws Guard -> misses Cara guessing Countess
    "King", // T4 Alice draws King (single-copy -> must be slot 1!) -> swaps with Dani -> Bob & Dani now tie!
    "Countess", // T5 Bob draws Countess (appends to slot 1; slot 0 still ties with Dani!)
    "Baron",
    "Handmaid",
    "Prince",
    "Prince",
    "Guard",
    "Guard"
  ]
  const tkSession = await Effect.runPromise(
    createSession(ll4Tie).pipe(Effect.provide(ChanceService.fixed([tieKingDeck])))
  )
  const tkPlay = async (
    id: string,
    playerId: string,
    card: LoveLetterCard,
    target: string | null = null,
    guess: "Countess" | null = null
  ) => {
    const snap = await Effect.runPromise(tkSession.getSnapshot())
    await Effect.runPromise(
      tkSession
        .submit({
          id,
          windowId: snap.pending[0]!.windowId,
          playerId,
          actionId: "playCard",
          payload: { card, target, guess }
        })
        .pipe(Effect.provide(ChanceService.seeded))
    )
  }
  await tkPlay("tk1", "Bob", "Baron", "Alice")
  await tkPlay("tk2", "Cara", "Guard", "Dani", "Countess")
  await tkPlay("tk3", "Dani", "Guard", "Cara", "Countess")
  await tkPlay("tk4", "Alice", "King", "Dani")

  const tkSnap = await Effect.runPromise(tkSession.getSnapshot())
  const tkEvents = await Effect.runPromise(tkSession.getEvents())
  const caraObsAfterTieSwap = observeSnapshot(ll4Tie, tkSnap, Viewer.player("Cara"), tkEvents)
  for (let seed = 1; seed <= 30; seed++) {
    const sample = await Effect.runPromise(
      loveLetterBeliefSampler.sample(caraObsAfterTieSwap, createPrngState(seed))
    )
    assert.equal(
      sample.snapshot.world.hands["Bob"]![0],
      sample.snapshot.world.hands["Dani"]![0]
    )
  }
})
