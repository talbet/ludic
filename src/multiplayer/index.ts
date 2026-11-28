import { Effect, Exit, Match, Schema, Semaphore } from "effect"
import type { GameError } from "../core/errors.js"
import { queryActionChoices, type LegalActionGroup } from "../core/kernel.js"
import type { GameSession } from "../core/session.js"
import {
  cloneStrictJson,
  DecisionWindowSchema,
  GameEventSchema,
  SnapshotStatusSchema,
  ViewerSchema,
  type DecisionWindow,
  type Json,
  type SnapshotStatus,
  type Viewer
} from "../core/types.js"
import {
  observeSnapshot,
  sanitizeErrorForViewer
} from "../information/index.js"
import type { ChanceService } from "../probability/index.js"

// ---------------------------------------------------------------------------
// Transport-Agnostic JSON Wire Protocol Schemas
// ---------------------------------------------------------------------------

export const ClientMessageSchema = Schema.Union([
  Schema.TaggedStruct("Sync", {
    requestId: Schema.optionalKey(Schema.String),
    sinceEventSeq: Schema.optionalKey(Schema.Int),
    timelineId: Schema.optionalKey(Schema.String)
  }),
  Schema.TaggedStruct("SubmitCommand", {
    commandId: Schema.String,
    windowId: Schema.String,
    actionId: Schema.String,
    payload: Schema.Json,
    expectedRevision: Schema.optionalKey(Schema.Int)
  }),
  Schema.TaggedStruct("Withdraw", {
    withdrawId: Schema.String,
    windowId: Schema.String,
    expectedRevision: Schema.optionalKey(Schema.Int)
  }),
  Schema.TaggedStruct("TriggerDeadline", {
    deadlineId: Schema.String,
    windowId: Schema.String,
    observedAtMs: Schema.Int,
    expectedRevision: Schema.optionalKey(Schema.Int)
  }),
  Schema.TaggedStruct("QueryActionChoices", {
    requestId: Schema.String,
    windowId: Schema.String,
    actionId: Schema.String,
    partial: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json))
  })
])

export type ClientMessage = typeof ClientMessageSchema["Type"]

const DiscoveredPayloadWireSchema = Schema.Struct({
  payload: Schema.Json,
  label: Schema.String
})

const LegalActionGroupWireSchema = Schema.Struct({
  windowId: Schema.String,
  actionId: Schema.String,
  description: Schema.String,
  payloads: Schema.Array(DiscoveredPayloadWireSchema),
  truncated: Schema.Boolean
})

const OutcomeWireSchema = Schema.Struct({
  winner: Schema.NullOr(Schema.String),
  isDraw: Schema.Boolean,
  scores: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
  summary: Schema.String
})

const WireCapabilitiesSchema = Schema.Struct({
  canSubmit: Schema.Boolean,
  canWithdraw: Schema.Boolean,
  canTriggerDeadline: Schema.Boolean,
  isReadOnly: Schema.Boolean
})

export const ServerMessageSchema = Schema.Union([
  Schema.TaggedStruct("SnapshotSync", {
    sessionId: Schema.String,
    timelineId: Schema.String,
    requestId: Schema.optionalKey(Schema.String),
    gameId: Schema.String,
    gameVersion: Schema.String,
    viewer: ViewerSchema,
    capabilities: Schema.optionalKey(WireCapabilitiesSchema),
    status: SnapshotStatusSchema,
    revision: Schema.Int,
    logicalTime: Schema.Int,
    virtualTime: Schema.optionalKey(Schema.Number),
    observation: Schema.Json,
    formattedObservation: Schema.String,
    pendingWindows: Schema.Array(DecisionWindowSchema),
    legalActions: Schema.Array(LegalActionGroupWireSchema),
    events: Schema.Array(GameEventSchema),
    eventCursor: Schema.Int,
    cursorReset: Schema.optionalKey(Schema.Boolean),
    outcome: Schema.NullOr(OutcomeWireSchema)
  }),
  Schema.TaggedStruct("EventsBatch", {
    sessionId: Schema.String,
    timelineId: Schema.String,
    revision: Schema.Int,
    logicalTime: Schema.Int,
    virtualTime: Schema.optionalKey(Schema.Number),
    status: SnapshotStatusSchema,
    observation: Schema.Json,
    formattedObservation: Schema.String,
    pendingWindows: Schema.Array(DecisionWindowSchema),
    legalActions: Schema.Array(LegalActionGroupWireSchema),
    events: Schema.Array(GameEventSchema),
    eventCursor: Schema.Int,
    cursorReset: Schema.optionalKey(Schema.Boolean),
    outcome: Schema.NullOr(OutcomeWireSchema)
  }),
  Schema.TaggedStruct("CommandAck", {
    sessionId: Schema.String,
    commandId: Schema.String,
    deduplicated: Schema.Boolean,
    revision: Schema.Int,
    logicalTime: Schema.Int
  }),
  Schema.TaggedStruct("ActionChoicesReply", {
    sessionId: Schema.String,
    requestId: Schema.String,
    result: Schema.Json
  }),
  Schema.TaggedStruct("ErrorReply", {
    sessionId: Schema.String,
    requestId: Schema.optionalKey(Schema.String),
    code: Schema.String,
    message: Schema.String
  })
])

export type ServerMessage = typeof ServerMessageSchema["Type"]

export const decodeClientMessage = (raw: string | Json): ClientMessage => {
  const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : raw
  return Schema.decodeUnknownSync(ClientMessageSchema)(parsed)
}

export const encodeServerMessage = (msg: ServerMessage): string =>
  JSON.stringify(Schema.encodeSync(ServerMessageSchema)(msg))

export const decodeServerMessage = (raw: string | Json): ServerMessage => {
  const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : raw
  return Schema.decodeUnknownSync(ServerMessageSchema)(parsed)
}

// ---------------------------------------------------------------------------
// Authentication & Immutable Gateway-Owned Principal (S4)
// ---------------------------------------------------------------------------

export interface ClientIdentity {
  readonly clientId: string
  readonly viewer: Viewer
  readonly isHost?: boolean
}

const cloneViewer = (viewer: Viewer): Viewer =>
  viewer._tag === "Player"
    ? Object.freeze({ _tag: "Player" as const, playerId: String(viewer.playerId) })
    : viewer._tag === "Public"
      ? Object.freeze({ _tag: "Public" as const })
      : Object.freeze({ _tag: "Privileged" as const })

const cloneFrozenIdentity = (identity: ClientIdentity): ClientIdentity =>
  Object.freeze({
    clientId: String(identity.clientId),
    viewer: cloneViewer(identity.viewer),
    ...(identity.isHost === true ? { isHost: true as const } : {})
  })

export interface MultiplayerAuthenticator {
  readonly authenticate: (token: string) => Effect.Effect<ClientIdentity | null>
}

export const tokenAuthenticator = (
  tokens: Readonly<Record<string, ClientIdentity>>
): MultiplayerAuthenticator => {
  const frozenMap = new Map<string, ClientIdentity>()
  for (const [token, identity] of Object.entries(tokens)) {
    frozenMap.set(token, cloneFrozenIdentity(identity))
  }
  return {
    authenticate: (token) =>
      Effect.sync(() => {
        if (typeof token !== "string") return null
        const found = frozenMap.get(token)
        return found ? cloneFrozenIdentity(found) : null
      })
  }
}

// ---------------------------------------------------------------------------
// Transport-Agnostic Multiplayer Gateway
// ---------------------------------------------------------------------------

export interface MultiplayerGatewayOptions {
  readonly sessionId: string
  readonly authenticator: MultiplayerAuthenticator
  /**
   * When provided, authoritative server-derived deadline clock (in the game's
   * deadline timebase) overrides any client-supplied `observedAtMs` on `TriggerDeadline` (S4).
   */
  readonly resolveDeadlineTime?: () => number
}

export interface ConnectOptions {
  /** Resume event delivery from a previously acknowledged viewer cursor (S12). */
  readonly sinceEventSeq?: number
  /** Timeline identifier received in the previous `SnapshotSync`/`EventsBatch` (S22). */
  readonly timelineId?: string
}

export type ServerMessageHandler = (
  message: ServerMessage
) => unknown

export interface MultiplayerConnection {
  /** Frozen defensive copy of the authenticated principal (mutating it never affects gateway auth). */
  readonly identity: ClientIdentity
  readonly send: (
    raw: string | ClientMessage
  ) => Effect.Effect<readonly ServerMessage[], never, ChanceService>
  readonly disconnect: () => Effect.Effect<void>
}

export interface MultiplayerGateway {
  readonly sessionId: string
  readonly authenticate: (token: string) => Effect.Effect<ClientIdentity | null>
  readonly connect: (
    token: string,
    onServerMessage: ServerMessageHandler,
    options?: ConnectOptions
  ) => Effect.Effect<MultiplayerConnection | null>
  /** Stateless transport entrypoint: authenticates via `token` on every request (never trusts raw identity objects). */
  readonly handleMessage: (
    token: string,
    raw: string | ClientMessage
  ) => Effect.Effect<readonly ServerMessage[], never, ChanceService>
  readonly connectedClientCount: () => number
  readonly notifyStateChanged?: () => Effect.Effect<void>
  readonly close?: () => void
}

const canonicalWindowSignature = (windows: readonly DecisionWindow[]): string =>
  JSON.stringify(windows)

const toWireLegalActions = (groups: readonly LegalActionGroup[]) =>
  groups.map((g) => ({
    windowId: g.windowId,
    actionId: g.actionId,
    description: g.description,
    payloads: g.payloads.map((p) => ({
      payload: cloneStrictJson(p.payload),
      label: p.label
    })),
    truncated: g.truncated
  }))

/**
 * Executes a sync or async delivery handler safely and uninterruptibly, catching both
 * synchronous throws and rejected Promises without producing unhandled rejections or
 * releasing per-slot serialization locks while a transport Promise is still in flight (S21, S38).
 */
const deliverSafely = (
  handler: ServerMessageHandler,
  message: ServerMessage
): Effect.Effect<boolean> =>
  Effect.uninterruptible(
    Effect.tryPromise({
      try: () => Promise.resolve().then(() => handler(message)),
      catch: () => false as const
    }).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false))
    )
  )

export const createMultiplayerGateway = <S, Obs = S>(
  session: GameSession<S, Obs>,
  options: MultiplayerGatewayOptions
): MultiplayerGateway => {
  interface ClientSlot {
    readonly id: number
    readonly principal: ClientIdentity
    readonly deliver: ServerMessageHandler
    readonly deliveryMutex: Semaphore.Semaphore
    lastTimelineId: string
    lastEventCursor: number
    lastRevision: number
    lastStatus: SnapshotStatus
    lastPendingSignature: string
  }

  let nextSlotId = 1
  const clients = new Map<number, ClientSlot>()

  const readCommitted = () =>
    session.getCommittedState
      ? session.getCommittedState()
      : Effect.gen(function* () {
          const snapshot = yield* session.getSnapshot()
          const events = yield* session.getEvents()
          return {
            timelineId: "default-timeline",
            snapshot,
            events
          }
        })

  const resolvePrincipal = (token: string): Effect.Effect<ClientIdentity | null> =>
    options.authenticator.authenticate(token).pipe(
      Effect.map((id) => (id ? cloneFrozenIdentity(id) : null))
    )

  const buildObservationJson = (obs: Obs): Json => {
    if (!session.game.information) {
      return cloneStrictJson(
        Schema.encodeSync(session.game.worldSchema)(obs as unknown as S) as unknown as Json
      )
    }
    return cloneStrictJson(obs as unknown as Json)
  }

  const buildSnapshotSync = (
    principal: ClientIdentity,
    sinceEventSeq: number | undefined,
    sinceTimelineId: string | undefined,
    requestId?: string
  ): Effect.Effect<{
    readonly message: Extract<ServerMessage, { readonly _tag: "SnapshotSync" }>
    readonly timelineId: string
    readonly eventCursor: number
    readonly pendingSignature: string
  }> =>
    Effect.gen(function* () {
      const { timelineId, snapshot, events: allEvents } = yield* readCommitted()
      const obs = observeSnapshot(session.game, snapshot, principal.viewer, allEvents)
      const eventCursor =
        obs.events.length > 0 ? obs.events[obs.events.length - 1]!.seq : 0

      // Reset cursor if timeline changed (e.g. restoreSnapshot) or cursor is ahead of current timeline (S12, S22).
      const timelineChanged =
        sinceTimelineId !== undefined && sinceTimelineId !== timelineId
      const cursorReset =
        timelineChanged ||
        (sinceEventSeq !== undefined && sinceEventSeq > eventCursor)
      const filteredEvents =
        sinceEventSeq !== undefined && !cursorReset
          ? obs.events.filter((e) => e.seq > sinceEventSeq)
          : obs.events

      const canSubmit = principal.viewer._tag === "Player"
      const canWithdraw = principal.viewer._tag === "Player"
      const canTriggerDeadline = principal.isHost === true
      const isReadOnly = !canSubmit && !canTriggerDeadline

      const message: Extract<ServerMessage, { readonly _tag: "SnapshotSync" }> = {
        _tag: "SnapshotSync",
        sessionId: options.sessionId,
        timelineId,
        ...(requestId !== undefined ? { requestId } : {}),
        gameId: obs.gameId,
        gameVersion: obs.gameVersion,
        viewer: obs.viewer,
        capabilities: {
          canSubmit,
          canWithdraw,
          canTriggerDeadline,
          isReadOnly
        },
        status: obs.status,
        revision: obs.revision,
        logicalTime: obs.logicalTime,
        ...(obs.virtualTime !== undefined ? { virtualTime: obs.virtualTime } : {}),
        observation: buildObservationJson(obs.observation),
        formattedObservation: obs.formattedObservation,
        pendingWindows: obs.pendingWindows,
        legalActions: toWireLegalActions(obs.legalActions),
        events: filteredEvents,
        eventCursor,
        ...(cursorReset ? { cursorReset: true } : {}),
        outcome: obs.outcome
      }

      return {
        message,
        timelineId,
        eventCursor,
        pendingSignature: canonicalWindowSignature(obs.pendingWindows)
      }
    })

  const reconcileSlot = (slot: ClientSlot): Effect.Effect<void> =>
    slot.deliveryMutex.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (!clients.has(slot.id)) return
          const { timelineId, snapshot, events: allEvents } = yield* readCommitted()
          const obs = observeSnapshot(
            session.game,
            snapshot,
            slot.principal.viewer,
            allEvents
          )
          const eventCursor =
            obs.events.length > 0 ? obs.events[obs.events.length - 1]!.seq : 0
          const timelineChanged = slot.lastTimelineId !== timelineId
          const cursorRegressed =
            timelineChanged || slot.lastEventCursor > eventCursor
          const newEvents = cursorRegressed
            ? obs.events
            : obs.events.filter((e) => e.seq > slot.lastEventCursor)
          const pendingSig = canonicalWindowSignature(obs.pendingWindows)

          // Do NOT emit any wire frame when a private action left this viewer's
          // projected state, windows, status, and visible event stream completely unchanged.
          const hasVisibleChange =
            cursorRegressed ||
            newEvents.length > 0 ||
            obs.revision !== slot.lastRevision ||
            obs.status !== slot.lastStatus ||
            pendingSig !== slot.lastPendingSignature

          if (!hasVisibleChange) return

          const batch: Extract<ServerMessage, { readonly _tag: "EventsBatch" }> = {
            _tag: "EventsBatch",
            sessionId: options.sessionId,
            timelineId,
            revision: obs.revision,
            logicalTime: obs.logicalTime,
            ...(obs.virtualTime !== undefined ? { virtualTime: obs.virtualTime } : {}),
            status: obs.status,
            observation: buildObservationJson(obs.observation),
            formattedObservation: obs.formattedObservation,
            pendingWindows: obs.pendingWindows,
            legalActions: toWireLegalActions(obs.legalActions),
            events: newEvents,
            eventCursor,
            ...(cursorRegressed ? { cursorReset: true } : {}),
            outcome: obs.outcome
          }

          // Isolate delivery failures (sync throws + async rejections) per slot and advance
          // cursor ONLY after successful delivery (S11, S21, S30, S38).
          const delivered = yield* deliverSafely(slot.deliver, batch)
          if (delivered) {
            slot.lastTimelineId = timelineId
            slot.lastEventCursor = eventCursor
            slot.lastRevision = obs.revision
            slot.lastStatus = obs.status
            slot.lastPendingSignature = pendingSig
          }
        })
      )
    )

  const fanOutToConnectedClients = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (clients.size === 0) return

      // Serialize delivery + cursor updates per slot via `slot.deliveryMutex`, reading
      // committed state inside the slot lock so delayed async callbacks can never deliver
      // an older timeline after a reset or overwrite a newer cursor (S30, S38).
      for (const slot of [...clients.values()]) {
        yield* reconcileSlot(slot)
      }
    })

  // Notify connected clients immediately whenever a standalone session.restoreSnapshot commits (S31)
  const unsubscribeRestore = session.onTimelineRestored
    ? session.onTimelineRestored(() => Effect.runPromise(fanOutToConnectedClients()))
    : undefined

  const makeErrorReply = (
    principal: ClientIdentity,
    error: GameError,
    requestId?: string
  ): Extract<ServerMessage, { readonly _tag: "ErrorReply" }> => {
    const safe = sanitizeErrorForViewer(session.game, error, principal.viewer)
    return {
      _tag: "ErrorReply",
      sessionId: options.sessionId,
      ...(requestId !== undefined ? { requestId } : {}),
      code: safe.code,
      message: safe.message
    }
  }

  interface HandledResult {
    readonly replies: readonly ServerMessage[]
    readonly alreadyDelivered?: boolean
  }

  const handleMessageForSlot = (
    principal: ClientIdentity,
    raw: string | ClientMessage,
    slot?: ClientSlot
  ): Effect.Effect<HandledResult, never, ChanceService> =>
    Effect.gen(function* () {
      let msg: ClientMessage
      try {
        msg =
          typeof raw === "string"
            ? decodeClientMessage(raw)
            : Schema.decodeUnknownSync(ClientMessageSchema)(raw)
      } catch {
        return {
          replies: [
            {
              _tag: "ErrorReply",
              sessionId: options.sessionId,
              code: "InvalidWireMessage",
              message: "Malformed client message"
            } satisfies ServerMessage
          ]
        }
      }

      return yield* Match.value(msg).pipe(
        Match.tagsExhaustive({
          Sync: (syncMsg) =>
            Effect.gen(function* () {
              if (
                syncMsg.sinceEventSeq !== undefined &&
                (!Number.isSafeInteger(syncMsg.sinceEventSeq) || syncMsg.sinceEventSeq < 0)
              ) {
                return {
                  replies: [
                    {
                      _tag: "ErrorReply",
                      sessionId: options.sessionId,
                      ...(syncMsg.requestId !== undefined
                        ? { requestId: syncMsg.requestId }
                        : {}),
                      code: "ActionSchemaError",
                      message: "sinceEventSeq must be a non-negative integer"
                    } satisfies ServerMessage
                  ]
                }
              }
              if (slot) {
                // Serialize Sync snapshot read + delivery + cursor update uninterruptibly with fanOut (S30, S38)
                return yield* slot.deliveryMutex.withPermits(1)(
                  Effect.uninterruptible(
                    Effect.gen(function* () {
                      const built = yield* buildSnapshotSync(
                        principal,
                        syncMsg.sinceEventSeq,
                        syncMsg.timelineId,
                        syncMsg.requestId
                      )
                      const ok = yield* deliverSafely(slot.deliver, built.message)
                      if (ok) {
                        slot.lastTimelineId = built.timelineId
                        slot.lastEventCursor = built.eventCursor
                        slot.lastRevision = built.message.revision
                        slot.lastStatus = built.message.status
                        slot.lastPendingSignature = built.pendingSignature
                      }
                      return {
                        replies: [built.message],
                        alreadyDelivered: true as const
                      }
                    })
                  )
                )
              }
              const built = yield* buildSnapshotSync(
                principal,
                syncMsg.sinceEventSeq,
                syncMsg.timelineId,
                syncMsg.requestId
              )
              return { replies: [built.message] }
            }),

          SubmitCommand: (cmdMsg) =>
            Effect.gen(function* () {
              if (principal.viewer._tag !== "Player") {
                return {
                  replies: [
                    {
                      _tag: "ErrorReply",
                      sessionId: options.sessionId,
                      requestId: cmdMsg.commandId,
                      code: "UnauthorizedParticipantError",
                      message: "Only authenticated player clients may submit commands"
                    } satisfies ServerMessage
                  ]
                }
              }
              const playerId = principal.viewer.playerId
              const cmd = {
                id: cmdMsg.commandId,
                windowId: cmdMsg.windowId,
                playerId,
                actionId: cmdMsg.actionId,
                payload: cmdMsg.payload
              }
              const ackOrErr = yield* session
                .submit(cmd, {
                  ...(cmdMsg.expectedRevision !== undefined
                    ? {
                        expectedViewerRevision: {
                          viewer: principal.viewer,
                          revision: cmdMsg.expectedRevision
                        }
                      }
                    : {})
                })
                .pipe(
                  Effect.map((ack) => ({ ok: true as const, ack })),
                  Effect.catch((err) => Effect.succeed({ ok: false as const, err }))
                )

              if (!ackOrErr.ok) {
                return { replies: [makeErrorReply(principal, ackOrErr.err, cmdMsg.commandId)] }
              }

              const postSnap = yield* session.getSnapshot()
              const postObs = observeSnapshot(session.game, postSnap, principal.viewer)
              const ackReply: ServerMessage = {
                _tag: "CommandAck",
                sessionId: options.sessionId,
                commandId: ackOrErr.ack.commandId,
                deduplicated: ackOrErr.ack.deduplicated,
                revision: postObs.revision,
                logicalTime: postObs.logicalTime
              }

              if (!ackOrErr.ack.deduplicated) {
                yield* fanOutToConnectedClients()
              }

              return { replies: [ackReply] }
            }),

          Withdraw: (wMsg) =>
            Effect.gen(function* () {
              if (principal.viewer._tag !== "Player") {
                return {
                  replies: [
                    {
                      _tag: "ErrorReply",
                      sessionId: options.sessionId,
                      requestId: wMsg.withdrawId,
                      code: "UnauthorizedParticipantError",
                      message: "Only authenticated player clients may withdraw submissions"
                    } satisfies ServerMessage
                  ]
                }
              }
              const playerId = principal.viewer.playerId
              const withdrawInput = {
                id: wMsg.withdrawId,
                windowId: wMsg.windowId,
                playerId
              }
              const ackOrErr = yield* session
                .withdraw(withdrawInput, {
                  ...(wMsg.expectedRevision !== undefined
                    ? {
                        expectedViewerRevision: {
                          viewer: principal.viewer,
                          revision: wMsg.expectedRevision
                        }
                      }
                    : {})
                })
                .pipe(
                  Effect.map((ack) => ({ ok: true as const, ack })),
                  Effect.catch((err) => Effect.succeed({ ok: false as const, err }))
                )

              if (!ackOrErr.ok) {
                return { replies: [makeErrorReply(principal, ackOrErr.err, wMsg.withdrawId)] }
              }

              const postSnap = yield* session.getSnapshot()
              const postObs = observeSnapshot(session.game, postSnap, principal.viewer)
              const ackReply: ServerMessage = {
                _tag: "CommandAck",
                sessionId: options.sessionId,
                commandId: ackOrErr.ack.commandId,
                deduplicated: ackOrErr.ack.deduplicated,
                revision: postObs.revision,
                logicalTime: postObs.logicalTime
              }

              if (!ackOrErr.ack.deduplicated) {
                yield* fanOutToConnectedClients()
              }

              return { replies: [ackReply] }
            }),

          TriggerDeadline: (dlMsg) =>
            Effect.gen(function* () {
              if (principal.isHost !== true) {
                return {
                  replies: [
                    {
                      _tag: "ErrorReply",
                      sessionId: options.sessionId,
                      requestId: dlMsg.deadlineId,
                      code: "UnauthorizedParticipantError",
                      message: "Only host clients may trigger deadlines"
                    } satisfies ServerMessage
                  ]
                }
              }
              const authoritativeNowMs = options.resolveDeadlineTime
                ? options.resolveDeadlineTime()
                : dlMsg.observedAtMs
              const dlInput = {
                id: dlMsg.deadlineId,
                windowId: dlMsg.windowId,
                observedAtMs: authoritativeNowMs
              }
              const ackOrErr = yield* session
                .triggerDeadline(dlInput, {
                  ...(options.resolveDeadlineTime ? { serverDerivedClock: true } : {}),
                  ...(dlMsg.expectedRevision !== undefined
                    ? {
                        expectedViewerRevision: {
                          viewer: principal.viewer,
                          revision: dlMsg.expectedRevision
                        }
                      }
                    : {})
                })
                .pipe(
                  Effect.map((ack) => ({ ok: true as const, ack })),
                  Effect.catch((err) => Effect.succeed({ ok: false as const, err }))
                )

              if (!ackOrErr.ok) {
                return { replies: [makeErrorReply(principal, ackOrErr.err, dlMsg.deadlineId)] }
              }

              const postSnap = yield* session.getSnapshot()
              const postObs = observeSnapshot(session.game, postSnap, principal.viewer)
              const ackReply: ServerMessage = {
                _tag: "CommandAck",
                sessionId: options.sessionId,
                commandId: ackOrErr.ack.commandId,
                deduplicated: ackOrErr.ack.deduplicated,
                revision: postObs.revision,
                logicalTime: postObs.logicalTime
              }

              if (!ackOrErr.ack.deduplicated) {
                yield* fanOutToConnectedClients()
              }

              return { replies: [ackReply] }
            }),

          QueryActionChoices: (qMsg) =>
            Effect.gen(function* () {
              if (principal.viewer._tag !== "Player") {
                return {
                  replies: [
                    {
                      _tag: "ErrorReply",
                      sessionId: options.sessionId,
                      requestId: qMsg.requestId,
                      code: "UnauthorizedParticipantError",
                      message: "Only authenticated player clients may query action choices"
                    } satisfies ServerMessage
                  ]
                }
              }
              const snapshot = yield* session.getSnapshot()
              const resOrErr = yield* queryActionChoices(
                session.game,
                snapshot,
                qMsg.windowId,
                principal.viewer.playerId,
                qMsg.actionId,
                qMsg.partial ?? {}
              ).pipe(
                Effect.map((result) => ({ ok: true as const, result })),
                Effect.catch((err) => Effect.succeed({ ok: false as const, err }))
              )

              if (!resOrErr.ok) {
                return { replies: [makeErrorReply(principal, resOrErr.err, qMsg.requestId)] }
              }

              return {
                replies: [
                  {
                    _tag: "ActionChoicesReply",
                    sessionId: options.sessionId,
                    requestId: qMsg.requestId,
                    result: cloneStrictJson(resOrErr.result as unknown as Json)
                  } satisfies ServerMessage
                ]
              }
            })
        })
      )
    })

  return {
    sessionId: options.sessionId,
    authenticate: resolvePrincipal,
    connect: (token, onServerMessage, connectOptions) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(token)
        if (!principal) return null

        const sinceEventSeq = connectOptions?.sinceEventSeq
        if (
          sinceEventSeq !== undefined &&
          (!Number.isSafeInteger(sinceEventSeq) || sinceEventSeq < 0)
        ) {
          return null
        }

        const built = yield* buildSnapshotSync(
          principal,
          sinceEventSeq,
          connectOptions?.timelineId
        )

        // Only register slot if initial sync delivery (sync or async) succeeds (S11, S21)
        const initialDelivered = yield* deliverSafely(onServerMessage, built.message)
        if (!initialDelivered) return null

        const slotId = nextSlotId++
        const slot: ClientSlot = {
          id: slotId,
          principal,
          deliver: onServerMessage,
          deliveryMutex: Semaphore.makeUnsafe(1),
          lastTimelineId: built.timelineId,
          lastEventCursor: built.eventCursor,
          lastRevision: built.message.revision,
          lastStatus: built.message.status,
          lastPendingSignature: built.pendingSignature
        }
        clients.set(slotId, slot)
        // Reconcile immediately in case a restore or mutation committed while the initial
        // async handshake callback was pending (S39). Remove the slot if connect fails,
        // defects (e.g. throwing formatter), or is interrupted before returning the handle (S7).
        yield* reconcileSlot(slot).pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit)
              ? Effect.sync(() => {
                  clients.delete(slotId)
                })
              : Effect.void
          )
        )

        return {
          get identity() {
            return cloneFrozenIdentity(principal)
          },
          send: (raw) =>
            Effect.gen(function* () {
              if (!clients.has(slotId)) {
                return [
                  {
                    _tag: "ErrorReply",
                    sessionId: options.sessionId,
                    code: "Disconnected",
                    message: "Client connection is closed"
                  } satisfies ServerMessage
                ]
              }
              const handled = yield* handleMessageForSlot(principal, raw, slot)
              if (!handled.alreadyDelivered) {
                for (const r of handled.replies) {
                  yield* slot.deliveryMutex.withPermits(1)(
                    deliverSafely(onServerMessage, r)
                  )
                }
              }
              return handled.replies
            }),
          disconnect: () =>
            Effect.sync(() => {
              clients.delete(slotId)
            })
        }
      }),

    handleMessage: (token, raw) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(token)
        if (!principal) {
          return [
            {
              _tag: "ErrorReply",
              sessionId: options.sessionId,
              code: "UnauthorizedParticipantError",
              message: "Invalid or missing authentication token"
            } satisfies ServerMessage
          ]
        }
        const handled = yield* handleMessageForSlot(principal, raw)
        return handled.replies
      }),

    connectedClientCount: () => clients.size,
    notifyStateChanged: () => fanOutToConnectedClients(),
    close: () => {
      unsubscribeRestore?.()
      clients.clear()
    }
  }
}

// ---------------------------------------------------------------------------
// In-Memory JSON-Wire Local Transport Hub (for testing & local multi-client)
// ---------------------------------------------------------------------------

export interface LocalWireClient {
  readonly identity: ClientIdentity
  readonly received: readonly ServerMessage[]
  readonly rawReceivedFrames: readonly string[]
  readonly send: (
    message: ClientMessage
  ) => Effect.Effect<readonly ServerMessage[], never, ChanceService>
  readonly sync: (
    sinceEventSeq?: number,
    timelineId?: string
  ) => Effect.Effect<readonly ServerMessage[], never, ChanceService>
  readonly disconnect: () => Effect.Effect<void>
}

export interface LocalTransportHub {
  readonly connectClient: (
    token: string,
    options?: ConnectOptions
  ) => Effect.Effect<LocalWireClient | null>
  readonly connectedClientCount: () => number
  readonly notifyStateChanged?: () => Effect.Effect<void>
  readonly close?: () => void
}

/**
 * Simulates full JSON wire serialization/deserialization between multiple
 * clients and a `MultiplayerGateway` with zero transport or runtime dependencies.
 */
export const createLocalTransportHub = (
  gateway: MultiplayerGateway
): LocalTransportHub => ({
  connectClient: (token, connectOptions) =>
    Effect.gen(function* () {
      const received: ServerMessage[] = []
      const rawReceivedFrames: string[] = []

      const connection = yield* gateway.connect(
        token,
        (serverMsg) => {
          const wireJson = encodeServerMessage(serverMsg)
          rawReceivedFrames.push(wireJson)
          received.push(decodeServerMessage(wireJson))
        },
        connectOptions
      )

      if (!connection) return null

      return {
        get identity() {
          return connection.identity
        },
        get received() {
          return received
        },
        get rawReceivedFrames() {
          return rawReceivedFrames
        },
        send: (message) =>
          Effect.gen(function* () {
            const wireJson = JSON.stringify(
              Schema.encodeSync(ClientMessageSchema)(message)
            )
            const replies = yield* connection.send(wireJson)
            return replies.map((r) => decodeServerMessage(encodeServerMessage(r)))
          }),
        sync: (sinceEventSeq, timelineId) =>
          Effect.gen(function* () {
            const msg: ClientMessage = {
              _tag: "Sync",
              ...(sinceEventSeq !== undefined ? { sinceEventSeq } : {}),
              ...(timelineId !== undefined ? { timelineId } : {})
            }
            const wireJson = JSON.stringify(
              Schema.encodeSync(ClientMessageSchema)(msg)
            )
            const replies = yield* connection.send(wireJson)
            return replies.map((r) => decodeServerMessage(encodeServerMessage(r)))
          }),
        disconnect: () => connection.disconnect()
      }
    }),

  connectedClientCount: () => gateway.connectedClientCount()
})
