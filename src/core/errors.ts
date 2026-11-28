import { Schema } from "effect"

export class InvalidFlowProgramError extends Schema.TaggedError<InvalidFlowProgramError>()(
  "InvalidFlowProgramError",
  {
    message: Schema.String
  }
) {}

export class SnapshotVersionMismatchError extends Schema.TaggedError<SnapshotVersionMismatchError>()(
  "SnapshotVersionMismatchError",
  {
    gameId: Schema.String,
    expectedVersion: Schema.String,
    actualVersion: Schema.String
  }
) {}

export class SnapshotDecodeError extends Schema.TaggedError<SnapshotDecodeError>()(
  "SnapshotDecodeError",
  {
    message: Schema.String
  }
) {}

export class ExecutionBudgetExceededError extends Schema.TaggedError<ExecutionBudgetExceededError>()(
  "ExecutionBudgetExceededError",
  {
    limit: Schema.Int,
    instructionId: Schema.String
  }
) {}

export class GameAlreadyFinishedError extends Schema.TaggedError<GameAlreadyFinishedError>()(
  "GameAlreadyFinishedError",
  {
    gameId: Schema.String
  }
) {}

export class WindowNotFoundError extends Schema.TaggedError<WindowNotFoundError>()(
  "WindowNotFoundError",
  {
    windowId: Schema.String,
    openWindowIds: Schema.Array(Schema.String)
  }
) {}

export class UnauthorizedParticipantError extends Schema.TaggedError<UnauthorizedParticipantError>()(
  "UnauthorizedParticipantError",
  {
    playerId: Schema.String,
    windowId: Schema.String,
    allowedParticipants: Schema.Array(Schema.String)
  }
) {}

export class ActionNotAllowedError extends Schema.TaggedError<ActionNotAllowedError>()(
  "ActionNotAllowedError",
  {
    actionId: Schema.String,
    windowId: Schema.String,
    allowedActions: Schema.Array(Schema.String)
  }
) {}

export class ActionNotFoundError extends Schema.TaggedError<ActionNotFoundError>()(
  "ActionNotFoundError",
  {
    actionId: Schema.String
  }
) {}

export class ActionSchemaError extends Schema.TaggedError<ActionSchemaError>()(
  "ActionSchemaError",
  {
    actionId: Schema.String,
    message: Schema.String
  }
) {}

export class IllegalActionError extends Schema.TaggedError<IllegalActionError>()(
  "IllegalActionError",
  {
    actionId: Schema.String,
    playerId: Schema.String,
    reason: Schema.String
  }
) {}

export class ChanceError extends Schema.TaggedError<ChanceError>()(
  "ChanceError",
  {
    distributionId: Schema.String,
    message: Schema.String
  }
) {}

export class ReplayMismatchError extends Schema.TaggedError<ReplayMismatchError>()(
  "ReplayMismatchError",
  {
    step: Schema.Int,
    message: Schema.String
  }
) {}

export class MissingBeliefModelError extends Schema.TaggedError<MissingBeliefModelError>()(
  "MissingBeliefModelError",
  {
    gameId: Schema.String,
    message: Schema.String
  }
) {}

export class BeliefSamplingError extends Schema.TaggedError<BeliefSamplingError>()(
  "BeliefSamplingError",
  {
    samplerId: Schema.String,
    message: Schema.String
  }
) {}

export class InconsistentBeliefError extends Schema.TaggedError<InconsistentBeliefError>()(
  "InconsistentBeliefError",
  {
    samplerId: Schema.String,
    message: Schema.String
  }
) {}

export class SubmissionLockedError extends Schema.TaggedError<SubmissionLockedError>()(
  "SubmissionLockedError",
  {
    windowId: Schema.String,
    playerId: Schema.String,
    revisionPolicy: Schema.String
  }
) {}

export class WithdrawalNotAllowedError extends Schema.TaggedError<WithdrawalNotAllowedError>()(
  "WithdrawalNotAllowedError",
  {
    windowId: Schema.String,
    playerId: Schema.String,
    reason: Schema.String
  }
) {}

export class DeadlineNotConfiguredError extends Schema.TaggedError<DeadlineNotConfiguredError>()(
  "DeadlineNotConfiguredError",
  {
    windowId: Schema.String
  }
) {}

export class DeadlineNotReachedError extends Schema.TaggedError<DeadlineNotReachedError>()(
  "DeadlineNotReachedError",
  {
    windowId: Schema.String,
    deadlineAtMs: Schema.Int,
    observedAtMs: Schema.Int
  }
) {}

export class TriggerBudgetExceededError extends Schema.TaggedError<TriggerBudgetExceededError>()(
  "TriggerBudgetExceededError",
  {
    limit: Schema.Int,
    lastEventType: Schema.String,
    processedEvents: Schema.Int,
    message: Schema.String
  }
) {}

export class NestedSimulationError extends Schema.TaggedError<NestedSimulationError>()(
  "NestedSimulationError",
  {
    simulationId: Schema.String,
    message: Schema.String
  }
) {}

export class ParallelMergeConflictError extends Schema.TaggedError<ParallelMergeConflictError>()(
  "ParallelMergeConflictError",
  {
    mergeId: Schema.String,
    instructionId: Schema.String,
    conflictingBranches: Schema.Array(Schema.String),
    reason: Schema.String
  }
) {}

export class PersistenceError extends Schema.TaggedError<PersistenceError>()(
  "PersistenceError",
  {
    sessionId: Schema.String,
    code: Schema.Literals(["NotFound", "VersionConflict", "CorruptedData", "StorageFailure"]),
    message: Schema.String
  }
) {}

export class StaleRevisionError extends Schema.TaggedError<StaleRevisionError>()(
  "StaleRevisionError",
  {
    expectedRevision: Schema.Int,
    actualRevision: Schema.Int
  }
) {}

export type GameError =
  | InvalidFlowProgramError
  | SnapshotVersionMismatchError
  | SnapshotDecodeError
  | ExecutionBudgetExceededError
  | GameAlreadyFinishedError
  | WindowNotFoundError
  | UnauthorizedParticipantError
  | ActionNotAllowedError
  | ActionNotFoundError
  | ActionSchemaError
  | IllegalActionError
  | ChanceError
  | ReplayMismatchError
  | MissingBeliefModelError
  | BeliefSamplingError
  | InconsistentBeliefError
  | SubmissionLockedError
  | WithdrawalNotAllowedError
  | DeadlineNotConfiguredError
  | DeadlineNotReachedError
  | TriggerBudgetExceededError
  | NestedSimulationError
  | ParallelMergeConflictError
  | PersistenceError
  | StaleRevisionError
