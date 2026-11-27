import { Effect, Schema } from "effect"
import {
  describeAction,
  type ActionManifest,
  type AnyActionSpec
} from "../actions/index.js"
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
  type DistributionManifest
} from "../probability/index.js"
import { InvalidFlowProgramError, type GameError } from "./errors.js"
import type {
  DomainEventInput,
  EventVisibility,
  GameEvent,
  Json,
  RuleSource,
  Viewer
} from "./types.js"

export interface PredicateSpec<S> {
  readonly id: string
  readonly description: string
  readonly source?: RuleSource
  readonly evaluate: (world: S) => boolean
}

export interface TransitionSpec<S> {
  readonly id: string
  readonly description: string
  readonly source?: RuleSource
  readonly apply: (
    world: S,
    args: Json
  ) => { readonly world: S; readonly events?: readonly DomainEventInput[] }
}

export interface DecisionSpec<S> {
  readonly id: string
  readonly description: string
  readonly source?: RuleSource
  readonly participants: (world: S) => readonly string[]
  readonly actions: readonly string[]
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

    // Cross-validate every decision's action references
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
        case "Decision":
          if (!Object.hasOwn(decisions, instr.specId)) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" references unknown decision "${instr.specId}"`
            })
          }
          break
        case "Transition":
          if (!Object.hasOwn(transitions, instr.transitionId)) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" references unknown transition "${instr.transitionId}"`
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
      ...(input.information ? { information: input.information } : {}),
      ...(input.formatWorld ? { formatWorld: input.formatWorld } : {}),
      ...(input.getOutcome ? { getOutcome: input.getOutcome } : {})
    }
  })

export const defineGameSync = <S, Obs = S>(
  input: GameDefinitionInput<S, Obs>
): GameDefinition<S, Obs> => Effect.runSync(defineGame(input))

export interface RuleReference {
  readonly kind: "action" | "decision" | "predicate" | "transition" | "chanceHandler"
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
  readonly distributions: readonly DistributionManifest[]
  readonly rules: readonly RuleReference[]
}

export const inspectGame = <S, Obs>(game: GameDefinition<S, Obs>): GameManifest => {
  const rules: RuleReference[] = []

  const collect = (
    kind: RuleReference["kind"],
    record: Readonly<Record<string, { readonly id: string; readonly description: string; readonly source?: RuleSource }>>
  ): void => {
    for (const item of Object.values(record)) {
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

  collect("action", game.actions)
  collect("decision", game.decisions)
  collect("predicate", game.predicates)
  collect("transition", game.transitions)
  collect("chanceHandler", game.chanceHandlers)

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
    distributions: Object.values(game.distributions).map(describeDistribution),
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

  return lines.join("\n")
}

export type DistributionOf<D> = D extends Distribution<infer A> ? A : never
