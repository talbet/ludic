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
import { Auction, TieBreak, type PaymentRule } from "../decisions/index.js"
import { Flow } from "../flow/index.js"

// ---------------------------------------------------------------------------
// Modern Art–Style Multi-Format Auction Gallery (Stage 4 Reference Game)
// Demonstrates: sealed (first & second price), English ascending, Dutch
// descending race, editable/withdrawable revisions, deadlines, and tie-breaks.
// ---------------------------------------------------------------------------

export const ARTISTS = ["Solstice", "Vesper", "Kestrel"] as const
export const ArtistSchema = Schema.Literals(ARTISTS)
export type Artist = typeof ArtistSchema["Type"]

export const AuctionFormatSchema = Schema.Literals([
  "sealed-first-price",
  "sealed-second-price",
  "english",
  "dutch"
])
export type AuctionFormat = typeof AuctionFormatSchema["Type"]

export const AuctionLotSchema = Schema.Struct({
  id: Schema.String,
  artist: ArtistSchema,
  format: AuctionFormatSchema,
  startingPrice: Schema.optional(Schema.Int),
  reservePrice: Schema.optional(Schema.Int),
  dutchStep: Schema.optional(Schema.Int),
  deadlineMs: Schema.optional(Schema.Int)
})
export type AuctionLot = typeof AuctionLotSchema["Type"]

export const SoldRecordSchema = Schema.Struct({
  lotId: Schema.String,
  artist: ArtistSchema,
  format: AuctionFormatSchema,
  winner: Schema.NullOr(Schema.String),
  winningBid: Schema.Int,
  payment: Schema.Int
})
export type SoldRecord = typeof SoldRecordSchema["Type"]

export const ModernArtWorldSchema = Schema.Struct({
  players: Schema.Array(Schema.String),
  balances: Schema.Record(Schema.String, Schema.Int),
  collections: Schema.Record(Schema.String, Schema.Array(ArtistSchema)),
  artistSales: Schema.Record(Schema.String, Schema.Int),
  lots: Schema.Array(AuctionLotSchema),
  lotIndex: Schema.Int,
  currentLotDone: Schema.Boolean,
  // English ascending auction state
  englishActiveBidders: Schema.Array(Schema.String),
  englishTurnIndex: Schema.Int,
  englishHighBid: Schema.Int,
  englishHighBidder: Schema.NullOr(Schema.String),
  // Dutch descending auction state
  dutchPrice: Schema.Int,
  dutchReserve: Schema.Int,
  dutchStep: Schema.Int,
  // Deadline tracking (logical epoch ms for deterministic deadlines)
  currentDeadlineMs: Schema.NullOr(Schema.Int),
  history: Schema.Array(SoldRecordSchema),
  seasonOver: Schema.Boolean,
  artistPayouts: Schema.Record(Schema.String, Schema.Int),
  finalScores: Schema.Record(Schema.String, Schema.Int),
  winner: Schema.NullOr(Schema.String),
  winners: Schema.Array(Schema.String)
})

export type ModernArtWorld = typeof ModernArtWorldSchema["Type"]

export const DEFAULT_MODERN_ART_LOTS: readonly AuctionLot[] = [
  {
    id: "lot-1",
    artist: "Solstice",
    format: "sealed-second-price",
    reservePrice: 1,
    deadlineMs: 60_000
  },
  {
    id: "lot-2",
    artist: "Vesper",
    format: "english",
    startingPrice: 1,
    deadlineMs: 120_000
  },
  {
    id: "lot-3",
    artist: "Solstice",
    format: "dutch",
    startingPrice: 30,
    reservePrice: 10,
    dutchStep: 10,
    deadlineMs: 180_000
  },
  {
    id: "lot-4",
    artist: "Kestrel",
    format: "sealed-first-price",
    reservePrice: 1,
    deadlineMs: 240_000
  }
]

export const getCurrentLot = (world: ModernArtWorld): AuctionLot | null =>
  world.lotIndex < world.lots.length ? world.lots[world.lotIndex]! : null

const awardLotToWinner = (
  world: ModernArtWorld,
  lot: AuctionLot,
  winner: string | null,
  winningBid: number,
  payment: number
): ModernArtWorld => {
  const balances: Record<string, number> = { ...world.balances }
  const collections: Record<string, Artist[]> = {}
  for (const [k, v] of Object.entries(world.collections)) {
    collections[k] = [...v]
  }
  const artistSales: Record<string, number> = { ...world.artistSales }

  if (winner !== null) {
    balances[winner] = (balances[winner] ?? 0) - payment
    collections[winner] = [...(collections[winner] ?? []), lot.artist]
    artistSales[lot.artist] = (artistSales[lot.artist] ?? 0) + 1
  }

  return {
    ...world,
    balances,
    collections,
    artistSales,
    currentLotDone: true,
    history: [
      ...world.history,
      {
        lotId: lot.id,
        artist: lot.artist,
        format: lot.format,
        winner,
        winningBid,
        payment
      }
    ]
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const BidParamsSchema = Schema.Struct({
  bid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

const SubmitSealedBidAction = defineAction<ModernArtWorld, { readonly bid: number }>({
  id: "submitSealedBid",
  description: "Submit a private sealed bid (0 to pass) within your available gold balance",
  source: { document: "modern-art-rules", section: "Sealed-Bid Auction" },
  paramsSchema: BidParamsSchema as unknown as Schema.Codec<
    { readonly bid: number },
    Json,
    never,
    never
  >,
  formatPayload: (p) => (p.bid === 0 ? "pass (0)" : `bid ${p.bid}`),
  legalPayloads: (world, playerId) => {
    const balance = world.balances[playerId] ?? 0
    // Offer compact representative bids for CLI/agent enumeration while allowing any exact integer via submit
    const candidates = new Set<number>([0])
    for (const step of [1, 5, 10, 15, 20, 30, 40, 50, balance]) {
      if (step >= 0 && step <= balance) candidates.add(step)
    }
    return Array.from(candidates)
      .sort((a, b) => a - b)
      .map((bid) => ({ bid }))
  },
  validate: (world, playerId, params) => {
    const lot = getCurrentLot(world)
    if (
      !lot ||
      (lot.format !== "sealed-first-price" && lot.format !== "sealed-second-price")
    ) {
      return { ok: false, reason: "No sealed-bid auction is currently active" }
    }
    const balance = world.balances[playerId] ?? 0
    if (params.bid < 0 || params.bid > balance) {
      return {
        ok: false,
        reason: `Bid ${params.bid} exceeds available balance ${balance}`
      }
    }
    return { ok: true }
  },
  apply: (world) => ({ world })
})

const EnglishBidParamsSchema = Schema.Struct({
  bid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

const PlaceEnglishBidAction = defineAction<ModernArtWorld, { readonly bid: number }>({
  id: "placeEnglishBid",
  description: "Raise the public ascending bid above the current high bid",
  source: { document: "modern-art-rules", section: "Open Ascending Auction" },
  paramsSchema: EnglishBidParamsSchema as unknown as Schema.Codec<
    { readonly bid: number },
    Json,
    never,
    never
  >,
  formatPayload: (p) => `bid ${p.bid}`,
  isAvailable: (world, playerId) => {
    const lot = getCurrentLot(world)
    if (!lot || lot.format !== "english") return false
    const balance = world.balances[playerId] ?? 0
    const minBid = Math.max(lot.startingPrice ?? 1, world.englishHighBid + 1)
    return balance >= minBid
  },
  legalPayloads: (world, playerId) => {
    const lot = getCurrentLot(world)
    if (!lot || lot.format !== "english") return []
    const balance = world.balances[playerId] ?? 0
    const minBid = Math.max(lot.startingPrice ?? 1, world.englishHighBid + 1)
    if (balance < minBid) return []
    const offers = new Set<number>([minBid])
    for (const delta of [2, 5, 10]) {
      if (minBid + delta <= balance) offers.add(minBid + delta)
    }
    return Array.from(offers)
      .sort((a, b) => a - b)
      .map((bid) => ({ bid }))
  },
  validate: (world, playerId, params) => {
    const lot = getCurrentLot(world)
    if (!lot || lot.format !== "english") {
      return { ok: false, reason: "No English auction is currently active" }
    }
    const minBid = Math.max(lot.startingPrice ?? 1, world.englishHighBid + 1)
    const balance = world.balances[playerId] ?? 0
    if (params.bid < minBid) {
      return { ok: false, reason: `Bid must be at least ${minBid}` }
    }
    if (params.bid > balance) {
      return { ok: false, reason: `Bid ${params.bid} exceeds balance ${balance}` }
    }
    return { ok: true }
  },
  apply: (world, playerId, params) => {
    const active = world.englishActiveBidders
    const nextIdx =
      active.length > 0 ? (world.englishTurnIndex + 1) % active.length : 0
    return {
      world: {
        ...world,
        englishHighBid: params.bid,
        englishHighBidder: playerId,
        englishTurnIndex: nextIdx
      },
      events: [
        {
          type: "EnglishBidPlaced",
          payload: { player: playerId, bid: params.bid },
          visibility: EventVisibility.public
        }
      ]
    }
  }
})

const EmptyParamsSchema = Schema.Struct({})

const PassEnglishAction = defineAction<ModernArtWorld, Record<string, never>>({
  id: "passEnglish",
  description: "Drop out of the current ascending auction",
  source: { document: "modern-art-rules", section: "Open Ascending Auction" },
  paramsSchema: EmptyParamsSchema as unknown as Schema.Codec<
    Record<string, never>,
    Json,
    never,
    never
  >,
  formatPayload: () => "pass",
  validate: (world, playerId) => {
    const lot = getCurrentLot(world)
    if (!lot || lot.format !== "english") {
      return { ok: false, reason: "No English auction is currently active" }
    }
    if (!world.englishActiveBidders.includes(playerId)) {
      return { ok: false, reason: "Player is no longer active in this auction" }
    }
    return { ok: true }
  },
  apply: (world, playerId) => {
    const remaining = world.englishActiveBidders.filter((p) => p !== playerId)
    const nextIdx =
      remaining.length > 0 ? world.englishTurnIndex % remaining.length : 0
    return {
      world: {
        ...world,
        englishActiveBidders: remaining,
        englishTurnIndex: nextIdx
      },
      events: [
        {
          type: "EnglishBidderPassed",
          payload: { player: playerId, remainingBidders: remaining },
          visibility: EventVisibility.public
        }
      ]
    }
  }
})

const AcceptDutchPriceAction = defineAction<ModernArtWorld, Record<string, never>>({
  id: "acceptDutchPrice",
  description: "Claim the current lot immediately at the posted Dutch price (first valid claim wins)",
  source: { document: "modern-art-rules", section: "Dutch Descending Auction" },
  paramsSchema: EmptyParamsSchema as unknown as Schema.Codec<
    Record<string, never>,
    Json,
    never,
    never
  >,
  formatPayload: () => "buy at current Dutch price",
  isAvailable: (world, playerId) => {
    const lot = getCurrentLot(world)
    if (!lot || lot.format !== "dutch") return false
    return (world.balances[playerId] ?? 0) >= world.dutchPrice
  },
  validate: (world, playerId) => {
    const lot = getCurrentLot(world)
    if (!lot || lot.format !== "dutch") {
      return { ok: false, reason: "No Dutch auction is currently active" }
    }
    const balance = world.balances[playerId] ?? 0
    if (balance < world.dutchPrice) {
      return {
        ok: false,
        reason: `Insufficient balance (${balance}) for Dutch price ${world.dutchPrice}`
      }
    }
    return { ok: true }
  },
  apply: (world, playerId) => {
    const lot = getCurrentLot(world)!
    const settled = awardLotToWinner(
      world,
      lot,
      playerId,
      world.dutchPrice,
      world.dutchPrice
    )
    return {
      world: settled,
      events: [
        {
          type: "AuctionSettled",
          payload: {
            lotId: lot.id,
            artist: lot.artist,
            format: lot.format,
            winner: playerId,
            winningBid: world.dutchPrice,
            payment: world.dutchPrice
          },
          visibility: EventVisibility.public
        }
      ]
    }
  }
})

// ---------------------------------------------------------------------------
// Formatting & Game Factory
// ---------------------------------------------------------------------------

export const formatModernArtWorld = (world: ModernArtWorld): string => {
  const lot = getCurrentLot(world)
  const lines: string[] = [
    `Modern Art Gallery — Lot ${Math.min(world.lotIndex + 1, world.lots.length)}/${world.lots.length}`
  ]
  if (lot && !world.seasonOver) {
    let extra = ""
    if (lot.format === "english") {
      extra = ` | High bid: ${world.englishHighBid} (${world.englishHighBidder ?? "none"})`
    } else if (lot.format === "dutch") {
      extra = ` | Posted price: ${world.dutchPrice} (reserve ${world.dutchReserve}, step -${world.dutchStep})`
    }
    lines.push(
      `Current lot: ${lot.id} (${lot.artist}) | Format: ${lot.format}${extra}` +
        (world.currentDeadlineMs !== null ? ` | Deadline: ${world.currentDeadlineMs}ms` : "")
    )
  }

  lines.push("Balances & Collections:")
  for (const p of world.players) {
    const col = (world.collections[p] ?? []).join(", ")
    const scoreStr = world.seasonOver ? ` | Final: ${world.finalScores[p] ?? 0}` : ""
    lines.push(`  ${p.padEnd(8)} gold=${String(world.balances[p] ?? 0).padEnd(4)} paintings=[${col}]${scoreStr}`)
  }

  lines.push(
    `Artist sales: ${ARTISTS.map((a) => `${a}=${world.artistSales[a] ?? 0}`).join(", ")}`
  )

  if (world.seasonOver) {
    lines.push(
      world.winner
        ? `Season Winner: ${world.winner}`
        : `Season Tie: ${world.winners.join(", ")}`
    )
  }
  return lines.join("\n")
}

export interface ModernArtOptions {
  readonly players?: readonly string[]
  readonly balances?: Readonly<Record<string, number>>
  readonly startingBalance?: number
  readonly lots?: readonly AuctionLot[]
  readonly revisionPolicy?: RevisionPolicy
}

export const makeModernArtGame = (options: ModernArtOptions = {}) => {
  const players = options.players ?? ["Alice", "Bob", "Cara"]
  const startingBalance = options.startingBalance ?? 100
  const lots = options.lots ?? DEFAULT_MODERN_ART_LOTS
  const revisionPolicy: RevisionPolicy = options.revisionPolicy ?? "editable"

  const initialWorld = (): ModernArtWorld => {
    const balances: Record<string, number> = {}
    const collections: Record<string, Artist[]> = {}
    for (const p of players) {
      balances[p] = options.balances?.[p] ?? startingBalance
      collections[p] = []
    }
    const artistSales: Record<string, number> = {}
    for (const a of ARTISTS) artistSales[a] = 0

    return {
      players: [...players],
      balances,
      collections,
      artistSales,
      lots: lots.map((l) => ({ ...l })),
      lotIndex: 0,
      currentLotDone: false,
      englishActiveBidders: [],
      englishTurnIndex: 0,
      englishHighBid: 0,
      englishHighBidder: null,
      dutchPrice: 0,
      dutchReserve: 0,
      dutchStep: 5,
      currentDeadlineMs: null,
      history: [],
      seasonOver: false,
      artistPayouts: {},
      finalScores: {},
      winner: null,
      winners: []
    }
  }

  return defineGameSync<ModernArtWorld>({
    id: "modern-art",
    version: "1.0.0",
    description:
      "Multi-format art auction game demonstrating Stage 4 sealed-bid (first/second price), English ascending, Dutch descending race, revisions, and deadlines.",
    worldSchema: ModernArtWorldSchema as unknown as Schema.Codec<
      ModernArtWorld,
      Json,
      never,
      never
    >,
    initialWorld,
    flow: Flow.sequence(
      "ma.root",
      Flow.until("ma.seasonLoop", {
        predicateId: "allLotsCompleted",
        maxIterations: 100,
        body: Flow.sequence(
          "ma.lotCycle",
          Flow.transition("ma.openLot", "openCurrentLot"),
          Flow.branch("ma.isSealedBranch", {
            predicateId: "isSealedLot",
            yes: Flow.simultaneous("ma.sealedBid", "sealedBidSpec"),
            no: Flow.branch("ma.isEnglishBranch", {
              predicateId: "isEnglishLot",
              yes: Flow.sequence(
                "ma.englishAuction",
                Flow.until("ma.englishLoop", {
                  predicateId: "isEnglishOver",
                  maxIterations: 500,
                  body: Flow.decision("ma.englishTurn", "englishBidSpec")
                }),
                Flow.transition("ma.settleEnglish", "settleEnglishAuction")
              ),
              no: Flow.until("ma.dutchLoop", {
                predicateId: "isCurrentLotDone",
                maxIterations: 100,
                body: Flow.race("ma.dutchRace", "dutchAcceptSpec")
              })
            })
          }),
          Flow.transition("ma.nextLot", "advanceToNextLot")
        )
      }),
      Flow.transition("ma.settleSeason", "settleSeason"),
      Flow.complete("ma.done")
    ),
    actions: [
      SubmitSealedBidAction,
      PlaceEnglishBidAction,
      PassEnglishAction,
      AcceptDutchPriceAction
    ],
    decisions: [
      {
        id: "sealedBidSpec",
        description: "All players privately submit sealed bids for the current lot",
        source: { document: "modern-art-rules", section: "Sealed-Bid Auction" },
        mode: "simultaneous",
        visibility: "private",
        revisionPolicy,
        completion: CompletionPolicy.all,
        participants: (world) => world.players,
        actions: ["submitSealedBid"],
        deadlineAtMs: (world) => world.currentDeadlineMs,
        timeoutPolicy: TimeoutPolicy.defaultAction("submitSealedBid", () => ({ bid: 0 })),
        resolveJoint: (world, submissions, ctx) => {
          const lot = getCurrentLot(world)!
          const paymentRule: PaymentRule =
            lot.format === "sealed-second-price" ? "second-price" : "first-price"
          const bids = Auction.bidsFromSubmissions(submissions, (sub) => {
            const p = sub.decodedPayload as { readonly bid: number }
            return p.bid > 0 ? p.bid : null
          })
          const res = Auction.resolveHighestBid(bids, {
            payment: paymentRule,
            minimumBid: 1,
            reservePrice: Math.max(1, lot.reservePrice ?? 1),
            secondPriceFloor: Math.max(1, lot.reservePrice ?? 1),
            tieBreak: TieBreak.seatOrder(world.players)
          })

          const nextWorld = awardLotToWinner(
            world,
            lot,
            res.winner,
            res.winningBid,
            res.payment
          )

          const revealedBids: Record<string, number> = {}
          for (const sub of submissions) {
            revealedBids[sub.playerId] = (sub.decodedPayload as { readonly bid: number }).bid
          }

          return {
            world: nextWorld,
            events: [
              {
                type: "AuctionSettled",
                payload: {
                  lotId: lot.id,
                  artist: lot.artist,
                  format: lot.format,
                  paymentRule,
                  winner: res.winner,
                  winningBid: res.winningBid,
                  payment: res.payment,
                  revealedBids,
                  resolvedBy: ctx.resolvedBy,
                  timedOutPlayers: [...ctx.timedOutPlayers]
                },
                visibility: EventVisibility.public
              }
            ]
          }
        }
      },
      {
        id: "englishBidSpec",
        description: "Active bidder raises the public ascending bid or passes",
        source: { document: "modern-art-rules", section: "Open Ascending Auction" },
        mode: "single",
        visibility: "public",
        participants: (world) => [
          world.englishActiveBidders[world.englishTurnIndex]!
        ],
        actions: ["placeEnglishBid", "passEnglish"],
        deadlineAtMs: (world) => world.currentDeadlineMs,
        timeoutPolicy: TimeoutPolicy.defaultAction("passEnglish", () => ({}))
      },
      {
        id: "dutchAcceptSpec",
        description: "First player to claim the current Dutch price wins immediately; deadline drops the price",
        source: { document: "modern-art-rules", section: "Dutch Descending Auction" },
        mode: "race",
        visibility: "public",
        participants: (world) => {
          const eligible = world.players.filter(
            (p) => (world.balances[p] ?? 0) >= world.dutchPrice
          )
          return eligible.length > 0 ? eligible : world.players
        },
        actions: ["acceptDutchPrice"],
        deadlineAtMs: (world) => world.currentDeadlineMs,
        timeoutPolicy: TimeoutPolicy.pass,
        resolveJoint: (world, submissions, ctx) => {
          const lot = getCurrentLot(world)!
          if (submissions.length > 0) {
            const winner = submissions[0]!.playerId
            const settled = awardLotToWinner(
              world,
              lot,
              winner,
              world.dutchPrice,
              world.dutchPrice
            )
            return {
              world: settled,
              events: [
                {
                  type: "AuctionSettled",
                  payload: {
                    lotId: lot.id,
                    artist: lot.artist,
                    format: lot.format,
                    winner,
                    winningBid: world.dutchPrice,
                    payment: world.dutchPrice,
                    resolvedBy: ctx.resolvedBy
                  },
                  visibility: EventVisibility.public
                }
              ]
            }
          }

          // Deadline expired with no claim: lower price or close unsold if below reserve
          const nextPrice = world.dutchPrice - world.dutchStep
          if (nextPrice < world.dutchReserve) {
            const settled = awardLotToWinner(world, lot, null, 0, 0)
            return {
              world: settled,
              events: [
                {
                  type: "AuctionSettled",
                  payload: {
                    lotId: lot.id,
                    artist: lot.artist,
                    format: lot.format,
                    winner: null,
                    winningBid: 0,
                    payment: 0,
                    reason: "reserve-not-met"
                  },
                  visibility: EventVisibility.public
                }
              ]
            }
          }

          return {
            world: {
              ...world,
              dutchPrice: nextPrice,
              currentDeadlineMs:
                world.currentDeadlineMs !== null
                  ? world.currentDeadlineMs + 10_000
                  : null
            },
            events: [
              {
                type: "DutchPriceDropped",
                payload: { lotId: lot.id, price: nextPrice },
                visibility: EventVisibility.public
              }
            ]
          }
        }
      }
    ],
    predicates: [
      {
        id: "allLotsCompleted",
        description: "True once all auction lots in the season have been resolved",
        evaluate: (world) => world.lotIndex >= world.lots.length
      },
      {
        id: "isSealedLot",
        description: "True when the current lot uses a sealed-bid format",
        evaluate: (world) => {
          const lot = getCurrentLot(world)
          return (
            lot !== null &&
            (lot.format === "sealed-first-price" ||
              lot.format === "sealed-second-price")
          )
        }
      },
      {
        id: "isEnglishLot",
        description: "True when the current lot uses an English ascending format",
        evaluate: (world) => getCurrentLot(world)?.format === "english"
      },
      {
        id: "isEnglishOver",
        description: "True when at most one active bidder remains in the English auction (or only the high bidder remains)",
        evaluate: (world) =>
          world.englishActiveBidders.length === 0 ||
          (world.englishActiveBidders.length === 1 &&
            world.englishHighBidder !== null)
      },
      {
        id: "isCurrentLotDone",
        description: "True when the current lot has been settled",
        evaluate: (world) => world.currentLotDone
      }
    ],
    transitions: [
      {
        id: "openCurrentLot",
        description: "Initialize state for the next auction lot",
        apply: (world) => {
          const lot = getCurrentLot(world)!
          return {
            world: {
              ...world,
              currentLotDone: false,
              englishActiveBidders: [...world.players],
              englishTurnIndex: 0,
              englishHighBid: 0,
              englishHighBidder: null,
              dutchPrice: lot.startingPrice ?? 30,
              dutchReserve: lot.reservePrice ?? 10,
              dutchStep: lot.dutchStep ?? 10,
              currentDeadlineMs: lot.deadlineMs ?? null
            },
            events: [
              {
                type: "LotOpened",
                payload: {
                  lotId: lot.id,
                  artist: lot.artist,
                  format: lot.format
                },
                visibility: EventVisibility.public
              }
            ]
          }
        }
      },
      {
        id: "settleEnglishAuction",
        description: "Award the English auction lot to the sole remaining high bidder",
        apply: (world) => {
          const lot = getCurrentLot(world)!
          const winner = world.englishHighBidder
          const payment = winner !== null ? world.englishHighBid : 0
          const settled = awardLotToWinner(world, lot, winner, payment, payment)
          return {
            world: settled,
            events: [
              {
                type: "AuctionSettled",
                payload: {
                  lotId: lot.id,
                  artist: lot.artist,
                  format: lot.format,
                  winner,
                  winningBid: payment,
                  payment
                },
                visibility: EventVisibility.public
              }
            ]
          }
        }
      },
      {
        id: "advanceToNextLot",
        description: "Move to the next lot in the season",
        apply: (world) => ({
          world: {
            ...world,
            lotIndex: world.lotIndex + 1,
            currentLotDone: false
          }
        })
      },
      {
        id: "settleSeason",
        description: "Rank artists by paintings sold, pay out 30/20/10 per painting, and crown the wealthiest collector",
        source: { document: "modern-art-rules", section: "Season Scoring" },
        apply: (world) => {
          const ranked = [...ARTISTS]
            .filter((a) => (world.artistSales[a] ?? 0) > 0)
            .sort(
              (a, b) =>
                (world.artistSales[b] ?? 0) - (world.artistSales[a] ?? 0) ||
                a.localeCompare(b)
            )
          const payoutTable = [30, 20, 10]
          const artistPayouts: Record<string, number> = {}
          for (const a of ARTISTS) artistPayouts[a] = 0
          ranked.forEach((a, idx) => {
            artistPayouts[a] = payoutTable[idx] ?? 0
          })

          const finalScores: Record<string, number> = {}
          let best = -Infinity
          let winners: string[] = []
          for (const p of world.players) {
            const artValue = (world.collections[p] ?? []).reduce(
              (sum, a) => sum + (artistPayouts[a] ?? 0),
              0
            )
            const total = (world.balances[p] ?? 0) + artValue
            finalScores[p] = total
            if (total > best) {
              best = total
              winners = [p]
            } else if (total === best) {
              winners.push(p)
            }
          }

          const winner = winners.length === 1 ? winners[0]! : null
          return {
            world: {
              ...world,
              seasonOver: true,
              artistPayouts,
              finalScores,
              winner,
              winners
            },
            events: [
              {
                type: "SeasonScored",
                payload: { artistPayouts, finalScores, winners, winner },
                visibility: EventVisibility.public
              }
            ]
          }
        }
      }
    ],
    information: {
      hasHiddenState: false,
      observeWorld: (world) => world,
      formatObservation: (world, viewer) => {
        const prefix =
          viewer._tag === "Player"
            ? `[${viewer.playerId} view]\n`
            : viewer._tag === "Public"
              ? "[Public view]\n"
              : "[Privileged view]\n"
        return prefix + formatModernArtWorld(world)
      }
    },
    formatWorld: formatModernArtWorld,
    getOutcome: (world) => ({
      winner: world.winner,
      isDraw: world.seasonOver && world.winners.length > 1,
      scores: world.finalScores,
      summary: world.seasonOver
        ? world.winner
          ? `${world.winner} wins with ${world.finalScores[world.winner]} gold`
          : `Tie between ${world.winners.join(", ")} (${world.finalScores[world.winners[0]!] ?? 0} gold)`
        : "In progress"
    })
  })
}

export const ModernArtGame = makeModernArtGame()

/**
 * Single-lot sealed-bid auction fixture matching Manifesto §11 conformance test.
 */
export const makeSealedAuctionFixture = (options: {
  readonly balances: Readonly<Record<string, number>>
  readonly payment?: PaymentRule
  readonly revisionPolicy?: RevisionPolicy
  readonly deadlineMs?: number
}) => {
  const players = Object.keys(options.balances)
  const format: AuctionFormat =
    (options.payment ?? "second-price") === "second-price"
      ? "sealed-second-price"
      : "sealed-first-price"
  return makeModernArtGame({
    players,
    balances: options.balances,
    revisionPolicy: options.revisionPolicy ?? "locked",
    lots: [
      {
        id: "fixture-lot",
        artist: "Solstice",
        format,
        reservePrice: 1,
        ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {})
      }
    ]
  })
}
