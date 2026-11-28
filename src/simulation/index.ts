import { Effect } from "effect"
import type { GameDefinition } from "../core/definition.js"
import type { GameError } from "../core/errors.js"
import {
  advance,
  deserializeSnapshot,
  legalActionsForPlayer,
  serializeSnapshot,
  submitCommand,
  triggerDeadline,
  type LegalActionGroup
} from "../core/kernel.js"
import type { Command, Json, Snapshot } from "../core/types.js"
import {
  ChanceService,
  createPrngState,
  forkPrng,
  nextIntInRange,
  type Distribution,
  type PrngState
} from "../probability/index.js"

// ---------------------------------------------------------------------------
// Agent Policy Protocol (shared by random, heuristic, search & LLM agents)
// ---------------------------------------------------------------------------

export interface PolicyChoice {
  readonly windowId: string
  readonly actionId: string
  readonly payload: Json
}

export interface AgentPolicy<S> {
  readonly name: string
  readonly choose: (context: {
    readonly game: GameDefinition<S, any>
    readonly snapshot: Snapshot<S>
    readonly playerId: string
    readonly legalActions: readonly LegalActionGroup[]
    readonly prng: PrngState
  }) => { readonly choice: PolicyChoice | null; readonly nextPrng: PrngState }
}

export const flattenLegalChoices = (
  groups: readonly LegalActionGroup[]
): readonly PolicyChoice[] => {
  const flat: PolicyChoice[] = []
  for (const g of groups) {
    for (const p of g.payloads) {
      flat.push({
        windowId: g.windowId,
        actionId: g.actionId,
        payload: p.payload
      })
    }
  }
  return flat
}

export const randomPolicy = <S>(): AgentPolicy<S> => ({
  name: "uniform-random",
  choose: ({ legalActions, prng }) => {
    const flat = flattenLegalChoices(legalActions)
    if (flat.length === 0) {
      return { choice: null, nextPrng: prng }
    }
    const { value, nextState } = nextIntInRange(prng, 0, flat.length - 1)
    return {
      choice: flat[value]!,
      nextPrng: nextState
    }
  }
})

export const firstLegalPolicy = <S>(): AgentPolicy<S> => ({
  name: "first-legal",
  choose: ({ legalActions, prng }) => {
    const flat = flattenLegalChoices(legalActions)
    if (flat.length === 0) {
      return { choice: null, nextPrng: prng }
    }
    return {
      choice: flat[0]!,
      nextPrng: prng
    }
  }
})

// ---------------------------------------------------------------------------
// Exact Chance-Branch Analysis (for finite inspectable distributions)
// ---------------------------------------------------------------------------

export interface ExactExpectationResult {
  readonly distributionId: string
  readonly exact: true
  readonly branchCount: number
  readonly totalProbability: number
  readonly expectedValue: number
  readonly variance: number
  readonly stdDev: number
  readonly min: number
  readonly max: number
}

export const evaluateChanceBranches = <A>(
  distribution: Distribution<A>,
  evaluate: (outcome: A) => number,
  maxOutcomes?: number
): ExactExpectationResult | null => {
  const branches = distribution.enumerate(maxOutcomes)
  if (!branches || branches.length === 0) {
    return null
  }

  let totalProbability = 0
  let mean = 0
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY

  const values: { readonly value: number; readonly probability: number }[] = []

  for (const branch of branches) {
    if (branch.probability <= 0) continue
    const value = evaluate(branch.outcome)
    totalProbability += branch.probability
    mean += value * branch.probability
    if (value < min) min = value
    if (value > max) max = value
    values.push({ value, probability: branch.probability })
  }

  if (values.length === 0) {
    return null
  }

  let variance = 0
  for (const item of values) {
    const diff = item.value - mean
    variance += item.probability * diff * diff
  }

  return {
    distributionId: distribution.id,
    exact: true,
    branchCount: values.length,
    totalProbability,
    expectedValue: mean,
    variance,
    stdDev: Math.sqrt(Math.max(0, variance)),
    min,
    max
  }
}

// ---------------------------------------------------------------------------
// Isolated Rollouts & Candidate Action Comparison
// ---------------------------------------------------------------------------

export interface RolloutOptions<S> {
  readonly samples: number
  readonly baseSeed?: number
  readonly maxDecisions?: number
  readonly stepBudget?: number
  readonly policy?: AgentPolicy<S>
  readonly policiesByPlayer?: Readonly<Record<string, AgentPolicy<S>>>
  readonly evaluate: (snapshot: Snapshot<S>, playerId: string) => number
  readonly perspectivePlayerId: string
}

export interface SampleStatistics {
  readonly samples: number
  readonly mean: number
  readonly variance: number
  readonly stdDev: number
  readonly standardError: number
  readonly ci95Low: number
  readonly ci95High: number
  readonly min: number
  readonly max: number
}

export interface RolloutSummary {
  readonly perspectivePlayerId: string
  readonly stats: SampleStatistics
  readonly completedSamples: number
  readonly truncatedSamples: number
  readonly winRate: number | null
  readonly drawRate: number | null
  readonly averageDecisions: number
  readonly assumptions: {
    readonly baseSeed: number
    readonly maxDecisions: number
    readonly defaultPolicy: string
    readonly playerPolicies: Readonly<Record<string, string>>
    readonly exact: false
  }
}

export const computeSampleStatistics = (values: readonly number[]): SampleStatistics => {
  const n = values.length
  if (n === 0) {
    return {
      samples: 0,
      mean: 0,
      variance: 0,
      stdDev: 0,
      standardError: 0,
      ci95Low: 0,
      ci95High: 0,
      min: 0,
      max: 0
    }
  }

  let sum = 0
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const v of values) {
    sum += v
    if (v < min) min = v
    if (v > max) max = v
  }
  const mean = sum / n

  let sumSq = 0
  for (const v of values) {
    const diff = v - mean
    sumSq += diff * diff
  }
  const variance = n > 1 ? sumSq / (n - 1) : 0
  const stdDev = Math.sqrt(Math.max(0, variance))
  const standardError = n > 0 ? stdDev / Math.sqrt(n) : 0
  const halfWidth = 1.96 * standardError

  return {
    samples: n,
    mean,
    variance,
    stdDev,
    standardError,
    ci95Low: mean - halfWidth,
    ci95High: mean + halfWidth,
    min,
    max
  }
}

const cloneSnapshotIsolated = <S>(
  game: GameDefinition<S, any>,
  snapshot: Snapshot<S>,
  rolloutSeed: PrngState
): Effect.Effect<Snapshot<S>, GameError> =>
  serializeSnapshot(game, snapshot).pipe(
    Effect.flatMap((json) => deserializeSnapshot(game, json)),
    Effect.map((cloned) => ({
      ...cloned,
      randomState: rolloutSeed as unknown as Json
    }))
  )

const playSingleRollout = <S>(
  game: GameDefinition<S, any>,
  isolatedStart: Snapshot<S>,
  options: {
    readonly maxDecisions: number
    readonly stepBudget?: number
    readonly defaultPolicy: AgentPolicy<S>
    readonly policiesByPlayer: Readonly<Record<string, AgentPolicy<S>>>
    readonly policyPrng: PrngState
  }
): Effect.Effect<
  { readonly snapshot: Snapshot<S>; readonly decisions: number; readonly truncated: boolean },
  GameError
> =>
  Effect.gen(function* () {
    let current = isolatedStart
    let policyPrng = options.policyPrng
    let decisions = 0

    if (current.status === "running") {
      const advanced = yield* advance(game, current, {
        ...(options.stepBudget !== undefined ? { budget: options.stepBudget } : {})
      })
      current = advanced.snapshot
    }

    while (current.status === "waiting" && decisions < options.maxDecisions) {
      if (current.pending.length === 0) break

      // Consult each eligible unsubmitted participant across all open windows (supports Flow.parallel)
      let pickedAction: { readonly playerId: string; readonly choice: PolicyChoice } | null = null
      for (const window of current.pending) {
        const subs = window.submissions ?? {}
        const candidatePlayers =
          window.mode === "simultaneous"
            ? window.participants.filter((p) => !Object.hasOwn(subs, p))
            : window.participants

        for (const pid of candidatePlayers) {
          const legal = legalActionsForPlayer(game, current, pid).filter(
            (g) => g.windowId === window.windowId
          )
          const policy = Object.hasOwn(options.policiesByPlayer, pid)
            ? options.policiesByPlayer[pid]!
            : options.defaultPolicy
          const picked = policy.choose({
            game,
            snapshot: current,
            playerId: pid,
            legalActions: legal,
            prng: policyPrng
          })
          policyPrng = picked.nextPrng
          if (picked.choice !== null) {
            pickedAction = { playerId: pid, choice: picked.choice }
            break
          }
        }
        if (pickedAction !== null) break
      }

      if (pickedAction === null) {
        const deadlineWindow = current.pending.find(
          (w) => w.deadlineAtMs !== undefined && w.deadlineAtMs !== null
        )
        if (
          deadlineWindow &&
          deadlineWindow.deadlineAtMs !== undefined &&
          deadlineWindow.deadlineAtMs !== null
        ) {
          decisions++
          const dlStep = yield* triggerDeadline(
            game,
            current,
            {
              id: `sim-dl-${decisions}-${current.revision}`,
              windowId: deadlineWindow.windowId,
              observedAtMs: deadlineWindow.deadlineAtMs
            },
            {
              ...(options.stepBudget !== undefined ? { budget: options.stepBudget } : {})
            }
          )
          current = dlStep.snapshot
          continue
        }
        break
      }

      const playerId = pickedAction.playerId
      decisions++

      const cmd: Command = {
        id: `sim-${decisions}-${current.revision}`,
        windowId: pickedAction.choice.windowId,
        playerId,
        actionId: pickedAction.choice.actionId,
        payload: pickedAction.choice.payload
      }

      const step = yield* submitCommand(game, current, cmd, {
        ...(options.stepBudget !== undefined ? { budget: options.stepBudget } : {})
      })
      current = step.snapshot
    }

    return {
      snapshot: current,
      decisions,
      truncated: current.status !== "finished"
    }
  }).pipe(Effect.provide(ChanceService.seeded))

export const runRollouts = <S>(
  game: GameDefinition<S, any>,
  baseSnapshot: Snapshot<S>,
  options: RolloutOptions<S>
): Effect.Effect<RolloutSummary, GameError> =>
  Effect.gen(function* () {
    const samples = Math.max(1, Math.floor(options.samples))
    const baseSeed = options.baseSeed ?? 42
    const maxDecisions = options.maxDecisions ?? 200
    const defaultPolicy = options.policy ?? randomPolicy<S>()
    const policiesByPlayer = options.policiesByPlayer ?? {}
    const rootPrng = createPrngState(baseSeed)

    const utilities: number[] = []
    let completedSamples = 0
    let truncatedSamples = 0
    let wins = 0
    let draws = 0
    let totalDecisions = 0

    for (let i = 0; i < samples; i++) {
      const chancePrng = forkPrng(rootPrng, i * 2)
      const policyPrng = forkPrng(rootPrng, i * 2 + 1)
      const isolated = yield* cloneSnapshotIsolated(game, baseSnapshot, chancePrng)

      const result = yield* playSingleRollout(game, isolated, {
        maxDecisions,
        ...(options.stepBudget !== undefined ? { stepBudget: options.stepBudget } : {}),
        defaultPolicy,
        policiesByPlayer,
        policyPrng
      })

      utilities.push(options.evaluate(result.snapshot, options.perspectivePlayerId))
      totalDecisions += result.decisions

      if (result.truncated) {
        truncatedSamples++
      } else {
        completedSamples++
        if (game.getOutcome) {
          const outcome = game.getOutcome(result.snapshot.world)
          if (outcome.isDraw) draws++
          else if (outcome.winner === options.perspectivePlayerId) wins++
        }
      }
    }

    const playerPolicies: Record<string, string> = {}
    for (const [pid, pol] of Object.entries(policiesByPlayer)) {
      playerPolicies[pid] = pol.name
    }

    return {
      perspectivePlayerId: options.perspectivePlayerId,
      stats: computeSampleStatistics(utilities),
      completedSamples,
      truncatedSamples,
      winRate: game.getOutcome && completedSamples > 0 ? wins / completedSamples : null,
      drawRate: game.getOutcome && completedSamples > 0 ? draws / completedSamples : null,
      averageDecisions: totalDecisions / samples,
      assumptions: {
        baseSeed,
        maxDecisions,
        defaultPolicy: defaultPolicy.name,
        playerPolicies,
        exact: false
      }
    }
  })

export interface CandidateActionComparison {
  readonly actionId: string
  readonly payload: Json
  readonly label: string
  readonly summary: RolloutSummary
}

export interface CompareActionsResult {
  readonly playerId: string
  readonly windowId: string
  readonly candidates: readonly CandidateActionComparison[]
  readonly sharedSeeds: true
}

export const compareActions = <S>(
  game: GameDefinition<S, any>,
  baseSnapshot: Snapshot<S>,
  options: RolloutOptions<S> & {
    readonly windowId: string
    readonly candidates?: readonly {
      readonly actionId: string
      readonly payload: Json
      readonly label?: string
    }[]
  }
): Effect.Effect<CompareActionsResult, GameError> =>
  Effect.gen(function* () {
    const candidateList =
      options.candidates ??
      legalActionsForPlayer(game, baseSnapshot, options.perspectivePlayerId)
        .filter((g) => g.windowId === options.windowId)
        .flatMap((g) =>
          g.payloads.map((p) => ({
            actionId: g.actionId,
            payload: p.payload,
            label: `${g.actionId}(${p.label})`
          }))
        )

    const samples = Math.max(1, Math.floor(options.samples))
    const baseSeed = options.baseSeed ?? 42
    const maxDecisions = options.maxDecisions ?? 200
    const defaultPolicy = options.policy ?? randomPolicy<S>()
    const policiesByPlayer = options.policiesByPlayer ?? {}
    const rootPrng = createPrngState(baseSeed)

    const comparisons: CandidateActionComparison[] = []

    for (const candidate of candidateList) {
      const utilities: number[] = []
      let completedSamples = 0
      let truncatedSamples = 0
      let wins = 0
      let draws = 0
      let totalDecisions = 0

      // Paired sampling: each candidate sees the exact same per-sample chance/policy seeds
      for (let i = 0; i < samples; i++) {
        const chancePrng = forkPrng(rootPrng, i * 2)
        const policyPrng = forkPrng(rootPrng, i * 2 + 1)
        const isolated = yield* cloneSnapshotIsolated(game, baseSnapshot, chancePrng)

        const firstCmd: Command = {
          id: `cmp-0-${i}`,
          windowId: options.windowId,
          playerId: options.perspectivePlayerId,
          actionId: candidate.actionId,
          payload: candidate.payload
        }

        const afterCandidate = yield* submitCommand(game, isolated, firstCmd, {
          ...(options.stepBudget !== undefined ? { budget: options.stepBudget } : {})
        }).pipe(Effect.provide(ChanceService.seeded))

        const result = yield* playSingleRollout(game, afterCandidate.snapshot, {
          maxDecisions: Math.max(0, maxDecisions - 1),
          ...(options.stepBudget !== undefined ? { stepBudget: options.stepBudget } : {}),
          defaultPolicy,
          policiesByPlayer,
          policyPrng
        })

        utilities.push(options.evaluate(result.snapshot, options.perspectivePlayerId))
        totalDecisions += 1 + result.decisions

        if (result.truncated) {
          truncatedSamples++
        } else {
          completedSamples++
          if (game.getOutcome) {
            const outcome = game.getOutcome(result.snapshot.world)
            if (outcome.isDraw) draws++
            else if (outcome.winner === options.perspectivePlayerId) wins++
          }
        }
      }

      const playerPolicies: Record<string, string> = {}
      for (const [pid, pol] of Object.entries(policiesByPlayer)) {
        playerPolicies[pid] = pol.name
      }

      comparisons.push({
        actionId: candidate.actionId,
        payload: candidate.payload,
        label: candidate.label ?? `${candidate.actionId}(${JSON.stringify(candidate.payload)})`,
        summary: {
          perspectivePlayerId: options.perspectivePlayerId,
          stats: computeSampleStatistics(utilities),
          completedSamples,
          truncatedSamples,
          winRate: game.getOutcome && completedSamples > 0 ? wins / completedSamples : null,
          drawRate: game.getOutcome && completedSamples > 0 ? draws / completedSamples : null,
          averageDecisions: totalDecisions / samples,
          assumptions: {
            baseSeed,
            maxDecisions,
            defaultPolicy: defaultPolicy.name,
            playerPolicies,
            exact: false
          }
        }
      })
    }

    comparisons.sort((a, b) => b.summary.stats.mean - a.summary.stats.mean)

    return {
      playerId: options.perspectivePlayerId,
      windowId: options.windowId,
      candidates: comparisons,
      sharedSeeds: true
    }
  })
