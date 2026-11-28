import { Schema } from "effect"
import { defineAction } from "../actions/index.js"
import {
  CompletionPolicy,
  defineGameSync,
  MergePolicy,
  TimeoutPolicy,
  type GameDefinition
} from "../core/definition.js"
import type { DomainEventInput, Json } from "../core/types.js"
import { Flow } from "../flow/index.js"
import { Distribution } from "../probability/index.js"

// ---------------------------------------------------------------------------
// Child Game: Virtual-Time Automated Race Simulation (Flow.tick + Chance)
// ---------------------------------------------------------------------------

export const RaceEntrantSchema = Schema.Struct({
  ownerId: Schema.String,
  mountName: Schema.String,
  speed: Schema.Int,
  stamina: Schema.Int,
  training: Schema.Literals(["sprint", "endurance", "rest"]),
  distance: Schema.Int,
  finishTime: Schema.NullOr(Schema.Int)
})

export type RaceEntrant = typeof RaceEntrantSchema["Type"]

export const FantasyRaceSimWorldSchema = Schema.Struct({
  trackLength: Schema.Int,
  segment: Schema.Int,
  maxSegments: Schema.Int,
  entrants: Schema.Array(RaceEntrantSchema),
  lastStrideRoll: Schema.Int
})

export type FantasyRaceSimWorld = typeof FantasyRaceSimWorldSchema["Type"]

const isRaceFinished = (world: FantasyRaceSimWorld): boolean =>
  world.segment >= world.maxSegments ||
  world.entrants.every((e) => e.finishTime !== null)

export const FantasyRaceSimGame: GameDefinition<FantasyRaceSimWorld> =
  defineGameSync<FantasyRaceSimWorld>({
    id: "fantasy-race-sim",
    version: "1.0.0",
    description:
      "Deterministic virtual-time race simulation nested inside Fantasy Racing Manager via Flow.simulate and Flow.tick.",
    worldSchema: FantasyRaceSimWorldSchema,
    initialWorld: () => ({
      trackLength: 24,
      segment: 0,
      maxSegments: 12,
      entrants: [
        {
          ownerId: "p1",
          mountName: "Bronze Griffin",
          speed: 4,
          stamina: 3,
          training: "rest",
          distance: 0,
          finishTime: null
        },
        {
          ownerId: "p2",
          mountName: "Silver Pegasus",
          speed: 4,
          stamina: 3,
          training: "rest",
          distance: 0,
          finishTime: null
        }
      ],
      lastStrideRoll: 0
    }),
    flow: Flow.sequence(
      "raceSimRoot",
      Flow.until("raceSimLoop", {
        predicateId: "isRaceFinished",
        maxIterations: 24,
        body: Flow.sequence(
          "raceSegment",
          Flow.tick("raceSegmentTick", 10),
          Flow.chance("raceStrideRoll", {
            distributionId: "strideDie",
            handlerId: "applyRaceSegment"
          })
        )
      }),
      Flow.complete("raceSimComplete")
    ),
    actions: [],
    decisions: [],
    predicates: [
      {
        id: "isRaceFinished",
        description: "True when all mounts cross the finish line or maxSegments elapses",
        evaluate: isRaceFinished
      }
    ],
    distributions: [
      Distribution.uniformInt(
        "strideDie",
        0,
        5,
        "Deterministic wind/stride variance seed for a 10-second race segment"
      )
    ],
    chanceHandlers: [
      {
        id: "applyRaceSegment",
        description: "Advances every mount for a 10-second virtual race segment",
        apply: (world, roll: number) => {
          const nextSegment = world.segment + 1
          const currentVirtualSeconds = nextSegment * 10
          const updatedEntrants = world.entrants.map((entrant, idx) => {
            if (entrant.finishTime !== null) return entrant
            const sprintBonus =
              entrant.training === "sprint" && nextSegment <= 2 ? 2 : 0
            const enduranceBonus =
              entrant.training === "endurance" && nextSegment >= 3 ? 2 : 0
            const restBonus = entrant.training === "rest" ? 1 : 0
            const variance = ((roll + idx * 2) % 3) + 1
            const step =
              entrant.speed +
              Math.floor(entrant.stamina / 2) +
              sprintBonus +
              enduranceBonus +
              restBonus +
              variance
            const nextDistance = entrant.distance + step
            const finished = nextDistance >= world.trackLength
            return {
              ...entrant,
              distance: nextDistance,
              finishTime: finished ? currentVirtualSeconds : null
            }
          })

          return {
            world: {
              ...world,
              segment: nextSegment,
              entrants: updatedEntrants,
              lastStrideRoll: roll
            },
            events: [
              {
                type: "RaceSegmentCompleted",
                payload: {
                  segment: nextSegment,
                  virtualSeconds: currentVirtualSeconds,
                  distances: updatedEntrants.map((e) => ({
                    ownerId: e.ownerId,
                    mountName: e.mountName,
                    distance: e.distance
                  }))
                }
              }
            ]
          }
        }
      }
    ],
    getOutcome: (world) => {
      const ranked = [...world.entrants].sort((a, b) => {
        const ta = a.finishTime ?? 9999
        const tb = b.finishTime ?? 9999
        if (ta !== tb) return ta - tb
        return b.distance - a.distance
      })
      const winner = ranked[0]?.ownerId ?? null
      const scores: Record<string, number> = {}
      for (const e of world.entrants) {
        scores[e.ownerId] = e.distance
      }
      return {
        winner,
        isDraw: false,
        scores,
        summary: winner
          ? `${ranked[0]!.mountName} (${winner}) wins the race!`
          : "No race entrants"
      }
    }
  })

// ---------------------------------------------------------------------------
// Parent Game: Fantasy Racing Manager (Manifesto §6 Hybrid!)
// Composes:
// 1. Private sealed recruitment auction (Flow.simultaneous, private + withdrawable)
// 2. Concurrent stable training + pari-mutuel betting (Flow.parallel + MergePolicy.custom)
// 3. Nested virtual-time automated race (Flow.simulate + Flow.tick + Chance)
// 4. Season settlement & hidden-info observation projection
// ---------------------------------------------------------------------------

export const MountSchema = Schema.Struct({
  name: Schema.String,
  speed: Schema.Int,
  stamina: Schema.Int
})

export type Mount = typeof MountSchema["Type"]

export const ManagerStateSchema = Schema.Struct({
  id: Schema.String,
  gold: Schema.Int,
  points: Schema.Int,
  mount: MountSchema
})

export type ManagerState = typeof ManagerStateSchema["Type"]

export const BetTicketSchema = Schema.Struct({
  backedOwnerId: Schema.String,
  stake: Schema.Int
})

export type BetTicket = typeof BetTicketSchema["Type"]

export const RaceSummarySchema = Schema.Struct({
  round: Schema.Int,
  winnerOwnerId: Schema.String,
  winnerMount: Schema.String,
  raceDurationSeconds: Schema.Int
})

export type RaceSummary = typeof RaceSummarySchema["Type"]

export const FantasyRacingWorldSchema = Schema.Struct({
  players: Schema.Array(Schema.String),
  round: Schema.Int,
  maxRounds: Schema.Int,
  bettingClockStartMs: Schema.Int,
  bettingTimeoutMs: Schema.Int,
  managers: Schema.Record(Schema.String, ManagerStateSchema),
  auctionPool: Schema.Array(MountSchema),
  currentAuctionMount: Schema.NullOr(MountSchema),
  trainingPlans: Schema.Record(
    Schema.String,
    Schema.Literals(["sprint", "endurance", "rest"])
  ),
  bets: Schema.Record(Schema.String, BetTicketSchema),
  raceHistory: Schema.Array(RaceSummarySchema),
  lastAuctionSummary: Schema.String
})

export type FantasyRacingWorld = typeof FantasyRacingWorldSchema["Type"]

export interface FantasyRacingObservation {
  readonly round: number
  readonly maxRounds: number
  readonly phase: "auction" | "prep-and-betting" | "racing" | "complete"
  readonly currentAuctionMount: Mount | null
  readonly managers: Readonly<
    Record<
      string,
      {
        readonly id: string
        readonly gold: number
        readonly points: number
        readonly mount: Mount
      }
    >
  >
  readonly raceHistory: readonly RaceSummary[]
  readonly lastAuctionSummary: string
}

export interface FantasyRacingConfig {
  readonly players?: readonly string[]
  readonly maxRounds?: number
  readonly startingGold?: number
  /**
   * Starting clock value (ms) for deterministic betting-market deadlines.
   * Defaults to `0` (synthetic fixture clock); pass `Date.now()` for live wall-clock hosts.
   */
  readonly startTimeMs?: number
  readonly bettingTimeoutMs?: number
}

const BidPayloadSchema = Schema.Struct({
  amount: Schema.Int
})

const TrainPayloadSchema = Schema.Struct({
  regimen: Schema.Literals(["sprint", "endurance", "rest"])
})

const BetPayloadSchema = Schema.Struct({
  backedOwnerId: Schema.String,
  stake: Schema.Int
})

const DEFAULT_AUCTION_MOUNTS: readonly Mount[] = [
  { name: "Stormwing Griffin", speed: 6, stamina: 4 },
  { name: "Cinderclaw Wyvern", speed: 5, stamina: 6 },
  { name: "Moonstride Pegasus", speed: 7, stamina: 3 }
]

/**
 * Manifesto §6 reference game composing private sealed auctions (`Flow.simultaneous`),
 * concurrent training + pari-mutuel betting (`Flow.parallel` + custom `MergePolicy`),
 * and virtual-time automated races (`Flow.simulate` + `Flow.tick`).
 */
export const makeFantasyRacingGame = (
  config: FantasyRacingConfig = {}
): GameDefinition<FantasyRacingWorld, FantasyRacingObservation> => {
  const players = config.players ?? ["p1", "p2"]
  const maxRounds = config.maxRounds ?? 2
  const startingGold = config.startingGold ?? 14
  const startTimeMs = config.startTimeMs ?? 0
  const bettingTimeoutMs = config.bettingTimeoutMs ?? 10_000

  const submitBidAction = defineAction<FantasyRacingWorld, { readonly amount: number }>({
    id: "submitBid",
    description: "Submit a private sealed gold bid for the featured champion mount",
    source: { document: "fantasy-racing-rules", section: "1-auction" },
    paramsSchema: BidPayloadSchema,
    legalPayloads: (world, playerId) => {
      const gold = world.managers[playerId]?.gold ?? 0
      const candidates = [0, 2, 4, 6, 8].filter((amt) => amt <= gold)
      return candidates.map((amount) => ({ amount }))
    },
    validate: (world, playerId, payload) => {
      const gold = world.managers[playerId]?.gold ?? 0
      if (payload.amount < 0) return { ok: false, reason: "Bid cannot be negative" }
      if (payload.amount > gold) {
        return { ok: false, reason: `Insufficient gold (have ${gold}, bid ${payload.amount})` }
      }
      return { ok: true }
    },
    apply: (world) => ({ world }),
    formatPayload: (p) => `${p.amount}g`
  })

  const setTrainingAction = defineAction<
    FantasyRacingWorld,
    { readonly regimen: "sprint" | "endurance" | "rest" }
  >({
    id: "setTraining",
    description: "Choose your stable's training regimen for the upcoming race",
    source: { document: "fantasy-racing-rules", section: "2.1-training" },
    paramsSchema: TrainPayloadSchema,
    legalPayloads: () => [
      { regimen: "sprint" },
      { regimen: "endurance" },
      { regimen: "rest" }
    ],
    apply: (world) => ({ world }),
    formatPayload: (p) => p.regimen
  })

  const placeBetAction = defineAction<
    FantasyRacingWorld,
    { readonly backedOwnerId: string; readonly stake: number }
  >({
    id: "placeBet",
    description: "Place a pari-mutuel wager on any manager's mount to win the race",
    source: { document: "fantasy-racing-rules", section: "2.2-betting" },
    paramsSchema: BetPayloadSchema,
    legalPayloads: (world, playerId) => {
      const gold = world.managers[playerId]?.gold ?? 0
      const stakes = [0, 2, 4].filter((s) => s <= gold)
      const out: { readonly backedOwnerId: string; readonly stake: number }[] = []
      for (const owner of world.players) {
        for (const stake of stakes) {
          out.push({ backedOwnerId: owner, stake })
        }
      }
      return out
    },
    validate: (world, playerId, payload) => {
      if (!world.players.includes(payload.backedOwnerId)) {
        return { ok: false, reason: `Unknown entrant "${payload.backedOwnerId}"` }
      }
      const gold = world.managers[playerId]?.gold ?? 0
      if (payload.stake < 0 || payload.stake > gold) {
        return { ok: false, reason: `Invalid wager stake ${payload.stake} (gold=${gold})` }
      }
      return { ok: true }
    },
    apply: (world) => ({ world }),
    formatPayload: (p) => `${p.stake}g on ${p.backedOwnerId}`
  })

  return defineGameSync<FantasyRacingWorld, FantasyRacingObservation>({
    id: "fantasy-racing",
    version: "1.0.0",
    description:
      "Hybrid fantasy racing manager composing private sealed recruitment auctions, parallel training & betting, and virtual-time nested race simulations.",
    worldSchema: FantasyRacingWorldSchema,
    initialWorld: () => {
      const managers: Record<string, ManagerState> = {}
      const trainingPlans: Record<string, "sprint" | "endurance" | "rest"> = {}
      const starterMounts: readonly Mount[] = [
        { name: "Copper Colt", speed: 4, stamina: 3 },
        { name: "Ash Filly", speed: 3, stamina: 4 },
        { name: "Moss Charger", speed: 4, stamina: 3 }
      ]
      players.forEach((pid, idx) => {
        managers[pid] = {
          id: pid,
          gold: startingGold,
          points: 0,
          mount: starterMounts[idx % starterMounts.length]!
        }
        trainingPlans[pid] = "rest"
      })
      return {
        players: [...players],
        round: 1,
        maxRounds,
        bettingClockStartMs: startTimeMs,
        bettingTimeoutMs,
        managers,
        auctionPool: [...DEFAULT_AUCTION_MOUNTS],
        currentAuctionMount: null,
        trainingPlans,
        bets: {},
        raceHistory: [],
        lastAuctionSummary: "Season opened."
      }
    },
    flow: Flow.sequence(
      "racingSeasonRoot",
      Flow.until("seasonLoop", {
        predicateId: "isSeasonFinished",
        maxIterations: 20,
        body: Flow.sequence(
          "seasonWeek",
          Flow.transition("prepareAuctionStep", "prepareAuction"),
          Flow.simultaneous("sealedAuctionStep", "sealedMountAuction"),
          Flow.parallel("prepAndBettingParallel", {
            mergeId: "mergePrepAndBetting",
            branches: [
              {
                branchId: "training",
                flow: Flow.simultaneous("trainingStep", "chooseTraining")
              },
              {
                branchId: "betting",
                flow: Flow.simultaneous("bettingStep", "placePariMutuelBet")
              }
            ]
          }),
          Flow.simulate("runAutomatedRaceStep", "runAutomatedRace"),
          Flow.tick("advanceCalendarWeek", 7),
          Flow.transition("advanceRoundStep", "advanceSeasonRound")
        )
      }),
      Flow.complete("seasonComplete")
    ),
    actions: [submitBidAction, setTrainingAction, placeBetAction],
    decisions: [
      {
        id: "sealedMountAuction",
        description: "All managers simultaneously submit private sealed bids for the auctioned mount",
        source: { document: "fantasy-racing-rules", section: "1-auction" },
        participants: (world) => world.players,
        actions: ["submitBid"],
        mode: "simultaneous",
        visibility: "private",
        revisionPolicy: "withdrawable",
        completion: CompletionPolicy.all,
        resolveJoint: (world, submissions) => {
          const lot = world.currentAuctionMount
          if (!lot) return { world }
          let bestBid = -1
          let winnerId: string | null = null
          const bidSummary: Record<string, number> = {}
          for (const sub of submissions) {
            const amount = (sub.decodedPayload as { readonly amount: number }).amount
            bidSummary[sub.playerId] = amount
            if (amount > bestBid) {
              bestBid = amount
              winnerId = sub.playerId
            }
          }
          if (winnerId !== null && bestBid > 0) {
            const winner = world.managers[winnerId]!
            const nextManagers = {
              ...world.managers,
              [winnerId]: {
                ...winner,
                gold: winner.gold - bestBid,
                mount: lot
              }
            }
            const summary = `${winnerId} recruited ${lot.name} for ${bestBid}g`
            return {
              world: {
                ...world,
                managers: nextManagers,
                currentAuctionMount: null,
                lastAuctionSummary: summary
              },
              events: [
                {
                  type: "AuctionResolved",
                  payload: {
                    mount: lot.name,
                    winnerId,
                    winningBid: bestBid,
                    bids: bidSummary
                  }
                }
              ]
            }
          }
          return {
            world: {
              ...world,
              currentAuctionMount: null,
              lastAuctionSummary: `No manager bid for ${lot.name}.`
            },
            events: [
              {
                type: "AuctionPassed",
                payload: { mount: lot.name, bids: bidSummary }
              }
            ]
          }
        }
      },
      {
        id: "chooseTraining",
        description: "Each manager simultaneously selects a training regimen for their mount",
        source: { document: "fantasy-racing-rules", section: "2.1-training" },
        participants: (world) => world.players,
        actions: ["setTraining"],
        mode: "simultaneous",
        visibility: "public",
        completion: CompletionPolicy.all,
        resolveJoint: (world, submissions) => {
          const plans: Record<string, "sprint" | "endurance" | "rest"> = {
            ...world.trainingPlans
          }
          for (const sub of submissions) {
            plans[sub.playerId] = (
              sub.decodedPayload as { readonly regimen: "sprint" | "endurance" | "rest" }
            ).regimen
          }
          return {
            world: {
              ...world,
              trainingPlans: plans
            },
            events: [
              {
                type: "TrainingPlansLocked",
                payload: { trainingPlans: plans }
              }
            ]
          }
        }
      },
      {
        id: "placePariMutuelBet",
        description:
          "Each manager simultaneously wagers gold into a pari-mutuel pool on any mount to win the upcoming race (closes on all submissions or betting deadline)",
        source: { document: "fantasy-racing-rules", section: "2.2-betting" },
        participants: (world) => world.players,
        actions: ["placeBet"],
        mode: "simultaneous",
        visibility: "private",
        completion: CompletionPolicy.all,
        deadlineAtMs: (world) =>
          world.bettingClockStartMs + world.round * world.bettingTimeoutMs,
        timeoutPolicy: TimeoutPolicy.defaultAction("placeBet", (_world, playerId) => ({
          backedOwnerId: playerId,
          stake: 0
        })),
        resolveJoint: (world, submissions) => {
          const bets: Record<string, BetTicket> = {}
          for (const sub of submissions) {
            const p = sub.decodedPayload as {
              readonly backedOwnerId: string
              readonly stake: number
            }
            bets[sub.playerId] = {
              backedOwnerId: p.backedOwnerId,
              stake: p.stake
            }
          }
          return {
            world: {
              ...world,
              bets
            },
            events: [
              {
                type: "BetsLocked",
                payload: { betCount: Object.keys(bets).length }
              }
            ]
          }
        }
      }
    ],
    merges: [
      MergePolicy.custom<FantasyRacingWorld>({
        id: "mergePrepAndBetting",
        description:
          "Combines training plans from the training branch with pari-mutuel bets from the betting branch and escrows wager stakes",
        source: { document: "fantasy-racing-rules", section: "2.3-parallel-merge" },
        merge: (baseWorld, branches) => {
          const trainingBranch = branches.find((b) => b.branchId === "training")
          const bettingBranch = branches.find((b) => b.branchId === "betting")
          if (!trainingBranch || !bettingBranch) {
            return {
              ok: false,
              conflictingBranches: branches.map((b) => b.branchId),
              reason: "Expected both training and betting branches"
            }
          }
          const nextManagers: Record<string, ManagerState> = { ...baseWorld.managers }
          for (const pid of baseWorld.players) {
            const ticket = bettingBranch.world.bets[pid]
            const mgr = nextManagers[pid]!
            if (ticket && ticket.stake > mgr.gold) {
              return {
                ok: false,
                conflictingBranches: ["training", "betting"],
                reason: `Manager "${pid}" bet ${ticket.stake}g exceeding available ${mgr.gold}g`
              }
            }
            if (ticket && ticket.stake > 0) {
              nextManagers[pid] = {
                ...mgr,
                gold: mgr.gold - ticket.stake
              }
            }
          }
          return {
            ok: true,
            world: {
              ...baseWorld,
              managers: nextManagers,
              trainingPlans: trainingBranch.world.trainingPlans,
              bets: bettingBranch.world.bets
            },
            events: [
              {
                type: "PreRacePreparationMerged",
                payload: {
                  trainingPlans: trainingBranch.world.trainingPlans,
                  betCount: Object.keys(bettingBranch.world.bets).length
                }
              }
            ]
          }
        }
      })
    ],
    simulations: [
      {
        id: "runAutomatedRace",
        description: "Runs the nested virtual-time FantasyRaceSimGame and settles race purses & pari-mutuel payouts",
        source: { document: "fantasy-racing-rules", section: "3-race" },
        childGame: FantasyRaceSimGame,
        createChildWorld: (parentWorld) => ({
          trackLength: 24,
          segment: 0,
          maxSegments: 12,
          entrants: parentWorld.players.map((pid) => {
            const mgr = parentWorld.managers[pid]!
            return {
              ownerId: pid,
              mountName: mgr.mount.name,
              speed: mgr.mount.speed,
              stamina: mgr.mount.stamina,
              training: parentWorld.trainingPlans[pid] ?? "rest",
              distance: 0,
              finishTime: null
            }
          }),
          lastStrideRoll: 0
        }),
        extractResult: (childSnapshot) => {
          const ranked = [...childSnapshot.world.entrants].sort((a, b) => {
            const ta = a.finishTime ?? 9999
            const tb = b.finishTime ?? 9999
            if (ta !== tb) return ta - tb
            return b.distance - a.distance
          })
          const winner = ranked[0]!
          return {
            winnerOwnerId: winner.ownerId,
            winnerMount: winner.mountName,
            raceDurationSeconds: childSnapshot.virtualTime ?? childSnapshot.world.segment * 10,
            placements: ranked.map((e) => ({
              ownerId: e.ownerId,
              mountName: e.mountName,
              distance: e.distance,
              finishTime: e.finishTime
            }))
          }
        },
        applyResult: (parentWorld, result) => {
          const nextManagers: Record<string, ManagerState> = { ...parentWorld.managers }
          // Winner receives 6g purse + 5 championship points
          const champ = nextManagers[result.winnerOwnerId]!
          nextManagers[result.winnerOwnerId] = {
            ...champ,
            gold: champ.gold + 6,
            points: champ.points + 5
          }

          // True pari-mutuel pool settlement: winners split the exact wagered pool proportionally
          // to their winning stakes (sum of payouts <= totalPool; zero gold created from thin air).
          let totalPool = 0
          let winningStakeTotal = 0
          for (const pid of parentWorld.players) {
            const ticket = parentWorld.bets[pid]
            if (ticket && ticket.stake > 0) {
              totalPool += ticket.stake
              if (ticket.backedOwnerId === result.winnerOwnerId) {
                winningStakeTotal += ticket.stake
              }
            }
          }

          const payouts: Record<string, number> = {}
          if (winningStakeTotal > 0 && totalPool > 0) {
            for (const pid of parentWorld.players) {
              const ticket = parentWorld.bets[pid]
              if (
                ticket &&
                ticket.stake > 0 &&
                ticket.backedOwnerId === result.winnerOwnerId
              ) {
                const payout = Math.floor((totalPool * ticket.stake) / winningStakeTotal)
                payouts[pid] = payout
                const cur = nextManagers[pid]!
                nextManagers[pid] = {
                  ...cur,
                  gold: cur.gold + payout,
                  points: cur.points + 1
                }
              }
            }
          }

          const summary: RaceSummary = {
            round: parentWorld.round,
            winnerOwnerId: result.winnerOwnerId,
            winnerMount: result.winnerMount,
            raceDurationSeconds: result.raceDurationSeconds
          }

          const events: DomainEventInput[] = [
            {
              type: "RaceSettled",
              payload: {
                round: parentWorld.round,
                winnerOwnerId: result.winnerOwnerId,
                winnerMount: result.winnerMount,
                raceDurationSeconds: result.raceDurationSeconds,
                totalPool,
                payouts: payouts as unknown as Json
              }
            }
          ]

          return {
            world: {
              ...parentWorld,
              managers: nextManagers,
              bets: {},
              raceHistory: [...parentWorld.raceHistory, summary]
            },
            events
          }
        },
        includeChildTrace: true,
        childTraceVisibility: "inherit"
      }
    ],
    predicates: [
      {
        id: "isSeasonFinished",
        description: "True when all scheduled season rounds have completed",
        evaluate: (world) => world.round > world.maxRounds
      }
    ],
    transitions: [
      {
        id: "prepareAuction",
        description: "Draws the next featured champion mount for the sealed recruitment auction",
        apply: (world) => {
          const nextMount =
            world.auctionPool[0] ?? { name: "Wild Pegasus", speed: 5, stamina: 5 }
          return {
            world: {
              ...world,
              auctionPool: world.auctionPool.slice(1),
              currentAuctionMount: nextMount
            },
            events: [
              {
                type: "AuctionLotPresented",
                payload: {
                  round: world.round,
                  mount: nextMount.name,
                  speed: nextMount.speed,
                  stamina: nextMount.stamina
                }
              }
            ]
          }
        }
      },
      {
        id: "advanceSeasonRound",
        description: "Advances the season calendar to the next race week",
        apply: (world) => ({
          world: {
            ...world,
            round: world.round + 1
          }
        })
      }
    ],
    information: {
      hasHiddenState: true,
      observeWorld: (world) => ({
        round: Math.min(world.round, world.maxRounds),
        maxRounds: world.maxRounds,
        phase:
          world.round > world.maxRounds
            ? "complete"
            : world.currentAuctionMount !== null
              ? "auction"
              : "prep-and-betting",
        currentAuctionMount: world.currentAuctionMount,
        managers: world.managers,
        raceHistory: world.raceHistory,
        lastAuctionSummary: world.lastAuctionSummary
      }),
      formatObservation: (obs) => {
        const lines = [
          `=== Fantasy Racing Manager — Week ${obs.round}/${obs.maxRounds} (${obs.phase}) ===`
        ]
        if (obs.currentAuctionMount) {
          lines.push(
            `  Auction Lot: ${obs.currentAuctionMount.name} (SPD ${obs.currentAuctionMount.speed} / STA ${obs.currentAuctionMount.stamina})`
          )
        }
        lines.push(`  Last Auction: ${obs.lastAuctionSummary}`)
        for (const mgr of Object.values(obs.managers)) {
          lines.push(
            `  - ${mgr.id}: ${mgr.points} pts | ${mgr.gold}g | Mount: ${mgr.mount.name} (SPD ${mgr.mount.speed} / STA ${mgr.mount.stamina})`
          )
        }
        if (obs.raceHistory.length > 0) {
          lines.push(
            "  Races:",
            ...obs.raceHistory.map(
              (r) =>
                `    Week ${r.round}: ${r.winnerMount} (${r.winnerOwnerId}) in ${r.raceDurationSeconds}s virtual`
            )
          )
        }
        return lines.join("\n")
      }
    },
    getOutcome: (world) => {
      const ranked = [...world.players].sort((a, b) => {
        const ma = world.managers[a]!
        const mb = world.managers[b]!
        if (mb.points !== ma.points) return mb.points - ma.points
        return mb.gold - ma.gold
      })
      const top = world.managers[ranked[0]!]!
      const second = ranked[1] ? world.managers[ranked[1]!]! : null
      const isDraw =
        second !== null && top.points === second.points && top.gold === second.gold
      const scores: Record<string, number> = {}
      for (const pid of world.players) {
        const m = world.managers[pid]!
        scores[pid] = m.points * 100 + m.gold
      }
      return {
        winner: isDraw ? null : top.id,
        isDraw,
        scores,
        summary: isDraw
          ? `Season tie at ${top.points} pts / ${top.gold}g!`
          : `${top.id} wins the Championship with ${top.points} pts and ${top.gold}g!`
      }
    }
  })
}

export const FantasyRacingGame = makeFantasyRacingGame()
