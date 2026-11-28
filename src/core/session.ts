import { Effect, PubSub, Ref, Semaphore, Stream } from "effect"
import type { ChanceService } from "../probability/index.js"
import type { GameDefinition } from "./definition.js"
import {
  ActionSchemaError,
  StaleRevisionError,
  type GameError,
  type SnapshotDecodeError,
  type SnapshotVersionMismatchError
} from "./errors.js"
import {
  advance,
  cloneStrictJson,
  createInitialSnapshot,
  deserializeSnapshot,
  encodeSnapshot,
  serializeSnapshot,
  submitCommand,
  triggerDeadline,
  withdrawSubmission,
  type AdvanceOptions,
  type InitOptions
} from "./kernel.js"
import type {
  Command,
  DeadlineInput,
  GameEvent,
  Json,
  ReplayEntry,
  ReplayLog,
  Snapshot,
  TransitionResult,
  Viewer,
  WithdrawInput
} from "./types.js"

export interface SessionRevisionCheck {
  readonly viewer: Viewer
  readonly revision: number
}

export interface SessionMutationOptions extends AdvanceOptions {
  readonly expectedViewerRevision?: SessionRevisionCheck
  /**
   * When true for `triggerDeadline`, idempotency deduplication matches by `windowId`
   * rather than exact server-clock `observedAtMs`, so retries after the server clock
   * advances deduplicate cleanly while mismatched `windowId` still fails (S4).
   */
  readonly serverDerivedClock?: boolean
}

export const matchesStoredDeadlineAck = (
  storedFingerprint: string,
  expectedFingerprint: string,
  windowId: string,
  serverDerivedClock?: boolean
): boolean => {
  if (storedFingerprint === expectedFingerprint) return true
  if (!serverDerivedClock) return false
  try {
    const parsed = JSON.parse(storedFingerprint) as Record<string, unknown>
    return parsed["kind"] === "Deadline" && parsed["windowId"] === windowId
  } catch {
    return false
  }
}

export interface RestoreSnapshotOptions {
  readonly events?: readonly GameEvent[]
}

export const assertExpectedViewerRevision = <S>(
  snapshot: Snapshot<S>,
  check: SessionRevisionCheck | undefined,
  actionId: string
): Effect.Effect<void, ActionSchemaError | StaleRevisionError> =>
  Effect.suspend((): Effect.Effect<void, ActionSchemaError | StaleRevisionError> => {
    if (!check) return Effect.void
    if (!Number.isSafeInteger(check.revision) || check.revision < 0) {
      return Effect.fail(
        new ActionSchemaError({
          actionId,
          message: "expectedRevision must be a non-negative integer"
        })
      )
    }
    const visibleRevision =
      check.viewer._tag === "Privileged"
        ? snapshot.revision
        : Math.max(0, snapshot.revision - (snapshot.privateSteps ?? 0))
    if (visibleRevision !== check.revision) {
      return Effect.fail(
        new StaleRevisionError({
          expectedRevision: check.revision,
          actualRevision: visibleRevision
        })
      )
    }
    return Effect.void
  })

export interface CommandAcknowledgement<S> {
  readonly commandId: string
  readonly deduplicated: boolean
  readonly result: TransitionResult<S>
}

interface RecordedAck<S> {
  readonly requestFingerprint: string
  readonly result: TransitionResult<S>
}

let nextTimelineCounter = 0

export const generateTimelineId = (): string => {
  nextTimelineCounter += 1
  return `tl-${Date.now()}-${nextTimelineCounter}-${Math.random().toString(36).slice(2, 10)}`
}

interface SessionState<S> {
  readonly timelineId: string
  readonly snapshot: Snapshot<S>
  readonly events: readonly GameEvent[]
  readonly baselineEvents: readonly GameEvent[]
  readonly initialSnapshot: Json
  readonly advanceInitial: boolean
  readonly initialBudget?: number
  readonly stepBudgets: Readonly<Record<string, number>>
  readonly replayEntries: readonly ReplayEntry[]
  readonly acknowledgements: Readonly<Record<string, RecordedAck<S>>>
}

const canonicalJsonString = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJsonString).join(",")}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonString(obj[k])}`).join(",")}}`
}

export const commandAckKey = (playerId: string, commandId: string): string =>
  `Command:${JSON.stringify(playerId)}:${commandId}`

export const withdrawAckKey = (playerId: string, withdrawId: string): string =>
  `Withdraw:${JSON.stringify(playerId)}:${withdrawId}`

export const deadlineAckKey = (deadlineId: string): string =>
  `Deadline:${deadlineId}`

export const commandRequestFingerprint = (command: Command): string =>
  canonicalJsonString({
    kind: "Command",
    windowId: command.windowId,
    playerId: command.playerId,
    actionId: command.actionId,
    payload: command.payload
  })

export const withdrawRequestFingerprint = (input: WithdrawInput): string =>
  canonicalJsonString({
    kind: "Withdraw",
    windowId: input.windowId,
    playerId: input.playerId
  })

export const deadlineRequestFingerprint = (input: DeadlineInput): string =>
  canonicalJsonString({
    kind: "Deadline",
    windowId: input.windowId,
    observedAtMs: input.observedAtMs
  })

export interface GameSession<S, Obs = S> {
  readonly game: GameDefinition<S, Obs>
  readonly getSnapshot: () => Effect.Effect<Snapshot<S>>
  readonly getEvents: () => Effect.Effect<readonly GameEvent[]>
  readonly getCommittedState?: () => Effect.Effect<{
    readonly timelineId: string
    readonly snapshot: Snapshot<S>
    readonly events: readonly GameEvent[]
  }>
  readonly getReplayLog: () => Effect.Effect<ReplayLog>
  readonly submit: (
    command: Command,
    options?: SessionMutationOptions
  ) => Effect.Effect<CommandAcknowledgement<S>, GameError, ChanceService>
  readonly triggerDeadline: (
    input: DeadlineInput,
    options?: SessionMutationOptions
  ) => Effect.Effect<CommandAcknowledgement<S>, GameError, ChanceService>
  readonly withdraw: (
    input: WithdrawInput,
    options?: { readonly expectedViewerRevision?: SessionRevisionCheck }
  ) => Effect.Effect<CommandAcknowledgement<S>, GameError>
  readonly exportSnapshot: () => Effect.Effect<string, SnapshotDecodeError>
  readonly restoreSnapshot: (
    serialized: string | Json,
    options?: RestoreSnapshotOptions
  ) => Effect.Effect<Snapshot<S>, SnapshotDecodeError | SnapshotVersionMismatchError>
  readonly onTimelineRestored?: (
    listener: (timelineId: string) => unknown
  ) => () => void
  readonly peekAcknowledgement?: (
    ackKey: string
  ) => Effect.Effect<string | null>
  readonly eventStream: () => Stream.Stream<GameEvent>
}

export const createSession = <S, Obs = S>(
  game: GameDefinition<S, Obs>,
  options: InitOptions<S> = {}
): Effect.Effect<GameSession<S, Obs>, GameError, ChanceService> =>
  Effect.gen(function* () {
    const rawInitial = yield* createInitialSnapshot(game, options)
    const encodedInitialSnapshot = yield* encodeSnapshot(game, rawInitial)
    const initResult = yield* advance(game, rawInitial, {
      ...(options.budget !== undefined ? { budget: options.budget } : {})
    })

    const initialReplayEntries: ReplayEntry[] = initResult.chanceRecords.map(
      (record) => ({ _tag: "Chance" as const, record })
    )

    const stateRef = yield* Ref.make<SessionState<S>>({
      timelineId: generateTimelineId(),
      snapshot: initResult.snapshot,
      events: initResult.events,
      baselineEvents: [],
      initialSnapshot: encodedInitialSnapshot,
      advanceInitial: true,
      ...(options.budget !== undefined ? { initialBudget: options.budget } : {}),
      stepBudgets: {},
      replayEntries: initialReplayEntries,
      acknowledgements: {}
    })

    // Authoritative mutex ensures concurrent command submissions execute atomically
    const mutex = Semaphore.makeUnsafe(1)
    // PubSub distributes already-committed events; never decides rules ordering.
    const pubsub = yield* PubSub.unbounded<GameEvent>()
    const restoreListeners = new Set<(timelineId: string) => unknown>()

    const getSnapshot = () => Ref.get(stateRef).pipe(Effect.map((s) => s.snapshot))
    const getEvents = () => Ref.get(stateRef).pipe(Effect.map((s) => s.events))
    const getCommittedState = () =>
      Ref.get(stateRef).pipe(
        Effect.map((s) => ({
          timelineId: s.timelineId,
          snapshot: s.snapshot,
          events: s.events
        }))
      )
    const getReplayLog = () =>
      Ref.get(stateRef).pipe(
        Effect.map((s): ReplayLog => {
          const log: ReplayLog = {
            gameId: game.id,
            gameVersion: game.version,
            initialSnapshot: s.initialSnapshot,
            advanceInitial: s.advanceInitial,
            ...(s.baselineEvents.length > 0 ? { baselineEvents: s.baselineEvents } : {}),
            ...(s.initialBudget !== undefined ? { initialBudget: s.initialBudget } : {}),
            ...(Object.keys(s.stepBudgets).length > 0
              ? { stepBudgets: s.stepBudgets }
              : {}),
            entries: s.replayEntries
          }
          // Return an isolated clone so external mutation or replayGame cannot corrupt live baseline (S36)
          return cloneStrictJson(log as unknown as Json) as unknown as ReplayLog
        })
      )

    const submit = (
      rawCommand: Command,
      advanceOptions?: SessionMutationOptions
    ): Effect.Effect<CommandAcknowledgement<S>, GameError, ChanceService> =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef)

          const clonedPayload = yield* Effect.try({
            try: () => cloneStrictJson(rawCommand.payload),
            catch: (error) =>
              new ActionSchemaError({
                actionId: rawCommand.actionId,
                message: `Payload must be valid JSON: ${String(error)}`
              })
          })

          const command: Command = {
            id: rawCommand.id,
            windowId: rawCommand.windowId,
            playerId: rawCommand.playerId,
            actionId: rawCommand.actionId,
            payload: clonedPayload
          }

          const ackKey = commandAckKey(command.playerId, command.id)
          const fingerprint = commandRequestFingerprint(command)

          if (Object.hasOwn(current.acknowledgements, ackKey)) {
            const existing = current.acknowledgements[ackKey]!
            if (existing.requestFingerprint !== fingerprint) {
              return yield* new ActionSchemaError({
                actionId: command.actionId,
                message: `Command ID "${command.id}" for player "${command.playerId}" was already used with different parameters`
              })
            }
            return {
              commandId: command.id,
              deduplicated: true,
              result: existing.result
            }
          }

          yield* assertExpectedViewerRevision(
            current.snapshot,
            advanceOptions?.expectedViewerRevision,
            command.actionId
          )

          const transition = yield* submitCommand(
            game,
            current.snapshot,
            command,
            advanceOptions
          )

          const newEntries: ReplayEntry[] = [
            { _tag: "Command", command },
            ...transition.chanceRecords.map((record) => ({
              _tag: "Chance" as const,
              record
            }))
          ]

          // Commit state before publishing committed events
          const nextStepBudgets =
            advanceOptions?.budget !== undefined
              ? { ...current.stepBudgets, [ackKey]: advanceOptions.budget }
              : current.stepBudgets
          yield* Ref.set(stateRef, {
            ...current,
            snapshot: transition.snapshot,
            events: [...current.events, ...transition.events],
            stepBudgets: nextStepBudgets,
            replayEntries: [...current.replayEntries, ...newEntries],
            acknowledgements: {
              ...current.acknowledgements,
              [ackKey]: { requestFingerprint: fingerprint, result: transition }
            }
          })

          for (const ev of transition.events) {
            yield* PubSub.publish(pubsub, ev)
          }

          return {
            commandId: command.id,
            deduplicated: false,
            result: transition
          }
        })
      )

    const triggerDeadlineFn = (
      rawInput: DeadlineInput,
      advanceOptions?: SessionMutationOptions
    ): Effect.Effect<CommandAcknowledgement<S>, GameError, ChanceService> =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef)

          const input: DeadlineInput = {
            id: rawInput.id,
            windowId: rawInput.windowId,
            observedAtMs: rawInput.observedAtMs
          }
          const ackKey = deadlineAckKey(input.id)
          const fingerprint = deadlineRequestFingerprint(input)

          if (Object.hasOwn(current.acknowledgements, ackKey)) {
            const existing = current.acknowledgements[ackKey]!
            if (
              !matchesStoredDeadlineAck(
                existing.requestFingerprint,
                fingerprint,
                input.windowId,
                advanceOptions?.serverDerivedClock
              )
            ) {
              return yield* new ActionSchemaError({
                actionId: "triggerDeadline",
                message: `Deadline ID "${input.id}" was already used with different parameters`
              })
            }
            return {
              commandId: input.id,
              deduplicated: true,
              result: existing.result
            }
          }

          yield* assertExpectedViewerRevision(
            current.snapshot,
            advanceOptions?.expectedViewerRevision,
            "triggerDeadline"
          )

          const transition = yield* triggerDeadline(
            game,
            current.snapshot,
            input,
            advanceOptions
          )

          const newEntries: ReplayEntry[] = [
            { _tag: "Deadline", deadline: input },
            ...transition.chanceRecords.map((record) => ({
              _tag: "Chance" as const,
              record
            }))
          ]

          const nextStepBudgets =
            advanceOptions?.budget !== undefined
              ? { ...current.stepBudgets, [ackKey]: advanceOptions.budget }
              : current.stepBudgets
          yield* Ref.set(stateRef, {
            ...current,
            snapshot: transition.snapshot,
            events: [...current.events, ...transition.events],
            stepBudgets: nextStepBudgets,
            replayEntries: [...current.replayEntries, ...newEntries],
            acknowledgements: {
              ...current.acknowledgements,
              [ackKey]: { requestFingerprint: fingerprint, result: transition }
            }
          })

          for (const ev of transition.events) {
            yield* PubSub.publish(pubsub, ev)
          }

          return {
            commandId: input.id,
            deduplicated: false,
            result: transition
          }
        })
      )

    const withdrawFn = (
      rawInput: WithdrawInput,
      withdrawOptions?: { readonly expectedViewerRevision?: SessionRevisionCheck }
    ): Effect.Effect<CommandAcknowledgement<S>, GameError> =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef)

          const input: WithdrawInput = {
            id: rawInput.id,
            windowId: rawInput.windowId,
            playerId: rawInput.playerId
          }
          const ackKey = withdrawAckKey(input.playerId, input.id)
          const fingerprint = withdrawRequestFingerprint(input)

          if (Object.hasOwn(current.acknowledgements, ackKey)) {
            const existing = current.acknowledgements[ackKey]!
            if (existing.requestFingerprint !== fingerprint) {
              return yield* new ActionSchemaError({
                actionId: "withdrawSubmission",
                message: `Withdraw ID "${input.id}" for player "${input.playerId}" was already used with different parameters`
              })
            }
            return {
              commandId: input.id,
              deduplicated: true,
              result: existing.result
            }
          }

          yield* assertExpectedViewerRevision(
            current.snapshot,
            withdrawOptions?.expectedViewerRevision,
            "withdrawSubmission"
          )

          const transition = yield* withdrawSubmission(
            game,
            current.snapshot,
            input
          )

          const newEntries: ReplayEntry[] = [{ _tag: "Withdraw", withdraw: input }]

          yield* Ref.set(stateRef, {
            ...current,
            snapshot: transition.snapshot,
            events: [...current.events, ...transition.events],
            replayEntries: [...current.replayEntries, ...newEntries],
            acknowledgements: {
              ...current.acknowledgements,
              [ackKey]: { requestFingerprint: fingerprint, result: transition }
            }
          })

          for (const ev of transition.events) {
            yield* PubSub.publish(pubsub, ev)
          }

          return {
            commandId: input.id,
            deduplicated: false,
            result: transition
          }
        })
      )

    const exportSnapshot = () =>
      getSnapshot().pipe(
        Effect.flatMap((snap) => serializeSnapshot(game, snap))
      )

    const restoreSnapshot = (
      serialized: string | Json,
      restoreOptions?: RestoreSnapshotOptions
    ) =>
      Effect.gen(function* () {
        let committedTimelineId: string | null = null

        const notifyListeners = (timelineId: string) =>
          Effect.gen(function* () {
            for (const listener of [...restoreListeners]) {
              yield* Effect.tryPromise({
                try: () => Promise.resolve().then(() => listener(timelineId)),
                catch: () => undefined
              }).pipe(Effect.catch(() => Effect.void))
            }
          })

        // Release `mutex` BEFORE notifying restore listeners (via uninterruptible `Effect.ensuring`)
        // so re-entrant callbacks calling back into the session cannot deadlock while still
        // guaranteeing delivery if interrupted after commit (S31, S40).
        return yield* Effect.ensuring(
          mutex.withPermits(1)(
            Effect.gen(function* () {
              const restored = yield* deserializeSnapshot(game, serialized)
              const encodedRestored = yield* encodeSnapshot(game, restored)
              const restoredEvents: readonly GameEvent[] = restoreOptions?.events
                ? (cloneStrictJson(restoreOptions.events as unknown as Json) as unknown as readonly GameEvent[])
                : []
              const nextTimelineId = generateTimelineId()
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  yield* Ref.set(stateRef, {
                    timelineId: nextTimelineId,
                    snapshot: restored,
                    events: restoredEvents,
                    baselineEvents: restoredEvents,
                    initialSnapshot: encodedRestored,
                    advanceInitial: false,
                    stepBudgets: {},
                    replayEntries: [],
                    acknowledgements: {}
                  })
                  committedTimelineId = nextTimelineId
                })
              )
              return restored
            })
          ),
          Effect.suspend(() =>
            committedTimelineId !== null
              ? notifyListeners(committedTimelineId)
              : Effect.void
          )
        )
      })

    const onTimelineRestored = (listener: (timelineId: string) => unknown) => {
      restoreListeners.add(listener)
      return () => {
        restoreListeners.delete(listener)
      }
    }

    const peekAcknowledgement = (ackKey: string): Effect.Effect<string | null> =>
      Ref.get(stateRef).pipe(
        Effect.map((s) =>
          Object.hasOwn(s.acknowledgements, ackKey)
            ? s.acknowledgements[ackKey]!.requestFingerprint
            : null
        )
      )

    const eventStream = (): Stream.Stream<GameEvent> =>
      Stream.fromPubSub(pubsub)

    return {
      game,
      getSnapshot,
      getEvents,
      getCommittedState,
      getReplayLog,
      submit,
      triggerDeadline: triggerDeadlineFn,
      withdraw: withdrawFn,
      exportSnapshot,
      restoreSnapshot,
      onTimelineRestored,
      peekAcknowledgement,
      eventStream
    }
  })
