import { Effect, Layer, Schema } from "effect"
import type { SelectionQueryResult } from "../actions/index.js"
import type { GameDefinition } from "../core/definition.js"
import type { GameError } from "../core/errors.js"
import {
  advance,
  cloneStrictJson,
  createInitialSnapshot,
  deserializeSnapshot,
  encodeSnapshot,
  initGame,
  queryActionChoices,
  serializeSnapshot,
  submitCommand,
  triggerDeadline,
  withdrawSubmission,
  type LegalActionGroup
} from "../core/kernel.js"
import { createSession, type GameSession } from "../core/session.js"
import {
  Viewer,
  type DecisionWindow,
  type GameEvent,
  type Json,
  type ReplayLog,
  type Snapshot,
  type SnapshotStatus
} from "../core/types.js"

export interface ClientOutcome {
  readonly winner: string | null
  readonly isDraw: boolean
  readonly scores?: Readonly<Record<string, number>>
  readonly summary: string
}

const extractSnapshotSeed = (randomState: Json | undefined): number => {
  if (
    randomState !== null &&
    randomState !== undefined &&
    typeof randomState === "object" &&
    !Array.isArray(randomState)
  ) {
    const raw = (randomState as Record<string, unknown>)["seed"]
    if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
      return raw
    }
  }
  return 1
}
import { observeSnapshot } from "../information/index.js"
import {
  ClientMessageSchema,
  createMultiplayerGateway,
  decodeServerMessage,
  encodeServerMessage,
  tokenAuthenticator,
  type ClientMessage,
  type MultiplayerConnection,
  type MultiplayerGateway,
  type ServerMessage
} from "../multiplayer/index.js"
import { ChanceService } from "../probability/index.js"

// ---------------------------------------------------------------------------
// Framework-Neutral Client Protocol Types & Capabilities (§9, §11)
// ---------------------------------------------------------------------------

export type ClientMode = "local" | "remote" | "replay" | "scenario" | "simulation"

export type ClientConnectionStatus =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "closed"

export type ClientCommandStatus = "idle" | "submitting" | "accepted" | "rejected"

export interface ClientCapabilities {
  readonly mode: ClientMode
  readonly isReadOnly: boolean
  readonly isIsolated: boolean
  readonly canSubmit: boolean
  readonly canWithdraw: boolean
  readonly canTriggerDeadline: boolean
  readonly canSwitchViewer: boolean
  readonly canStepReplay: boolean
}

export interface ClientObservation<Obs = Json> {
  readonly sessionId: string
  readonly timelineId: string
  readonly gameId: string
  readonly gameVersion: string
  readonly viewer: Viewer
  readonly status: SnapshotStatus
  readonly revision: number
  readonly logicalTime: number
  readonly virtualTime?: number
  readonly observation: Obs
  readonly formattedObservation: string
  readonly pendingWindows: readonly DecisionWindow[]
  readonly legalActions: readonly LegalActionGroup[]
  readonly events: readonly GameEvent[]
  readonly eventCursor: number
  readonly outcome: ClientOutcome | null
}

export interface ClientErrorInfo {
  readonly code: string
  readonly message: string
}

export interface ClientReplayState {
  readonly stepIndex: number
  readonly totalSteps: number
}

export interface ClientState<Obs = Json> {
  readonly capabilities: ClientCapabilities
  readonly connectionStatus: ClientConnectionStatus
  readonly commandStatus: ClientCommandStatus
  readonly lastError: ClientErrorInfo | null
  readonly observation: ClientObservation<Obs> | null
  readonly replay?: ClientReplayState
  readonly rawFrameCount: number
}

export interface ClientSubmitInput {
  readonly commandId?: string
  readonly windowId: string
  readonly actionId: string
  readonly payload: Json
  readonly expectedRevision?: number
}

export interface ClientWithdrawInput {
  readonly withdrawId?: string
  readonly windowId: string
  readonly expectedRevision?: number
}

export interface ClientDeadlineInput {
  readonly deadlineId?: string
  readonly windowId: string
  readonly observedAtMs: number
  readonly expectedRevision?: number
}

export interface ClientChoicesInput {
  readonly windowId: string
  readonly actionId: string
  readonly partial?: Readonly<Record<string, Json>>
}

export type ClientCommandResult =
  | {
      readonly ok: true
      readonly commandId: string
      readonly deduplicated: boolean
      readonly revision: number
      readonly logicalTime: number
    }
  | {
      readonly ok: false
      readonly code: string
      readonly message: string
    }

export type ClientChoicesResult =
  | {
      readonly ok: true
      readonly result: SelectionQueryResult
    }
  | {
      readonly ok: false
      readonly code: string
      readonly message: string
    }

export type ClientStateListener<Obs = Json> = (state: ClientState<Obs>) => void

export interface GameClient<Obs = Json> {
  readonly getState: () => ClientState<Obs>
  readonly observe: () => ClientObservation<Obs> | null
  readonly subscribe: (listener: ClientStateListener<Obs>) => () => void
  readonly sync: () => Promise<ClientObservation<Obs>>
  readonly submit: (input: ClientSubmitInput) => Promise<ClientCommandResult>
  readonly withdraw: (input: ClientWithdrawInput) => Promise<ClientCommandResult>
  readonly triggerDeadline: (input: ClientDeadlineInput) => Promise<ClientCommandResult>
  readonly queryActionChoices: (input: ClientChoicesInput) => Promise<ClientChoicesResult>
  readonly setViewer: (viewer: Viewer) => Promise<ClientObservation<Obs>>
  readonly stepReplay: (stepIndex: number) => Promise<ClientObservation<Obs>>
  readonly reconnect: () => Promise<ClientObservation<Obs>>
  readonly getRawFrames: () => readonly string[]
  readonly close: () => Promise<void>
}

// ---------------------------------------------------------------------------
// Transport Interface
// ---------------------------------------------------------------------------

export interface ClientTransportCallbacks {
  readonly onServerMessage: (message: ServerMessage, rawFrame?: string) => void
  readonly onStatusChange: (status: ClientConnectionStatus) => void
  readonly onReplayProgress?: (replay: ClientReplayState) => void
  readonly onCapabilitiesChange?: (capabilities: ClientCapabilities) => void
}

export interface ClientTransport {
  readonly capabilities: ClientCapabilities
  readonly connect: (
    callbacks: ClientTransportCallbacks,
    resume?: { readonly sinceEventSeq?: number; readonly timelineId?: string }
  ) => Promise<void>
  readonly send: (message: ClientMessage) => Promise<readonly ServerMessage[]>
  readonly setViewer?: (viewer: Viewer) => Promise<ServerMessage>
  readonly stepReplay?: (stepIndex: number) => Promise<ServerMessage>
  readonly reconnect: (resume?: {
    readonly sinceEventSeq?: number
    readonly timelineId?: string
  }) => Promise<void>
  readonly close: () => Promise<void>
}

// ---------------------------------------------------------------------------
// Helpers: Cloning, Counters, Wire Normalization
// ---------------------------------------------------------------------------

let clientSeqCounter = 0

const nextId = (prefix: string): string => {
  clientSeqCounter += 1
  return `${prefix}-${Date.now()}-${clientSeqCounter}`
}

const cloneViewer = (viewer: Viewer): Viewer =>
  viewer._tag === "Player"
    ? { _tag: "Player", playerId: String(viewer.playerId) }
    : viewer._tag === "Public"
      ? { _tag: "Public" }
      : { _tag: "Privileged" }

const cloneObservation = <Obs>(obs: ClientObservation<Obs>): ClientObservation<Obs> => ({
  sessionId: obs.sessionId,
  timelineId: obs.timelineId,
  gameId: obs.gameId,
  gameVersion: obs.gameVersion,
  viewer: cloneViewer(obs.viewer),
  status: obs.status,
  revision: obs.revision,
  logicalTime: obs.logicalTime,
  ...(obs.virtualTime !== undefined ? { virtualTime: obs.virtualTime } : {}),
  observation: cloneStrictJson(obs.observation as unknown as Json) as unknown as Obs,
  formattedObservation: obs.formattedObservation,
  pendingWindows: cloneStrictJson(obs.pendingWindows as unknown as Json) as unknown as readonly DecisionWindow[],
  legalActions: cloneStrictJson(obs.legalActions as unknown as Json) as unknown as readonly LegalActionGroup[],
  events: cloneStrictJson(obs.events as unknown as Json) as unknown as readonly GameEvent[],
  eventCursor: obs.eventCursor,
  outcome: obs.outcome ? (cloneStrictJson(obs.outcome as unknown as Json) as unknown as ClientOutcome) : null
})

const cloneState = <Obs>(state: ClientState<Obs>): ClientState<Obs> => ({
  capabilities: { ...state.capabilities },
  connectionStatus: state.connectionStatus,
  commandStatus: state.commandStatus,
  lastError: state.lastError ? { ...state.lastError } : null,
  observation: state.observation ? cloneObservation(state.observation) : null,
  ...(state.replay ? { replay: { ...state.replay } } : {}),
  rawFrameCount: state.rawFrameCount
})

const mergeEvents = (
  previous: readonly GameEvent[],
  incoming: readonly GameEvent[],
  reset: boolean
): readonly GameEvent[] => {
  if (reset || previous.length === 0) {
    return incoming.slice()
  }
  if (incoming.length === 0) return previous
  const seenSeqs = new Set<number>(previous.map((e) => e.seq))
  const merged = previous.slice()
  for (const ev of incoming) {
    if (!seenSeqs.has(ev.seq)) {
      seenSeqs.add(ev.seq)
      merged.push(ev)
    }
  }
  merged.sort((a, b) => a.seq - b.seq)
  return merged
}

const applyServerObservation = <Obs>(
  prev: ClientObservation<Obs> | null,
  msg: Extract<ServerMessage, { readonly _tag: "SnapshotSync" | "EventsBatch" }>
): ClientObservation<Obs> => {
  const nextViewer: Viewer =
    msg._tag === "SnapshotSync"
      ? cloneViewer(msg.viewer)
      : prev
        ? cloneViewer(prev.viewer)
        : Viewer.public
  const nextGameId = msg._tag === "SnapshotSync" ? msg.gameId : (prev?.gameId ?? "unknown")
  const nextGameVersion =
    msg._tag === "SnapshotSync" ? msg.gameVersion : (prev?.gameVersion ?? "0.0.0")

  const viewerChanged =
    prev !== null &&
    (prev.viewer._tag !== nextViewer._tag ||
      (prev.viewer._tag === "Player" &&
        nextViewer._tag === "Player" &&
        prev.viewer.playerId !== nextViewer.playerId))
  const timelineChanged = prev !== null && prev.timelineId !== msg.timelineId
  const resetEvents =
    prev === null ||
    msg.cursorReset === true ||
    timelineChanged ||
    viewerChanged ||
    (msg._tag === "SnapshotSync" &&
      msg.events.length > 0 &&
      msg.events[0]!.seq <= (prev.events[0]?.seq ?? 0))

  const mergedEvents = mergeEvents(prev?.events ?? [], msg.events, resetEvents)

  return {
    sessionId: msg.sessionId,
    timelineId: msg.timelineId,
    gameId: nextGameId,
    gameVersion: nextGameVersion,
    viewer: nextViewer,
    status: msg.status,
    revision: msg.revision,
    logicalTime: msg.logicalTime,
    ...(msg.virtualTime !== undefined ? { virtualTime: msg.virtualTime } : {}),
    observation: cloneStrictJson(msg.observation) as unknown as Obs,
    formattedObservation: msg.formattedObservation,
    pendingWindows: cloneStrictJson(msg.pendingWindows as unknown as Json) as unknown as readonly DecisionWindow[],
    legalActions: cloneStrictJson(msg.legalActions as unknown as Json) as unknown as readonly LegalActionGroup[],
    events: cloneStrictJson(mergedEvents as unknown as Json) as unknown as readonly GameEvent[],
    eventCursor: msg.eventCursor,
    outcome: msg.outcome ? (cloneStrictJson(msg.outcome as unknown as Json) as unknown as ClientOutcome) : null
  }
}

// ---------------------------------------------------------------------------
// Core GameClient Factory
// ---------------------------------------------------------------------------

export const createGameClient = async <Obs = Json>(
  transport: ClientTransport
): Promise<GameClient<Obs>> => {
  const listeners = new Set<ClientStateListener<Obs>>()
  const rawFrames: string[] = []
  const appliedSyncRequestIds = new Set<string>()
  let closed = false

  let state: ClientState<Obs> = {
    capabilities: { ...transport.capabilities },
    connectionStatus: "connecting",
    commandStatus: "idle",
    lastError: null,
    observation: null,
    rawFrameCount: 0
  }

  const notify = () => {
    const snap = cloneState(state)
    for (const listener of [...listeners]) {
      try {
        listener(snap)
      } catch {
        // Isolate broken UI listeners from sibling subscribers
      }
    }
  }

  const handleServerMessage = (msg: ServerMessage, rawFrame?: string) => {
    if (rawFrame !== undefined) {
      rawFrames.push(rawFrame)
    }
    if (msg._tag === "SnapshotSync" || msg._tag === "EventsBatch") {
      if (msg._tag === "SnapshotSync" && msg.requestId !== undefined) {
        appliedSyncRequestIds.add(msg.requestId)
        if (appliedSyncRequestIds.size > 64) {
          const oldest = appliedSyncRequestIds.values().next().value
          if (oldest !== undefined) appliedSyncRequestIds.delete(oldest)
        }
      }
      const nextObs = applyServerObservation(state.observation, msg)
      const isReplayMode = state.capabilities.mode === "replay"
      let caps: ClientCapabilities
      if (msg._tag === "SnapshotSync" && msg.capabilities !== undefined) {
        const readOnly = isReplayMode || msg.capabilities.isReadOnly
        caps = {
          ...state.capabilities,
          isReadOnly: readOnly,
          canSubmit: !readOnly && msg.capabilities.canSubmit,
          canWithdraw: !readOnly && msg.capabilities.canWithdraw,
          canTriggerDeadline: !isReplayMode && msg.capabilities.canTriggerDeadline
        }
      } else {
        const canActAsPlayer = nextObs.viewer._tag === "Player"
        const readOnly =
          isReplayMode ||
          (!canActAsPlayer && !state.capabilities.canTriggerDeadline)
        caps = {
          ...state.capabilities,
          isReadOnly: readOnly,
          canSubmit: !isReplayMode && canActAsPlayer && state.capabilities.canSubmit,
          canWithdraw: !isReplayMode && canActAsPlayer && state.capabilities.canWithdraw
        }
      }
      state = {
        ...state,
        capabilities: caps,
        observation: nextObs,
        rawFrameCount: rawFrames.length
      }
      notify()
      return
    }
    if (msg._tag === "ErrorReply") {
      state = {
        ...state,
        lastError: { code: msg.code, message: msg.message },
        rawFrameCount: rawFrames.length
      }
      notify()
      return
    }
    if (rawFrame !== undefined) {
      state = {
        ...state,
        rawFrameCount: rawFrames.length
      }
      notify()
    }
  }

  const callbacks: ClientTransportCallbacks = {
    onServerMessage: handleServerMessage,
    onStatusChange: (connectionStatus) => {
      state = { ...state, connectionStatus }
      notify()
    },
    onReplayProgress: (replay) => {
      state = { ...state, replay: { ...replay } }
      notify()
    },
    onCapabilitiesChange: (capabilities) => {
      state = { ...state, capabilities: { ...capabilities } }
      notify()
    }
  }

  await transport.connect(callbacks)

  const ensureOpen = (): ClientErrorInfo | null => {
    if (closed) {
      return { code: "ClientClosed", message: "GameClient is closed" }
    }
    return null
  }

  const extractCommandResult = (
    replies: readonly ServerMessage[],
    expectedId: string
  ): ClientCommandResult => {
    for (const r of replies) {
      if (r._tag === "CommandAck" && r.commandId === expectedId) {
        state = { ...state, commandStatus: "accepted", lastError: null }
        notify()
        return {
          ok: true,
          commandId: r.commandId,
          deduplicated: r.deduplicated,
          revision: r.revision,
          logicalTime: r.logicalTime
        }
      }
      if (r._tag === "ErrorReply") {
        state = {
          ...state,
          commandStatus: "rejected",
          lastError: { code: r.code, message: r.message }
        }
        notify()
        return { ok: false, code: r.code, message: r.message }
      }
    }
    const err = { code: "UnexpectedReply", message: "Server did not acknowledge command" }
    state = { ...state, commandStatus: "rejected", lastError: err }
    notify()
    return { ok: false, ...err }
  }

  const sync = async (): Promise<ClientObservation<Obs>> => {
    if (closed) throw new Error("GameClient is closed")
    const requestId = nextId("sync")
    const replies = await transport.send({
      _tag: "Sync",
      requestId,
      ...(state.observation
        ? {
            sinceEventSeq: state.observation.eventCursor,
            timelineId: state.observation.timelineId
          }
        : {})
    })
    for (const r of replies) {
      if (r._tag === "SnapshotSync") {
        // Avoid double-applying a Sync response that the transport already delivered via onServerMessage (S6)
        if (r.requestId === undefined || !appliedSyncRequestIds.has(r.requestId)) {
          handleServerMessage(r)
        }
      } else if (r._tag === "ErrorReply") {
        throw new Error(`${r.code}: ${r.message}`)
      }
    }
    if (!state.observation) {
      throw new Error("Sync did not yield an observation")
    }
    return cloneObservation(state.observation)
  }

  const submit = async (input: ClientSubmitInput): Promise<ClientCommandResult> => {
    const closedErr = ensureOpen()
    if (closedErr) return { ok: false, ...closedErr }
    if (!state.capabilities.canSubmit || state.capabilities.isReadOnly) {
      const err = {
        code: "ReadOnlyClientError",
        message: `Client in "${state.capabilities.mode}" mode cannot submit commands`
      }
      state = { ...state, commandStatus: "rejected", lastError: err }
      notify()
      return { ok: false, ...err }
    }
    const commandId = input.commandId ?? nextId("cmd")
    state = { ...state, commandStatus: "submitting", lastError: null }
    notify()
    try {
      const replies = await transport.send({
        _tag: "SubmitCommand",
        commandId,
        windowId: input.windowId,
        actionId: input.actionId,
        payload: cloneStrictJson(input.payload),
        ...(input.expectedRevision !== undefined
          ? { expectedRevision: input.expectedRevision }
          : {})
      })
      return extractCommandResult(replies, commandId)
    } catch (error) {
      const err = {
        code: "TransportError",
        message: error instanceof Error ? error.message : String(error)
      }
      state = { ...state, commandStatus: "rejected", lastError: err }
      notify()
      return { ok: false, ...err }
    }
  }

  const withdraw = async (input: ClientWithdrawInput): Promise<ClientCommandResult> => {
    const closedErr = ensureOpen()
    if (closedErr) return { ok: false, ...closedErr }
    if (!state.capabilities.canWithdraw || state.capabilities.isReadOnly) {
      const err = {
        code: "ReadOnlyClientError",
        message: `Client in "${state.capabilities.mode}" mode cannot withdraw submissions`
      }
      state = { ...state, commandStatus: "rejected", lastError: err }
      notify()
      return { ok: false, ...err }
    }
    const withdrawId = input.withdrawId ?? nextId("wd")
    state = { ...state, commandStatus: "submitting", lastError: null }
    notify()
    try {
      const replies = await transport.send({
        _tag: "Withdraw",
        withdrawId,
        windowId: input.windowId,
        ...(input.expectedRevision !== undefined
          ? { expectedRevision: input.expectedRevision }
          : {})
      })
      return extractCommandResult(replies, withdrawId)
    } catch (error) {
      const err = {
        code: "TransportError",
        message: error instanceof Error ? error.message : String(error)
      }
      state = { ...state, commandStatus: "rejected", lastError: err }
      notify()
      return { ok: false, ...err }
    }
  }

  const triggerDeadlineFn = async (
    input: ClientDeadlineInput
  ): Promise<ClientCommandResult> => {
    const closedErr = ensureOpen()
    if (closedErr) return { ok: false, ...closedErr }
    if (!state.capabilities.canTriggerDeadline || state.capabilities.isReadOnly) {
      const err = {
        code: "UnauthorizedParticipantError",
        message: `Client in "${state.capabilities.mode}" mode cannot trigger deadlines`
      }
      state = { ...state, commandStatus: "rejected", lastError: err }
      notify()
      return { ok: false, ...err }
    }
    const deadlineId = input.deadlineId ?? nextId("dl")
    state = { ...state, commandStatus: "submitting", lastError: null }
    notify()
    try {
      const replies = await transport.send({
        _tag: "TriggerDeadline",
        deadlineId,
        windowId: input.windowId,
        observedAtMs: input.observedAtMs,
        ...(input.expectedRevision !== undefined
          ? { expectedRevision: input.expectedRevision }
          : {})
      })
      return extractCommandResult(replies, deadlineId)
    } catch (error) {
      const err = {
        code: "TransportError",
        message: error instanceof Error ? error.message : String(error)
      }
      state = { ...state, commandStatus: "rejected", lastError: err }
      notify()
      return { ok: false, ...err }
    }
  }

  const queryChoicesFn = async (
    input: ClientChoicesInput
  ): Promise<ClientChoicesResult> => {
    const closedErr = ensureOpen()
    if (closedErr) return { ok: false, ...closedErr }
    const requestId = nextId("choices")
    try {
      const replies = await transport.send({
        _tag: "QueryActionChoices",
        requestId,
        windowId: input.windowId,
        actionId: input.actionId,
        ...(input.partial !== undefined
          ? { partial: cloneStrictJson(input.partial as unknown as Json) as Record<string, Json> }
          : {})
      })
      for (const r of replies) {
        if (r._tag === "ActionChoicesReply" && r.requestId === requestId) {
          return {
            ok: true,
            result: cloneStrictJson(r.result) as unknown as SelectionQueryResult
          }
        }
        if (r._tag === "ErrorReply") {
          return { ok: false, code: r.code, message: r.message }
        }
      }
      return { ok: false, code: "UnexpectedReply", message: "No action choices reply received" }
    } catch (error) {
      return {
        ok: false,
        code: "TransportError",
        message: error instanceof Error ? error.message : String(error)
      }
    }
  }

  const setViewerFn = async (viewer: Viewer): Promise<ClientObservation<Obs>> => {
    if (closed) throw new Error("GameClient is closed")
    if (!state.capabilities.canSwitchViewer || !transport.setViewer) {
      throw new Error(
        `Viewer switching is not permitted on "${state.capabilities.mode}" transport`
      )
    }
    const msg = await transport.setViewer(cloneViewer(viewer))
    if (msg._tag === "SnapshotSync") {
      handleServerMessage(msg)
    }
    if (!state.observation) {
      throw new Error("setViewer did not produce an observation")
    }
    return cloneObservation(state.observation)
  }

  const stepReplayFn = async (stepIndex: number): Promise<ClientObservation<Obs>> => {
    if (closed) throw new Error("GameClient is closed")
    if (!state.capabilities.canStepReplay || !transport.stepReplay) {
      throw new Error(
        `Replay stepping is not supported on "${state.capabilities.mode}" transport`
      )
    }
    const msg = await transport.stepReplay(stepIndex)
    if (msg._tag === "SnapshotSync") {
      handleServerMessage(msg)
    }
    if (!state.observation) {
      throw new Error("stepReplay did not produce an observation")
    }
    return cloneObservation(state.observation)
  }

  const reconnectFn = async (): Promise<ClientObservation<Obs>> => {
    if (closed) throw new Error("GameClient is closed")
    state = { ...state, connectionStatus: "reconnecting" }
    notify()
    const resume = state.observation
      ? {
          sinceEventSeq: state.observation.eventCursor,
          timelineId: state.observation.timelineId
        }
      : undefined
    await transport.reconnect(resume)
    if (!state.observation) {
      return await sync()
    }
    return cloneObservation(state.observation)
  }

  const closeFn = async (): Promise<void> => {
    if (closed) return
    closed = true
    await transport.close()
    state = { ...state, connectionStatus: "closed" }
    notify()
    listeners.clear()
  }

  return {
    getState: () => cloneState(state),
    observe: () => (state.observation ? cloneObservation(state.observation) : null),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    sync,
    submit,
    withdraw,
    triggerDeadline: triggerDeadlineFn,
    queryActionChoices: queryChoicesFn,
    setViewer: setViewerFn,
    stepReplay: stepReplayFn,
    reconnect: reconnectFn,
    getRawFrames: () => rawFrames.slice(),
    close: closeFn
  }
}

export const GameClient = {
  make: createGameClient
} as const

// ---------------------------------------------------------------------------
// Transport 1: Local In-Process Transport (shares MultiplayerGateway semantics)
// ---------------------------------------------------------------------------

export interface LocalClientTransportOptions {
  readonly viewer: Viewer
  readonly sessionId?: string
  readonly isHost?: boolean
  readonly allowViewerSwitch?: boolean
  readonly mode?: "local" | "scenario" | "simulation"
  readonly isIsolated?: boolean
  readonly chanceLayer?: Layer.Layer<ChanceService>
}

export const createLocalClientTransport = <S, Obs = S>(
  session: GameSession<S, Obs>,
  options: LocalClientTransportOptions
): ClientTransport => {
  const mode = options.mode ?? "local"
  const isIsolated = options.isIsolated ?? (mode === "simulation" || mode === "scenario")
  const chanceLayer = options.chanceLayer ?? ChanceService.seeded
  const sessionId = options.sessionId ?? `${mode}-${session.game.id}`
  let currentViewer = cloneViewer(options.viewer)
  let callbacks: ClientTransportCallbacks | null = null
  let gateway: MultiplayerGateway | null = null
  let connection: MultiplayerConnection | null = null
  let currentToken = "local-token-1"
  let tokenSeq = 1

  const capabilitiesForViewer = (viewer: Viewer): ClientCapabilities => {
    const isPlayer = viewer._tag === "Player"
    const isHost = options.isHost === true
    return {
      mode,
      isReadOnly: !isPlayer && !isHost,
      isIsolated,
      canSubmit: isPlayer,
      canWithdraw: isPlayer,
      canTriggerDeadline: isHost,
      canSwitchViewer: options.allowViewerSwitch === true,
      canStepReplay: false
    }
  }

  const capabilities = capabilitiesForViewer(currentViewer)

  const connectWithCurrentViewer = async (resume?: {
    readonly sinceEventSeq?: number
    readonly timelineId?: string
  }) => {
    if (connection) {
      await Effect.runPromise(connection.disconnect())
      connection = null
    }
    gateway?.close?.()
    tokenSeq += 1
    currentToken = `local-token-${tokenSeq}`
    const auth = tokenAuthenticator({
      [currentToken]: {
        clientId: `local-${currentViewer._tag === "Player" ? currentViewer.playerId : currentViewer._tag.toLowerCase()}`,
        viewer: currentViewer,
        ...(options.isHost === true ? { isHost: true } : {})
      }
    })
    gateway = createMultiplayerGateway(session, {
      sessionId,
      authenticator: auth
    })
    const conn = await Effect.runPromise(
      gateway.connect(
        currentToken,
        (msg) => {
          const raw = encodeServerMessage(msg)
          callbacks?.onServerMessage(decodeServerMessage(raw), raw)
        },
        resume
      )
    )
    if (!conn) {
      throw new Error("LocalClientTransport failed to establish gateway connection")
    }
    connection = conn
    callbacks?.onCapabilitiesChange?.(capabilitiesForViewer(currentViewer))
    callbacks?.onStatusChange("connected")
  }

  return {
    capabilities,
    connect: async (cbs, resume) => {
      callbacks = cbs
      await connectWithCurrentViewer(resume)
    },
    send: async (message) => {
      if (!connection) {
        throw new Error("LocalClientTransport is not connected")
      }
      const wire = JSON.stringify(Schema.encodeSync(ClientMessageSchema)(message))
      const replies = await Effect.runPromise(
        connection.send(wire).pipe(Effect.provide(chanceLayer))
      )
      return replies.map((r) => decodeServerMessage(encodeServerMessage(r)))
    },
    setViewer: async (viewer) => {
      if (options.allowViewerSwitch !== true) {
        throw new Error("Viewer switching is disabled for this local transport")
      }
      currentViewer = cloneViewer(viewer)
      await connectWithCurrentViewer()
      if (!connection) {
        throw new Error("LocalClientTransport failed to switch viewer")
      }
      const replies = await Effect.runPromise(
        connection.send({ _tag: "Sync" }).pipe(Effect.provide(chanceLayer))
      )
      const syncMsg = replies.find((r) => r._tag === "SnapshotSync")
      if (!syncMsg) {
        throw new Error("Viewer switch sync failed")
      }
      return decodeServerMessage(encodeServerMessage(syncMsg))
    },
    reconnect: async (resume) => {
      await connectWithCurrentViewer(resume)
    },
    close: async () => {
      if (connection) {
        await Effect.runPromise(connection.disconnect())
        connection = null
      }
      gateway?.close?.()
      gateway = null
      callbacks?.onStatusChange("closed")
    }
  }
}

// ---------------------------------------------------------------------------
// Transport 2: In-Process Gateway Wire Transport (full auth & JSON wire)
// ---------------------------------------------------------------------------

export interface GatewayClientTransportOptions {
  readonly token: string
  readonly chanceLayer?: Layer.Layer<ChanceService>
  readonly onRawFrame?: (rawJson: string) => void
}

export const createGatewayClientTransport = (
  gateway: MultiplayerGateway,
  options: GatewayClientTransportOptions
): ClientTransport => {
  const chanceLayer = options.chanceLayer ?? ChanceService.seeded
  let callbacks: ClientTransportCallbacks | null = null
  let connection: MultiplayerConnection | null = null

  const capabilities: ClientCapabilities = {
    mode: "local",
    isReadOnly: false,
    isIsolated: false,
    canSubmit: true,
    canWithdraw: true,
    canTriggerDeadline: true,
    canSwitchViewer: false,
    canStepReplay: false
  }

  const establish = async (resume?: {
    readonly sinceEventSeq?: number
    readonly timelineId?: string
  }) => {
    if (connection) {
      await Effect.runPromise(connection.disconnect())
      connection = null
    }
    const conn = await Effect.runPromise(
      gateway.connect(
        options.token,
        (msg) => {
          const raw = encodeServerMessage(msg)
          options.onRawFrame?.(raw)
          callbacks?.onServerMessage(decodeServerMessage(raw), raw)
        },
        resume
      )
    )
    if (!conn) {
      throw new Error("GatewayClientTransport authentication failed")
    }
    connection = conn
    const isPlayer = conn.identity.viewer._tag === "Player"
    const isHost = conn.identity.isHost === true
    callbacks?.onCapabilitiesChange?.({
      ...capabilities,
      isReadOnly: !isPlayer && !isHost,
      canSubmit: isPlayer,
      canWithdraw: isPlayer,
      canTriggerDeadline: isHost
    })
    callbacks?.onStatusChange("connected")
  }

  return {
    capabilities,
    connect: async (cbs, resume) => {
      callbacks = cbs
      await establish(resume)
    },
    send: async (message) => {
      if (!connection) throw new Error("GatewayClientTransport is not connected")
      const wire = JSON.stringify(Schema.encodeSync(ClientMessageSchema)(message))
      const replies = await Effect.runPromise(
        connection.send(wire).pipe(Effect.provide(chanceLayer))
      )
      return replies.map((r) => decodeServerMessage(encodeServerMessage(r)))
    },
    reconnect: async (resume) => {
      await establish(resume)
    },
    close: async () => {
      if (connection) {
        await Effect.runPromise(connection.disconnect())
        connection = null
      }
      callbacks?.onStatusChange("closed")
    }
  }
}

// ---------------------------------------------------------------------------
// Transport 3: Live WebSocket Transport (Browser, Bun, and Node 22+ WebSocket)
// ---------------------------------------------------------------------------

export interface WebSocketLike {
  readonly readyState: number
  send: (data: string) => void
  close: (code?: number, reason?: string) => void
  addEventListener: (
    type: "open" | "message" | "error" | "close",
    listener: (event: any) => void
  ) => void
  removeEventListener?: (
    type: "open" | "message" | "error" | "close",
    listener: (event: any) => void
  ) => void
}

export interface WebSocketClientTransportOptions {
  readonly url: string
  readonly matchId: string
  readonly token: string
  readonly requestTimeoutMs?: number
  readonly webSocketFactory?: (url: string) => WebSocketLike
  readonly onRawFrame?: (rawJson: string) => void
}

interface PendingWaiter {
  readonly generation: number
  readonly match: (msg: ServerMessage) => boolean
  readonly resolve: (msg: ServerMessage) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

export const createWebSocketClientTransport = (
  options: WebSocketClientTransportOptions
): ClientTransport => {
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000
  let callbacks: ClientTransportCallbacks | null = null
  let socket: WebSocketLike | null = null
  let socketGeneration = 0
  let activeOpenReject: ((err: Error) => void) | null = null
  const waiters = new Set<PendingWaiter>()

  const capabilities: ClientCapabilities = {
    mode: "remote",
    isReadOnly: false,
    isIsolated: false,
    canSubmit: false,
    canWithdraw: false,
    canTriggerDeadline: false,
    canSwitchViewer: false,
    canStepReplay: false
  }

  const rejectAllWaiters = (reason: string) => {
    const openRej = activeOpenReject
    activeOpenReject = null
    if (openRej) {
      openRej(new Error(reason))
    }
    for (const w of [...waiters]) {
      clearTimeout(w.timer)
      waiters.delete(w)
      w.reject(new Error(reason))
    }
  }

  const waitForMessage = (
    generation: number,
    match: (msg: ServerMessage) => boolean,
    label: string
  ): Promise<ServerMessage> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(waiter)
        reject(new Error(`WebSocket request timed out waiting for ${label}`))
      }, requestTimeoutMs)
      const waiter: PendingWaiter = { generation, match, resolve, reject, timer }
      waiters.add(waiter)
    })

  const openAndAuthenticate = async (resume?: {
    readonly sinceEventSeq?: number
    readonly timelineId?: string
  }): Promise<void> => {
    // Advance socket generation and reject any prior generation's waiters BEFORE opening a new socket (S6)
    const gen = ++socketGeneration
    rejectAllWaiters("WebSocket replaced by reconnect")
    if (socket) {
      const prev = socket
      socket = null
      try {
        prev.close(1000, "reconnecting")
      } catch {
        // ignore
      }
    }
    const WsCtor =
      options.webSocketFactory ??
      ((url: string) => {
        const GlobalWS = (globalThis as { readonly WebSocket?: new (u: string) => WebSocketLike }).WebSocket
        if (!GlobalWS) {
          throw new Error("Global WebSocket constructor is unavailable in this runtime")
        }
        return new GlobalWS(url)
      })

    const ws = WsCtor(options.url)
    socket = ws

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const settleReject = (err: Error) => {
        if (!settled) {
          settled = true
          clearTimeout(openTimer)
          if (activeOpenReject === settleReject) {
            activeOpenReject = null
          }
          reject(err)
        }
      }
      const settleResolve = () => {
        if (!settled) {
          settled = true
          clearTimeout(openTimer)
          if (activeOpenReject === settleReject) {
            activeOpenReject = null
          }
          resolve()
        }
      }
      activeOpenReject = settleReject

      const openTimer = setTimeout(() => {
        settleReject(new Error(`WebSocket connect timed out for ${options.url}`))
      }, requestTimeoutMs)

      ws.addEventListener("open", () => {
        if (gen !== socketGeneration || socket !== ws) {
          settleReject(new Error("WebSocket replaced before open"))
          return
        }
        settleResolve()
      })

      ws.addEventListener("error", () => {
        settleReject(new Error(`WebSocket connection failed for ${options.url}`))
      })

      ws.addEventListener("close", () => {
        settleReject(new Error(`WebSocket closed before opening for ${options.url}`))
        if (gen === socketGeneration && socket === ws) {
          socket = null
          rejectAllWaiters("WebSocket disconnected")
          callbacks?.onStatusChange("disconnected")
        }
      })

      ws.addEventListener("message", (event: { readonly data?: unknown }) => {
        // Ignore any frame arriving from a replaced/closed socket generation (S6)
        if (gen !== socketGeneration || socket !== ws) return
        const raw =
          typeof event.data === "string"
            ? event.data
            : event.data instanceof ArrayBuffer
              ? new TextDecoder().decode(new Uint8Array(event.data))
              : String(event.data ?? "")
        options.onRawFrame?.(raw)
        let decoded: ServerMessage
        try {
          decoded = decodeServerMessage(raw)
        } catch {
          return
        }
        callbacks?.onServerMessage(decoded, raw)
        for (const w of [...waiters]) {
          if (w.generation === gen && w.match(decoded)) {
            clearTimeout(w.timer)
            waiters.delete(w)
            w.resolve(decoded)
            break
          }
        }
      })
    })

    if (gen !== socketGeneration || socket !== ws) {
      throw new Error("WebSocket replaced during connect handshake")
    }

    // First-frame authenticated handshake (keeps tokens out of URLs & access logs)
    const initialSyncPromise = waitForMessage(
      gen,
      (msg) => msg._tag === "SnapshotSync" || msg._tag === "ErrorReply",
      "initial SnapshotSync"
    )
    ws.send(
      JSON.stringify({
        _tag: "Auth",
        matchId: options.matchId,
        token: options.token,
        ...(resume?.sinceEventSeq !== undefined ? { sinceEventSeq: resume.sinceEventSeq } : {}),
        ...(resume?.timelineId !== undefined ? { timelineId: resume.timelineId } : {})
      })
    )
    const firstMsg = await initialSyncPromise
    if (gen !== socketGeneration || socket !== ws) {
      throw new Error("WebSocket replaced during auth handshake")
    }
    if (firstMsg._tag === "ErrorReply") {
      try {
        ws.close(4001, firstMsg.code)
      } catch {
        // ignore
      }
      throw new Error(`${firstMsg.code}: ${firstMsg.message}`)
    }
    callbacks?.onStatusChange("connected")
  }

  return {
    capabilities,
    connect: async (cbs, resume) => {
      callbacks = cbs
      await openAndAuthenticate(resume)
    },
    send: async (message) => {
      if (!socket || socket.readyState !== 1) {
        throw new Error("WebSocketClientTransport is not connected")
      }
      const gen = socketGeneration
      const wire = JSON.stringify(Schema.encodeSync(ClientMessageSchema)(message))
      let expectedMatcher: (msg: ServerMessage) => boolean
      let label: string
      switch (message._tag) {
        case "Sync":
          label = "SnapshotSync"
          expectedMatcher = (m) =>
            (m._tag === "SnapshotSync" &&
              (message.requestId === undefined || m.requestId === message.requestId)) ||
            (m._tag === "ErrorReply" &&
              (message.requestId === undefined || m.requestId === message.requestId))
          break
        case "SubmitCommand":
          label = `CommandAck(${message.commandId})`
          expectedMatcher = (m) =>
            (m._tag === "CommandAck" && m.commandId === message.commandId) ||
            (m._tag === "ErrorReply" && m.requestId === message.commandId)
          break
        case "Withdraw":
          label = `CommandAck(${message.withdrawId})`
          expectedMatcher = (m) =>
            (m._tag === "CommandAck" && m.commandId === message.withdrawId) ||
            (m._tag === "ErrorReply" && m.requestId === message.withdrawId)
          break
        case "TriggerDeadline":
          label = `CommandAck(${message.deadlineId})`
          expectedMatcher = (m) =>
            (m._tag === "CommandAck" && m.commandId === message.deadlineId) ||
            (m._tag === "ErrorReply" && m.requestId === message.deadlineId)
          break
        case "QueryActionChoices":
          label = `ActionChoicesReply(${message.requestId})`
          expectedMatcher = (m) =>
            (m._tag === "ActionChoicesReply" && m.requestId === message.requestId) ||
            (m._tag === "ErrorReply" && m.requestId === message.requestId)
          break
      }
      const replyPromise = waitForMessage(gen, expectedMatcher, label)
      socket.send(wire)
      const reply = await replyPromise
      return [reply]
    },
    reconnect: async (resume) => {
      await openAndAuthenticate(resume)
    },
    close: async () => {
      socketGeneration += 1
      rejectAllWaiters("WebSocket client closed")
      if (socket) {
        const closing = socket
        socket = null
        try {
          closing.close(1000, "client-close")
        } catch {
          // ignore
        }
      }
      callbacks?.onStatusChange("closed")
    }
  }
}

// ---------------------------------------------------------------------------
// Transport 4: Read-Only Replay Transport (§11)
// ---------------------------------------------------------------------------

export interface ReplayClientTransportOptions {
  readonly viewer?: Viewer
  readonly allowViewerSwitch?: boolean
  readonly sessionId?: string
}

interface ReplayFrame<S> {
  readonly snapshot: Snapshot<S>
  readonly events: readonly GameEvent[]
}

const buildReplayFrames = <S, Obs>(
  game: GameDefinition<S, Obs>,
  log: ReplayLog
): Effect.Effect<readonly ReplayFrame<S>[], GameError> =>
  Effect.gen(function* () {
    const chanceRecords = log.entries
      .filter((e): e is Extract<typeof e, { readonly _tag: "Chance" }> => e._tag === "Chance")
      .map((e) => e.record)

    const replayLayer = ChanceService.replay(chanceRecords)

    return yield* Effect.gen(function* () {
      let currentSnapshot = yield* deserializeSnapshot(game, log.initialSnapshot)
      let allEvents: GameEvent[] = [...(log.baselineEvents ?? [])]
      const frames: ReplayFrame<S>[] = []

      if (log.advanceInitial !== false) {
        const initRes = yield* advance(game, currentSnapshot, {
          ...(log.initialBudget !== undefined ? { budget: log.initialBudget } : {})
        })
        currentSnapshot = initRes.snapshot
        allEvents = [...allEvents, ...initRes.events]
      }
      frames.push({ snapshot: currentSnapshot, events: allEvents.slice() })

      for (const entry of log.entries) {
        if (entry._tag === "Chance") continue
        if (entry._tag === "Command") {
          const budget = log.stepBudgets?.[`Command:${entry.command.id}`]
          const res = yield* submitCommand(game, currentSnapshot, entry.command, {
            ...(budget !== undefined ? { budget } : {})
          })
          currentSnapshot = res.snapshot
          allEvents = [...allEvents, ...res.events]
          frames.push({ snapshot: currentSnapshot, events: allEvents.slice() })
        } else if (entry._tag === "Withdraw") {
          const res = yield* withdrawSubmission(game, currentSnapshot, entry.withdraw)
          currentSnapshot = res.snapshot
          allEvents = [...allEvents, ...res.events]
          frames.push({ snapshot: currentSnapshot, events: allEvents.slice() })
        } else if (entry._tag === "Deadline") {
          const budget = log.stepBudgets?.[`Deadline:${entry.deadline.id}`]
          const res = yield* triggerDeadline(game, currentSnapshot, entry.deadline, {
            ...(budget !== undefined ? { budget } : {})
          })
          currentSnapshot = res.snapshot
          allEvents = [...allEvents, ...res.events]
          frames.push({ snapshot: currentSnapshot, events: allEvents.slice() })
        }
      }

      return frames
    }).pipe(Effect.provide(replayLayer))
  })

export const createReplayClientTransport = <S, Obs = S>(
  game: GameDefinition<S, Obs>,
  replayLog: ReplayLog,
  options: ReplayClientTransportOptions = {}
): ClientTransport => {
  const sessionId = options.sessionId ?? `replay-${game.id}`
  const timelineId = `replay-tl-${game.id}`
  let currentViewer = cloneViewer(options.viewer ?? Viewer.public)
  let callbacks: ClientTransportCallbacks | null = null
  let frames: readonly ReplayFrame<S>[] = []
  let currentStep = 0

  const capabilities: ClientCapabilities = {
    mode: "replay",
    isReadOnly: true,
    isIsolated: true,
    canSubmit: false,
    canWithdraw: false,
    canTriggerDeadline: false,
    canSwitchViewer: options.allowViewerSwitch === true,
    canStepReplay: true
  }

  const buildSyncMessage = (requestId?: string): Extract<ServerMessage, { readonly _tag: "SnapshotSync" }> => {
    const frame = frames[currentStep]!
    const obs = observeSnapshot(game, frame.snapshot, currentViewer, frame.events)
    const obsJson = !game.information
      ? cloneStrictJson(Schema.encodeSync(game.worldSchema)(obs.observation as unknown as S) as unknown as Json)
      : cloneStrictJson(obs.observation as unknown as Json)
    const eventCursor = obs.events.length > 0 ? obs.events[obs.events.length - 1]!.seq : 0
    return {
      _tag: "SnapshotSync",
      sessionId,
      timelineId,
      ...(requestId !== undefined ? { requestId } : {}),
      gameId: obs.gameId,
      gameVersion: obs.gameVersion,
      viewer: cloneViewer(obs.viewer),
      status: obs.status,
      revision: obs.revision,
      logicalTime: obs.logicalTime,
      ...(obs.virtualTime !== undefined ? { virtualTime: obs.virtualTime } : {}),
      observation: obsJson,
      formattedObservation: obs.formattedObservation,
      pendingWindows: obs.pendingWindows,
      legalActions: obs.legalActions.map((g) => ({
        windowId: g.windowId,
        actionId: g.actionId,
        description: g.description,
        payloads: g.payloads.map((p) => ({
          payload: cloneStrictJson(p.payload),
          label: p.label
        })),
        truncated: g.truncated
      })),
      events: obs.events,
      eventCursor,
      cursorReset: true,
      outcome: obs.outcome
    }
  }

  return {
    capabilities,
    connect: async (cbs) => {
      callbacks = cbs
      frames = await Effect.runPromise(buildReplayFrames(game, replayLog))
      currentStep = 0
      callbacks.onReplayProgress?.({ stepIndex: currentStep, totalSteps: frames.length - 1 })
      const msg = buildSyncMessage()
      const raw = encodeServerMessage(msg)
      callbacks.onServerMessage(decodeServerMessage(raw), raw)
      callbacks.onStatusChange("connected")
    },
    send: async (message) => {
      if (message._tag === "Sync") {
        return [buildSyncMessage(message.requestId)]
      }
      if (message._tag === "QueryActionChoices") {
        if (currentViewer._tag !== "Player") {
          return [
            {
              _tag: "ErrorReply",
              sessionId,
              requestId: message.requestId,
              code: "UnauthorizedParticipantError",
              message: "Only player viewers may query action choices"
            }
          ]
        }
        const frame = frames[currentStep]!
        const resOrErr = await Effect.runPromise(
          queryActionChoices(
            game,
            frame.snapshot,
            message.windowId,
            currentViewer.playerId,
            message.actionId,
            message.partial ?? {}
          ).pipe(
            Effect.map((result) => ({ ok: true as const, result })),
            Effect.catch((err) => Effect.succeed({ ok: false as const, err }))
          )
        )
        if (!resOrErr.ok) {
          return [
            {
              _tag: "ErrorReply",
              sessionId,
              requestId: message.requestId,
              code: resOrErr.err._tag,
              message: resOrErr.err.message
            }
          ]
        }
        return [
          {
            _tag: "ActionChoicesReply",
            sessionId,
            requestId: message.requestId,
            result: cloneStrictJson(resOrErr.result as unknown as Json)
          }
        ]
      }
      return [
        {
          _tag: "ErrorReply",
          sessionId,
          code: "ReadOnlyClientError",
          message: "Replay client is read-only and cannot mutate game state"
        }
      ]
    },
    setViewer: async (viewer) => {
      if (options.allowViewerSwitch !== true) {
        throw new Error("Viewer switching is disabled on this replay transport")
      }
      currentViewer = cloneViewer(viewer)
      return buildSyncMessage()
    },
    stepReplay: async (stepIndex) => {
      if (!Number.isSafeInteger(stepIndex) || stepIndex < 0 || stepIndex >= frames.length) {
        throw new Error(
          `Replay stepIndex ${String(stepIndex)} out of bounds (0..${frames.length - 1})`
        )
      }
      currentStep = stepIndex
      callbacks?.onReplayProgress?.({ stepIndex: currentStep, totalSteps: frames.length - 1 })
      return buildSyncMessage()
    },
    reconnect: async () => {
      callbacks?.onStatusChange("connected")
      const msg = buildSyncMessage()
      const raw = encodeServerMessage(msg)
      callbacks?.onServerMessage(decodeServerMessage(raw), raw)
    },
    close: async () => {
      callbacks?.onStatusChange("closed")
    }
  }
}

// ---------------------------------------------------------------------------
// Transport 5: Isolated Simulation Branch Transport (§11)
// ---------------------------------------------------------------------------

export interface SimulationBranchTransportOptions {
  readonly viewer: Viewer
  readonly allowViewerSwitch?: boolean
  readonly isHost?: boolean
  readonly chanceLayer?: Layer.Layer<ChanceService>
  readonly sessionId?: string
}

export const createSimulationBranchTransport = async <S, Obs = S>(
  game: GameDefinition<S, Obs>,
  snapshot: Snapshot<S>,
  options: SimulationBranchTransportOptions
): Promise<ClientTransport> => {
  const chanceLayer = options.chanceLayer ?? ChanceService.seeded
  const serialized = await Effect.runPromise(serializeSnapshot(game, snapshot))
  // Create a fresh in-memory session and restore the detached snapshot into it so
  // mutations on the branch can NEVER affect the parent snapshot or live session.
  const branchSession = await Effect.runPromise(
    createSession(game, { seed: extractSnapshotSeed(snapshot.randomState) }).pipe(Effect.provide(chanceLayer))
  )
  await Effect.runPromise(branchSession.restoreSnapshot(serialized))
  return createLocalClientTransport(branchSession, {
    viewer: options.viewer,
    sessionId: options.sessionId ?? `sim-branch-${game.id}`,
    isHost: options.isHost ?? true,
    allowViewerSwitch: options.allowViewerSwitch ?? true,
    mode: "simulation",
    isIsolated: true,
    chanceLayer
  })
}

// ---------------------------------------------------------------------------
// Declarative Scenario Fixtures (§12, WEB-SCENARIO)
// ---------------------------------------------------------------------------

export type ScenarioStep =
  | {
      readonly kind: "submit"
      readonly playerId: string
      readonly windowId?: string
      readonly actionId: string
      readonly payload: Json
    }
  | {
      readonly kind: "withdraw"
      readonly playerId: string
      readonly windowId?: string
    }
  | {
      readonly kind: "deadline"
      readonly windowId?: string
      readonly observedAtMs: number
    }

export interface ScenarioBuildResult<S> {
  readonly snapshot: Snapshot<S>
  readonly events: readonly GameEvent[]
  readonly defaultViewer: Viewer
}

export interface ScenarioDefinition<S = any, Obs = any> {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly game: GameDefinition<S, Obs>
  readonly build: () => Effect.Effect<ScenarioBuildResult<S>, GameError, ChanceService>
}

export const Scenario = {
  /** Build a scenario directly from an initial world override + seed. */
  make: <S, Obs>(config: {
    readonly id: string
    readonly name: string
    readonly description: string
    readonly game: GameDefinition<S, Obs>
    readonly initialWorld: S
    readonly seed?: number
    readonly defaultViewer?: Viewer
  }): ScenarioDefinition<S, Obs> => ({
    id: config.id,
    name: config.name,
    description: config.description,
    game: config.game,
    build: () =>
      initGame(config.game, {
        seed: config.seed ?? 1,
        initialWorld: config.initialWorld
      }).pipe(
        Effect.map((res) => ({
          snapshot: res.snapshot,
          events: res.events,
          defaultViewer: config.defaultViewer ?? Viewer.public
        }))
      )
  }),

  /** Build a scenario directly from a serialized JSON snapshot. */
  fromSnapshot: <S, Obs>(config: {
    readonly id: string
    readonly name: string
    readonly description: string
    readonly game: GameDefinition<S, Obs>
    readonly snapshotJson: string | Json
    readonly defaultViewer?: Viewer
  }): ScenarioDefinition<S, Obs> => ({
    id: config.id,
    name: config.name,
    description: config.description,
    game: config.game,
    build: () =>
      deserializeSnapshot(config.game, config.snapshotJson).pipe(
        Effect.map((snapshot) => ({
          snapshot,
          events: [],
          defaultViewer: config.defaultViewer ?? Viewer.public
        }))
      )
  }),

  /** Build a scenario by deterministically executing a short sequence of authoritative inputs. */
  fromActions: <S, Obs>(config: {
    readonly id: string
    readonly name: string
    readonly description: string
    readonly game: GameDefinition<S, Obs>
    readonly seed?: number
    readonly initialWorld?: S
    readonly steps: readonly ScenarioStep[]
    readonly defaultViewer?: Viewer
  }): ScenarioDefinition<S, Obs> => ({
    id: config.id,
    name: config.name,
    description: config.description,
    game: config.game,
    build: () =>
      Effect.gen(function* () {
        const init = yield* initGame(config.game, {
          seed: config.seed ?? 1,
          ...(config.initialWorld !== undefined ? { initialWorld: config.initialWorld } : {})
        })
        let snapshot = init.snapshot
        let events: GameEvent[] = [...init.events]
        let stepIdx = 0
        for (const step of config.steps) {
          stepIdx += 1
          const windowId = step.windowId ?? snapshot.pending[0]?.windowId
          if (!windowId) {
            return yield* Effect.die(
              new Error(`Scenario "${config.id}" step ${stepIdx}: no open decision window`)
            )
          }
          if (step.kind === "submit") {
            const res = yield* submitCommand(config.game, snapshot, {
              id: `scenario-${config.id}-${stepIdx}`,
              windowId,
              playerId: step.playerId,
              actionId: step.actionId,
              payload: step.payload
            })
            snapshot = res.snapshot
            events = [...events, ...res.events]
          } else if (step.kind === "withdraw") {
            const res = yield* withdrawSubmission(config.game, snapshot, {
              id: `scenario-${config.id}-${stepIdx}`,
              windowId,
              playerId: step.playerId
            })
            snapshot = res.snapshot
            events = [...events, ...res.events]
          } else {
            const res = yield* triggerDeadline(config.game, snapshot, {
              id: `scenario-${config.id}-${stepIdx}`,
              windowId,
              observedAtMs: step.observedAtMs
            })
            snapshot = res.snapshot
            events = [...events, ...res.events]
          }
        }
        return {
          snapshot,
          events,
          defaultViewer: config.defaultViewer ?? Viewer.public
        }
      })
  })
} as const

export interface LoadedScenario<S = any, Obs = any> {
  readonly scenario: ScenarioDefinition<S, Obs>
  readonly session: GameSession<S, Obs>
  readonly client: GameClient<Obs>
}

export interface ScenarioRegistry {
  readonly register: <S, Obs>(scenario: ScenarioDefinition<S, Obs>) => void
  readonly get: (id: string) => ScenarioDefinition | undefined
  readonly list: () => readonly {
    readonly id: string
    readonly name: string
    readonly description: string
    readonly gameId: string
  }[]
  readonly load: <Obs = Json>(
    id: string,
    options?: {
      readonly viewer?: Viewer
      readonly allowViewerSwitch?: boolean
      readonly isHost?: boolean
      readonly chanceLayer?: Layer.Layer<ChanceService>
    }
  ) => Promise<LoadedScenario<any, Obs>>
}

export const createScenarioRegistry = (
  initial: readonly ScenarioDefinition[] = []
): ScenarioRegistry => {
  const scenarios = new Map<string, ScenarioDefinition>()
  for (const s of initial) {
    if (scenarios.has(s.id)) {
      throw new Error(`Duplicate scenario id "${s.id}"`)
    }
    scenarios.set(s.id, s)
  }

  return {
    register: (scenario) => {
      if (typeof scenario.id !== "string" || scenario.id.trim().length === 0) {
        throw new Error("Scenario id must be a non-empty string")
      }
      scenarios.set(scenario.id, scenario)
    },
    get: (id) => scenarios.get(id),
    list: () =>
      Array.from(scenarios.values()).map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        gameId: s.game.id
      })),
    load: async <Obs = Json>(
      id: string,
      options?: {
        readonly viewer?: Viewer
        readonly allowViewerSwitch?: boolean
        readonly isHost?: boolean
        readonly chanceLayer?: Layer.Layer<ChanceService>
      }
    ): Promise<LoadedScenario<any, Obs>> => {
      const scenario = scenarios.get(id)
      if (!scenario) {
        throw new Error(`Unknown scenario "${id}"`)
      }
      const chanceLayer = options?.chanceLayer ?? ChanceService.seeded
      const built = await Effect.runPromise(scenario.build().pipe(Effect.provide(chanceLayer)))
      const encoded = await Effect.runPromise(encodeSnapshot(scenario.game, built.snapshot))
      const session = await Effect.runPromise(
        createSession(scenario.game, { seed: extractSnapshotSeed(built.snapshot.randomState) }).pipe(
          Effect.provide(chanceLayer)
        )
      )
      await Effect.runPromise(
        session.restoreSnapshot(encoded, { events: built.events })
      )
      const transport = createLocalClientTransport(session, {
        viewer: options?.viewer ?? built.defaultViewer,
        sessionId: `scenario-${scenario.id}`,
        isHost: options?.isHost ?? true,
        allowViewerSwitch: options?.allowViewerSwitch ?? true,
        mode: "scenario",
        isIsolated: true,
        chanceLayer
      })
      const client = await createGameClient<Obs>(transport)
      return { scenario, session, client }
    }
  }
}

// Re-export helpers commonly paired with GameClient
export { createInitialSnapshot, encodeSnapshot, serializeSnapshot }
