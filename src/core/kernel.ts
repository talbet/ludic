import { Effect, Match, Schema } from "effect"
import {
  discoverLegalPayloads,
  getActionJsonCodec,
  querySelectionStep,
  validateSelectionPath,
  type DiscoveredPayload,
  type SelectionQueryResult
} from "../actions/index.js"
import { ChanceService, createPrngState } from "../probability/index.js"
import type { GameDefinition } from "./definition.js"
import {
  ActionNotAllowedError,
  ActionNotFoundError,
  ActionSchemaError,
  ExecutionBudgetExceededError,
  GameAlreadyFinishedError,
  IllegalActionError,
  InvalidFlowProgramError,
  ReplayMismatchError,
  SnapshotDecodeError,
  SnapshotVersionMismatchError,
  UnauthorizedParticipantError,
  WindowNotFoundError,
  type GameError
} from "./errors.js"
import {
  EventVisibility,
  makeSnapshotSchema,
  type ChanceRecord,
  type Command,
  type DecisionWindow,
  type DomainEventInput,
  type Frame,
  type GameEvent,
  type Json,
  type ReplayLog,
  type Snapshot,
  type TransitionResult
} from "./types.js"

export const DEFAULT_EXECUTION_BUDGET = 10_000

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
      // Validate initial world round-trip through schema at creation boundary
      const encodeWorld = Schema.encodeSync(game.worldSchema)
      const decodeWorld = Schema.decodeUnknownSync(game.worldSchema)
      const validatedWorld = decodeWorld(encodeWorld(world))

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
        nextEventSeq: 1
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

    let steps = 0
    while (steps < budget) {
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

      steps++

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
              const result = trans.apply(snapshot.world, transInstr.args)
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
              const nextLogicalTime = snapshot.logicalTime + 1
              const nextRevision = snapshot.revision + 1
              const window: DecisionWindow = {
                windowId: `win-${nextLogicalTime}-${decInstr.id}`,
                specId: spec.id,
                instructionId: decInstr.id,
                participants: [...participants],
                allowedActions: [...spec.actions],
                openedAtRevision: nextRevision,
                logicalTime: nextLogicalTime
              }
              snapshot = {
                ...snapshot,
                status: "waiting",
                pending: [window],
                revision: nextRevision,
                logicalTime: nextLogicalTime
              }
              pushEvents(
                [
                  {
                    type: "DecisionOpened",
                    payload: {
                      windowId: window.windowId,
                      specId: window.specId,
                      participants: window.participants,
                      allowedActions: window.allowedActions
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

export const submitCommand = <S>(
  game: GameDefinition<S, any>,
  snapshot: Snapshot<S>,
  command: Command,
  options: AdvanceOptions = {}
): Effect.Effect<TransitionResult<S>, GameError, ChanceService> =>
  Effect.gen(function* () {
    yield* assertSnapshotCompatible(game, snapshot)

    if (snapshot.status === "finished") {
      return yield* new GameAlreadyFinishedError({ gameId: game.id })
    }

    const windowIndex = snapshot.pending.findIndex(
      (w) => w.windowId === command.windowId
    )
    if (windowIndex === -1) {
      return yield* new WindowNotFoundError({
        windowId: command.windowId,
        openWindowIds: snapshot.pending.map((w) => w.windowId)
      })
    }

    const window = snapshot.pending[windowIndex]!
    if (!window.participants.includes(command.playerId)) {
      return yield* new UnauthorizedParticipantError({
        playerId: command.playerId,
        windowId: window.windowId,
        allowedParticipants: window.participants
      })
    }

    if (!window.allowedActions.includes(command.actionId)) {
      return yield* new ActionNotAllowedError({
        actionId: command.actionId,
        windowId: window.windowId,
        allowedActions: window.allowedActions
      })
    }

    const action = game.actions[command.actionId]
    if (!action) {
      return yield* new ActionNotFoundError({ actionId: command.actionId })
    }

    if (action.isAvailable && !action.isAvailable(snapshot.world, command.playerId)) {
      return yield* new IllegalActionError({
        actionId: action.id,
        playerId: command.playerId,
        reason: `Action "${action.id}" is not currently available`
      })
    }

    const actionCodec = getActionJsonCodec(action)
    const decodedPayload = yield* Effect.try({
      try: () => Schema.decodeUnknownSync(actionCodec)(command.payload),
      catch: (error) =>
        new ActionSchemaError({
          actionId: action.id,
          message: String(error)
        })
    })

    if (action.selections && action.selections.length > 0) {
      if (
        command.payload === null ||
        typeof command.payload !== "object" ||
        Array.isArray(command.payload)
      ) {
        return yield* new IllegalActionError({
          actionId: action.id,
          playerId: command.playerId,
          reason: `Action "${action.id}" requires an object payload matching its selections`
        })
      }
      const selectionVerdict = validateSelectionPath(
        action,
        snapshot.world,
        command.playerId,
        command.payload as Readonly<Record<string, Json>>,
        true
      )
      if (!selectionVerdict.ok) {
        return yield* new IllegalActionError({
          actionId: action.id,
          playerId: command.playerId,
          reason: selectionVerdict.reason
        })
      }
    }

    if (action.validate) {
      const verdict = action.validate(snapshot.world, command.playerId, decodedPayload)
      if (!verdict.ok) {
        return yield* new IllegalActionError({
          actionId: action.id,
          playerId: command.playerId,
          reason: verdict.reason
        })
      }
    }

    const applied = action.apply(snapshot.world, command.playerId, decodedPayload)

    // Pop the active Decision frame that opened this window
    const topFrame = snapshot.frames[snapshot.frames.length - 1]
    if (!topFrame || topFrame.instructionId !== window.instructionId) {
      return yield* new InvalidFlowProgramError({
        message: `Active stack frame does not match decision window instruction "${window.instructionId}"`
      })
    }

    const nextLogicalTime = snapshot.logicalTime + 1
    const nextRevision = snapshot.revision + 1
    let nextSeq = snapshot.nextEventSeq

    const submissionEvents: GameEvent[] = [
      buildEvent(nextSeq++, nextLogicalTime, {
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
        ...(game.information?.hasHiddenState
          ? { visibility: EventVisibility.players([command.playerId]) }
          : {})
      })
    ]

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
        if (entry._tag !== "Command") {
          return yield* new ReplayMismatchError({
            step: entryCursor,
            message: `Unexpected unconsumed Chance entry at replay step ${entryCursor}`
          })
        }
        entryCursor++

        const stepResult = yield* submitCommand(
          game,
          currentSnapshot,
          entry.command,
          options
        )
        currentSnapshot = stepResult.snapshot
        allEvents.push(...stepResult.events)
        allChance.push(...stepResult.chanceRecords)

        for (const rec of stepResult.chanceRecords) {
          const expected = log.entries[entryCursor]
          if (!expected || expected._tag !== "Chance") {
            return yield* new ReplayMismatchError({
              step: entryCursor,
              message: `Expected Chance entry for "${rec.instructionId}" after command "${entry.command.id}"`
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
