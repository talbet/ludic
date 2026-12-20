import { Effect, Match } from "effect"
import { ChanceError, TriggerBudgetExceededError } from "../core/errors.js"
import {
  cloneStrictJson,
  EventVisibility as EventVisibilityConstructors,
  type DomainEventInput,
  type EventVisibility,
  type Json,
  type RuleSource
} from "../core/types.js"
import type { DynamicChanceSampler } from "../probability/index.js"

// ---------------------------------------------------------------------------
// Deterministic Event & Trigger Queue Primitives
// ---------------------------------------------------------------------------

/**
 * Input used to enqueue a deterministic triggerable event.
 */
export interface QueuedTriggerInput {
  readonly type: string
  readonly payload?: Json
  /** Virtual simulation timestamp (ascending order). Defaults to current virtualTime or 0. */
  readonly virtualTime?: number
  /** Higher priority resolves first within the same virtualTime. Defaults to 0. */
  readonly priority?: number
  readonly sourceRuleId?: string
  readonly source?: RuleSource
  readonly visibility?: EventVisibility
}

/**
 * Fully materialized deterministic event in the priority queue.
 */
export interface TriggerEvent {
  readonly id: string
  readonly type: string
  readonly payload: Json
  readonly virtualTime: number
  readonly priority: number
  readonly insertionSeq: number
  readonly sourceRuleId?: string
  readonly source?: RuleSource
  readonly visibility?: EventVisibility
}

/**
 * Outcome returned by a ReplacementRule before an event resolves.
 */
export type ReplacementOutcome =
  | { readonly _tag: "Keep" }
  | { readonly _tag: "Cancel"; readonly reason?: string; readonly publicReason?: string }
  | {
      readonly _tag: "Replace"
      readonly events: readonly QueuedTriggerInput[]
      readonly reason?: string
      /** Optional safe reason string exposed in public `EventReplaced` diagnostics. */
      readonly publicReason?: string
      /** Must be explicitly set to `true` to override/widen a restricted visibility on the intercepted event. */
      readonly allowVisibilityOverride?: boolean
    }

/**
 * Helper constructors for `ReplacementOutcome`.
 */
export const Replacement = {
  keep: { _tag: "Keep" } as const,
  cancel: (
    reason?: string,
    options?: { readonly publicReason?: string }
  ): ReplacementOutcome => ({
    _tag: "Cancel",
    ...(reason !== undefined ? { reason } : {}),
    ...(options?.publicReason !== undefined ? { publicReason: options.publicReason } : {})
  }),
  replace: (
    events: readonly QueuedTriggerInput[],
    reason?: string,
    options?: { readonly allowVisibilityOverride?: boolean; readonly publicReason?: string }
  ): ReplacementOutcome => ({
    _tag: "Replace",
    events,
    ...(reason !== undefined ? { reason } : {}),
    ...(options?.publicReason !== undefined ? { publicReason: options.publicReason } : {}),
    ...(options?.allowVisibilityOverride ? { allowVisibilityOverride: true } : {})
  })
} as const

/**
 * Rule that can intercept, modify/replace, or cancel an event before it resolves.
 */
export interface ReplacementRule<S> {
  readonly id: string
  readonly description: string
  readonly onEvent: string | readonly string[]
  /** Higher priority replacement rules run first. Defaults to 0. */
  readonly priority?: number
  /** Optional declared event types produced when replacing (for dependency graph inspection). */
  readonly produces?: readonly string[]
  readonly source?: RuleSource
  readonly condition?: (world: S, event: TriggerEvent) => boolean
  readonly apply: (world: S, event: TriggerEvent) => ReplacementOutcome
}

export type TriggerQueueError = TriggerBudgetExceededError | ChanceError

export interface EventHandlerContext {
  readonly virtualTime: number
  readonly processedEvents: number
  readonly chance?: DynamicChanceSampler
}

export interface EventHandlerResult<S> {
  readonly world: S
  readonly emittedEvents?: readonly QueuedTriggerInput[]
  readonly domainEvents?: readonly DomainEventInput[]
  readonly stop?: boolean
}

/**
 * Primary deterministic handler for a queued event type.
 */
export interface EventHandler<S> {
  readonly id: string
  readonly description: string
  readonly eventType: string
  /** Optional declared follow-up event types emitted by this handler (for dependency graph inspection). */
  readonly emits?: readonly string[]
  readonly source?: RuleSource
  readonly apply: (
    world: S,
    event: TriggerEvent,
    context: EventHandlerContext
  ) =>
    | EventHandlerResult<S>
    | Effect.Effect<EventHandlerResult<S>, TriggerQueueError>
}

/**
 * Execution context passed to reactive triggers.
 */
export interface TriggerExecutionContext<S> {
  /**
   * Under `simultaneousSemantics: "snapshot"`, all triggers firing on the same event at the
   * same priority observe this shared pre-batch snapshot; under `"sequential"`, this equals `world`.
   */
  readonly snapshotWorld: S
  readonly virtualTime: number
  readonly processedEvents: number
  readonly chance?: DynamicChanceSampler
}

/**
 * Result returned by a reactive trigger rule.
 */
export interface TriggerEffectResult<S> {
  readonly world: S
  readonly emittedEvents?: readonly QueuedTriggerInput[]
  readonly domainEvents?: readonly DomainEventInput[]
}

/**
 * Reactive rule that fires after a matching event commits.
 */
export interface TriggerRule<S> {
  readonly id: string
  readonly description: string
  readonly onEvent: string | readonly string[]
  /** Higher priority triggers run first. Defaults to 0. */
  readonly priority?: number
  /** Optional declared follow-up event types emitted by this trigger (for dependency graph inspection). */
  readonly produces?: readonly string[]
  readonly source?: RuleSource
  readonly condition?: (world: S, event: TriggerEvent) => boolean
  readonly apply: (
    world: S,
    event: TriggerEvent,
    context: TriggerExecutionContext<S>
  ) =>
    | TriggerEffectResult<S>
    | Effect.Effect<TriggerEffectResult<S>, TriggerQueueError>
}

/**
 * Deterministic scheduling, snapshot, tie-breaking, and budget policy for `resolveTriggerQueue`.
 */
export interface TriggerQueuePolicy {
  /** Maximum events popped and processed before triggering budget guard. Default: 500. */
  readonly maxEvents?: number
  /** Maximum chained replacement passes per event. Default: 32. */
  readonly maxReplacementDepth?: number
  /**
   * `"sequential"` (default): each trigger evaluates condition & receives the latest updated world.
   * `"snapshot"`: triggers matching an event at the same priority evaluate conditions against and
   * receive a shared pre-batch `snapshotWorld` in `context.snapshotWorld`.
   */
  readonly simultaneousSemantics?: "sequential" | "snapshot"
  /** Deterministic tie-breaker when `virtualTime` and `priority` are equal. Default: `"fifo"`. */
  readonly tieBreak?: "fifo" | "ruleId"
  /**
   * `"error"` (default): fail with `TriggerBudgetExceededError`.
   * `"stalemate"`: return `{ status: "stalemate", ... }` explicitly (never a silent victory).
   */
  readonly onBudgetExceeded?: "error" | "stalemate"
  /** Whether to automatically record each resolved trigger event in `trace`. Default: true. */
  readonly recordResolvedEvents?: boolean
}

/**
 * Input configuration for `resolveTriggerQueue`.
 */
export interface TriggerQueueInput<S> {
  readonly world: S
  readonly initialEvents: readonly QueuedTriggerInput[]
  readonly handlers?: readonly EventHandler<S>[]
  readonly replacements?: readonly ReplacementRule<S>[]
  readonly triggers?: readonly TriggerRule<S>[]
  readonly isTerminal?: (world: S) => boolean
  readonly policy?: TriggerQueuePolicy
  /** Optional recorded dynamic chance sampler forwarded to handlers and triggers. */
  readonly chance?: DynamicChanceSampler
}

/**
 * Deterministic outcome of running the event/trigger queue.
 */
export interface TriggerResolutionResult<S> {
  readonly status: "drained" | "terminal" | "stalemate"
  readonly world: S
  readonly trace: readonly DomainEventInput[]
  readonly processedEvents: number
  readonly virtualTime: number
  readonly remainingQueue: readonly TriggerEvent[]
}

const matchesEventType = (
  matcher: string | readonly string[],
  eventType: string
): boolean =>
  typeof matcher === "string"
    ? matcher === "*" || matcher === eventType
    : matcher.includes("*") || matcher.includes(eventType)

const compareQueuedEvents = (
  a: TriggerEvent,
  b: TriggerEvent,
  tieBreak: "fifo" | "ruleId"
): number => {
  if (a.virtualTime !== b.virtualTime) return a.virtualTime - b.virtualTime
  if (a.priority !== b.priority) return b.priority - a.priority
  if (tieBreak === "ruleId") {
    const aRule = a.sourceRuleId ?? ""
    const bRule = b.sourceRuleId ?? ""
    if (aRule !== bRule) return aRule < bRule ? -1 : 1
  }
  return a.insertionSeq - b.insertionSeq
}

const popHighestPriority = (
  queue: TriggerEvent[],
  tieBreak: "fifo" | "ruleId"
): TriggerEvent => {
  let bestIndex = 0
  for (let i = 1; i < queue.length; i++) {
    if (compareQueuedEvents(queue[i]!, queue[bestIndex]!, tieBreak) < 0) {
      bestIndex = i
    }
  }
  const [item] = queue.splice(bestIndex, 1)
  return item!
}

/**
 * Deterministically drains a priority event queue with replacement rules, cancellation,
 * primary event handlers, ordered reactive triggers, snapshot semantics, and explicit
 * cycle/budget guards.
 */
export const resolveTriggerQueue = <S>(
  input: TriggerQueueInput<S>
): Effect.Effect<TriggerResolutionResult<S>, TriggerQueueError> =>
  Effect.gen(function* () {
    const maxEvents = input.policy?.maxEvents ?? 500
    const maxReplacementDepth = input.policy?.maxReplacementDepth ?? 32
    const simultaneousSemantics = input.policy?.simultaneousSemantics ?? "sequential"
    const tieBreak = input.policy?.tieBreak ?? "fifo"
    const onBudgetExceeded = input.policy?.onBudgetExceeded ?? "error"
    const recordResolvedEvents = input.policy?.recordResolvedEvents ?? true

    if (!Number.isInteger(maxEvents) || maxEvents <= 0) {
      return yield* new TriggerBudgetExceededError({
        limit: 0,
        lastEventType: "none",
        processedEvents: 0,
        message: `TriggerQueuePolicy.maxEvents must be a positive integer, got ${String(maxEvents)}`
      })
    }

    if (!Number.isInteger(maxReplacementDepth) || maxReplacementDepth <= 0) {
      return yield* new TriggerBudgetExceededError({
        limit: 0,
        lastEventType: "none",
        processedEvents: 0,
        message: `TriggerQueuePolicy.maxReplacementDepth must be a positive integer, got ${String(maxReplacementDepth)}`
      })
    }

    for (const rep of input.replacements ?? []) {
      if (rep.priority !== undefined && !Number.isFinite(rep.priority)) {
        return yield* new TriggerBudgetExceededError({
          limit: maxEvents,
          lastEventType: "none",
          processedEvents: 0,
          message: `ReplacementRule "${rep.id}" has non-finite priority: ${String(rep.priority)}`
        })
      }
    }

    for (const trig of input.triggers ?? []) {
      if (trig.priority !== undefined && !Number.isFinite(trig.priority)) {
        return yield* new TriggerBudgetExceededError({
          limit: maxEvents,
          lastEventType: "none",
          processedEvents: 0,
          message: `TriggerRule "${trig.id}" has non-finite priority: ${String(trig.priority)}`
        })
      }
    }

    const handlerMap = new Map<string, EventHandler<S>>()
    for (const h of input.handlers ?? []) {
      handlerMap.set(h.eventType, h)
    }

    const sortedReplacements = [...(input.replacements ?? [])].sort((a, b) => {
      const pa = a.priority ?? 0
      const pb = b.priority ?? 0
      if (pa !== pb) return pb - pa
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })

    const sortedTriggers = [...(input.triggers ?? [])].sort((a, b) => {
      const pa = a.priority ?? 0
      const pb = b.priority ?? 0
      if (pa !== pb) return pb - pa
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })

    let insertionSeq = 0
    const queue: TriggerEvent[] = []
    const replacementDepthByEventId = new Map<string, number>()

    const cloneVisibility = (
      vis: EventVisibility | undefined
    ): EventVisibility | undefined => {
      if (vis === undefined) return undefined
      if (vis === null || typeof vis !== "object" || typeof vis._tag !== "string") {
        throw new Error(`Invalid EventVisibility: expected tagged object, got ${String(vis)}`)
      }
      switch (vis._tag) {
        case "Public":
          return { _tag: "Public" }
        case "Players": {
          if (!Array.isArray(vis.playerIds)) {
            throw new Error("Invalid Players EventVisibility: playerIds must be a string array")
          }
          const expectedLen = vis.playerIds.length
          const copiedIds: string[] = []
          for (let i = 0; i < expectedLen; i++) {
            if (!(i in vis.playerIds)) {
              throw new Error(
                "Invalid Players EventVisibility: playerIds must be a dense string array"
              )
            }
            const id = vis.playerIds[i]
            if (typeof id !== "string") {
              throw new Error(
                "Invalid Players EventVisibility: playerIds must contain only strings"
              )
            }
            copiedIds.push(id)
          }
          return {
            _tag: "Players",
            playerIds: copiedIds,
            ...(vis.redactedPayload !== undefined
              ? { redactedPayload: cloneStrictJson(vis.redactedPayload) }
              : {})
          }
        }
        case "Privileged":
          return {
            _tag: "Privileged",
            ...(vis.redactedPayload !== undefined
              ? { redactedPayload: cloneStrictJson(vis.redactedPayload) }
              : {})
          }
        default:
          throw new Error(
            `Unknown EventVisibility tag: "${String((vis as { _tag?: unknown })._tag)}"`
          )
      }
    }

    const cloneSource = (src: RuleSource | undefined): RuleSource | undefined =>
      src === undefined ? undefined : { ...src }

    const isRestrictedVisibility = (vis: EventVisibility | undefined): boolean =>
      vis !== undefined && vis._tag !== "Public"

    const cloneEventForCallback = (ev: TriggerEvent): TriggerEvent => {
      const vis = cloneVisibility(ev.visibility)
      const src = cloneSource(ev.source)
      return {
        ...ev,
        payload: cloneStrictJson(ev.payload),
        ...(src !== undefined ? { source: src } : {}),
        ...(vis !== undefined ? { visibility: vis } : {})
      }
    }

    const enqueue = (
      item: QueuedTriggerInput,
      defaultVirtualTime: number,
      replacementDepth = 0
    ): TriggerBudgetExceededError | null => {
      const vTime = item.virtualTime ?? defaultVirtualTime
      const prio = item.priority ?? 0
      if (!Number.isFinite(vTime)) {
        return new TriggerBudgetExceededError({
          limit: maxEvents,
          lastEventType: item.type,
          processedEvents: 0,
          message: `Queued event "${item.type}" has non-finite virtualTime: ${String(vTime)}`
        })
      }
      if (!Number.isFinite(prio)) {
        return new TriggerBudgetExceededError({
          limit: maxEvents,
          lastEventType: item.type,
          processedEvents: 0,
          message: `Queued event "${item.type}" has non-finite priority: ${String(prio)}`
        })
      }
      let safePayload: Json
      let safeVis: EventVisibility | undefined
      try {
        safePayload =
          item.payload === undefined ? null : cloneStrictJson(item.payload)
        safeVis = cloneVisibility(item.visibility)
      } catch (err) {
        return new TriggerBudgetExceededError({
          limit: maxEvents,
          lastEventType: item.type,
          processedEvents: 0,
          message: `Queued event "${item.type}" payload must be valid JSON: ${String(err)}`
        })
      }
      const safeSrc = cloneSource(item.source)
      insertionSeq += 1
      const id = `trig-${insertionSeq}`
      const event: TriggerEvent = {
        id,
        type: item.type,
        payload: safePayload,
        virtualTime: vTime === 0 ? 0 : vTime,
        priority: prio === 0 ? 0 : prio,
        insertionSeq,
        ...(item.sourceRuleId !== undefined ? { sourceRuleId: item.sourceRuleId } : {}),
        ...(safeSrc !== undefined ? { source: safeSrc } : {}),
        ...(safeVis !== undefined ? { visibility: safeVis } : {})
      }
      queue.push(event)
      if (replacementDepth > 0) {
        replacementDepthByEventId.set(id, replacementDepth)
      }
      return null
    }

    for (const init of input.initialEvents) {
      const enqErr = enqueue(init, init.virtualTime ?? 0, 0)
      if (enqErr) return yield* enqErr
    }

    let world = input.world
    let processedEvents = 0
    let currentVirtualTime = 0
    const trace: DomainEventInput[] = []

    const pushTrace = (entry: DomainEventInput): TriggerBudgetExceededError | null => {
      let clonedPayload: Json
      let clonedVis: EventVisibility | undefined
      try {
        clonedPayload =
          entry.payload === undefined ? null : cloneStrictJson(entry.payload)
        clonedVis = cloneVisibility(entry.visibility)
      } catch (err) {
        return new TriggerBudgetExceededError({
          limit: maxEvents,
          lastEventType: entry.type,
          processedEvents,
          message: `Trace event "${entry.type}" payload must be valid JSON: ${String(err)}`
        })
      }
      const clonedSrc = cloneSource(entry.source)
      trace.push({
        ...entry,
        payload: clonedPayload,
        ...(clonedSrc !== undefined ? { source: clonedSrc } : {}),
        ...(clonedVis !== undefined ? { visibility: clonedVis } : {})
      })
      return null
    }

    const handleBudgetLimit = (
      limit: number,
      event: TriggerEvent,
      message: string
    ): Effect.Effect<TriggerResolutionResult<S>, TriggerBudgetExceededError> => {
      queue.push(event)
      const remainingQueue = [...queue].sort((a, b) =>
        compareQueuedEvents(a, b, tieBreak)
      )
      if (onBudgetExceeded === "stalemate") {
        return Effect.succeed({
          status: "stalemate" as const,
          world,
          trace,
          processedEvents,
          virtualTime: currentVirtualTime,
          remainingQueue
        })
      }
      return Effect.fail(
        new TriggerBudgetExceededError({
          limit,
          lastEventType: event.type,
          processedEvents,
          message
        })
      )
    }

    while (queue.length > 0) {
      if (input.isTerminal?.(world)) {
        return {
          status: "terminal" as const,
          world,
          trace,
          processedEvents,
          virtualTime: currentVirtualTime,
          remainingQueue: [...queue].sort((a, b) =>
            compareQueuedEvents(a, b, tieBreak)
          )
        }
      }

      const event = popHighestPriority(queue, tieBreak)
      currentVirtualTime = Math.max(currentVirtualTime, event.virtualTime)

      if (processedEvents >= maxEvents) {
        return yield* handleBudgetLimit(
          maxEvents,
          event,
          `Trigger queue exceeded maxEvents limit (${maxEvents}) while processing "${event.type}"`
        )
      }

      processedEvents += 1
      const currentDepth = replacementDepthByEventId.get(event.id) ?? 0
      replacementDepthByEventId.delete(event.id)

      // 1. Replacement & Cancellation phase
      let intercepted = false
      for (const rep of sortedReplacements) {
        if (!matchesEventType(rep.onEvent, event.type)) continue
        if (rep.condition && !rep.condition(world, cloneEventForCallback(event))) continue

        const outcome = rep.apply(world, cloneEventForCallback(event))
        let enqueueFailure: TriggerBudgetExceededError | null = null
        const setEnqueueFailure = (err: TriggerBudgetExceededError): void => {
          enqueueFailure = err
        }
        const action = Match.value(outcome).pipe(
          Match.tagsExhaustive({
            Keep: () => "keep" as const,
            Cancel: (c) => {
              const inputRestricted = isRestrictedVisibility(event.visibility)
              const diagnosticVisibility: EventVisibility = inputRestricted
                ? event.visibility!
                : EventVisibilityConstructors.privileged({
                    cancelledEventType: event.type,
                    replacementRuleId: rep.id,
                    reason: c.publicReason ?? null
                  })
              const tErr = pushTrace({
                type: "EventCancelled",
                payload: {
                  cancelledEventId: event.id,
                  cancelledEventType: event.type,
                  replacementRuleId: rep.id,
                  reason: c.reason ?? null
                },
                ruleId: rep.id,
                ...(rep.source ? { source: rep.source } : {}),
                visibility: diagnosticVisibility
              })
              if (tErr) setEnqueueFailure(tErr)
              return "cancel" as const
            },
            Replace: (r) => {
              if (currentDepth >= maxReplacementDepth) {
                return "depth-exceeded" as const
              }
              const inputRestricted = isRestrictedVisibility(event.visibility)
              // Validate every replacement event's visibility up front before inspecting or emitting diagnostics
              for (const nextEv of r.events) {
                try {
                  cloneVisibility(nextEv.visibility)
                } catch (err) {
                  setEnqueueFailure(
                    new TriggerBudgetExceededError({
                      limit: maxEvents,
                      lastEventType: nextEv.type,
                      processedEvents,
                      message: `Replacement event "${nextEv.type}" has invalid visibility: ${String(err)}`
                    })
                  )
                  return "replace" as const
                }
              }

              // Keep public EventReplaced payload shape stable: omit raw queue insertion IDs,
              // list only public replacement types, and expose reason text only via publicReason.
              const publicReplacementTypes = r.events
                .filter((nextEv) => !isRestrictedVisibility(nextEv.visibility))
                .map((nextEv) => nextEv.type)

              const diagnosticVisibility: EventVisibility = inputRestricted
                ? event.visibility!
                : EventVisibilityConstructors.privileged({
                    replacedEventType: event.type,
                    replacementRuleId: rep.id,
                    replacementTypes: publicReplacementTypes,
                    reason: r.publicReason ?? null
                  })

              const tErr = pushTrace({
                type: "EventReplaced",
                payload: {
                  replacedEventId: event.id,
                  replacedEventType: event.type,
                  replacementRuleId: rep.id,
                  replacementTypes: r.events.map((e) => e.type),
                  reason: r.reason ?? null
                },
                ruleId: rep.id,
                ...(rep.source ? { source: rep.source } : {}),
                visibility: diagnosticVisibility
              })
              if (tErr) {
                setEnqueueFailure(tErr)
                return "replace" as const
              }
              for (const nextEv of r.events) {
                // Restricted input visibility is preserved unless allowVisibilityOverride is explicitly set.
                // When input is public/unrestricted, preserve any explicit replacement visibility (e.g. Privileged/Players).
                const resolvedVisibility =
                  inputRestricted && !r.allowVisibilityOverride
                    ? event.visibility
                    : (nextEv.visibility ?? event.visibility)
                const enqErr = enqueue(
                  {
                    ...nextEv,
                    virtualTime: nextEv.virtualTime ?? event.virtualTime,
                    priority: nextEv.priority ?? event.priority,
                    sourceRuleId: nextEv.sourceRuleId ?? rep.id,
                    ...(resolvedVisibility !== undefined
                      ? { visibility: resolvedVisibility }
                      : {})
                  },
                  event.virtualTime,
                  currentDepth + 1
                )
                if (enqErr) {
                  setEnqueueFailure(enqErr)
                  break
                }
              }
              return "replace" as const
            }
          })
        )

        const pendingFailure = enqueueFailure as TriggerBudgetExceededError | null
        if (pendingFailure !== null) {
          return yield* pendingFailure
        }
        if (action === "depth-exceeded") {
          return yield* handleBudgetLimit(
            maxReplacementDepth,
            event,
            `Replacement chain depth exceeded limit (${maxReplacementDepth}) on event "${event.type}" via rule "${rep.id}"`
          )
        }
        if (action === "cancel" || action === "replace") {
          intercepted = true
          break
        }
      }

      if (intercepted) {
        continue
      }

      // 2. Primary EventHandler phase
      let stopAfterHandler = false
      const handler = handlerMap.get(event.type)
      if (handler) {
        const handlerCtx: EventHandlerContext = {
          virtualTime: event.virtualTime,
          processedEvents,
          ...(input.chance !== undefined ? { chance: input.chance } : {})
        }
        const rawRes = handler.apply(world, cloneEventForCallback(event), handlerCtx)
        const res = Effect.isEffect(rawRes) ? yield* rawRes : rawRes
        world = res.world
        if (recordResolvedEvents) {
          const tErr = pushTrace({
            type: event.type,
            payload: event.payload,
            ruleId: event.sourceRuleId ?? handler.id,
            ...(event.source ? { source: event.source } : handler.source ? { source: handler.source } : {}),
            ...(event.visibility ? { visibility: event.visibility } : {})
          })
          if (tErr) return yield* tErr
        }
        if (res.domainEvents) {
          for (const de of res.domainEvents) {
            const tErr = pushTrace({
              ...de,
              ...(de.ruleId ? {} : { ruleId: handler.id }),
              ...(de.source ? {} : handler.source ? { source: handler.source } : {})
            })
            if (tErr) return yield* tErr
          }
        }
        if (res.emittedEvents) {
          for (const em of res.emittedEvents) {
            const enqErr = enqueue(
              {
                ...em,
                sourceRuleId: em.sourceRuleId ?? handler.id
              },
              event.virtualTime,
              0
            )
            if (enqErr) return yield* enqErr
          }
        }
        stopAfterHandler = res.stop ?? false
      } else if (recordResolvedEvents) {
        const tErr = pushTrace({
          type: event.type,
          payload: event.payload,
          ...(event.sourceRuleId ? { ruleId: event.sourceRuleId } : {}),
          ...(event.source ? { source: event.source } : {}),
          ...(event.visibility ? { visibility: event.visibility } : {})
        })
        if (tErr) return yield* tErr
      }

      if (stopAfterHandler || input.isTerminal?.(world)) {
        return {
          status: "terminal" as const,
          world,
          trace,
          processedEvents,
          virtualTime: currentVirtualTime,
          remainingQueue: [...queue].sort((a, b) =>
            compareQueuedEvents(a, b, tieBreak)
          )
        }
      }

      // 3. Reactive Trigger phase (ordered by priority DESC, id ASC)
      // Group triggers by priority tier so `"snapshot"` semantics shares the pre-tier snapshotWorld.
      const matchingTriggers = sortedTriggers.filter((t) =>
        matchesEventType(t.onEvent, event.type)
      )

      let tierIndex = 0
      while (tierIndex < matchingTriggers.length) {
        const firstInTier = matchingTriggers[tierIndex]!
        const tierPriority = (firstInTier.priority ?? 0) === 0 ? 0 : (firstInTier.priority ?? 0)
        const tier: TriggerRule<S>[] = [firstInTier]
        tierIndex += 1
        while (
          tierIndex < matchingTriggers.length &&
          ((matchingTriggers[tierIndex]!.priority ?? 0) === 0
            ? 0
            : (matchingTriggers[tierIndex]!.priority ?? 0)) === tierPriority
        ) {
          tier.push(matchingTriggers[tierIndex]!)
          tierIndex += 1
        }

        const tierSnapshotWorld = world
        // Under snapshot semantics, evaluate conditions against the shared pre-tier snapshot
        const eligibleInTier =
          simultaneousSemantics === "snapshot"
            ? tier.filter(
                (t) => !t.condition || t.condition(tierSnapshotWorld, cloneEventForCallback(event))
              )
            : tier

        for (const trig of eligibleInTier) {
          if (
            simultaneousSemantics === "sequential" &&
            trig.condition &&
            !trig.condition(world, cloneEventForCallback(event))
          ) {
            continue
          }
          const ctx: TriggerExecutionContext<S> = {
            snapshotWorld:
              simultaneousSemantics === "snapshot" ? tierSnapshotWorld : world,
            virtualTime: event.virtualTime,
            processedEvents,
            ...(input.chance !== undefined ? { chance: input.chance } : {})
          }
          const rawTrigRes = trig.apply(world, cloneEventForCallback(event), ctx)
          const trigRes = Effect.isEffect(rawTrigRes) ? yield* rawTrigRes : rawTrigRes
          world = trigRes.world
          if (trigRes.domainEvents) {
            for (const de of trigRes.domainEvents) {
              const tErr = pushTrace({
                ...de,
                ...(de.ruleId ? {} : { ruleId: trig.id }),
                ...(de.source ? {} : trig.source ? { source: trig.source } : {})
              })
              if (tErr) return yield* tErr
            }
          }
          if (trigRes.emittedEvents) {
            for (const em of trigRes.emittedEvents) {
              const enqErr = enqueue(
                {
                  ...em,
                  sourceRuleId: em.sourceRuleId ?? trig.id
                },
                event.virtualTime,
                0
              )
              if (enqErr) return yield* enqErr
            }
          }
        }
      }
    }

    return {
      status: input.isTerminal?.(world) ? ("terminal" as const) : ("drained" as const),
      world,
      trace,
      processedEvents,
      virtualTime: currentVirtualTime,
      remainingQueue: []
    }
  })

// ---------------------------------------------------------------------------
// Mechanic Dependency Graph & Synergy Inspection
// ---------------------------------------------------------------------------

/**
 * Declarative metadata describing an ability, unit, card, or rule that emits events
 * (used for static dependency graph & synergy analysis).
 */
export interface MechanicProducerSpec {
  readonly id: string
  readonly description: string
  readonly emits: readonly string[]
  readonly source?: RuleSource
}

export interface DependencyNode {
  readonly id: string
  readonly kind: "producer" | "handler" | "replacement" | "trigger" | "event"
  readonly label: string
  readonly description?: string
  readonly source?: RuleSource
}

export interface DependencyEdge {
  readonly from: string
  readonly to: string
  readonly relation: "emits" | "triggers" | "replaces" | "handles"
}

export interface DependencyCycle {
  readonly nodes: readonly string[]
}

/**
 * Potential 2-hop mechanic synergy: a producer/rule emits an event that triggers another rule.
 * Note (Manifesto §9): edges identify possible interactions, not proof of strategic value.
 */
export interface SynergyHypothesis {
  readonly producerId: string
  readonly viaEvent: string
  readonly consumerId: string
  readonly consumerKind: "trigger" | "replacement" | "handler"
  readonly resultingEvents: readonly string[]
}

export interface MechanicDependencyGraph {
  readonly nodes: readonly DependencyNode[]
  readonly edges: readonly DependencyEdge[]
  readonly cycles: readonly DependencyCycle[]
  readonly synergies: readonly SynergyHypothesis[]
}

export const buildDependencyGraph = <S>(input: {
  readonly producers?: readonly MechanicProducerSpec[]
  readonly handlers?: readonly EventHandler<S>[]
  readonly replacements?: readonly ReplacementRule<S>[]
  readonly triggers?: readonly TriggerRule<S>[]
}): MechanicDependencyGraph => {
  const nodeMap = new Map<string, DependencyNode>()
  const edgeSet = new Set<string>()
  const edges: DependencyEdge[] = []

  const addNode = (node: DependencyNode): void => {
    if (!nodeMap.has(node.id)) {
      nodeMap.set(node.id, node)
    }
  }

  const addEventNode = (eventType: string): string => {
    const id = `event:${eventType}`
    addNode({ id, kind: "event", label: eventType })
    return id
  }

  const addEdge = (edge: DependencyEdge): void => {
    const key = `${edge.from}|${edge.relation}|${edge.to}`
    if (!edgeSet.has(key)) {
      edgeSet.add(key)
      edges.push(edge)
    }
  }

  const normalizeEvents = (m: string | readonly string[]): readonly string[] =>
    typeof m === "string" ? [m] : m

  // Track emitters and consumers per event for synergy hypotheses
  const emittersByEvent = new Map<string, Set<string>>()
  const consumersByEvent = new Map<
    string,
    {
      readonly id: string
      readonly kind: "trigger" | "replacement" | "handler"
      readonly produces: readonly string[]
    }[]
  >()

  const recordEmitter = (eventType: string, ruleId: string): void => {
    let set = emittersByEvent.get(eventType)
    if (!set) {
      set = new Set()
      emittersByEvent.set(eventType, set)
    }
    set.add(ruleId)
  }

  const recordConsumer = (
    eventType: string,
    consumer: {
      readonly id: string
      readonly kind: "trigger" | "replacement" | "handler"
      readonly produces: readonly string[]
    }
  ): void => {
    let list = consumersByEvent.get(eventType)
    if (!list) {
      list = []
      consumersByEvent.set(eventType, list)
    }
    list.push(consumer)
  }

  // Pre-collect all declared event types (literal outputs & handlers include literal "*";
  // "*" is treated as a wildcard only in listener onEvent matchers).
  const knownEvents = new Set<string>()
  for (const prod of input.producers ?? []) {
    for (const evType of prod.emits) {
      knownEvents.add(evType)
    }
  }
  for (const h of input.handlers ?? []) {
    knownEvents.add(h.eventType)
    for (const outEv of h.emits ?? []) {
      knownEvents.add(outEv)
    }
  }
  for (const rep of input.replacements ?? []) {
    for (const evType of normalizeEvents(rep.onEvent)) {
      if (evType !== "*") knownEvents.add(evType)
    }
    for (const outEv of rep.produces ?? []) {
      knownEvents.add(outEv)
    }
  }
  for (const trig of input.triggers ?? []) {
    for (const evType of normalizeEvents(trig.onEvent)) {
      if (evType !== "*") knownEvents.add(evType)
    }
    for (const outEv of trig.produces ?? []) {
      knownEvents.add(outEv)
    }
  }
  const sortedKnownEvents = [...knownEvents].sort()
  const expandListenerEvents = (matcher: string | readonly string[]): readonly string[] => {
    const raw = normalizeEvents(matcher)
    const expanded = new Set<string>()
    for (const ev of raw) {
      if (ev === "*") {
        if (sortedKnownEvents.length === 0) {
          expanded.add("*")
        } else {
          for (const k of sortedKnownEvents) expanded.add(k)
        }
      } else {
        expanded.add(ev)
      }
    }
    return [...expanded].sort()
  }

  for (const prod of input.producers ?? []) {
    const nodeId = `producer:${prod.id}`
    addNode({
      id: nodeId,
      kind: "producer",
      label: prod.id,
      description: prod.description,
      ...(prod.source ? { source: prod.source } : {})
    })
    for (const evType of prod.emits) {
      const evNodeId = addEventNode(evType)
      addEdge({ from: nodeId, to: evNodeId, relation: "emits" })
      recordEmitter(evType, prod.id)
    }
  }

  for (const h of input.handlers ?? []) {
    const nodeId = `handler:${h.id}`
    addNode({
      id: nodeId,
      kind: "handler",
      label: h.id,
      description: h.description,
      ...(h.source ? { source: h.source } : {})
    })
    const evNodeId = addEventNode(h.eventType)
    addEdge({ from: evNodeId, to: nodeId, relation: "handles" })
    recordConsumer(h.eventType, {
      id: h.id,
      kind: "handler",
      produces: h.emits ?? []
    })
    for (const outEv of h.emits ?? []) {
      const outNodeId = addEventNode(outEv)
      addEdge({ from: nodeId, to: outNodeId, relation: "emits" })
      recordEmitter(outEv, h.id)
    }
  }

  for (const rep of input.replacements ?? []) {
    const nodeId = `replacement:${rep.id}`
    addNode({
      id: nodeId,
      kind: "replacement",
      label: rep.id,
      description: rep.description,
      ...(rep.source ? { source: rep.source } : {})
    })
    for (const evType of expandListenerEvents(rep.onEvent)) {
      const evNodeId = addEventNode(evType)
      addEdge({ from: evNodeId, to: nodeId, relation: "replaces" })
      recordConsumer(evType, {
        id: rep.id,
        kind: "replacement",
        produces: rep.produces ?? []
      })
    }
    for (const outEv of rep.produces ?? []) {
      const outNodeId = addEventNode(outEv)
      addEdge({ from: nodeId, to: outNodeId, relation: "emits" })
      recordEmitter(outEv, rep.id)
    }
  }

  for (const trig of input.triggers ?? []) {
    const nodeId = `trigger:${trig.id}`
    addNode({
      id: nodeId,
      kind: "trigger",
      label: trig.id,
      description: trig.description,
      ...(trig.source ? { source: trig.source } : {})
    })
    for (const evType of expandListenerEvents(trig.onEvent)) {
      const evNodeId = addEventNode(evType)
      addEdge({ from: evNodeId, to: nodeId, relation: "triggers" })
      recordConsumer(evType, {
        id: trig.id,
        kind: "trigger",
        produces: trig.produces ?? []
      })
    }
    for (const outEv of trig.produces ?? []) {
      const outNodeId = addEventNode(outEv)
      addEdge({ from: nodeId, to: outNodeId, relation: "emits" })
      recordEmitter(outEv, trig.id)
    }
  }

  // Deterministic cycle detection via DFS
  const adj = new Map<string, string[]>()
  for (const e of edges) {
    let list = adj.get(e.from)
    if (!list) {
      list = []
      adj.set(e.from, list)
    }
    list.push(e.to)
  }
  for (const list of adj.values()) {
    list.sort()
  }

  const allNodeIds = [...nodeMap.keys()].sort()
  const state = new Map<string, 0 | 1 | 2>() // 0=unvisited, 1=visiting, 2=done
  const stack: string[] = []
  const cycleKeys = new Set<string>()
  const cycles: DependencyCycle[] = []

  const dfs = (nodeId: string): void => {
    state.set(nodeId, 1)
    stack.push(nodeId)
    for (const next of adj.get(nodeId) ?? []) {
      const nextState = state.get(next) ?? 0
      if (nextState === 1) {
        const startIdx = stack.indexOf(next)
        if (startIdx >= 0) {
          const cycleNodes = [...stack.slice(startIdx), next]
          const key = cycleNodes.join(" -> ")
          if (!cycleKeys.has(key)) {
            cycleKeys.add(key)
            cycles.push({ nodes: cycleNodes })
          }
        }
      } else if (nextState === 0) {
        dfs(next)
      }
    }
    stack.pop()
    state.set(nodeId, 2)
  }

  for (const nodeId of allNodeIds) {
    if ((state.get(nodeId) ?? 0) === 0) {
      dfs(nodeId)
    }
  }

  // Build deterministic synergy hypotheses (emitter -> event -> consumer)
  const synergies: SynergyHypothesis[] = []
  const sortedEvents = [...emittersByEvent.keys()].sort()
  for (const evType of sortedEvents) {
    const emitters = [...(emittersByEvent.get(evType) ?? [])].sort()
    const consumers = [...(consumersByEvent.get(evType) ?? [])].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    )
    for (const emitterId of emitters) {
      for (const consumer of consumers) {
        if (emitterId === consumer.id) continue
        synergies.push({
          producerId: emitterId,
          viaEvent: evType,
          consumerId: consumer.id,
          consumerKind: consumer.kind,
          resultingEvents: [...consumer.produces]
        })
      }
    }
  }

  const nodes = allNodeIds.map((id) => nodeMap.get(id)!)
  return { nodes, edges, cycles, synergies }
}

const escapeMermaidLabel = (raw: string): string =>
  raw.replace(/"/g, "'")

/**
 * Formats a `MechanicDependencyGraph` as a Mermaid `flowchart LR` diagram
 * using collision-free node IDs independent of label punctuation.
 */
export const formatDependencyGraphMermaid = (
  graph: MechanicDependencyGraph
): string => {
  const lines: string[] = ["flowchart LR"]
  const idMap = new Map<string, string>()
  let nextIdx = 0
  const getMid = (rawId: string): string => {
    let mid = idMap.get(rawId)
    if (!mid) {
      mid = `n${nextIdx++}`
      idMap.set(rawId, mid)
    }
    return mid
  }

  for (const node of graph.nodes) {
    const mid = getMid(node.id)
    const label = escapeMermaidLabel(
      node.kind === "event" ? node.label : `${node.label} (${node.kind})`
    )
    if (node.kind === "event") {
      lines.push(`  ${mid}(["${label}"])`)
    } else {
      lines.push(`  ${mid}["${label}"]`)
    }
  }
  for (const edge of graph.edges) {
    const fromId = getMid(edge.from)
    const toId = getMid(edge.to)
    lines.push(`  ${fromId} -->|${edge.relation}| ${toId}`)
  }
  return lines.join("\n")
}

/**
 * Formats a compact human-readable summary of a `MechanicDependencyGraph`.
 */
export const formatDependencyGraphText = (
  graph: MechanicDependencyGraph
): string => {
  const lines: string[] = [
    `Dependency Graph (${graph.nodes.length} nodes, ${graph.edges.length} edges, ${graph.cycles.length} cycles, ${graph.synergies.length} synergy hypotheses)`
  ]
  if (graph.synergies.length > 0) {
    lines.push("  Synergies:")
    for (const s of graph.synergies) {
      const res =
        s.resultingEvents.length > 0
          ? ` -> [${s.resultingEvents.join(", ")}]`
          : ""
      lines.push(
        `    - ${s.producerId} --(${s.viaEvent})--> ${s.consumerId} [${s.consumerKind}]${res}`
      )
    }
  }
  if (graph.cycles.length > 0) {
    lines.push("  Potential Cycles:")
    for (const c of graph.cycles) {
      lines.push(`    - ${c.nodes.join(" -> ")}`)
    }
  }
  return lines.join("\n")
}
