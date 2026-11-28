import { Effect, Match, Schema } from "effect"
import {
  discoverLegalPayloads,
  getActionJsonCodec,
  querySelectionStep,
  validateSelectionPath,
  type DiscoveredPayload,
  type SelectionQueryResult
} from "../actions/index.js"
import {
  ChanceService,
  createPrngState,
  Distribution,
  forkPrng
} from "../probability/index.js"
import type {
  GameDefinition,
  ResolvedSubmission,
  TransitionApplyOutput
} from "./definition.js"
import {
  ActionNotAllowedError,
  ActionNotFoundError,
  ActionSchemaError,
  DeadlineNotConfiguredError,
  DeadlineNotReachedError,
  ExecutionBudgetExceededError,
  GameAlreadyFinishedError,
  IllegalActionError,
  InvalidFlowProgramError,
  NestedSimulationError,
  ReplayMismatchError,
  SnapshotDecodeError,
  SnapshotVersionMismatchError,
  SubmissionLockedError,
  UnauthorizedParticipantError,
  WindowNotFoundError,
  WithdrawalNotAllowedError,
  type GameError
} from "./errors.js"
import {
  cloneStrictJson,
  DeadlineInputSchema,
  EventVisibility,
  makeSnapshotSchema,
  WithdrawInputSchema,
  type ChanceRecord,
  type Command,
  type DeadlineInput,
  type DecisionWindow,
  type DomainEventInput,
  type Frame,
  type GameEvent,
  type Json,
  type ReplayLog,
  type Snapshot,
  type TransitionResult,
  type WindowSubmission,
  type WithdrawInput
} from "./types.js"

export { cloneStrictJson }

export const DEFAULT_EXECUTION_BUDGET = 10_000
const MAX_SIMULATION_DEPTH = 16

interface ExecutionBudgetState {
  remaining: number
  readonly limit: number
  readonly depth: number
  readonly parent?: ExecutionBudgetState
}

const internalBudgetMap = new WeakMap<AdvanceOptions, ExecutionBudgetState>()

const consumeSharedStep = (state: ExecutionBudgetState): boolean => {
  let cur: ExecutionBudgetState | undefined = state
  while (cur) {
    if (!Number.isFinite(cur.remaining) || cur.remaining <= 0) return false
    cur = cur.parent
  }
  cur = state
  while (cur) {
    cur.remaining -= 1
    cur = cur.parent
  }
  return true
}

const exceededBudgetLimit = (state: ExecutionBudgetState): number => {
  let cur: ExecutionBudgetState | undefined = state
  while (cur) {
    if (!Number.isFinite(cur.remaining) || cur.remaining <= 0) {
      return Number.isSafeInteger(cur.limit) && cur.limit >= 0 ? cur.limit : 0
    }
    cur = cur.parent
  }
  return Number.isSafeInteger(state.limit) && state.limit >= 0 ? state.limit : 0
}

const isValidStepBudget = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0

const cloneWorldViaCodec = <S>(game: GameDefinition<S, any>, world: S): S => {
  const encoded = Schema.encodeSync(game.worldSchema)(world)
  const clonedJson = cloneStrictJson(encoded)
  return Schema.decodeUnknownSync(game.worldSchema)(clonedJson)
}

export interface InitOptions<S> {
  readonly seed?: number
  readonly initialWorld?: S
  readonly initialRandomState?: Json
  readonly budget?: number
}

export interface AdvanceOptions {
  readonly budget?: number
}

const buildEvent = (
  seq: number,
  logicalTime: number,
  input: DomainEventInput
): GameEvent => ({
  id: `evt-${seq}`,
  seq,
  logicalTime,
  type: input.type,
  payload: input.payload ?? null,
  ...(input.ruleId ? { ruleId: input.ruleId } : {}),
  ...(input.source ? { source: input.source } : {}),
  ...(input.visibility ? { visibility: input.visibility } : {})
})

const assertSnapshotCompatible = <S>(
  game: GameDefinition<S, any>,
  snapshot: Snapshot<S>
): Effect.Effect<void, SnapshotVersionMismatchError> =>
  snapshot.gameId === game.id && snapshot.gameVersion === game.version
    ? Effect.void
    : Effect.fail(
        new SnapshotVersionMismatchError({
          gameId: snapshot.gameId,
          expectedVersion: `${game.id}@${game.version}`,
          actualVersion: `${snapshot.gameId}@${snapshot.gameVersion}`
        })
      )

export const createInitialSnapshot = <S>(
  game: GameDefinition<S, any>,
  options: InitOptions<S> = {}
): Effect.Effect<Snapshot<S>, SnapshotDecodeError> =>
  Effect.try({
    try: () => {
      const world = options.initialWorld ?? game.initialWorld()
      // Validate and deeply isolate initial world through schema + strict JSON clone
      const validatedWorld = cloneWorldViaCodec(game, world)

      const randomState =
        options.initialRandomState ??
        (createPrngState(options.seed ?? 1) as unknown as Json)

      return {
        gameId: game.id,
        gameVersion: game.version,
        revision: 0,
        logicalTime: 0,
        status: "running" as const,
        world: validatedWorld,
        frames: [
          {
            instructionId: game.program.entryId,
            cursor: 0,
            locals: null
          }
        ],
        pending: [],
        queue: [],
        randomState,
        nextEventSeq: 1,
        nextWindowSeq: 1
      }
    },
    catch: (error) =>
      new SnapshotDecodeError({
        message: `Initial world failed schema validation: ${String(error)}`
      })
  })

export const advance = <S>(
  game: GameDefinition<S, any>,
  initialSnapshot: Snapshot<S>,
  options: AdvanceOptions = {}
): Effect.Effect<TransitionResult<S>, GameError, ChanceService> =>
  Effect.gen(function* () {
    yield* assertSnapshotCompatible(game, initialSnapshot)

    if (initialSnapshot.status === "finished") {
      return {
        snapshot: initialSnapshot,
        events: [],
        chanceRecords: []
      }
    }

    if (initialSnapshot.pending.length > 0) {
      const waitingSnapshot: Snapshot<S> =
        initialSnapshot.status === "waiting"
          ? initialSnapshot
          : { ...initialSnapshot, status: "waiting" }
      return {
        snapshot: waitingSnapshot,
        events: [],
        chanceRecords: []
      }
    }

    const chanceService = yield* ChanceService
    const budget = options.budget ?? DEFAULT_EXECUTION_BUDGET
    const existingBudget = internalBudgetMap.get(options)
    if (!existingBudget && !isValidStepBudget(budget)) {
      const topInstructionId =
        initialSnapshot.frames[initialSnapshot.frames.length - 1]?.instructionId ??
        "unknown"
      return yield* new ExecutionBudgetExceededError({
        limit: 0,
        instructionId: topInstructionId
      })
    }
    const budgetState: ExecutionBudgetState =
      existingBudget ?? {
        remaining: budget,
        limit: budget,
        depth: 0
      }

    let snapshot: Snapshot<S> = { ...initialSnapshot, status: "running" }
    const events: GameEvent[] = []
    const chanceRecords: ChanceRecord[] = []

    const pushEvents = (
      inputs: readonly DomainEventInput[] | undefined,
      logicalTime: number
    ): void => {
      if (!inputs || inputs.length === 0) return
      let nextSeq = snapshot.nextEventSeq
      for (const input of inputs) {
        events.push(buildEvent(nextSeq, logicalTime, input))
        nextSeq++
      }
      snapshot = { ...snapshot, nextEventSeq: nextSeq }
    }

    while (true) {
      if (snapshot.frames.length === 0) {
        const nextLogicalTime = snapshot.logicalTime + 1
        snapshot = {
          ...snapshot,
          status: "finished",
          revision: snapshot.revision + 1,
          logicalTime: nextLogicalTime
        }
        pushEvents([{ type: "GameFinished", payload: null }], nextLogicalTime)
        return { snapshot, events, chanceRecords }
      }

      const topFrame = snapshot.frames[snapshot.frames.length - 1]!
      const instr = game.program.instructions[topFrame.instructionId]
      if (!instr) {
        return yield* new InvalidFlowProgramError({
          message: `Snapshot references unknown instruction "${topFrame.instructionId}"`
        })
      }

      if (!consumeSharedStep(budgetState)) {
        return yield* new ExecutionBudgetExceededError({
          limit: exceededBudgetLimit(budgetState),
          instructionId: topFrame.instructionId
        })
      }

      const outcome = yield* Match.value(instr).pipe(
        Match.tagsExhaustive({
          Complete: () =>
            Effect.sync(() => {
              const nextLogicalTime = snapshot.logicalTime + 1
              snapshot = {
                ...snapshot,
                frames: [],
                pending: [],
                status: "finished",
                revision: snapshot.revision + 1,
                logicalTime: nextLogicalTime
              }
              pushEvents(
                [{ type: "GameFinished", payload: { instructionId: instr.id } }],
                nextLogicalTime
              )
              return "stop" as const
            }),

          Sequence: (seqInstr) =>
            Effect.sync(() => {
              const parentFrames = snapshot.frames.slice(0, -1)
              if (topFrame.cursor < seqInstr.children.length) {
                const nextChildId = seqInstr.children[topFrame.cursor]!
                const updatedFrame: Frame = {
                  ...topFrame,
                  cursor: topFrame.cursor + 1
                }
                const childFrame: Frame = {
                  instructionId: nextChildId,
                  cursor: 0,
                  locals: null
                }
                snapshot = {
                  ...snapshot,
                  frames: [...parentFrames, updatedFrame, childFrame]
                }
              } else {
                snapshot = {
                  ...snapshot,
                  frames: parentFrames
                }
              }
              return "continue" as const
            }),

          Branch: (branchInstr) =>
            Effect.gen(function* () {
              const pred = game.predicates[branchInstr.predicateId]
              if (!pred) {
                return yield* new InvalidFlowProgramError({
                  message: `Missing predicate "${branchInstr.predicateId}"`
                })
              }
              const taken = pred.evaluate(snapshot.world)
              const parentFrames = snapshot.frames.slice(0, -1)
              const targetId = taken ? branchInstr.yes : branchInstr.no
              snapshot = {
                ...snapshot,
                frames:
                  targetId !== null
                    ? [
                        ...parentFrames,
                        { instructionId: targetId, cursor: 0, locals: null }
                      ]
                    : parentFrames
              }
              return "continue" as const
            }),

          Until: (untilInstr) =>
            Effect.gen(function* () {
              const pred = game.predicates[untilInstr.predicateId]
              if (!pred) {
                return yield* new InvalidFlowProgramError({
                  message: `Missing predicate "${untilInstr.predicateId}"`
                })
              }
              const parentFrames = snapshot.frames.slice(0, -1)
              if (pred.evaluate(snapshot.world)) {
                snapshot = { ...snapshot, frames: parentFrames }
                return "continue" as const
              }
              if (topFrame.cursor >= untilInstr.maxIterations) {
                return yield* new ExecutionBudgetExceededError({
                  limit: untilInstr.maxIterations,
                  instructionId: untilInstr.id
                })
              }
              snapshot = {
                ...snapshot,
                frames: [
                  ...parentFrames,
                  { ...topFrame, cursor: topFrame.cursor + 1 },
                  { instructionId: untilInstr.body, cursor: 0, locals: null }
                ]
              }
              return "continue" as const
            }),

          Repeat: (repeatInstr) =>
            Effect.sync(() => {
              const parentFrames = snapshot.frames.slice(0, -1)
              if (topFrame.cursor >= repeatInstr.count) {
                snapshot = { ...snapshot, frames: parentFrames }
                return "continue" as const
              }
              snapshot = {
                ...snapshot,
                frames: [
                  ...parentFrames,
                  { ...topFrame, cursor: topFrame.cursor + 1 },
                  { instructionId: repeatInstr.body, cursor: 0, locals: null }
                ]
              }
              return "continue" as const
            }),

          Transition: (transInstr) =>
            Effect.gen(function* () {
              const trans = game.transitions[transInstr.transitionId]
              if (!trans) {
                return yield* new InvalidFlowProgramError({
                  message: `Missing transition "${transInstr.transitionId}"`
                })
              }
              const rawResult = trans.apply(snapshot.world, transInstr.args)
              const result = Effect.isEffect(rawResult)
                ? yield* (rawResult as Effect.Effect<TransitionApplyOutput<S>, GameError>)
                : rawResult
              const nextLogicalTime = snapshot.logicalTime + 1
              snapshot = {
                ...snapshot,
                world: result.world,
                frames: snapshot.frames.slice(0, -1),
                revision: snapshot.revision + 1,
                logicalTime: nextLogicalTime
              }
              const mappedEvents = (result.events ?? []).map((e) => ({
                ...e,
                ...(e.ruleId ? {} : { ruleId: trans.id }),
                ...(e.source ? {} : trans.source ? { source: trans.source } : {})
              }))
              pushEvents(mappedEvents, nextLogicalTime)
              return "continue" as const
            }),

          Simulate: (simInstr) =>
            Effect.gen(function* () {
              const simSpec = game.simulations[simInstr.simulationId]
              if (!simSpec) {
                return yield* new InvalidFlowProgramError({
                  message: `Missing simulation "${simInstr.simulationId}"`
                })
              }

              if (budgetState.depth >= MAX_SIMULATION_DEPTH) {
                return yield* new NestedSimulationError({
                  simulationId: simSpec.id,
                  message: `Nested simulation "${simSpec.id}" exceeded maximum nesting depth (${MAX_SIMULATION_DEPTH})`
                })
              }

              // Derive a deterministic, replay-recorded seed from parent ChanceService
              const seedDist = Distribution.uniformInt(
                `${simInstr.id}:seed`,
                1,
                2_147_483_647,
                `Deterministic seed for nested simulation "${simSpec.id}"`
              )
              const sampledSeed = yield* chanceService.sample(
                seedDist,
                snapshot.randomState,
                `${simInstr.id}:seed`
              )
              chanceRecords.push(sampledSeed.record)

              const childSeed = sampledSeed.outcome
              // Deep-clone parent world through its schema codec before createChildWorld so child failure can never mutate parent state
              const isolatedParentWorld = yield* Effect.try({
                try: () => cloneWorldViaCodec(game, snapshot.world),
                catch: (error) =>
                  new NestedSimulationError({
                    simulationId: simSpec.id,
                    message: `Failed to isolate parent world for nested simulation "${simSpec.id}": ${String(error)}`
                  })
              })
              const childInitialWorld = simSpec.createChildWorld(isolatedParentWorld)
              const childLimit = simSpec.stepBudget ?? DEFAULT_EXECUTION_BUDGET
              if (!isValidStepBudget(childLimit)) {
                return yield* new ExecutionBudgetExceededError({
                  limit: 0,
                  instructionId: simInstr.id
                })
              }
              const childMaxDecisions = simSpec.maxDecisions ?? 200
              const childBudgetState: ExecutionBudgetState = {
                remaining: childLimit,
                limit: childLimit,
                depth: budgetState.depth + 1,
                parent: budgetState
              }
              const childAdvanceOptions: AdvanceOptions = { budget: childLimit }
              internalBudgetMap.set(childAdvanceOptions, childBudgetState)

              // Execute nested game in total isolation using seeded ChanceService & shared step budget
              const childOutcome = yield* Effect.gen(function* () {
                const rawChildInit = yield* createInitialSnapshot(simSpec.childGame, {
                  seed: childSeed,
                  initialWorld: childInitialWorld
                })
                const initRes = yield* advance(
                  simSpec.childGame,
                  rawChildInit,
                  childAdvanceOptions
                )
                let childSnap = initRes.snapshot
                const childEvents: GameEvent[] = [...initRes.events]
                let policyPrng = forkPrng(createPrngState(childSeed), 1)
                let decisions = 0

                while (childSnap.status === "waiting" && decisions < childMaxDecisions) {
                  const win = childSnap.pending[0]
                  if (!win) break

                  if (!simSpec.policy) {
                    return yield* new NestedSimulationError({
                      simulationId: simSpec.id,
                      message: `Nested simulation "${simSpec.id}" paused at decision "${win.specId}" but no policy was configured`
                    })
                  }

                  const subs = win.submissions ?? {}
                  const candidatePlayers =
                    win.mode === "simultaneous"
                      ? win.participants.filter((p) => !Object.hasOwn(subs, p))
                      : win.participants

                  let pickedAction: {
                    readonly playerId: string
                    readonly choice: {
                      readonly windowId: string
                      readonly actionId: string
                      readonly payload: Json
                    }
                  } | null = null

                  for (const pid of candidatePlayers) {
                    const legal = legalActionsForPlayer(simSpec.childGame, childSnap, pid)
                    const picked = simSpec.policy.choose({
                      game: simSpec.childGame,
                      snapshot: childSnap,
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

                  if (pickedAction === null) {
                    if (win.deadlineAtMs !== undefined && win.deadlineAtMs !== null) {
                      decisions += 1
                      const dlRes = yield* triggerDeadline(
                        simSpec.childGame,
                        childSnap,
                        {
                          id: `nsim-dl-${decisions}-${childSnap.revision}`,
                          windowId: win.windowId,
                          observedAtMs: win.deadlineAtMs
                        },
                        childAdvanceOptions
                      )
                      childSnap = dlRes.snapshot
                      childEvents.push(...dlRes.events)
                      continue
                    }
                    return yield* new NestedSimulationError({
                      simulationId: simSpec.id,
                      message: `Nested simulation "${simSpec.id}" stalled: policy declined all choices at decision "${win.specId}" with no deadline`
                    })
                  }

                  decisions += 1
                  const stepRes = yield* submitCommand(
                    simSpec.childGame,
                    childSnap,
                    {
                      id: `nsim-${decisions}-${childSnap.revision}`,
                      windowId: pickedAction.choice.windowId,
                      playerId: pickedAction.playerId,
                      actionId: pickedAction.choice.actionId,
                      payload: pickedAction.choice.payload
                    },
                    childAdvanceOptions
                  )
                  childSnap = stepRes.snapshot
                  childEvents.push(...stepRes.events)
                }

                if (childSnap.status !== "finished") {
                  return yield* new NestedSimulationError({
                    simulationId: simSpec.id,
                    message: `Nested simulation "${simSpec.id}" did not finish within ${childMaxDecisions} decisions (status="${childSnap.status}")`
                  })
                }

                return { snapshot: childSnap, events: childEvents }
              }).pipe(
                Effect.provide(ChanceService.seeded),
                Effect.catch((err) => {
                  if (
                    err._tag === "NestedSimulationError" ||
                    err._tag === "ExecutionBudgetExceededError" ||
                    err._tag === "TriggerBudgetExceededError"
                  ) {
                    return Effect.fail(err)
                  }
                  return Effect.fail(
                    new NestedSimulationError({
                      simulationId: simSpec.id,
                      message: `Nested simulation "${simSpec.id}" failed with ${err._tag}: ${err.message}`
                    })
                  )
                })
              )

              const extracted = simSpec.extractResult(
                childOutcome.snapshot,
                childOutcome.events
              )
              const applied = simSpec.applyResult(snapshot.world, extracted, {
                childStatus: childOutcome.snapshot.status,
                childEventCount: childOutcome.events.length,
                childEvents: childOutcome.events
              })

              const nextLogicalTime = snapshot.logicalTime + 1
              snapshot = {
                ...snapshot,
                world: applied.world,
                randomState: sampledSeed.record.nextRandomState,
                frames: snapshot.frames.slice(0, -1),
                revision: snapshot.revision + 1,
                logicalTime: nextLogicalTime
              }

              // Keep public SimulationCompleted shape fixed (never leaking conditional child event counts).
              // Raw child traces are restricted to Privileged viewers by default; explicit "inherit"
              // checks static child privacy policy and still restricts individual non-public child events.
              const childHasStaticPrivacy = Boolean(
                simSpec.childGame.information?.hasHiddenState ||
                  simSpec.childGame.information?.projectEvent ||
                  Object.values(simSpec.childGame.decisions).some(
                    (d) => d.visibility === "private"
                  )
              )
              const allowInheritedTraceVisibility =
                simSpec.childTraceVisibility === "inherit" && !childHasStaticPrivacy

              const simCompletedEvent: DomainEventInput = {
                type: "SimulationCompleted",
                payload: {
                  instructionId: simInstr.id,
                  simulationId: simSpec.id,
                  childGameId: simSpec.childGame.id,
                  childGameVersion: simSpec.childGame.version,
                  childStatus: childOutcome.snapshot.status
                },
                ruleId: simSpec.id,
                ...(simSpec.source ? { source: simSpec.source } : {})
              }

              const childTraceEvents: DomainEventInput[] = simSpec.includeChildTrace
                ? childOutcome.events.map((ce) => {
                    const isPublicChildEvent =
                      ce.visibility === undefined || ce.visibility._tag === "Public"
                    const inheritedNonPublicVisibility =
                      ce.visibility &&
                      ce.visibility._tag !== "Public" &&
                      ce.visibility.redactedPayload !== undefined
                        ? EventVisibility.privileged(ce.visibility.redactedPayload)
                        : EventVisibility.privileged()
                    return {
                      type: `sim:${simSpec.id}:${ce.type}`,
                      payload: ce.payload,
                      ruleId: ce.ruleId ?? simSpec.id,
                      ...(ce.source ? { source: ce.source } : {}),
                      ...(allowInheritedTraceVisibility
                        ? isPublicChildEvent
                          ? ce.visibility
                            ? { visibility: ce.visibility }
                            : {}
                          : { visibility: inheritedNonPublicVisibility }
                        : { visibility: EventVisibility.privileged() })
                    }
                  })
                : []

              const parentEvents = (applied.events ?? []).map((e) => ({
                ...e,
                ...(e.ruleId ? {} : { ruleId: simSpec.id }),
                ...(e.source ? {} : simSpec.source ? { source: simSpec.source } : {})
              }))

              pushEvents(
                [...childTraceEvents, simCompletedEvent, ...parentEvents],
                nextLogicalTime
              )
              return "continue" as const
            }),

          Chance: (chanceInstr) =>
            Effect.gen(function* () {
              const distribution = game.distributions[chanceInstr.distributionId]
              const handler = game.chanceHandlers[chanceInstr.handlerId]
              if (!distribution || !handler) {
                return yield* new InvalidFlowProgramError({
                  message: `Missing chance distribution "${chanceInstr.distributionId}" or handler "${chanceInstr.handlerId}"`
                })
              }
              const sampled = yield* chanceService.sample(
                distribution,
                snapshot.randomState,
                chanceInstr.id
              )
              chanceRecords.push(sampled.record)

              const applied = handler.apply(snapshot.world, sampled.outcome)
              const resolvedVisibility =
                typeof handler.chanceEventVisibility === "function"
                  ? handler.chanceEventVisibility(snapshot.world, sampled.outcome)
                  : handler.chanceEventVisibility
              const nextLogicalTime = snapshot.logicalTime + 1
              snapshot = {
                ...snapshot,
                world: applied.world,
                randomState: sampled.nextRandomState,
                frames: snapshot.frames.slice(0, -1),
                revision: snapshot.revision + 1,
                logicalTime: nextLogicalTime
              }
              const chanceEvent: DomainEventInput = {
                type: "ChanceResolved",
                payload: {
                  instructionId: chanceInstr.id,
                  distributionId: distribution.id,
                  outcome: sampled.record.outcome
                },
                ruleId: handler.id,
                ...(handler.source ? { source: handler.source } : {}),
                ...(resolvedVisibility ? { visibility: resolvedVisibility } : {})
              }
              const handlerEvents = (applied.events ?? []).map((e) => ({
                ...e,
                ...(e.ruleId ? {} : { ruleId: handler.id }),
                ...(e.source ? {} : handler.source ? { source: handler.source } : {})
              }))
              pushEvents([chanceEvent, ...handlerEvents], nextLogicalTime)
              return "continue" as const
            }),

          Decision: (decInstr) =>
            Effect.gen(function* () {
              const spec = game.decisions[decInstr.specId]
              if (!spec) {
                return yield* new InvalidFlowProgramError({
                  message: `Missing decision spec "${decInstr.specId}"`
                })
              }
              const participants = spec.participants(snapshot.world)
              if (participants.length === 0) {
                return yield* new InvalidFlowProgramError({
                  message: `Decision "${spec.id}" at instruction "${decInstr.id}" resolved zero participants`
                })
              }
              const seenParticipants = new Set<string>()
              for (const pid of participants) {
                if (seenParticipants.has(pid)) {
                  return yield* new InvalidFlowProgramError({
                    message: `Decision "${spec.id}" at instruction "${decInstr.id}" resolved duplicate participant "${pid}"`
                  })
                }
                seenParticipants.add(pid)
              }
              const nextLogicalTime = snapshot.logicalTime + 1
              const nextRevision = snapshot.revision + 1
              const mode = spec.mode ?? "single"
              const visibility = spec.visibility ?? "public"
              const revisionPolicy = spec.revisionPolicy ?? "locked"
              const deadlineAtMs = spec.deadlineAtMs
                ? spec.deadlineAtMs(snapshot.world)
                : null
              if (deadlineAtMs !== null && !Number.isSafeInteger(deadlineAtMs)) {
                return yield* new InvalidFlowProgramError({
                  message: `Decision "${spec.id}" produced non-integer deadlineAtMs: ${String(deadlineAtMs)}`
                })
              }
              if (spec.completion?._tag === "DeadlineOnly" && deadlineAtMs === null) {
                return yield* new InvalidFlowProgramError({
                  message: `Decision "${spec.id}" uses DeadlineOnly completion but resolved null deadlineAtMs`
                })
              }
              if (
                spec.completion?._tag === "Quorum" &&
                spec.completion.count > participants.length &&
                deadlineAtMs === null
              ) {
                return yield* new InvalidFlowProgramError({
                  message: `Decision "${spec.id}" Quorum(${spec.completion.count}) is unreachable for ${participants.length} participant(s) without a deadline`
                })
              }
              const isExtended =
                mode !== "single" ||
                visibility !== "public" ||
                revisionPolicy !== "locked" ||
                deadlineAtMs !== null

              const hasWindowSeq = snapshot.nextWindowSeq !== undefined
              const windowId = hasWindowSeq
                ? `win-${snapshot.nextWindowSeq}-${decInstr.id}`
                : `win-${nextLogicalTime}-${decInstr.id}`
              const privateSteps = snapshot.privateSteps ?? 0
              const window: DecisionWindow = {
                windowId,
                specId: spec.id,
                instructionId: decInstr.id,
                participants: [...participants],
                allowedActions: [...spec.actions],
                openedAtRevision: nextRevision,
                logicalTime: nextLogicalTime,
                ...(privateSteps > 0
                  ? {
                      publicOpenedAtRevision: Math.max(0, nextRevision - privateSteps),
                      publicLogicalTime: Math.max(0, nextLogicalTime - privateSteps)
                    }
                  : {}),
                ...(isExtended
                  ? {
                      mode,
                      visibility,
                      revisionPolicy,
                      deadlineAtMs,
                      submissions: {},
                      nextSubmissionOrder: 1
                    }
                  : {})
              }
              snapshot = {
                ...snapshot,
                status: "waiting",
                pending: [window],
                revision: nextRevision,
                logicalTime: nextLogicalTime,
                ...(hasWindowSeq ? { nextWindowSeq: snapshot.nextWindowSeq! + 1 } : {})
              }
              pushEvents(
                [
                  {
                    type: "DecisionOpened",
                    payload: {
                      windowId: window.windowId,
                      specId: window.specId,
                      participants: window.participants,
                      allowedActions: window.allowedActions,
                      ...(isExtended
                        ? {
                            mode,
                            visibility,
                            revisionPolicy,
                            deadlineAtMs
                          }
                        : {})
                    },
                    ruleId: spec.id,
                    ...(spec.source ? { source: spec.source } : {})
                  }
                ],
                nextLogicalTime
              )
              return "stop" as const
            })
        })
      )

      if (outcome === "stop") {
        return { snapshot, events, chanceRecords }
      }
    }

    if (snapshot.frames.length === 0) {
      const nextLogicalTime = snapshot.logicalTime + 1
      snapshot = {
        ...snapshot,
        status: "finished",
        revision: snapshot.revision + 1,
        logicalTime: nextLogicalTime
      }
      pushEvents([{ type: "GameFinished", payload: null }], nextLogicalTime)
      return { snapshot, events, chanceRecords }
    }

    const stuckInstruction =
      snapshot.frames[snapshot.frames.length - 1]?.instructionId ?? "unknown"
    return yield* new ExecutionBudgetExceededError({
      limit: budget,
      instructionId: stuckInstruction
    })
  })

export const initGame = <S>(
  game: GameDefinition<S, any>,
  options: InitOptions<S> = {}
): Effect.Effect<TransitionResult<S>, GameError, ChanceService> =>
  Effect.gen(function* () {
    const initial = yield* createInitialSnapshot(game, options)
    return yield* advance(game, initial, {
      ...(options.budget !== undefined ? { budget: options.budget } : {})
    })
  })

const decodeRecordedSubmissions = <S>(
  game: GameDefinition<S, any>,
  window: DecisionWindow,
  submissionsMap: Readonly<Record<string, WindowSubmission>>
): Effect.Effect<ResolvedSubmission[], GameError> =>
  Effect.gen(function* () {
    const resolved: ResolvedSubmission[] = []
    // Order deterministically by window.participants order (preserving submission.order for tie-breakers)
    for (const participant of window.participants) {
      if (!Object.hasOwn(submissionsMap, participant)) continue
      const sub = submissionsMap[participant]!
      const action = game.actions[sub.actionId]
      if (!action) {
        return yield* new ActionNotFoundError({ actionId: sub.actionId })
      }
      const actionCodec = getActionJsonCodec(action)
      const decodedPayload = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(actionCodec)(sub.payload),
        catch: (error) =>
          new ActionSchemaError({
            actionId: action.id,
            message: String(error)
          })
      })
      resolved.push({
        commandId: sub.commandId,
        playerId: sub.playerId,
        actionId: sub.actionId,
        payload: sub.payload,
        decodedPayload,
        order: sub.order,
        timedOut: false
      })
    }
    return resolved
  })

const isCompletionSatisfied = (
  completion:
    | { readonly _tag: "All" }
    | { readonly _tag: "Quorum"; readonly count: number }
    | { readonly _tag: "FirstValid" }
    | { readonly _tag: "DeadlineOnly" },
  submittedCount: number,
  participantCount: number
): boolean => {
  switch (completion._tag) {
    case "All":
      return submittedCount >= participantCount
    case "Quorum":
      return submittedCount >= completion.count
    case "FirstValid":
      return submittedCount >= 1
    case "DeadlineOnly":
      return false
  }
}

const validateAndDecodeAction = <S>(
  game: GameDefinition<S, any>,
  world: S,
  playerId: string,
  actionId: string,
  rawPayload: Json
): Effect.Effect<
  {
    readonly action: NonNullable<GameDefinition<S, any>["actions"][string]>
    readonly payload: Json
    readonly decodedPayload: unknown
  },
  GameError
> =>
  Effect.gen(function* () {
    const action = game.actions[actionId]
    if (!action) {
      return yield* new ActionNotFoundError({ actionId })
    }

    if (action.isAvailable && !action.isAvailable(world, playerId)) {
      return yield* new IllegalActionError({
        actionId: action.id,
        playerId,
        reason: `Action "${action.id}" is not currently available`
      })
    }

    const payload = yield* Effect.try({
      try: () => cloneStrictJson(rawPayload),
      catch: (error) =>
        new ActionSchemaError({
          actionId: action.id,
          message: `Payload must be valid JSON: ${String(error)}`
        })
    })

    const actionCodec = getActionJsonCodec(action)
    const decodedPayload = yield* Effect.try({
      try: () => Schema.decodeUnknownSync(actionCodec)(payload),
      catch: (error) =>
        new ActionSchemaError({
          actionId: action.id,
          message: String(error)
        })
    })

    if (action.selections && action.selections.length > 0) {
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
        return yield* new IllegalActionError({
          actionId: action.id,
          playerId,
          reason: `Action "${action.id}" requires an object payload matching its selections`
        })
      }
      const selectionVerdict = validateSelectionPath(
        action,
        world,
        playerId,
        payload as Readonly<Record<string, Json>>,
        true
      )
      if (!selectionVerdict.ok) {
        return yield* new IllegalActionError({
          actionId: action.id,
          playerId,
          reason: selectionVerdict.reason
        })
      }
    }

    if (action.validate) {
      const verdict = action.validate(world, playerId, decodedPayload)
      if (!verdict.ok) {
        return yield* new IllegalActionError({
          actionId: action.id,
          playerId,
          reason: verdict.reason
        })
      }
    }

    return { action, payload, decodedPayload }
  })

export const submitCommand = <S>(
  game: GameDefinition<S, any>,
  snapshot: Snapshot<S>,
  rawCommand: Command,
  options: AdvanceOptions = {}
): Effect.Effect<TransitionResult<S>, GameError, ChanceService> =>
  Effect.gen(function* () {
    yield* assertSnapshotCompatible(game, snapshot)

    if (snapshot.status === "finished") {
      return yield* new GameAlreadyFinishedError({ gameId: game.id })
    }

    const windowIndex = snapshot.pending.findIndex(
      (w) => w.windowId === rawCommand.windowId
    )
    if (windowIndex === -1) {
      return yield* new WindowNotFoundError({
        windowId: rawCommand.windowId,
        openWindowIds: snapshot.pending.map((w) => w.windowId)
      })
    }

    const window = snapshot.pending[windowIndex]!
    if (!window.participants.includes(rawCommand.playerId)) {
      return yield* new UnauthorizedParticipantError({
        playerId: rawCommand.playerId,
        windowId: window.windowId,
        allowedParticipants: window.participants
      })
    }

    if (!window.allowedActions.includes(rawCommand.actionId)) {
      return yield* new ActionNotAllowedError({
        actionId: rawCommand.actionId,
        windowId: window.windowId,
        allowedActions: window.allowedActions
      })
    }

    const spec = game.decisions[window.specId]
    if (!spec) {
      return yield* new InvalidFlowProgramError({
        message: `Missing decision spec "${window.specId}"`
      })
    }

    const mode = window.mode ?? spec.mode ?? "single"
    const visibility = window.visibility ?? spec.visibility ?? "public"
    const revisionPolicy = window.revisionPolicy ?? spec.revisionPolicy ?? "locked"
    const existingSubmissions = window.submissions ?? {}

    if (
      mode === "simultaneous" &&
      revisionPolicy === "locked" &&
      Object.hasOwn(existingSubmissions, rawCommand.playerId)
    ) {
      return yield* new SubmissionLockedError({
        windowId: window.windowId,
        playerId: rawCommand.playerId,
        revisionPolicy
      })
    }

    const { action, payload, decodedPayload } = yield* validateAndDecodeAction(
      game,
      snapshot.world,
      rawCommand.playerId,
      rawCommand.actionId,
      rawCommand.payload
    )

    const command: Command = {
      id: rawCommand.id,
      windowId: rawCommand.windowId,
      playerId: rawCommand.playerId,
      actionId: rawCommand.actionId,
      payload
    }

    const isPrivateSubmission =
      visibility === "private" || (game.information?.hasHiddenState ?? false)
    const nextLogicalTime = snapshot.logicalTime + 1
    const nextRevision = snapshot.revision + 1
    let nextSeq = snapshot.nextEventSeq

    const submittedEvent = buildEvent(nextSeq++, nextLogicalTime, {
      type: "DecisionSubmitted",
      payload: {
        commandId: command.id,
        windowId: command.windowId,
        playerId: command.playerId,
        actionId: command.actionId,
        payload: command.payload
      },
      ruleId: action.id,
      ...(action.source ? { source: action.source } : {}),
      ...(isPrivateSubmission
        ? { visibility: EventVisibility.players([command.playerId]) }
        : {})
    })

    // Simultaneous collection barrier: validate against shared base snapshot, store submission,
    // and only resolve jointly once completion policy is satisfied.
    if (mode === "simultaneous") {
      const isPrivateWindow = visibility === "private"
      const currentPrivateSteps = snapshot.privateSteps ?? 0
      const nextOrder = window.nextSubmissionOrder ?? 1
      const updatedSubmissions: Record<string, WindowSubmission> = {
        ...existingSubmissions,
        [command.playerId]: {
          commandId: command.id,
          playerId: command.playerId,
          actionId: command.actionId,
          payload: command.payload,
          submittedAtRevision: nextRevision,
          ...(!isPrivateWindow && currentPrivateSteps > 0
            ? {
                publicSubmittedAtRevision: Math.max(0, nextRevision - currentPrivateSteps)
              }
            : {}),
          order: nextOrder
        }
      }

      const completion = spec.completion ?? { _tag: "All" as const }
      const completeNow = isCompletionSatisfied(
        completion,
        Object.keys(updatedSubmissions).length,
        window.participants.length
      )

      if (!completeNow) {
        const updatedWindow: DecisionWindow = {
          ...window,
          submissions: updatedSubmissions,
          nextSubmissionOrder: nextOrder + 1
        }
        const updatedPending = snapshot.pending.map((w, idx) =>
          idx === windowIndex ? updatedWindow : w
        )
        const nextPrivateSteps = currentPrivateSteps + (isPrivateWindow ? 1 : 0)
        const waitingSnapshot: Snapshot<S> = {
          ...snapshot,
          pending: updatedPending,
          status: "waiting",
          revision: nextRevision,
          logicalTime: nextLogicalTime,
          nextEventSeq: nextSeq,
          ...(nextPrivateSteps > 0 ? { privateSteps: nextPrivateSteps } : {})
        }
        return {
          snapshot: waitingSnapshot,
          events: [submittedEvent],
          chanceRecords: []
        }
      }

      if (!spec.resolveJoint) {
        return yield* new InvalidFlowProgramError({
          message: `Simultaneous decision "${spec.id}" requires resolveJoint`
        })
      }

      const topFrame = snapshot.frames[snapshot.frames.length - 1]
      if (!topFrame || topFrame.instructionId !== window.instructionId) {
        return yield* new InvalidFlowProgramError({
          message: `Active stack frame does not match decision window instruction "${window.instructionId}"`
        })
      }

      const resolvedSubmissions = yield* decodeRecordedSubmissions(
        game,
        window,
        updatedSubmissions
      )

      const applied = spec.resolveJoint(snapshot.world, resolvedSubmissions, {
        windowId: window.windowId,
        participants: window.participants,
        timedOutPlayers: [],
        resolvedBy: "completion"
      })

      const submissionEvents: GameEvent[] = [submittedEvent]
      for (const ev of applied.events ?? []) {
        submissionEvents.push(
          buildEvent(nextSeq++, nextLogicalTime, {
            ...ev,
            ...(ev.ruleId ? {} : { ruleId: spec.id }),
            ...(ev.source ? {} : spec.source ? { source: spec.source } : {})
          })
        )
      }

      const remainingPending = snapshot.pending.filter((_, idx) => idx !== windowIndex)
      const postActionSnapshot: Snapshot<S> = {
        ...snapshot,
        world: applied.world,
        frames: snapshot.frames.slice(0, -1),
        pending: remainingPending,
        status: remainingPending.length > 0 ? "waiting" : "running",
        revision: nextRevision,
        logicalTime: nextLogicalTime,
        nextEventSeq: nextSeq
      }

      const advanced = yield* advance(game, postActionSnapshot, options)
      return {
        snapshot: advanced.snapshot,
        events: [...submissionEvents, ...advanced.events],
        chanceRecords: advanced.chanceRecords
      }
    }

    // Single or Race mode: first valid submission resolves the window immediately
    const topFrame = snapshot.frames[snapshot.frames.length - 1]
    if (!topFrame || topFrame.instructionId !== window.instructionId) {
      return yield* new InvalidFlowProgramError({
        message: `Active stack frame does not match decision window instruction "${window.instructionId}"`
      })
    }

    const applied = spec.resolveJoint
      ? spec.resolveJoint(
          snapshot.world,
          [
            {
              commandId: command.id,
              playerId: command.playerId,
              actionId: command.actionId,
              payload: command.payload,
              decodedPayload,
              order: 1,
              timedOut: false
            }
          ],
          {
            windowId: window.windowId,
            participants: window.participants,
            timedOutPlayers: [],
            resolvedBy: "completion"
          }
        )
      : action.apply(snapshot.world, command.playerId, decodedPayload)

    const submissionEvents: GameEvent[] = [submittedEvent]

    for (const ev of applied.events ?? []) {
      submissionEvents.push(
        buildEvent(nextSeq++, nextLogicalTime, {
          ...ev,
          ...(ev.ruleId ? {} : { ruleId: action.id }),
          ...(ev.source ? {} : action.source ? { source: action.source } : {})
        })
      )
    }

    const remainingPending = snapshot.pending.filter((_, idx) => idx !== windowIndex)

    const postActionSnapshot: Snapshot<S> = {
      ...snapshot,
      world: applied.world,
      frames: snapshot.frames.slice(0, -1),
      pending: remainingPending,
      status: remainingPending.length > 0 ? "waiting" : "running",
      revision: nextRevision,
      logicalTime: nextLogicalTime,
      nextEventSeq: nextSeq
    }

    const advanced = yield* advance(game, postActionSnapshot, options)

    return {
      snapshot: advanced.snapshot,
      events: [...submissionEvents, ...advanced.events],
      chanceRecords: advanced.chanceRecords
    }
  })

export const withdrawSubmission = <S>(
  game: GameDefinition<S, any>,
  snapshot: Snapshot<S>,
  rawInput: WithdrawInput
): Effect.Effect<TransitionResult<S>, GameError> =>
  Effect.gen(function* () {
    yield* assertSnapshotCompatible(game, snapshot)

    const input = yield* Effect.try({
      try: () => Schema.decodeUnknownSync(WithdrawInputSchema)(rawInput),
      catch: (error) =>
        new ActionSchemaError({
          actionId: "withdrawSubmission",
          message: String(error)
        })
    })

    if (snapshot.status === "finished") {
      return yield* new GameAlreadyFinishedError({ gameId: game.id })
    }

    const windowIndex = snapshot.pending.findIndex(
      (w) => w.windowId === input.windowId
    )
    if (windowIndex === -1) {
      return yield* new WindowNotFoundError({
        windowId: input.windowId,
        openWindowIds: snapshot.pending.map((w) => w.windowId)
      })
    }

    const window = snapshot.pending[windowIndex]!
    if (!window.participants.includes(input.playerId)) {
      return yield* new UnauthorizedParticipantError({
        playerId: input.playerId,
        windowId: window.windowId,
        allowedParticipants: window.participants
      })
    }

    const spec = game.decisions[window.specId]
    const revisionPolicy = window.revisionPolicy ?? spec?.revisionPolicy ?? "locked"
    if (revisionPolicy !== "withdrawable") {
      return yield* new WithdrawalNotAllowedError({
        windowId: window.windowId,
        playerId: input.playerId,
        reason: `Window revisionPolicy is "${revisionPolicy}", not "withdrawable"`
      })
    }

    const existing = window.submissions ?? {}
    if (!Object.hasOwn(existing, input.playerId)) {
      return yield* new WithdrawalNotAllowedError({
        windowId: window.windowId,
        playerId: input.playerId,
        reason: "No submission to withdraw"
      })
    }

    const nextSubmissions: Record<string, WindowSubmission> = {}
    for (const [k, v] of Object.entries(existing)) {
      if (k !== input.playerId) nextSubmissions[k] = v
    }

    const nextLogicalTime = snapshot.logicalTime + 1
    const nextRevision = snapshot.revision + 1
    const nextSeq = snapshot.nextEventSeq
    const visibility = window.visibility ?? spec?.visibility ?? "public"
    const isPrivate =
      visibility === "private" || (game.information?.hasHiddenState ?? false)

    const withdrawEvent = buildEvent(nextSeq, nextLogicalTime, {
      type: "SubmissionWithdrawn",
      payload: {
        withdrawId: input.id,
        windowId: window.windowId,
        playerId: input.playerId
      },
      ruleId: window.specId,
      ...(isPrivate
        ? { visibility: EventVisibility.players([input.playerId]) }
        : {})
    })

    const updatedWindow: DecisionWindow = {
      ...window,
      submissions: nextSubmissions
    }
    const updatedPending = snapshot.pending.map((w, idx) =>
      idx === windowIndex ? updatedWindow : w
    )

    const nextPrivateSteps =
      (snapshot.privateSteps ?? 0) + (visibility === "private" ? 1 : 0)

    return {
      snapshot: {
        ...snapshot,
        pending: updatedPending,
        revision: nextRevision,
        logicalTime: nextLogicalTime,
        nextEventSeq: nextSeq + 1,
        ...(nextPrivateSteps > 0 ? { privateSteps: nextPrivateSteps } : {})
      },
      events: [withdrawEvent],
      chanceRecords: []
    }
  })

export const triggerDeadline = <S>(
  game: GameDefinition<S, any>,
  snapshot: Snapshot<S>,
  rawInput: DeadlineInput,
  options: AdvanceOptions = {}
): Effect.Effect<TransitionResult<S>, GameError, ChanceService> =>
  Effect.gen(function* () {
    yield* assertSnapshotCompatible(game, snapshot)

    const input = yield* Effect.try({
      try: () => Schema.decodeUnknownSync(DeadlineInputSchema)(rawInput),
      catch: (error) =>
        new ActionSchemaError({
          actionId: "triggerDeadline",
          message: String(error)
        })
    })

    if (!Number.isSafeInteger(input.observedAtMs)) {
      return yield* new ActionSchemaError({
        actionId: "triggerDeadline",
        message: `observedAtMs must be a safe integer, got ${String(input.observedAtMs)}`
      })
    }

    if (snapshot.status === "finished") {
      return yield* new GameAlreadyFinishedError({ gameId: game.id })
    }

    const windowIndex = snapshot.pending.findIndex(
      (w) => w.windowId === input.windowId
    )
    if (windowIndex === -1) {
      return yield* new WindowNotFoundError({
        windowId: input.windowId,
        openWindowIds: snapshot.pending.map((w) => w.windowId)
      })
    }

    const window = snapshot.pending[windowIndex]!
    if (window.deadlineAtMs === undefined || window.deadlineAtMs === null) {
      return yield* new DeadlineNotConfiguredError({ windowId: window.windowId })
    }

    if (input.observedAtMs < window.deadlineAtMs) {
      return yield* new DeadlineNotReachedError({
        windowId: window.windowId,
        deadlineAtMs: window.deadlineAtMs,
        observedAtMs: input.observedAtMs
      })
    }

    const spec = game.decisions[window.specId]
    if (!spec) {
      return yield* new InvalidFlowProgramError({
        message: `Missing decision spec "${window.specId}"`
      })
    }

    const topFrame = snapshot.frames[snapshot.frames.length - 1]
    if (!topFrame || topFrame.instructionId !== window.instructionId) {
      return yield* new InvalidFlowProgramError({
        message: `Active stack frame does not match decision window instruction "${window.instructionId}"`
      })
    }

    const existing = window.submissions ?? {}
    const timedOutPlayers = window.participants.filter(
      (p) => !Object.hasOwn(existing, p)
    )

    const resolvedSubmissions = yield* decodeRecordedSubmissions(
      game,
      window,
      existing
    )

    const timeoutPolicy = spec.timeoutPolicy ?? { _tag: "Pass" as const }
    let nextOrder = window.nextSubmissionOrder ?? 1

    if (timeoutPolicy._tag === "DefaultAction") {
      for (const playerId of timedOutPlayers) {
        const rawPayload = timeoutPolicy.payload(snapshot.world, playerId)
        const validated = yield* validateAndDecodeAction(
          game,
          snapshot.world,
          playerId,
          timeoutPolicy.actionId,
          rawPayload
        )
        resolvedSubmissions.push({
          commandId: `${input.id}:timeout:${playerId}`,
          playerId,
          actionId: validated.action.id,
          payload: validated.payload,
          decodedPayload: validated.decodedPayload,
          order: nextOrder++,
          timedOut: true
        })
      }
    }

    // Re-sort deterministically by window.participants order
    const participantIndex = new Map<string, number>()
    window.participants.forEach((p, idx) => participantIndex.set(p, idx))
    resolvedSubmissions.sort(
      (a, b) =>
        (participantIndex.get(a.playerId) ?? 0) -
        (participantIndex.get(b.playerId) ?? 0)
    )

    let nextWorld = snapshot.world
    let resolutionDomainEvents: readonly DomainEventInput[] = []

    if (spec.resolveJoint) {
      const applied = spec.resolveJoint(snapshot.world, resolvedSubmissions, {
        windowId: window.windowId,
        participants: window.participants,
        timedOutPlayers,
        resolvedBy: "deadline"
      })
      nextWorld = applied.world
      resolutionDomainEvents = applied.events ?? []
    } else if (
      timeoutPolicy._tag === "DefaultAction" &&
      resolvedSubmissions.length > 0
    ) {
      const chosen = resolvedSubmissions[0]!
      const act = game.actions[chosen.actionId]!
      const applied = act.apply(
        snapshot.world,
        chosen.playerId,
        chosen.decodedPayload
      )
      nextWorld = applied.world
      resolutionDomainEvents = applied.events ?? []
    }

    const nextLogicalTime = snapshot.logicalTime + 1
    const nextRevision = snapshot.revision + 1
    let nextSeq = snapshot.nextEventSeq

    const deadlineEvents: GameEvent[] = [
      buildEvent(nextSeq++, nextLogicalTime, {
        type: "DeadlineTriggered",
        payload: {
          deadlineId: input.id,
          windowId: window.windowId,
          observedAtMs: input.observedAtMs,
          timedOutPlayers
        },
        ruleId: spec.id,
        ...(spec.source ? { source: spec.source } : {})
      })
    ]

    for (const ev of resolutionDomainEvents) {
      deadlineEvents.push(
        buildEvent(nextSeq++, nextLogicalTime, {
          ...ev,
          ...(ev.ruleId ? {} : { ruleId: spec.id }),
          ...(ev.source ? {} : spec.source ? { source: spec.source } : {})
        })
      )
    }

    const remainingPending = snapshot.pending.filter((_, idx) => idx !== windowIndex)
    const postDeadlineSnapshot: Snapshot<S> = {
      ...snapshot,
      world: nextWorld,
      frames: snapshot.frames.slice(0, -1),
      pending: remainingPending,
      status: remainingPending.length > 0 ? "waiting" : "running",
      revision: nextRevision,
      logicalTime: nextLogicalTime,
      nextEventSeq: nextSeq
    }

    const advanced = yield* advance(game, postDeadlineSnapshot, options)

    return {
      snapshot: advanced.snapshot,
      events: [...deadlineEvents, ...advanced.events],
      chanceRecords: advanced.chanceRecords
    }
  })

export const encodeSnapshot = <S>(
  game: GameDefinition<S, any>,
  snapshot: Snapshot<S>
): Effect.Effect<Json, SnapshotDecodeError> =>
  Effect.try({
    try: () =>
      Schema.encodeSync(makeSnapshotSchema(game.worldSchema))(snapshot) as unknown as Json,
    catch: (error) =>
      new SnapshotDecodeError({
        message: `Failed to encode snapshot: ${String(error)}`
      })
  })

export const serializeSnapshot = <S>(
  game: GameDefinition<S, any>,
  snapshot: Snapshot<S>
): Effect.Effect<string, SnapshotDecodeError> =>
  encodeSnapshot(game, snapshot).pipe(
    Effect.map((encoded) => JSON.stringify(encoded))
  )

export const deserializeSnapshot = <S>(
  game: GameDefinition<S, any>,
  input: string | Json
): Effect.Effect<Snapshot<S>, SnapshotDecodeError | SnapshotVersionMismatchError> =>
  Effect.gen(function* () {
    const parsed: unknown =
      typeof input === "string"
        ? yield* Effect.try({
            try: () => JSON.parse(input),
            catch: (error) =>
              new SnapshotDecodeError({
                message: `Invalid JSON snapshot: ${String(error)}`
              })
          })
        : input

    const decoded = yield* Effect.try({
      try: () =>
        Schema.decodeUnknownSync(makeSnapshotSchema(game.worldSchema))(
          parsed
        ) as Snapshot<S>,
      catch: (error) =>
        new SnapshotDecodeError({
          message: `Snapshot failed schema validation: ${String(error)}`
        })
    })

    yield* assertSnapshotCompatible(game, decoded)
    return decoded
  })

export const replayGame = <S>(
  game: GameDefinition<S, any>,
  log: ReplayLog,
  options: AdvanceOptions = {}
): Effect.Effect<TransitionResult<S>, GameError> =>
  Effect.gen(function* () {
    if (log.gameId !== game.id || log.gameVersion !== game.version) {
      return yield* new SnapshotVersionMismatchError({
        gameId: log.gameId,
        expectedVersion: `${game.id}@${game.version}`,
        actualVersion: `${log.gameId}@${log.gameVersion}`
      })
    }

    const initialSnapshot = yield* deserializeSnapshot(game, log.initialSnapshot)

    const chanceRecords = log.entries
      .filter((e): e is Extract<typeof e, { readonly _tag: "Chance" }> => e._tag === "Chance")
      .map((e) => e.record)

    const replayLayer = ChanceService.replay(chanceRecords)

    return yield* Effect.gen(function* () {
      const initResult: TransitionResult<S> = log.advanceInitial
        ? yield* advance(game, initialSnapshot, {
            ...(options.budget !== undefined ? { budget: options.budget } : {})
          })
        : {
            snapshot: initialSnapshot,
            events: [],
            chanceRecords: []
          }

      let currentSnapshot = initResult.snapshot
      const allEvents: GameEvent[] = [...initResult.events]
      const allChance: ChanceRecord[] = [...initResult.chanceRecords]

      // Verify causal entry alignment step-by-step
      let entryCursor = 0
      for (const rec of initResult.chanceRecords) {
        const expected = log.entries[entryCursor]
        if (!expected || expected._tag !== "Chance") {
          return yield* new ReplayMismatchError({
            step: entryCursor,
            message: `Expected Chance entry for "${rec.instructionId}" during init`
          })
        }
        entryCursor++
      }

      while (entryCursor < log.entries.length) {
        const entry = log.entries[entryCursor]!
        if (entry._tag === "Chance") {
          return yield* new ReplayMismatchError({
            step: entryCursor,
            message: `Unexpected unconsumed Chance entry at replay step ${entryCursor}`
          })
        }
        entryCursor++

        const stepResult = yield* Match.value(entry).pipe(
          Match.tagsExhaustive({
            Command: (e) =>
              submitCommand(game, currentSnapshot, e.command, options),
            Deadline: (e) =>
              triggerDeadline(game, currentSnapshot, e.deadline, options),
            Withdraw: (e) =>
              withdrawSubmission(game, currentSnapshot, e.withdraw)
          })
        )
        currentSnapshot = stepResult.snapshot
        allEvents.push(...stepResult.events)
        allChance.push(...stepResult.chanceRecords)

        for (const rec of stepResult.chanceRecords) {
          const expected = log.entries[entryCursor]
          if (!expected || expected._tag !== "Chance") {
            return yield* new ReplayMismatchError({
              step: entryCursor,
              message: `Expected Chance entry for "${rec.instructionId}" after replay step ${entryCursor - 1}`
            })
          }
          entryCursor++
        }
      }

      if (allChance.length !== chanceRecords.length) {
        return yield* new ReplayMismatchError({
          step: entryCursor,
          message: `Replay consumed ${allChance.length} chance records, expected ${chanceRecords.length}`
        })
      }

      return {
        snapshot: currentSnapshot,
        events: allEvents,
        chanceRecords: allChance
      }
    }).pipe(Effect.provide(replayLayer))
  })

export interface LegalActionGroup {
  readonly windowId: string
  readonly actionId: string
  readonly description: string
  readonly payloads: readonly DiscoveredPayload[]
  readonly truncated: boolean
}

export const legalActionsForPlayer = <S>(
  game: GameDefinition<S, any>,
  snapshot: Snapshot<S>,
  playerId: string,
  maxPerAction = 256
): readonly LegalActionGroup[] => {
  if (snapshot.status !== "waiting") return []
  const groups: LegalActionGroup[] = []

  for (const window of snapshot.pending) {
    if (!window.participants.includes(playerId)) continue
    const mode = window.mode ?? "single"
    const revisionPolicy = window.revisionPolicy ?? "locked"
    if (
      mode === "simultaneous" &&
      revisionPolicy === "locked" &&
      window.submissions &&
      Object.hasOwn(window.submissions, playerId)
    ) {
      continue
    }
    for (const actionId of window.allowedActions) {
      const action = game.actions[actionId]
      if (!action) continue
      const discovery = discoverLegalPayloads(
        action,
        snapshot.world,
        playerId,
        maxPerAction
      )
      if (discovery.payloads.length > 0) {
        groups.push({
          windowId: window.windowId,
          actionId: action.id,
          description: action.description,
          payloads: discovery.payloads,
          truncated: discovery.truncated
        })
      }
    }
  }

  return groups
}

export const queryActionChoices = <S>(
  game: GameDefinition<S, any>,
  snapshot: Snapshot<S>,
  windowId: string,
  playerId: string,
  actionId: string,
  partial: Readonly<Record<string, Json>> = {}
): Effect.Effect<SelectionQueryResult, GameError> =>
  Effect.gen(function* () {
    yield* assertSnapshotCompatible(game, snapshot)
    const window = snapshot.pending.find((w) => w.windowId === windowId)
    if (!window) {
      return yield* new WindowNotFoundError({
        windowId,
        openWindowIds: snapshot.pending.map((w) => w.windowId)
      })
    }
    if (!window.participants.includes(playerId)) {
      return yield* new UnauthorizedParticipantError({
        playerId,
        windowId,
        allowedParticipants: window.participants
      })
    }
    const mode = window.mode ?? "single"
    const revisionPolicy = window.revisionPolicy ?? "locked"
    if (
      mode === "simultaneous" &&
      revisionPolicy === "locked" &&
      window.submissions &&
      Object.hasOwn(window.submissions, playerId)
    ) {
      return yield* new SubmissionLockedError({
        windowId: window.windowId,
        playerId,
        revisionPolicy
      })
    }
    if (!window.allowedActions.includes(actionId)) {
      return yield* new ActionNotAllowedError({
        actionId,
        windowId,
        allowedActions: window.allowedActions
      })
    }
    const action = game.actions[actionId]
    if (!action) {
      return yield* new ActionNotFoundError({ actionId })
    }
    if (action.isAvailable && !action.isAvailable(snapshot.world, playerId)) {
      return yield* new IllegalActionError({
        actionId,
        playerId,
        reason: `Action "${actionId}" is not currently available`
      })
    }
    const queryResult = querySelectionStep(action, snapshot.world, playerId, partial)
    if (queryResult.invalidReason !== undefined) {
      return yield* new IllegalActionError({
        actionId,
        playerId,
        reason: queryResult.invalidReason
      })
    }
    return queryResult
  })
