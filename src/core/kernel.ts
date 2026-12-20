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
  createDynamicChanceSampler,
  createPrngState,
  Distribution,
  forkPrng
} from "../probability/index.js"
import type {
  DecisionSpec,
  GameDefinition,
  ParallelBranchOutcome,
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
  ParallelMergeConflictError,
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
  DecisionWindowSchema,
  EventVisibility,
  FrameSchema,
  GameEventSchema,
  makeSnapshotSchema,
  SnapshotStatusSchema,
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
const internalParallelBranchOptions = new WeakSet<AdvanceOptions>()
const internalPrivateContextOptions = new WeakSet<AdvanceOptions>()

const hasPrivateContextFrame = (frames: readonly Frame[]): boolean =>
  frames.some(
    (f) =>
      f.locals !== null &&
      typeof f.locals === "object" &&
      !Array.isArray(f.locals) &&
      (f.locals as Record<string, unknown>)["privateContext"] === true
  )

const isValidVirtualTime = (value: number): boolean =>
  Number.isFinite(value) && value >= 0

const SerializedParallelBranchSchema = Schema.Struct({
  branchId: Schema.String,
  world: Schema.Json,
  frames: Schema.Array(FrameSchema),
  status: SnapshotStatusSchema,
  pending: Schema.Array(DecisionWindowSchema),
  events: Schema.Array(GameEventSchema),
  virtualTime: Schema.optionalKey(Schema.Number),
  publicVirtualTime: Schema.optionalKey(Schema.NullOr(Schema.Number))
})

const SerializedParallelLocalsSchema = Schema.Struct({
  baseWorld: Schema.Json,
  baseVirtualTime: Schema.optionalKey(Schema.Number),
  basePublicVirtualTime: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  privateContext: Schema.optionalKey(Schema.Boolean),
  branches: Schema.Array(SerializedParallelBranchSchema)
})

type SerializedParallelBranch = typeof SerializedParallelBranchSchema["Type"]
type SerializedParallelLocals = typeof SerializedParallelLocalsSchema["Type"]

const decodeParallelLocals = (
  instructionId: string,
  locals: Json
): Effect.Effect<SerializedParallelLocals, InvalidFlowProgramError> =>
  Effect.try({
    try: () => Schema.decodeUnknownSync(SerializedParallelLocalsSchema)(locals),
    catch: (error) =>
      new InvalidFlowProgramError({
        message: `Corrupted parallel frame locals at instruction "${instructionId}": ${String(error)}`
      })
  })

const maxOptionalTime = (
  a: number | undefined,
  b: number | undefined
): number | undefined => {
  if (a === undefined) return b
  if (b === undefined) return a
  return Math.max(a, b)
}

const computeMergedPublicVirtualTime = (
  baseVirtualTime: number | undefined,
  basePublicVirtualTime: number | null | undefined,
  branches: readonly SerializedParallelBranch[]
): { readonly hasPrivate: boolean; readonly value: number | null | undefined } => {
  const anyPrivate =
    basePublicVirtualTime !== undefined ||
    branches.some((b) => b.publicVirtualTime !== undefined)
  if (!anyPrivate) {
    return { hasPrivate: false, value: undefined }
  }
  let maxPub: number | undefined =
    basePublicVirtualTime !== undefined
      ? (basePublicVirtualTime ?? undefined)
      : baseVirtualTime
  for (const b of branches) {
    const branchPub =
      b.publicVirtualTime !== undefined
        ? (b.publicVirtualTime ?? undefined)
        : b.virtualTime
    maxPub = maxOptionalTime(maxPub, branchPub)
  }
  return { hasPrivate: true, value: maxPub ?? null }
}

const makeBranchAdvanceOptions = (
  budgetState: ExecutionBudgetState,
  privateContext = false
): AdvanceOptions => {
  const opts: AdvanceOptions = { budget: budgetState.limit }
  internalBudgetMap.set(opts, budgetState)
  internalParallelBranchOptions.add(opts)
  if (privateContext) {
    internalPrivateContextOptions.add(opts)
  }
  return opts
}

const openDecisionWindow = <S>(
  snapshot: Snapshot<S>,
  instrId: string,
  spec: DecisionSpec<S>,
  nextFrames: readonly Frame[]
): Effect.Effect<
  { readonly snapshot: Snapshot<S>; readonly event: DomainEventInput },
  InvalidFlowProgramError
> =>
  Effect.gen(function* () {
    const participants = spec.participants(snapshot.world)
    if (participants.length === 0) {
      return yield* new InvalidFlowProgramError({
        message: `Decision "${spec.id}" at instruction "${instrId}" resolved zero participants`
      })
    }
    const seenParticipants = new Set<string>()
    for (const pid of participants) {
      if (seenParticipants.has(pid)) {
        return yield* new InvalidFlowProgramError({
          message: `Decision "${spec.id}" at instruction "${instrId}" resolved duplicate participant "${pid}"`
        })
      }
      seenParticipants.add(pid)
    }
    const nextLogicalTime = snapshot.logicalTime + 1
    const nextRevision = snapshot.revision + 1
    const mode = spec.mode ?? "single"
    const visibility = spec.visibility ?? "public"
    const revisionPolicy = spec.revisionPolicy ?? "locked"
    const deadlineAtMs = spec.deadlineAtMs ? spec.deadlineAtMs(snapshot.world) : null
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
      ? `win-${snapshot.nextWindowSeq}-${instrId}`
      : `win-${nextLogicalTime}-${instrId}`
    const privateSteps = snapshot.privateSteps ?? 0
    const window: DecisionWindow = {
      windowId,
      specId: spec.id,
      instructionId: instrId,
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
    const updatedSnapshot: Snapshot<S> = {
      ...snapshot,
      frames: nextFrames,
      status: "waiting",
      pending: [window],
      revision: nextRevision,
      logicalTime: nextLogicalTime,
      ...(hasWindowSeq ? { nextWindowSeq: snapshot.nextWindowSeq! + 1 } : {})
    }
    const event: DomainEventInput = {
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
    return { snapshot: updatedSnapshot, event }
  })

const advanceFramesAfterWindowClose = <S>(
  game: GameDefinition<S, any>,
  frames: readonly Frame[],
  window: DecisionWindow
): Effect.Effect<readonly Frame[], InvalidFlowProgramError> =>
  Effect.suspend(() => {
    const topFrame = frames[frames.length - 1]
    if (!topFrame || topFrame.instructionId !== window.instructionId) {
      return Effect.fail(
        new InvalidFlowProgramError({
          message: `Active stack frame does not match decision window instruction "${window.instructionId}"`
        })
      )
    }
    const topInstr = game.program.instructions[topFrame.instructionId]
    if (topInstr?._tag === "Interrupt") {
      if (topFrame.cursor !== 1) {
        return Effect.fail(
          new InvalidFlowProgramError({
            message: `Interrupt instruction "${topFrame.instructionId}" expected cursor 1 on window close, got ${topFrame.cursor}`
          })
        )
      }
      return Effect.succeed([
        ...frames.slice(0, -1),
        { ...topFrame, cursor: 2 }
      ])
    }
    return Effect.succeed(frames.slice(0, -1))
  })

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

    const isParallelBranch = internalParallelBranchOptions.has(options)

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
        if (isParallelBranch) {
          snapshot = {
            ...snapshot,
            status: "finished"
          }
          return { snapshot, events, chanceRecords }
        }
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
              if (isParallelBranch) {
                snapshot = {
                  ...snapshot,
                  frames: [],
                  pending: [],
                  status: "finished"
                }
                return "stop" as const
              }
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
              const chanceSession = createDynamicChanceSampler(
                chanceService,
                snapshot.randomState,
                transInstr.id
              )
              const rawResult = trans.apply(snapshot.world, transInstr.args, {
                instructionId: transInstr.id,
                chance: chanceSession.sampler
              })
              const result = Effect.isEffect(rawResult)
                ? yield* (rawResult as Effect.Effect<TransitionApplyOutput<S>, GameError>)
                : rawResult
              const drawnRecords = chanceSession.getRecords()
              if (drawnRecords.length > 0) {
                chanceRecords.push(...drawnRecords)
              }
              const mappedEvents = (result.events ?? []).map((e) => ({
                ...e,
                ...(e.ruleId ? {} : { ruleId: trans.id }),
                ...(e.source ? {} : trans.source ? { source: trans.source } : {})
              }))
              const inPrivateContext =
                internalPrivateContextOptions.has(options) ||
                hasPrivateContextFrame(snapshot.frames)
              const isSilentPrivateTransition =
                inPrivateContext &&
                mappedEvents.every(
                  (e) => e.visibility !== undefined && e.visibility._tag !== "Public"
                )
              const nextLogicalTime = snapshot.logicalTime + 1
              const nextPrivateSteps =
                (snapshot.privateSteps ?? 0) + (isSilentPrivateTransition ? 1 : 0)
              snapshot = {
                ...snapshot,
                world: result.world,
                randomState: chanceSession.getRandomState(),
                frames: snapshot.frames.slice(0, -1),
                revision: snapshot.revision + 1,
                logicalTime: nextLogicalTime,
                ...(nextPrivateSteps > 0 ? { privateSteps: nextPrivateSteps } : {})
              }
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
                  if (childSnap.pending.length === 0) break

                  if (!simSpec.policy) {
                    const firstWin = childSnap.pending[0]!
                    return yield* new NestedSimulationError({
                      simulationId: simSpec.id,
                      message: `Nested simulation "${simSpec.id}" paused at decision "${firstWin.specId}" but no policy was configured`
                    })
                  }

                  let pickedAction: {
                    readonly playerId: string
                    readonly choice: {
                      readonly windowId: string
                      readonly actionId: string
                      readonly payload: Json
                    }
                  } | null = null

                  for (const win of childSnap.pending) {
                    const subs = win.submissions ?? {}
                    const candidatePlayers =
                      win.mode === "simultaneous"
                        ? win.participants.filter((p) => !Object.hasOwn(subs, p))
                        : win.participants

                    for (const pid of candidatePlayers) {
                      const legal = legalActionsForPlayer(simSpec.childGame, childSnap, pid).filter(
                        (g) => g.windowId === win.windowId
                      )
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
                    if (pickedAction !== null) break
                  }

                  if (pickedAction === null) {
                    const dlWin = childSnap.pending.find(
                      (w) => w.deadlineAtMs !== undefined && w.deadlineAtMs !== null
                    )
                    if (dlWin && dlWin.deadlineAtMs !== undefined && dlWin.deadlineAtMs !== null) {
                      decisions += 1
                      const dlRes = yield* triggerDeadline(
                        simSpec.childGame,
                        childSnap,
                        {
                          id: `nsim-dl-${decisions}-${childSnap.revision}`,
                          windowId: dlWin.windowId,
                          observedAtMs: dlWin.deadlineAtMs
                        },
                        childAdvanceOptions
                      )
                      childSnap = dlRes.snapshot
                      childEvents.push(...dlRes.events)
                      continue
                    }
                    const firstWin = childSnap.pending[0]!
                    return yield* new NestedSimulationError({
                      simulationId: simSpec.id,
                      message: `Nested simulation "${simSpec.id}" stalled: policy declined all choices at decision "${firstWin.specId}" with no deadline`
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

          Tick: (tickInstr) =>
            Effect.gen(function* () {
              if (!Number.isFinite(tickInstr.amount) || tickInstr.amount <= 0) {
                return yield* new InvalidFlowProgramError({
                  message: `Tick instruction "${tickInstr.id}" requires a positive finite amount`
                })
              }
              const previousVirtualTime = snapshot.virtualTime ?? 0
              const nextVirtualTime = previousVirtualTime + tickInstr.amount
              if (!Number.isFinite(nextVirtualTime)) {
                return yield* new InvalidFlowProgramError({
                  message: `Tick instruction "${tickInstr.id}" overflowed virtualTime`
                })
              }
              const inPrivateContext =
                tickInstr.visibility === "privileged" ||
                internalPrivateContextOptions.has(options) ||
                hasPrivateContextFrame(snapshot.frames)
              const nextLogicalTime = snapshot.logicalTime + 1
              const nextPrivateSteps =
                (snapshot.privateSteps ?? 0) + (inPrivateContext ? 1 : 0)
              const prevPublicBeforeTick =
                snapshot.publicVirtualTime !== undefined
                  ? (snapshot.publicVirtualTime ?? 0)
                  : previousVirtualTime
              const nextPublicVirtualTime: number | null | undefined = inPrivateContext
                ? snapshot.publicVirtualTime !== undefined
                  ? snapshot.publicVirtualTime
                  : snapshot.virtualTime !== undefined
                    ? snapshot.virtualTime
                    : null
                : snapshot.publicVirtualTime !== undefined
                  ? prevPublicBeforeTick + tickInstr.amount
                  : undefined
              snapshot = {
                ...snapshot,
                frames: snapshot.frames.slice(0, -1),
                revision: snapshot.revision + 1,
                logicalTime: nextLogicalTime,
                virtualTime: nextVirtualTime,
                ...(nextPublicVirtualTime !== undefined
                  ? { publicVirtualTime: nextPublicVirtualTime }
                  : {}),
                ...(nextPrivateSteps > 0 ? { privateSteps: nextPrivateSteps } : {})
              }
              // Project public tick event clock values when prior private ticks created a clock offset (S14)
              const tickVisibility = inPrivateContext
                ? EventVisibility.privileged()
                : nextPublicVirtualTime !== undefined
                  ? EventVisibility.privileged({
                      instructionId: tickInstr.id,
                      amount: tickInstr.amount,
                      previousVirtualTime: prevPublicBeforeTick,
                      virtualTime: nextPublicVirtualTime
                    })
                  : undefined
              pushEvents(
                [
                  {
                    type: "VirtualTimeAdvanced",
                    payload: {
                      instructionId: tickInstr.id,
                      amount: tickInstr.amount,
                      previousVirtualTime,
                      virtualTime: nextVirtualTime
                    },
                    ...(tickVisibility ? { visibility: tickVisibility } : {})
                  }
                ],
                nextLogicalTime
              )
              return "continue" as const
            }),

          Interrupt: (intInstr) =>
            Effect.gen(function* () {
              const parentFrames = snapshot.frames.slice(0, -1)
              if (topFrame.cursor === 0) {
                if (intInstr.predicateId !== null) {
                  const guard = game.predicates[intInstr.predicateId]
                  if (!guard) {
                    return yield* new InvalidFlowProgramError({
                      message: `Missing interrupt guard predicate "${intInstr.predicateId}"`
                    })
                  }
                  if (!guard.evaluate(snapshot.world)) {
                    snapshot = {
                      ...snapshot,
                      frames: [
                        ...parentFrames,
                        { instructionId: intInstr.body, cursor: 0, locals: null }
                      ]
                    }
                    return "continue" as const
                  }
                }
                const spec = game.decisions[intInstr.specId]
                if (!spec) {
                  return yield* new InvalidFlowProgramError({
                    message: `Missing interrupt decision spec "${intInstr.specId}"`
                  })
                }
                const opened = yield* openDecisionWindow(
                  snapshot,
                  intInstr.id,
                  spec,
                  [...parentFrames, { ...topFrame, cursor: 1 }]
                )
                snapshot = opened.snapshot
                pushEvents([opened.event], snapshot.logicalTime)
                return "stop" as const
              }

              if (topFrame.cursor === 2) {
                const cancelPred = game.predicates[intInstr.cancelledPredicateId]
                if (!cancelPred) {
                  return yield* new InvalidFlowProgramError({
                    message: `Missing interrupt cancelled predicate "${intInstr.cancelledPredicateId}"`
                  })
                }
                const spec = game.decisions[intInstr.specId]
                const isPrivateInterrupt =
                  spec?.visibility === "private" ||
                  internalPrivateContextOptions.has(options) ||
                  hasPrivateContextFrame(snapshot.frames)
                const cancelled = cancelPred.evaluate(snapshot.world)
                const targetId = cancelled ? intInstr.onCancel : intInstr.body
                const nextLogicalTime = snapshot.logicalTime + 1
                const nextPrivateSteps =
                  (snapshot.privateSteps ?? 0) + (isPrivateInterrupt ? 1 : 0)
                const nextFrames: readonly Frame[] =
                  targetId !== null
                    ? isPrivateInterrupt
                      ? [
                          ...parentFrames,
                          {
                            ...topFrame,
                            cursor: 3,
                            locals: { privateContext: true }
                          },
                          { instructionId: targetId, cursor: 0, locals: null }
                        ]
                      : [
                          ...parentFrames,
                          { instructionId: targetId, cursor: 0, locals: null }
                        ]
                    : parentFrames
                snapshot = {
                  ...snapshot,
                  frames: nextFrames,
                  revision: snapshot.revision + 1,
                  logicalTime: nextLogicalTime,
                  ...(nextPrivateSteps > 0 ? { privateSteps: nextPrivateSteps } : {})
                }
                pushEvents(
                  [
                    {
                      type: "InterruptResolved",
                      payload: {
                        instructionId: intInstr.id,
                        specId: intInstr.specId,
                        cancelled
                      },
                      ruleId: intInstr.specId,
                      ...(isPrivateInterrupt
                        ? { visibility: EventVisibility.privileged() }
                        : {})
                    }
                  ],
                  nextLogicalTime
                )
                return "continue" as const
              }

              if (topFrame.cursor === 3) {
                snapshot = {
                  ...snapshot,
                  frames: parentFrames
                }
                return "continue" as const
              }

              return yield* new InvalidFlowProgramError({
                message: `Interrupt instruction "${intInstr.id}" reached unexpected cursor ${topFrame.cursor}`
              })
            }),

          Parallel: (parInstr) =>
            Effect.gen(function* () {
              const mergeSpec = game.merges[parInstr.mergeId]
              if (!mergeSpec) {
                return yield* new InvalidFlowProgramError({
                  message: `Missing merge policy "${parInstr.mergeId}"`
                })
              }
              const parentFrames = snapshot.frames.slice(0, -1)

              const mergeAndFinish = (locals: SerializedParallelLocals) =>
                Effect.gen(function* () {
                  const baseWorld = yield* Effect.try({
                    try: () =>
                      Schema.decodeUnknownSync(game.worldSchema)(
                        cloneStrictJson(locals.baseWorld)
                      ),
                    catch: (error) =>
                      new SnapshotDecodeError({
                        message: `Failed to decode parallel base world: ${String(error)}`
                      })
                  })

                  const branchOutcomes: ParallelBranchOutcome<S>[] = []
                  let mergedVirtualTime = maxOptionalTime(
                    snapshot.virtualTime,
                    locals.baseVirtualTime
                  )
                  const branchEncoded: Record<string, Json> = {}
                  for (const branch of locals.branches) {
                    const clonedBranchEnc = cloneStrictJson(branch.world)
                    branchEncoded[branch.branchId] = clonedBranchEnc
                    const branchWorld = yield* Effect.try({
                      try: () =>
                        Schema.decodeUnknownSync(game.worldSchema)(clonedBranchEnc),
                      catch: (error) =>
                        new SnapshotDecodeError({
                          message: `Failed to decode parallel branch "${branch.branchId}" world: ${String(error)}`
                        })
                    })
                    mergedVirtualTime = maxOptionalTime(mergedVirtualTime, branch.virtualTime)
                    // Deep-clone branch events so a custom merge policy can never mutate committed events
                    const clonedBranchEvents = cloneStrictJson(
                      branch.events as unknown as Json
                    ) as unknown as readonly GameEvent[]
                    branchOutcomes.push({
                      branchId: branch.branchId,
                      world: branchWorld,
                      events: clonedBranchEvents
                    })
                  }

                  const mergedPubClock = computeMergedPublicVirtualTime(
                    locals.baseVirtualTime,
                    locals.basePublicVirtualTime,
                    locals.branches
                  )

                  const mergeResult = mergeSpec.merge(baseWorld, branchOutcomes, {
                    baseEncoded: cloneStrictJson(locals.baseWorld),
                    branchEncoded,
                    encodeWorld: (world) =>
                      cloneStrictJson(
                        Schema.encodeSync(game.worldSchema)(world) as unknown as Json
                      )
                  })
                  if (!mergeResult.ok) {
                    return yield* new ParallelMergeConflictError({
                      instructionId: parInstr.id,
                      mergeId: parInstr.mergeId,
                      conflictingBranches: [...mergeResult.conflictingBranches],
                      reason: mergeResult.reason
                    })
                  }

                  const validatedMergedWorld = yield* Effect.try({
                    try: () => cloneWorldViaCodec(game, mergeResult.world),
                    catch: (error) =>
                      new SnapshotDecodeError({
                        message: `Merged world failed schema validation in "${mergeSpec.id}": ${String(error)}`
                      })
                  })

                  const isPrivateParallel =
                    locals.privateContext === true ||
                    internalPrivateContextOptions.has(options) ||
                    hasPrivateContextFrame(parentFrames)
                  const nextLogicalTime = snapshot.logicalTime + 1
                  const nextPrivateSteps =
                    (snapshot.privateSteps ?? 0) + (isPrivateParallel ? 1 : 0)
                  snapshot = {
                    ...snapshot,
                    world: validatedMergedWorld,
                    frames: parentFrames,
                    pending: [],
                    revision: snapshot.revision + 1,
                    logicalTime: nextLogicalTime,
                    ...(mergedVirtualTime !== undefined
                      ? { virtualTime: mergedVirtualTime }
                      : {}),
                    ...(mergedPubClock.hasPrivate
                      ? { publicVirtualTime: mergedPubClock.value ?? null }
                      : {}),
                    ...(nextPrivateSteps > 0 ? { privateSteps: nextPrivateSteps } : {})
                  }

                  const mergedEvent: DomainEventInput = {
                    type: "ParallelMerged",
                    payload: {
                      instructionId: parInstr.id,
                      mergeId: mergeSpec.id,
                      branchIds: parInstr.branches.map((b) => b.branchId)
                    },
                    ruleId: mergeSpec.id,
                    ...(mergeSpec.source ? { source: mergeSpec.source } : {}),
                    ...(isPrivateParallel
                      ? { visibility: EventVisibility.privileged() }
                      : {})
                  }
                  const customEvents = (mergeResult.events ?? []).map((e) => ({
                    ...e,
                    ...(e.ruleId ? {} : { ruleId: mergeSpec.id }),
                    ...(e.source ? {} : mergeSpec.source ? { source: mergeSpec.source } : {})
                  }))
                  pushEvents([mergedEvent, ...customEvents], nextLogicalTime)
                  return "continue" as const
                })

              if (topFrame.cursor === 0) {
                const baseWorldJson = yield* Effect.try({
                  try: () =>
                    cloneStrictJson(
                      Schema.encodeSync(game.worldSchema)(snapshot.world) as unknown as Json
                    ),
                  catch: (error) =>
                    new SnapshotDecodeError({
                      message: `Failed to encode parallel base world: ${String(error)}`
                    })
                })

                const baseVirtualTime = snapshot.virtualTime
                const basePublicVirtualTime = snapshot.publicVirtualTime
                const isPrivateParallel =
                  internalPrivateContextOptions.has(options) ||
                  hasPrivateContextFrame(parentFrames)
                let curRandom = snapshot.randomState
                let curEventSeq = snapshot.nextEventSeq
                let curWindowSeq = snapshot.nextWindowSeq
                let curRevision = snapshot.revision
                let curLogicalTime = snapshot.logicalTime
                let curPrivateSteps = snapshot.privateSteps ?? 0
                let maxVirtualTime = baseVirtualTime

                const branchStates: SerializedParallelBranch[] = []
                const branchAdvanceOpts = makeBranchAdvanceOptions(
                  budgetState,
                  isPrivateParallel
                )

                for (const b of parInstr.branches) {
                  const branchWorld = yield* Effect.try({
                    try: () =>
                      Schema.decodeUnknownSync(game.worldSchema)(
                        cloneStrictJson(baseWorldJson)
                      ),
                    catch: (error) =>
                      new SnapshotDecodeError({
                        message: `Failed to initialize parallel branch "${b.branchId}" world: ${String(error)}`
                      })
                  })

                  const branchStart: Snapshot<S> = {
                    gameId: snapshot.gameId,
                    gameVersion: snapshot.gameVersion,
                    revision: curRevision,
                    logicalTime: curLogicalTime,
                    status: "running",
                    world: branchWorld,
                    frames: [{ instructionId: b.entryId, cursor: 0, locals: null }],
                    pending: [],
                    queue: [],
                    randomState: curRandom,
                    nextEventSeq: curEventSeq,
                    ...(curWindowSeq !== undefined ? { nextWindowSeq: curWindowSeq } : {}),
                    ...(curPrivateSteps > 0 ? { privateSteps: curPrivateSteps } : {}),
                    ...(baseVirtualTime !== undefined ? { virtualTime: baseVirtualTime } : {}),
                    ...(basePublicVirtualTime !== undefined
                      ? { publicVirtualTime: basePublicVirtualTime }
                      : {})
                  }

                  const branchRes = yield* advance(game, branchStart, branchAdvanceOpts)

                  curRandom = branchRes.snapshot.randomState
                  curEventSeq = branchRes.snapshot.nextEventSeq
                  curWindowSeq = branchRes.snapshot.nextWindowSeq
                  curRevision = branchRes.snapshot.revision
                  curLogicalTime = branchRes.snapshot.logicalTime
                  curPrivateSteps = branchRes.snapshot.privateSteps ?? 0
                  maxVirtualTime = maxOptionalTime(maxVirtualTime, branchRes.snapshot.virtualTime)

                  events.push(...branchRes.events)
                  chanceRecords.push(...branchRes.chanceRecords)

                  const encodedBranchWorld = yield* Effect.try({
                    try: () =>
                      cloneStrictJson(
                        Schema.encodeSync(game.worldSchema)(
                          branchRes.snapshot.world
                        ) as unknown as Json
                      ),
                    catch: (error) =>
                      new SnapshotDecodeError({
                        message: `Failed to encode parallel branch "${b.branchId}" world: ${String(error)}`
                      })
                  })

                  branchStates.push({
                    branchId: b.branchId,
                    world: encodedBranchWorld,
                    frames: branchRes.snapshot.frames,
                    status: branchRes.snapshot.status,
                    pending: branchRes.snapshot.pending,
                    events: cloneStrictJson(
                      branchRes.events as unknown as Json
                    ) as unknown as readonly GameEvent[],
                    ...(branchRes.snapshot.virtualTime !== undefined
                      ? { virtualTime: branchRes.snapshot.virtualTime }
                      : {}),
                    ...(branchRes.snapshot.publicVirtualTime !== undefined
                      ? { publicVirtualTime: branchRes.snapshot.publicVirtualTime }
                      : {})
                  })
                }

                const locals: SerializedParallelLocals = {
                  baseWorld: baseWorldJson,
                  ...(baseVirtualTime !== undefined ? { baseVirtualTime } : {}),
                  ...(basePublicVirtualTime !== undefined
                    ? { basePublicVirtualTime }
                    : {}),
                  ...(isPrivateParallel ? { privateContext: true } : {}),
                  branches: branchStates
                }

                const allPending: DecisionWindow[] = branchStates.flatMap((bs) =>
                  bs.pending.map((w) => ({
                    ...w,
                    parallelBranchId: bs.branchId
                  }))
                )

                const mergedPubClock = computeMergedPublicVirtualTime(
                  baseVirtualTime,
                  basePublicVirtualTime,
                  branchStates
                )

                snapshot = {
                  ...snapshot,
                  revision: curRevision,
                  logicalTime: curLogicalTime,
                  randomState: curRandom,
                  nextEventSeq: curEventSeq,
                  ...(curWindowSeq !== undefined ? { nextWindowSeq: curWindowSeq } : {}),
                  ...(curPrivateSteps > 0 ? { privateSteps: curPrivateSteps } : {}),
                  ...(maxVirtualTime !== undefined ? { virtualTime: maxVirtualTime } : {}),
                  ...(mergedPubClock.hasPrivate
                    ? { publicVirtualTime: mergedPubClock.value ?? null }
                    : {})
                }

                if (allPending.length > 0) {
                  snapshot = {
                    ...snapshot,
                    status: "waiting",
                    pending: allPending,
                    frames: [
                      ...parentFrames,
                      {
                        ...topFrame,
                        cursor: 1,
                        locals: locals as unknown as Json
                      }
                    ]
                  }
                  return "stop" as const
                }

                return yield* mergeAndFinish(locals)
              }

              if (topFrame.cursor === 1) {
                const locals = yield* decodeParallelLocals(parInstr.id, topFrame.locals)
                const hasPending = locals.branches.some((b) => b.pending.length > 0)
                if (hasPending) {
                  const allPending = locals.branches.flatMap((bs) =>
                    bs.pending.map((w) => ({
                      ...w,
                      parallelBranchId: bs.branchId
                    }))
                  )
                  snapshot = {
                    ...snapshot,
                    status: "waiting",
                    pending: allPending
                  }
                  return "stop" as const
                }
                return yield* mergeAndFinish(locals)
              }

              return yield* new InvalidFlowProgramError({
                message: `Parallel instruction "${parInstr.id}" reached unexpected cursor ${topFrame.cursor}`
              })
            }),

          Decision: (decInstr) =>
            Effect.gen(function* () {
              const spec = game.decisions[decInstr.specId]
              if (!spec) {
                return yield* new InvalidFlowProgramError({
                  message: `Missing decision spec "${decInstr.specId}"`
                })
              }
              const opened = yield* openDecisionWindow(
                snapshot,
                decInstr.id,
                spec,
                snapshot.frames
              )
              snapshot = opened.snapshot
              pushEvents([opened.event], snapshot.logicalTime)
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

const routeParallelBranchWithChance = <S>(
  game: GameDefinition<S, any>,
  snapshot: Snapshot<S>,
  window: DecisionWindow,
  options: AdvanceOptions,
  executeOnBranch: (
    branchSnapshot: Snapshot<S>,
    branchOptions: AdvanceOptions
  ) => Effect.Effect<TransitionResult<S>, GameError, ChanceService>
): Effect.Effect<TransitionResult<S>, GameError, ChanceService> =>
  Effect.gen(function* () {
    const branchId = window.parallelBranchId
    if (branchId === undefined) {
      return yield* new InvalidFlowProgramError({
        message: `Expected parallelBranchId on window "${window.windowId}"`
      })
    }
    const topFrame = snapshot.frames[snapshot.frames.length - 1]
    const topInstr = topFrame
      ? game.program.instructions[topFrame.instructionId]
      : undefined
    if (!topFrame || !topInstr || topInstr._tag !== "Parallel" || topFrame.cursor !== 1) {
      return yield* new InvalidFlowProgramError({
        message: `Window "${window.windowId}" targets parallel branch "${branchId}", but active frame is not a waiting Parallel instruction`
      })
    }

    const locals = yield* decodeParallelLocals(topInstr.id, topFrame.locals)
    const branchIndex = locals.branches.findIndex(
      (b) =>
        b.branchId === branchId &&
        b.pending.some((pw) => pw.windowId === window.windowId)
    )
    if (branchIndex === -1) {
      return yield* new WindowNotFoundError({
        windowId: window.windowId,
        openWindowIds: snapshot.pending.map((w) => w.windowId)
      })
    }

    const targetBranch = locals.branches[branchIndex]!
    const branchWorld = yield* Effect.try({
      try: () =>
        Schema.decodeUnknownSync(game.worldSchema)(
          cloneStrictJson(targetBranch.world)
        ),
      catch: (error) =>
        new SnapshotDecodeError({
          message: `Failed to decode parallel branch "${branchId}" world: ${String(error)}`
        })
    })

    const branchSnapshot: Snapshot<S> = {
      gameId: snapshot.gameId,
      gameVersion: snapshot.gameVersion,
      revision: snapshot.revision,
      logicalTime: snapshot.logicalTime,
      status: targetBranch.status,
      world: branchWorld,
      frames: targetBranch.frames,
      pending: targetBranch.pending,
      queue: [],
      randomState: snapshot.randomState,
      nextEventSeq: snapshot.nextEventSeq,
      ...(snapshot.nextWindowSeq !== undefined
        ? { nextWindowSeq: snapshot.nextWindowSeq }
        : {}),
      ...(snapshot.privateSteps !== undefined
        ? { privateSteps: snapshot.privateSteps }
        : {}),
      ...(targetBranch.virtualTime !== undefined
        ? { virtualTime: targetBranch.virtualTime }
        : locals.baseVirtualTime !== undefined
          ? { virtualTime: locals.baseVirtualTime }
          : {}),
      ...(targetBranch.publicVirtualTime !== undefined
        ? { publicVirtualTime: targetBranch.publicVirtualTime }
        : locals.basePublicVirtualTime !== undefined
          ? { publicVirtualTime: locals.basePublicVirtualTime }
          : {})
    }

    // Create ONE shared ExecutionBudgetState for both the resumed branch and the parent join (S8)
    const existingBudget = internalBudgetMap.get(options)
    const requestedBudget = options.budget ?? DEFAULT_EXECUTION_BUDGET
    if (!existingBudget && !isValidStepBudget(requestedBudget)) {
      return yield* new ExecutionBudgetExceededError({
        limit: 0,
        instructionId: topFrame.instructionId
      })
    }
    const sharedBudgetState: ExecutionBudgetState =
      existingBudget ?? {
        remaining: requestedBudget,
        limit: requestedBudget,
        depth: 0
      }

    const isPrivateParallel =
      locals.privateContext === true ||
      internalPrivateContextOptions.has(options) ||
      hasPrivateContextFrame(snapshot.frames.slice(0, -1))
    const branchOptions = makeBranchAdvanceOptions(sharedBudgetState, isPrivateParallel)
    const parentAdvanceOptions: AdvanceOptions = { budget: sharedBudgetState.limit }
    internalBudgetMap.set(parentAdvanceOptions, sharedBudgetState)
    if (internalParallelBranchOptions.has(options)) {
      internalParallelBranchOptions.add(parentAdvanceOptions)
    }
    if (internalPrivateContextOptions.has(options)) {
      internalPrivateContextOptions.add(parentAdvanceOptions)
    }

    const branchResult = yield* executeOnBranch(branchSnapshot, branchOptions)

    const encodedNextBranchWorld = yield* Effect.try({
      try: () =>
        cloneStrictJson(
          Schema.encodeSync(game.worldSchema)(
            branchResult.snapshot.world
          ) as unknown as Json
        ),
      catch: (error) =>
        new SnapshotDecodeError({
          message: `Failed to encode parallel branch "${branchId}" world: ${String(error)}`
        })
    })

    const updatedBranch: SerializedParallelBranch = {
      branchId: targetBranch.branchId,
      world: encodedNextBranchWorld,
      frames: branchResult.snapshot.frames,
      status: branchResult.snapshot.status,
      pending: branchResult.snapshot.pending,
      events: [
        ...targetBranch.events,
        ...(cloneStrictJson(
          branchResult.events as unknown as Json
        ) as unknown as readonly GameEvent[])
      ],
      ...(branchResult.snapshot.virtualTime !== undefined
        ? { virtualTime: branchResult.snapshot.virtualTime }
        : {}),
      ...(branchResult.snapshot.publicVirtualTime !== undefined
        ? { publicVirtualTime: branchResult.snapshot.publicVirtualTime }
        : {})
    }

    const updatedBranches = locals.branches.map((b, idx) =>
      idx === branchIndex ? updatedBranch : b
    )
    const updatedLocals: SerializedParallelLocals = {
      baseWorld: locals.baseWorld,
      ...(locals.baseVirtualTime !== undefined
        ? { baseVirtualTime: locals.baseVirtualTime }
        : {}),
      ...(locals.basePublicVirtualTime !== undefined
        ? { basePublicVirtualTime: locals.basePublicVirtualTime }
        : {}),
      ...(locals.privateContext ? { privateContext: true } : {}),
      branches: updatedBranches
    }

    const allPending: DecisionWindow[] = updatedBranches.flatMap((bs) =>
      bs.pending.map((w) => ({
        ...w,
        parallelBranchId: bs.branchId
      }))
    )

    let maxVirtualTime = maxOptionalTime(
      snapshot.virtualTime,
      locals.baseVirtualTime
    )
    for (const bs of updatedBranches) {
      maxVirtualTime = maxOptionalTime(maxVirtualTime, bs.virtualTime)
    }
    const mergedPubClock = computeMergedPublicVirtualTime(
      locals.baseVirtualTime,
      locals.basePublicVirtualTime,
      updatedBranches
    )

    const parentFrames = [
      ...snapshot.frames.slice(0, -1),
      {
        ...topFrame,
        locals: updatedLocals as unknown as Json
      }
    ]

    const updatedParent: Snapshot<S> = {
      ...snapshot,
      frames: parentFrames,
      pending: allPending,
      status: allPending.length > 0 ? "waiting" : "running",
      revision: branchResult.snapshot.revision,
      logicalTime: branchResult.snapshot.logicalTime,
      randomState: branchResult.snapshot.randomState,
      nextEventSeq: branchResult.snapshot.nextEventSeq,
      ...(branchResult.snapshot.nextWindowSeq !== undefined
        ? { nextWindowSeq: branchResult.snapshot.nextWindowSeq }
        : {}),
      ...(branchResult.snapshot.privateSteps !== undefined
        ? { privateSteps: branchResult.snapshot.privateSteps }
        : {}),
      ...(maxVirtualTime !== undefined ? { virtualTime: maxVirtualTime } : {}),
      ...(mergedPubClock.hasPrivate
        ? { publicVirtualTime: mergedPubClock.value ?? null }
        : {})
    }

    if (allPending.length > 0) {
      return {
        snapshot: updatedParent,
        events: branchResult.events,
        chanceRecords: branchResult.chanceRecords
      }
    }

    const merged = yield* advance(game, updatedParent, parentAdvanceOptions)
    return {
      snapshot: merged.snapshot,
      events: [...branchResult.events, ...merged.events],
      chanceRecords: [...branchResult.chanceRecords, ...merged.chanceRecords]
    }
  })

const routeParallelWithdraw = <S>(
  game: GameDefinition<S, any>,
  snapshot: Snapshot<S>,
  window: DecisionWindow,
  rawInput: WithdrawInput
): Effect.Effect<TransitionResult<S>, GameError> =>
  Effect.gen(function* () {
    const branchId = window.parallelBranchId
    if (branchId === undefined) {
      return yield* new InvalidFlowProgramError({
        message: `Expected parallelBranchId on window "${window.windowId}"`
      })
    }
    const topFrame = snapshot.frames[snapshot.frames.length - 1]
    const topInstr = topFrame
      ? game.program.instructions[topFrame.instructionId]
      : undefined
    if (!topFrame || !topInstr || topInstr._tag !== "Parallel" || topFrame.cursor !== 1) {
      return yield* new InvalidFlowProgramError({
        message: `Window "${window.windowId}" targets parallel branch "${branchId}", but active frame is not a waiting Parallel instruction`
      })
    }

    const locals = yield* decodeParallelLocals(topInstr.id, topFrame.locals)
    const branchIndex = locals.branches.findIndex(
      (b) =>
        b.branchId === branchId &&
        b.pending.some((pw) => pw.windowId === window.windowId)
    )
    if (branchIndex === -1) {
      return yield* new WindowNotFoundError({
        windowId: window.windowId,
        openWindowIds: snapshot.pending.map((w) => w.windowId)
      })
    }

    const targetBranch = locals.branches[branchIndex]!
    const branchWorld = yield* Effect.try({
      try: () =>
        Schema.decodeUnknownSync(game.worldSchema)(
          cloneStrictJson(targetBranch.world)
        ),
      catch: (error) =>
        new SnapshotDecodeError({
          message: `Failed to decode parallel branch "${branchId}" world: ${String(error)}`
        })
    })

    const branchSnapshot: Snapshot<S> = {
      gameId: snapshot.gameId,
      gameVersion: snapshot.gameVersion,
      revision: snapshot.revision,
      logicalTime: snapshot.logicalTime,
      status: targetBranch.status,
      world: branchWorld,
      frames: targetBranch.frames,
      pending: targetBranch.pending,
      queue: [],
      randomState: snapshot.randomState,
      nextEventSeq: snapshot.nextEventSeq,
      ...(snapshot.nextWindowSeq !== undefined
        ? { nextWindowSeq: snapshot.nextWindowSeq }
        : {}),
      ...(snapshot.privateSteps !== undefined
        ? { privateSteps: snapshot.privateSteps }
        : {}),
      ...(targetBranch.virtualTime !== undefined
        ? { virtualTime: targetBranch.virtualTime }
        : {})
    }

    const branchResult = yield* withdrawSubmission(game, branchSnapshot, rawInput)

    // Preserve updated frames/status for nested Parallel continuations (S1)
    const updatedBranch: SerializedParallelBranch = {
      ...targetBranch,
      frames: branchResult.snapshot.frames,
      status: branchResult.snapshot.status,
      pending: branchResult.snapshot.pending,
      events: [
        ...targetBranch.events,
        ...(cloneStrictJson(
          branchResult.events as unknown as Json
        ) as unknown as readonly GameEvent[])
      ]
    }
    const updatedBranches = locals.branches.map((b, idx) =>
      idx === branchIndex ? updatedBranch : b
    )
    const updatedLocals: SerializedParallelLocals = {
      baseWorld: locals.baseWorld,
      ...(locals.baseVirtualTime !== undefined
        ? { baseVirtualTime: locals.baseVirtualTime }
        : {}),
      ...(locals.basePublicVirtualTime !== undefined
        ? { basePublicVirtualTime: locals.basePublicVirtualTime }
        : {}),
      ...(locals.privateContext ? { privateContext: true } : {}),
      branches: updatedBranches
    }

    const allPending: DecisionWindow[] = updatedBranches.flatMap((bs) =>
      bs.pending.map((w) => ({
        ...w,
        parallelBranchId: bs.branchId
      }))
    )

    const parentFrames = [
      ...snapshot.frames.slice(0, -1),
      {
        ...topFrame,
        locals: updatedLocals as unknown as Json
      }
    ]

    return {
      snapshot: {
        ...snapshot,
        frames: parentFrames,
        pending: allPending,
        revision: branchResult.snapshot.revision,
        logicalTime: branchResult.snapshot.logicalTime,
        nextEventSeq: branchResult.snapshot.nextEventSeq,
        ...(branchResult.snapshot.privateSteps !== undefined
          ? { privateSteps: branchResult.snapshot.privateSteps }
          : {})
      },
      events: branchResult.events,
      chanceRecords: []
    }
  })

const resolveWorldForWindow = <S>(
  game: GameDefinition<S, any>,
  snapshot: Snapshot<S>,
  window: DecisionWindow
): S => {
  if (window.parallelBranchId === undefined) return snapshot.world
  const topFrame = snapshot.frames[snapshot.frames.length - 1]
  if (!topFrame || topFrame.cursor !== 1) return snapshot.world
  const topInstr = game.program.instructions[topFrame.instructionId]
  if (!topInstr || topInstr._tag !== "Parallel") return snapshot.world
  try {
    const locals = Schema.decodeUnknownSync(SerializedParallelLocalsSchema)(topFrame.locals)
    const branch = locals.branches.find(
      (b) =>
        b.branchId === window.parallelBranchId &&
        b.pending.some((pw) => pw.windowId === window.windowId)
    )
    if (!branch) return snapshot.world
    const branchWorld = Schema.decodeUnknownSync(game.worldSchema)(
      cloneStrictJson(branch.world)
    )
    const innerWindow = branch.pending.find((pw) => pw.windowId === window.windowId)
    if (!innerWindow || innerWindow.parallelBranchId === undefined) {
      return branchWorld
    }
    return resolveWorldForWindow(
      game,
      {
        ...snapshot,
        world: branchWorld,
        frames: branch.frames,
        pending: branch.pending
      },
      innerWindow
    )
  } catch {
    return snapshot.world
  }
}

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
    if (window.parallelBranchId !== undefined) {
      return yield* routeParallelBranchWithChance(
        game,
        snapshot,
        window,
        options,
        (branchSnap, branchOpts) =>
          submitCommand(game, branchSnap, rawCommand, branchOpts)
      )
    }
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

      const nextFrames = yield* advanceFramesAfterWindowClose(
        game,
        snapshot.frames,
        window
      )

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
        frames: nextFrames,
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
    const nextFrames = yield* advanceFramesAfterWindowClose(
      game,
      snapshot.frames,
      window
    )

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
      frames: nextFrames,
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
    if (window.parallelBranchId !== undefined) {
      return yield* routeParallelWithdraw(game, snapshot, window, input)
    }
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
    if (window.parallelBranchId !== undefined) {
      return yield* routeParallelBranchWithChance(
        game,
        snapshot,
        window,
        options,
        (branchSnap, branchOpts) =>
          triggerDeadline(game, branchSnap, input, branchOpts)
      )
    }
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

    const nextFrames = yield* advanceFramesAfterWindowClose(
      game,
      snapshot.frames,
      window
    )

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
      frames: nextFrames,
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
      // Always deep-clone encoded snapshot so identity codecs (e.g. Schema.Json) cannot alias live worlds (S36)
      cloneStrictJson(
        Schema.encodeSync(makeSnapshotSchema(game.worldSchema))(snapshot) as unknown as Json
      ),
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

const canonicalWindowJsonEquals = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== typeof b) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!canonicalWindowJsonEquals(a[i], b[i])) return false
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
      if (!Object.hasOwn(bObj, k) || !canonicalWindowJsonEquals(aObj[k], bObj[k])) {
        return false
      }
    }
    return true
  }
  return false
}

const validateFlowIntegrity = <S>(
  game: GameDefinition<S, any>,
  world: S,
  status: Snapshot<S>["status"],
  frames: readonly Frame[],
  pending: readonly DecisionWindow[],
  virtualTime: number | undefined,
  publicVirtualTime: number | null | undefined,
  contextLabel: string
): Effect.Effect<void, SnapshotDecodeError> =>
  Effect.gen(function* () {
    if (virtualTime !== undefined && !isValidVirtualTime(virtualTime)) {
      return yield* new SnapshotDecodeError({
        message: `${contextLabel}: invalid virtualTime ${String(virtualTime)} (must be finite and >= 0)`
      })
    }
    if (
      publicVirtualTime !== undefined &&
      publicVirtualTime !== null &&
      !isValidVirtualTime(publicVirtualTime)
    ) {
      return yield* new SnapshotDecodeError({
        message: `${contextLabel}: invalid publicVirtualTime ${String(publicVirtualTime)} (must be finite and >= 0)`
      })
    }

    for (const frame of frames) {
      const instr = game.program.instructions[frame.instructionId]
      if (!instr) {
        return yield* new SnapshotDecodeError({
          message: `${contextLabel}: unknown instruction "${frame.instructionId}"`
        })
      }
      if (!Number.isSafeInteger(frame.cursor) || frame.cursor < 0) {
        return yield* new SnapshotDecodeError({
          message: `${contextLabel}: invalid frame cursor ${String(frame.cursor)} at "${frame.instructionId}"`
        })
      }
      // Enforce instruction-specific cursor bounds (S19)
      const cursorValid = Match.value(instr).pipe(
        Match.tagsExhaustive({
          Sequence: (s) => frame.cursor <= s.children.length,
          Repeat: (r) => frame.cursor <= r.count,
          Until: (u) => frame.cursor <= u.maxIterations,
          Decision: () => frame.cursor === 0,
          Interrupt: () => frame.cursor <= 3,
          Parallel: () => frame.cursor <= 1,
          Branch: () => frame.cursor === 0,
          Chance: () => frame.cursor === 0,
          Transition: () => frame.cursor === 0,
          Simulate: () => frame.cursor === 0,
          Tick: () => frame.cursor === 0,
          Complete: () => frame.cursor === 0
        })
      )
      if (!cursorValid) {
        return yield* new SnapshotDecodeError({
          message: `${contextLabel}: frame cursor ${frame.cursor} is out of bounds for ${instr._tag} instruction "${instr.id}"`
        })
      }
      if (instr._tag === "Parallel" && frame.cursor === 1) {
        const locals = yield* Effect.try({
          try: () => Schema.decodeUnknownSync(SerializedParallelLocalsSchema)(frame.locals),
          catch: (error) =>
            new SnapshotDecodeError({
              message: `${contextLabel}: invalid Parallel locals at "${instr.id}": ${String(error)}`
            })
        })
        if (
          locals.baseVirtualTime !== undefined &&
          !isValidVirtualTime(locals.baseVirtualTime)
        ) {
          return yield* new SnapshotDecodeError({
            message: `${contextLabel}: invalid Parallel baseVirtualTime at "${instr.id}"`
          })
        }
        if (
          locals.basePublicVirtualTime !== undefined &&
          locals.basePublicVirtualTime !== null &&
          !isValidVirtualTime(locals.basePublicVirtualTime)
        ) {
          return yield* new SnapshotDecodeError({
            message: `${contextLabel}: invalid Parallel basePublicVirtualTime at "${instr.id}"`
          })
        }
        yield* Effect.try({
          try: () => Schema.decodeUnknownSync(game.worldSchema)(locals.baseWorld),
          catch: (error) =>
            new SnapshotDecodeError({
              message: `${contextLabel}: invalid Parallel baseWorld at "${instr.id}": ${String(error)}`
            })
        })

        const expectedBranchIds = instr.branches.map((b) => b.branchId)
        if (
          locals.branches.length !== expectedBranchIds.length ||
          locals.branches.some((b, idx) => b.branchId !== expectedBranchIds[idx])
        ) {
          return yield* new SnapshotDecodeError({
            message: `${contextLabel}: Parallel locals branches at "${instr.id}" do not match compiled branches [${expectedBranchIds.join(", ")}]`
          })
        }

        for (const branch of locals.branches) {
          const decodedBranchWorld = yield* Effect.try({
            try: () => Schema.decodeUnknownSync(game.worldSchema)(branch.world),
            catch: (error) =>
              new SnapshotDecodeError({
                message: `${contextLabel}: invalid world in branch "${branch.branchId}": ${String(error)}`
              })
          })
          yield* validateFlowIntegrity(
            game,
            decodedBranchWorld,
            branch.status,
            branch.frames,
            branch.pending,
            branch.virtualTime,
            branch.publicVirtualTime,
            `${contextLabel}/branch:${branch.branchId}`
          )
        }
      }
    }

    if (status === "waiting") {
      if (pending.length === 0) {
        return yield* new SnapshotDecodeError({
          message: `${contextLabel}: waiting state must have at least one pending window`
        })
      }
      const topFrame = frames[frames.length - 1]
      const topInstr = topFrame
        ? game.program.instructions[topFrame.instructionId]
        : undefined
      if (!topFrame || !topInstr) {
        return yield* new SnapshotDecodeError({
          message: `${contextLabel}: waiting state has no valid active frame`
        })
      }
      if (topInstr._tag === "Parallel" && topFrame.cursor === 1) {
        const locals = Schema.decodeUnknownSync(SerializedParallelLocalsSchema)(
          topFrame.locals
        )
        const expectedWindows: DecisionWindow[] = locals.branches.flatMap((bs) =>
          bs.pending.map((w) => ({
            ...w,
            parallelBranchId: bs.branchId
          }))
        )
        if (
          pending.length !== expectedWindows.length ||
          pending.some((w, idx) => !canonicalWindowJsonEquals(w, expectedWindows[idx]))
        ) {
          return yield* new SnapshotDecodeError({
            message: `${contextLabel}: pending windows do not exactly match active Parallel branch windows`
          })
        }
      } else if (
        topInstr._tag === "Decision" ||
        (topInstr._tag === "Interrupt" && topFrame.cursor === 1)
      ) {
        const expectedSpec = game.decisions[topInstr.specId]
        if (!expectedSpec) {
          return yield* new SnapshotDecodeError({
            message: `${contextLabel}: active instruction "${topInstr.id}" references missing decision spec "${topInstr.specId}"`
          })
        }
        if (pending.length !== 1) {
          return yield* new SnapshotDecodeError({
            message: `${contextLabel}: non-parallel waiting instruction "${topInstr.id}" must have exactly 1 pending window, got ${pending.length}`
          })
        }
        const w = pending[0]!
        if (
          w.instructionId !== topFrame.instructionId ||
          w.parallelBranchId !== undefined ||
          w.specId !== topInstr.specId
        ) {
          return yield* new SnapshotDecodeError({
            message: `${contextLabel}: pending window "${w.windowId}" (spec="${w.specId}") does not match active instruction "${topFrame.instructionId}" (spec="${topInstr.specId}")`
          })
        }

        // Verify pending window metadata matches the DecisionSpec evaluated on `world` (S27)
        const expectedParticipants = yield* Effect.try({
          try: () => expectedSpec.participants(world),
          catch: (error) =>
            new SnapshotDecodeError({
              message: `${contextLabel}: failed to evaluate participants for "${expectedSpec.id}": ${String(error)}`
            })
        })
        if (
          expectedParticipants.length === 0 ||
          w.participants.length !== expectedParticipants.length ||
          w.participants.some((p, idx) => p !== expectedParticipants[idx]) ||
          new Set(w.participants).size !== w.participants.length
        ) {
          return yield* new SnapshotDecodeError({
            message: `${contextLabel}: pending window "${w.windowId}" participants [${w.participants.join(", ")}] do not match expected [${expectedParticipants.join(", ")}]`
          })
        }
        if (
          w.allowedActions.length !== expectedSpec.actions.length ||
          w.allowedActions.some(
            (a, idx) => a !== expectedSpec.actions[idx] || !Object.hasOwn(game.actions, a)
          )
        ) {
          return yield* new SnapshotDecodeError({
            message: `${contextLabel}: pending window "${w.windowId}" allowedActions do not match spec "${expectedSpec.id}"`
          })
        }
        const expectedMode = expectedSpec.mode ?? "single"
        const expectedVisibility = expectedSpec.visibility ?? "public"
        const expectedRevisionPolicy = expectedSpec.revisionPolicy ?? "locked"
        const expectedDeadline = expectedSpec.deadlineAtMs
          ? yield* Effect.try({
              try: () => expectedSpec.deadlineAtMs!(world),
              catch: (error) =>
                new SnapshotDecodeError({
                  message: `${contextLabel}: failed to evaluate deadlineAtMs for "${expectedSpec.id}": ${String(error)}`
                })
            })
          : null
        const expectedExtended =
          expectedMode !== "single" ||
          expectedVisibility !== "public" ||
          expectedRevisionPolicy !== "locked" ||
          expectedDeadline !== null

        // Enforce complete extended window metadata so private/simultaneous windows cannot
        // degrade into public windows by omitting visibility/mode/revisionPolicy (S35).
        if (expectedExtended) {
          if (
            w.mode !== expectedMode ||
            w.visibility !== expectedVisibility ||
            w.revisionPolicy !== expectedRevisionPolicy ||
            w.submissions === undefined ||
            w.nextSubmissionOrder === undefined ||
            !Number.isSafeInteger(w.nextSubmissionOrder) ||
            w.nextSubmissionOrder < 1
          ) {
            return yield* new SnapshotDecodeError({
              message: `${contextLabel}: extended pending window "${w.windowId}" is missing or has mismatched required metadata (mode/visibility/revisionPolicy/submissions)`
            })
          }
        } else {
          if (
            (w.mode !== undefined && w.mode !== "single") ||
            (w.visibility !== undefined && w.visibility !== "public") ||
            (w.revisionPolicy !== undefined && w.revisionPolicy !== "locked")
          ) {
            return yield* new SnapshotDecodeError({
              message: `${contextLabel}: pending window "${w.windowId}" metadata does not match spec "${expectedSpec.id}"`
            })
          }
        }

        if (
          w.deadlineAtMs !== undefined &&
          w.deadlineAtMs !== null &&
          !Number.isSafeInteger(w.deadlineAtMs)
        ) {
          return yield* new SnapshotDecodeError({
            message: `${contextLabel}: pending window "${w.windowId}" has non-integer deadlineAtMs`
          })
        }
        if ((w.deadlineAtMs ?? null) !== expectedDeadline) {
          return yield* new SnapshotDecodeError({
            message: `${contextLabel}: pending window "${w.windowId}" deadlineAtMs (${String(w.deadlineAtMs ?? null)}) does not match expected (${String(expectedDeadline)})`
          })
        }
        if (w.submissions !== undefined) {
          const submissionEntries = Object.entries(w.submissions)
          for (const [pid, sub] of submissionEntries) {
            if (
              !w.participants.includes(pid) ||
              sub.playerId !== pid ||
              !expectedSpec.actions.includes(sub.actionId) ||
              !Number.isSafeInteger(sub.order) ||
              sub.order < 1 ||
              (w.nextSubmissionOrder !== undefined && sub.order >= w.nextSubmissionOrder)
            ) {
              return yield* new SnapshotDecodeError({
                message: `${contextLabel}: pending window "${w.windowId}" contains invalid recorded submission for "${pid}"`
              })
            }
            // Validate every recorded submission payload against its action codec & validators (S35)
            yield* validateAndDecodeAction(
              game,
              world,
              pid,
              sub.actionId,
              sub.payload
            ).pipe(
              Effect.mapError((err) =>
                new SnapshotDecodeError({
                  message: `${contextLabel}: pending window "${w.windowId}" recorded submission for "${pid}" failed validation (${err._tag}): ${"message" in err ? String(err.message) : String(err)}`
                })
              )
            )
          }
          if (expectedMode === "simultaneous") {
            const completion = expectedSpec.completion ?? { _tag: "All" as const }
            if (
              isCompletionSatisfied(
                completion,
                submissionEntries.length,
                w.participants.length
              )
            ) {
              return yield* new SnapshotDecodeError({
                message: `${contextLabel}: waiting simultaneous window "${w.windowId}" already satisfies completion policy`
              })
            }
          } else if (submissionEntries.length > 0) {
            return yield* new SnapshotDecodeError({
              message: `${contextLabel}: non-simultaneous waiting window "${w.windowId}" cannot hold prior submissions`
            })
          }
        }
      } else {
        return yield* new SnapshotDecodeError({
          message: `${contextLabel}: waiting state cannot pause on instruction "${topInstr._tag}" (cursor=${topFrame.cursor})`
        })
      }
    } else if (status === "finished") {
      if (pending.length > 0 || frames.length > 0) {
        return yield* new SnapshotDecodeError({
          message: `${contextLabel}: finished snapshot must have empty frames and pending windows`
        })
      }
    } else if (status === "running") {
      if (pending.length > 0) {
        return yield* new SnapshotDecodeError({
          message: `${contextLabel}: running snapshot cannot have pending windows`
        })
      }
    }
  })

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
        : yield* Effect.try({
            try: () => cloneStrictJson(input),
            catch: (error) =>
              new SnapshotDecodeError({
                message: `Invalid JSON snapshot: ${String(error)}`
              })
          })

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

    if (
      decoded.revision < 0 ||
      decoded.logicalTime < 0 ||
      decoded.nextEventSeq < 1 ||
      (decoded.nextWindowSeq !== undefined && decoded.nextWindowSeq < 1) ||
      (decoded.privateSteps !== undefined && decoded.privateSteps < 0)
    ) {
      return yield* new SnapshotDecodeError({
        message: "Snapshot contains invalid negative or out-of-range clock counters"
      })
    }

    yield* validateFlowIntegrity(
      game,
      decoded.world,
      decoded.status,
      decoded.frames,
      decoded.pending,
      decoded.virtualTime,
      decoded.publicVirtualTime,
      "snapshot"
    )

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
    const clonedEntries = yield* Effect.try({
      try: () =>
        cloneStrictJson(log.entries as unknown as Json) as unknown as ReplayLog["entries"],
      catch: (error) =>
        new SnapshotDecodeError({
          message: `Invalid replay log entries: ${String(error)}`
        })
    })
    const stepBudgets = log.stepBudgets ?? {}

    const chanceRecords = clonedEntries
      .filter((e): e is Extract<typeof e, { readonly _tag: "Chance" }> => e._tag === "Chance")
      .map((e) => e.record)

    const replayLayer = ChanceService.replay(chanceRecords)

    return yield* Effect.gen(function* () {
      const effectiveInitialBudget = options.budget ?? log.initialBudget
      const initResult: TransitionResult<S> = log.advanceInitial
        ? yield* advance(game, initialSnapshot, {
            ...(effectiveInitialBudget !== undefined
              ? { budget: effectiveInitialBudget }
              : {})
          })
        : {
            snapshot: initialSnapshot,
            events: [],
            chanceRecords: []
          }

      let currentSnapshot = initResult.snapshot
      const allEvents: GameEvent[] = [
        ...(log.baselineEvents
          ? (cloneStrictJson(log.baselineEvents as unknown as Json) as unknown as readonly GameEvent[])
          : []),
        ...initResult.events
      ]
      const allChance: ChanceRecord[] = [...initResult.chanceRecords]

      // Verify causal entry alignment step-by-step
      let entryCursor = 0
      for (const rec of initResult.chanceRecords) {
        const expected = clonedEntries[entryCursor]
        if (!expected || expected._tag !== "Chance") {
          return yield* new ReplayMismatchError({
            step: entryCursor,
            message: `Expected Chance entry for "${rec.instructionId}" during init`
          })
        }
        entryCursor++
      }

      while (entryCursor < clonedEntries.length) {
        const entry = clonedEntries[entryCursor]!
        if (entry._tag === "Chance") {
          return yield* new ReplayMismatchError({
            step: entryCursor,
            message: `Unexpected unconsumed Chance entry at replay step ${entryCursor}`
          })
        }
        entryCursor++

        const stepResult = yield* Match.value(entry).pipe(
          Match.tagsExhaustive({
            Command: (e) => {
              const key = `Command:${JSON.stringify(e.command.playerId)}:${e.command.id}`
              const stepBudget =
                options.budget ??
                (Object.hasOwn(stepBudgets, key) ? stepBudgets[key] : undefined)
              return submitCommand(game, currentSnapshot, e.command, {
                ...(stepBudget !== undefined ? { budget: stepBudget } : {})
              })
            },
            Deadline: (e) => {
              const key = `Deadline:${e.deadline.id}`
              const stepBudget =
                options.budget ??
                (Object.hasOwn(stepBudgets, key) ? stepBudgets[key] : undefined)
              return triggerDeadline(game, currentSnapshot, e.deadline, {
                ...(stepBudget !== undefined ? { budget: stepBudget } : {})
              })
            },
            Withdraw: (e) =>
              withdrawSubmission(game, currentSnapshot, e.withdraw)
          })
        )
        currentSnapshot = stepResult.snapshot
        allEvents.push(...stepResult.events)
        allChance.push(...stepResult.chanceRecords)

        for (const rec of stepResult.chanceRecords) {
          const expected = clonedEntries[entryCursor]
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
    const windowWorld = resolveWorldForWindow(game, snapshot, window)
    for (const actionId of window.allowedActions) {
      const action = game.actions[actionId]
      if (!action) continue
      const discovery = discoverLegalPayloads(
        action,
        windowWorld,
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
    const windowWorld = resolveWorldForWindow(game, snapshot, window)
    if (action.isAvailable && !action.isAvailable(windowWorld, playerId)) {
      return yield* new IllegalActionError({
        actionId,
        playerId,
        reason: `Action "${actionId}" is not currently available`
      })
    }
    const queryResult = querySelectionStep(action, windowWorld, playerId, partial)
    if (queryResult.invalidReason !== undefined) {
      return yield* new IllegalActionError({
        actionId,
        playerId,
        reason: queryResult.invalidReason
      })
    }
    return queryResult
  })
