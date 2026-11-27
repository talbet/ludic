import type { ResolvedSubmission } from "../core/definition.js"

// ---------------------------------------------------------------------------
// Composable Tie-Breaking Policies
// ---------------------------------------------------------------------------

export interface BidEntry {
  readonly playerId: string
  readonly amount: number
  readonly order: number
  readonly timedOut?: boolean
}

export type TieBreakPolicy =
  | { readonly _tag: "FirstSubmitted" }
  | { readonly _tag: "SeatOrder"; readonly order: readonly string[] }
  | { readonly _tag: "NoWinnerOnTie" }
  | {
      readonly _tag: "Custom"
      readonly id: string
      readonly compare: (a: BidEntry, b: BidEntry) => number
    }

export const TieBreak = {
  /** Authoritative submission order wins ties (smaller `order` wins). */
  firstSubmitted: { _tag: "FirstSubmitted" } as const,

  /** Explicit rule-defined player/seat order wins ties (earlier in `order` wins). */
  seatOrder: (order: readonly string[]): TieBreakPolicy => ({
    _tag: "SeatOrder",
    order: [...order]
  }),

  /** Ties produce no winner (lot remains unsold / contested). */
  noWinnerOnTie: { _tag: "NoWinnerOnTie" } as const,

  /** Custom deterministic tie-break comparator (< 0 means `a` beats `b`). */
  custom: (
    id: string,
    compare: (a: BidEntry, b: BidEntry) => number
  ): TieBreakPolicy => ({
    _tag: "Custom",
    id,
    compare
  })
} as const

// ---------------------------------------------------------------------------
// Composable Auction Resolution Helpers
// ---------------------------------------------------------------------------

export type PaymentRule = "first-price" | "second-price"

export interface AuctionResolutionOptions {
  readonly payment: PaymentRule
  /** Minimum valid bid to qualify as an active bid (default 1). Bids below are treated as passes. */
  readonly minimumBid?: number
  /** Reserve price required to award the lot (default = minimumBid). */
  readonly reservePrice?: number
  /** Floor price paid by a sole bidder in a second-price auction (default = reservePrice ?? minimumBid ?? 0). */
  readonly secondPriceFloor?: number
  /** Deterministic tie-break policy when multiple bidders submit the top bid. */
  readonly tieBreak: TieBreakPolicy
}

export interface AuctionResolutionResult {
  readonly winner: string | null
  readonly winningBid: number
  readonly payment: number
  readonly runnerUpBid: number | null
  readonly tiedBidders: readonly string[]
  readonly qualifyingBids: readonly BidEntry[]
  readonly reason: "awarded" | "no-qualifying-bids" | "reserve-not-met" | "tie-no-winner"
}

export const Auction = {
  /**
   * Resolves highest-bid auctions (first-price or second-price / Vickrey) from a list of bids
   * with explicit reserve prices, floors, and deterministic tie-breaking.
   */
  resolveHighestBid(
    bids: readonly BidEntry[],
    options: AuctionResolutionOptions
  ): AuctionResolutionResult {
    const minimumBid = options.minimumBid ?? 1
    const reservePrice = options.reservePrice ?? minimumBid
    const effectiveFloor =
      options.payment === "second-price"
        ? Math.max(reservePrice, options.secondPriceFloor ?? reservePrice)
        : reservePrice

    const qualifying = bids.filter(
      (b) => Number.isFinite(b.amount) && b.amount >= minimumBid
    )

    if (qualifying.length === 0) {
      return {
        winner: null,
        winningBid: 0,
        payment: 0,
        runnerUpBid: null,
        tiedBidders: [],
        qualifyingBids: [],
        reason: "no-qualifying-bids"
      }
    }

    let maxBid = -Infinity
    for (const b of qualifying) {
      if (b.amount > maxBid) maxBid = b.amount
    }

    if (maxBid < effectiveFloor) {
      return {
        winner: null,
        winningBid: 0,
        payment: 0,
        runnerUpBid: null,
        tiedBidders: [],
        qualifyingBids: qualifying,
        reason: "reserve-not-met"
      }
    }

    const topBidders = qualifying.filter((b) => b.amount === maxBid)
    const tiedIds = topBidders.map((b) => b.playerId)

    let chosen: BidEntry | null = null
    if (topBidders.length === 1) {
      chosen = topBidders[0]!
    } else {
      switch (options.tieBreak._tag) {
        case "NoWinnerOnTie":
          return {
            winner: null,
            winningBid: 0,
            payment: 0,
            runnerUpBid: maxBid,
            tiedBidders: tiedIds,
            qualifyingBids: qualifying,
            reason: "tie-no-winner"
          }
        case "FirstSubmitted": {
          const sorted = topBidders.slice().sort((a, b) => a.order - b.order)
          chosen = sorted[0]!
          break
        }
        case "SeatOrder": {
          const seatIdx = new Map<string, number>()
          options.tieBreak.order.forEach((p, idx) => seatIdx.set(p, idx))
          const sorted = topBidders
            .slice()
            .sort(
              (a, b) =>
                (seatIdx.get(a.playerId) ?? Number.MAX_SAFE_INTEGER) -
                  (seatIdx.get(b.playerId) ?? Number.MAX_SAFE_INTEGER) ||
                a.order - b.order
            )
          chosen = sorted[0]!
          break
        }
        case "Custom": {
          const { compare } = options.tieBreak
          const sorted = topBidders
            .slice()
            .sort((a, b) => compare(a, b) || a.order - b.order)
          chosen = sorted[0]!
          break
        }
      }
    }

    const others = qualifying.filter((b) => b.playerId !== chosen.playerId)
    const runnerUpBid =
      others.length > 0 ? Math.max(...others.map((b) => b.amount)) : null

    const payment =
      options.payment === "first-price"
        ? chosen.amount
        : runnerUpBid !== null
          ? Math.max(effectiveFloor, runnerUpBid)
          : effectiveFloor

    return {
      winner: chosen.playerId,
      winningBid: chosen.amount,
      payment,
      runnerUpBid,
      tiedBidders: tiedIds,
      qualifyingBids: qualifying,
      reason: "awarded"
    }
  },

  /**
   * Extracts `BidEntry[]` from `ResolvedSubmission[]` using a typed extractor.
   */
  bidsFromSubmissions(
    submissions: readonly ResolvedSubmission[],
    extractAmount: (sub: ResolvedSubmission) => number | null
  ): readonly BidEntry[] {
    const bids: BidEntry[] = []
    for (const sub of submissions) {
      const amount = extractAmount(sub)
      if (amount !== null) {
        bids.push({
          playerId: sub.playerId,
          amount,
          order: sub.order,
          timedOut: sub.timedOut
        })
      }
    }
    return bids
  }
} as const

// ---------------------------------------------------------------------------
// Simultaneous Conflict Resolution Helpers
// ---------------------------------------------------------------------------

export interface ClaimEntry<T = string> {
  readonly playerId: string
  readonly target: T
  readonly priority: number
  readonly order: number
}

export interface ConflictResolutionResult<T = string> {
  readonly awarded: Readonly<Record<string, T>>
  readonly contested: readonly {
    readonly target: T
    readonly claimants: readonly string[]
    readonly winner: string | null
  }[]
}

export const Conflict = {
  /**
   * Resolves simultaneous claims on exclusive targets using explicit priority + tie-break policy.
   */
  resolveExclusiveClaims<T extends string>(
    claims: readonly ClaimEntry<T>[],
    tieBreak: TieBreakPolicy
  ): ConflictResolutionResult<T> {
    const byTarget = new Map<T, ClaimEntry<T>[]>()
    for (const claim of claims) {
      const list = byTarget.get(claim.target) ?? []
      list.push(claim)
      byTarget.set(claim.target, list)
    }

    const awarded: Record<string, T> = {}
    const contested: {
      readonly target: T
      readonly claimants: readonly string[]
      readonly winner: string | null
    }[] = []

    for (const [target, claimants] of byTarget) {
      if (claimants.length === 1) {
        awarded[claimants[0]!.playerId] = target
        continue
      }

      const resolved = Auction.resolveHighestBid(
        claimants.map((c) => ({
          playerId: c.playerId,
          amount: c.priority,
          order: c.order
        })),
        {
          payment: "first-price",
          minimumBid: Number.NEGATIVE_INFINITY,
          reservePrice: Number.NEGATIVE_INFINITY,
          tieBreak
        }
      )

      if (resolved.winner !== null) {
        awarded[resolved.winner] = target
      }
      contested.push({
        target,
        claimants: claimants.map((c) => c.playerId),
        winner: resolved.winner
      })
    }

    return { awarded, contested }
  }
} as const
