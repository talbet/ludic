import { Effect, Match, Schema } from "effect"
import type { GameDefinition, SafeErrorView } from "../core/definition.js"
import {
  BeliefSamplingError,
  InconsistentBeliefError,
  MissingBeliefModelError,
  type GameError
} from "../core/errors.js"
import {
  advance,
  legalActionsForPlayer,
  submitCommand,
  triggerDeadline,
  type LegalActionGroup
} from "../core/kernel.js"
import type {
  Command,
  DecisionWindow,
  GameEvent,
  Json,
  Snapshot,
  SnapshotStatus,
  Viewer
} from "../core/types.js"
import { Viewer as ViewerConstructors } from "../core/types.js"
import {
  ChanceService,
  createPrngState,
  forkPrng,
  nextIntInRange,
  type PrngState
} from "../probability/index.js"
import {
  computeSampleStatistics,
  flattenLegalChoices,
  type AgentPolicy,
  type PolicyChoice,
  type SampleStatistics
} from "../simulation/index.js"

// ---------------------------------------------------------------------------
// Visibility Projection for Events, Errors, and State
// ---------------------------------------------------------------------------

const stripVisibility = (event: GameEvent): GameEvent => {
  if (event.visibility === undefined) return event
  const { visibility: _omitted, ...rest } = event
  return rest
}

export const projectEventForViewer = <S, Obs>(
  game: GameDefinition<S, Obs>,
  event: GameEvent,
  viewer: Viewer
): GameEvent | null => {
  if (viewer._tag === "Privileged") {
    return game.information?.projectEvent
      ? game.information.projectEvent(event, viewer)
      : event
  }

  let projected: GameEvent | null = event

  if (event.visibility) {
    projected = Match.value(event.visibility).pipe(
      Match.tagsExhaustive({
        Public: () => stripVisibility(event),
        Players: (v) => {
          if (viewer._tag === "Player" && v.playerIds.includes(viewer.playerId)) {
            return stripVisibility(event)
          }
          if (v.redactedPayload !== undefined) {
            return {
              ...stripVisibility(event),
              payload: v.redactedPayload
            }
          }
          return null
        },
        Privileged: (v) => {
          if (v.redactedPayload !== undefined) {
            return {
              ...stripVisibility(event),
              payload: v.redactedPayload
            }
          }
          return null
        }
      })
    )
  } else {
    projected = stripVisibility(event)
  }

  if (projected === null) return null

  return game.information?.projectEvent
    ? game.information.projectEvent(projected, viewer)
    : projected
}

export const projectEventsForViewer = <S, Obs>(
  game: GameDefinition<S, Obs>,
  events: readonly GameEvent[],
  viewer: Viewer,
  offsets?: { readonly seqOffset?: number; readonly logicalTimeOffset?: number }
): readonly GameEvent[] => {
  const out: GameEvent[] = []
  if (viewer._tag === "Privileged") {
    for (const ev of events) {
      const projected = projectEventForViewer(game, ev, viewer)
      if (projected !== null) {
        out.push(projected)
      }
    }
    return out
  }

  // Normalize event IDs, sequences, and logical timestamps for non-privileged viewers
  // so omitted hidden/private events leave no observable gaps.
  let nextSeq = offsets?.seqOffset ?? 0
  let nextLogicalTime = offsets?.logicalTimeOffset ?? 0
  const logicalTimeMap = new Map<number, number>()

  for (const ev of events) {
    const projected = projectEventForViewer(game, ev, viewer)
    if (projected !== null) {
      nextSeq += 1
      let mappedTime = logicalTimeMap.get(projected.logicalTime)
      if (mappedTime === undefined) {
        nextLogicalTime += 1
        mappedTime = nextLogicalTime
        logicalTimeMap.set(projected.logicalTime, mappedTime)
      }
      out.push({
        ...projected,
        id: `evt-${nextSeq}`,
        seq: nextSeq,
        logicalTime: mappedTime
      })
    }
  }
  return out
}

export const sanitizeErrorForViewer = <S, Obs>(
  game: GameDefinition<S, Obs>,
  error: GameError,
  viewer: Viewer
): SafeErrorView => {
  if (viewer._tag === "Privileged") {
    const detail =
      "reason" in error && typeof error.reason === "string"
        ? error.reason
        : error.message.length > 0
          ? error.message
          : JSON.stringify(error)
    return {
      code: error._tag,
      message: detail
    }
  }

  if (game.information?.sanitizeError) {
    return game.information.sanitizeError(error, viewer)
  }

  // Default information-safe redaction: never leak other participants, open windows,
  // allowed hidden actions, internal snapshot frames, or PRNG/chance details.
  return Match.value(error).pipe(
    Match.tagsExhaustive({
      UnauthorizedParticipantError: () => ({
        code: "UnauthorizedParticipantError",
        message: "Not authorized to act in this decision window"
      }),
      WindowNotFoundError: () => ({
        code: "WindowNotFoundError",
        message: "Decision window is not open"
      }),
      ActionNotAllowedError: () => ({
        code: "ActionNotAllowedError",
        message: "Action is not allowed in this decision window"
      }),
      ActionNotFoundError: () => ({
        code: "ActionNotFoundError",
        message: "Unknown action"
      }),
      ActionSchemaError: () => ({
        code: "ActionSchemaError",
        message: "Invalid action parameters"
      }),
      IllegalActionError: (e) => ({
        code: "IllegalActionError",
        message: game.information?.hasHiddenState
          ? "Action is not legal in the current state"
          : e.reason
      }),
      GameAlreadyFinishedError: () => ({
        code: "GameAlreadyFinishedError",
        message: "Game is already finished"
      }),
      MissingBeliefModelError: (e) => ({
        code: "MissingBeliefModelError",
        message: e.message
      }),
      BeliefSamplingError: (e) => ({
        code: "BeliefSamplingError",
        message: e.message
      }),
      InconsistentBeliefError: (e) => ({
        code: "InconsistentBeliefError",
        message: e.message
      }),
      InvalidFlowProgramError: () => ({
        code: "InvalidFlowProgramError",
        message: "Internal game definition error"
      }),
      SnapshotVersionMismatchError: () => ({
        code: "SnapshotVersionMismatchError",
        message: "Game version mismatch"
      }),
      SnapshotDecodeError: () => ({
        code: "SnapshotDecodeError",
        message: "Invalid snapshot"
      }),
      ExecutionBudgetExceededError: () => ({
        code: "ExecutionBudgetExceededError",
        message: "Execution budget exceeded"
      }),
      ChanceError: () => ({
        code: "ChanceError",
        message: "Chance resolution error"
      }),
      ReplayMismatchError: () => ({
        code: "ReplayMismatchError",
        message: "Replay mismatch"
      }),
      SubmissionLockedError: () => ({
        code: "SubmissionLockedError",
        message: "Your submission for this decision window is already locked"
      }),
      WithdrawalNotAllowedError: () => ({
        code: "WithdrawalNotAllowedError",
        message: "Withdrawal is not allowed for this decision window"
      }),
      DeadlineNotConfiguredError: () => ({
        code: "DeadlineNotConfiguredError",
        message: "This decision window does not have a deadline"
      }),
      DeadlineNotReachedError: () => ({
        code: "DeadlineNotReachedError",
        message: "Deadline has not yet been reached"
      }),
      TriggerBudgetExceededError: () => ({
        code: "TriggerBudgetExceededError",
        message: "Automated trigger resolution exceeded its execution budget"
      }),
      NestedSimulationError: () => ({
        code: "NestedSimulationError",
        message: "Nested simulation failed to complete"
      }),
      ParallelMergeConflictError: () => ({
        code: "ParallelMergeConflictError",
        message: "Parallel branches conflicted during merge"
      }),
      PersistenceError: () => ({
        code: "PersistenceError",
        message: "Session persistence operation failed"
      }),
      StaleRevisionError: (e) => ({
        code: "StaleRevisionError",
        message: `Command targets stale revision ${e.expectedRevision} (current visible revision is ${e.actualRevision})`
      })
    })
  )
}

// ---------------------------------------------------------------------------
// Player / Public / Privileged Observation Surface
// ---------------------------------------------------------------------------

export interface PlayerObservation<Obs> {
  readonly gameId: string
  readonly gameVersion: string
  readonly viewer: Viewer
  readonly status: SnapshotStatus
  readonly revision: number
  readonly logicalTime: number
  readonly virtualTime?: number
  readonly observation: Obs
  readonly formattedObservation: string
  readonly pendingWindows: readonly DecisionWindow[]
  readonly legalActions: readonly LegalActionGroup[]
  readonly events: readonly GameEvent[]
  readonly outcome: {
    readonly winner: string | null
    readonly isDraw: boolean
    readonly scores?: Readonly<Record<string, number>>
    readonly summary: string
  } | null
}

const formatObservationFallback = <S, Obs>(
  game: GameDefinition<S, Obs>,
  snapshot: Snapshot<S>,
  observation: Obs,
  viewer: Viewer
): string => {
  if (viewer._tag === "Privileged" && game.formatWorld) {
    return game.formatWorld(snapshot.world)
  }
  if (game.information?.formatObservation) {
    return game.information.formatObservation(observation, viewer)
  }
  if (!game.information && game.formatWorld) {
    return game.formatWorld(snapshot.world)
  }
  if (!game.information) {
    return JSON.stringify(
      Schema.encodeSync(game.worldSchema)(snapshot.world),
      null,
      2
    )
  }
  return JSON.stringify(observation, null, 2)
}

const projectWindowForViewer = (
  window: DecisionWindow,
  viewer: Viewer
): DecisionWindow => {
  if (viewer._tag === "Privileged") return window

  const {
    publicOpenedAtRevision,
    publicLogicalTime,
    ...cleanWindow
  } = window
  const projectedOpenedAt = publicOpenedAtRevision ?? window.openedAtRevision
  const projectedLogicalTime = publicLogicalTime ?? window.logicalTime

  if (window.visibility !== "private") {
    const projectedSubs = window.submissions
      ? Object.fromEntries(
          Object.entries(window.submissions).map(([pid, sub]) => {
            const { publicSubmittedAtRevision, ...cleanSub } = sub
            return [
              pid,
              {
                ...cleanSub,
                submittedAtRevision: publicSubmittedAtRevision ?? sub.submittedAtRevision
              }
            ]
          })
        )
      : undefined
    return {
      ...cleanWindow,
      openedAtRevision: projectedOpenedAt,
      logicalTime: projectedLogicalTime,
      ...(projectedSubs !== undefined ? { submissions: projectedSubs } : {})
    }
  }

  // Strip nextSubmissionOrder and project clocks to captured viewer-safe timestamps
  const { nextSubmissionOrder: _omittedOrder, ...withoutOrder } = cleanWindow
  const baseWindow: DecisionWindow = {
    ...withoutOrder,
    openedAtRevision: projectedOpenedAt,
    logicalTime: projectedLogicalTime
  }

  if (!window.submissions) return baseWindow

  if (viewer._tag === "Public") {
    return {
      ...baseWindow,
      submissions: {}
    }
  }

  // Player viewer: keep only their own private submission with viewer-safe order & revision
  const ownRaw = Object.hasOwn(window.submissions, viewer.playerId)
    ? window.submissions[viewer.playerId]!
    : null
  const own = ownRaw
    ? (() => {
        const { publicSubmittedAtRevision: _omittedSubRev, ...cleanOwn } = ownRaw
        return {
          [viewer.playerId]: {
            ...cleanOwn,
            order: 1,
            submittedAtRevision: projectedOpenedAt
          }
        }
      })()
    : {}
  return {
    ...baseWindow,
    submissions: own
  }
}

export const observeSnapshot = <S, Obs>(
  game: GameDefinition<S, Obs>,
  snapshot: Snapshot<S>,
  viewer: Viewer,
  events: readonly GameEvent[] = []
): PlayerObservation<Obs> => {
  const observation = game.information
    ? game.information.observeWorld(snapshot.world, viewer)
    : (snapshot.world as unknown as Obs)

  const privateSteps = snapshot.privateSteps ?? 0
  const publicRevision = Math.max(0, snapshot.revision - privateSteps)
  const publicLogicalTime = Math.max(0, snapshot.logicalTime - privateSteps)

  const pendingWindows = Match.value(viewer).pipe(
    Match.tagsExhaustive({
      Privileged: () => snapshot.pending,
      Player: (v) =>
        snapshot.pending
          .filter((w) => w.participants.includes(v.playerId))
          .map((w) => projectWindowForViewer(w, v)),
      Public: () =>
        snapshot.pending.map((w) => projectWindowForViewer(w, viewer))
    })
  )

  const legalActions = Match.value(viewer).pipe(
    Match.tagsExhaustive({
      Privileged: () => {
        const collected: LegalActionGroup[] = []
        for (const win of snapshot.pending) {
          const subs = win.submissions ?? {}
          const active =
            win.mode === "simultaneous"
              ? win.participants.find((p) => !Object.hasOwn(subs, p)) ??
                win.participants[0]
              : win.participants[0]
          if (active) {
            collected.push(
              ...legalActionsForPlayer(game, snapshot, active).filter(
                (g) => g.windowId === win.windowId
              )
            )
          }
        }
        return collected
      },
      Player: (v) => legalActionsForPlayer(game, snapshot, v.playerId),
      Public: () => [] as readonly LegalActionGroup[]
    })
  )

  const projectedEvents = projectEventsForViewer(game, events, viewer)
  const outcome =
    snapshot.status === "finished" && game.getOutcome
      ? game.getOutcome(snapshot.world)
      : viewer._tag === "Privileged" && game.getOutcome
        ? game.getOutcome(snapshot.world)
        : null

  const visibleVirtualTime =
    viewer._tag === "Privileged"
      ? snapshot.virtualTime
      : snapshot.publicVirtualTime !== undefined
        ? (snapshot.publicVirtualTime ?? undefined)
        : snapshot.virtualTime

  return {
    gameId: snapshot.gameId,
    gameVersion: snapshot.gameVersion,
    viewer,
    status: snapshot.status,
    revision: viewer._tag === "Privileged" ? snapshot.revision : publicRevision,
    logicalTime: viewer._tag === "Privileged" ? snapshot.logicalTime : publicLogicalTime,
    ...(visibleVirtualTime !== undefined ? { virtualTime: visibleVirtualTime } : {}),
    observation,
    formattedObservation: formatObservationFallback(game, snapshot, observation, viewer),
    pendingWindows,
    legalActions,
    events: projectedEvents,
    outcome
  }
}

// ---------------------------------------------------------------------------
// Information-Safe Observing Agent Policies
// ---------------------------------------------------------------------------

export interface ObservingAgentPolicy<Obs> {
  readonly name: string
  readonly choose: (context: {
    readonly observation: PlayerObservation<Obs>
    readonly prng: PrngState
  }) => { readonly choice: PolicyChoice | null; readonly nextPrng: PrngState }
}

export const observingRandomPolicy = <Obs>(): ObservingAgentPolicy<Obs> => ({
  name: "observing-uniform-random",
  choose: ({ observation, prng }) => {
    const flat = flattenLegalChoices(observation.legalActions)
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

/**
 * Adapts an observation-only agent policy into a simulation `AgentPolicy<S>`,
 * ensuring the agent only ever receives projected `PlayerObservation<Obs>`
 * and never accesses hidden authoritative state.
 */
export const toSimulationPolicy = <S, Obs>(
  observingPolicy: ObservingAgentPolicy<Obs>
): AgentPolicy<S> => ({
  name: observingPolicy.name,
  choose: ({ game, snapshot, playerId, prng }) => {
    const observation = observeSnapshot(
      game as GameDefinition<S, Obs>,
      snapshot,
      ViewerConstructors.player(playerId)
    )
    return observingPolicy.choose({ observation, prng })
  }
})

// ---------------------------------------------------------------------------
// Belief Sampling & Information-Safe Rollout / Action Comparison
// ---------------------------------------------------------------------------

export interface BeliefSampler<S, Obs> {
  readonly id: string
  readonly description: string
  readonly sample: (
    observation: PlayerObservation<Obs>,
    prng: PrngState
  ) => Effect.Effect<
    {
      readonly snapshot: Snapshot<S>
      readonly nextPrng: PrngState
    },
    BeliefSamplingError
  >
}

const canonicalEquals = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== typeof b) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!canonicalEquals(a[i], b[i])) return false
    }
    return true
  }
  if (typeof a === "object" && typeof b === "object" && !Array.isArray(b)) {
    const aObj = a as Record<string, unknown>
    const bObj = b as Record<string, unknown>
    const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined)
    const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined)
    if (aKeys.length !== bKeys.length) return false
    for (const k of aKeys) {
      if (!Object.hasOwn(bObj, k) || !canonicalEquals(aObj[k], bObj[k])) {
        return false
      }
    }
    return true
  }
  return false
}

export const verifyDeterminizationConsistency = <S, Obs>(
  game: GameDefinition<S, Obs>,
  observation: PlayerObservation<Obs>,
  sampledSnapshot: Snapshot<S>,
  samplerId: string
): Effect.Effect<void, InconsistentBeliefError> =>
  Effect.suspend(() => {
    if (sampledSnapshot.status === "waiting" && sampledSnapshot.pending.length === 0) {
      return Effect.fail(
        new InconsistentBeliefError({
          samplerId,
          message: `Sampled "waiting" snapshot has zero pending decision windows`
        })
      )
    }

    const reprojected = observeSnapshot(game, sampledSnapshot, observation.viewer)

    if (reprojected.status !== observation.status) {
      return Effect.fail(
        new InconsistentBeliefError({
          samplerId,
          message: `Sampled status "${reprojected.status}" contradicts observed status "${observation.status}"`
        })
      )
    }

    const expectedState: unknown = game.information
      ? observation.observation
      : Schema.encodeSync(game.worldSchema)(observation.observation as unknown as S)
    const actualState: unknown = game.information
      ? reprojected.observation
      : Schema.encodeSync(game.worldSchema)(reprojected.observation as unknown as S)

    if (!canonicalEquals(actualState, expectedState)) {
      return Effect.fail(
        new InconsistentBeliefError({
          samplerId,
          message: `Sampled determinization contradicts viewer state observation for ${JSON.stringify(observation.viewer)}`
        })
      )
    }

    if (!canonicalEquals(reprojected.pendingWindows, observation.pendingWindows)) {
      return Effect.fail(
        new InconsistentBeliefError({
          samplerId,
          message: `Sampled pending windows contradict observed pending windows for ${JSON.stringify(observation.viewer)}`
        })
      )
    }

    if (!canonicalEquals(reprojected.legalActions, observation.legalActions)) {
      return Effect.fail(
        new InconsistentBeliefError({
          samplerId,
          message: `Sampled legal actions contradict observed legal actions for ${JSON.stringify(observation.viewer)}`
        })
      )
    }

    return Effect.void
  })

export interface BeliefRolloutOptions<S, Obs> {
  readonly belief?: BeliefSampler<S, Obs>
  readonly samples: number
  readonly baseSeed?: number
  readonly maxDecisions?: number
  readonly stepBudget?: number
  readonly policy?: ObservingAgentPolicy<Obs>
  readonly policiesByPlayer?: Readonly<Record<string, ObservingAgentPolicy<Obs>>>
  readonly evaluate: (snapshot: Snapshot<S>, playerId: string) => number
}

export interface BeliefRolloutSummary {
  readonly perspectivePlayerId: string
  readonly stats: SampleStatistics
  readonly completedSamples: number
  readonly truncatedSamples: number
  readonly winRate: number | null
  readonly drawRate: number | null
  readonly averageDecisions: number
  readonly assumptions: {
    readonly beliefModel: string
    readonly informationSafe: true
    readonly baseSeed: number
    readonly maxDecisions: number
    readonly defaultPolicy: string
    readonly playerPolicies: Readonly<Record<string, string>>
    readonly exact: false
  }
}

export interface BeliefCandidateComparison {
  readonly actionId: string
  readonly payload: Json
  readonly label: string
  readonly summary: BeliefRolloutSummary
}

export interface BeliefCompareResult {
  readonly playerId: string
  readonly windowId: string
  readonly beliefModel: string
  readonly informationSafe: true
  readonly sharedSeeds: true
  readonly candidates: readonly BeliefCandidateComparison[]
}

const playObservationRollout = <S, Obs>(
  game: GameDefinition<S, Obs>,
  startSnapshot: Snapshot<S>,
  options: {
    readonly maxDecisions: number
    readonly stepBudget?: number
    readonly defaultPolicy: ObservingAgentPolicy<Obs>
    readonly policiesByPlayer: Readonly<Record<string, ObservingAgentPolicy<Obs>>>
    readonly policyPrng: PrngState
    readonly originViewer: Viewer
    readonly originEvents: readonly GameEvent[]
    readonly initialSimulatedEvents?: readonly GameEvent[]
  }
): Effect.Effect<
  { readonly snapshot: Snapshot<S>; readonly decisions: number; readonly truncated: boolean },
  GameError
> =>
  Effect.gen(function* () {
    let current = startSnapshot
    let policyPrng = options.policyPrng
    let decisions = 0
    const simulatedEvents: GameEvent[] = [...(options.initialSimulatedEvents ?? [])]

    if (current.status === "running") {
      const advanced = yield* advance(game, current, {
        ...(options.stepBudget !== undefined ? { budget: options.stepBudget } : {})
      })
      current = advanced.snapshot
      simulatedEvents.push(...advanced.events)
    }

    while (current.status === "waiting" && decisions < options.maxDecisions) {
      if (current.pending.length === 0) break

      // Consult each eligible unsubmitted participant across all open windows (supports Flow.parallel)
      let pickedAction: { readonly playerId: string; readonly choice: PolicyChoice } | null = null
      for (const win of current.pending) {
        const subs = win.submissions ?? {}
        const candidatePlayers =
          win.mode === "simultaneous"
            ? win.participants.filter((p) => !Object.hasOwn(subs, p))
            : win.participants

        for (const pid of candidatePlayers) {
          const actingViewer = ViewerConstructors.player(pid)
          const isOriginPlayer =
            options.originViewer._tag === "Player" &&
            options.originViewer.playerId === pid
          const seqOffset = isOriginPlayer
            ? options.originEvents.reduce((max, ev) => Math.max(max, ev.seq), 0)
            : 0
          const logicalTimeOffset = isOriginPlayer
            ? options.originEvents.reduce((max, ev) => Math.max(max, ev.logicalTime), 0)
            : 0
          const projectedSim = projectEventsForViewer(game, simulatedEvents, actingViewer, {
            seqOffset,
            logicalTimeOffset
          })
          const baseObs = observeSnapshot(game, current, actingViewer)
          const visibleHistory = isOriginPlayer
            ? [...options.originEvents, ...projectedSim]
            : projectedSim
          const obs: PlayerObservation<Obs> = {
            ...baseObs,
            events: visibleHistory
          }
          const policy = Object.hasOwn(options.policiesByPlayer, pid)
            ? options.policiesByPlayer[pid]!
            : options.defaultPolicy
          const picked = policy.choose({ observation: obs, prng: policyPrng })
          policyPrng = picked.nextPrng
          if (picked.choice !== null) {
            pickedAction = { playerId: pid, choice: picked.choice }
            break
          }
        }
        if (pickedAction !== null) break
      }

      if (pickedAction === null) {
        const dlWin = current.pending.find(
          (w) => w.deadlineAtMs !== undefined && w.deadlineAtMs !== null
        )
        if (dlWin && dlWin.deadlineAtMs !== undefined && dlWin.deadlineAtMs !== null) {
          decisions++
          const dlStep = yield* triggerDeadline(
            game,
            current,
            {
              id: `bsim-dl-${decisions}-${current.revision}`,
              windowId: dlWin.windowId,
              observedAtMs: dlWin.deadlineAtMs
            },
            {
              ...(options.stepBudget !== undefined ? { budget: options.stepBudget } : {})
            }
          )
          current = dlStep.snapshot
          simulatedEvents.push(...dlStep.events)
          continue
        }
        break
      }

      const playerId = pickedAction.playerId
      decisions++

      const cmd: Command = {
        id: `bsim-${decisions}-${current.revision}`,
        windowId: pickedAction.choice.windowId,
        playerId,
        actionId: pickedAction.choice.actionId,
        payload: pickedAction.choice.payload
      }

      const step = yield* submitCommand(game, current, cmd, {
        ...(options.stepBudget !== undefined ? { budget: options.stepBudget } : {})
      })
      current = step.snapshot
      simulatedEvents.push(...step.events)
    }

    return {
      snapshot: current,
      decisions,
      truncated: current.status !== "finished"
    }
  }).pipe(Effect.provide(ChanceService.seeded))

const requireBeliefForObservation = <S, Obs>(
  game: GameDefinition<S, Obs>,
  belief: BeliefSampler<S, Obs> | undefined
): Effect.Effect<BeliefSampler<S, Obs>, MissingBeliefModelError> =>
  belief
    ? Effect.succeed(belief)
    : Effect.fail(
        new MissingBeliefModelError({
          gameId: game.id,
          message: `Information-safe simulation for "${game.id}" requires an explicit BeliefSampler; refusing to fall back to privileged state.`
        })
      )

export const runBeliefRollouts = <S, Obs>(
  game: GameDefinition<S, Obs>,
  observation: PlayerObservation<Obs>,
  options: BeliefRolloutOptions<S, Obs>
): Effect.Effect<BeliefRolloutSummary, GameError> =>
  Effect.gen(function* () {
    if (observation.viewer._tag !== "Player") {
      return yield* new BeliefSamplingError({
        samplerId: options.belief?.id ?? "none",
        message: "runBeliefRollouts requires a Player viewer observation"
      })
    }

    const belief = yield* requireBeliefForObservation(game, options.belief)
    const perspectivePlayerId = observation.viewer.playerId
    const samples = Math.max(1, Math.floor(options.samples))
    const baseSeed = options.baseSeed ?? 42
    const maxDecisions = options.maxDecisions ?? 200
    const defaultPolicy = options.policy ?? observingRandomPolicy<Obs>()
    const policiesByPlayer = options.policiesByPlayer ?? {}
    const rootPrng = createPrngState(baseSeed)
    const minNextEventSeq =
      observation.events.reduce((max, ev) => Math.max(max, ev.seq), 0) + 1

    const utilities: number[] = []
    let completedSamples = 0
    let truncatedSamples = 0
    let wins = 0
    let draws = 0
    let totalDecisions = 0

    for (let i = 0; i < samples; i++) {
      const beliefPrng = forkPrng(rootPrng, i * 3)
      const chancePrng = forkPrng(rootPrng, i * 3 + 1)
      const policyPrng = forkPrng(rootPrng, i * 3 + 2)

      const sampled = yield* belief.sample(observation, beliefPrng)
      yield* verifyDeterminizationConsistency(
        game,
        observation,
        sampled.snapshot,
        belief.id
      )

      const seededSample: Snapshot<S> = {
        ...sampled.snapshot,
        randomState: chancePrng as unknown as Json,
        nextEventSeq: Math.max(sampled.snapshot.nextEventSeq, minNextEventSeq)
      }

      const result = yield* playObservationRollout(game, seededSample, {
        maxDecisions,
        ...(options.stepBudget !== undefined ? { stepBudget: options.stepBudget } : {}),
        defaultPolicy,
        policiesByPlayer,
        policyPrng,
        originViewer: observation.viewer,
        originEvents: observation.events
      })

      utilities.push(options.evaluate(result.snapshot, perspectivePlayerId))
      totalDecisions += result.decisions

      if (result.truncated) {
        truncatedSamples++
      } else {
        completedSamples++
        if (game.getOutcome) {
          const outcome = game.getOutcome(result.snapshot.world)
          if (outcome.isDraw) draws++
          else if (outcome.winner === perspectivePlayerId) wins++
        }
      }
    }

    const playerPolicies: Record<string, string> = {}
    for (const [pid, pol] of Object.entries(policiesByPlayer)) {
      playerPolicies[pid] = pol.name
    }

    return {
      perspectivePlayerId,
      stats: computeSampleStatistics(utilities),
      completedSamples,
      truncatedSamples,
      winRate: game.getOutcome && completedSamples > 0 ? wins / completedSamples : null,
      drawRate: game.getOutcome && completedSamples > 0 ? draws / completedSamples : null,
      averageDecisions: totalDecisions / samples,
      assumptions: {
        beliefModel: belief.id,
        informationSafe: true,
        baseSeed,
        maxDecisions,
        defaultPolicy: defaultPolicy.name,
        playerPolicies,
        exact: false
      }
    }
  })

export const compareActionsFromObservation = <S, Obs>(
  game: GameDefinition<S, Obs>,
  observation: PlayerObservation<Obs>,
  options: BeliefRolloutOptions<S, Obs> & {
    readonly windowId: string
    readonly candidates?: readonly {
      readonly actionId: string
      readonly payload: Json
      readonly label?: string
    }[]
  }
): Effect.Effect<BeliefCompareResult, GameError> =>
  Effect.gen(function* () {
    if (observation.viewer._tag !== "Player") {
      return yield* new BeliefSamplingError({
        samplerId: options.belief?.id ?? "none",
        message: "compareActionsFromObservation requires a Player viewer observation"
      })
    }

    const belief = yield* requireBeliefForObservation(game, options.belief)
    const perspectivePlayerId = observation.viewer.playerId
    const samples = Math.max(1, Math.floor(options.samples))
    const baseSeed = options.baseSeed ?? 42
    const maxDecisions = options.maxDecisions ?? 200
    const defaultPolicy = options.policy ?? observingRandomPolicy<Obs>()
    const policiesByPlayer = options.policiesByPlayer ?? {}
    const rootPrng = createPrngState(baseSeed)
    const minNextEventSeq =
      observation.events.reduce((max, ev) => Math.max(max, ev.seq), 0) + 1

    const candidateList =
      options.candidates ??
      observation.legalActions
        .filter((g) => g.windowId === options.windowId)
        .flatMap((g) =>
          g.payloads.map((p) => ({
            actionId: g.actionId,
            payload: p.payload,
            label: `${g.actionId}(${p.label})`
          }))
        )

    // Pre-sample determinized worlds once per seed so all candidates face identical paired worlds
    const sampledWorlds: readonly {
      readonly snapshot: Snapshot<S>
      readonly chancePrng: PrngState
      readonly policyPrng: PrngState
    }[] = yield* Effect.gen(function* () {
      const worlds: {
        readonly snapshot: Snapshot<S>
        readonly chancePrng: PrngState
        readonly policyPrng: PrngState
      }[] = []
      for (let i = 0; i < samples; i++) {
        const beliefPrng = forkPrng(rootPrng, i * 3)
        const chancePrng = forkPrng(rootPrng, i * 3 + 1)
        const policyPrng = forkPrng(rootPrng, i * 3 + 2)
        const sampled = yield* belief.sample(observation, beliefPrng)
        yield* verifyDeterminizationConsistency(
          game,
          observation,
          sampled.snapshot,
          belief.id
        )
        worlds.push({ snapshot: sampled.snapshot, chancePrng, policyPrng })
      }
      return worlds
    })

    const playerPolicies: Record<string, string> = {}
    for (const [pid, pol] of Object.entries(policiesByPlayer)) {
      playerPolicies[pid] = pol.name
    }

    const comparisons: BeliefCandidateComparison[] = []

    for (const candidate of candidateList) {
      const utilities: number[] = []
      let completedSamples = 0
      let truncatedSamples = 0
      let wins = 0
      let draws = 0
      let totalDecisions = 0

      for (let i = 0; i < sampledWorlds.length; i++) {
        const entry = sampledWorlds[i]!
        const isolatedStart: Snapshot<S> = {
          ...entry.snapshot,
          randomState: entry.chancePrng as unknown as Json,
          nextEventSeq: Math.max(entry.snapshot.nextEventSeq, minNextEventSeq)
        }

        const firstCmd: Command = {
          id: `bcmp-0-${i}`,
          windowId: options.windowId,
          playerId: perspectivePlayerId,
          actionId: candidate.actionId,
          payload: candidate.payload
        }

        const afterCandidate = yield* submitCommand(game, isolatedStart, firstCmd, {
          ...(options.stepBudget !== undefined ? { budget: options.stepBudget } : {})
        }).pipe(Effect.provide(ChanceService.seeded))

        const result = yield* playObservationRollout(game, afterCandidate.snapshot, {
          maxDecisions: Math.max(0, maxDecisions - 1),
          ...(options.stepBudget !== undefined ? { stepBudget: options.stepBudget } : {}),
          defaultPolicy,
          policiesByPlayer,
          policyPrng: entry.policyPrng,
          originViewer: observation.viewer,
          originEvents: observation.events,
          initialSimulatedEvents: afterCandidate.events
        })

        utilities.push(options.evaluate(result.snapshot, perspectivePlayerId))
        totalDecisions += 1 + result.decisions

        if (result.truncated) {
          truncatedSamples++
        } else {
          completedSamples++
          if (game.getOutcome) {
            const outcome = game.getOutcome(result.snapshot.world)
            if (outcome.isDraw) draws++
            else if (outcome.winner === perspectivePlayerId) wins++
          }
        }
      }

      comparisons.push({
        actionId: candidate.actionId,
        payload: candidate.payload,
        label: candidate.label ?? `${candidate.actionId}(${JSON.stringify(candidate.payload)})`,
        summary: {
          perspectivePlayerId,
          stats: computeSampleStatistics(utilities),
          completedSamples,
          truncatedSamples,
          winRate: game.getOutcome && completedSamples > 0 ? wins / completedSamples : null,
          drawRate: game.getOutcome && completedSamples > 0 ? draws / completedSamples : null,
          averageDecisions: totalDecisions / samples,
          assumptions: {
            beliefModel: belief.id,
            informationSafe: true,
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
      playerId: perspectivePlayerId,
      windowId: options.windowId,
      beliefModel: belief.id,
      informationSafe: true,
      sharedSeeds: true,
      candidates: comparisons
    }
  })
