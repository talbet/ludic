import { Context, Effect, Layer, Match, PubSub, Ref, Schema, Semaphore, Stream } from "effect"
import type { GameDefinition } from "../core/definition.js"
import {
  ActionSchemaError,
  PersistenceError,
  SnapshotDecodeError,
  SnapshotVersionMismatchError,
  type GameError
} from "../core/errors.js"
import {
  advance,
  cloneStrictJson,
  createInitialSnapshot,
  deserializeSnapshot,
  encodeSnapshot,
  serializeSnapshot,
  submitCommand,
  triggerDeadline,
  withdrawSubmission,
  type AdvanceOptions,
  type InitOptions
} from "../core/kernel.js"
import {
  assertExpectedViewerRevision,
  commandAckKey,
  commandRequestFingerprint,
  deadlineAckKey,
  deadlineRequestFingerprint,
  generateTimelineId,
  matchesStoredDeadlineAck,
  withdrawAckKey,
  withdrawRequestFingerprint,
  type CommandAcknowledgement,
  type GameSession,
  type RestoreSnapshotOptions,
  type SessionMutationOptions,
  type SessionRevisionCheck
} from "../core/session.js"
import {
  ChanceRecordSchema,
  GameEventSchema,
  ReplayEntrySchema,
  type Command,
  type DeadlineInput,
  type GameEvent,
  type Json,
  type ReplayEntry,
  type ReplayLog,
  type Snapshot,
  type TransitionResult,
  type WithdrawInput
} from "../core/types.js"
import { ChanceService } from "../probability/index.js"

// ---------------------------------------------------------------------------
// Persisted Session Schema & Validation
// ---------------------------------------------------------------------------

let nextGenerationCounter = 0

export const generateGenerationId = (): string => {
  nextGenerationCounter += 1
  return `gen-${Date.now()}-${nextGenerationCounter}-${Math.random().toString(36).slice(2, 10)}`
}

export const PersistedAckEntrySchema = Schema.Struct({
  requestFingerprint: Schema.String,
  snapshot: Schema.Json,
  events: Schema.Array(GameEventSchema),
  chanceRecords: Schema.Array(ChanceRecordSchema)
})

export type PersistedAckEntry = typeof PersistedAckEntrySchema["Type"]

export const PersistedSessionRecordSchema = Schema.Struct({
  sessionId: Schema.String,
  generationId: Schema.String,
  timelineId: Schema.optionalKey(Schema.String),
  gameId: Schema.String,
  gameVersion: Schema.String,
  storageRevision: Schema.Int,
  snapshot: Schema.Json,
  events: Schema.Array(GameEventSchema),
  baselineEvents: Schema.optionalKey(Schema.Array(GameEventSchema)),
  initialSnapshot: Schema.Json,
  advanceInitial: Schema.Boolean,
  initialBudget: Schema.optionalKey(Schema.Int),
  stepBudgets: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
  replayEntries: Schema.Array(ReplayEntrySchema),
  acknowledgements: Schema.Record(Schema.String, PersistedAckEntrySchema)
})

export type PersistedSessionRecord = typeof PersistedSessionRecordSchema["Type"]

const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/

export const validateSessionId = (
  sessionId: string
): Effect.Effect<string, PersistenceError> =>
  Effect.suspend(() => {
    if (
      typeof sessionId !== "string" ||
      sessionId.length === 0 ||
      sessionId.length > 128 ||
      sessionId === "." ||
      sessionId === ".." ||
      !SAFE_SESSION_ID_PATTERN.test(sessionId)
    ) {
      return Effect.fail(
        new PersistenceError({
          sessionId: String(sessionId),
          code: "CorruptedData",
          message: `Invalid sessionId "${String(sessionId)}": must match ${SAFE_SESSION_ID_PATTERN.source} (1..128 chars)`
        })
      )
    }
    return Effect.succeed(sessionId)
  })

export const decodePersistedSessionRecord = (
  sessionId: string,
  raw: unknown
): Effect.Effect<PersistedSessionRecord, PersistenceError> =>
  Effect.try({
    try: () => {
      const decoded = Schema.decodeUnknownSync(PersistedSessionRecordSchema)(raw)
      if (!Number.isSafeInteger(decoded.storageRevision) || decoded.storageRevision < 1) {
        throw new Error(`Invalid storageRevision: ${String(decoded.storageRevision)}`)
      }
      if (decoded.generationId.trim().length === 0) {
        throw new Error("generationId must be a non-empty string")
      }
      return cloneStrictJson(decoded as unknown as Json) as unknown as PersistedSessionRecord
    },
    catch: (error) =>
      new PersistenceError({
        sessionId,
        code: "CorruptedData",
        message: `Persisted session record failed schema validation: ${String(error)}`
      })
  })

const canonicalJsonEquals = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== typeof b) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!canonicalJsonEquals(a[i], b[i])) return false
    }
    return true
  }
  if (typeof a === "object" && typeof b === "object" && !Array.isArray(b)) {
    const aObj = a as Record<string, unknown>
    const bObj = b as Record<string, unknown>
    const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined)
    const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined)
    if (aKeys.length !== bKeys.length) return false
    for (const k of aKeys) {
      if (!Object.hasOwn(bObj, k) || !canonicalJsonEquals(aObj[k], bObj[k])) {
        return false
      }
    }
    return true
  }
  return false
}

// ---------------------------------------------------------------------------
// SessionStore Effect Service & In-Memory Adapter
// ---------------------------------------------------------------------------

export interface SessionStoreService {
  readonly load: (
    sessionId: string
  ) => Effect.Effect<PersistedSessionRecord | null, PersistenceError>
  readonly save: (
    record: PersistedSessionRecord,
    expectedRevision: number | null,
    expectedGenerationId?: string
  ) => Effect.Effect<PersistedSessionRecord, PersistenceError>
  readonly delete: (sessionId: string) => Effect.Effect<void, PersistenceError>
  readonly list: () => Effect.Effect<readonly string[], PersistenceError>
}

export class SessionStore extends Context.Service<
  SessionStore,
  SessionStoreService
>()("ludic/SessionStore") {
  static readonly memory: Layer.Layer<SessionStore> = Layer.effect(
    SessionStore,
    Effect.sync(() => makeMemorySessionStore())
  )
}

export const makeMemorySessionStore = (): SessionStoreService => {
  const records = new Map<string, PersistedSessionRecord>()
  const mutex = Semaphore.makeUnsafe(1)

  return {
    load: (sessionId) =>
      validateSessionId(sessionId).pipe(
        Effect.flatMap((validId) =>
          mutex.withPermits(1)(
            Effect.suspend(() => {
              const found = records.get(validId)
              if (!found) return Effect.succeed(null)
              return decodePersistedSessionRecord(validId, found)
            })
          )
        )
      ),

    save: (record, expectedRevision, expectedGenerationId) =>
      Effect.gen(function* () {
        const validId = yield* validateSessionId(record.sessionId)
        const validated = yield* decodePersistedSessionRecord(validId, record)

        if (
          expectedRevision !== null &&
          (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
        ) {
          return yield* new PersistenceError({
            sessionId: validId,
            code: "VersionConflict",
            message: `Invalid expectedRevision: ${String(expectedRevision)}`
          })
        }

        const expectedNextRevision = (expectedRevision ?? 0) + 1
        if (validated.storageRevision !== expectedNextRevision) {
          return yield* new PersistenceError({
            sessionId: validId,
            code: "VersionConflict",
            message: `Expected storageRevision ${expectedNextRevision}, got ${validated.storageRevision}`
          })
        }

        return yield* mutex.withPermits(1)(
          Effect.suspend(() => {
            const existing = records.get(validId)
            if (expectedRevision === null) {
              if (existing !== undefined) {
                return Effect.fail(
                  new PersistenceError({
                    sessionId: validId,
                    code: "VersionConflict",
                    message: `Session "${validId}" already exists at storageRevision ${existing.storageRevision}`
                  })
                )
              }
            } else {
              if (existing === undefined) {
                return Effect.fail(
                  new PersistenceError({
                    sessionId: validId,
                    code: "NotFound",
                    message: `Session "${validId}" not found for expectedRevision ${expectedRevision}`
                  })
                )
              }
              if (existing.storageRevision !== expectedRevision) {
                return Effect.fail(
                  new PersistenceError({
                    sessionId: validId,
                    code: "VersionConflict",
                    message: `Session "${validId}" storageRevision conflict: expected ${expectedRevision}, actual ${existing.storageRevision}`
                  })
                )
              }
              // Guard against deleted-and-recreated session IDs with matching revision (S17)
              if (
                existing.generationId !== validated.generationId ||
                (expectedGenerationId !== undefined &&
                  existing.generationId !== expectedGenerationId)
              ) {
                return Effect.fail(
                  new PersistenceError({
                    sessionId: validId,
                    code: "VersionConflict",
                    message: `Session "${validId}" generation conflict: handle targets a replaced session`
                  })
                )
              }
            }

            const stored = cloneStrictJson(
              validated as unknown as Json
            ) as unknown as PersistedSessionRecord
            records.set(validId, stored)
            return Effect.succeed(
              cloneStrictJson(stored as unknown as Json) as unknown as PersistedSessionRecord
            )
          })
        )
      }),

    delete: (sessionId) =>
      validateSessionId(sessionId).pipe(
        Effect.flatMap((validId) =>
          mutex.withPermits(1)(
            Effect.sync(() => {
              records.delete(validId)
            })
          )
        )
      ),

    list: () =>
      mutex.withPermits(1)(
        Effect.sync(() => [...records.keys()].sort())
      )
  }
}

export const memorySessionStoreLayer = (): Layer.Layer<SessionStore> =>
  Layer.succeed(SessionStore, makeMemorySessionStore())

// ---------------------------------------------------------------------------
// Persistent GameSession (Persist-Before-Publish + Recovery + Forking)
// ---------------------------------------------------------------------------

export interface PersistentGameSession<S, Obs = S> extends GameSession<S, Obs> {
  readonly sessionId: string
  readonly generationId: string
  readonly getStorageRevision: () => Effect.Effect<number>
}

interface RecordedAck<S> {
  readonly requestFingerprint: string
  readonly result: TransitionResult<S>
}

interface PersistentState<S> {
  readonly generationId: string
  readonly timelineId: string
  readonly storageRevision: number
  readonly snapshot: Snapshot<S>
  readonly events: readonly GameEvent[]
  readonly baselineEvents: readonly GameEvent[]
  readonly initialSnapshot: Json
  readonly advanceInitial: boolean
  readonly initialBudget?: number
  readonly stepBudgets: Readonly<Record<string, number>>
  readonly replayEntries: readonly ReplayEntry[]
  readonly acknowledgements: Readonly<Record<string, RecordedAck<S>>>
  readonly persistedAcks: Readonly<Record<string, PersistedAckEntry>>
}

const cloneSnapshotForStaging = <S>(
  game: GameDefinition<S, any>,
  snapshot: Snapshot<S>
): Effect.Effect<Snapshot<S>, SnapshotDecodeError | SnapshotVersionMismatchError> =>
  encodeSnapshot(game, snapshot).pipe(
    Effect.flatMap((encoded) => deserializeSnapshot(game, cloneStrictJson(encoded)))
  )

/**
 * Validates record envelope metadata, replays committed `replayEntries` to verify
 * snapshot/event integrity, and validates every persisted acknowledgement against
 * its exact deterministically replayed transition result (S10, S20).
 */
const validateRecordEnvelopeAndAcks = <S>(
  game: GameDefinition<S, any>,
  expectedSessionId: string,
  record: PersistedSessionRecord
): Effect.Effect<
  {
    readonly snapshot: Snapshot<S>
    readonly acknowledgements: Readonly<Record<string, RecordedAck<S>>>
    readonly persistedAcks: Readonly<Record<string, PersistedAckEntry>>
    readonly generationId: string
    readonly timelineId: string
  },
  GameError
> =>
  Effect.gen(function* () {
    if (record.sessionId !== expectedSessionId) {
      return yield* new PersistenceError({
        sessionId: expectedSessionId,
        code: "CorruptedData",
        message: `Persisted record sessionId "${record.sessionId}" does not match requested "${expectedSessionId}"`
      })
    }
    if (record.gameId !== game.id || record.gameVersion !== game.version) {
      return yield* new SnapshotVersionMismatchError({
        gameId: record.gameId,
        expectedVersion: `${game.id}@${game.version}`,
        actualVersion: `${record.gameId}@${record.gameVersion}`
      })
    }

    const decodedSnapshot = yield* deserializeSnapshot(game, record.snapshot)
    const initialSnapshot = yield* deserializeSnapshot(game, record.initialSnapshot)

    const chanceRecords = record.replayEntries
      .filter(
        (e): e is Extract<typeof e, { readonly _tag: "Chance" }> =>
          e._tag === "Chance"
      )
      .map((e) => e.record)

    const replayVerification = yield* Effect.gen(function* () {
      const stagedInit = yield* cloneSnapshotForStaging(game, initialSnapshot)
      const initResult: TransitionResult<S> = record.advanceInitial
        ? yield* advance(game, stagedInit, {
            ...(record.initialBudget !== undefined
              ? { budget: record.initialBudget }
              : {})
          })
        : { snapshot: stagedInit, events: [], chanceRecords: [] }

      let currentSnapshot = initResult.snapshot
      const allEvents: GameEvent[] = [
        ...(record.baselineEvents ?? []),
        ...initResult.events
      ]
      let consumedChance = 0
      let entryCursor = 0

      for (const rec of initResult.chanceRecords) {
        const expected = record.replayEntries[entryCursor]
        if (!expected || expected._tag !== "Chance") {
          return yield* new PersistenceError({
            sessionId: expectedSessionId,
            code: "CorruptedData",
            message: `Persisted replay log missing Chance entry for "${rec.instructionId}" during init`
          })
        }
        consumedChance++
        entryCursor++
      }

      const reconstructedAcks = new Map<
        string,
        {
          readonly requestFingerprint: string
          readonly encodedSnapshot: Json
          readonly result: TransitionResult<S>
        }
      >()
      const savedStepBudgets = record.stepBudgets ?? {}

      while (entryCursor < record.replayEntries.length) {
        const entry = record.replayEntries[entryCursor]!
        if (entry._tag === "Chance") {
          return yield* new PersistenceError({
            sessionId: expectedSessionId,
            code: "CorruptedData",
            message: `Persisted replay log has unexpected Chance entry at step ${entryCursor}`
          })
        }
        entryCursor++

        // Stage every replay transition on an isolated snapshot clone so in-place callback
        // mutations in step k+1 can never rewrite step k's historical acknowledgement (S28).
        const stagedForStep = yield* cloneSnapshotForStaging(game, currentSnapshot)

        const stepInfo = yield* Match.value(entry).pipe(
          Match.tagsExhaustive({
            Command: (e) => {
              const key = commandAckKey(e.command.playerId, e.command.id)
              const stepBudget = Object.hasOwn(savedStepBudgets, key)
                ? savedStepBudgets[key]
                : undefined
              return submitCommand(game, stagedForStep, e.command, {
                ...(stepBudget !== undefined ? { budget: stepBudget } : {})
              }).pipe(
                Effect.map((result) => ({
                  ackKey: key,
                  fingerprint: commandRequestFingerprint(e.command),
                  result
                }))
              )
            },
            Deadline: (e) => {
              const key = deadlineAckKey(e.deadline.id)
              const stepBudget = Object.hasOwn(savedStepBudgets, key)
                ? savedStepBudgets[key]
                : undefined
              return triggerDeadline(game, stagedForStep, e.deadline, {
                ...(stepBudget !== undefined ? { budget: stepBudget } : {})
              }).pipe(
                Effect.map((result) => ({
                  ackKey: key,
                  fingerprint: deadlineRequestFingerprint(e.deadline),
                  result
                }))
              )
            },
            Withdraw: (e) =>
              withdrawSubmission(game, stagedForStep, e.withdraw).pipe(
                Effect.map((result) => ({
                  ackKey: withdrawAckKey(e.withdraw.playerId, e.withdraw.id),
                  fingerprint: withdrawRequestFingerprint(e.withdraw),
                  result
                }))
              )
          })
        )

        currentSnapshot = stepInfo.result.snapshot
        allEvents.push(...stepInfo.result.events)

        for (const rec of stepInfo.result.chanceRecords) {
          const expected = record.replayEntries[entryCursor]
          if (!expected || expected._tag !== "Chance") {
            return yield* new PersistenceError({
              sessionId: expectedSessionId,
              code: "CorruptedData",
              message: `Persisted replay log missing Chance entry for "${rec.instructionId}" after step ${entryCursor - 1}`
            })
          }
          consumedChance++
          entryCursor++
        }

        const encodedStepSnap = yield* encodeSnapshot(game, stepInfo.result.snapshot)
        const isolatedAckSnap = yield* deserializeSnapshot(
          game,
          cloneStrictJson(encodedStepSnap)
        )
        const isolatedAckEvents = cloneStrictJson(
          stepInfo.result.events as unknown as Json
        ) as unknown as readonly GameEvent[]
        const isolatedAckChance = cloneStrictJson(
          stepInfo.result.chanceRecords as unknown as Json
        ) as unknown as TransitionResult<S>["chanceRecords"]

        reconstructedAcks.set(stepInfo.ackKey, {
          requestFingerprint: stepInfo.fingerprint,
          encodedSnapshot: encodedStepSnap,
          result: {
            snapshot: isolatedAckSnap,
            events: isolatedAckEvents,
            chanceRecords: isolatedAckChance
          }
        })
      }

      if (consumedChance !== chanceRecords.length) {
        return yield* new PersistenceError({
          sessionId: expectedSessionId,
          code: "CorruptedData",
          message: `Persisted replay log consumed ${consumedChance} chance records, expected ${chanceRecords.length}`
        })
      }

      const encodedFinalReplayed = yield* encodeSnapshot(game, currentSnapshot)
      const encodedStored = yield* encodeSnapshot(game, decodedSnapshot)
      if (!canonicalJsonEquals(encodedFinalReplayed, encodedStored)) {
        return yield* new PersistenceError({
          sessionId: expectedSessionId,
          code: "CorruptedData",
          message: `Persisted snapshot does not match deterministic replay of committed entries`
        })
      }

      if (!canonicalJsonEquals(allEvents, record.events)) {
        return yield* new PersistenceError({
          sessionId: expectedSessionId,
          code: "CorruptedData",
          message: `Persisted event log does not match deterministic replay of committed entries`
        })
      }

      // Verify every persisted acknowledgement entry matches the exact reconstructed transition (S20)
      const verifiedAcks: Record<string, RecordedAck<S>> = {}
      const verifiedPersistedAcks: Record<string, PersistedAckEntry> = {}

      for (const [ackKey, ackEntry] of Object.entries(record.acknowledgements)) {
        const expected = reconstructedAcks.get(ackKey)
        if (!expected) {
          return yield* new PersistenceError({
            sessionId: expectedSessionId,
            code: "CorruptedData",
            message: `Persisted acknowledgement "${ackKey}" has no matching committed replay entry`
          })
        }
        if (ackEntry.requestFingerprint !== expected.requestFingerprint) {
          return yield* new PersistenceError({
            sessionId: expectedSessionId,
            code: "CorruptedData",
            message: `Persisted acknowledgement "${ackKey}" requestFingerprint mismatch`
          })
        }
        const ackSnapDecoded = yield* deserializeSnapshot(game, ackEntry.snapshot)
        const ackSnapEncoded = yield* encodeSnapshot(game, ackSnapDecoded)
        if (
          !canonicalJsonEquals(ackSnapEncoded, expected.encodedSnapshot) ||
          !canonicalJsonEquals(ackEntry.events, expected.result.events) ||
          !canonicalJsonEquals(ackEntry.chanceRecords, expected.result.chanceRecords)
        ) {
          return yield* new PersistenceError({
            sessionId: expectedSessionId,
            code: "CorruptedData",
            message: `Persisted acknowledgement "${ackKey}" result does not match its committed transition`
          })
        }
      }

      // Populate full authoritative acknowledgements from verified replay
      for (const [ackKey, rec] of reconstructedAcks.entries()) {
        verifiedAcks[ackKey] = {
          requestFingerprint: rec.requestFingerprint,
          result: rec.result
        }
        verifiedPersistedAcks[ackKey] = {
          requestFingerprint: rec.requestFingerprint,
          snapshot: rec.encodedSnapshot,
          events: rec.result.events,
          chanceRecords: rec.result.chanceRecords
        }
      }

      return {
        snapshot: currentSnapshot,
        acknowledgements: verifiedAcks,
        persistedAcks: verifiedPersistedAcks
      }
    }).pipe(
      Effect.provide(ChanceService.replay(chanceRecords)),
      Effect.catch((err) => {
        if (
          err._tag === "PersistenceError" ||
          err._tag === "SnapshotVersionMismatchError" ||
          err._tag === "SnapshotDecodeError"
        ) {
          return Effect.fail(err)
        }
        return Effect.fail(
          new PersistenceError({
            sessionId: expectedSessionId,
            code: "CorruptedData",
            message: `Persisted session replay verification failed (${err._tag}): ${"message" in err ? String(err.message) : String(err)}`
          })
        )
      })
    )

    return {
      snapshot: replayVerification.snapshot,
      acknowledgements: replayVerification.acknowledgements,
      persistedAcks: replayVerification.persistedAcks,
      generationId: record.generationId,
      timelineId: record.timelineId ?? generateTimelineId()
    }
  })

const buildPersistentSessionHandle = <S, Obs>(
  game: GameDefinition<S, Obs>,
  sessionId: string,
  store: SessionStoreService,
  initialState: PersistentState<S>
): Effect.Effect<PersistentGameSession<S, Obs>> =>
  Effect.gen(function* () {
    const stateRef = yield* Ref.make<PersistentState<S>>(initialState)
    const mutex = Semaphore.makeUnsafe(1)
    const pubsub = yield* PubSub.unbounded<GameEvent>()
    const restoreListeners = new Set<(timelineId: string) => unknown>()

    const getSnapshot = () => Ref.get(stateRef).pipe(Effect.map((s) => s.snapshot))
    const getEvents = () => Ref.get(stateRef).pipe(Effect.map((s) => s.events))
    const getCommittedState = () =>
      Ref.get(stateRef).pipe(
        Effect.map((s) => ({
          timelineId: s.timelineId,
          snapshot: s.snapshot,
          events: s.events
        }))
      )
    const getStorageRevision = () =>
      Ref.get(stateRef).pipe(Effect.map((s) => s.storageRevision))
    const getReplayLog = () =>
      Ref.get(stateRef).pipe(
        Effect.map((s): ReplayLog => {
          const log: ReplayLog = {
            gameId: game.id,
            gameVersion: game.version,
            initialSnapshot: s.initialSnapshot,
            advanceInitial: s.advanceInitial,
            ...(s.baselineEvents.length > 0 ? { baselineEvents: s.baselineEvents } : {}),
            ...(s.initialBudget !== undefined ? { initialBudget: s.initialBudget } : {}),
            ...(Object.keys(s.stepBudgets).length > 0
              ? { stepBudgets: s.stepBudgets }
              : {}),
            entries: s.replayEntries
          }
          // Return an isolated deep clone so external mutation or replayGame cannot corrupt live baseline (S36, S37)
          return cloneStrictJson(log as unknown as Json) as unknown as ReplayLog
        })
      )

    const persistAndCommit = (
      current: PersistentState<S>,
      nextSnapshot: Snapshot<S>,
      newEvents: readonly GameEvent[],
      newReplayEntries: readonly ReplayEntry[],
      ackKey: string,
      requestFingerprint: string,
      transition: TransitionResult<S>,
      stepBudget?: number
    ): Effect.Effect<void, GameError> =>
      Effect.gen(function* () {
        const encodedNextSnap = yield* encodeSnapshot(game, nextSnapshot)
        const nextStorageRevision = current.storageRevision + 1
        const nextEvents = [...current.events, ...newEvents]
        const nextReplayEntries = [...current.replayEntries, ...newReplayEntries]
        const nextStepBudgets: Record<string, number> =
          stepBudget !== undefined
            ? { ...current.stepBudgets, [ackKey]: stepBudget }
            : { ...current.stepBudgets }
        const nextPersistedAcks: Record<string, PersistedAckEntry> = {
          ...current.persistedAcks,
          [ackKey]: {
            requestFingerprint,
            snapshot: encodedNextSnap,
            events: transition.events,
            chanceRecords: transition.chanceRecords
          }
        }

        const record: PersistedSessionRecord = {
          sessionId,
          generationId: current.generationId,
          timelineId: current.timelineId,
          gameId: game.id,
          gameVersion: game.version,
          storageRevision: nextStorageRevision,
          snapshot: encodedNextSnap,
          events: nextEvents,
          ...(current.baselineEvents.length > 0
            ? { baselineEvents: current.baselineEvents }
            : {}),
          initialSnapshot: current.initialSnapshot,
          advanceInitial: current.advanceInitial,
          ...(current.initialBudget !== undefined
            ? { initialBudget: current.initialBudget }
            : {}),
          ...(Object.keys(nextStepBudgets).length > 0
            ? { stepBudgets: nextStepBudgets }
            : {}),
          replayEntries: nextReplayEntries,
          acknowledgements: nextPersistedAcks
        }

        // Persist-before-publish as one uninterruptible commit region so fiber interruption
        // during an async save can never leave live memory behind committed storage (S15).
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* store.save(record, current.storageRevision, current.generationId)

            yield* Ref.set(stateRef, {
              ...current,
              storageRevision: nextStorageRevision,
              snapshot: nextSnapshot,
              events: nextEvents,
              stepBudgets: nextStepBudgets,
              replayEntries: nextReplayEntries,
              acknowledgements: {
                ...current.acknowledgements,
                [ackKey]: { requestFingerprint, result: transition }
              },
              persistedAcks: nextPersistedAcks
            })

            for (const ev of newEvents) {
              yield* PubSub.publish(pubsub, ev)
            }
          })
        )
      })

    const submit = (
      rawCommand: Command,
      advanceOptions?: SessionMutationOptions
    ): Effect.Effect<CommandAcknowledgement<S>, GameError, ChanceService> =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef)

          const clonedPayload = yield* Effect.try({
            try: () => cloneStrictJson(rawCommand.payload),
            catch: (error) =>
              new ActionSchemaError({
                actionId: rawCommand.actionId,
                message: `Payload must be valid JSON: ${String(error)}`
              })
          })

          const command: Command = {
            id: rawCommand.id,
            windowId: rawCommand.windowId,
            playerId: rawCommand.playerId,
            actionId: rawCommand.actionId,
            payload: clonedPayload
          }

          const ackKey = commandAckKey(command.playerId, command.id)
          const fingerprint = commandRequestFingerprint(command)

          if (Object.hasOwn(current.acknowledgements, ackKey)) {
            const existing = current.acknowledgements[ackKey]!
            if (existing.requestFingerprint !== fingerprint) {
              return yield* new ActionSchemaError({
                actionId: command.actionId,
                message: `Command ID "${command.id}" for player "${command.playerId}" was already used with different parameters`
              })
            }
            return {
              commandId: command.id,
              deduplicated: true,
              result: existing.result
            }
          }

          yield* assertExpectedViewerRevision(
            current.snapshot,
            advanceOptions?.expectedViewerRevision,
            command.actionId
          )

          const stagedSnapshot = yield* cloneSnapshotForStaging(game, current.snapshot)
          const transition = yield* submitCommand(
            game,
            stagedSnapshot,
            command,
            advanceOptions
          )

          const newEntries: ReplayEntry[] = [
            { _tag: "Command", command },
            ...transition.chanceRecords.map((record) => ({
              _tag: "Chance" as const,
              record
            }))
          ]

          yield* persistAndCommit(
            current,
            transition.snapshot,
            transition.events,
            newEntries,
            ackKey,
            fingerprint,
            transition,
            advanceOptions?.budget
          )

          return {
            commandId: command.id,
            deduplicated: false,
            result: transition
          }
        })
      )

    const triggerDeadlineFn = (
      rawInput: DeadlineInput,
      advanceOptions?: SessionMutationOptions
    ): Effect.Effect<CommandAcknowledgement<S>, GameError, ChanceService> =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef)

          const input: DeadlineInput = {
            id: rawInput.id,
            windowId: rawInput.windowId,
            observedAtMs: rawInput.observedAtMs
          }
          const ackKey = deadlineAckKey(input.id)
          const fingerprint = deadlineRequestFingerprint(input)

          if (Object.hasOwn(current.acknowledgements, ackKey)) {
            const existing = current.acknowledgements[ackKey]!
            if (
              !matchesStoredDeadlineAck(
                existing.requestFingerprint,
                fingerprint,
                input.windowId,
                advanceOptions?.serverDerivedClock
              )
            ) {
              return yield* new ActionSchemaError({
                actionId: "triggerDeadline",
                message: `Deadline ID "${input.id}" was already used with different parameters`
              })
            }
            return {
              commandId: input.id,
              deduplicated: true,
              result: existing.result
            }
          }

          yield* assertExpectedViewerRevision(
            current.snapshot,
            advanceOptions?.expectedViewerRevision,
            "triggerDeadline"
          )

          const stagedSnapshot = yield* cloneSnapshotForStaging(game, current.snapshot)
          const transition = yield* triggerDeadline(
            game,
            stagedSnapshot,
            input,
            advanceOptions
          )

          const newEntries: ReplayEntry[] = [
            { _tag: "Deadline", deadline: input },
            ...transition.chanceRecords.map((record) => ({
              _tag: "Chance" as const,
              record
            }))
          ]

          yield* persistAndCommit(
            current,
            transition.snapshot,
            transition.events,
            newEntries,
            ackKey,
            fingerprint,
            transition,
            advanceOptions?.budget
          )

          return {
            commandId: input.id,
            deduplicated: false,
            result: transition
          }
        })
      )

    const withdrawFn = (
      rawInput: WithdrawInput,
      withdrawOptions?: { readonly expectedViewerRevision?: SessionRevisionCheck }
    ): Effect.Effect<CommandAcknowledgement<S>, GameError> =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef)

          const input: WithdrawInput = {
            id: rawInput.id,
            windowId: rawInput.windowId,
            playerId: rawInput.playerId
          }
          const ackKey = withdrawAckKey(input.playerId, input.id)
          const fingerprint = withdrawRequestFingerprint(input)

          if (Object.hasOwn(current.acknowledgements, ackKey)) {
            const existing = current.acknowledgements[ackKey]!
            if (existing.requestFingerprint !== fingerprint) {
              return yield* new ActionSchemaError({
                actionId: "withdrawSubmission",
                message: `Withdraw ID "${input.id}" for player "${input.playerId}" was already used with different parameters`
              })
            }
            return {
              commandId: input.id,
              deduplicated: true,
              result: existing.result
            }
          }

          yield* assertExpectedViewerRevision(
            current.snapshot,
            withdrawOptions?.expectedViewerRevision,
            "withdrawSubmission"
          )

          const stagedSnapshot = yield* cloneSnapshotForStaging(game, current.snapshot)
          const transition = yield* withdrawSubmission(
            game,
            stagedSnapshot,
            input
          )

          const newEntries: ReplayEntry[] = [{ _tag: "Withdraw", withdraw: input }]

          yield* persistAndCommit(
            current,
            transition.snapshot,
            transition.events,
            newEntries,
            ackKey,
            fingerprint,
            transition
          )

          return {
            commandId: input.id,
            deduplicated: false,
            result: transition
          }
        })
      )

    const exportSnapshot = () =>
      getSnapshot().pipe(
        Effect.flatMap((snap) => serializeSnapshot(game, snap))
      )

    const restoreSnapshot = (
      serialized: string | Json,
      restoreOptions?: RestoreSnapshotOptions
    ): Effect.Effect<
      Snapshot<S>,
      SnapshotDecodeError | SnapshotVersionMismatchError
    > =>
      Effect.gen(function* () {
        let committedTimelineId: string | null = null

        const notifyListeners = (timelineId: string) =>
          Effect.gen(function* () {
            for (const listener of [...restoreListeners]) {
              yield* Effect.tryPromise({
                try: () => Promise.resolve().then(() => listener(timelineId)),
                catch: () => undefined
              }).pipe(Effect.catch(() => Effect.void))
            }
          })

        // Release `mutex` BEFORE notifying restore listeners (via uninterruptible `Effect.ensuring`)
        // so re-entrant callbacks calling back into the session cannot deadlock while still
        // guaranteeing delivery if interrupted during async save (S15, S31, S40).
        return yield* Effect.ensuring(
          mutex.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* Ref.get(stateRef)
              const restored = yield* deserializeSnapshot(game, serialized)
              const encodedRestored = yield* encodeSnapshot(game, restored)
              const restoredEvents: readonly GameEvent[] = restoreOptions?.events
                ? (cloneStrictJson(restoreOptions.events as unknown as Json) as unknown as readonly GameEvent[])
                : []
              const nextStorageRevision = current.storageRevision + 1
              const nextTimelineId = generateTimelineId()

              const record: PersistedSessionRecord = {
                sessionId,
                generationId: current.generationId,
                timelineId: nextTimelineId,
                gameId: game.id,
                gameVersion: game.version,
                storageRevision: nextStorageRevision,
                snapshot: encodedRestored,
                events: restoredEvents,
                ...(restoredEvents.length > 0 ? { baselineEvents: restoredEvents } : {}),
                initialSnapshot: encodedRestored,
                advanceInitial: false,
                replayEntries: [],
                acknowledgements: {}
              }

              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  yield* store
                    .save(record, current.storageRevision, current.generationId)
                    .pipe(
                      Effect.mapError((err) =>
                        new SnapshotDecodeError({
                          message: `Failed to persist restored snapshot for session "${sessionId}": ${err.message}`
                        })
                      )
                    )

                  yield* Ref.set(stateRef, {
                    generationId: current.generationId,
                    timelineId: nextTimelineId,
                    storageRevision: nextStorageRevision,
                    snapshot: restored,
                    events: restoredEvents,
                    baselineEvents: restoredEvents,
                    initialSnapshot: encodedRestored,
                    advanceInitial: false,
                    stepBudgets: {},
                    replayEntries: [],
                    acknowledgements: {},
                    persistedAcks: {}
                  })
                  committedTimelineId = nextTimelineId
                })
              )
              return restored
            })
          ),
          Effect.suspend(() =>
            committedTimelineId !== null
              ? notifyListeners(committedTimelineId)
              : Effect.void
          )
        )
      })

    const onTimelineRestored = (listener: (timelineId: string) => unknown) => {
      restoreListeners.add(listener)
      return () => {
        restoreListeners.delete(listener)
      }
    }

    const eventStream = (): Stream.Stream<GameEvent> =>
      Stream.fromPubSub(pubsub)

    const peekAcknowledgement = (ackKey: string): Effect.Effect<string | null> =>
      Ref.get(stateRef).pipe(
        Effect.map((s) =>
          Object.hasOwn(s.acknowledgements, ackKey)
            ? s.acknowledgements[ackKey]!.requestFingerprint
            : null
        )
      )

    return {
      sessionId,
      generationId: initialState.generationId,
      game,
      getSnapshot,
      getEvents,
      getCommittedState,
      getReplayLog,
      getStorageRevision,
      submit,
      triggerDeadline: triggerDeadlineFn,
      withdraw: withdrawFn,
      exportSnapshot,
      restoreSnapshot,
      onTimelineRestored,
      peekAcknowledgement,
      eventStream
    }
  })

export interface PersistentSessionOptions<S> extends InitOptions<S> {
  readonly sessionId: string
}

export const createPersistentSession = <S, Obs = S>(
  game: GameDefinition<S, Obs>,
  options: PersistentSessionOptions<S>
): Effect.Effect<
  PersistentGameSession<S, Obs>,
  GameError,
  ChanceService | SessionStore
> =>
  Effect.gen(function* () {
    const store = yield* SessionStore
    const sessionId = yield* validateSessionId(options.sessionId)
    const generationId = generateGenerationId()
    const timelineId = generateTimelineId()
    const rawInitial = yield* createInitialSnapshot(game, options)
    const encodedInitialSnapshot = yield* encodeSnapshot(game, rawInitial)
    // Stage initial advance on a detached snapshot so in-place init transitions cannot mutate baseline (S36)
    const stagedInitial = yield* deserializeSnapshot(
      game,
      cloneStrictJson(encodedInitialSnapshot)
    )
    const initResult = yield* advance(game, stagedInitial, {
      ...(options.budget !== undefined ? { budget: options.budget } : {})
    })
    const encodedCurrentSnapshot = yield* encodeSnapshot(game, initResult.snapshot)

    const initialReplayEntries: ReplayEntry[] = initResult.chanceRecords.map(
      (record) => ({ _tag: "Chance" as const, record })
    )

    const initialRecord: PersistedSessionRecord = {
      sessionId,
      generationId,
      timelineId,
      gameId: game.id,
      gameVersion: game.version,
      storageRevision: 1,
      snapshot: encodedCurrentSnapshot,
      events: initResult.events,
      initialSnapshot: encodedInitialSnapshot,
      advanceInitial: true,
      ...(options.budget !== undefined ? { initialBudget: options.budget } : {}),
      replayEntries: initialReplayEntries,
      acknowledgements: {}
    }

    const saved = yield* store.save(initialRecord, null)

    return yield* buildPersistentSessionHandle(game, sessionId, store, {
      generationId,
      timelineId,
      storageRevision: saved.storageRevision,
      snapshot: initResult.snapshot,
      events: initResult.events,
      baselineEvents: [],
      initialSnapshot: encodedInitialSnapshot,
      advanceInitial: true,
      ...(options.budget !== undefined ? { initialBudget: options.budget } : {}),
      stepBudgets: {},
      replayEntries: initialReplayEntries,
      acknowledgements: {},
      persistedAcks: {}
    })
  })

export const recoverPersistentSession = <S, Obs = S>(
  game: GameDefinition<S, Obs>,
  sessionId: string
): Effect.Effect<PersistentGameSession<S, Obs>, GameError, SessionStore> =>
  Effect.gen(function* () {
    const store = yield* SessionStore
    const validId = yield* validateSessionId(sessionId)
    const loaded = yield* store.load(validId)
    if (!loaded) {
      return yield* new PersistenceError({
        sessionId: validId,
        code: "NotFound",
        message: `Persisted session "${validId}" not found`
      })
    }

    const record = yield* decodePersistedSessionRecord(validId, loaded)
    const verified = yield* validateRecordEnvelopeAndAcks(game, validId, record)

    return yield* buildPersistentSessionHandle(game, validId, store, {
      generationId: verified.generationId,
      timelineId: verified.timelineId,
      storageRevision: record.storageRevision,
      snapshot: verified.snapshot,
      events: record.events,
      baselineEvents: record.baselineEvents ?? [],
      initialSnapshot: record.initialSnapshot,
      advanceInitial: record.advanceInitial,
      ...(record.initialBudget !== undefined
        ? { initialBudget: record.initialBudget }
        : {}),
      stepBudgets: record.stepBudgets ?? {},
      replayEntries: record.replayEntries,
      acknowledgements: verified.acknowledgements,
      persistedAcks: verified.persistedAcks
    })
  })

export const forkPersistentSession = <S, Obs = S>(
  game: GameDefinition<S, Obs>,
  sourceSessionId: string,
  targetSessionId: string
): Effect.Effect<PersistentGameSession<S, Obs>, GameError, SessionStore> =>
  Effect.gen(function* () {
    const store = yield* SessionStore
    const validSource = yield* validateSessionId(sourceSessionId)
    const validTarget = yield* validateSessionId(targetSessionId)

    const loaded = yield* store.load(validSource)
    if (!loaded) {
      return yield* new PersistenceError({
        sessionId: validSource,
        code: "NotFound",
        message: `Source session "${validSource}" not found for fork`
      })
    }

    const sourceRecord = yield* decodePersistedSessionRecord(validSource, loaded)
    const verified = yield* validateRecordEnvelopeAndAcks(
      game,
      validSource,
      sourceRecord
    )

    const forkedGenerationId = generateGenerationId()
    const forkedTimelineId = generateTimelineId()
    const forkedRecord: PersistedSessionRecord = {
      ...sourceRecord,
      sessionId: validTarget,
      generationId: forkedGenerationId,
      timelineId: forkedTimelineId,
      storageRevision: 1,
      acknowledgements: verified.persistedAcks
    }

    const saved = yield* store.save(forkedRecord, null)

    return yield* buildPersistentSessionHandle(game, validTarget, store, {
      generationId: forkedGenerationId,
      timelineId: forkedTimelineId,
      storageRevision: saved.storageRevision,
      snapshot: verified.snapshot,
      events: saved.events,
      baselineEvents: saved.baselineEvents ?? [],
      initialSnapshot: saved.initialSnapshot,
      advanceInitial: saved.advanceInitial,
      ...(saved.initialBudget !== undefined
        ? { initialBudget: saved.initialBudget }
        : {}),
      stepBudgets: saved.stepBudgets ?? {},
      replayEntries: saved.replayEntries,
      acknowledgements: verified.acknowledgements,
      persistedAcks: verified.persistedAcks
    })
  })
