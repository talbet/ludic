import { Schema } from "effect"
import { defineAction } from "../actions/index.js"
import {
  CompletionPolicy,
  defineGameSync,
  TimeoutPolicy
} from "../core/definition.js"
import {
  EventVisibility,
  Viewer,
  type Json,
  type RevisionPolicy
} from "../core/types.js"
import { Flow } from "../flow/index.js"
import { Distribution } from "../probability/index.js"

// ---------------------------------------------------------------------------
// 7 Wonders–Style Simultaneous Card Drafting (Stage 4 Reference Game)
// Demonstrates: hidden hands, private simultaneous drafting behind a barrier,
// editable/withdrawable revisions, deadlines, hand rotation, and multi-axis scoring.
// ---------------------------------------------------------------------------

export const ScienceSymbolSchema = Schema.Literals(["Compass", "Gear", "Tablet"])
export type ScienceSymbol = typeof ScienceSymbolSchema["Type"]

export interface WonderCardDef {
  readonly id: string
  readonly name: string
  readonly suit: "Civic" | "Science" | "Military" | "Commerce"
  readonly vp: number
  readonly shields: number
  readonly gold: number
  readonly symbol: ScienceSymbol | null
}

export const WONDER_CARDS: readonly WonderCardDef[] = [
  // Civic (5)
  { id: "altar", name: "Altar", suit: "Civic", vp: 2, shields: 0, gold: 0, symbol: null },
  { id: "theater", name: "Theater", suit: "Civic", vp: 2, shields: 0, gold: 0, symbol: null },
  { id: "baths", name: "Baths", suit: "Civic", vp: 3, shields: 0, gold: 0, symbol: null },
  { id: "aqueduct", name: "Aqueduct", suit: "Civic", vp: 5, shields: 0, gold: 0, symbol: null },
  { id: "pantheon", name: "Pantheon", suit: "Civic", vp: 6, shields: 0, gold: 0, symbol: null },
  // Science (6: 2 of each symbol)
  { id: "apothecary", name: "Apothecary", suit: "Science", vp: 0, shields: 0, gold: 0, symbol: "Compass" },
  { id: "dispensary", name: "Dispensary", suit: "Science", vp: 0, shields: 0, gold: 0, symbol: "Compass" },
  { id: "workshop", name: "Workshop", suit: "Science", vp: 0, shields: 0, gold: 0, symbol: "Gear" },
  { id: "laboratory", name: "Laboratory", suit: "Science", vp: 0, shields: 0, gold: 0, symbol: "Gear" },
  { id: "scriptorium", name: "Scriptorium", suit: "Science", vp: 0, shields: 0, gold: 0, symbol: "Tablet" },
  { id: "library", name: "Library", suit: "Science", vp: 0, shields: 0, gold: 0, symbol: "Tablet" },
  // Military (4)
  { id: "stockade", name: "Stockade", suit: "Military", vp: 0, shields: 1, gold: 0, symbol: null },
  { id: "barracks", name: "Barracks", suit: "Military", vp: 0, shields: 1, gold: 0, symbol: null },
  { id: "walls", name: "Walls", suit: "Military", vp: 0, shields: 2, gold: 0, symbol: null },
  { id: "fortifications", name: "Fortifications", suit: "Military", vp: 0, shields: 3, gold: 0, symbol: null },
  // Commerce (3)
  { id: "tavern", name: "Tavern", suit: "Commerce", vp: 0, shields: 0, gold: 5, symbol: null },
  { id: "market", name: "Market", suit: "Commerce", vp: 1, shields: 0, gold: 3, symbol: null },
  { id: "forum", name: "Forum", suit: "Commerce", vp: 2, shields: 0, gold: 2, symbol: null }
]

export const WONDER_CARD_IDS = WONDER_CARDS.map((c) => c.id)
export const WONDER_CARD_MAP: Readonly<Record<string, WonderCardDef>> = Object.fromEntries(
  WONDER_CARDS.map((c) => [c.id, c])
)

export const ShuffleWonderDeckDistribution = Distribution.permutation(
  "shuffleWonderDeck",
  WONDER_CARD_IDS,
  Schema.String as unknown as Schema.Codec<string, Json, never, never>,
  "Uniformly shuffle the 18-card Wonder Draft age deck"
)

export const WonderDraftWorldSchema = Schema.Struct({
  players: Schema.Array(Schema.String),
  hands: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  tableaus: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  gold: Schema.Record(Schema.String, Schema.Int),
  discardPile: Schema.Array(Schema.String),
  draftRound: Schema.Int,
  maxRounds: Schema.Int,
  roundDeadlineMs: Schema.Int,
  ageOver: Schema.Boolean,
  scores: Schema.Record(Schema.String, Schema.Int),
  scoreBreakdown: Schema.Record(
    Schema.String,
    Schema.Struct({
      civic: Schema.Int,
      science: Schema.Int,
      military: Schema.Int,
      gold: Schema.Int,
      total: Schema.Int
    })
  ),
  winner: Schema.NullOr(Schema.String),
  winners: Schema.Array(Schema.String)
})

export type WonderDraftWorld = typeof WonderDraftWorldSchema["Type"]

export interface WonderDraftObservation {
  readonly players: readonly string[]
  readonly yourHand: readonly string[] | null
  readonly handCounts: Readonly<Record<string, number>>
  readonly tableaus: Readonly<Record<string, readonly string[]>>
  readonly gold: Readonly<Record<string, number>>
  readonly discardCount: number
  readonly draftRound: number
  readonly maxRounds: number
  readonly roundDeadlineMs: number
  readonly ageOver: boolean
  readonly scores: Readonly<Record<string, number>>
  readonly scoreBreakdown: WonderDraftWorld["scoreBreakdown"]
  readonly winner: string | null
  readonly winners: readonly string[]
}

const formatCardShort = (cardId: string): string => {
  const c = WONDER_CARD_MAP[cardId]
  if (!c) return cardId
  const tags: string[] = []
  if (c.vp > 0) tags.push(`${c.vp}VP`)
  if (c.shields > 0) tags.push(`${c.shields}⚔`)
  if (c.gold > 0) tags.push(`${c.gold}g`)
  if (c.symbol) tags.push(c.symbol)
  return `${c.name}(${tags.join(",")})`
}

export const observeWonderDraftWorld = (
  world: WonderDraftWorld,
  viewer: Viewer
): WonderDraftObservation => {
  const handCounts: Record<string, number> = {}
  for (const p of world.players) {
    handCounts[p] = world.hands[p]?.length ?? 0
  }
  const viewerId = viewer._tag === "Player" ? viewer.playerId : null
  const yourHand =
    viewerId !== null && Object.hasOwn(world.hands, viewerId)
      ? [...world.hands[viewerId]!]
      : null

  return {
    players: [...world.players],
    yourHand,
    handCounts,
    tableaus: Object.fromEntries(
      world.players.map((p) => [p, [...(world.tableaus[p] ?? [])]])
    ),
    gold: { ...world.gold },
    discardCount: world.discardPile.length,
    draftRound: world.draftRound,
    maxRounds: world.maxRounds,
    roundDeadlineMs: world.roundDeadlineMs,
    ageOver: world.ageOver,
    scores: { ...world.scores },
    scoreBreakdown: world.scoreBreakdown,
    winner: world.winner,
    winners: [...world.winners]
  }
}

export const formatWonderDraftObservation = (
  obs: WonderDraftObservation,
  viewer: Viewer
): string => {
  const viewerLabel =
    viewer._tag === "Player"
      ? `Player ${viewer.playerId}`
      : viewer._tag === "Public"
        ? "Public"
        : "Privileged"
  const lines: string[] = [
    `Wonder Draft (${viewerLabel} view) — Round ${Math.min(obs.draftRound, obs.maxRounds)}/${obs.maxRounds} | Deadline: ${obs.roundDeadlineMs}ms`
  ]
  for (const p of obs.players) {
    const handDesc =
      viewer._tag === "Player" && viewer.playerId === p
        ? `[${(obs.yourHand ?? []).map(formatCardShort).join(", ")}]`
        : `${obs.handCounts[p] ?? 0} hidden`
    const tab = (obs.tableaus[p] ?? []).map(formatCardShort).join(", ")
    const score = obs.ageOver ? ` | Score=${obs.scores[p] ?? 0}` : ""
    lines.push(
      `  ${p.padEnd(7)} gold=${String(obs.gold[p] ?? 0).padEnd(3)} hand=${handDesc} | tableau=[${tab}]${score}`
    )
  }
  if (obs.ageOver) {
    lines.push(
      obs.winner
        ? `Age Winner: ${obs.winner}`
        : `Age Tie: ${obs.winners.join(", ")}`
    )
  }
  return lines.join("\n")
}

export const formatWonderDraftWorldPrivileged = (world: WonderDraftWorld): string => {
  const lines: string[] = [
    `Wonder Draft (Privileged) — Round ${Math.min(world.draftRound, world.maxRounds)}/${world.maxRounds} | Deadline: ${world.roundDeadlineMs}ms`
  ]
  for (const p of world.players) {
    const hand = (world.hands[p] ?? []).map(formatCardShort).join(", ")
    const tab = (world.tableaus[p] ?? []).map(formatCardShort).join(", ")
    const score = world.ageOver ? ` | Score=${world.scores[p] ?? 0}` : ""
    lines.push(
      `  ${p.padEnd(7)} gold=${String(world.gold[p] ?? 0).padEnd(3)} hand=[${hand}] | tableau=[${tab}]${score}`
    )
  }
  if (world.ageOver) {
    lines.push(
      world.winner
        ? `Age Winner: ${world.winner}`
        : `Age Tie: ${world.winners.join(", ")}`
    )
  }
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// DraftCard Action (Progressive 2-step selection: cardId -> mode)
// ---------------------------------------------------------------------------

const DraftCardParamsSchema = Schema.Struct({
  cardId: Schema.String,
  mode: Schema.Literals(["build", "sell"])
})
type DraftCardParams = typeof DraftCardParamsSchema["Type"]

const DraftCardAction = defineAction<WonderDraftWorld, DraftCardParams>({
  id: "draftCard",
  description: "Secretly pick one card from your current hand to build into your tableau or sell for +3 gold",
  source: { document: "wonder-draft-rules", section: "Simultaneous Card Selection" },
  paramsSchema: DraftCardParamsSchema as unknown as Schema.Codec<
    DraftCardParams,
    Json,
    never,
    never
  >,
  selections: [
    {
      name: "cardId",
      description: "Choose a card from your current hand",
      kind: "enum",
      options: (world, playerId) =>
        (world.hands[playerId] ?? []).map((id) => ({
          value: id,
          label: formatCardShort(id)
        }))
    },
    {
      name: "mode",
      description: "Build the card into your tableau or sell it for +3 gold",
      kind: "enum",
      options: () => [
        { value: "build", label: "build into tableau" },
        { value: "sell", label: "sell for +3 gold" }
      ]
    }
  ],
  formatPayload: (p) => `${p.mode} ${formatCardShort(p.cardId)}`,
  validate: (world, playerId, params) => {
    if (world.ageOver) {
      return { ok: false, reason: "Age is already over" }
    }
    const hand = world.hands[playerId] ?? []
    if (!hand.includes(params.cardId)) {
      return { ok: false, reason: "Card is not in your current draft hand" }
    }
    return { ok: true }
  },
  apply: (world) => ({ world })
})

// ---------------------------------------------------------------------------
// Scoring Helpers & Game Factory
// ---------------------------------------------------------------------------

export const computeScienceScore = (cards: readonly string[]): number => {
  let compass = 0
  let gear = 0
  let tablet = 0
  for (const id of cards) {
    const sym = WONDER_CARD_MAP[id]?.symbol
    if (sym === "Compass") compass++
    else if (sym === "Gear") gear++
    else if (sym === "Tablet") tablet++
  }
  const sets = Math.min(compass, gear, tablet)
  return compass * compass + gear * gear + tablet * tablet + sets * 7
}

export const computeShields = (cards: readonly string[]): number =>
  cards.reduce((sum, id) => sum + (WONDER_CARD_MAP[id]?.shields ?? 0), 0)

export interface WonderDraftOptions {
  readonly players?: readonly string[]
  readonly revisionPolicy?: RevisionPolicy
  readonly roundDurationMs?: number
}

export const makeWonderDraftGame = (options: WonderDraftOptions = {}) => {
  const players = options.players ?? ["Alex", "Blair", "Casey"]
  if (players.length !== 3) {
    throw new Error("Wonder Draft currently requires 3 players (18 cards / 6 per player)")
  }
  const revisionPolicy: RevisionPolicy = options.revisionPolicy ?? "withdrawable"
  const roundDurationMs = options.roundDurationMs ?? 30_000

  const initialWorld = (): WonderDraftWorld => {
    const hands: Record<string, string[]> = {}
    const tableaus: Record<string, string[]> = {}
    const gold: Record<string, number> = {}
    for (const p of players) {
      hands[p] = []
      tableaus[p] = []
      gold[p] = 3
    }
    return {
      players: [...players],
      hands,
      tableaus,
      gold,
      discardPile: [],
      draftRound: 1,
      maxRounds: 5,
      roundDeadlineMs: roundDurationMs,
      ageOver: false,
      scores: {},
      scoreBreakdown: {},
      winner: null,
      winners: []
    }
  }

  return defineGameSync<WonderDraftWorld, WonderDraftObservation>({
    id: "wonder-draft",
    version: "1.0.0",
    description:
      "7 Wonders-style simultaneous 3-player card drafting demonstrating Stage 4 private simultaneous collection, withdrawable/editable choices, deadlines, and hand rotation.",
    worldSchema: WonderDraftWorldSchema as unknown as Schema.Codec<
      WonderDraftWorld,
      Json,
      never,
      never
    >,
    initialWorld,
    flow: Flow.sequence(
      "wd.root",
      Flow.chance("wd.shuffle", {
        distributionId: "shuffleWonderDeck",
        handlerId: "dealDraftHands"
      }),
      Flow.until("wd.draftLoop", {
        predicateId: "isDraftComplete",
        maxIterations: 5,
        body: Flow.simultaneous("wd.pickCard", "simultaneousDraftSpec")
      }),
      Flow.transition("wd.scoreAge", "scoreAge"),
      Flow.complete("wd.done")
    ),
    actions: [DraftCardAction],
    decisions: [
      {
        id: "simultaneousDraftSpec",
        description: "All players simultaneously and privately choose one card from their hand to build or sell",
        source: { document: "wonder-draft-rules", section: "Simultaneous Drafting" },
        mode: "simultaneous",
        visibility: "private",
        revisionPolicy,
        completion: CompletionPolicy.all,
        participants: (world) => world.players,
        actions: ["draftCard"],
        deadlineAtMs: (world) => world.roundDeadlineMs,
        timeoutPolicy: TimeoutPolicy.defaultAction("draftCard", (world, pid) => ({
          cardId: world.hands[pid]![0]!,
          mode: "build"
        })),
        resolveJoint: (world, submissions, ctx) => {
          const hands: Record<string, string[]> = {}
          const tableaus: Record<string, string[]> = {}
          const gold: Record<string, number> = { ...world.gold }
          const discardPile = world.discardPile.slice()
          const revealedPicks: Record<string, { cardId: string; mode: string; timedOut: boolean }> = {}

          for (const p of world.players) {
            hands[p] = [...(world.hands[p] ?? [])]
            tableaus[p] = [...(world.tableaus[p] ?? [])]
          }

          for (const sub of submissions) {
            const params = sub.decodedPayload as DraftCardParams
            const hand = hands[sub.playerId]!
            const idx = hand.indexOf(params.cardId)
            if (idx !== -1) hand.splice(idx, 1)

            if (params.mode === "build") {
              tableaus[sub.playerId]!.push(params.cardId)
              const cardDef = WONDER_CARD_MAP[params.cardId]
              if (cardDef && cardDef.gold > 0) {
                gold[sub.playerId] = (gold[sub.playerId] ?? 0) + cardDef.gold
              }
            } else {
              discardPile.push(params.cardId)
              gold[sub.playerId] = (gold[sub.playerId] ?? 0) + 3
            }

            revealedPicks[sub.playerId] = {
              cardId: params.cardId,
              mode: params.mode,
              timedOut: sub.timedOut
            }
          }

          // After round 5, discard the 1 leftover card from each hand; otherwise rotate hands clockwise!
          const rotatedHands: Record<string, string[]> = {}
          if (world.draftRound >= world.maxRounds) {
            for (const p of world.players) {
              discardPile.push(...hands[p]!)
              rotatedHands[p] = []
            }
          } else {
            for (let i = 0; i < world.players.length; i++) {
              const fromPlayer = world.players[i]!
              const toPlayer = world.players[(i + 1) % world.players.length]!
              rotatedHands[toPlayer] = hands[fromPlayer]!
            }
          }

          return {
            world: {
              ...world,
              hands: rotatedHands,
              tableaus,
              gold,
              discardPile,
              draftRound: world.draftRound + 1,
              roundDeadlineMs: world.roundDeadlineMs + roundDurationMs
            },
            events: [
              {
                type: "DraftRoundResolved",
                payload: {
                  round: world.draftRound,
                  picks: revealedPicks,
                  resolvedBy: ctx.resolvedBy,
                  timedOutPlayers: [...ctx.timedOutPlayers]
                },
                visibility: EventVisibility.public
              }
            ]
          }
        }
      }
    ],
    predicates: [
      {
        id: "isDraftComplete",
        description: "True after all 5 simultaneous draft rounds have completed",
        evaluate: (world) => world.draftRound > world.maxRounds
      }
    ],
    distributions: [ShuffleWonderDeckDistribution],
    chanceHandlers: [
      {
        id: "dealDraftHands",
        description: "Deal 6 private cards to each of the 3 players",
        source: { document: "wonder-draft-rules", section: "Setup" },
        chanceEventVisibility: EventVisibility.privileged({
          instructionId: "wd.shuffle",
          distributionId: "shuffleWonderDeck",
          outcome: "[SHUFFLED]"
        }),
        apply: (world, shuffled: readonly string[]) => {
          const hands: Record<string, string[]> = {}
          const events: {
            readonly type: string
            readonly payload: Json
            readonly visibility: EventVisibility
          }[] = []

          world.players.forEach((p, idx) => {
            const dealt = shuffled.slice(idx * 6, (idx + 1) * 6)
            hands[p] = [...dealt]
            events.push({
              type: "HandDealt",
              payload: { player: p, cards: [...dealt] },
              visibility: EventVisibility.players([p], {
                player: p,
                cardCount: dealt.length
              })
            })
          })

          return {
            world: { ...world, hands },
            events
          }
        }
      }
    ],
    transitions: [
      {
        id: "scoreAge",
        description: "Score Civic VP, Science sets, Military neighbor conflicts, and Gold",
        source: { document: "wonder-draft-rules", section: "End of Age Scoring" },
        apply: (world) => {
          const shieldsByPlayer: Record<string, number> = {}
          for (const p of world.players) {
            shieldsByPlayer[p] = computeShields(world.tableaus[p] ?? [])
          }

          const scores: Record<string, number> = {}
          const scoreBreakdown: Record<
            string,
            { civic: number; science: number; military: number; gold: number; total: number }
          > = {}

          let best = -Infinity
          let winners: string[] = []

          world.players.forEach((p, idx) => {
            const tab = world.tableaus[p] ?? []
            const civic = tab.reduce((sum, id) => sum + (WONDER_CARD_MAP[id]?.vp ?? 0), 0)
            const science = computeScienceScore(tab)
            const goldVp = Math.floor((world.gold[p] ?? 0) / 3)

            const leftNeighbor = world.players[(idx + world.players.length - 1) % world.players.length]!
            const rightNeighbor = world.players[(idx + 1) % world.players.length]!
            const myShields = shieldsByPlayer[p]!
            let military = 0
            for (const neighbor of [leftNeighbor, rightNeighbor]) {
              const otherShields = shieldsByPlayer[neighbor]!
              if (myShields > otherShields) military += 2
              else if (myShields < otherShields) military -= 1
            }

            const total = civic + science + military + goldVp
            scores[p] = total
            scoreBreakdown[p] = { civic, science, military, gold: goldVp, total }
            if (total > best) {
              best = total
              winners = [p]
            } else if (total === best) {
              winners.push(p)
            }
          })

          const winner = winners.length === 1 ? winners[0]! : null
          return {
            world: {
              ...world,
              ageOver: true,
              scores,
              scoreBreakdown,
              winner,
              winners
            },
            events: [
              {
                type: "AgeScored",
                payload: { scores, scoreBreakdown, winners, winner },
                visibility: EventVisibility.public
              }
            ]
          }
        }
      }
    ],
    information: {
      hasHiddenState: true,
      observeWorld: observeWonderDraftWorld,
      formatObservation: formatWonderDraftObservation
    },
    formatWorld: formatWonderDraftWorldPrivileged,
    getOutcome: (world) => ({
      winner: world.winner,
      isDraw: world.ageOver && world.winners.length > 1,
      scores: world.scores,
      summary: world.ageOver
        ? world.winner
          ? `${world.winner} wins the age with ${world.scores[world.winner]} VP`
          : `Tie between ${world.winners.join(", ")} (${world.scores[world.winners[0]!] ?? 0} VP)`
        : "In progress"
    })
  })
}

export const WonderDraftGame = makeWonderDraftGame()
