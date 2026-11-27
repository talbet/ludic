import { Schema } from "effect"
import { defineAction } from "../actions/index.js"
import { defineGameSync } from "../core/definition.js"
import type { Json } from "../core/types.js"
import { Flow } from "../flow/index.js"
import { Distribution } from "../probability/index.js"
import { evaluateChanceBranches, type AgentPolicy } from "../simulation/index.js"

// ---------------------------------------------------------------------------
// Authentic Can't Stop constants & helpers
// ---------------------------------------------------------------------------

export const CANT_STOP_COLUMNS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const

export const COLUMN_HEIGHTS: Readonly<Record<number, number>> = {
  2: 3,
  3: 5,
  4: 7,
  5: 9,
  6: 11,
  7: 13,
  8: 11,
  9: 9,
  10: 7,
  11: 5,
  12: 3
}

export const MAX_ACTIVE_RUNNERS = 3
export const COLUMNS_TO_WIN = 3

export const Roll4d6Distribution = Distribution.dice(
  "roll4d6",
  4,
  6,
  "Roll four standard six-sided dice"
)

export const CantStopTurnPhaseSchema = Schema.Literals([
  "rolling",
  "choosingPair",
  "decidingContinue",
  "busted",
  "ended"
])

export type CantStopTurnPhase = typeof CantStopTurnPhaseSchema["Type"]

export const CantStopWorldSchema = Schema.Struct({
  players: Schema.Array(Schema.String),
  activePlayerIndex: Schema.Int,
  /** permanent[playerId][columnStr] = progress (0..height) */
  permanent: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Int)),
  /** claimed[columnStr] = winning playerId (only claimed columns are present) */
  claimed: Schema.Record(Schema.String, Schema.String),
  /** active temporary runners for the current turn: columnStr -> height (1..columnHeight) */
  runners: Schema.Record(Schema.String, Schema.Int),
  lastRoll: Schema.NullOr(Schema.Array(Schema.Int)),
  legalPairings: Schema.Array(Schema.Array(Schema.Int)),
  turnPhase: CantStopTurnPhaseSchema,
  rollsThisTurn: Schema.Int,
  turnCount: Schema.Int,
  winner: Schema.NullOr(Schema.String)
})

export type CantStopWorld = typeof CantStopWorldSchema["Type"]

export const getActivePlayer = (world: CantStopWorld): string =>
  world.players[world.activePlayerIndex]!

export const getPlayerPosition = (
  world: CantStopWorld,
  playerId: string,
  col: number
): number => {
  const key = String(col)
  if (playerId === getActivePlayer(world) && Object.hasOwn(world.runners, key)) {
    return world.runners[key]!
  }
  return world.permanent[playerId]?.[key] ?? 0
}

export const countClaimedColumns = (
  world: CantStopWorld,
  playerId: string
): number => {
  let count = 0
  for (const owner of Object.values(world.claimed)) {
    if (owner === playerId) count++
  }
  return count
}

/**
 * Computes all legal column-advance pairings for a 4d6 roll under official Can't Stop rules:
 * - Partition 4 dice into 3 unordered sum pairs: (d0+d1, d2+d3), (d0+d2, d1+d3), (d0+d3, d1+d2).
 * - A column is playable if it is unclaimed, the player has not reached its top,
 *   and either a runner is already in that column or fewer than 3 runners are active.
 * - If both sums of a pairing can legally be played together, you must play both.
 * - If both sums are new columns and 2 runners are already active, you may choose either one.
 */
export const computeLegalPairings = (
  world: CantStopWorld,
  dice: readonly number[]
): readonly (readonly number[])[] => {
  if (dice.length !== 4) return []
  const [d0, d1, d2, d3] = dice as [number, number, number, number]
  const active = getActivePlayer(world)
  const activeRunners = Object.keys(world.runners)
  const runnerCount = activeRunners.length

  const hasRunner = (col: number): boolean => Object.hasOwn(world.runners, String(col))
  const isClaimed = (col: number): boolean => Object.hasOwn(world.claimed, String(col))
  const currentPos = (col: number): number => getPlayerPosition(world, active, col)
  const heightOf = (col: number): number => COLUMN_HEIGHTS[col]!

  const canPlayOne = (col: number): boolean =>
    !isClaimed(col) &&
    currentPos(col) < heightOf(col) &&
    (hasRunner(col) || runnerCount < MAX_ACTIVE_RUNNERS)

  const partitions: readonly (readonly [number, number])[] = [
    [d0 + d1, d2 + d3],
    [d0 + d2, d1 + d3],
    [d0 + d3, d1 + d2]
  ]

  const seen = new Set<string>()
  const options: number[][] = []

  const addOption = (cols: number[]): void => {
    const sorted = cols.slice().sort((a, b) => a - b)
    const key = sorted.join(",")
    if (!seen.has(key)) {
      seen.add(key)
      options.push(sorted)
    }
  }

  for (const [s1, s2] of partitions) {
    if (s1 === s2) {
      if (!canPlayOne(s1)) continue
      const pos = currentPos(s1)
      const height = heightOf(s1)
      if (pos + 2 <= height) {
        addOption([s1, s1])
      } else {
        addOption([s1])
      }
      continue
    }

    const p1 = canPlayOne(s1)
    const p2 = canPlayOne(s2)

    if (p1 && p2) {
      const needed = (hasRunner(s1) ? 0 : 1) + (hasRunner(s2) ? 0 : 1)
      if (runnerCount + needed <= MAX_ACTIVE_RUNNERS) {
        addOption([s1, s2])
      } else {
        // 2 active runners + 2 new columns: player must choose one of the two sums
        addOption([s1])
        addOption([s2])
      }
    } else if (p1) {
      addOption([s1])
    } else if (p2) {
      addOption([s2])
    }
  }

  options.sort((a, b) => {
    if (a.length !== b.length) return b.length - a.length
    for (let i = 0; i < a.length; i++) {
      if (a[i]! !== b[i]!) return a[i]! - b[i]!
    }
    return 0
  })

  return options
}

/**
 * Exact probability of busting on the next 4d6 roll from the current world state,
 * computed by enumerating all 1,296 equally likely 4d6 outcomes.
 */
export const exactBustProbability = (world: CantStopWorld): number => {
  const analysis = evaluateChanceBranches(Roll4d6Distribution, (dice) =>
    computeLegalPairings(world, dice).length === 0 ? 1 : 0
  )
  return analysis?.expectedValue ?? 0
}

/**
 * Exact expected number of runner steps gained on the next roll (assuming greedy max-step pairing,
 * and 0 on a bust), enumerated over all 1,296 4d6 outcomes.
 */
export const exactNextRollAnalysis = (world: CantStopWorld) => {
  const bust = evaluateChanceBranches(Roll4d6Distribution, (dice) =>
    computeLegalPairings(world, dice).length === 0 ? 1 : 0
  )!
  const steps = evaluateChanceBranches(Roll4d6Distribution, (dice) => {
    const pairings = computeLegalPairings(world, dice)
    if (pairings.length === 0) return 0
    return Math.max(...pairings.map((p) => p.length))
  })!
  return {
    bustProbability: bust.expectedValue,
    safeProbability: 1 - bust.expectedValue,
    expectedMaxSteps: steps.expectedValue,
    branchCount: bust.branchCount
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const ChoosePairingParamsSchema = Schema.Struct({
  columns: Schema.Array(
    Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 12 }))
  ).check(Schema.isMinLength(1), Schema.isMaxLength(2))
})

const ChoosePairingAction = defineAction({
  id: "choosePairing",
  description: "Choose a legal dice pairing to place or advance temporary runners",
  source: {
    document: "cant-stop-rules",
    section: "Pairing Dice & Placing Runners"
  },
  paramsSchema: ChoosePairingParamsSchema as unknown as Schema.Codec<
    { readonly columns: readonly number[] },
    Json,
    never,
    never
  >,
  selections: [
    {
      name: "columns",
      description: "Select one of the legal column pairings from the current roll",
      kind: "enum",
      options: (world: CantStopWorld) =>
        world.legalPairings.map((cols) => ({
          value: cols as unknown as Json,
          label:
            cols.length === 2
              ? cols[0] === cols[1]
                ? `Advance ${cols[0]} twice`
                : `Advance ${cols[0]} and ${cols[1]}`
              : `Advance ${cols[0]}`
        }))
    }
  ],
  formatPayload: (p) => `[${p.columns.join(", ")}]`,
  legalPayloads: (world) =>
    world.legalPairings.map((columns) => ({ columns })),
  validate: (world, playerId, params) => {
    if (world.turnPhase !== "choosingPair") {
      return { ok: false, reason: "Not currently choosing a dice pairing" }
    }
    if (getActivePlayer(world) !== playerId) {
      return { ok: false, reason: `It is ${getActivePlayer(world)}'s turn` }
    }
    const targetKey = params.columns.slice().sort((a, b) => a - b).join(",")
    const isLegal = world.legalPairings.some(
      (p) => p.slice().sort((a, b) => a - b).join(",") === targetKey
    )
    if (!isLegal) {
      return {
        ok: false,
        reason: `Pairing [${params.columns.join(", ")}] is not legal for roll [${(world.lastRoll ?? []).join(", ")}]`
      }
    }
    return { ok: true }
  },
  apply: (world, playerId, params) => {
    const nextRunners: Record<string, number> = { ...world.runners }
    for (const col of params.columns) {
      const key = String(col)
      const base = Object.hasOwn(nextRunners, key)
        ? nextRunners[key]!
        : (world.permanent[playerId]?.[key] ?? 0)
      nextRunners[key] = Math.min(COLUMN_HEIGHTS[col]!, base + 1)
    }

    return {
      world: {
        ...world,
        runners: nextRunners,
        legalPairings: [],
        turnPhase: "decidingContinue" as const
      },
      events: [
        {
          type: "RunnersAdvanced",
          payload: {
            player: playerId,
            columns: [...params.columns],
            runners: nextRunners
          }
        }
      ]
    }
  }
})

const EmptyParamsSchema = Schema.Struct({})

const RollAgainAction = defineAction<CantStopWorld, Record<string, never>>({
  id: "rollAgain",
  description: "Push your luck and roll all four dice again",
  source: {
    document: "cant-stop-rules",
    section: "Continuing or Stopping"
  },
  paramsSchema: EmptyParamsSchema as unknown as Schema.Codec<
    Record<string, never>,
    Json,
    never,
    never
  >,
  formatPayload: () => "roll again",
  isAvailable: (world, playerId) =>
    world.turnPhase === "decidingContinue" && getActivePlayer(world) === playerId,
  validate: (world, playerId) => {
    if (world.turnPhase !== "decidingContinue") {
      return { ok: false, reason: "Not currently deciding whether to roll again or stop" }
    }
    if (getActivePlayer(world) !== playerId) {
      return { ok: false, reason: `It is ${getActivePlayer(world)}'s turn` }
    }
    return { ok: true }
  },
  apply: (world, playerId) => ({
    world: {
      ...world,
      turnPhase: "rolling"
    },
    events: [
      {
        type: "PlayerPushedLuck",
        payload: { player: playerId, rollsThisTurn: world.rollsThisTurn }
      }
    ]
  })
})

const StopTurnAction = defineAction<CantStopWorld, Record<string, never>>({
  id: "stop",
  description: "Lock in temporary runner progress, claim completed columns, and end your turn",
  source: {
    document: "cant-stop-rules",
    section: "Stopping & Claiming Columns"
  },
  paramsSchema: EmptyParamsSchema as unknown as Schema.Codec<
    Record<string, never>,
    Json,
    never,
    never
  >,
  formatPayload: () => "stop & bank progress",
  isAvailable: (world, playerId) =>
    world.turnPhase === "decidingContinue" && getActivePlayer(world) === playerId,
  validate: (world, playerId) => {
    if (world.turnPhase !== "decidingContinue") {
      return { ok: false, reason: "Not currently deciding whether to roll again or stop" }
    }
    if (getActivePlayer(world) !== playerId) {
      return { ok: false, reason: `It is ${getActivePlayer(world)}'s turn` }
    }
    return { ok: true }
  },
  apply: (world, playerId) => {
    const nextPermanent: Record<string, Record<string, number>> = {}
    for (const [pid, cols] of Object.entries(world.permanent)) {
      nextPermanent[pid] = { ...cols }
    }
    const nextClaimed: Record<string, string> = { ...world.claimed }
    const newlyClaimed: number[] = []

    const activePerm = nextPermanent[playerId] ?? {}
    nextPermanent[playerId] = activePerm

    for (const [colKey, pos] of Object.entries(world.runners)) {
      const col = Number(colKey)
      activePerm[colKey] = pos
      if (pos >= COLUMN_HEIGHTS[col]! && !Object.hasOwn(nextClaimed, colKey)) {
        nextClaimed[colKey] = playerId
        newlyClaimed.push(col)
        // Clear other players' markers in claimed column
        for (const otherId of world.players) {
          if (otherId !== playerId && nextPermanent[otherId]) {
            delete nextPermanent[otherId]![colKey]
          }
        }
      }
    }

    let claimedCount = 0
    for (const owner of Object.values(nextClaimed)) {
      if (owner === playerId) claimedCount++
    }

    const won = claimedCount >= COLUMNS_TO_WIN
    const nextPlayerIndex = won
      ? world.activePlayerIndex
      : (world.activePlayerIndex + 1) % world.players.length

    const events: { type: string; payload: Json }[] = [
      {
        type: "ProgressBanked",
        payload: {
          player: playerId,
          committedRunners: world.runners,
          newlyClaimed
        }
      }
    ]
    if (won) {
      events.push({
        type: "WinnerDeclared",
        payload: { winner: playerId, claimedCount }
      })
    }

    return {
      world: {
        ...world,
        permanent: nextPermanent,
        claimed: nextClaimed,
        runners: {},
        lastRoll: null,
        legalPairings: [],
        turnPhase: "ended",
        activePlayerIndex: nextPlayerIndex,
        turnCount: world.turnCount + 1,
        winner: won ? playerId : null
      },
      events
    }
  }
})

// ---------------------------------------------------------------------------
// Formatter & Heuristic Policies for Rollouts / EV
// ---------------------------------------------------------------------------

export const formatCantStopBoard = (world: CantStopWorld): string => {
  const active = getActivePlayer(world)
  const lines: string[] = [
    `Can't Stop — Turn ${world.turnCount + 1} | Active: ${active} | Phase: ${world.turnPhase}`
  ]
  if (world.lastRoll) {
    lines.push(`Last roll: [${world.lastRoll.join(", ")}]`)
  }

  const header = "Col  Ht  Claimed  " + world.players.map((p) => p.padEnd(6)).join(" ") + "  Runner"
  lines.push(header)
  for (const col of CANT_STOP_COLUMNS) {
    const key = String(col)
    const ht = COLUMN_HEIGHTS[col]!
    const owner = (world.claimed[key] ?? "-").padEnd(7)
    const permCols = world.players
      .map((p) => String(world.permanent[p]?.[key] ?? 0).padEnd(6))
      .join(" ")
    const runner = Object.hasOwn(world.runners, key)
      ? `*${world.runners[key]}/${ht}`
      : ""
    lines.push(
      `${String(col).padStart(3)}  ${String(ht).padStart(2)}  ${owner}  ${permCols}  ${runner}`
    )
  }

  if (world.turnPhase === "decidingContinue") {
    const bustP = exactBustProbability(world)
    lines.push(
      `Active runners: ${Object.keys(world.runners).length}/${MAX_ACTIVE_RUNNERS} | Exact bust probability on next roll: ${(bustP * 100).toFixed(1)}%`
    )
  }

  if (world.winner) {
    lines.push(`Winner: ${world.winner}`)
  }

  return lines.join("\n")
}

export const createCantStopWorld = (
  players: readonly string[] = ["P1", "P2"]
): CantStopWorld => {
  const permanent: Record<string, Record<string, number>> = {}
  for (const p of players) {
    permanent[p] = {}
  }
  return {
    players: [...players],
    activePlayerIndex: 0,
    permanent,
    claimed: {},
    runners: {},
    lastRoll: null,
    legalPairings: [],
    turnPhase: "rolling",
    rollsThisTurn: 0,
    turnCount: 0,
    winner: null
  }
}

export const makeCantStopGame = (players: readonly string[] = ["P1", "P2"]) =>
  defineGameSync<CantStopWorld>({
    id: "cant-stop",
    version: "1.0.0",
    description:
      "Can't Stop push-your-luck dice game demonstrating Stage 2 explicit chance, repeated decisions, rollouts, and exact EV analysis.",
    worldSchema: CantStopWorldSchema as unknown as Schema.Codec<
      CantStopWorld,
      Json,
      never,
      never
    >,
    initialWorld: () => createCantStopWorld(players),
    flow: Flow.sequence(
      "cs.root",
      Flow.until("cs.gameLoop", {
        predicateId: "isGameOver",
        maxIterations: 2_000,
        body: Flow.sequence(
          "cs.turn",
          Flow.transition("cs.startTurn", "startTurn"),
          Flow.until("cs.turnLoop", {
            predicateId: "isTurnEnded",
            maxIterations: 200,
            body: Flow.sequence(
              "cs.rollCycle",
              Flow.chance("cs.rollDice", {
                distributionId: "roll4d6",
                handlerId: "applyRoll"
              }),
              Flow.branch("cs.checkBust", {
                predicateId: "didBust",
                yes: Flow.transition("cs.resolveBust", "resolveBust"),
                no: Flow.sequence(
                  "cs.playRoll",
                  Flow.decision("cs.pickPair", "choosePairingSpec"),
                  Flow.decision("cs.continueOrStop", "continueOrStopSpec")
                )
              })
            )
          })
        )
      }),
      Flow.complete("cs.done")
    ),
    actions: [ChoosePairingAction, RollAgainAction, StopTurnAction],
    decisions: [
      {
        id: "choosePairingSpec",
        description: "Active player selects a legal dice pairing",
        source: { document: "cant-stop-rules", section: "Pairing Dice" },
        participants: (world) => [getActivePlayer(world)],
        actions: ["choosePairing"]
      },
      {
        id: "continueOrStopSpec",
        description: "Active player chooses whether to roll again or bank progress",
        source: { document: "cant-stop-rules", section: "Continuing or Stopping" },
        participants: (world) => [getActivePlayer(world)],
        actions: ["rollAgain", "stop"]
      }
    ],
    predicates: [
      {
        id: "isGameOver",
        description: "True when any player has claimed 3 columns",
        source: { document: "cant-stop-rules", section: "Winning the Game" },
        evaluate: (world) => world.winner !== null
      },
      {
        id: "isTurnEnded",
        description: "True when the active player has busted or stopped",
        evaluate: (world) => world.turnPhase === "ended"
      },
      {
        id: "didBust",
        description: "True when no legal pairing exists for the current roll",
        source: { document: "cant-stop-rules", section: "Busting" },
        evaluate: (world) => world.legalPairings.length === 0
      }
    ],
    transitions: [
      {
        id: "startTurn",
        description: "Initialize a fresh turn for the active player",
        apply: (world) => ({
          world: {
            ...world,
            runners: {},
            lastRoll: null,
            legalPairings: [],
            turnPhase: "rolling",
            rollsThisTurn: 0
          },
          events: [
            {
              type: "TurnStarted",
              payload: {
                player: getActivePlayer(world),
                turnNumber: world.turnCount + 1
              }
            }
          ]
        })
      },
      {
        id: "resolveBust",
        description: "Lose all temporary runner progress and pass turn to next player",
        source: { document: "cant-stop-rules", section: "Busting" },
        apply: (world) => {
          const bustedPlayer = getActivePlayer(world)
          const nextPlayerIndex = (world.activePlayerIndex + 1) % world.players.length
          return {
            world: {
              ...world,
              runners: {},
              legalPairings: [],
              turnPhase: "ended",
              activePlayerIndex: nextPlayerIndex,
              turnCount: world.turnCount + 1
            },
            events: [
              {
                type: "PlayerBusted",
                payload: {
                  player: bustedPlayer,
                  roll: world.lastRoll,
                  lostRunners: world.runners
                }
              }
            ]
          }
        }
      }
    ],
    distributions: [Roll4d6Distribution],
    chanceHandlers: [
      {
        id: "applyRoll",
        description: "Record 4d6 outcome and compute legal dice pairings",
        source: { document: "cant-stop-rules", section: "Rolling & Pairing" },
        apply: (world, dice: readonly number[]) => {
          const pairings = computeLegalPairings(world, dice)
          return {
            world: {
              ...world,
              lastRoll: [...dice],
              legalPairings: pairings.map((p) => [...p]),
              rollsThisTurn: world.rollsThisTurn + 1,
              turnPhase: pairings.length === 0 ? "busted" : "choosingPair"
            },
            events: [
              {
                type: "DiceRolled",
                payload: {
                  player: getActivePlayer(world),
                  dice: [...dice],
                  legalPairingCount: pairings.length
                }
              }
            ]
          }
        }
      }
    ],
    formatWorld: formatCantStopBoard,
    getOutcome: (world) => {
      const scores: Record<string, number> = {}
      for (const p of world.players) {
        scores[p] = countClaimedColumns(world, p)
      }
      return {
        winner: world.winner,
        isDraw: false,
        scores,
        summary: world.winner
          ? `${world.winner} wins with ${scores[world.winner]} claimed columns in ${world.turnCount} turns`
          : "In progress"
      }
    }
  })

export const CantStopGame = makeCantStopGame(["P1", "P2"])

/**
 * Simple risk-threshold heuristic policy for rollouts:
 * - Always picks the pairing that advances the most columns (preferring columns near completion).
 * - Stops when all 3 runners are active AND either a column is ready to claim or gained steps >= stopThreshold.
 */
export const cantStopThresholdPolicy = (
  stopAfterSteps = 4
): AgentPolicy<CantStopWorld> => ({
  name: `cant-stop-threshold(${stopAfterSteps})`,
  choose: ({ snapshot, playerId, legalActions, prng }) => {
    const world = snapshot.world
    const pairGroup = legalActions.find((g) => g.actionId === "choosePairing")
    if (pairGroup && pairGroup.payloads.length > 0) {
      let best = pairGroup.payloads[0]!
      let bestScore = -Infinity
      for (const item of pairGroup.payloads) {
        const cols = (item.payload as { columns: number[] }).columns
        let score = cols.length * 10
        for (const c of cols) {
          const pos = getPlayerPosition(world, playerId, c) + 1
          score += (pos / COLUMN_HEIGHTS[c]!) * 8
          if (Object.hasOwn(world.runners, String(c))) score += 3
        }
        if (score > bestScore) {
          bestScore = score
          best = item
        }
      }
      return {
        choice: {
          windowId: pairGroup.windowId,
          actionId: pairGroup.actionId,
          payload: best.payload
        },
        nextPrng: prng
      }
    }

    const stopGroup = legalActions.find((g) => g.actionId === "stop")
    const rollGroup = legalActions.find((g) => g.actionId === "rollAgain")

    if (stopGroup && rollGroup) {
      const runnerEntries = Object.entries(world.runners)
      const hasClaimable = runnerEntries.some(
        ([k, pos]) => pos >= COLUMN_HEIGHTS[Number(k)]!
      )
      let gainedSteps = 0
      for (const [k, pos] of runnerEntries) {
        gainedSteps += pos - (world.permanent[playerId]?.[k] ?? 0)
      }
      const shouldStop =
        runnerEntries.length >= MAX_ACTIVE_RUNNERS &&
        (hasClaimable || gainedSteps >= stopAfterSteps)

      const chosen = shouldStop ? stopGroup : rollGroup
      return {
        choice: {
          windowId: chosen.windowId,
          actionId: chosen.actionId,
          payload: chosen.payloads[0]!.payload
        },
        nextPrng: prng
      }
    }

    const firstGroup = legalActions[0]!
    return {
      choice: {
        windowId: firstGroup.windowId,
        actionId: firstGroup.actionId,
        payload: firstGroup.payloads[0]!.payload
      },
      nextPrng: prng
    }
  }
})

/**
 * Utility evaluation function for Can't Stop rollouts:
 * 1.0 for a win, 0.0 for a loss, or normalized fractional progress if rollout truncated.
 */
export const evaluateCantStopUtility = (
  snapshot: { readonly world: CantStopWorld },
  playerId: string
): number => {
  const world = snapshot.world
  if (world.winner !== null) {
    return world.winner === playerId ? 1 : 0
  }
  const claimed = countClaimedColumns(world, playerId)
  let partialProgress = 0
  for (const col of CANT_STOP_COLUMNS) {
    const key = String(col)
    if (Object.hasOwn(world.claimed, key)) continue
    const pos = world.permanent[playerId]?.[key] ?? 0
    partialProgress += pos / COLUMN_HEIGHTS[col]!
  }
  return Math.min(0.95, (claimed + partialProgress * 0.25) / COLUMNS_TO_WIN)
}
