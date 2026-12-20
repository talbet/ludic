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
  type DynamicChanceSampler,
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

export interface TransitionContext {
  readonly instructionId: string
  readonly chance: DynamicChanceSampler
}

export interface TransitionSpec<S> {
  readonly id: string
  readonly description: string
  readonly source?: RuleSource
  readonly apply: (
    world: S,
    args: Json,
    context?: TransitionContext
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

export interface ParallelBranchOutcome<S> {
  readonly branchId: string
  readonly world: S
  readonly events: readonly GameEvent[]
}

export type MergeOutcome<S> =
  | {
      readonly ok: true
      readonly world: S
      readonly events?: readonly DomainEventInput[]
    }
  | {
      readonly ok: false
      readonly conflictingBranches: readonly string[]
      readonly reason: string
    }

export interface MergeContext<S = unknown> {
  readonly baseEncoded: Json
  readonly branchEncoded: Readonly<Record<string, Json>>
  readonly encodeWorld?: (world: S) => Json
}

export interface MergePolicySpec<S> {
  readonly id: string
  readonly description: string
  readonly source?: RuleSource
  readonly merge: (
    baseWorld: S,
    branches: readonly ParallelBranchOutcome<S>[],
    context?: MergeContext<S>
  ) => MergeOutcome<S>
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const deepValueEquals = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== typeof b) return false
  if (a instanceof Date && b instanceof Date) {
    return Object.is(a.getTime(), b.getTime())
  }
  if (a instanceof RegExp && b instanceof RegExp) {
    return a.source === b.source && a.flags === b.flags
  }
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    if (a.byteLength !== b.byteLength) return false
    const av = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
    const bv = new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
    for (let i = 0; i < av.length; i++) {
      if (av[i] !== bv[i]) return false
    }
    return true
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepValueEquals(a[i], b[i])) return false
    }
    return true
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a).filter((k) => a[k] !== undefined)
    const bKeys = Object.keys(b).filter((k) => b[k] !== undefined)
    if (aKeys.length !== bKeys.length) return false
    for (const k of aKeys) {
      if (!Object.hasOwn(b, k) || !deepValueEquals(a[k], b[k])) return false
    }
    return true
  }
  return false
}

const fieldChangedBetween = <S>(
  key: string,
  baseWorld: Record<string, unknown>,
  branchWorld: Record<string, unknown>,
  baseEncoded: Json | null,
  encodeWorld?: (world: S) => Json
): { readonly changed: boolean; readonly branchHas: boolean } => {
  const baseHas = Object.hasOwn(baseWorld, key) && baseWorld[key] !== undefined
  const branchHas = Object.hasOwn(branchWorld, key) && branchWorld[key] !== undefined

  // Prefer codec-backed single-field probe comparison so renamed keys (e.g. Schema.encodeKeys)
  // AND codec-backed types (DateFromString, BigInt, custom classes) are detected accurately (S18, S26).
  if (encodeWorld && baseEncoded !== null) {
    try {
      const probe: Record<string, unknown> = { ...baseWorld }
      if (branchHas) {
        probe[key] = branchWorld[key]
      } else {
        delete probe[key]
      }
      const probeEncoded = encodeWorld(probe as S)
      return {
        changed: !deepValueEquals(baseEncoded, probeEncoded),
        branchHas
      }
    } catch {
      // Single-field probe failed a cross-field refinement: NEVER read decoded key names out of
      // the encoded JSON (which may have renamed/swapped keys, S34). Fall back to decoded comparison.
    }
  }

  const changed =
    baseHas !== branchHas ||
    (baseHas && !deepValueEquals(baseWorld[key], branchWorld[key]))
  return { changed, branchHas }
}

export const MergePolicy = {
  /**
   * Merges parallel branches whose top-level world modifications are strictly disjoint.
   * Fails with a conflict if two or more branches modify the same top-level field.
   * Compares schema-encoded field values when merge context is available so codec-backed
   * types (such as `Schema.DateFromString` or `BigInt`) and renamed keys are tracked accurately.
   */
  disjointFields: <S extends Record<string, any>>(options: {
    readonly id: string
    readonly description: string
    readonly source?: RuleSource
  }): MergePolicySpec<S> => ({
    id: options.id,
    description: options.description,
    ...(options.source ? { source: options.source } : {}),
    merge: (baseWorld, branches, context) => {
      if (!isPlainObject(baseWorld)) {
        return {
          ok: false,
          conflictingBranches: branches.map((b) => b.branchId),
          reason: "disjointFields merge requires a plain object world"
        }
      }
      const baseEnc = context ? context.baseEncoded : null
      const merged: Record<string, unknown> = { ...baseWorld }
      const fieldWriters = new Map<string, string[]>()

      for (const branch of branches) {
        if (!isPlainObject(branch.world)) {
          return {
            ok: false,
            conflictingBranches: [branch.branchId],
            reason: `Branch "${branch.branchId}" produced a non-object world`
          }
        }
        const rawBranchEnc =
          context && Object.hasOwn(context.branchEncoded, branch.branchId)
            ? context.branchEncoded[branch.branchId]!
            : null
        const branchEncodedChanged =
          baseEnc !== null &&
          rawBranchEnc !== null &&
          !deepValueEquals(baseEnc, rawBranchEnc)
        if (baseEnc !== null && rawBranchEnc !== null && !branchEncodedChanged) {
          continue
        }

        let detectedFieldChanges = 0
        const allKeys = new Set([
          ...Object.keys(baseWorld),
          ...Object.keys(branch.world)
        ])
        for (const key of allKeys) {
          const { changed, branchHas } = fieldChangedBetween(
            key,
            baseWorld,
            branch.world,
            baseEnc,
            context?.encodeWorld
          )
          if (!changed) continue
          detectedFieldChanges++

          const writers = fieldWriters.get(key) ?? []
          writers.push(branch.branchId)
          fieldWriters.set(key, writers)

          if (writers.length > 1) {
            return {
              ok: false,
              conflictingBranches: [...writers],
              reason: `Parallel branches ${writers.map((w) => `"${w}"`).join(", ")} both modified field "${key}"`
            }
          }

          if (branchHas) {
            merged[key] = branch.world[key]
          } else {
            delete merged[key]
          }
        }

        // Never silently discard an encoded branch mutation when no decoded field mapping matched (S34)
        if (branchEncodedChanged && detectedFieldChanges === 0) {
          return {
            ok: false,
            conflictingBranches: [branch.branchId],
            reason: `Branch "${branch.branchId}" modified encoded world state that could not be mapped to decoded top-level fields; use MergePolicy.custom`
          }
        }
      }

      return { ok: true, world: merged as S }
    }
  }),

  /**
   * Merges parallel branches by applying changed top-level fields in declared branch order
   * (later branches overwrite earlier branches on overlapping fields).
   */
  byBranchOrder: <S extends Record<string, any>>(options: {
    readonly id: string
    readonly description: string
    readonly source?: RuleSource
  }): MergePolicySpec<S> => ({
    id: options.id,
    description: options.description,
    ...(options.source ? { source: options.source } : {}),
    merge: (baseWorld, branches, context) => {
      if (!isPlainObject(baseWorld)) {
        return {
          ok: false,
          conflictingBranches: branches.map((b) => b.branchId),
          reason: "byBranchOrder merge requires a plain object world"
        }
      }
      const baseEnc = context ? context.baseEncoded : null
      const merged: Record<string, unknown> = { ...baseWorld }
      for (const branch of branches) {
        if (!isPlainObject(branch.world)) {
          return {
            ok: false,
            conflictingBranches: [branch.branchId],
            reason: `Branch "${branch.branchId}" produced a non-object world`
          }
        }
        const rawBranchEnc =
          context && Object.hasOwn(context.branchEncoded, branch.branchId)
            ? context.branchEncoded[branch.branchId]!
            : null
        const branchEncodedChanged =
          baseEnc !== null &&
          rawBranchEnc !== null &&
          !deepValueEquals(baseEnc, rawBranchEnc)
        if (baseEnc !== null && rawBranchEnc !== null && !branchEncodedChanged) {
          continue
        }

        let detectedFieldChanges = 0
        const allKeys = new Set([
          ...Object.keys(baseWorld),
          ...Object.keys(branch.world)
        ])
        for (const key of allKeys) {
          const { changed, branchHas } = fieldChangedBetween(
            key,
            baseWorld,
            branch.world,
            baseEnc,
            context?.encodeWorld
          )
          if (!changed) continue
          detectedFieldChanges++
          if (branchHas) {
            merged[key] = branch.world[key]
          } else {
            delete merged[key]
          }
        }

        if (branchEncodedChanged && detectedFieldChanges === 0) {
          return {
            ok: false,
            conflictingBranches: [branch.branchId],
            reason: `Branch "${branch.branchId}" modified encoded world state that could not be mapped to decoded top-level fields; use MergePolicy.custom`
          }
        }
      }
      return { ok: true, world: merged as S }
    }
  }),

  /** Declares a custom domain-specific merge policy for `Flow.parallel`. */
  custom: <S>(spec: MergePolicySpec<S>): MergePolicySpec<S> => spec
} as const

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
  readonly merges?: readonly MergePolicySpec<S>[]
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
  readonly merges: Readonly<Record<string, MergePolicySpec<S>>>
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
    const merges = yield* indexById("merge", input.merges)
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
        case "Tick":
          if (!Number.isFinite(instr.amount) || instr.amount <= 0) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" requires a positive finite tick amount`
            })
          }
          break
        case "Interrupt":
          if (instr.predicateId !== null && !Object.hasOwn(predicates, instr.predicateId)) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" references unknown predicate "${instr.predicateId}"`
            })
          }
          if (!Object.hasOwn(decisions, instr.specId)) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" references unknown decision "${instr.specId}"`
            })
          }
          if (!Object.hasOwn(predicates, instr.cancelledPredicateId)) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" references unknown cancelledPredicateId "${instr.cancelledPredicateId}"`
            })
          }
          break
        case "Parallel":
          if (instr.branches.length < 2) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" requires at least 2 parallel branches`
            })
          }
          if (!Object.hasOwn(merges, instr.mergeId)) {
            return yield* new InvalidFlowProgramError({
              message: `Instruction "${instr.id}" references unknown merge policy "${instr.mergeId}"`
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
      merges,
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
    | "merge"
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
  readonly merges: readonly {
    readonly id: string
    readonly description: string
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
  collect("merge", Object.values(game.merges))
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
    merges: Object.values(game.merges).map((m) => ({
      id: m.id,
      description: m.description,
      ...(m.source ? { source: m.source } : {})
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

  if (manifest.merges.length > 0) {
    lines.push(
      "",
      "MERGES",
      ...manifest.merges.map((m) => `  - ${m.id}: ${m.description}`)
    )
  }

  if (manifest.dependencyGraph.nodes.length > 0) {
    lines.push("", formatDependencyGraphText(manifest.dependencyGraph))
  }

  return lines.join("\n")
}

export type DistributionOf<D> = D extends Distribution<infer A> ? A : never
