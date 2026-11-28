import { Effect, Schema } from "effect"
import {
  describeAction,
  type ActionManifest,
  type AnyActionSpec
} from "../actions/index.js"
import {
  buildDependencyGraph,
  formatDependencyGraphText,
  type EventHandler,
  type MechanicDependencyGraph,
  type MechanicProducerSpec,
  type ReplacementRule,
  type TriggerRule
} from "../events/index.js"
import {
  compileFlow,
  formatFlowProgram,
  type FlowNode,
  type FlowProgram
} from "../flow/index.js"
import {
  describeDistribution,
  type AnyDistribution,
  type Distribution,
  type DistributionManifest,
  type PrngState
} from "../probability/index.js"
import { InvalidFlowProgramError, type GameError } from "./errors.js"
import type {
  DomainEventInput,
  EventVisibility,
  GameEvent,
  Json,
  RevisionPolicy,
  RuleSource,
  Snapshot,
  SnapshotStatus,
  Viewer,
  WindowMode,
  WindowVisibility
} from "./types.js"

export interface PredicateSpec<S> {
  readonly id: string
  readonly description: string
  readonly source?: RuleSource
  readonly evaluate: (world: S) => boolean
}

export type TransitionApplyOutput<S> = {
  readonly world: S
  readonly events?: readonly DomainEventInput[]
}

export interface TransitionSpec<S> {
  readonly id: string
  readonly description: string
  readonly source?: RuleSource
  readonly apply: (
    world: S,
    args: Json
  ) =>
    | TransitionApplyOutput<S>
    | Effect.Effect<TransitionApplyOutput<S>, GameError>
}

export interface NestedSimulationPolicy<ChildS> {
  readonly name: string
  readonly choose: (context: {
    readonly game: GameDefinition<ChildS, any>
    readonly snapshot: Snapshot<ChildS>
    readonly playerId: string
    readonly legalActions: readonly {
      readonly windowId: string
      readonly actionId: string
      readonly description: string
      readonly payloads: readonly { readonly payload: Json; readonly label: string }[]
      readonly truncated: boolean
    }[]
    readonly prng: PrngState
  }) => {
    readonly choice: {
      readonly windowId: string
      readonly actionId: string
      readonly payload: Json
    } | null
    readonly nextPrng: PrngState
  }
}

export interface SimulationSpec<ParentS, ChildS = any, Result = any> {
  readonly id: string
  readonly description: string
  readonly source?: RuleSource
  readonly childGame: GameDefinition<ChildS, any>
  readonly createChildWorld: (parentWorld: ParentS) => ChildS
  readonly extractResult: (
    childSnapshot: Snapshot<ChildS>,
    childEvents: readonly GameEvent[]
  ) => Result
  readonly applyResult: (
    parentWorld: ParentS,
    result: Result,
    meta: {
      readonly childStatus: SnapshotStatus
      readonly childEventCount: number
      readonly childEvents: readonly GameEvent[]
    }
  ) => TransitionApplyOutput<ParentS>
  readonly stepBudget?: number
  readonly maxDecisions?: number
  readonly policy?: NestedSimulationPolicy<ChildS>
  /** When true, appends child events (prefixed `sim:<id>:<type>`) to parent event trace. Default: false. */
  readonly includeChildTrace?: boolean
  /**
   * Visibility policy for appended raw child trace events when `includeChildTrace` is true.
   * - `"privileged"` (default): raw child trace events are always restricted to Privileged viewers.
   * - `"inherit"`: preserves each child event's visibility ONLY when the child game has no hidden state,
   *   no custom `projectEvent`, no private decisions, and emitted no non-public events.
   */
  readonly childTraceVisibility?: "privileged" | "inherit"
}

export type CompletionPolicy =
  | { readonly _tag: "All" }
  | { readonly _tag: "Quorum"; readonly count: number }
  | { readonly _tag: "FirstValid" }
  | { readonly _tag: "DeadlineOnly" }

export const CompletionPolicy = {
  all: { _tag: "All" } as const,
  quorum: (count: number): CompletionPolicy => ({ _tag: "Quorum", count }),
  firstValid: { _tag: "FirstValid" } as const,
  deadlineOnly: { _tag: "DeadlineOnly" } as const
} as const

export type TimeoutPolicy<S> =
  | { readonly _tag: "Pass" }
  | {
      readonly _tag: "DefaultAction"
      readonly actionId: string
      readonly payload: (world: S, playerId: string) => Json
    }

export const TimeoutPolicy = {
  pass: { _tag: "Pass" } as const,
  defaultAction: <S>(
    actionId: string,
    payload: (world: S, playerId: string) => Json
  ): TimeoutPolicy<S> => ({
    _tag: "DefaultAction",
    actionId,
    payload
  })
} as const

export interface ResolvedSubmission {
  readonly commandId: string
  readonly playerId: string
  readonly actionId: string
  readonly payload: Json
  readonly decodedPayload: unknown
  readonly order: number
  readonly timedOut: boolean
}

export interface JointResolutionContext {
  readonly windowId: string
  readonly participants: readonly string[]
  readonly timedOutPlayers: readonly string[]
  readonly resolvedBy: "completion" | "deadline"
}

export interface DecisionSpec<S> {
  readonly id: string
  readonly description: string
  readonly source?: RuleSource
  readonly participants: (world: S) => readonly string[]
  readonly actions: readonly string[]
  readonly mode?: WindowMode
  readonly visibility?: WindowVisibility
  readonly revisionPolicy?: RevisionPolicy
  readonly completion?: CompletionPolicy
  readonly deadlineAtMs?: (world: S) => number | null
  readonly timeoutPolicy?: TimeoutPolicy<S>
  readonly resolveJoint?: (
    world: S,
    submissions: readonly ResolvedSubmission[],
    context: JointResolutionContext
  ) => { readonly world: S; readonly events?: readonly DomainEventInput[] }
}

export interface ChanceHandlerSpec<S, A = any> {
  readonly id: string
  readonly description: string
  readonly source?: RuleSource
  readonly chanceEventVisibility?:
    | EventVisibility
    | ((world: S, outcome: A) => EventVisibility)
  readonly apply: (
    world: S,
    outcome: A
  ) => { readonly world: S; readonly events?: readonly DomainEventInput[] }
}

export interface SafeErrorView {
  readonly code: string
  readonly message: string
}

export interface InformationPolicy<S, Obs = Json> {
  readonly hasHiddenState: boolean
  readonly observeWorld: (world: S, viewer: Viewer) => Obs
  readonly formatObservation?: (observation: Obs, viewer: Viewer) => string
  readonly projectEvent?: (event: GameEvent, viewer: Viewer) => GameEvent | null
  readonly sanitizeError?: (error: GameError, viewer: Viewer) => SafeErrorView
}

export interface GameDefinitionInput<S, Obs = S> {
  readonly id: string
  readonly version: string
  readonly description: string
  readonly worldSchema: Schema.Codec<S, Json, never, never>
  readonly initialWorld: () => S
  readonly flow: FlowNode
  readonly actions: readonly AnyActionSpec<S>[]
  readonly decisions: readonly DecisionSpec<S>[]
  readonly predicates?: readonly PredicateSpec<S>[]
  readonly transitions?: readonly TransitionSpec<S>[]
  readonly distributions?: readonly AnyDistribution[]
  readonly chanceHandlers?: readonly ChanceHandlerSpec<S, any>[]
  readonly simulations?: readonly SimulationSpec<S, any, any>[]
  readonly producers?: readonly MechanicProducerSpec[]
  readonly eventHandlers?: readonly EventHandler<S>[]
  readonly replacements?: readonly ReplacementRule<S>[]
  readonly triggers?: readonly TriggerRule<S>[]
  readonly information?: InformationPolicy<S, Obs>
  readonly formatWorld?: (world: S) => string
  readonly getOutcome?: (world: S) => {
    readonly winner: string | null
    readonly isDraw: boolean
    readonly scores?: Readonly<Record<string, number>>
    readonly summary: string
  }
}

export interface GameDefinition<S, Obs = S> {
  readonly id: string
  readonly version: string
  readonly description: string
  readonly worldSchema: Schema.Codec<S, Json, never, never>
  readonly initialWorld: () => S
  readonly program: FlowProgram
  readonly actions: Readonly<Record<string, AnyActionSpec<S>>>
  readonly decisions: Readonly<Record<string, DecisionSpec<S>>>
  readonly predicates: Readonly<Record<string, PredicateSpec<S>>>
  readonly transitions: Readonly<Record<string, TransitionSpec<S>>>
  readonly distributions: Readonly<Record<string, AnyDistribution>>
  readonly chanceHandlers: Readonly<Record<string, ChanceHandlerSpec<S, any>>>
  readonly simulations: Readonly<Record<string, SimulationSpec<S, any, any>>>
  readonly producers: readonly MechanicProducerSpec[]
  readonly eventHandlers: readonly EventHandler<S>[]
  readonly replacements: readonly ReplacementRule<S>[]
  readonly triggers: readonly TriggerRule<S>[]
  readonly information?: InformationPolicy<S, Obs>
  readonly formatWorld?: (world: S) => string
  readonly getOutcome?: GameDefinitionInput<S, Obs>["getOutcome"]
}

const indexById = <T extends { readonly id: string }>(
  kind: string,
  items: readonly T[] | undefined
): Effect.Effect<Record<string, T>, InvalidFlowProgramError> =>
  Effect.suspend(() => {
    const out: Record<string, T> = {}
    for (const item of items ?? []) {
      if (item.id.trim().length === 0) {
        return Effect.fail(
          new InvalidFlowProgramError({
            message: `${kind} ID must be a non-empty string`
          })
        )
      }
      if (Object.hasOwn(out, item.id)) {
        return Effect.fail(
          new InvalidFlowProgramError({
            message: `Duplicate ${kind} ID: "${item.id}"`
          })
        )
      }
      out[item.id] = item
    }
    return Effect.succeed(out)
  })

export const defineGame = <S, Obs = S>(
  input: GameDefinitionInput<S, Obs>
): Effect.Effect<GameDefinition<S, Obs>, InvalidFlowProgramError> =>
  Effect.gen(function* () {
    if (input.id.trim().length === 0) {
      return yield* new InvalidFlowProgramError({
        message: "Game id must be a non-empty string"
      })
    }
    if (input.version.trim().length === 0) {
      return yield* new InvalidFlowProgramError({
        message: "Game version must be a non-empty string"
      })
    }

    const program = yield* compileFlow(input.flow)
    const actions = yield* indexById("action", input.actions)
    const decisions = yield* indexById("decision", input.decisions)
    const predicates = yield* indexById("predicate", input.predicates)
    const transitions = yield* indexById("transition", input.transitions)
    const distributions = yield* indexById("distribution", input.distributions)
    const chanceHandlers = yield* indexById("chanceHandler", input.chanceHandlers)
    const simulations = yield* indexById("simulation", input.simulations)
    // Validate unique IDs for declared triggers, replacements, event handlers, and producers
    yield* indexById("producer", input.producers)
    yield* indexById("eventHandler", input.eventHandlers)
    yield* indexById("replacement", input.replacements)
    yield* indexById("trigger", input.triggers)

    // Cross-validate every decision's action references and collective policies
    for (const dec of Object.values(decisions)) {
      if (dec.actions.length === 0) {
        return yield* new InvalidFlowProgramError({
          message: `Decision "${dec.id}" must allow at least one action`
        })
      }
      for (const actionId of dec.actions) {
        if (!Object.hasOwn(actions, actionId)) {
          return yield* new InvalidFlowProgramError({
            message: `Decision "${dec.id}" references unknown action "${actionId}"`
          })
        }
      }
      const decMode = dec.mode ?? "single"
      if (decMode === "simultaneous" && !dec.resolveJoint) {
        return yield* new InvalidFlowProgramError({
          message: `Simultaneous decision "${dec.id}" must define resolveJoint for explicit conflict resolution`
        })
      }
      if (
        decMode !== "simultaneous" &&
        dec.completion !== undefined &&
        dec.completion._tag !== "FirstValid"
      ) {
        return yield* new InvalidFlowProgramError({
          message: `Decision "${dec.id}" with mode "${decMode}" only supports FirstValid completion, got "${dec.completion._tag}"`
        })
      }
      if (dec.completion?._tag === "DeadlineOnly" && !dec.deadlineAtMs) {
        return yield* new InvalidFlowProgramError({
          message: `Decision "${dec.id}" with DeadlineOnly completion must configure deadlineAtMs`
        })
      }
      if (
        dec.completion &&
        dec.completion._tag === "Quorum" &&
        (!Number.isInteger(dec.completion.count) || dec.completion.count <= 0)
      ) {
        return yield* new InvalidFlowProgramError({
          message: `Decision "${dec.id}" Quorum completion requires a positive integer count`
        })
      }
      if (
        dec.timeoutPolicy &&
        dec.timeoutPolicy._tag === "DefaultAction" &&
        !dec.actions.includes(dec.timeoutPolicy.actionId)
      ) {
        return yield* new InvalidFlowProgramError({
          message: `Decision "${dec.id}" timeoutPolicy DefaultAction "${dec.timeoutPolicy.actionId}" is not in allowed actions`
        })
      }
    }

    // Cross-validate every flow instruction's registry references
    for (const instr of Object.values(program.instructions)) {
      switch (instr._tag) {
        case "Branch":
        case "Until":
          if (!Object.hasOwn(predicates, instr.predicateId)) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" references unknown predicate "${instr.predicateId}"`
            })
          }
          break
        case "Decision": {
          if (!Object.hasOwn(decisions, instr.specId)) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" references unknown decision "${instr.specId}"`
            })
          }
          const dec = decisions[instr.specId]!
          const actualMode = dec.mode ?? "single"
          if (instr.expectedMode && actualMode !== instr.expectedMode) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" expects decision "${instr.specId}" to have mode "${instr.expectedMode}", got "${actualMode}"`
            })
          }
          break
        }
        case "Transition":
          if (!Object.hasOwn(transitions, instr.transitionId)) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" references unknown transition "${instr.transitionId}"`
            })
          }
          break
        case "Simulate":
          if (!Object.hasOwn(simulations, instr.simulationId)) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" references unknown simulation "${instr.simulationId}"`
            })
          }
          break
        case "Chance":
          if (!Object.hasOwn(distributions, instr.distributionId)) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" references unknown distribution "${instr.distributionId}"`
            })
          }
          if (!Object.hasOwn(chanceHandlers, instr.handlerId)) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" references unknown chance handler "${instr.handlerId}"`
            })
          }
          break
        case "Sequence":
        case "Repeat":
        case "Complete":
          break
      }
    }

    return {
      id: input.id,
      version: input.version,
      description: input.description,
      worldSchema: input.worldSchema,
      initialWorld: input.initialWorld,
      program,
      actions,
      decisions,
      predicates,
      transitions,
      distributions,
      chanceHandlers,
      simulations,
      producers: [...(input.producers ?? [])],
      eventHandlers: [...(input.eventHandlers ?? [])],
      replacements: [...(input.replacements ?? [])],
      triggers: [...(input.triggers ?? [])],
      ...(input.information ? { information: input.information } : {}),
      ...(input.formatWorld ? { formatWorld: input.formatWorld } : {}),
      ...(input.getOutcome ? { getOutcome: input.getOutcome } : {})
    }
  })

export const defineGameSync = <S, Obs = S>(
  input: GameDefinitionInput<S, Obs>
): GameDefinition<S, Obs> => Effect.runSync(defineGame(input))

export interface RuleReference {
  readonly kind:
    | "action"
    | "decision"
    | "predicate"
    | "transition"
    | "chanceHandler"
    | "simulation"
    | "trigger"
    | "replacement"
    | "eventHandler"
  readonly id: string
  readonly description: string
  readonly source: RuleSource
}

export interface GameManifest {
  readonly id: string
  readonly version: string
  readonly description: string
  readonly hasHiddenInformation: boolean
  readonly flow: FlowProgram
  readonly actions: readonly ActionManifest[]
  readonly decisions: readonly {
    readonly id: string
    readonly description: string
    readonly actions: readonly string[]
    readonly mode: WindowMode
    readonly visibility: WindowVisibility
    readonly revisionPolicy: RevisionPolicy
    readonly source?: RuleSource
  }[]
  readonly predicates: readonly {
    readonly id: string
    readonly description: string
    readonly source?: RuleSource
  }[]
  readonly transitions: readonly {
    readonly id: string
    readonly description: string
    readonly source?: RuleSource
  }[]
  readonly simulations: readonly {
    readonly id: string
    readonly description: string
    readonly childGameId: string
    readonly childGameVersion: string
    readonly source?: RuleSource
  }[]
  readonly distributions: readonly DistributionManifest[]
  readonly dependencyGraph: MechanicDependencyGraph
  readonly rules: readonly RuleReference[]
}

export const inspectGame = <S, Obs>(game: GameDefinition<S, Obs>): GameManifest => {
  const rules: RuleReference[] = []

  const collect = (
    kind: RuleReference["kind"],
    items: readonly { readonly id: string; readonly description: string; readonly source?: RuleSource }[]
  ): void => {
    for (const item of items) {
      if (item.source) {
        rules.push({
          kind,
          id: item.id,
          description: item.description,
          source: item.source
        })
      }
    }
  }

  collect("action", Object.values(game.actions))
  collect("decision", Object.values(game.decisions))
  collect("predicate", Object.values(game.predicates))
  collect("transition", Object.values(game.transitions))
  collect("chanceHandler", Object.values(game.chanceHandlers))
  collect("simulation", Object.values(game.simulations))
  collect("eventHandler", game.eventHandlers)
  collect("replacement", game.replacements)
  collect("trigger", game.triggers)

  const dependencyGraph = buildDependencyGraph({
    producers: game.producers,
    handlers: game.eventHandlers,
    replacements: game.replacements,
    triggers: game.triggers
  })

  return {
    id: game.id,
    version: game.version,
    description: game.description,
    hasHiddenInformation: game.information?.hasHiddenState ?? false,
    flow: game.program,
    actions: Object.values(game.actions).map(describeAction),
    decisions: Object.values(game.decisions).map((d) => ({
      id: d.id,
      description: d.description,
      actions: d.actions,
      mode: d.mode ?? "single",
      visibility: d.visibility ?? "public",
      revisionPolicy: d.revisionPolicy ?? "locked",
      ...(d.source ? { source: d.source } : {})
    })),
    predicates: Object.values(game.predicates).map((p) => ({
      id: p.id,
      description: p.description,
      ...(p.source ? { source: p.source } : {})
    })),
    transitions: Object.values(game.transitions).map((t) => ({
      id: t.id,
      description: t.description,
      ...(t.source ? { source: t.source } : {})
    })),
    simulations: Object.values(game.simulations).map((s) => ({
      id: s.id,
      description: s.description,
      childGameId: s.childGame.id,
      childGameVersion: s.childGame.version,
      ...(s.source ? { source: s.source } : {})
    })),
    distributions: Object.values(game.distributions).map(describeDistribution),
    dependencyGraph,
    rules
  }
}

export const projectGameSummary = <S, Obs>(game: GameDefinition<S, Obs>): string => {
  const manifest = inspectGame(game)
  const lines: string[] = [
    `GAME ${manifest.id} v${manifest.version}${manifest.hasHiddenInformation ? " [hidden-information]" : ""}`,
    `  ${manifest.description}`,
    "",
    "FLOW",
    ...formatFlowProgram(manifest.flow)
      .split("\n")
      .map((l) => `  ${l}`),
    "",
    "ACTIONS",
    ...manifest.actions.map((a) => {
      const steps =
        a.selections.length > 0
          ? ` [selections: ${a.selections.map((s) => `${s.name}:${s.kind}`).join(" -> ")}]`
          : ""
      return `  - ${a.id}: ${a.description}${steps}`
    })
  ]

  if (manifest.distributions.length > 0) {
    lines.push(
      "",
      "CHANCE",
      ...manifest.distributions.map(
        (d) =>
          `  - ${d.id} (${d.kind}): ${d.description}` +
          (d.exactSupportSize !== null ? ` [support=${d.exactSupportSize}]` : "")
      )
    )
  }

  if (manifest.simulations.length > 0) {
    lines.push(
      "",
      "SIMULATIONS",
      ...manifest.simulations.map(
        (s) =>
          `  - ${s.id} -> ${s.childGameId} v${s.childGameVersion}: ${s.description}`
      )
    )
  }

  if (manifest.dependencyGraph.nodes.length > 0) {
    lines.push("", formatDependencyGraphText(manifest.dependencyGraph))
  }

  return lines.join("\n")
}

export type DistributionOf<D> = D extends Distribution<infer A> ? A : never
