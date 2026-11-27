import { Effect, PubSub, Ref, Semaphore, Stream } from "effect"
import type { ChanceService } from "../probability/index.js"
import type { GameDefinition } from "./definition.js"
import {
  ActionSchemaError,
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
  WithdrawInput
} from "./types.js"

export interface CommandAcknowledgement<S> {
  readonly commandId: string
  readonly deduplicated: boolean
  readonly result: TransitionResult<S>
}

interface SessionState<S> {
  readonly snapshot: Snapshot<S>
  readonly events: readonly GameEvent[]
  readonly initialSnapshot: Json
  readonly advanceInitial: boolean
  readonly replayEntries: readonly ReplayEntry[]
  readonly acknowledgements: Readonly<Record<string, TransitionResult<S>>>
}

export interface GameSession<S, Obs = S> {
  readonly game: GameDefinition<S, Obs>
  readonly getSnapshot: () => Effect.Effect<Snapshot<S>>
  readonly getEvents: () => Effect.Effect<readonly GameEvent[]>
  readonly getReplayLog: () => Effect.Effect<ReplayLog>
  readonly submit: (
    command: Command,
    options?: AdvanceOptions
  ) => Effect.Effect<CommandAcknowledgement<S>, GameError, ChanceService>
  readonly triggerDeadline: (
    input: DeadlineInput,
    options?: AdvanceOptions
  ) => Effect.Effect<CommandAcknowledgement<S>, GameError, ChanceService>
  readonly withdraw: (
    input: WithdrawInput
  ) => Effect.Effect<CommandAcknowledgement<S>, GameError>
  readonly exportSnapshot: () => Effect.Effect<string, SnapshotDecodeError>
  readonly restoreSnapshot: (
    serialized: string | Json
  ) => Effect.Effect<Snapshot<S>, SnapshotDecodeError | SnapshotVersionMismatchError>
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
      snapshot: initResult.snapshot,
      events: initResult.events,
      initialSnapshot: encodedInitialSnapshot,
      advanceInitial: true,
      replayEntries: initialReplayEntries,
      acknowledgements: {}
    })

    // Authoritative mutex ensures concurrent command submissions execute atomically
    const mutex = Semaphore.makeUnsafe(1)
    // PubSub distributes already-committed events; never decides rules ordering.
    const pubsub = yield* PubSub.unbounded<GameEvent>()

    const getSnapshot = () => Ref.get(stateRef).pipe(Effect.map((s) => s.snapshot))
    const getEvents = () => Ref.get(stateRef).pipe(Effect.map((s) => s.events))
    const getReplayLog = () =>
      Ref.get(stateRef).pipe(
        Effect.map(
          (s): ReplayLog => ({
            gameId: game.id,
            gameVersion: game.version,
            initialSnapshot: s.initialSnapshot,
            advanceInitial: s.advanceInitial,
            entries: s.replayEntries
          })
        )
      )

    const submit = (
      rawCommand: Command,
      advanceOptions?: AdvanceOptions
    ): Effect.Effect<CommandAcknowledgement<S>, GameError, ChanceService> =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef)
          const ackKey = `Command:${rawCommand.id}`

          if (Object.hasOwn(current.acknowledgements, ackKey)) {
            return {
              commandId: rawCommand.id,
              deduplicated: true,
              result: current.acknowledgements[ackKey]!
            }
          }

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
          yield* Ref.set(stateRef, {
            ...current,
            snapshot: transition.snapshot,
            events: [...current.events, ...transition.events],
            replayEntries: [...current.replayEntries, ...newEntries],
            acknowledgements: {
              ...current.acknowledgements,
              [ackKey]: transition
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
      advanceOptions?: AdvanceOptions
    ): Effect.Effect<CommandAcknowledgement<S>, GameError, ChanceService> =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef)
          const ackKey = `Deadline:${rawInput.id}`

          if (Object.hasOwn(current.acknowledgements, ackKey)) {
            return {
              commandId: rawInput.id,
              deduplicated: true,
              result: current.acknowledgements[ackKey]!
            }
          }

          const input: DeadlineInput = {
            id: rawInput.id,
            windowId: rawInput.windowId,
            observedAtMs: rawInput.observedAtMs
          }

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

          yield* Ref.set(stateRef, {
            ...current,
            snapshot: transition.snapshot,
            events: [...current.events, ...transition.events],
            replayEntries: [...current.replayEntries, ...newEntries],
            acknowledgements: {
              ...current.acknowledgements,
              [ackKey]: transition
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
      rawInput: WithdrawInput
    ): Effect.Effect<CommandAcknowledgement<S>, GameError> =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef)
          const ackKey = `Withdraw:${rawInput.id}`

          if (Object.hasOwn(current.acknowledgements, ackKey)) {
            return {
              commandId: rawInput.id,
              deduplicated: true,
              result: current.acknowledgements[ackKey]!
            }
          }

          const input: WithdrawInput = {
            id: rawInput.id,
            windowId: rawInput.windowId,
            playerId: rawInput.playerId
          }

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
              [ackKey]: transition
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

    const restoreSnapshot = (serialized: string | Json) =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const restored = yield* deserializeSnapshot(game, serialized)
          const encodedRestored = yield* encodeSnapshot(game, restored)
          yield* Ref.set(stateRef, {
            snapshot: restored,
            events: [],
            initialSnapshot: encodedRestored,
            advanceInitial: false,
            replayEntries: [],
            acknowledgements: {}
          })
          return restored
        })
      )

    const eventStream = (): Stream.Stream<GameEvent> =>
      Stream.fromPubSub(pubsub)

    return {
      game,
      getSnapshot,
      getEvents,
      getReplayLog,
      submit,
      triggerDeadline: triggerDeadlineFn,
      withdraw: withdrawFn,
      exportSnapshot,
      restoreSnapshot,
      eventStream
    }
  })
