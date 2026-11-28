import { Effect } from "effect"
import { initGame, submitCommand, triggerDeadline } from "../core/kernel.js"
import { Viewer } from "../core/types.js"
import { observeSnapshot } from "../information/index.js"
import { ChanceService } from "../probability/index.js"
import type { RulebookSpec } from "./index.js"

// ---------------------------------------------------------------------------
// Separately Maintained Held-Out Benchmark Rulebooks & Conformance Fixtures
// All fixtures validate prototypes strictly through the public observation,
// kernel, and outcome contracts documented in `docs/benchmarks/*.md`.
// ---------------------------------------------------------------------------

export interface CrownAndDaggerObsContract {
  readonly players: Readonly<
    Record<
      string,
      {
        readonly id: string
        readonly coins: number
        readonly aliveCount: number
        readonly cards: readonly { readonly role: string; readonly revealed: boolean }[]
      }
    >
  >
}

export interface SpiceGuildObsContract {
  readonly day: number
  readonly maxDays: number
  readonly referencePrice: number
  readonly lastHarvest: "bumper" | "steady" | "shortage"
  readonly merchants: Readonly<
    Record<string, { readonly id: string; readonly gold: number; readonly spice: number }>
  >
  readonly tradeTape: readonly {
    readonly day: number
    readonly buyerId: string
    readonly sellerId: string
    readonly price: number
    readonly quantity: number
  }[]
}

export const CrownAndDaggerRulebook: RulebookSpec<any, any> = {
  id: "crown-and-dagger-v1",
  title: "Crown & Dagger (Hidden-Role Bluffing & Challenge Duel)",
  summary:
    "2-player hidden-role court intrigue with secret 2-card influence, bluffable role actions, and Flow.interrupt challenges (see docs/benchmarks/crown-and-dagger.md).",
  requirements: [
    {
      id: "req-setup",
      document: "crown-and-dagger-rulebook",
      section: "1-setup",
      description: "Deal 2 secret influence cards per player from a shuffled 12-card Court Deck."
    },
    {
      id: "req-income",
      document: "crown-and-dagger-rulebook",
      section: "2.1-income",
      description: "Income awards +1 coin and cannot be challenged."
    },
    {
      id: "req-duke-tax",
      document: "crown-and-dagger-rulebook",
      section: "2.2-duke-tax",
      description: "Tax claims Duke for +3 coins and opens a challenge window."
    },
    {
      id: "req-captain-steal",
      document: "crown-and-dagger-rulebook",
      section: "2.3-captain-steal",
      description: "Steal claims Captain to take up to 2 coins from the opponent and opens a challenge window."
    },
    {
      id: "req-assassin",
      document: "crown-and-dagger-rulebook",
      section: "2.4-assassin",
      description: "Assassinate pays 3 coins up front, claims Assassin to remove 1 opponent influence, and opens a challenge window."
    },
    {
      id: "req-coup",
      document: "crown-and-dagger-rulebook",
      section: "2.5-coup",
      description: "Coup pays 7 coins to remove 1 opponent influence without a challenge window (mandatory at >=10 coins)."
    },
    {
      id: "req-challenges",
      document: "crown-and-dagger-rulebook",
      section: "3-challenges",
      description:
        "Challenging a bluff reveals 1 actor card and cancels the action; failing a challenge reveals 1 challenger card and resolves the action."
    },
    {
      id: "req-elimination",
      document: "crown-and-dagger-rulebook",
      section: "4-elimination",
      description: "A player with 0 unrevealed influence cards loses immediately."
    }
  ],
  ambiguities: [
    {
      id: "amb-card-loss",
      section: "4-elimination",
      question:
        "When losing 1 influence with 2 hidden cards remaining, does the player choose which card to reveal?",
      assumption:
        "Revealing the first unrevealed slot deterministically keeps the turn loop compact."
    }
  ],
  fixtures: [
    {
      id: "fixture-hidden-hands",
      description: "Players see their own hidden influence cards while opponent cards remain HIDDEN",
      requirementIds: ["req-setup"],
      run: (game) =>
        Effect.gen(function* () {
          const init = yield* initGame(game, { seed: 1 })
          const p1Obs = observeSnapshot(game, init.snapshot, Viewer.player("p1"), init.events)
          const pubObs = observeSnapshot(game, init.snapshot, Viewer.public, init.events)
          const p1State = p1Obs.observation as CrownAndDaggerObsContract
          const pubState = pubObs.observation as CrownAndDaggerObsContract
          if (p1State.players["p1"]!.cards.some((c) => c.role === "HIDDEN")) {
            throw new Error("p1 could not see own unrevealed cards")
          }
          if (p1State.players["p2"]!.cards.some((c) => c.role !== "HIDDEN")) {
            throw new Error("p1 leaked p2's hidden influence cards")
          }
          if (pubState.players["p1"]!.cards.some((c) => c.role !== "HIDDEN")) {
            throw new Error("Public viewer leaked p1's hidden influence cards")
          }
        }).pipe(Effect.provide(ChanceService.seeded))
    },
    {
      id: "fixture-income-unchallengeable",
      description: "Income immediately awards +1 coin and passes turn without opening a challenge window",
      requirementIds: ["req-income"],
      run: (game) =>
        Effect.gen(function* () {
          const init = yield* initGame(game, { seed: 2 })
          const s1 = yield* submitCommand(game, init.snapshot, {
            id: "inc-1",
            windowId: init.snapshot.pending[0]!.windowId,
            playerId: "p1",
            actionId: "income",
            payload: {}
          })
          const obs = observeSnapshot(game, s1.snapshot, Viewer.player("p1"), s1.events)
          if (obs.observation.players["p1"]!.coins !== 3) {
            throw new Error(`Expected p1 coins=3 after income, got ${obs.observation.players["p1"]!.coins}`)
          }
          if (s1.snapshot.pending[0]?.allowedActions.includes("challengeClaim")) {
            throw new Error("Income unexpectedly opened a challenge window")
          }
        }).pipe(Effect.provide(ChanceService.seeded))
    },
    {
      id: "fixture-bluff-caught",
      description: "Challenging a bluffed Duke Tax reveals 1 actor influence and cancels the +3 coins",
      requirementIds: ["req-duke-tax", "req-challenges"],
      run: (game) => {
        const fixedDeck = [
          "Assassin",
          "Contessa",
          "Duke",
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
            id: "f1",
            windowId: init.snapshot.pending[0]!.windowId,
            playerId: "p1",
            actionId: "tax",
            payload: {}
          })
          const s2 = yield* submitCommand(game, s1.snapshot, {
            id: "f2",
            windowId: s1.snapshot.pending[0]!.windowId,
            playerId: "p2",
            actionId: "challengeClaim",
            payload: {}
          })
          const obs = observeSnapshot(game, s2.snapshot, Viewer.public, s2.events)
          if (obs.observation.players["p1"]!.coins !== 2) {
            throw new Error(
              `Expected bluffed tax cancelled (coins=2), got ${obs.observation.players["p1"]!.coins}`
            )
          }
          if (obs.observation.players["p1"]!.aliveCount !== 1) {
            throw new Error("Expected bluffer p1 to lose 1 influence")
          }
        }).pipe(Effect.provide(ChanceService.fixed([fixedDeck])))
      }
    },
    {
      id: "fixture-truthful-challenge-and-elimination",
      description:
        "Failing two challenges against truthful role claims eliminates the challenger immediately",
      requirementIds: ["req-duke-tax", "req-challenges", "req-elimination"],
      run: (game) => {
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
          // Turn 1: p1 truthfully claims Duke -> p2 challenges and loses 1st influence; p1 gets +3g and draws Duke
          const s1 = yield* submitCommand(game, init.snapshot, {
            id: "e1",
            windowId: init.snapshot.pending[0]!.windowId,
            playerId: "p1",
            actionId: "tax",
            payload: {}
          })
          const s2 = yield* submitCommand(game, s1.snapshot, {
            id: "e2",
            windowId: s1.snapshot.pending[0]!.windowId,
            playerId: "p2",
            actionId: "challengeClaim",
            payload: {}
          })
          const midObs = observeSnapshot(game, s2.snapshot, Viewer.public, s2.events)
          if (
            midObs.observation.players["p1"]!.coins !== 5 ||
            midObs.observation.players["p2"]!.aliveCount !== 1
          ) {
            throw new Error("Truthful challenge punishment or +3 coins failed")
          }
          // Turn 2: p2 takes income
          const s3 = yield* submitCommand(game, s2.snapshot, {
            id: "e3",
            windowId: s2.snapshot.pending[0]!.windowId,
            playerId: "p2",
            actionId: "income",
            payload: {}
          })
          // Turn 3: p1 truthfully claims Duke again -> p2 challenges and loses 2nd influence -> p1 wins immediately
          const s4 = yield* submitCommand(game, s3.snapshot, {
            id: "e4",
            windowId: s3.snapshot.pending[0]!.windowId,
            playerId: "p1",
            actionId: "tax",
            payload: {}
          })
          const s5 = yield* submitCommand(game, s4.snapshot, {
            id: "e5",
            windowId: s4.snapshot.pending[0]!.windowId,
            playerId: "p2",
            actionId: "challengeClaim",
            payload: {}
          })
          const finalObs = observeSnapshot(game, s5.snapshot, Viewer.public, s5.events)
          if (s5.snapshot.status !== "finished" || finalObs.outcome?.winner !== "p1") {
            throw new Error(
              `Expected immediate elimination victory for p1, got status=${s5.snapshot.status}, winner=${String(finalObs.outcome?.winner)}`
            )
          }
        }).pipe(Effect.provide(ChanceService.fixed([fixedDeck])))
      }
    },
    {
      id: "fixture-steal-and-challenge",
      description:
        "Captain Steal transfers 2 coins when accepted, and cancels + punishes the actor when a bluff is challenged",
      requirementIds: ["req-captain-steal", "req-challenges"],
      run: (game) => {
        // p1=[Duke, Contessa] (no Captain), p2=[Captain, Assassin]
        const fixedDeck = [
          "Duke",
          "Contessa",
          "Captain",
          "Assassin",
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
          // Path A: p1 bluffs steal -> p2 challenges -> bluff caught, coins unchanged (2 vs 2), p1 loses 1 card
          const initA = yield* initGame(game)
          const a1 = yield* submitCommand(game, initA.snapshot, {
            id: "st-a1",
            windowId: initA.snapshot.pending[0]!.windowId,
            playerId: "p1",
            actionId: "steal",
            payload: {}
          })
          const a2 = yield* submitCommand(game, a1.snapshot, {
            id: "st-a2",
            windowId: a1.snapshot.pending[0]!.windowId,
            playerId: "p2",
            actionId: "challengeClaim",
            payload: {}
          })
          const obsA = observeSnapshot(
            game,
            a2.snapshot,
            Viewer.public,
            a2.events
          ).observation as CrownAndDaggerObsContract
          if (
            obsA.players["p1"]!.coins !== 2 ||
            obsA.players["p2"]!.coins !== 2 ||
            obsA.players["p1"]!.aliveCount !== 1
          ) {
            throw new Error(
              `Bluffed steal challenge failed: p1=${JSON.stringify(obsA.players["p1"])}, p2=${JSON.stringify(obsA.players["p2"])}`
            )
          }

          // Path B: p2 steals and p1 accepts -> p2 gains +2g (4g), p1 loses -2g (0g)
          const b1 = yield* submitCommand(game, a2.snapshot, {
            id: "st-b1",
            windowId: a2.snapshot.pending[0]!.windowId,
            playerId: "p2",
            actionId: "steal",
            payload: {}
          })
          const b2 = yield* submitCommand(game, b1.snapshot, {
            id: "st-b2",
            windowId: b1.snapshot.pending[0]!.windowId,
            playerId: "p1",
            actionId: "acceptClaim",
            payload: {}
          })
          const obsB = observeSnapshot(
            game,
            b2.snapshot,
            Viewer.public,
            b2.events
          ).observation as CrownAndDaggerObsContract
          if (obsB.players["p2"]!.coins !== 4 || obsB.players["p1"]!.coins !== 0) {
            throw new Error(
              `Accepted steal failed: p1=${obsB.players["p1"]!.coins}, p2=${obsB.players["p2"]!.coins}`
            )
          }
        }).pipe(Effect.provide(ChanceService.fixed([fixedDeck])))
      }
    },
    {
      id: "fixture-assassinate-and-challenge",
      description:
        "Assassinate pays 3 coins up front, removes 1 target card if accepted, and cancels target loss if a bluff is challenged",
      requirementIds: ["req-assassin", "req-challenges"],
      run: (game) => {
        // p1=[Duke, Contessa] (no Assassin), p2=[Assassin, Captain]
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
          // Turn 1: p1 income -> 3g
          const s1 = yield* submitCommand(game, init.snapshot, {
            id: "as-1",
            windowId: init.snapshot.pending[0]!.windowId,
            playerId: "p1",
            actionId: "income",
            payload: {}
          })
          // Turn 2: p2 income -> 3g
          const s2 = yield* submitCommand(game, s1.snapshot, {
            id: "as-2",
            windowId: s1.snapshot.pending[0]!.windowId,
            playerId: "p2",
            actionId: "income",
            payload: {}
          })
          // Turn 3: p1 bluffs assassinate (pays 3g up front -> 0g WHILE challenge window is open)
          const s3 = yield* submitCommand(game, s2.snapshot, {
            id: "as-3",
            windowId: s2.snapshot.pending[0]!.windowId,
            playerId: "p1",
            actionId: "assassinate",
            payload: {}
          })
          const obsDuringChallenge = observeSnapshot(
            game,
            s3.snapshot,
            Viewer.public,
            s3.events
          ).observation as CrownAndDaggerObsContract
          if (obsDuringChallenge.players["p1"]!.coins !== 0) {
            throw new Error(
              `Assassinate must deduct 3 coins up front before opponent responds; got coins=${obsDuringChallenge.players["p1"]!.coins}`
            )
          }
          // p2 challenges -> p1 loses 1 card, p2 keeps 2 cards
          const s4 = yield* submitCommand(game, s3.snapshot, {
            id: "as-4",
            windowId: s3.snapshot.pending[0]!.windowId,
            playerId: "p2",
            actionId: "challengeClaim",
            payload: {}
          })
          const obsMid = observeSnapshot(
            game,
            s4.snapshot,
            Viewer.public,
            s4.events
          ).observation as CrownAndDaggerObsContract
          if (
            obsMid.players["p1"]!.coins !== 0 ||
            obsMid.players["p1"]!.aliveCount !== 1 ||
            obsMid.players["p2"]!.aliveCount !== 2
          ) {
            throw new Error(
              `Bluffed assassinate challenge failed: p1=${JSON.stringify(obsMid.players["p1"])}, p2=${JSON.stringify(obsMid.players["p2"])}`
            )
          }
          // Turn 4: p2 assassinates p1 (pays 3g -> 0g), p1 accepts -> p1 eliminated -> p2 wins
          const s5 = yield* submitCommand(game, s4.snapshot, {
            id: "as-5",
            windowId: s4.snapshot.pending[0]!.windowId,
            playerId: "p2",
            actionId: "assassinate",
            payload: {}
          })
          const s6 = yield* submitCommand(game, s5.snapshot, {
            id: "as-6",
            windowId: s5.snapshot.pending[0]!.windowId,
            playerId: "p1",
            actionId: "acceptClaim",
            payload: {}
          })
          const obsEnd = observeSnapshot(game, s6.snapshot, Viewer.public, s6.events)
          if (s6.snapshot.status !== "finished" || obsEnd.outcome?.winner !== "p2") {
            throw new Error(
              `Accepted assassinate elimination failed: status=${s6.snapshot.status}, winner=${String(obsEnd.outcome?.winner)}`
            )
          }
        }).pipe(Effect.provide(ChanceService.fixed([fixedDeck])))
      }
    },
    {
      id: "fixture-coup-unchallengeable",
      description:
        "Coup is mandatory at >=10 coins (blocking income/other actions), costs 7 coins, cannot be challenged, and removes 1 opponent influence immediately",
      requirementIds: ["req-coup"],
      run: (game) => {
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
          const assertOnlyCoupLegal = (
            snap: Parameters<typeof submitCommand>[1],
            events: Parameters<typeof observeSnapshot>[3],
            label: string
          ) =>
            Effect.gen(function* () {
              const p1Obs = observeSnapshot(game, snap, Viewer.player("p1"), events)
              const legalActionIds = p1Obs.legalActions.map((g) => g.actionId)
              if (legalActionIds.length !== 1 || legalActionIds[0] !== "coup") {
                throw new Error(
                  `At ${label} only "coup" may be legal; got [${legalActionIds.join(", ")}]`
                )
              }
              for (const forbidden of ["income", "tax", "steal", "assassinate"] as const) {
                const rejected = yield* submitCommand(game, snap, {
                  id: `cp-forbid-${label}-${forbidden}`,
                  windowId: snap.pending[0]!.windowId,
                  playerId: "p1",
                  actionId: forbidden,
                  payload: {}
                }).pipe(
                  Effect.map(() => false),
                  Effect.catch(() => Effect.succeed(true))
                )
                if (!rejected) {
                  throw new Error(
                    `Action "${forbidden}" was unexpectedly accepted at ${label}`
                  )
                }
              }
            })

          // Case 1: Exactly 10 coins (2 -> 5 -> 8 via two taxes, then +2 via accepted steal = 10g)
          let at10 = yield* initGame(game)
          for (let i = 0; i < 2; i++) {
            at10 = yield* submitCommand(game, at10.snapshot, {
              id: `cp10-t-${i}`,
              windowId: at10.snapshot.pending[0]!.windowId,
              playerId: "p1",
              actionId: "tax",
              payload: {}
            })
            at10 = yield* submitCommand(game, at10.snapshot, {
              id: `cp10-a-${i}`,
              windowId: at10.snapshot.pending[0]!.windowId,
              playerId: "p2",
              actionId: "acceptClaim",
              payload: {}
            })
            at10 = yield* submitCommand(game, at10.snapshot, {
              id: `cp10-p2-${i}`,
              windowId: at10.snapshot.pending[0]!.windowId,
              playerId: "p2",
              actionId: "income",
              payload: {}
            })
          }
          at10 = yield* submitCommand(game, at10.snapshot, {
            id: "cp10-steal",
            windowId: at10.snapshot.pending[0]!.windowId,
            playerId: "p1",
            actionId: "steal",
            payload: {}
          })
          at10 = yield* submitCommand(game, at10.snapshot, {
            id: "cp10-steal-acc",
            windowId: at10.snapshot.pending[0]!.windowId,
            playerId: "p2",
            actionId: "acceptClaim",
            payload: {}
          })
          at10 = yield* submitCommand(game, at10.snapshot, {
            id: "cp10-p2-end",
            windowId: at10.snapshot.pending[0]!.windowId,
            playerId: "p2",
            actionId: "income",
            payload: {}
          })
          const obsAt10 = observeSnapshot(
            game,
            at10.snapshot,
            Viewer.public,
            at10.events
          ).observation as CrownAndDaggerObsContract
          if (obsAt10.players["p1"]!.coins !== 10) {
            throw new Error(`Expected p1 to reach exactly 10g, got ${obsAt10.players["p1"]!.coins}`)
          }
          yield* assertOnlyCoupLegal(at10.snapshot, at10.events, "10g")
          // Execute Coup at exactly 10g (10 - 7 = 3g, no challenge window, p2 drops to 1 alive card)
          const afterCoup10 = yield* submitCommand(game, at10.snapshot, {
            id: "cp10-coup",
            windowId: at10.snapshot.pending[0]!.windowId,
            playerId: "p1",
            actionId: "coup",
            payload: {}
          })
          if (afterCoup10.snapshot.pending[0]?.allowedActions.includes("challengeClaim")) {
            throw new Error("Coup at 10g unexpectedly opened a challenge window")
          }
          const obsAfter10 = observeSnapshot(
            game,
            afterCoup10.snapshot,
            Viewer.public,
            afterCoup10.events
          ).observation as CrownAndDaggerObsContract
          if (obsAfter10.players["p1"]!.coins !== 3 || obsAfter10.players["p2"]!.aliveCount !== 1) {
            throw new Error(
              `Coup at 10g resolution failed: p1=${JSON.stringify(obsAfter10.players["p1"])}, p2=${JSON.stringify(obsAfter10.players["p2"])}`
            )
          }

          // Case 2: Above threshold (11 coins via three unchallenged Duke taxes: 2 -> 5 -> 8 -> 11g)
          let cur = yield* initGame(game)
          for (let i = 0; i < 3; i++) {
            cur = yield* submitCommand(game, cur.snapshot, {
              id: `cp-t-${i}`,
              windowId: cur.snapshot.pending[0]!.windowId,
              playerId: "p1",
              actionId: "tax",
              payload: {}
            })
            cur = yield* submitCommand(game, cur.snapshot, {
              id: `cp-a-${i}`,
              windowId: cur.snapshot.pending[0]!.windowId,
              playerId: "p2",
              actionId: "acceptClaim",
              payload: {}
            })
            cur = yield* submitCommand(game, cur.snapshot, {
              id: `cp-p2-${i}`,
              windowId: cur.snapshot.pending[0]!.windowId,
              playerId: "p2",
              actionId: "income",
              payload: {}
            })
          }
          yield* assertOnlyCoupLegal(cur.snapshot, cur.events, "11g")

          // p1 executes mandatory Coup (11 - 7 = 4g), no challenge window, p2 drops to 1 alive card
          cur = yield* submitCommand(game, cur.snapshot, {
            id: "cp-coup",
            windowId: cur.snapshot.pending[0]!.windowId,
            playerId: "p1",
            actionId: "coup",
            payload: {}
          })
          if (cur.snapshot.pending[0]?.allowedActions.includes("challengeClaim")) {
            throw new Error("Coup unexpectedly opened a challenge window")
          }
          const obs = observeSnapshot(
            game,
            cur.snapshot,
            Viewer.public,
            cur.events
          ).observation as CrownAndDaggerObsContract
          if (obs.players["p1"]!.coins !== 4 || obs.players["p2"]!.aliveCount !== 1) {
            throw new Error(
              `Coup resolution failed: p1=${JSON.stringify(obs.players["p1"])}, p2=${JSON.stringify(obs.players["p2"])}`
            )
          }
        }).pipe(Effect.provide(ChanceService.fixed([fixedDeck, fixedDeck])))
      }
    }
  ]
}

export const SpiceGuildRulebook: RulebookSpec<any, any> = {
  id: "spice-guild-v1",
  title: "Spice Guild Exchange (Double-Auction Call Market)",
  summary:
    "3-merchant commodity market with stochastic harvest shocks, private editable limit orders, uniform call-market price clearing, and daily deadlines (see docs/benchmarks/spice-guild-exchange.md).",
  requirements: [
    {
      id: "req-harvest",
      document: "spice-guild-rulebook",
      section: "1-harvest",
      description:
        "Each trading day begins with a stochastic harvest report shifting reference price."
    },
    {
      id: "req-private-orders",
      document: "spice-guild-rulebook",
      section: "2-orders",
      description: "Merchants submit private editable buy/sell limit orders or hold."
    },
    {
      id: "req-uniform-clearing",
      document: "spice-guild-rulebook",
      section: "3-clearing",
      description:
        "Crossing buy/sell orders clear at a uniform midpoint clearing price by price-time priority, with deadline timeouts defaulting to hold."
    },
    {
      id: "req-valuation",
      document: "spice-guild-rulebook",
      section: "4-valuation",
      description: "Final standing ranks merchants by total NAV (gold + spice * final reference price)."
    }
  ],
  ambiguities: [
    {
      id: "amb-midpoint-rounding",
      section: "3-clearing",
      question: "How should half-gold midpoint clearing prices round?",
      assumption:
        "Floor integer division `Math.floor((marginalBid + marginalAsk) / 2)` keeps all balances exact integers."
    }
  ],
  fixtures: [
    {
      id: "fixture-harvest-shock",
      description: "Harvest report shifts the daily reference price (+3 on shortage, -2 on bumper)",
      requirementIds: ["req-harvest"],
      run: (game) =>
        Effect.gen(function* () {
          const init = yield* initGame(game)
          const obs = observeSnapshot(game, init.snapshot, Viewer.public, init.events)
          if (obs.observation.lastHarvest !== "shortage" || obs.observation.referencePrice !== 9) {
            throw new Error(
              `Expected shortage referencePrice=9, got harvest=${obs.observation.lastHarvest}, ref=${obs.observation.referencePrice}`
            )
          }
        }).pipe(Effect.provide(ChanceService.fixed(["shortage", "steady", "steady"])))
    },
    {
      id: "fixture-order-secrecy-and-edit",
      description:
        "Private limit orders remain hidden from other merchants and editable replacements govern settlement",
      requirementIds: ["req-private-orders"],
      run: (game) =>
        Effect.gen(function* () {
          const init = yield* initGame(game)
          const win = init.snapshot.pending[0]!
          const afterInitial = yield* submitCommand(game, init.snapshot, {
            id: "o1-init",
            windowId: win.windowId,
            playerId: "m1",
            actionId: "postOrder",
            payload: { side: "buy", limitPrice: 4, quantity: 1 }
          })
          const m2Obs1 = observeSnapshot(
            game,
            afterInitial.snapshot,
            Viewer.player("m2"),
            afterInitial.events
          )
          if (Object.keys(m2Obs1.pendingWindows[0]!.submissions ?? {}).length !== 0) {
            throw new Error("m2 observed m1's initial private limit order before clearing")
          }
          // Replace m1's order before closing bell
          const afterEdit = yield* submitCommand(game, afterInitial.snapshot, {
            id: "o1-edit",
            windowId: win.windowId,
            playerId: "m1",
            actionId: "postOrder",
            payload: { side: "buy", limitPrice: 8, quantity: 1 }
          })
          const m2Obs2 = observeSnapshot(
            game,
            afterEdit.snapshot,
            Viewer.player("m2"),
            afterEdit.events
          )
          if (Object.keys(m2Obs2.pendingWindows[0]!.submissions ?? {}).length !== 0) {
            throw new Error("m2 observed m1's edited private limit order before clearing")
          }
          // Clear against m2 sell @ 4g and m3 hold -> replacement buy @ 8g settles at midpoint 6g (not 4g)
          const afterM2 = yield* submitCommand(game, afterEdit.snapshot, {
            id: "o2-sell",
            windowId: win.windowId,
            playerId: "m2",
            actionId: "postOrder",
            payload: { side: "sell", limitPrice: 4, quantity: 1 }
          })
          const afterM3 = yield* submitCommand(game, afterM2.snapshot, {
            id: "o3-hold",
            windowId: win.windowId,
            playerId: "m3",
            actionId: "postOrder",
            payload: { side: "hold", limitPrice: 0, quantity: 0 }
          })
          const clearedObs = observeSnapshot(
            game,
            afterM3.snapshot,
            Viewer.public,
            afterM3.events
          ).observation as SpiceGuildObsContract
          const trade = clearedObs.tradeTape[0]
          if (!trade || trade.price !== 6 || trade.buyerId !== "m1" || trade.sellerId !== "m2") {
            throw new Error(
              `Expected edited replacement order to settle at 6g, got ${JSON.stringify(trade)}`
            )
          }
        }).pipe(Effect.provide(ChanceService.fixed(["steady", "steady", "steady"])))
    },
    {
      id: "fixture-multi-unit-order",
      description:
        "Valid 3-unit buy and sell orders within gold and spice limits are accepted and clear all 3 units",
      requirementIds: ["req-private-orders", "req-uniform-clearing"],
      run: (game) =>
        Effect.gen(function* () {
          const init = yield* initGame(game)
          const win = init.snapshot.pending[0]!
          // m1 has 20g (buys 3 @ 6g = 18g <= 20g); m3 has 3 spice (sells 3 @ 6g)
          const s1 = yield* submitCommand(game, init.snapshot, {
            id: "mu-1",
            windowId: win.windowId,
            playerId: "m1",
            actionId: "postOrder",
            payload: { side: "buy", limitPrice: 6, quantity: 3 }
          })
          const s2 = yield* submitCommand(game, s1.snapshot, {
            id: "mu-2",
            windowId: win.windowId,
            playerId: "m3",
            actionId: "postOrder",
            payload: { side: "sell", limitPrice: 6, quantity: 3 }
          })
          const s3 = yield* submitCommand(game, s2.snapshot, {
            id: "mu-3",
            windowId: win.windowId,
            playerId: "m2",
            actionId: "postOrder",
            payload: { side: "hold", limitPrice: 0, quantity: 0 }
          })
          const obs = observeSnapshot(
            game,
            s3.snapshot,
            Viewer.public,
            s3.events
          ).observation as SpiceGuildObsContract
          const totalQty = obs.tradeTape.reduce((acc, t) => acc + t.quantity, 0)
          if (
            totalQty !== 3 ||
            obs.merchants["m1"]!.gold !== 2 ||
            obs.merchants["m1"]!.spice !== 6 ||
            obs.merchants["m3"]!.spice !== 0
          ) {
            throw new Error(
              `Expected 3-unit order to clear fully, got totalQty=${totalQty}, m1=${JSON.stringify(obs.merchants["m1"])}, m3=${JSON.stringify(obs.merchants["m3"])}`
            )
          }
        }).pipe(Effect.provide(ChanceService.fixed(["steady", "steady", "steady"])))
    },
    {
      id: "fixture-uniform-clearing",
      description: "Crossing buy (8g) and sell (4g) orders clear at uniform midpoint price 6g",
      requirementIds: ["req-uniform-clearing"],
      run: (game) =>
        Effect.gen(function* () {
          const init = yield* initGame(game)
          const win = init.snapshot.pending[0]!
          const s1 = yield* submitCommand(game, init.snapshot, {
            id: "u1",
            windowId: win.windowId,
            playerId: "m1",
            actionId: "postOrder",
            payload: { side: "buy", limitPrice: 8, quantity: 1 }
          })
          const s2 = yield* submitCommand(game, s1.snapshot, {
            id: "u2",
            windowId: win.windowId,
            playerId: "m2",
            actionId: "postOrder",
            payload: { side: "sell", limitPrice: 4, quantity: 1 }
          })
          const s3 = yield* triggerDeadline(game, s2.snapshot, {
            id: "u3-dl",
            windowId: win.windowId,
            observedAtMs: win.deadlineAtMs!
          })
          const obs = observeSnapshot(game, s3.snapshot, Viewer.public, s3.events)
          const trade = obs.observation.tradeTape[0]
          if (!trade || trade.price !== 6 || trade.buyerId !== "m1" || trade.sellerId !== "m2") {
            throw new Error(`Unexpected clearing trade: ${JSON.stringify(trade)}`)
          }
        }).pipe(Effect.provide(ChanceService.fixed(["steady", "steady", "steady"])))
    },
    {
      id: "fixture-non-crossing-and-nav-valuation",
      description:
        "Non-crossing orders produce zero trades and final NAV ranks merchants accurately after closing day",
      requirementIds: ["req-uniform-clearing", "req-valuation"],
      run: (game) =>
        Effect.gen(function* () {
          const init = yield* initGame(game)
          const w1 = init.snapshot.pending[0]!
          const s1 = yield* submitCommand(game, init.snapshot, {
            id: "n1",
            windowId: w1.windowId,
            playerId: "m1",
            actionId: "postOrder",
            payload: { side: "buy", limitPrice: 4, quantity: 1 }
          })
          const s2 = yield* submitCommand(game, s1.snapshot, {
            id: "n2",
            windowId: w1.windowId,
            playerId: "m2",
            actionId: "postOrder",
            payload: { side: "sell", limitPrice: 8, quantity: 1 }
          })
          let cur = yield* submitCommand(game, s2.snapshot, {
            id: "n3",
            windowId: w1.windowId,
            playerId: "m3",
            actionId: "postOrder",
            payload: { side: "hold", limitPrice: 0, quantity: 0 }
          })
          const obsDay2 = observeSnapshot(game, cur.snapshot, Viewer.public, cur.events)
          if (obsDay2.observation.tradeTape.length !== 0) {
            throw new Error("Non-crossing orders should not clear")
          }
          // Close remaining days via deadlines until finished
          let guard = 0
          while (cur.snapshot.status === "waiting" && guard < 10) {
            guard++
            const w = cur.snapshot.pending[0]!
            cur = yield* triggerDeadline(game, cur.snapshot, {
              id: `close-${guard}`,
              windowId: w.windowId,
              observedAtMs: w.deadlineAtMs!
            })
          }
          const finalObs = observeSnapshot(game, cur.snapshot, Viewer.public, cur.events)
          if (cur.snapshot.status !== "finished" || !finalObs.outcome) {
            throw new Error("Exchange did not finish cleanly after final trading day")
          }
          const ref = finalObs.observation.referencePrice
          const expectedM3Nav =
            finalObs.observation.merchants["m3"]!.gold +
            finalObs.observation.merchants["m3"]!.spice * ref
          if (
            finalObs.outcome.winner !== "m3" ||
            finalObs.outcome.scores?.["m3"] !== expectedM3Nav
          ) {
            throw new Error(
              `Expected m3 to win with NAV ${expectedM3Nav}, got ${JSON.stringify(finalObs.outcome)}`
            )
          }
        }).pipe(Effect.provide(ChanceService.fixed(["steady", "steady", "steady"])))
    }
  ]
}

export const HELD_OUT_RULEBOOKS = {
  "crown-and-dagger": CrownAndDaggerRulebook,
  "spice-guild-exchange": SpiceGuildRulebook
} as const

export type HeldOutRulebookKey = keyof typeof HELD_OUT_RULEBOOKS
