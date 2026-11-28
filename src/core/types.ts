import { Schema } from "effect"

export type Json = Schema.Json
export type JsonObject = Schema.JsonObject

export const RuleSourceSchema = Schema.Struct({
  document: Schema.String,
  section: Schema.optional(Schema.String),
  page: Schema.optional(Schema.Int),
  note: Schema.optional(Schema.String)
})

export type RuleSource = typeof RuleSourceSchema["Type"]

export const FrameSchema = Schema.Struct({
  instructionId: Schema.String,
  cursor: Schema.Int,
  locals: Schema.Json
})

export type Frame = typeof FrameSchema["Type"]

export const WindowModeSchema = Schema.Literals(["single", "simultaneous", "race"])
export type WindowMode = typeof WindowModeSchema["Type"]

export const WindowVisibilitySchema = Schema.Literals(["public", "private"])
export type WindowVisibility = typeof WindowVisibilitySchema["Type"]

export const RevisionPolicySchema = Schema.Literals([
  "locked",
  "editable",
  "withdrawable"
])
export type RevisionPolicy = typeof RevisionPolicySchema["Type"]

export const WindowSubmissionSchema = Schema.Struct({
  commandId: Schema.String,
  playerId: Schema.String,
  actionId: Schema.String,
  payload: Schema.Json,
  submittedAtRevision: Schema.Int,
  publicSubmittedAtRevision: Schema.optionalKey(Schema.Int),
  order: Schema.Int
})

export type WindowSubmission = typeof WindowSubmissionSchema["Type"]

export const DecisionWindowSchema = Schema.Struct({
  windowId: Schema.String,
  specId: Schema.String,
  instructionId: Schema.String,
  participants: Schema.Array(Schema.String),
  allowedActions: Schema.Array(Schema.String),
  openedAtRevision: Schema.Int,
  logicalTime: Schema.Int,
  publicOpenedAtRevision: Schema.optionalKey(Schema.Int),
  publicLogicalTime: Schema.optionalKey(Schema.Int),
  mode: Schema.optional(WindowModeSchema),
  visibility: Schema.optional(WindowVisibilitySchema),
  revisionPolicy: Schema.optional(RevisionPolicySchema),
  deadlineAtMs: Schema.optional(Schema.NullOr(Schema.Int)),
  submissions: Schema.optional(Schema.Record(Schema.String, WindowSubmissionSchema)),
  nextSubmissionOrder: Schema.optional(Schema.Int),
  parallelBranchId: Schema.optionalKey(Schema.String)
})

export type DecisionWindow = typeof DecisionWindowSchema["Type"]

export const ScheduledEventSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  payload: Schema.Json,
  scheduledAt: Schema.Int,
  priority: Schema.Int
})

export type ScheduledEvent = typeof ScheduledEventSchema["Type"]

export const EventVisibilitySchema = Schema.Union([
  Schema.TaggedStruct("Public", {}),
  Schema.TaggedStruct("Players", {
    playerIds: Schema.Array(Schema.String),
    redactedPayload: Schema.optional(Schema.Json)
  }),
  Schema.TaggedStruct("Privileged", {
    redactedPayload: Schema.optional(Schema.Json)
  })
])

export type EventVisibility = typeof EventVisibilitySchema["Type"]

export const EventVisibility = {
  public: { _tag: "Public" } as const,
  players: (
    playerIds: readonly string[],
    redactedPayload?: Json
  ): EventVisibility => ({
    _tag: "Players",
    playerIds: [...playerIds],
    ...(redactedPayload !== undefined ? { redactedPayload } : {})
  }),
  privileged: (redactedPayload?: Json): EventVisibility => ({
    _tag: "Privileged",
    ...(redactedPayload !== undefined ? { redactedPayload } : {})
  })
} as const

export const ViewerSchema = Schema.Union([
  Schema.TaggedStruct("Player", { playerId: Schema.String }),
  Schema.TaggedStruct("Public", {}),
  Schema.TaggedStruct("Privileged", {})
])

export type Viewer = typeof ViewerSchema["Type"]

export const Viewer = {
  player: (playerId: string): Viewer => ({ _tag: "Player", playerId }),
  public: { _tag: "Public" } as const,
  privileged: { _tag: "Privileged" } as const
} as const

export const GameEventSchema = Schema.Struct({
  id: Schema.String,
  seq: Schema.Int,
  logicalTime: Schema.Int,
  type: Schema.String,
  payload: Schema.Json,
  ruleId: Schema.optional(Schema.String),
  source: Schema.optional(RuleSourceSchema),
  visibility: Schema.optional(EventVisibilitySchema)
})

export type GameEvent = typeof GameEventSchema["Type"]

export const CommandSchema = Schema.Struct({
  id: Schema.String,
  windowId: Schema.String,
  playerId: Schema.String,
  actionId: Schema.String,
  payload: Schema.Json
})

export type Command = typeof CommandSchema["Type"]

export const ChanceRecordSchema = Schema.Struct({
  instructionId: Schema.String,
  distributionId: Schema.String,
  outcome: Schema.Json,
  nextRandomState: Schema.Json
})

export type ChanceRecord = typeof ChanceRecordSchema["Type"]

export const SnapshotStatusSchema = Schema.Literals(["running", "waiting", "finished"])

export type SnapshotStatus = typeof SnapshotStatusSchema["Type"]

export interface Snapshot<S> {
  readonly gameId: string
  readonly gameVersion: string
  readonly revision: number
  readonly logicalTime: number
  readonly virtualTime?: number
  readonly publicVirtualTime?: number | null
  readonly status: SnapshotStatus
  readonly world: S
  readonly frames: readonly Frame[]
  readonly pending: readonly DecisionWindow[]
  readonly queue: readonly ScheduledEvent[]
  readonly randomState: Json
  readonly nextEventSeq: number
  readonly nextWindowSeq?: number
  readonly privateSteps?: number
}

export const makeSnapshotSchema = <S>(
  worldSchema: Schema.Codec<S, Json, never, never>
) =>
  Schema.Struct({
    gameId: Schema.String,
    gameVersion: Schema.String,
    revision: Schema.Int,
    logicalTime: Schema.Int,
    virtualTime: Schema.optionalKey(Schema.Number),
    publicVirtualTime: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    status: SnapshotStatusSchema,
    world: worldSchema,
    frames: Schema.Array(FrameSchema),
    pending: Schema.Array(DecisionWindowSchema),
    queue: Schema.Array(ScheduledEventSchema),
    randomState: Schema.Json,
    nextEventSeq: Schema.Int,
    nextWindowSeq: Schema.optionalKey(Schema.Int),
    privateSteps: Schema.optionalKey(Schema.Int)
  })

export interface DomainEventInput {
  readonly type: string
  readonly payload?: Json
  readonly ruleId?: string
  readonly source?: RuleSource
  readonly visibility?: EventVisibility
}

export interface TransitionResult<S> {
  readonly snapshot: Snapshot<S>
  readonly events: readonly GameEvent[]
  readonly chanceRecords: readonly ChanceRecord[]
}

export const DeadlineInputSchema = Schema.Struct({
  id: Schema.String,
  windowId: Schema.String,
  observedAtMs: Schema.Int
})

export type DeadlineInput = typeof DeadlineInputSchema["Type"]

export const WithdrawInputSchema = Schema.Struct({
  id: Schema.String,
  windowId: Schema.String,
  playerId: Schema.String
})

export type WithdrawInput = typeof WithdrawInputSchema["Type"]

export const ReplayEntrySchema = Schema.Union([
  Schema.TaggedStruct("Command", {
    command: CommandSchema
  }),
  Schema.TaggedStruct("Chance", {
    record: ChanceRecordSchema
  }),
  Schema.TaggedStruct("Deadline", {
    deadline: DeadlineInputSchema
  }),
  Schema.TaggedStruct("Withdraw", {
    withdraw: WithdrawInputSchema
  })
])

export type ReplayEntry = typeof ReplayEntrySchema["Type"]

export const ReplayLogSchema = Schema.Struct({
  gameId: Schema.String,
  gameVersion: Schema.String,
  initialSnapshot: Schema.Json,
  advanceInitial: Schema.Boolean,
  baselineEvents: Schema.optionalKey(Schema.Array(GameEventSchema)),
  initialBudget: Schema.optionalKey(Schema.Int),
  stepBudgets: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
  entries: Schema.Array(ReplayEntrySchema)
})

export type ReplayLog = typeof ReplayLogSchema["Type"]

/**
 * Recursively validates and deep-clones a strict JSON value.
 * Rejects non-finite numbers (`NaN`, `Infinity`), `undefined`, sparse array holes,
 * circular references, and non-plain objects while preserving own `"__proto__"` keys.
 */
export const cloneStrictJson = (
  value: unknown,
  seen: Set<object> = new Set()
): Json => {
  if (value === null) return null
  switch (typeof value) {
    case "boolean":
    case "string":
      return value
    case "number":
      if (!Number.isFinite(value)) {
        throw new Error(`Non-finite number (${String(value)}) is not valid JSON`)
      }
      return value
    case "object": {
      if (seen.has(value)) {
        throw new Error("Circular reference is not valid JSON")
      }
      seen.add(value)
      try {
        if (Array.isArray(value)) {
          const out: Json[] = new Array(value.length)
          for (let i = 0; i < value.length; i++) {
            if (!(i in value)) {
              throw new Error(`Sparse array hole at index ${i} is not valid JSON`)
            }
            out[i] = cloneStrictJson(value[i], seen)
          }
          return out
        }
        const proto = Object.getPrototypeOf(value)
        if (proto !== Object.prototype && proto !== null) {
          throw new Error("Non-plain object is not valid JSON")
        }
        const out: Record<string, Json> = {}
        for (const key of Object.keys(value)) {
          Object.defineProperty(out, key, {
            value: cloneStrictJson((value as Record<string, unknown>)[key], seen),
            writable: true,
            enumerable: true,
            configurable: true
          })
        }
        return out
      } finally {
        seen.delete(value)
      }
    }
    default:
      throw new Error(`Value of type "${typeof value}" is not valid JSON`)
  }
}
