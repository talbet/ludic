import { Schema } from "effect"
import { defineAction } from "../actions/index.js"
import { SpiceGuildRulebook } from "../benchmark/held-out.js"
import {
  CompletionPolicy,
  defineGameSync,
  TimeoutPolicy,
  type GameDefinition
} from "../core/definition.js"
import type { Json } from "../core/types.js"
import { Flow } from "../flow/index.js"
import { Distribution } from "../probability/index.js"

// ---------------------------------------------------------------------------
// Held-Out Stage 7 Benchmark Scenario 2:
// "Spice Guild Exchange" — Double-Auction Commodity Call Market
// ---------------------------------------------------------------------------

export const MerchantSchema = Schema.Struct({
  id: Schema.String,
  gold: Schema.Int,
  spice: Schema.Int
})

export type Merchant = typeof MerchantSchema["Type"]

export const TradeRecordSchema = Schema.Struct({
  day: Schema.Int,
  buyerId: Schema.String,
  sellerId: Schema.String,
  price: Schema.Int,
  quantity: Schema.Int
})

export type TradeRecord = typeof TradeRecordSchema["Type"]

export const MarketMakerWorldSchema = Schema.Struct({
  players: Schema.Array(Schema.String),
  day: Schema.Int,
  maxDays: Schema.Int,
  clockStartMs: Schema.Int,
  orderTimeoutMs: Schema.Int,
  referencePrice: Schema.Int,
  lastHarvest: Schema.Literals(["bumper", "steady", "shortage"]),
  merchants: Schema.Record(Schema.String, MerchantSchema),
  tradeTape: Schema.Array(TradeRecordSchema),
  lastClearingSummary: Schema.String
})

export type MarketMakerWorld = typeof MarketMakerWorldSchema["Type"]

export interface MarketMakerObservation {
  readonly day: number
  readonly maxDays: number
  readonly referencePrice: number
  readonly lastHarvest: "bumper" | "steady" | "shortage"
  readonly merchants: Readonly<Record<string, Merchant>>
  readonly tradeTape: readonly TradeRecord[]
  readonly lastClearingSummary: string
}

const OrderPayloadSchema = Schema.Struct({
  side: Schema.Literals(["buy", "sell", "hold"]),
  limitPrice: Schema.Int,
  quantity: Schema.Int
})

type OrderPayload = typeof OrderPayloadSchema["Type"]

export const makeMarketMakerGame = (config?: {
  readonly players?: readonly string[]
  readonly maxDays?: number
  readonly clockStartMs?: number
  readonly orderTimeoutMs?: number
}): GameDefinition<MarketMakerWorld, MarketMakerObservation> => {
  const players = config?.players ?? ["m1", "m2", "m3"]
  const maxDays = config?.maxDays ?? 3
  const clockStartMs = config?.clockStartMs ?? 0
  const orderTimeoutMs = config?.orderTimeoutMs ?? 10_000

  const postOrderAction = defineAction<MarketMakerWorld, OrderPayload>({
    id: "postOrder",
    description: "Submit a private buy/sell limit order (or hold) for the daily call-market auction",
    source: { document: "spice-guild-rulebook", section: "2-orders" },
    paramsSchema: OrderPayloadSchema,
    legalPayloads: (world, playerId) => {
      const m = world.merchants[playerId]!
      const ref = world.referencePrice
      const out: OrderPayload[] = [{ side: "hold", limitPrice: 0, quantity: 0 }]
      const buyPrices = [Math.max(1, ref - 1), ref, ref + 2]
      for (const price of buyPrices) {
        if (m.gold >= price) {
          out.push({ side: "buy", limitPrice: price, quantity: 1 })
        }
      }
      if (m.spice >= 1) {
        const sellPrices = [Math.max(1, ref - 2), ref, ref + 1]
        for (const price of sellPrices) {
          out.push({ side: "sell", limitPrice: price, quantity: 1 })
        }
      }
      return out
    },
    validate: (world, playerId, params) => {
      const m = world.merchants[playerId]!
      if (params.side === "hold") {
        return params.quantity === 0 && params.limitPrice === 0
          ? { ok: true }
          : { ok: false, reason: "Hold order must have limitPrice=0 and quantity=0" }
      }
      if (params.limitPrice < 1 || params.quantity < 1) {
        return { ok: false, reason: "Limit orders require limitPrice >= 1 and quantity >= 1" }
      }
      if (params.side === "buy" && m.gold < params.limitPrice * params.quantity) {
        return { ok: false, reason: "Insufficient gold to cover buy order" }
      }
      if (params.side === "sell" && m.spice < params.quantity) {
        return { ok: false, reason: "Insufficient spice crates to cover sell order" }
      }
      return { ok: true }
    },
    apply: (world) => ({ world }),
    formatPayload: (p) =>
      p.side === "hold" ? "hold" : `${p.side.toUpperCase()} ${p.quantity} @ ${p.limitPrice}g`
  })

  return defineGameSync<MarketMakerWorld, MarketMakerObservation>({
    id: "market-maker",
    version: "1.0.0",
    description:
      "3-merchant double-auction commodity call market (Spice Guild Exchange) featuring editable private limit orders, uniform clearing price matching, harvest shocks, and virtual market days.",
    worldSchema: MarketMakerWorldSchema,
    initialWorld: () => {
      const merchants: Record<string, Merchant> = {}
      players.forEach((pid, idx) => {
        merchants[pid] = {
          id: pid,
          gold: 20 + idx * 2,
          spice: 3 - (idx % 2)
        }
      })
      return {
        players: [...players],
        day: 1,
        maxDays,
        clockStartMs,
        orderTimeoutMs,
        referencePrice: 6,
        lastHarvest: "steady",
        merchants,
        tradeTape: [],
        lastClearingSummary: "Exchange opened."
      }
    },
    flow: Flow.sequence(
      "marketRoot",
      Flow.until("marketLoop", {
        predicateId: "isExchangeClosed",
        maxIterations: 20,
        body: Flow.sequence(
          "marketSessionDay",
          Flow.chance("harvestReport", {
            distributionId: "harvestShock",
            handlerId: "applyHarvestShock"
          }),
          Flow.simultaneous("orderBookStep", "dailyCallAuction"),
          Flow.tick("advanceMarketDayClock", 1),
          Flow.transition("nextMarketDayStep", "advanceMarketDay")
        )
      }),
      Flow.complete("exchangeComplete")
    ),
    actions: [postOrderAction],
    decisions: [
      {
        id: "dailyCallAuction",
        description: "All merchants simultaneously post private editable buy/sell limit orders before the daily clearing bell",
        source: { document: "spice-guild-rulebook", section: "3-clearing" },
        participants: (w) => w.players,
        actions: ["postOrder"],
        mode: "simultaneous",
        visibility: "private",
        revisionPolicy: "editable",
        completion: CompletionPolicy.all,
        deadlineAtMs: (w) => w.clockStartMs + w.day * w.orderTimeoutMs,
        timeoutPolicy: TimeoutPolicy.defaultAction("postOrder", () => ({
          side: "hold",
          limitPrice: 0,
          quantity: 0
        })),
        resolveJoint: (world, submissions) => {
          interface BookOrder {
            readonly playerId: string
            readonly limitPrice: number
            remaining: number
            readonly order: number
          }
          const buys: BookOrder[] = []
          const sells: BookOrder[] = []
          for (const sub of submissions) {
            const p = sub.decodedPayload as OrderPayload
            if (p.side === "buy") {
              buys.push({
                playerId: sub.playerId,
                limitPrice: p.limitPrice,
                remaining: p.quantity,
                order: sub.order
              })
            } else if (p.side === "sell") {
              sells.push({
                playerId: sub.playerId,
                limitPrice: p.limitPrice,
                remaining: p.quantity,
                order: sub.order
              })
            }
          }

          // Price-time priority: highest bids first, lowest asks first
          buys.sort((a, b) => b.limitPrice - a.limitPrice || a.order - b.order)
          sells.sort((a, b) => a.limitPrice - b.limitPrice || a.order - b.order)

          // First pass: find crossing pairs to determine uniform clearing price
          const matches: {
            readonly buyerId: string
            readonly sellerId: string
            readonly qty: number
            readonly bid: number
            readonly ask: number
          }[] = []
          let bi = 0
          let si = 0
          while (bi < buys.length && si < sells.length) {
            const buy = buys[bi]!
            const sell = sells[si]!
            if (buy.limitPrice < sell.limitPrice) break
            const qty = Math.min(buy.remaining, sell.remaining)
            matches.push({
              buyerId: buy.playerId,
              sellerId: sell.playerId,
              qty,
              bid: buy.limitPrice,
              ask: sell.limitPrice
            })
            buy.remaining -= qty
            sell.remaining -= qty
            if (buy.remaining === 0) bi++
            if (sell.remaining === 0) si++
          }

          if (matches.length === 0) {
            return {
              world: {
                ...world,
                lastClearingSummary: `Day ${world.day}: No crossing orders cleared (ref=${world.referencePrice}g).`
              },
              events: [
                {
                  type: "MarketCleared",
                  payload: {
                    day: world.day,
                    clearedVolume: 0,
                    clearingPrice: null
                  }
                }
              ]
            }
          }

          const marginal = matches[matches.length - 1]!
          const clearingPrice = Math.floor((marginal.bid + marginal.ask) / 2)
          const nextMerchants: Record<string, Merchant> = { ...world.merchants }
          const newTrades: TradeRecord[] = []
          let clearedVolume = 0

          for (const m of matches) {
            const buyer = nextMerchants[m.buyerId]!
            const seller = nextMerchants[m.sellerId]!
            const cost = clearingPrice * m.qty
            nextMerchants[m.buyerId] = {
              ...buyer,
              gold: buyer.gold - cost,
              spice: buyer.spice + m.qty
            }
            nextMerchants[m.sellerId] = {
              ...seller,
              gold: seller.gold + cost,
              spice: seller.spice - m.qty
            }
            clearedVolume += m.qty
            newTrades.push({
              day: world.day,
              buyerId: m.buyerId,
              sellerId: m.sellerId,
              price: clearingPrice,
              quantity: m.qty
            })
          }

          return {
            world: {
              ...world,
              referencePrice: clearingPrice,
              merchants: nextMerchants,
              tradeTape: [...world.tradeTape, ...newTrades],
              lastClearingSummary: `Day ${world.day}: Cleared ${clearedVolume} crate(s) at uniform price ${clearingPrice}g.`
            },
            events: [
              {
                type: "MarketCleared",
                payload: {
                  day: world.day,
                  clearedVolume,
                  clearingPrice
                }
              }
            ]
          }
        }
      }
    ],
    distributions: [
      Distribution.categorical(
        "harvestShock",
        [
          { value: "bumper" as const, weight: 1 },
          { value: "steady" as const, weight: 2 },
          { value: "shortage" as const, weight: 1 }
        ],
        Schema.Literals(["bumper", "steady", "shortage"]) as unknown as Schema.Codec<
          "bumper" | "steady" | "shortage",
          Json,
          never,
          never
        >,
        "Daily spice harvest report shifting the market reference price"
      )
    ],
    chanceHandlers: [
      {
        id: "applyHarvestShock",
        description: "Adjusts daily reference price based on harvest report",
        source: { document: "spice-guild-rulebook", section: "1-harvest" },
        apply: (world, harvest: "bumper" | "steady" | "shortage") => {
          const delta = harvest === "bumper" ? -2 : harvest === "shortage" ? 3 : 0
          const nextRef = Math.max(2, world.referencePrice + delta)
          return {
            world: {
              ...world,
              lastHarvest: harvest,
              referencePrice: nextRef
            },
            events: [
              {
                type: "HarvestReported",
                payload: { day: world.day, harvest, referencePrice: nextRef }
              }
            ]
          }
        }
      }
    ],
    predicates: [
      {
        id: "isExchangeClosed",
        description: "True when all market days have cleared",
        evaluate: (w) => w.day > w.maxDays
      }
    ],
    transitions: [
      {
        id: "advanceMarketDay",
        description: "Advances to the next trading day",
        source: { document: "spice-guild-rulebook", section: "4-valuation" },
        apply: (w) => ({ world: { ...w, day: w.day + 1 } })
      }
    ],
    information: {
      hasHiddenState: true,
      observeWorld: (w) => ({
        day: Math.min(w.day, w.maxDays),
        maxDays: w.maxDays,
        referencePrice: w.referencePrice,
        lastHarvest: w.lastHarvest,
        merchants: Object.fromEntries(
          Object.entries(w.merchants).map(([k, m]) => [k, { ...m }])
        ),
        tradeTape: w.tradeTape.map((t) => ({ ...t })),
        lastClearingSummary: w.lastClearingSummary
      }),
      formatObservation: (obs) => {
        const lines = [
          `=== Spice Guild Exchange — Day ${obs.day}/${obs.maxDays} (Harvest: ${obs.lastHarvest}, Ref: ${obs.referencePrice}g) ===`,
          `  ${obs.lastClearingSummary}`
        ]
        for (const m of Object.values(obs.merchants)) {
          const nav = m.gold + m.spice * obs.referencePrice
          lines.push(`  - ${m.id}: ${m.gold}g | ${m.spice} spice (NAV ${nav}g)`)
        }
        return lines.join("\n")
      }
    },
    getOutcome: (world) => {
      const scores: Record<string, number> = {}
      for (const pid of world.players) {
        const m = world.merchants[pid]!
        scores[pid] = m.gold + m.spice * world.referencePrice
      }
      const ranked = [...world.players].sort((a, b) => scores[b]! - scores[a]!)
      const top = ranked[0]!
      const second = ranked[1]
      const isDraw = second !== undefined && scores[top] === scores[second]
      return {
        winner: isDraw ? null : top,
        isDraw,
        scores,
        summary: isDraw
          ? `Exchange tie at ${scores[top]}g NAV!`
          : `${top} wins the Spice Guild Exchange with ${scores[top]}g NAV!`
      }
    }
  })
}

export const MarketMakerGame = makeMarketMakerGame()

export const MarketMakerRulebook = SpiceGuildRulebook
