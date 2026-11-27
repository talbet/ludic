import { Effect, Schema } from "effect"
import type { SelectionQueryResult } from "../actions/index.js"
import {
  inspectGame,
  projectGameSummary,
  type GameDefinition,
  type GameManifest
} from "../core/definition.js"
import type { GameError } from "../core/errors.js"
import {
  legalActionsForPlayer,
  queryActionChoices,
  replayGame,
  serializeSnapshot,
  type LegalActionGroup
} from "../core/kernel.js"
import {
  createSession,
  type CommandAcknowledgement,
  type GameSession
} from "../core/session.js"
import type {
  Command,
  DecisionWindow,
  GameEvent,
  Json,
  ReplayLog,
  Snapshot
} from "../core/types.js"
import type { ChanceService } from "../probability/index.js"
import {
  compareActions,
  runRollouts,
  type AgentPolicy,
  type CompareActionsResult,
  type RolloutSummary
} from "../simulation/index.js"

export interface InspectorView<S> {
  readonly gameId: string
  readonly gameVersion: string
  readonly status: Snapshot<S>["status"]
  readonly revision: number
  readonly logicalTime: number
  readonly world: S
  readonly formattedWorld: string
  readonly pendingWindows: readonly DecisionWindow[]
  readonly activePlayer: string | null
  readonly legalActions: readonly LegalActionGroup[]
  readonly outcome: ReturnType<NonNullable<GameDefinition<S>["getOutcome"]>> | null
  readonly eventCount: number
}

export interface InspectorReplayVerification {
  readonly ok: boolean
  readonly snapshotEqual: boolean
  readonly eventsEqual: boolean
  readonly replayedRevision: number
  readonly currentRevision: number
  readonly replayedEventCount: number
  readonly currentEventCount: number
  readonly worldEqual: boolean
}

export interface InspectorSession<S> {
  readonly game: GameDefinition<S>
  readonly session: GameSession<S>
  readonly manifest: () => GameManifest
  readonly summary: () => string
  readonly view: (playerId?: string) => Effect.Effect<InspectorView<S>>
  readonly events: (limit?: number) => Effect.Effect<readonly GameEvent[]>
  readonly queryChoices: (
    windowId: string,
    playerId: string,
    actionId: string,
    partial?: Readonly<Record<string, Json>>
  ) => Effect.Effect<SelectionQueryResult, GameError>
  readonly submit: (
    input: {
      readonly id?: string
      readonly windowId: string
      readonly playerId: string
      readonly actionId: string
      readonly payload: Json
    }
  ) => Effect.Effect<CommandAcknowledgement<S>, GameError, ChanceService>
  readonly exportSnapshot: () => Effect.Effect<string, GameError>
  readonly restoreSnapshot: (serialized: string | Json) => Effect.Effect<Snapshot<S>, GameError>
  readonly getReplayLog: () => Effect.Effect<ReplayLog>
  readonly verifyReplay: () => Effect.Effect<InspectorReplayVerification, GameError>
  readonly evaluateActions: (options?: {
    readonly samples?: number
    readonly baseSeed?: number
    readonly maxDecisions?: number
    readonly policy?: AgentPolicy<S>
    readonly evaluate?: (snapshot: Snapshot<S>, playerId: string) => number
  }) => Effect.Effect<CompareActionsResult | null, GameError>
  readonly runRollouts: (options: {
    readonly perspectivePlayerId: string
    readonly samples?: number
    readonly baseSeed?: number
    readonly maxDecisions?: number
    readonly policy?: AgentPolicy<S>
    readonly evaluate?: (snapshot: Snapshot<S>, playerId: string) => number
  }) => Effect.Effect<RolloutSummary, GameError>
}

const defaultEvaluator =
  <S>(game: GameDefinition<S>) =>
  (snapshot: Snapshot<S>, playerId: string): number => {
    if (!game.getOutcome) return 0
    const outcome = game.getOutcome(snapshot.world)
    if (outcome.winner === playerId) return 1
    if (outcome.isDraw) return 0.5
    return 0
  }

export const createInspectorSession = <S>(
  game: GameDefinition<S>,
  options: {
    readonly seed?: number
    readonly initialWorld?: S
  } = {}
): Effect.Effect<InspectorSession<S>, GameError, ChanceService> =>
  Effect.gen(function* () {
    const session = yield* createSession(game, options)
    let commandCounter = 0

    const manifest = () => inspectGame(game)
    const summary = () => projectGameSummary(game)

    const view = (playerId?: string): Effect.Effect<InspectorView<S>> =>
      Effect.gen(function* () {
        const snapshot = yield* session.getSnapshot()
        const allEvents = yield* session.getEvents()
        const activePlayer =
          playerId ?? snapshot.pending[0]?.participants[0] ?? null
        const legal =
          activePlayer !== null
            ? legalActionsForPlayer(game, snapshot, activePlayer)
            : []
        const formattedWorld = game.formatWorld
          ? game.formatWorld(snapshot.world)
          : JSON.stringify(
              Schema.encodeSync(game.worldSchema)(snapshot.world),
              null,
              2
            )
        const outcome = game.getOutcome ? game.getOutcome(snapshot.world) : null

        return {
          gameId: snapshot.gameId,
          gameVersion: snapshot.gameVersion,
          status: snapshot.status,
          revision: snapshot.revision,
          logicalTime: snapshot.logicalTime,
          world: snapshot.world,
          formattedWorld,
          pendingWindows: snapshot.pending,
          activePlayer,
          legalActions: legal,
          outcome,
          eventCount: allEvents.length
        }
      })

    const events = (limit?: number): Effect.Effect<readonly GameEvent[]> =>
      session.getEvents().pipe(
        Effect.map((list) =>
          limit !== undefined && limit >= 0 ? list.slice(-limit) : list
        )
      )

    const queryChoices = (
      windowId: string,
      playerId: string,
      actionId: string,
      partial: Readonly<Record<string, Json>> = {}
    ) =>
      session
        .getSnapshot()
        .pipe(
          Effect.flatMap((snap) =>
            queryActionChoices(game, snap, windowId, playerId, actionId, partial)
          )
        )

    const submit: InspectorSession<S>["submit"] = (input) => {
      commandCounter++
      const cmd: Command = {
        id: input.id ?? `inspector-cmd-${commandCounter}`,
        windowId: input.windowId,
        playerId: input.playerId,
        actionId: input.actionId,
        payload: input.payload
      }
      return session.submit(cmd)
    }

    const verifyReplay = (): Effect.Effect<InspectorReplayVerification, GameError> =>
      Effect.gen(function* () {
        const currentSnapshot = yield* session.getSnapshot()
        const currentEvents = yield* session.getEvents()
        const log = yield* session.getReplayLog()
        const replayed = yield* replayGame(game, log)

        const replayedSerialized = yield* serializeSnapshot(game, replayed.snapshot)
        const currentSerialized = yield* serializeSnapshot(game, currentSnapshot)
        const snapshotEqual = replayedSerialized === currentSerialized
        const eventsEqual =
          JSON.stringify(replayed.events) === JSON.stringify(currentEvents)
        const encodeWorld = Schema.encodeSync(game.worldSchema)
        const worldEqual =
          JSON.stringify(encodeWorld(replayed.snapshot.world)) ===
          JSON.stringify(encodeWorld(currentSnapshot.world))

        const ok = snapshotEqual && eventsEqual

        return {
          ok,
          snapshotEqual,
          eventsEqual,
          replayedRevision: replayed.snapshot.revision,
          currentRevision: currentSnapshot.revision,
          replayedEventCount: replayed.events.length,
          currentEventCount: currentEvents.length,
          worldEqual
        }
      })

    const evaluateActions: InspectorSession<S>["evaluateActions"] = (opts = {}) =>
      Effect.gen(function* () {
        const snapshot = yield* session.getSnapshot()
        const win = snapshot.pending[0]
        if (!win) return null
        const playerId = win.participants[0]!
        return yield* compareActions(game, snapshot, {
          windowId: win.windowId,
          perspectivePlayerId: playerId,
          samples: opts.samples ?? 100,
          baseSeed: opts.baseSeed ?? 12345,
          maxDecisions: opts.maxDecisions ?? 200,
          ...(opts.policy ? { policy: opts.policy } : {}),
          evaluate: opts.evaluate ?? defaultEvaluator(game)
        })
      })

    const runRolloutsFn: InspectorSession<S>["runRollouts"] = (opts) =>
      Effect.gen(function* () {
        const snapshot = yield* session.getSnapshot()
        return yield* runRollouts(game, snapshot, {
          perspectivePlayerId: opts.perspectivePlayerId,
          samples: opts.samples ?? 100,
          baseSeed: opts.baseSeed ?? 12345,
          maxDecisions: opts.maxDecisions ?? 200,
          ...(opts.policy ? { policy: opts.policy } : {}),
          evaluate: opts.evaluate ?? defaultEvaluator(game)
        })
      })

    return {
      game,
      session,
      manifest,
      summary,
      view,
      events,
      queryChoices,
      submit,
      exportSnapshot: () => session.exportSnapshot(),
      restoreSnapshot: (serialized) => session.restoreSnapshot(serialized),
      getReplayLog: () => session.getReplayLog(),
      verifyReplay,
      evaluateActions,
      runRollouts: runRolloutsFn
    }
  })
