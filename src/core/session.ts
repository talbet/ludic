import { Effect, PubSub, Ref, Semaphore, Stream } from "effect"
import type { ChanceService } from "../probability/index.js"
import type { GameDefinition } from "./definition.js"
import type { GameError, SnapshotDecodeError, SnapshotVersionMismatchError } from "./errors.js"
import {
  advance,
  createInitialSnapshot,
  deserializeSnapshot,
  encodeSnapshot,
  serializeSnapshot,
  submitCommand,
  type AdvanceOptions,
  type InitOptions
} from "./kernel.js"
import type {
  Command,
  GameEvent,
  Json,
  ReplayEntry,
  ReplayLog,
  Snapshot,
  TransitionResult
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
      command: Command,
      advanceOptions?: AdvanceOptions
    ): Effect.Effect<CommandAcknowledgement<S>, GameError, ChanceService> =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef)

          if (Object.hasOwn(current.acknowledgements, command.id)) {
            return {
              commandId: command.id,
              deduplicated: true,
              result: current.acknowledgements[command.id]!
            }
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
              [command.id]: transition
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
      exportSnapshot,
      restoreSnapshot,
      eventStream
    }
  })
