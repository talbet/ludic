import { Effect } from "effect"
import type { SelectionQueryResult } from "../actions/index.js"
import {
  inspectGame,
  type SafeErrorView
} from "../core/definition.js"
import {
  MissingBeliefModelError,
  UnauthorizedParticipantError
} from "../core/errors.js"
import {
  queryActionChoices,
  type LegalActionGroup
} from "../core/kernel.js"
import type { GameSession } from "../core/session.js"
import {
  cloneStrictJson,
  type Json,
  type RuleSource,
  type Snapshot,
  type Viewer
} from "../core/types.js"
import {
  compareActionsFromObservation,
  observeSnapshot,
  observingRandomPolicy,
  runBeliefRollouts,
  sanitizeErrorForViewer,
  type BeliefCompareResult,
  type BeliefRolloutSummary,
  type BeliefSampler,
  type ObservingAgentPolicy,
  type PlayerObservation
} from "../information/index.js"
import { projectGameDsl } from "../ir/index.js"
import type { ChanceService } from "../probability/index.js"
import {
  compareActions,
  randomPolicy,
  runRollouts,
  type AgentPolicy,
  type CompareActionsResult,
  type RolloutSummary
} from "../simulation/index.js"

// ---------------------------------------------------------------------------
// Provider-Neutral Playing Agent Tool Surface (Manifesto §9)
// ---------------------------------------------------------------------------

export interface AgentToolDefinition {
  readonly name:
    | "observe"
    | "legalActions"
    | "actionChoices"
    | "inspect"
    | "explainRule"
    | "simulate"
    | "compare"
    | "commit"
  readonly description: string
  readonly inputSchema: Json
}

export interface RuleExplanation {
  readonly id: string
  readonly kind: string
  readonly description: string
  readonly source?: RuleSource
}

export interface AgentToolboxOptions<S, Obs> {
  readonly viewer: Viewer
  /** Required for `simulate` and `compare` when hidden state or private execution context exists. */
  readonly belief?: BeliefSampler<S, Obs>
  readonly observingPolicy?: ObservingAgentPolicy<Obs>
  readonly policy?: AgentPolicy<S>
  readonly evaluate?: (snapshot: Snapshot<S>, playerId: string) => number
  /** Upper bound on rollout samples per tool call to protect host resources. Default: 200. */
  readonly maxSimulationSamples?: number
  /** Upper bound on decisions per rollout sample. Default: 120. */
  readonly maxSimulationDecisions?: number
  /** Upper bound on total work (`candidates * samples * maxDecisions`) per tool call. Default: 20_000. */
  readonly maxTotalSimulationWork?: number
  /** Optional host override forcing belief-sampled rollouts regardless of static game visibility flags. */
  readonly requireBeliefModel?: boolean
}

export type AgentToolResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: SafeErrorView }

export interface AgentToolbox<S, Obs = S> {
  readonly viewer: Viewer
  readonly toolDefinitions: readonly AgentToolDefinition[]
  readonly observe: () => Effect.Effect<PlayerObservation<Obs>>
  readonly legalActions: () => Effect.Effect<readonly LegalActionGroup[]>
  readonly actionChoices: (input: {
    readonly windowId: string
    readonly actionId: string
    readonly partial?: Readonly<Record<string, Json>>
  }) => Effect.Effect<AgentToolResult<SelectionQueryResult>>
  readonly inspect: () => {
    readonly gameId: string
    readonly gameVersion: string
    readonly dsl: string
  }
  readonly explainRule: (ruleId: string) => RuleExplanation | null
  readonly simulate: (input?: {
    readonly samples?: number
    readonly baseSeed?: number
    readonly maxDecisions?: number
  }) => Effect.Effect<AgentToolResult<RolloutSummary | BeliefRolloutSummary>>
  readonly compare: (input: {
    readonly windowId: string
    readonly samples?: number
    readonly baseSeed?: number
    readonly maxDecisions?: number
  }) => Effect.Effect<AgentToolResult<CompareActionsResult | BeliefCompareResult>>
  readonly commit: (input: {
    readonly commandId: string
    readonly windowId: string
    readonly actionId: string
    readonly payload: Json
  }) => Effect.Effect<
    AgentToolResult<{
      readonly commandId: string
      readonly deduplicated: boolean
      readonly revision: number
      readonly logicalTime: number
    }>,
    never,
    ChanceService
  >
}

export const AGENT_TOOL_DEFINITIONS: readonly AgentToolDefinition[] = [
  {
    name: "observe",
    description: "Inspect the current viewer-projected game state, open decision windows, legal actions, and visible events.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "legalActions",
    description: "List currently legal actions and discovered payloads for this agent.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "actionChoices",
    description: "Query the next progressive selection step for a multi-step action.",
    inputSchema: {
      type: "object",
      properties: {
        windowId: { type: "string" },
        actionId: { type: "string" },
        partial: { type: "object" }
      },
      required: ["windowId", "actionId"],
      additionalProperties: false
    }
  },
  {
    name: "inspect",
    description: "Return the compact game DSL describing rules, flow, actions, decisions, and distributions.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "explainRule",
    description: "Look up the description and rulebook citation for a rule, action, decision, predicate, transition, merge, or simulation ID.",
    inputSchema: {
      type: "object",
      properties: { ruleId: { type: "string" } },
      required: ["ruleId"],
      additionalProperties: false
    }
  },
  {
    name: "simulate",
    description: "Run isolated information-safe rollouts from the current observation to estimate outcome statistics.",
    inputSchema: {
      type: "object",
      properties: {
        samples: { type: "integer", minimum: 1 },
        baseSeed: { type: "integer" },
        maxDecisions: { type: "integer", minimum: 1 }
      },
      additionalProperties: false
    }
  },
  {
    name: "compare",
    description: "Compare candidate legal actions in a decision window using paired-seed isolated rollouts.",
    inputSchema: {
      type: "object",
      properties: {
        windowId: { type: "string" },
        samples: { type: "integer", minimum: 1 },
        baseSeed: { type: "integer" },
        maxDecisions: { type: "integer", minimum: 1 }
      },
      required: ["windowId"],
      additionalProperties: false
    }
  },
  {
    name: "commit",
    description: "Submit a validated action command to an open decision window as the authenticated player.",
    inputSchema: {
      type: "object",
      properties: {
        commandId: { type: "string" },
        windowId: { type: "string" },
        actionId: { type: "string" },
        payload: {}
      },
      required: ["commandId", "windowId", "actionId", "payload"],
      additionalProperties: false
    }
  }
]

const freezeViewer = (viewer: Viewer): Viewer =>
  viewer._tag === "Player"
    ? Object.freeze({ _tag: "Player" as const, playerId: String(viewer.playerId) })
    : viewer._tag === "Public"
      ? Object.freeze({ _tag: "Public" as const })
      : Object.freeze({ _tag: "Privileged" as const })

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0

const detachValue = <T>(value: T): T => {
  if (value === null || typeof value !== "object") return value
  if (typeof globalThis.structuredClone === "function") {
    try {
      return globalThis.structuredClone(value)
    } catch {
      // Fall back to strict JSON cloning for plain structures
    }
  }
  return cloneStrictJson(value as unknown as Json) as unknown as T
}

const invalidToolInput = (message: string): { readonly ok: false; readonly error: SafeErrorView } => ({
  ok: false as const,
  error: {
    code: "InvalidToolInputError",
    message
  }
})

/**
 * Stable static visibility policy: decides solely from the GameDefinition whether
 * non-privileged rollouts require an explicit BeliefSampler (never inspects secret
 * runtime history that could act as a 1-bit oracle).
 */
const gameRequiresBeliefModel = <S, Obs>(
  game: GameSession<S, Obs>["game"],
  visited: Set<object> = new Set()
): boolean => {
  if (visited.has(game)) return false
  visited.add(game)

  if (game.information?.hasHiddenState === true) return true
  if (game.information?.projectEvent !== undefined) return true
  if (
    Object.values(game.program.instructions).some(
      (i) =>
        (i._tag === "Tick" && i.visibility === "privileged") ||
        i._tag === "Parallel"
    )
  ) {
    return true
  }
  if (Object.values(game.decisions).some((d) => d.visibility === "private")) {
    return true
  }
  if (
    Object.values(game.chanceHandlers).some(
      (h) =>
        h.chanceEventVisibility !== undefined &&
        (typeof h.chanceEventVisibility === "function" ||
          h.chanceEventVisibility._tag !== "Public")
    )
  ) {
    return true
  }
  if (
    Object.values(game.simulations).some((sim) =>
      gameRequiresBeliefModel(sim.childGame, visited)
    )
  ) {
    return true
  }
  return false
}

/**
 * Strips non-public telemetry counters (like privileged nextEventSeq bumps or hidden
 * virtualTime) before running an authoritative full-information rollout for a non-privileged viewer.
 */
const normalizeSnapshotForViewerRollout = <S, Obs>(
  snapshot: Snapshot<S>,
  obs: PlayerObservation<Obs>
): Snapshot<S> => {
  const {
    publicVirtualTime: _pvt,
    privateSteps: _ps,
    virtualTime: _vt,
    ...rest
  } = snapshot
  return {
    ...rest,
    revision: obs.revision,
    logicalTime: obs.logicalTime,
    nextEventSeq: obs.events.length + 1,
    ...(obs.virtualTime !== undefined ? { virtualTime: obs.virtualTime } : {})
  }
}

/**
 * Creates a provider-neutral `AgentToolbox` bound to a frozen `Viewer` identity.
 * Enforces the exact same visibility, authorization, error-sanitization, and
 * belief-sampling boundaries as human and networked clients (Manifesto §9).
 */
export const createAgentToolbox = <S, Obs = S>(
  session: GameSession<S, Obs>,
  options: AgentToolboxOptions<S, Obs>
): AgentToolbox<S, Obs> => {
  const viewer = freezeViewer(options.viewer)
  const game = session.game
  const maxSamples =
    options.maxSimulationSamples !== undefined &&
    Number.isSafeInteger(options.maxSimulationSamples) &&
    options.maxSimulationSamples > 0
      ? options.maxSimulationSamples
      : 200
  const maxDecisionsCap =
    options.maxSimulationDecisions !== undefined &&
    Number.isSafeInteger(options.maxSimulationDecisions) &&
    options.maxSimulationDecisions > 0
      ? options.maxSimulationDecisions
      : 120
  const maxTotalWork =
    options.maxTotalSimulationWork !== undefined &&
    Number.isSafeInteger(options.maxTotalSimulationWork) &&
    options.maxTotalSimulationWork > 0
      ? options.maxTotalSimulationWork
      : 20_000

  const defaultEvaluate = (snapshot: Snapshot<S>, playerId: string): number => {
    if (!game.getOutcome) return 0
    const outcome = game.getOutcome(snapshot.world)
    if (outcome.winner === playerId) return 1
    if (outcome.isDraw) return 0.5
    if (outcome.winner !== null) return 0
    if (outcome.scores && Object.hasOwn(outcome.scores, playerId)) {
      return outcome.scores[playerId]!
    }
    return 0
  }
  const evaluate = options.evaluate ?? defaultEvaluate

  const readCommitted = () =>
    session.getCommittedState
      ? session.getCommittedState()
      : Effect.gen(function* () {
          const snapshot = yield* session.getSnapshot()
          const events = yield* session.getEvents()
          return { timelineId: "default", snapshot, events }
        })

  const parseRolloutArgs = (
    raw: unknown,
    requireWindowId: boolean
  ):
    | {
        readonly ok: true
        readonly windowId?: string
        readonly requestedSamples?: number
        readonly baseSeed: number
        readonly requestedMaxDecisions?: number
      }
    | { readonly ok: false; readonly error: SafeErrorView } => {
    if (raw === undefined) {
      if (requireWindowId) {
        return invalidToolInput("compare requires an input object with a non-empty windowId")
      }
      return {
        ok: true,
        baseSeed: 42
      }
    }
    if (!isPlainRecord(raw)) {
      return invalidToolInput("Rollout tool input must be a JSON object")
    }
    let windowId: string | undefined
    if (requireWindowId) {
      const rawWindowId = raw["windowId"]
      if (!isNonEmptyString(rawWindowId)) {
        return invalidToolInput("compare requires a non-empty string windowId")
      }
      windowId = rawWindowId
    }
    const rawSamples = raw["samples"]
    let requestedSamples: number | undefined
    if (rawSamples !== undefined) {
      if (
        typeof rawSamples !== "number" ||
        !Number.isSafeInteger(rawSamples) ||
        rawSamples < 1
      ) {
        return invalidToolInput("samples must be a positive safe integer")
      }
      if (rawSamples > maxSamples) {
        return invalidToolInput(`samples (${rawSamples}) exceeds host limit (${maxSamples})`)
      }
      requestedSamples = rawSamples
    }

    const rawBaseSeed = raw["baseSeed"]
    let baseSeed: number
    if (rawBaseSeed === undefined) {
      baseSeed = 42
    } else if (
      typeof rawBaseSeed !== "number" ||
      !Number.isSafeInteger(rawBaseSeed)
    ) {
      return invalidToolInput("baseSeed must be a safe integer")
    } else {
      baseSeed = rawBaseSeed
    }

    const rawMaxDecisions = raw["maxDecisions"]
    let requestedMaxDecisions: number | undefined
    if (rawMaxDecisions !== undefined) {
      if (
        typeof rawMaxDecisions !== "number" ||
        !Number.isSafeInteger(rawMaxDecisions) ||
        rawMaxDecisions < 1
      ) {
        return invalidToolInput("maxDecisions must be a positive safe integer")
      }
      if (rawMaxDecisions > maxDecisionsCap) {
        return invalidToolInput(
          `maxDecisions (${rawMaxDecisions}) exceeds host limit (${maxDecisionsCap})`
        )
      }
      requestedMaxDecisions = rawMaxDecisions
    }

    return {
      ok: true,
      ...(windowId !== undefined ? { windowId } : {}),
      ...(requestedSamples !== undefined ? { requestedSamples } : {}),
      baseSeed,
      ...(requestedMaxDecisions !== undefined ? { requestedMaxDecisions } : {})
    }
  }

  const resolveWorkBudget = (
    parsed: {
      readonly requestedSamples?: number
      readonly requestedMaxDecisions?: number
    },
    candidateCount: number
  ):
    | { readonly ok: true; readonly samples: number; readonly maxDecisions: number }
    | { readonly ok: false; readonly error: SafeErrorView } => {
    const mult = Math.max(1, candidateCount)
    let samples = parsed.requestedSamples ?? Math.max(1, Math.min(20, maxSamples))
    let maxDecisions =
      parsed.requestedMaxDecisions ?? Math.max(1, Math.min(120, maxDecisionsCap))

    // Scale omitted defaults smoothly to fit within maxTotalWork while strictly rejecting explicit oversubscriptions
    if (mult * samples * maxDecisions > maxTotalWork) {
      if (parsed.requestedSamples === undefined && parsed.requestedMaxDecisions === undefined) {
        const fitSamples = Math.floor(maxTotalWork / (mult * maxDecisions))
        if (fitSamples >= 1) {
          samples = Math.min(samples, fitSamples)
        } else {
          samples = 1
          const fitDecisions = Math.floor(maxTotalWork / mult)
          if (fitDecisions >= 1) {
            maxDecisions = Math.min(maxDecisions, fitDecisions)
          }
        }
      } else if (parsed.requestedMaxDecisions === undefined) {
        const fitDecisions = Math.floor(maxTotalWork / (mult * samples))
        if (fitDecisions >= 1) {
          maxDecisions = Math.min(maxDecisions, fitDecisions)
        }
      } else if (parsed.requestedSamples === undefined) {
        const fitSamples = Math.floor(maxTotalWork / (mult * maxDecisions))
        if (fitSamples >= 1) {
          samples = Math.min(samples, fitSamples)
        }
      }
    }

    const totalWork = mult * samples * maxDecisions
    if (totalWork > maxTotalWork) {
      return invalidToolInput(
        `Requested simulation work (${mult} * ${samples} * ${maxDecisions} = ${totalWork}) exceeds host limit (${maxTotalWork})`
      )
    }

    return { ok: true, samples, maxDecisions }
  }

  const observe = (): Effect.Effect<PlayerObservation<Obs>> =>
    readCommitted().pipe(
      Effect.map(({ snapshot, events }) =>
        detachValue(observeSnapshot(game, snapshot, viewer, events))
      )
    )

  const legalActions = (): Effect.Effect<readonly LegalActionGroup[]> =>
    observe().pipe(Effect.map((obs) => detachValue(obs.legalActions)))

  const actionChoices = (input: {
    readonly windowId: string
    readonly actionId: string
    readonly partial?: Readonly<Record<string, Json>>
  }): Effect.Effect<AgentToolResult<SelectionQueryResult>> =>
    Effect.gen(function* () {
      if (!isPlainRecord(input)) {
        return invalidToolInput("actionChoices requires an input object")
      }
      const rawWindowId = input.windowId
      const rawActionId = input.actionId
      const rawPartial = input.partial
      if (!isNonEmptyString(rawWindowId)) {
        return invalidToolInput("actionChoices requires a non-empty string windowId")
      }
      if (!isNonEmptyString(rawActionId)) {
        return invalidToolInput("actionChoices requires a non-empty string actionId")
      }
      let safePartial: Readonly<Record<string, Json>> = {}
      if (rawPartial !== undefined) {
        if (!isPlainRecord(rawPartial)) {
          return invalidToolInput("actionChoices partial selections must be a plain JSON object")
        }
        try {
          safePartial = cloneStrictJson(rawPartial as unknown as Json) as Readonly<
            Record<string, Json>
          >
        } catch {
          return invalidToolInput("actionChoices partial selections must be valid JSON")
        }
      }
      if (viewer._tag !== "Player") {
        return {
          ok: false as const,
          error: sanitizeErrorForViewer(
            game,
            new UnauthorizedParticipantError({
              playerId: viewer._tag,
              windowId: rawWindowId,
              allowedParticipants: []
            }),
            viewer
          )
        }
      }
      const { snapshot } = yield* readCommitted()
      return yield* queryActionChoices(
        game,
        snapshot,
        rawWindowId,
        viewer.playerId,
        rawActionId,
        safePartial
      ).pipe(
        Effect.map((value) => ({ ok: true as const, value: detachValue(value) })),
        Effect.catch((err) =>
          Effect.succeed({
            ok: false as const,
            error: sanitizeErrorForViewer(game, err, viewer)
          })
        )
      )
    })

  const inspect = () => ({
    gameId: game.id,
    gameVersion: game.version,
    dsl: projectGameDsl(game, { viewer })
  })

  const manifest = inspectGame(game)
  const explainRule = (ruleId: string): RuleExplanation | null => {
    if (typeof ruleId !== "string" || ruleId.length === 0) return null
    for (const r of manifest.rules) {
      if (r.id === ruleId) {
        return detachValue({
          id: r.id,
          kind: r.kind,
          description: r.description,
          source: r.source
        })
      }
    }
    if (Object.hasOwn(game.actions, ruleId)) {
      const a = game.actions[ruleId]!
      return detachValue({
        id: a.id,
        kind: "action",
        description: a.description,
        ...(a.source ? { source: a.source } : {})
      })
    }
    if (Object.hasOwn(game.decisions, ruleId)) {
      const d = game.decisions[ruleId]!
      return detachValue({
        id: d.id,
        kind: "decision",
        description: d.description,
        ...(d.source ? { source: d.source } : {})
      })
    }
    if (Object.hasOwn(game.predicates, ruleId)) {
      const p = game.predicates[ruleId]!
      return detachValue({
        id: p.id,
        kind: "predicate",
        description: p.description,
        ...(p.source ? { source: p.source } : {})
      })
    }
    if (Object.hasOwn(game.transitions, ruleId)) {
      const t = game.transitions[ruleId]!
      return detachValue({
        id: t.id,
        kind: "transition",
        description: t.description,
        ...(t.source ? { source: t.source } : {})
      })
    }
    if (Object.hasOwn(game.merges, ruleId)) {
      const m = game.merges[ruleId]!
      return detachValue({
        id: m.id,
        kind: "merge",
        description: m.description,
        ...(m.source ? { source: m.source } : {})
      })
    }
    if (Object.hasOwn(game.simulations, ruleId)) {
      const s = game.simulations[ruleId]!
      return detachValue({
        id: s.id,
        kind: "simulation",
        description: s.description,
        ...(s.source ? { source: s.source } : {})
      })
    }
    return null
  }

  const staticBeliefRequired =
    options.requireBeliefModel === true || gameRequiresBeliefModel(game)

  const simulate = (input?: {
    readonly samples?: number
    readonly baseSeed?: number
    readonly maxDecisions?: number
  }): Effect.Effect<AgentToolResult<RolloutSummary | BeliefRolloutSummary>> =>
    Effect.gen(function* () {
      const parsed = parseRolloutArgs(input, false)
      if (!parsed.ok) return parsed
      const budget = resolveWorkBudget(parsed, 1)
      if (!budget.ok) return budget
      const { samples, maxDecisions } = budget
      const { baseSeed } = parsed

      const { snapshot, events } = yield* readCommitted()
      const requiresBelief = viewer._tag !== "Privileged" && staticBeliefRequired

      if (requiresBelief) {
        const obs = detachValue(observeSnapshot(game, snapshot, viewer, events))
        if (!options.belief) {
          return {
            ok: false as const,
            error: sanitizeErrorForViewer(
              game,
              new MissingBeliefModelError({
                gameId: game.id,
                message:
                  "Cannot run agent.simulate on a game with hidden state or restricted visibility without an explicit BeliefSampler"
              }),
              viewer
            )
          }
        }
        return yield* runBeliefRollouts(game, obs, {
          belief: options.belief,
          samples,
          baseSeed,
          maxDecisions,
          policy: options.observingPolicy ?? observingRandomPolicy<Obs>(),
          evaluate
        }).pipe(
          Effect.map((value) => ({ ok: true as const, value: detachValue(value) })),
          Effect.catch((err) =>
            Effect.succeed({
              ok: false as const,
              error: sanitizeErrorForViewer(game, err, viewer)
            })
          )
        )
      }

      const rolloutSnapshot =
        viewer._tag === "Privileged"
          ? snapshot
          : normalizeSnapshotForViewerRollout(
              snapshot,
              observeSnapshot(game, snapshot, viewer, events)
            )

      const perspectivePlayerId =
        viewer._tag === "Player"
          ? viewer.playerId
          : rolloutSnapshot.pending[0]?.participants[0] ?? "P1"

      return yield* runRollouts(game, rolloutSnapshot, {
        samples,
        baseSeed,
        maxDecisions,
        policy: options.policy ?? randomPolicy<S>(),
        perspectivePlayerId,
        evaluate
      }).pipe(
        Effect.map((value) => ({ ok: true as const, value: detachValue(value) })),
        Effect.catch((err) =>
          Effect.succeed({
            ok: false as const,
            error: sanitizeErrorForViewer(game, err, viewer)
          })
        )
      )
    })

  const compare = (input: {
    readonly windowId: string
    readonly samples?: number
    readonly baseSeed?: number
    readonly maxDecisions?: number
  }): Effect.Effect<AgentToolResult<CompareActionsResult | BeliefCompareResult>> =>
    Effect.gen(function* () {
      const parsed = parseRolloutArgs(input, true)
      if (!parsed.ok) return parsed
      const windowId = parsed.windowId!
      const { baseSeed } = parsed

      if (viewer._tag !== "Player") {
        return {
          ok: false as const,
          error: sanitizeErrorForViewer(
            game,
            new UnauthorizedParticipantError({
              playerId: viewer._tag,
              windowId,
              allowedParticipants: []
            }),
            viewer
          )
        }
      }

      const { snapshot, events } = yield* readCommitted()
      const obs = detachValue(observeSnapshot(game, snapshot, viewer, events))
      const candidateList = obs.legalActions
        .filter((g) => g.windowId === windowId)
        .flatMap((g) =>
          g.payloads.map((p) => ({
            actionId: g.actionId,
            payload: p.payload,
            label: `${g.actionId}(${p.label})`
          }))
        )
      const budget = resolveWorkBudget(parsed, candidateList.length)
      if (!budget.ok) return budget
      const { samples, maxDecisions } = budget

      if (staticBeliefRequired) {
        if (!options.belief) {
          return {
            ok: false as const,
            error: sanitizeErrorForViewer(
              game,
              new MissingBeliefModelError({
                gameId: game.id,
                message:
                  "Cannot run agent.compare on a game with hidden state or restricted visibility without an explicit BeliefSampler"
              }),
              viewer
            )
          }
        }
        return yield* compareActionsFromObservation(game, obs, {
          windowId,
          candidates: candidateList,
          belief: options.belief,
          samples,
          baseSeed,
          maxDecisions,
          policy: options.observingPolicy ?? observingRandomPolicy<Obs>(),
          evaluate
        }).pipe(
          Effect.map((value) => ({ ok: true as const, value: detachValue(value) })),
          Effect.catch((err) =>
            Effect.succeed({
              ok: false as const,
              error: sanitizeErrorForViewer(game, err, viewer)
            })
          )
        )
      }

      const rolloutSnapshot = normalizeSnapshotForViewerRollout(snapshot, obs)

      return yield* compareActions(game, rolloutSnapshot, {
        windowId,
        candidates: candidateList,
        samples,
        baseSeed,
        maxDecisions,
        policy: options.policy ?? randomPolicy<S>(),
        perspectivePlayerId: viewer.playerId,
        evaluate
      }).pipe(
        Effect.map((value) => ({ ok: true as const, value: detachValue(value) })),
        Effect.catch((err) =>
          Effect.succeed({
            ok: false as const,
            error: sanitizeErrorForViewer(game, err, viewer)
          })
        )
      )
    })

  const commit = (input: {
    readonly commandId: string
    readonly windowId: string
    readonly actionId: string
    readonly payload: Json
  }): Effect.Effect<
    AgentToolResult<{
      readonly commandId: string
      readonly deduplicated: boolean
      readonly revision: number
      readonly logicalTime: number
    }>,
    never,
    ChanceService
  > =>
    Effect.gen(function* () {
      if (!isPlainRecord(input)) {
        return invalidToolInput("commit requires an input object")
      }
      const rawCommandId = input.commandId
      const rawWindowId = input.windowId
      const rawActionId = input.actionId
      const rawPayload = input.payload
      if (!isNonEmptyString(rawCommandId)) {
        return invalidToolInput("commit requires a non-empty string commandId")
      }
      if (!isNonEmptyString(rawWindowId)) {
        return invalidToolInput("commit requires a non-empty string windowId")
      }
      if (!isNonEmptyString(rawActionId)) {
        return invalidToolInput("commit requires a non-empty string actionId")
      }
      if (rawPayload === undefined) {
        return invalidToolInput("commit requires a JSON payload")
      }

      if (viewer._tag !== "Player") {
        return {
          ok: false as const,
          error: sanitizeErrorForViewer(
            game,
            new UnauthorizedParticipantError({
              playerId: viewer._tag,
              windowId: rawWindowId,
              allowedParticipants: []
            }),
            viewer
          )
        }
      }

      let safePayload: Json
      try {
        safePayload = cloneStrictJson(rawPayload)
      } catch {
        return {
          ok: false as const,
          error: {
            code: "ActionSchemaError",
            message: "Invalid action parameters"
          }
        }
      }

      return yield* session
        .submit({
          id: rawCommandId,
          windowId: rawWindowId,
          playerId: viewer.playerId,
          actionId: rawActionId,
          payload: safePayload
        })
        .pipe(
          Effect.flatMap((ack) =>
            observe().pipe(
              Effect.map((obs) => ({
                ok: true as const,
                value: {
                  commandId: ack.commandId,
                  deduplicated: ack.deduplicated,
                  revision: obs.revision,
                  logicalTime: obs.logicalTime
                }
              }))
            )
          ),
          Effect.catch((err) =>
            Effect.succeed({
              ok: false as const,
              error: sanitizeErrorForViewer(game, err, viewer)
            })
          )
        )
    })

  return {
    get viewer() {
      return freezeViewer(viewer)
    },
    toolDefinitions: detachValue(AGENT_TOOL_DEFINITIONS),
    observe,
    legalActions,
    actionChoices,
    inspect,
    explainRule,
    simulate,
    compare,
    commit
  }
}
