import { Effect, Schema } from "effect"
import { defineAction } from "../actions/index.js"
import {
  defineGameSync,
  type GameDefinition
} from "../core/definition.js"
import { EventVisibility, type DomainEventInput, type Json } from "../core/types.js"
import { Flow } from "../flow/index.js"
import { Distribution } from "../probability/index.js"
import { CrownAndDaggerRulebook } from "../benchmark/held-out.js"

// ---------------------------------------------------------------------------
// Held-Out Stage 7 Benchmark Scenario 1:
// "Crown & Dagger" — Coup-Style Hidden-Role Bluffing & Challenge Duel
// ---------------------------------------------------------------------------

export const RoleCardSchema = Schema.Literals([
  "Duke",
  "Assassin",
  "Captain",
  "Contessa"
])

export type RoleCard = typeof RoleCardSchema["Type"]

export const InfluenceSlotSchema = Schema.Struct({
  role: RoleCardSchema,
  revealed: Schema.Boolean
})

export type InfluenceSlot = typeof InfluenceSlotSchema["Type"]

export const CoupPlayerSchema = Schema.Struct({
  id: Schema.String,
  coins: Schema.Int,
  cards: Schema.Array(InfluenceSlotSchema)
})

export type CoupPlayer = typeof CoupPlayerSchema["Type"]

export const PendingClaimSchema = Schema.Struct({
  actorId: Schema.String,
  targetId: Schema.String,
  action: Schema.Literals(["income", "tax", "steal", "assassinate", "coup"]),
  claimedRole: Schema.NullOr(RoleCardSchema),
  challenged: Schema.Boolean,
  cancelled: Schema.Boolean
})

export type PendingClaim = typeof PendingClaimSchema["Type"]

export const CoupLiteWorldSchema = Schema.Struct({
  players: Schema.Array(Schema.String),
  stateByPlayer: Schema.Record(Schema.String, CoupPlayerSchema),
  deck: Schema.Array(RoleCardSchema),
  activeIndex: Schema.Int,
  turn: Schema.Int,
  maxTurns: Schema.Int,
  pendingClaim: Schema.NullOr(PendingClaimSchema),
  log: Schema.Array(Schema.String)
})

export type CoupLiteWorld = typeof CoupLiteWorldSchema["Type"]

export interface CoupLiteObservation {
  readonly turn: number
  readonly maxTurns: number
  readonly activePlayer: string
  readonly deckCount: number
  readonly pendingClaim: PendingClaim | null
  readonly players: Readonly<
    Record<
      string,
      {
        readonly id: string
        readonly coins: number
        readonly aliveCount: number
        readonly cards: readonly {
          readonly role: RoleCard | "HIDDEN"
          readonly revealed: boolean
        }[]
      }
    >
  >
  readonly log: readonly string[]
}

const FULL_COURT_DECK: readonly RoleCard[] = [
  "Duke",
  "Duke",
  "Duke",
  "Assassin",
  "Assassin",
  "Assassin",
  "Captain",
  "Captain",
  "Captain",
  "Contessa",
  "Contessa",
  "Contessa"
]

const EmptyPayloadSchema = Schema.Struct({})

const aliveCardCount = (p: CoupPlayer): number =>
  p.cards.filter((c) => !c.revealed).length

const opponentIdOf = (world: CoupLiteWorld, playerId: string): string =>
  world.players[0] === playerId ? world.players[1]! : world.players[0]!

const loseOneInfluence = (player: CoupPlayer): {
  readonly player: CoupPlayer
  readonly revealedRole: RoleCard | null
} => {
  const idx = player.cards.findIndex((c) => !c.revealed)
  if (idx === -1) return { player, revealedRole: null }
  const role = player.cards[idx]!.role
  const nextCards = player.cards.map((c, i) =>
    i === idx ? { ...c, revealed: true } : c
  )
  return {
    player: { ...player, cards: nextCards },
    revealedRole: role
  }
}

const isCoupOver = (world: CoupLiteWorld): boolean =>
  world.turn > world.maxTurns ||
  world.players.some((pid) => aliveCardCount(world.stateByPlayer[pid]!) === 0)

export const makeCoupLiteGame = (config?: {
  readonly maxTurns?: number
}): GameDefinition<CoupLiteWorld, CoupLiteObservation> => {
  const maxTurns = config?.maxTurns ?? 20

  const incomeAction = defineAction<CoupLiteWorld, Record<string, never>>({
    id: "income",
    description: "Take 1 coin from the treasury (honest, cannot be challenged)",
    source: { document: "crown-and-dagger-rulebook", section: "2.1-income" },
    paramsSchema: EmptyPayloadSchema,
    isAvailable: (w, pid) => (w.stateByPlayer[pid]?.coins ?? 0) < 10,
    legalPayloads: (w, pid) => ((w.stateByPlayer[pid]?.coins ?? 0) < 10 ? [{}] : []),
    validate: (w, pid) =>
      (w.stateByPlayer[pid]?.coins ?? 0) < 10
        ? { ok: true }
        : { ok: false, reason: "Must Coup when holding 10 or more coins" },
    apply: (w, pid) => ({
      world: {
        ...w,
        pendingClaim: {
          actorId: pid,
          targetId: opponentIdOf(w, pid),
          action: "income",
          claimedRole: null,
          challenged: false,
          cancelled: false
        }
      },
      events: [{ type: "ActionDeclared", payload: { actorId: pid, action: "income" } }]
    }),
    formatPayload: () => "income"
  })

  const taxAction = defineAction<CoupLiteWorld, Record<string, never>>({
    id: "tax",
    description: "Claim Duke to take 3 coins (may be challenged)",
    source: { document: "crown-and-dagger-rulebook", section: "2.2-duke-tax" },
    paramsSchema: EmptyPayloadSchema,
    isAvailable: (w, pid) => (w.stateByPlayer[pid]?.coins ?? 0) < 10,
    legalPayloads: (w, pid) => ((w.stateByPlayer[pid]?.coins ?? 0) < 10 ? [{}] : []),
    validate: (w, pid) =>
      (w.stateByPlayer[pid]?.coins ?? 0) < 10
        ? { ok: true }
        : { ok: false, reason: "Must Coup when holding 10 or more coins" },
    apply: (w, pid) => ({
      world: {
        ...w,
        pendingClaim: {
          actorId: pid,
          targetId: opponentIdOf(w, pid),
          action: "tax",
          claimedRole: "Duke",
          challenged: false,
          cancelled: false
        }
      },
      events: [
        { type: "RoleClaimed", payload: { actorId: pid, action: "tax", claimedRole: "Duke" } }
      ]
    }),
    formatPayload: () => "claim Duke (Tax +3)"
  })

  const stealAction = defineAction<CoupLiteWorld, Record<string, never>>({
    id: "steal",
    description: "Claim Captain to steal up to 2 coins from opponent (may be challenged)",
    source: { document: "crown-and-dagger-rulebook", section: "2.3-captain-steal" },
    paramsSchema: EmptyPayloadSchema,
    isAvailable: (w, pid) => {
      const opp = w.stateByPlayer[opponentIdOf(w, pid)]!
      return (w.stateByPlayer[pid]?.coins ?? 0) < 10 && opp.coins > 0
    },
    legalPayloads: (w, pid) => {
      const opp = w.stateByPlayer[opponentIdOf(w, pid)]!
      return (w.stateByPlayer[pid]?.coins ?? 0) < 10 && opp.coins > 0 ? [{}] : []
    },
    validate: (w, pid) => {
      if ((w.stateByPlayer[pid]?.coins ?? 0) >= 10) {
        return { ok: false, reason: "Must Coup when holding 10 or more coins" }
      }
      if ((w.stateByPlayer[opponentIdOf(w, pid)]?.coins ?? 0) <= 0) {
        return { ok: false, reason: "Opponent has no coins to steal" }
      }
      return { ok: true }
    },
    apply: (w, pid) => ({
      world: {
        ...w,
        pendingClaim: {
          actorId: pid,
          targetId: opponentIdOf(w, pid),
          action: "steal",
          claimedRole: "Captain",
          challenged: false,
          cancelled: false
        }
      },
      events: [
        {
          type: "RoleClaimed",
          payload: { actorId: pid, action: "steal", claimedRole: "Captain" }
        }
      ]
    }),
    formatPayload: () => "claim Captain (Steal 2)"
  })

  const assassinateAction = defineAction<CoupLiteWorld, Record<string, never>>({
    id: "assassinate",
    description: "Pay 3 coins and claim Assassin to eliminate 1 opponent influence (may be challenged)",
    source: { document: "crown-and-dagger-rulebook", section: "2.4-assassin" },
    paramsSchema: EmptyPayloadSchema,
    isAvailable: (w, pid) => {
      const c = w.stateByPlayer[pid]?.coins ?? 0
      return c >= 3 && c < 10
    },
    legalPayloads: (w, pid) => {
      const c = w.stateByPlayer[pid]?.coins ?? 0
      return c >= 3 && c < 10 ? [{}] : []
    },
    validate: (w, pid) => {
      const c = w.stateByPlayer[pid]?.coins ?? 0
      if (c >= 10) return { ok: false, reason: "Must Coup when holding 10 or more coins" }
      if (c < 3) return { ok: false, reason: "Assassinate requires 3 coins" }
      return { ok: true }
    },
    apply: (w, pid) => {
      const actor = w.stateByPlayer[pid]!
      return {
        world: {
          ...w,
          stateByPlayer: {
            ...w.stateByPlayer,
            [pid]: { ...actor, coins: actor.coins - 3 }
          },
          pendingClaim: {
            actorId: pid,
            targetId: opponentIdOf(w, pid),
            action: "assassinate",
            claimedRole: "Assassin",
            challenged: false,
            cancelled: false
          }
        },
        events: [
          {
            type: "RoleClaimed",
            payload: { actorId: pid, action: "assassinate", claimedRole: "Assassin" }
          }
        ]
      }
    },
    formatPayload: () => "claim Assassin (-3g)"
  })

  const coupAction = defineAction<CoupLiteWorld, Record<string, never>>({
    id: "coup",
    description: "Pay 7 coins to launch an unchallengeable Coup removing 1 opponent influence",
    source: { document: "crown-and-dagger-rulebook", section: "2.5-coup" },
    paramsSchema: EmptyPayloadSchema,
    isAvailable: (w, pid) => (w.stateByPlayer[pid]?.coins ?? 0) >= 7,
    legalPayloads: (w, pid) => ((w.stateByPlayer[pid]?.coins ?? 0) >= 7 ? [{}] : []),
    validate: (w, pid) =>
      (w.stateByPlayer[pid]?.coins ?? 0) >= 7
        ? { ok: true }
        : { ok: false, reason: "Coup requires 7 coins" },
    apply: (w, pid) => {
      const actor = w.stateByPlayer[pid]!
      return {
        world: {
          ...w,
          stateByPlayer: {
            ...w.stateByPlayer,
            [pid]: { ...actor, coins: actor.coins - 7 }
          },
          pendingClaim: {
            actorId: pid,
            targetId: opponentIdOf(w, pid),
            action: "coup",
            claimedRole: null,
            challenged: false,
            cancelled: false
          }
        },
        events: [{ type: "ActionDeclared", payload: { actorId: pid, action: "coup" } }]
      }
    },
    formatPayload: () => "launch Coup (-7g)"
  })

  const challengeClaimAction = defineAction<CoupLiteWorld, Record<string, never>>({
    id: "challengeClaim",
    description: "Challenge the active player's role claim — bluffer loses 1 influence & cancels; truthful actor replaces card & challenger loses 1 influence",
    source: { document: "crown-and-dagger-rulebook", section: "3-challenges" },
    paramsSchema: EmptyPayloadSchema,
    legalPayloads: () => [{}],
    apply: (w, challengerId) => {
      const claim = w.pendingClaim!
      const actor = w.stateByPlayer[claim.actorId]!
      const challenger = w.stateByPlayer[challengerId]!
      const roleIdx = actor.cards.findIndex(
        (c) => !c.revealed && c.role === claim.claimedRole
      )

      if (roleIdx !== -1) {
        // Actor proved the claim! Swap proven card to bottom of deck, draw top replacement, challenger loses 1 influence
        const provenRole = actor.cards[roleIdx]!.role
        const drawnRole = w.deck[0] ?? provenRole
        const nextDeck = [...w.deck.slice(1), provenRole]
        const nextActorCards = actor.cards.map((c, idx) =>
          idx === roleIdx ? { role: drawnRole, revealed: false } : c
        )
        const lost = loseOneInfluence(challenger)
        return {
          world: {
            ...w,
            deck: nextDeck,
            stateByPlayer: {
              ...w.stateByPlayer,
              [actor.id]: { ...actor, cards: nextActorCards },
              [challenger.id]: lost.player
            },
            pendingClaim: {
              ...claim,
              challenged: true,
              cancelled: false
            },
            log: [
              ...w.log,
              `${challenger.id} challenged ${actor.id}'s ${claim.claimedRole} and LOST (${lost.revealedRole} revealed)!`
            ]
          },
          events: [
            {
              type: "ChallengeFailed",
              payload: {
                challengerId,
                actorId: actor.id,
                provenRole,
                challengerLostRole: lost.revealedRole
              }
            }
          ]
        }
      }

      // Actor was bluffing! Actor loses 1 influence and claim is cancelled!
      const lost = loseOneInfluence(actor)
      return {
        world: {
          ...w,
          stateByPlayer: {
            ...w.stateByPlayer,
            [actor.id]: lost.player
          },
          pendingClaim: {
            ...claim,
            challenged: true,
            cancelled: true
          },
          log: [
            ...w.log,
            `${challenger.id} caught ${actor.id} bluffing ${claim.claimedRole}! ${actor.id} loses ${lost.revealedRole}.`
          ]
        },
        events: [
          {
            type: "BluffCaught",
            payload: {
              challengerId,
              actorId: actor.id,
              claimedRole: claim.claimedRole,
              actorLostRole: lost.revealedRole
            }
          }
        ]
      }
    },
    formatPayload: () => "challenge"
  })

  const acceptClaimAction = defineAction<CoupLiteWorld, Record<string, never>>({
    id: "acceptClaim",
    description: "Allow the claimed role action to proceed unchallenged",
    source: { document: "crown-and-dagger-rulebook", section: "3-challenges" },
    paramsSchema: EmptyPayloadSchema,
    legalPayloads: () => [{}],
    apply: (w, defenderId) => ({
      world: w,
      events: [{ type: "ClaimAccepted", payload: { defenderId } }]
    }),
    formatPayload: () => "accept"
  })

  return defineGameSync<CoupLiteWorld, CoupLiteObservation>({
    id: "coup-lite",
    version: "1.0.0",
    description:
      "Hidden-role bluffing and challenge duel (Crown & Dagger) using Distribution.permutation, Flow.interrupt challenges, and asymmetric InformationPolicy.",
    worldSchema: CoupLiteWorldSchema,
    initialWorld: () => ({
      players: ["p1", "p2"],
      stateByPlayer: {
        p1: { id: "p1", coins: 2, cards: [] },
        p2: { id: "p2", coins: 2, cards: [] }
      },
      deck: [...FULL_COURT_DECK],
      activeIndex: 0,
      turn: 1,
      maxTurns,
      pendingClaim: null,
      log: ["Court session opened."]
    }),
    flow: Flow.sequence(
      "coupRoot",
      Flow.chance("dealCourtDeck", {
        distributionId: "courtShuffle",
        handlerId: "dealHands"
      }),
      Flow.until("coupLoop", {
        predicateId: "isCoupOver",
        maxIterations: 100,
        body: Flow.sequence(
          "coupTurn",
          Flow.decision("chooseCoupAction", "declareTurnAction"),
          Flow.interrupt("challengeInterrupt", {
            predicateId: "isClaimChallengeable",
            specId: "respondToClaim",
            cancelledPredicateId: "isClaimCancelled",
            body: Flow.transition("resolveClaimStep", "resolveClaim"),
            onCancel: Flow.transition("clearCancelledStep", "clearCancelledClaim")
          }),
          Flow.transition("advanceCoupTurnStep", "advanceCoupTurn")
        )
      }),
      Flow.complete("coupComplete")
    ),
    actions: [
      incomeAction,
      taxAction,
      stealAction,
      assassinateAction,
      coupAction,
      challengeClaimAction,
      acceptClaimAction
    ],
    decisions: [
      {
        id: "declareTurnAction",
        description: "Active player chooses Income, Tax (Duke), Steal (Captain), Assassinate (Assassin), or Coup",
        source: { document: "crown-and-dagger-rulebook", section: "2-actions" },
        participants: (w) => [w.players[w.activeIndex]!],
        actions: ["income", "tax", "steal", "assassinate", "coup"]
      },
      {
        id: "respondToClaim",
        description: "Opponent decides whether to challenge or accept the claimed role",
        source: { document: "crown-and-dagger-rulebook", section: "3-challenges" },
        participants: (w) => [w.pendingClaim!.targetId],
        actions: ["challengeClaim", "acceptClaim"]
      }
    ],
    distributions: [
      Distribution.permutation(
        "courtShuffle",
        FULL_COURT_DECK,
        RoleCardSchema as unknown as Schema.Codec<RoleCard, Json, never, never>,
        "Shuffles the 12-card Court Deck before dealing 2 hidden influence cards to each player"
      )
    ],
    chanceHandlers: [
      {
        id: "dealHands",
        description: "Deals 2 hidden influence cards to each player from the shuffled Court Deck",
        source: { document: "crown-and-dagger-rulebook", section: "1-setup" },
        chanceEventVisibility: EventVisibility.privileged({ dealt: true }),
        apply: (world, shuffled: readonly RoleCard[]) => ({
          world: {
            ...world,
            stateByPlayer: {
              p1: {
                ...world.stateByPlayer["p1"]!,
                cards: [
                  { role: shuffled[0]!, revealed: false },
                  { role: shuffled[1]!, revealed: false }
                ]
              },
              p2: {
                ...world.stateByPlayer["p2"]!,
                cards: [
                  { role: shuffled[2]!, revealed: false },
                  { role: shuffled[3]!, revealed: false }
                ]
              }
            },
            deck: [...shuffled.slice(4)],
            log: [...world.log, "Each noble received 2 secret influence cards."]
          },
          events: [
            {
              type: "InfluenceDealt",
              payload: { cardsPerPlayer: 2 }
            }
          ]
        })
      }
    ],
    predicates: [
      {
        id: "isCoupOver",
        description: "True when a noble loses all influence or maxTurns elapses",
        evaluate: isCoupOver
      },
      {
        id: "isClaimChallengeable",
        description: "True when the declared action claims a hidden role",
        evaluate: (w) => w.pendingClaim?.claimedRole !== null
      },
      {
        id: "isClaimCancelled",
        description: "True when a successful challenge caught a bluff",
        evaluate: (w) => w.pendingClaim?.cancelled === true
      }
    ],
    transitions: [
      {
        id: "resolveClaim",
        description: "Executes an uncancelled action (Income, Tax, Steal, Assassinate, or Coup)",
        source: { document: "crown-and-dagger-rulebook", section: "4-elimination" },
        apply: (world) => {
          const claim = world.pendingClaim
          if (!claim) return { world }
          const actor = world.stateByPlayer[claim.actorId]!
          const target = world.stateByPlayer[claim.targetId]!
          const events: DomainEventInput[] = []

          if (claim.action === "income") {
            return {
              world: {
                ...world,
                stateByPlayer: {
                  ...world.stateByPlayer,
                  [actor.id]: { ...actor, coins: actor.coins + 1 }
                },
                pendingClaim: null,
                log: [...world.log, `${actor.id} took 1 coin (Income).`]
              },
              events: [{ type: "CoinsChanged", payload: { playerId: actor.id, delta: 1 } }]
            }
          }

          if (claim.action === "tax") {
            return {
              world: {
                ...world,
                stateByPlayer: {
                  ...world.stateByPlayer,
                  [actor.id]: { ...actor, coins: actor.coins + 3 }
                },
                pendingClaim: null,
                log: [...world.log, `${actor.id} collected 3 coins (Duke Tax).`]
              },
              events: [{ type: "CoinsChanged", payload: { playerId: actor.id, delta: 3 } }]
            }
          }

          if (claim.action === "steal") {
            const stolen = Math.min(2, target.coins)
            return {
              world: {
                ...world,
                stateByPlayer: {
                  ...world.stateByPlayer,
                  [actor.id]: { ...actor, coins: actor.coins + stolen },
                  [target.id]: { ...target, coins: target.coins - stolen }
                },
                pendingClaim: null,
                log: [...world.log, `${actor.id} stole ${stolen} coin(s) from ${target.id}.`]
              },
              events: [
                {
                  type: "CoinsStolen",
                  payload: { from: target.id, to: actor.id, amount: stolen }
                }
              ]
            }
          }

          // Assassinate or Coup removes 1 influence from target (if still alive)
          const lost = loseOneInfluence(target)
          events.push({
            type: "InfluenceLost",
            payload: {
              playerId: target.id,
              cause: claim.action,
              revealedRole: lost.revealedRole
            }
          })
          return {
            world: {
              ...world,
              stateByPlayer: {
                ...world.stateByPlayer,
                [target.id]: lost.player
              },
              pendingClaim: null,
              log: [
                ...world.log,
                `${actor.id}'s ${claim.action} forced ${target.id} to reveal ${lost.revealedRole ?? "nothing"}.`
              ]
            },
            events
          }
        }
      },
      {
        id: "clearCancelledClaim",
        description: "Clears a bluffed action after a successful challenge",
        source: { document: "crown-and-dagger-rulebook", section: "3-challenges" },
        apply: (world) => ({
          world: { ...world, pendingClaim: null }
        })
      },
      {
        id: "advanceCoupTurn",
        description: "Passes turn to the next noble",
        apply: (world) => {
          if (isCoupOver(world)) return { world }
          return {
            world: {
              ...world,
              activeIndex: (world.activeIndex + 1) % world.players.length,
              turn: world.turn + 1
            }
          }
        }
      }
    ],
    information: {
      hasHiddenState: true,
      observeWorld: (world, viewer) => {
        const playersView: Record<
          string,
          {
            readonly id: string
            readonly coins: number
            readonly aliveCount: number
            readonly cards: readonly {
              readonly role: RoleCard | "HIDDEN"
              readonly revealed: boolean
            }[]
          }
        > = {}
        for (const pid of world.players) {
          const p = world.stateByPlayer[pid]!
          const canSeePrivate =
            viewer._tag === "Privileged" ||
            (viewer._tag === "Player" && viewer.playerId === pid)
          playersView[pid] = {
            id: p.id,
            coins: p.coins,
            aliveCount: aliveCardCount(p),
            cards: p.cards.map((c) => ({
              role: c.revealed || canSeePrivate ? c.role : "HIDDEN",
              revealed: c.revealed
            }))
          }
        }
        return {
          turn: Math.min(world.turn, world.maxTurns),
          maxTurns: world.maxTurns,
          activePlayer: world.players[world.activeIndex]!,
          deckCount: world.deck.length,
          pendingClaim: world.pendingClaim ? { ...world.pendingClaim } : null,
          players: playersView,
          log: [...world.log]
        }
      },
      formatObservation: (obs, viewer) => {
        const lines = [
          `=== Crown & Dagger — Turn ${obs.turn}/${obs.maxTurns} (view: ${viewer._tag === "Player" ? viewer.playerId : viewer._tag}) ===`
        ]
        for (const p of Object.values(obs.players)) {
          const cards = p.cards
            .map((c) => (c.revealed ? `[X:${c.role}]` : `[${c.role}]`))
            .join(" ")
          const mark = p.id === obs.activePlayer ? "*" : " "
          lines.push(`${mark} ${p.id}: ${p.coins}g | ${cards}`)
        }
        if (obs.pendingClaim) {
          lines.push(
            `  Pending: ${obs.pendingClaim.actorId} -> ${obs.pendingClaim.action}` +
              (obs.pendingClaim.claimedRole ? ` (claiming ${obs.pendingClaim.claimedRole})` : "")
          )
        }
        return lines.join("\n")
      }
    },
    getOutcome: (world) => {
      const p1 = world.stateByPlayer["p1"]!
      const p2 = world.stateByPlayer["p2"]!
      const a1 = aliveCardCount(p1)
      const a2 = aliveCardCount(p2)
      const scores = { p1: a1 * 100 + p1.coins, p2: a2 * 100 + p2.coins }
      if (a1 > a2 || (a1 === a2 && p1.coins > p2.coins)) {
        return { winner: "p1", isDraw: false, scores, summary: `p1 controls the Court (${a1} influence, ${p1.coins}g)` }
      }
      if (a2 > a1 || (a1 === a2 && p2.coins > p1.coins)) {
        return { winner: "p2", isDraw: false, scores, summary: `p2 controls the Court (${a2} influence, ${p2.coins}g)` }
      }
      return { winner: null, isDraw: true, scores, summary: `Stalemate at ${a1} influence and ${p1.coins}g` }
    }
  })
}

export const CoupLiteGame = makeCoupLiteGame()

export const CoupLiteRulebook = CrownAndDaggerRulebook
