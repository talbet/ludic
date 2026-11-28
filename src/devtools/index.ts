import { Effect, Schema } from "effect"
import type { SelectionQueryResult } from "../actions/index.js"
import {
  inspectGame,
  projectGameSummary,
  type GameDefinition,
  type GameManifest,
  type SafeErrorView
} from "../core/definition.js"
export * from "./docs-site.js"
import { MissingBeliefModelError, type GameError } from "../core/errors.js"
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
import {
  Viewer,
  type Command,
  type DecisionWindow,
  type GameEvent,
  type Json,
  type ReplayLog,
  type Snapshot
} from "../core/types.js"
import {
  compareActionsFromObservation,
  observeSnapshot,
  projectEventsForViewer,
  runBeliefRollouts,
  sanitizeErrorForViewer,
  type BeliefCompareResult,
  type BeliefRolloutSummary,
  type BeliefSampler,
  type ObservingAgentPolicy,
  type PlayerObservation
} from "../information/index.js"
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
  readonly outcome: ReturnType<NonNullable<GameDefinition<S, any>["getOutcome"]>> | null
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

export interface InspectorSession<S, Obs = S> {
  readonly game: GameDefinition<S, Obs>
  readonly session: GameSession<S, Obs>
  readonly manifest: () => GameManifest
  readonly summary: () => string
  /** Privileged view exposing authoritative world state (for developer tooling). */
  readonly view: (playerId?: string) => Effect.Effect<InspectorView<S>>
  /** Information-safe projected observation for Player, Public, or Privileged viewers. */
  readonly observe: (viewer: Viewer) => Effect.Effect<PlayerObservation<Obs>>
  readonly events: (limit?: number) => Effect.Effect<readonly GameEvent[]>
  readonly eventsFor: (viewer: Viewer, limit?: number) => Effect.Effect<readonly GameEvent[]>
  readonly sanitizeError: (error: GameError, viewer: Viewer) => SafeErrorView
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
  readonly triggerDeadline: (input: {
    readonly id?: string
    readonly windowId: string
    readonly observedAtMs: number
  }) => Effect.Effect<CommandAcknowledgement<S>, GameError, ChanceService>
  readonly withdraw: (input: {
    readonly id?: string
    readonly windowId: string
    readonly playerId: string
  }) => Effect.Effect<CommandAcknowledgement<S>, GameError>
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
    readonly privileged?: boolean
  }) => Effect.Effect<CompareActionsResult | null, GameError>
  readonly evaluateActionsFromObservation: (options: {
    readonly playerId: string
    readonly belief?: BeliefSampler<S, Obs>
    readonly samples?: number
    readonly baseSeed?: number
    readonly maxDecisions?: number
    readonly policy?: ObservingAgentPolicy<Obs>
    readonly evaluate?: (snapshot: Snapshot<S>, playerId: string) => number
  }) => Effect.Effect<BeliefCompareResult | null, GameError>
  readonly runRollouts: (options: {
    readonly perspectivePlayerId: string
    readonly samples?: number
    readonly baseSeed?: number
    readonly maxDecisions?: number
    readonly policy?: AgentPolicy<S>
    readonly evaluate?: (snapshot: Snapshot<S>, playerId: string) => number
    readonly privileged?: boolean
  }) => Effect.Effect<RolloutSummary, GameError>
  readonly runBeliefRollouts: (options: {
    readonly playerId: string
    readonly belief?: BeliefSampler<S, Obs>
    readonly samples?: number
    readonly baseSeed?: number
    readonly maxDecisions?: number
    readonly policy?: ObservingAgentPolicy<Obs>
    readonly evaluate?: (snapshot: Snapshot<S>, playerId: string) => number
  }) => Effect.Effect<BeliefRolloutSummary, GameError>
}

const defaultEvaluator =
  <S, Obs>(game: GameDefinition<S, Obs>) =>
  (snapshot: Snapshot<S>, playerId: string): number => {
    if (!game.getOutcome) return 0
    const outcome = game.getOutcome(snapshot.world)
    if (outcome.winner === playerId) return 1
    if (outcome.isDraw) return 0.5
    return 0
  }

export const createInspectorSession = <S, Obs = S>(
  game: GameDefinition<S, Obs>,
  options: {
    readonly seed?: number
    readonly initialWorld?: S
  } = {}
): Effect.Effect<InspectorSession<S, Obs>, GameError, ChanceService> =>
  Effect.gen(function* () {
    const session = yield* createSession(game, options)
    const playerSubmitCounters = new Map<string, number>()
    const playerWithdrawCounters = new Map<string, number>()
    let deadlineCounter = 0

    const manifest = () => inspectGame(game)
    const summary = () => projectGameSummary(game)

    const hasPrivateWindows = Object.values(game.decisions).some(
      (d) => d.visibility === "private"
    )
    const requiresPrivacyGuard =
      (game.information?.hasHiddenState ?? false) || hasPrivateWindows

    const defaultActivePlayerFor = (snapshot: Snapshot<S>): string | null => {
      const win = snapshot.pending[0]
      if (!win) return null
      if (win.mode === "simultaneous") {
        const subs = win.submissions ?? {}
        return (
          win.participants.find((p) => !Object.hasOwn(subs, p)) ??
          win.participants[0] ??
          null
        )
      }
      return win.participants[0] ?? null
    }

    const view = (playerId?: string): Effect.Effect<InspectorView<S>> =>
      Effect.gen(function* () {
        const snapshot = yield* session.getSnapshot()
        const allEvents = yield* session.getEvents()
        const activePlayer = playerId ?? defaultActivePlayerFor(snapshot)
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

    const observe = (viewer: Viewer): Effect.Effect<PlayerObservation<Obs>> =>
      Effect.gen(function* () {
        const snapshot = yield* session.getSnapshot()
        const allEvents = yield* session.getEvents()
        return observeSnapshot(game, snapshot, viewer, allEvents)
      })

    const events = (limit?: number): Effect.Effect<readonly GameEvent[]> =>
      session.getEvents().pipe(
        Effect.map((list) =>
          limit !== undefined && limit >= 0 ? list.slice(-limit) : list
        )
      )

    const eventsFor = (
      viewer: Viewer,
      limit?: number
    ): Effect.Effect<readonly GameEvent[]> =>
      session.getEvents().pipe(
        Effect.map((list) => {
          const projected = projectEventsForViewer(game, list, viewer)
          return limit !== undefined && limit >= 0
            ? projected.slice(-limit)
            : projected
        })
      )

    const sanitizeError = (error: GameError, viewer: Viewer): SafeErrorView =>
      sanitizeErrorForViewer(game, error, viewer)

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

    const submit: InspectorSession<S, Obs>["submit"] = (input) =>
      Effect.gen(function* () {
        let commandId = input.id
        if (commandId === undefined) {
          const snap = yield* session.getSnapshot()
          const win = snap.pending.find((w) => w.windowId === input.windowId)
          if (!win) {
            commandId = `cmd-stale-${input.playerId}`
          } else {
            const scope = win.visibility === "private" ? "priv" : "pub"
            const counterKey = `${scope}:${input.playerId}`
            const next = (playerSubmitCounters.get(counterKey) ?? 0) + 1
            playerSubmitCounters.set(counterKey, next)
            commandId = `cmd-${scope}-${input.playerId}-${next}`
          }
        }
        const cmd: Command = {
          id: commandId,
          windowId: input.windowId,
          playerId: input.playerId,
          actionId: input.actionId,
          payload: input.payload
        }
        return yield* session.submit(cmd)
      })

    const triggerDeadlineFn: InspectorSession<S, Obs>["triggerDeadline"] = (input) => {
      deadlineCounter++
      return session.triggerDeadline({
        id: input.id ?? `dl-${deadlineCounter}`,
        windowId: input.windowId,
        observedAtMs: input.observedAtMs
      })
    }

    const withdrawFn: InspectorSession<S, Obs>["withdraw"] = (input) =>
      Effect.gen(function* () {
        let withdrawId = input.id
        if (withdrawId === undefined) {
          const snap = yield* session.getSnapshot()
          const win = snap.pending.find((w) => w.windowId === input.windowId)
          if (!win) {
            withdrawId = `wd-stale-${input.playerId}`
          } else {
            const scope = win.visibility === "private" ? "priv" : "pub"
            const counterKey = `${scope}:${input.playerId}`
            const next = (playerWithdrawCounters.get(counterKey) ?? 0) + 1
            playerWithdrawCounters.set(counterKey, next)
            withdrawId = `wd-${scope}-${input.playerId}-${next}`
          }
        }
        return yield* session.withdraw({
          id: withdrawId,
          windowId: input.windowId,
          playerId: input.playerId
        })
      })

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

    const evaluateActions: InspectorSession<S, Obs>["evaluateActions"] = (opts = {}) =>
      Effect.gen(function* () {
        if (requiresPrivacyGuard && !opts.privileged) {
          return yield* new MissingBeliefModelError({
            gameId: game.id,
            message: `Game "${game.id}" has hidden or private information; use evaluateActionsFromObservation with a BeliefSampler or pass privileged: true explicitly.`
          })
        }
        const snapshot = yield* session.getSnapshot()
        const win = snapshot.pending[0]
        if (!win) return null
        const playerId = defaultActivePlayerFor(snapshot)
        if (!playerId) return null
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

    const evaluateActionsFromObservationFn: InspectorSession<
      S,
      Obs
    >["evaluateActionsFromObservation"] = (opts) =>
      Effect.gen(function* () {
        const obs = yield* observe(Viewer.player(opts.playerId))
        const win = obs.pendingWindows[0]
        if (!win) return null
        return yield* compareActionsFromObservation(game, obs, {
          windowId: win.windowId,
          ...(opts.belief ? { belief: opts.belief } : {}),
          samples: opts.samples ?? 100,
          baseSeed: opts.baseSeed ?? 12345,
          maxDecisions: opts.maxDecisions ?? 200,
          ...(opts.policy ? { policy: opts.policy } : {}),
          evaluate: opts.evaluate ?? defaultEvaluator(game)
        })
      })

    const runRolloutsFn: InspectorSession<S, Obs>["runRollouts"] = (opts) =>
      Effect.gen(function* () {
        if (requiresPrivacyGuard && !opts.privileged) {
          return yield* new MissingBeliefModelError({
            gameId: game.id,
            message: `Game "${game.id}" has hidden or private information; use runBeliefRollouts with a BeliefSampler or pass privileged: true explicitly.`
          })
        }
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

    const runBeliefRolloutsFn: InspectorSession<S, Obs>["runBeliefRollouts"] = (opts) =>
      Effect.gen(function* () {
        const obs = yield* observe(Viewer.player(opts.playerId))
        return yield* runBeliefRollouts(game, obs, {
          ...(opts.belief ? { belief: opts.belief } : {}),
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
      observe,
      events,
      eventsFor,
      sanitizeError,
      queryChoices,
      submit,
      triggerDeadline: triggerDeadlineFn,
      withdraw: withdrawFn,
      exportSnapshot: () => session.exportSnapshot(),
      restoreSnapshot: (serialized) => session.restoreSnapshot(serialized),
      getReplayLog: () => session.getReplayLog(),
      verifyReplay,
      evaluateActions,
      evaluateActionsFromObservation: evaluateActionsFromObservationFn,
      runRollouts: runRolloutsFn,
      runBeliefRollouts: runBeliefRolloutsFn
    }
  })
