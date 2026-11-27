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

export const DecisionWindowSchema = Schema.Struct({
  windowId: Schema.String,
  specId: Schema.String,
  instructionId: Schema.String,
  participants: Schema.Array(Schema.String),
  allowedActions: Schema.Array(Schema.String),
  openedAtRevision: Schema.Int,
  logicalTime: Schema.Int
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

export const GameEventSchema = Schema.Struct({
  id: Schema.String,
  seq: Schema.Int,
  logicalTime: Schema.Int,
  type: Schema.String,
  payload: Schema.Json,
  ruleId: Schema.optional(Schema.String),
  source: Schema.optional(RuleSourceSchema)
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
  readonly status: SnapshotStatus
  readonly world: S
  readonly frames: readonly Frame[]
  readonly pending: readonly DecisionWindow[]
  readonly queue: readonly ScheduledEvent[]
  readonly randomState: Json
  readonly nextEventSeq: number
}

export const makeSnapshotSchema = <S>(
  worldSchema: Schema.Codec<S, Json, never, never>
) =>
  Schema.Struct({
    gameId: Schema.String,
    gameVersion: Schema.String,
    revision: Schema.Int,
    logicalTime: Schema.Int,
    status: SnapshotStatusSchema,
    world: worldSchema,
    frames: Schema.Array(FrameSchema),
    pending: Schema.Array(DecisionWindowSchema),
    queue: Schema.Array(ScheduledEventSchema),
    randomState: Schema.Json,
    nextEventSeq: Schema.Int
  })

export interface DomainEventInput {
  readonly type: string
  readonly payload?: Json
  readonly ruleId?: string
  readonly source?: RuleSource
}

export interface TransitionResult<S> {
  readonly snapshot: Snapshot<S>
  readonly events: readonly GameEvent[]
  readonly chanceRecords: readonly ChanceRecord[]
}

export const ReplayEntrySchema = Schema.Union([
  Schema.TaggedStruct("Command", {
    command: CommandSchema
  }),
  Schema.TaggedStruct("Chance", {
    record: ChanceRecordSchema
  })
])

export type ReplayEntry = typeof ReplayEntrySchema["Type"]

export const ReplayLogSchema = Schema.Struct({
  gameId: Schema.String,
  gameVersion: Schema.String,
  initialSnapshot: Schema.Json,
  advanceInitial: Schema.Boolean,
  entries: Schema.Array(ReplayEntrySchema)
})

export type ReplayLog = typeof ReplayLogSchema["Type"]
