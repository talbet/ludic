import { Effect, Layer, Semaphore } from "effect"
import type { ScenarioDefinition } from "../client/index.js"
import type { GameDefinition } from "../core/definition.js"
import { cloneStrictJson, encodeSnapshot } from "../core/kernel.js"
import { Viewer, type Json, type Viewer as ViewerType } from "../core/types.js"
import { observeSnapshot, type PlayerObservation } from "../information/index.js"
import {
  createMultiplayerGateway,
  type ClientIdentity,
  type ConnectOptions,
  type MultiplayerAuthenticator,
  type MultiplayerConnection,
  type MultiplayerGateway,
  type ServerMessageHandler
} from "../multiplayer/index.js"
import {
  createPersistentSession,
  makeMemorySessionStore,
  recoverPersistentSession,
  SessionStore,
  type PersistentGameSession,
  type SessionStoreService
} from "../persistence/index.js"
import { ChanceService, createPrngState, nextIntInRange } from "../probability/index.js"

// ---------------------------------------------------------------------------
// Durable Match Lifecycle & Lobby Types (§9, §11, WEB-LOBBY, WEB-RECOVERY)
// ---------------------------------------------------------------------------

export type MatchLifecycleState =
  | "Lobby"
  | "Active"
  | "Dormant"
  | "Completed"
  | "Archived"

export type LobbyVisibility = "public" | "private"

export interface SeatRecord {
  readonly seatId: string
  readonly kind: "open" | "human" | "bot"
  readonly clientId?: string
  readonly ready: boolean
  readonly botId?: string
}

export interface TokenBinding {
  readonly clientId: string
  readonly viewer: ViewerType
  readonly isHost: boolean
}

export type DeadlineClockMode = "relative" | "epoch"

export interface PersistedMatchMetadata {
  readonly matchId: string
  readonly lobbyId: string
  readonly gameId: string
  readonly gameVersion: string
  readonly visibility: LobbyVisibility
  readonly inviteCode?: string
  readonly lifecycle: MatchLifecycleState
  readonly seed: number
  readonly clockMode?: DeadlineClockMode
  readonly clockOriginMs?: number
  readonly scenarioId?: string
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly seats: readonly SeatRecord[]
  readonly tokenBindings: Readonly<Record<string, TokenBinding>>
}

export interface PublicLobbySummary {
  readonly lobbyId: string
  readonly matchId: string
  readonly gameId: string
  readonly gameVersion: string
  readonly visibility: LobbyVisibility
  readonly lifecycle: MatchLifecycleState
  readonly seats: readonly SeatRecord[]
  readonly createdAtMs: number
}

export interface PublicMatchSummary {
  readonly matchId: string
  readonly lobbyId: string
  readonly gameId: string
  readonly gameVersion: string
  readonly visibility: LobbyVisibility
  readonly lifecycle: MatchLifecycleState
  readonly seats: readonly SeatRecord[]
  readonly connectedClients: number
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface MatchMetadataStore {
  readonly load: (matchId: string) => Promise<PersistedMatchMetadata | null>
  readonly save: (meta: PersistedMatchMetadata) => Promise<void>
  readonly delete: (matchId: string) => Promise<void>
  readonly list: () => Promise<readonly PersistedMatchMetadata[]>
}

export const makeMemoryMatchMetadataStore = (): MatchMetadataStore => {
  const records = new Map<string, PersistedMatchMetadata>()
  return {
    load: async (matchId) => {
      const found = records.get(matchId)
      return found ? (cloneStrictJson(found as unknown as Json) as unknown as PersistedMatchMetadata) : null
    },
    save: async (meta) => {
      records.set(
        meta.matchId,
        cloneStrictJson(meta as unknown as Json) as unknown as PersistedMatchMetadata
      )
    },
    delete: async (matchId) => {
      records.delete(matchId)
    },
    list: async () =>
      Array.from(records.values()).map(
        (m) => cloneStrictJson(m as unknown as Json) as unknown as PersistedMatchMetadata
      )
  }
}

// ---------------------------------------------------------------------------
// Game Registration & Bot Drivers
// ---------------------------------------------------------------------------

export interface GameRegistration<S = any, Obs = any> {
  readonly game: GameDefinition<S, Obs>
  readonly seatIds: readonly string[]
  readonly description?: string
  /**
   * Timebase used by this game's `deadlineAtMs` values.
   * Defaults to `"relative"` (milliseconds elapsed since match start, matching all Ludic reference games).
   */
  readonly clockMode?: DeadlineClockMode
}

export interface BotChoice {
  readonly windowId: string
  readonly actionId: string
  readonly payload: Json
}

export interface BotDriver {
  readonly id: string
  readonly chooseAction: (input: {
    readonly game: GameDefinition<any, any>
    readonly observation: PlayerObservation<any>
    readonly playerId: string
    readonly stepIndex: number
  }) => Promise<BotChoice | null> | BotChoice | null
}

export const firstLegalBotDriver: BotDriver = {
  id: "first-legal",
  chooseAction: ({ observation }) => {
    for (const group of observation.legalActions) {
      if (group.payloads.length > 0) {
        return {
          windowId: group.windowId,
          actionId: group.actionId,
          payload: cloneStrictJson(group.payloads[0]!.payload)
        }
      }
    }
    return null
  }
}

export const seededRandomBotDriver = (seed = 42): BotDriver => ({
  id: `seeded-random-${seed}`,
  chooseAction: ({ observation, playerId, stepIndex }) => {
    const candidates: BotChoice[] = []
    for (const group of observation.legalActions) {
      for (const p of group.payloads) {
        candidates.push({
          windowId: group.windowId,
          actionId: group.actionId,
          payload: cloneStrictJson(p.payload)
        })
      }
    }
    if (candidates.length === 0) return null
    let hash = seed ^ (observation.revision * 2654435761) ^ (stepIndex * 31)
    for (let i = 0; i < playerId.length; i++) {
      hash = ((hash << 5) - hash + playerId.charCodeAt(i)) | 0
    }
    const prng = createPrngState(Math.abs(hash) + 1)
    const { value: idx } = nextIntInRange(prng, 0, candidates.length - 1)
    return candidates[idx] ?? candidates[0]!
  }
})

// ---------------------------------------------------------------------------
// Secure Opaque Token & ID Generation
// ---------------------------------------------------------------------------

let fallbackEntropyCounter = 0

const randomHex = (byteLen: number): string => {
  const cryptoObj = (globalThis as {
    readonly crypto?: { readonly getRandomValues?: (arr: Uint8Array) => Uint8Array }
  }).crypto
  const bytes = new Uint8Array(byteLen)
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    cryptoObj.getRandomValues(bytes)
  } else {
    fallbackEntropyCounter += 1
    let state = (Date.now() ^ (fallbackEntropyCounter * 0x9e3779b9)) >>> 0
    for (let i = 0; i < byteLen; i++) {
      state = (Math.imul(state ^ (state >>> 15), 0x85ebca6b) + i) >>> 0
      bytes[i] = state & 0xff
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

const randomUint32 = (): number => {
  const cryptoObj = (globalThis as {
    readonly crypto?: { readonly getRandomValues?: (arr: Uint32Array) => Uint32Array }
  }).crypto
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const arr = new Uint32Array(1)
    cryptoObj.getRandomValues(arr)
    return (arr[0]! % 0x7fffffff) + 1
  }
  fallbackEntropyCounter += 1
  const mixed =
    Math.imul(
      (Date.now() ^ (fallbackEntropyCounter * 0x9e3779b9)) >>> 0,
      0x85ebca6b
    ) >>> 0
  return (mixed % 0x7fffffff) + 1
}

const effectiveGameTimeMs = (
  meta: Pick<PersistedMatchMetadata, "clockMode" | "clockOriginMs" | "createdAtMs">,
  serverNowMs: number
): number => {
  const mode = meta.clockMode ?? "relative"
  if (mode === "epoch") return Math.floor(serverNowMs)
  const origin = meta.clockOriginMs ?? meta.createdAtMs
  return Math.max(0, Math.floor(serverNowMs - origin))
}

const cloneViewer = (viewer: ViewerType): ViewerType =>
  viewer._tag === "Player"
    ? { _tag: "Player", playerId: String(viewer.playerId) }
    : viewer._tag === "Public"
      ? { _tag: "Public" }
      : { _tag: "Privileged" }

// ---------------------------------------------------------------------------
// MatchServer / GameApplication (§9, §11)
// ---------------------------------------------------------------------------

export interface MatchServerOptions {
  readonly games?: readonly GameRegistration[]
  readonly bots?: readonly BotDriver[]
  readonly scenarios?: readonly ScenarioDefinition[]
  readonly sessionStore?: SessionStoreService
  readonly metadataStore?: MatchMetadataStore
  readonly chanceLayer?: Layer.Layer<ChanceService>
  /**
   * Explicitly permit caller-provided seeds on live hidden-information lobbies
   * (disabled by default so live hidden deals cannot be reconstructed, S1).
   */
  readonly allowExplicitHiddenSeeds?: boolean
  readonly clock?: () => number
  readonly maxBotStepsPerSweep?: number
}

export interface CreateLobbyInput {
  readonly gameId: string
  readonly hostClientId: string
  readonly visibility?: LobbyVisibility
  readonly seed?: number
  readonly seatId?: string
}

export interface CreatedLobbyResult {
  readonly lobby: PublicLobbySummary
  readonly hostToken: string
  readonly hostSeatId: string
  readonly inviteCode?: string
}

export interface JoinLobbyInput {
  readonly lobbyId: string
  readonly clientId: string
  readonly seatId?: string
  readonly inviteCode?: string
}

export interface JoinedSeatResult {
  readonly lobby: PublicLobbySummary
  readonly token: string
  readonly seatId: string
}

export interface JoinSpectatorInput {
  readonly matchId: string
  readonly clientId: string
  readonly inviteCode?: string
}

export interface JoinedSpectatorResult {
  readonly match: PublicMatchSummary
  readonly token: string
}

export interface SweepDeadlinesReport {
  readonly nowMs: number
  readonly matchesChecked: number
  readonly deadlinesTriggered: number
  readonly matchesCompleted: number
}

export interface MatchServer {
  readonly registerGame: (registration: GameRegistration) => void
  readonly listGames: () => readonly {
    readonly gameId: string
    readonly version: string
    readonly description: string
    readonly seatIds: readonly string[]
  }[]
  readonly registerBot: (driver: BotDriver) => void
  readonly listBots: () => readonly string[]
  readonly registerScenario: (scenario: ScenarioDefinition) => void
  readonly listScenarios: () => readonly {
    readonly id: string
    readonly name: string
    readonly description: string
    readonly gameId: string
  }[]

  // Generic Lobby API (WEB-LOBBY — zero game-specific lobby code!)
  readonly createLobby: (input: CreateLobbyInput) => Promise<CreatedLobbyResult>
  readonly listPublicLobbies: () => Promise<readonly PublicLobbySummary[]>
  readonly joinLobby: (input: JoinLobbyInput) => Promise<JoinedSeatResult>
  readonly leaveLobby: (input: { readonly lobbyId: string; readonly token: string }) => Promise<PublicLobbySummary>
  readonly setReady: (input: {
    readonly lobbyId: string
    readonly token: string
    readonly ready: boolean
  }) => Promise<PublicLobbySummary>
  readonly assignBotSeat: (input: {
    readonly lobbyId: string
    readonly hostToken: string
    readonly seatId: string
    readonly botId: string
  }) => Promise<PublicLobbySummary>
  readonly joinSpectator: (input: JoinSpectatorInput) => Promise<JoinedSpectatorResult>
  readonly startMatch: (input: {
    readonly lobbyId: string
    readonly hostToken: string
  }) => Promise<PublicMatchSummary>

  // Scenario-backed Match Launch (WEB-SCENARIO)
  readonly startScenarioMatch: (input: {
    readonly scenarioId: string
    readonly hostClientId: string
    readonly visibility?: LobbyVisibility
    readonly fillUnclaimedWithBot?: string
  }) => Promise<{
    readonly match: PublicMatchSummary
    readonly seatTokens: Readonly<Record<string, string>>
    readonly spectatorToken: string
    readonly inviteCode?: string
  }>

  // Live Match Connections, Recovery, Bots, Deadlines & Archive (WEB-RECOVERY, WEB-PRIVATE)
  readonly connectClient: (input: {
    readonly matchId: string
    readonly token: string
    readonly onServerMessage: ServerMessageHandler
    readonly connectOptions?: ConnectOptions
    readonly isAborted?: () => boolean
  }) => Promise<MultiplayerConnection | null>
  readonly authenticateToken: (matchId: string, token: string) => Promise<ClientIdentity | null>
  /**
   * Returns match summary for public matches, or for private matches ONLY when
   * `authToken` is a valid bound token or matching invite code (S2).
   */
  readonly getMatch: (matchId: string, authToken?: string) => Promise<PublicMatchSummary | null>
  /** Lists public matches only (private matches are excluded from unauthenticated discovery, S2). */
  readonly listMatches: () => Promise<readonly PublicMatchSummary[]>
  readonly driveBots: (matchId: string) => Promise<number>
  readonly sweepDeadlines: (nowMs?: number) => Promise<SweepDeadlinesReport>
  readonly recoverMatch: (matchId: string) => Promise<PublicMatchSummary | null>
  readonly recoverAllMatches: () => Promise<readonly PublicMatchSummary[]>
  readonly archiveMatch: (input: {
    readonly matchId: string
    readonly hostToken: string
  }) => Promise<PublicMatchSummary>
  readonly getMatchReplayLog: (matchId: string) => Promise<ReturnType<PersistentGameSession<any, any>["getReplayLog"]> extends Effect.Effect<infer A, any, any> ? A : never>
  readonly close: () => Promise<void>
}

interface ActiveMatchRuntime {
  readonly matchId: string
  readonly session: PersistentGameSession<any, any>
  readonly gateway: MultiplayerGateway
}

const VALID_ID_RE = /^[A-Za-z0-9._-]{1,128}$/

export const createMatchServer = (options: MatchServerOptions = {}): MatchServer => {
  const sessionStore = options.sessionStore ?? makeMemorySessionStore()
  const metadataStore = options.metadataStore ?? makeMemoryMatchMetadataStore()
  const explicitChanceLayer = options.chanceLayer
  const allowExplicitHiddenSeeds = options.allowExplicitHiddenSeeds === true
  const clock = options.clock ?? (() => Date.now())
  const maxBotStepsPerSweep = options.maxBotStepsPerSweep ?? 64
  const storeLayer = Layer.succeed(SessionStore, sessionStore)

  const chanceLayerForGame = (game: GameDefinition<any, any>): Layer.Layer<ChanceService> => {
    if (explicitChanceLayer) return explicitChanceLayer
    // Live hidden-information games MUST use cryptographic live randomness (still replay-recorded, S1)
    return game.information?.hasHiddenState ? ChanceService.live : ChanceService.seeded
  }

  const games = new Map<string, GameRegistration>()
  const bots = new Map<string, BotDriver>()
  const scenarios = new Map<string, ScenarioDefinition>()
  const runtimes = new Map<string, ActiveMatchRuntime>()
  const matchLocks = new Map<string, Semaphore.Semaphore>()
  let serverClosed = false

  bots.set(firstLegalBotDriver.id, firstLegalBotDriver)
  const defaultRandomBot = seededRandomBotDriver(1)
  bots.set("seeded-random", defaultRandomBot)

  for (const g of options.games ?? []) {
    games.set(g.game.id, g)
  }
  for (const b of options.bots ?? []) {
    bots.set(b.id, b)
  }
  for (const s of options.scenarios ?? []) {
    scenarios.set(s.id, s)
  }

  const lockFor = (matchId: string): Semaphore.Semaphore => {
    let sem = matchLocks.get(matchId)
    if (!sem) {
      sem = Semaphore.makeUnsafe(1)
      matchLocks.set(matchId, sem)
    }
    return sem
  }

  const withMatchLock = <A>(matchId: string, fn: () => Promise<A>): Promise<A> =>
    Effect.runPromise(
      lockFor(matchId).withPermits(1)(
        Effect.tryPromise({
          try: fn,
          catch: (e) => e
        })
      )
    )

  const toPublicLobby = (meta: PersistedMatchMetadata): PublicLobbySummary => ({
    lobbyId: meta.lobbyId,
    matchId: meta.matchId,
    gameId: meta.gameId,
    gameVersion: meta.gameVersion,
    visibility: meta.visibility,
    lifecycle: meta.lifecycle,
    seats: meta.seats.map((s) => ({ ...s })),
    createdAtMs: meta.createdAtMs
  })

  const toPublicMatch = (meta: PersistedMatchMetadata): PublicMatchSummary => ({
    matchId: meta.matchId,
    lobbyId: meta.lobbyId,
    gameId: meta.gameId,
    gameVersion: meta.gameVersion,
    visibility: meta.visibility,
    lifecycle: meta.lifecycle,
    seats: meta.seats.map((s) => ({ ...s })),
    connectedClients: runtimes.get(meta.matchId)?.gateway.connectedClientCount() ?? 0,
    createdAtMs: meta.createdAtMs,
    updatedAtMs: meta.updatedAtMs
  })

  const resolveBinding = (
    meta: PersistedMatchMetadata,
    token: string
  ): TokenBinding | null => {
    if (typeof token !== "string" || token.length === 0) return null
    if (!Object.hasOwn(meta.tokenBindings, token)) return null
    const found = meta.tokenBindings[token]!
    return {
      clientId: found.clientId,
      viewer: cloneViewer(found.viewer),
      isHost: found.isHost
    }
  }

  const makeMatchAuthenticator = (matchId: string): MultiplayerAuthenticator => ({
    authenticate: (token) =>
      Effect.tryPromise({
        try: async () => {
          const meta = await metadataStore.load(matchId)
          if (!meta) return null
          if (meta.lifecycle === "Lobby" || meta.lifecycle === "Archived") return null
          const binding = resolveBinding(meta, token)
          if (!binding) return null
          return {
            clientId: binding.clientId,
            viewer: cloneViewer(binding.viewer),
            ...(binding.isHost ? { isHost: true as const } : {})
          } satisfies ClientIdentity
        },
        catch: () => null
      }).pipe(Effect.catch(() => Effect.succeed(null)))
  })

  const ensureRuntime = async (
    meta: PersistedMatchMetadata
  ): Promise<ActiveMatchRuntime> => {
    const existing = runtimes.get(meta.matchId)
    if (existing) return existing
    const reg = games.get(meta.gameId)
    if (!reg) {
      throw new Error(`Game "${meta.gameId}" is not registered on this MatchServer`)
    }
    const session = await Effect.runPromise(
      recoverPersistentSession(reg.game, meta.matchId).pipe(Effect.provide(storeLayer))
    )
    const gateway = createMultiplayerGateway(session, {
      sessionId: meta.matchId,
      authenticator: makeMatchAuthenticator(meta.matchId),
      resolveDeadlineTime: () => effectiveGameTimeMs(meta, clock())
    })
    const runtime: ActiveMatchRuntime = { matchId: meta.matchId, session, gateway }
    runtimes.set(meta.matchId, runtime)
    return runtime
  }

  const syncLifecycleFromSession = async (
    meta: PersistedMatchMetadata,
    runtime: ActiveMatchRuntime
  ): Promise<PersistedMatchMetadata> => {
    if (meta.lifecycle === "Archived" || meta.lifecycle === "Lobby") return meta
    const snap = await Effect.runPromise(runtime.session.getSnapshot())
    let nextLifecycle: MatchLifecycleState = meta.lifecycle
    if (snap.status === "finished") {
      nextLifecycle = "Completed"
    } else {
      nextLifecycle = runtime.gateway.connectedClientCount() > 0 ? "Active" : "Dormant"
    }
    if (nextLifecycle !== meta.lifecycle) {
      const updated: PersistedMatchMetadata = {
        ...meta,
        lifecycle: nextLifecycle,
        updatedAtMs: clock()
      }
      await metadataStore.save(updated)
      return updated
    }
    return meta
  }

  const driveBotsUnlocked = async (matchId: string): Promise<number> => {
    let meta = await metadataStore.load(matchId)
    if (!meta || meta.lifecycle === "Lobby" || meta.lifecycle === "Archived") return 0
    const botSeats = meta.seats.filter((s) => s.kind === "bot" && s.botId !== undefined)
    if (botSeats.length === 0) return 0
    const reg = games.get(meta.gameId)
    if (!reg) return 0

    const runtime = await ensureRuntime(meta)
    let movesPlayed = 0

    for (let step = 0; step < maxBotStepsPerSweep; step++) {
      const snap = await Effect.runPromise(runtime.session.getSnapshot())
      if (snap.status === "finished") break
      const events = await Effect.runPromise(runtime.session.getEvents())

      let actedThisRound = false
      for (const seat of botSeats) {
        const driver = bots.get(seat.botId!)
        if (!driver) continue
        // Strictly project observation for this bot seat — bots NEVER see hidden state!
        const obs = observeSnapshot(reg.game, snap, Viewer.player(seat.seatId), events)
        if (obs.legalActions.length === 0) continue
        const choice = await driver.chooseAction({
          game: reg.game,
          observation: obs,
          playerId: seat.seatId,
          stepIndex: step
        })
        if (!choice) continue
        const cmdId = `bot-${seat.seatId}-${snap.revision}-${step}-${randomHex(4)}`
        const res = await Effect.runPromise(
          runtime.session
            .submit({
              id: cmdId,
              windowId: choice.windowId,
              playerId: seat.seatId,
              actionId: choice.actionId,
              payload: cloneStrictJson(choice.payload)
            })
            .pipe(
              Effect.provide(chanceLayerForGame(reg.game)),
              Effect.map(() => true),
              Effect.catch(() => Effect.succeed(false))
            )
        )
        if (res) {
          movesPlayed += 1
          actedThisRound = true
          break
        }
      }
      if (!actedThisRound) break
    }

    if (movesPlayed > 0) {
      if (runtime.gateway.notifyStateChanged) {
        await Effect.runPromise(runtime.gateway.notifyStateChanged())
      }
      meta = await syncLifecycleFromSession(meta, runtime)
    }
    return movesPlayed
  }

  return {
    registerGame: (registration) => {
      if (!registration.game.id || registration.seatIds.length === 0) {
        throw new Error("GameRegistration requires a game with id and at least one seatId")
      }
      games.set(registration.game.id, {
        game: registration.game,
        seatIds: [...registration.seatIds],
        ...(registration.description ? { description: registration.description } : {})
      })
    },

    listGames: () =>
      Array.from(games.values()).map((reg) => ({
        gameId: reg.game.id,
        version: reg.game.version,
        description: reg.description ?? reg.game.description,
        seatIds: [...reg.seatIds]
      })),

    registerBot: (driver) => {
      bots.set(driver.id, driver)
    },

    listBots: () => Array.from(bots.keys()),

    registerScenario: (scenario) => {
      scenarios.set(scenario.id, scenario)
    },

    listScenarios: () =>
      Array.from(scenarios.values()).map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        gameId: s.game.id
      })),

    createLobby: async (input) => {
      const reg = games.get(input.gameId)
      if (!reg) {
        throw new Error(`Unknown gameId "${input.gameId}"`)
      }
      if (typeof input.hostClientId !== "string" || input.hostClientId.trim().length === 0) {
        throw new Error("hostClientId must be a non-empty string")
      }
      if (
        input.seed !== undefined &&
        reg.game.information?.hasHiddenState === true &&
        !allowExplicitHiddenSeeds
      ) {
        throw new Error(
          `Explicit seeds are disallowed for live hidden-information game "${reg.game.id}"`
        )
      }
      if (
        input.seed !== undefined &&
        (!Number.isSafeInteger(input.seed) || input.seed < 0)
      ) {
        throw new Error("seed must be a non-negative safe integer")
      }
      const matchId = `m-${randomHex(8)}`
      const lobbyId = matchId
      const hostSeatId = input.seatId ?? reg.seatIds[0]!
      if (!reg.seatIds.includes(hostSeatId)) {
        throw new Error(`Invalid seatId "${hostSeatId}" for game "${input.gameId}"`)
      }
      const visibility: LobbyVisibility = input.visibility ?? "public"
      const inviteCode = visibility === "private" ? randomHex(6).toUpperCase() : undefined
      const hostToken = `tok-${randomHex(16)}`
      const now = clock()

      const seats: SeatRecord[] = reg.seatIds.map((sid) =>
        sid === hostSeatId
          ? { seatId: sid, kind: "human", clientId: input.hostClientId, ready: false }
          : { seatId: sid, kind: "open", ready: false }
      )

      const tokenBindings: Record<string, TokenBinding> = Object.create(null)
      tokenBindings[hostToken] = {
        clientId: input.hostClientId,
        viewer: Viewer.player(hostSeatId),
        isHost: true
      }

      const meta: PersistedMatchMetadata = {
        matchId,
        lobbyId,
        gameId: reg.game.id,
        gameVersion: reg.game.version,
        visibility,
        ...(inviteCode !== undefined ? { inviteCode } : {}),
        lifecycle: "Lobby",
        seed: input.seed ?? randomUint32(),
        clockMode: reg.clockMode ?? "relative",
        createdAtMs: now,
        updatedAtMs: now,
        seats,
        tokenBindings
      }

      await metadataStore.save(meta)
      return {
        lobby: toPublicLobby(meta),
        hostToken,
        hostSeatId,
        ...(inviteCode !== undefined ? { inviteCode } : {})
      }
    },

    listPublicLobbies: async () => {
      const all = await metadataStore.list()
      return all
        .filter((m) => m.lifecycle === "Lobby" && m.visibility === "public")
        .map(toPublicLobby)
    },

    joinLobby: async (input) =>
      withMatchLock(input.lobbyId, async () => {
        const meta = await metadataStore.load(input.lobbyId)
        // Validate private invite BEFORE lifecycle checks and return a uniform error
        // so callers cannot enumerate private match IDs or probe their lifecycle (S2).
        const invalidPrivateInvite =
          meta !== null &&
          meta.visibility === "private" &&
          (typeof meta.inviteCode !== "string" ||
            meta.inviteCode.length === 0 ||
            typeof input.inviteCode !== "string" ||
            input.inviteCode !== meta.inviteCode)
        if (!meta || invalidPrivateInvite) {
          throw new Error("Lobby not found or invalid invite code")
        }
        if (meta.lifecycle !== "Lobby") {
          throw new Error(`Lobby "${input.lobbyId}" is no longer accepting players (state: ${meta.lifecycle})`)
        }
        if (typeof input.clientId !== "string" || input.clientId.trim().length === 0) {
          throw new Error("clientId must be a non-empty string")
        }

        const targetSeat = input.seatId
          ? meta.seats.find((s) => s.seatId === input.seatId)
          : meta.seats.find((s) => s.kind === "open")

        if (!targetSeat) {
          throw new Error(
            input.seatId
              ? `Seat "${input.seatId}" does not exist in lobby "${input.lobbyId}"`
              : `Lobby "${input.lobbyId}" has no open seats`
          )
        }
        if (targetSeat.kind !== "open") {
          throw new Error(`Seat "${targetSeat.seatId}" is already occupied`)
        }

        const token = `tok-${randomHex(16)}`
        const nextSeats = meta.seats.map((s) =>
          s.seatId === targetSeat.seatId
            ? { seatId: s.seatId, kind: "human" as const, clientId: input.clientId, ready: false }
            : s
        )
        const nextBindings: Record<string, TokenBinding> = Object.assign(
          Object.create(null),
          meta.tokenBindings
        )
        nextBindings[token] = {
          clientId: input.clientId,
          viewer: Viewer.player(targetSeat.seatId),
          isHost: false
        }

        const updated: PersistedMatchMetadata = {
          ...meta,
          seats: nextSeats,
          tokenBindings: nextBindings,
          updatedAtMs: clock()
        }
        await metadataStore.save(updated)
        return {
          lobby: toPublicLobby(updated),
          token,
          seatId: targetSeat.seatId
        }
      }),

    leaveLobby: async (input) =>
      withMatchLock(input.lobbyId, async () => {
        const meta = await metadataStore.load(input.lobbyId)
        if (!meta) throw new Error(`Lobby "${input.lobbyId}" not found`)
        if (meta.lifecycle !== "Lobby") {
          throw new Error("Cannot leave after match has started")
        }
        const binding = resolveBinding(meta, input.token)
        if (!binding || binding.viewer._tag !== "Player") {
          throw new Error("Invalid seat token")
        }
        if (binding.isHost) {
          throw new Error("Host cannot leave lobby without transferring or closing")
        }
        const seatId = binding.viewer.playerId
        const nextSeats = meta.seats.map((s) =>
          s.seatId === seatId ? { seatId: s.seatId, kind: "open" as const, ready: false } : s
        )
        const nextBindings: Record<string, TokenBinding> = Object.create(null)
        for (const [k, v] of Object.entries(meta.tokenBindings)) {
          if (k !== input.token) nextBindings[k] = v
        }
        const updated: PersistedMatchMetadata = {
          ...meta,
          seats: nextSeats,
          tokenBindings: nextBindings,
          updatedAtMs: clock()
        }
        await metadataStore.save(updated)
        return toPublicLobby(updated)
      }),

    setReady: async (input) =>
      withMatchLock(input.lobbyId, async () => {
        const meta = await metadataStore.load(input.lobbyId)
        if (!meta) throw new Error(`Lobby "${input.lobbyId}" not found`)
        if (meta.lifecycle !== "Lobby") {
          throw new Error("Cannot change ready state after match has started")
        }
        const binding = resolveBinding(meta, input.token)
        if (!binding || binding.viewer._tag !== "Player") {
          throw new Error("Invalid seat token")
        }
        const seatId = binding.viewer.playerId
        const nextSeats = meta.seats.map((s) =>
          s.seatId === seatId && s.kind === "human"
            ? { ...s, ready: Boolean(input.ready) }
            : s
        )
        const updated: PersistedMatchMetadata = {
          ...meta,
          seats: nextSeats,
          updatedAtMs: clock()
        }
        await metadataStore.save(updated)
        return toPublicLobby(updated)
      }),

    assignBotSeat: async (input) =>
      withMatchLock(input.lobbyId, async () => {
        const meta = await metadataStore.load(input.lobbyId)
        if (!meta) throw new Error(`Lobby "${input.lobbyId}" not found`)
        if (meta.lifecycle !== "Lobby") {
          throw new Error("Cannot assign bots after match has started")
        }
        const binding = resolveBinding(meta, input.hostToken)
        if (!binding || !binding.isHost) {
          throw new Error("Only the lobby host may assign bot seats")
        }
        if (!bots.has(input.botId)) {
          throw new Error(`Unknown botId "${input.botId}"`)
        }
        const targetSeat = meta.seats.find((s) => s.seatId === input.seatId)
        if (!targetSeat) {
          throw new Error(`Seat "${input.seatId}" does not exist`)
        }
        if (targetSeat.kind === "human") {
          throw new Error(`Seat "${input.seatId}" is occupied by a human player`)
        }
        const nextSeats = meta.seats.map((s) =>
          s.seatId === input.seatId
            ? { seatId: s.seatId, kind: "bot" as const, botId: input.botId, ready: true }
            : s
        )
        const updated: PersistedMatchMetadata = {
          ...meta,
          seats: nextSeats,
          updatedAtMs: clock()
        }
        await metadataStore.save(updated)
        return toPublicLobby(updated)
      }),

    joinSpectator: async (input) =>
      withMatchLock(input.matchId, async () => {
        const meta = await metadataStore.load(input.matchId)
        const invalidPrivateInvite =
          meta !== null &&
          meta.visibility === "private" &&
          (typeof meta.inviteCode !== "string" ||
            meta.inviteCode.length === 0 ||
            typeof input.inviteCode !== "string" ||
            input.inviteCode !== meta.inviteCode)
        if (!meta || invalidPrivateInvite) {
          throw new Error("Match not found or invalid invite code")
        }
        if (meta.lifecycle === "Archived") {
          throw new Error(`Match "${input.matchId}" is archived`)
        }
        if (typeof input.clientId !== "string" || input.clientId.trim().length === 0) {
          throw new Error("clientId must be a non-empty string")
        }
        const token = `spec-${randomHex(16)}`
        const nextBindings: Record<string, TokenBinding> = Object.assign(
          Object.create(null),
          meta.tokenBindings
        )
        nextBindings[token] = {
          clientId: input.clientId,
          viewer: Viewer.public,
          isHost: false
        }
        const updated: PersistedMatchMetadata = {
          ...meta,
          tokenBindings: nextBindings,
          updatedAtMs: clock()
        }
        await metadataStore.save(updated)
        return {
          match: toPublicMatch(updated),
          token
        }
      }),

    startMatch: async (input) =>
      withMatchLock(input.lobbyId, async () => {
        const meta = await metadataStore.load(input.lobbyId)
        if (!meta) throw new Error(`Lobby "${input.lobbyId}" not found`)
        if (meta.lifecycle !== "Lobby") {
          throw new Error(`Match "${meta.matchId}" has already started (${meta.lifecycle})`)
        }
        const binding = resolveBinding(meta, input.hostToken)
        if (!binding || !binding.isHost) {
          throw new Error("Only the lobby host may start the match")
        }
        const openSeat = meta.seats.find((s) => s.kind === "open")
        if (openSeat) {
          throw new Error(
            `Cannot start match while seat "${openSeat.seatId}" is still open (join a player or assign a bot)`
          )
        }
        const unreadyHuman = meta.seats.find((s) => s.kind === "human" && !s.ready)
        if (unreadyHuman) {
          throw new Error(`Seat "${unreadyHuman.seatId}" is not ready`)
        }
        const reg = games.get(meta.gameId)
        if (!reg) {
          throw new Error(`Game "${meta.gameId}" is not registered`)
        }

        const startedAtMs = meta.clockOriginMs ?? clock()
        const clockMode: DeadlineClockMode = meta.clockMode ?? reg.clockMode ?? "relative"

        // Reconcile partially started lobbies if a prior start persisted the session
        // before metadataStore.save() failed (S5).
        const existingPersisted = await Effect.runPromise(sessionStore.load(meta.matchId))
        const session = existingPersisted
          ? await Effect.runPromise(
              recoverPersistentSession(reg.game, meta.matchId).pipe(Effect.provide(storeLayer))
            )
          : await Effect.runPromise(
              createPersistentSession(reg.game, {
                sessionId: meta.matchId,
                seed: meta.seed
              }).pipe(Effect.provide(Layer.merge(chanceLayerForGame(reg.game), storeLayer)))
            )

        const snap = await Effect.runPromise(session.getSnapshot())
        const initialLifecycle: MatchLifecycleState =
          snap.status === "finished" ? "Completed" : "Dormant"

        const started: PersistedMatchMetadata = {
          ...meta,
          lifecycle: initialLifecycle,
          clockMode,
          clockOriginMs: startedAtMs,
          updatedAtMs: startedAtMs
        }
        await metadataStore.save(started)

        const gateway = createMultiplayerGateway(session, {
          sessionId: meta.matchId,
          authenticator: makeMatchAuthenticator(meta.matchId),
          resolveDeadlineTime: () => effectiveGameTimeMs(started, clock())
        })
        const runtime: ActiveMatchRuntime = { matchId: meta.matchId, session, gateway }
        runtimes.set(meta.matchId, runtime)

        // Drive any opening bot turns immediately
        await driveBotsUnlocked(meta.matchId)
        const finalMeta = (await metadataStore.load(meta.matchId)) ?? started
        return toPublicMatch(finalMeta)
      }),

    startScenarioMatch: async (input) => {
      const scenario = scenarios.get(input.scenarioId)
      if (!scenario) {
        throw new Error(`Unknown scenario "${input.scenarioId}"`)
      }
      const reg = games.get(scenario.game.id)
      if (!reg) {
        throw new Error(`Game "${scenario.game.id}" for scenario "${input.scenarioId}" is not registered`)
      }
      if (typeof input.hostClientId !== "string" || input.hostClientId.trim().length === 0) {
        throw new Error("hostClientId must be a non-empty string")
      }

      const scenarioChance = explicitChanceLayer ?? ChanceService.seeded
      const built = await Effect.runPromise(scenario.build().pipe(Effect.provide(scenarioChance)))
      const encodedSnap = await Effect.runPromise(encodeSnapshot(scenario.game, built.snapshot))
      const matchId = `sc-${randomHex(8)}`
      const now = clock()
      const visibility: LobbyVisibility = input.visibility ?? "public"
      const inviteCode = visibility === "private" ? randomHex(6).toUpperCase() : undefined

      const rawRandomState = built.snapshot.randomState
      const scenarioSeed =
        rawRandomState !== null &&
        rawRandomState !== undefined &&
        typeof rawRandomState === "object" &&
        !Array.isArray(rawRandomState) &&
        typeof (rawRandomState as Record<string, unknown>)["seed"] === "number"
          ? ((rawRandomState as Record<string, unknown>)["seed"] as number)
          : 1
      const session = await Effect.runPromise(
        createPersistentSession(scenario.game, {
          sessionId: matchId,
          seed: scenarioSeed
        }).pipe(Effect.provide(Layer.merge(scenarioChance, storeLayer)))
      )
      await Effect.runPromise(
        session.restoreSnapshot(encodedSnap, { events: built.events })
      )

      const seatTokens: Record<string, string> = Object.create(null)
      const tokenBindings: Record<string, TokenBinding> = Object.create(null)
      const seats: SeatRecord[] = reg.seatIds.map((sid, idx) => {
        if (idx > 0 && input.fillUnclaimedWithBot && bots.has(input.fillUnclaimedWithBot)) {
          return {
            seatId: sid,
            kind: "bot" as const,
            botId: input.fillUnclaimedWithBot,
            ready: true
          }
        }
        const tok = `tok-${randomHex(16)}`
        seatTokens[sid] = tok
        tokenBindings[tok] = {
          clientId: idx === 0 ? input.hostClientId : `seat-${sid}`,
          viewer: Viewer.player(sid),
          isHost: idx === 0
        }
        return {
          seatId: sid,
          kind: "human" as const,
          clientId: idx === 0 ? input.hostClientId : `seat-${sid}`,
          ready: true
        }
      })

      const spectatorToken = `spec-${randomHex(16)}`
      tokenBindings[spectatorToken] = {
        clientId: `spectator-${matchId}`,
        viewer: Viewer.public,
        isHost: false
      }

      const snap = await Effect.runPromise(session.getSnapshot())
      const meta: PersistedMatchMetadata = {
        matchId,
        lobbyId: matchId,
        gameId: scenario.game.id,
        gameVersion: scenario.game.version,
        visibility,
        ...(inviteCode !== undefined ? { inviteCode } : {}),
        lifecycle: snap.status === "finished" ? "Completed" : "Dormant",
        seed: scenarioSeed,
        clockMode: reg.clockMode ?? "relative",
        clockOriginMs: now,
        scenarioId: scenario.id,
        createdAtMs: now,
        updatedAtMs: now,
        seats,
        tokenBindings
      }
      await metadataStore.save(meta)

      const gateway = createMultiplayerGateway(session, {
        sessionId: matchId,
        authenticator: makeMatchAuthenticator(matchId),
        resolveDeadlineTime: () => effectiveGameTimeMs(meta, clock())
      })
      runtimes.set(matchId, { matchId, session, gateway })

      // Drive any pending bot turns on scenario launch (S10)
      await withMatchLock(matchId, () => driveBotsUnlocked(matchId))
      const finalMeta = (await metadataStore.load(matchId)) ?? meta

      return {
        match: toPublicMatch(finalMeta),
        seatTokens,
        spectatorToken,
        ...(inviteCode !== undefined ? { inviteCode } : {})
      }
    },

    connectClient: async (input) => {
      if (serverClosed || input.isAborted?.()) return null
      if (!VALID_ID_RE.test(input.matchId)) return null
      return withMatchLock(input.matchId, async () => {
        if (input.isAborted?.()) return null
        const meta = await metadataStore.load(input.matchId)
        if (!meta) return null
        if (meta.lifecycle === "Lobby" || meta.lifecycle === "Archived") return null
        const binding = resolveBinding(meta, input.token)
        if (!binding) return null
        const reg = games.get(meta.gameId)
        if (!reg) return null

        const runtime = await ensureRuntime(meta)

        const rollbackActiveIfIdle = async () => {
          if (transitionedToActive && runtime.gateway.connectedClientCount() === 0) {
            const latestMeta = await metadataStore.load(input.matchId)
            if (latestMeta && latestMeta.lifecycle === "Active") {
              await metadataStore
                .save({ ...latestMeta, lifecycle: "Dormant", updatedAtMs: clock() })
                .catch(() => undefined)
            }
          }
        }

        // Persist Active lifecycle BEFORE registering the gateway slot when transitioning
        // from Dormant so a paused save never counts a timed-out client as connected (S7).
        const snapBeforeConnect = await Effect.runPromise(runtime.session.getSnapshot())
        const transitionedToActive =
          meta.lifecycle === "Dormant" && snapBeforeConnect.status !== "finished"
        if (transitionedToActive) {
          const activeMeta: PersistedMatchMetadata = {
            ...meta,
            lifecycle: "Active",
            updatedAtMs: clock()
          }
          await metadataStore.save(activeMeta)
          if (serverClosed || input.isAborted?.()) {
            await rollbackActiveIfIdle()
            return null
          }
        }

        let conn: MultiplayerConnection | null = null
        try {
          conn = await Effect.runPromise(
            runtime.gateway.connect(
              input.token,
              input.onServerMessage,
              input.connectOptions
            )
          )
        } catch (err) {
          await rollbackActiveIfIdle()
          throw err
        }

        if (!conn) {
          await rollbackActiveIfIdle()
          return null
        }

        if (serverClosed || input.isAborted?.()) {
          await Effect.runPromise(conn.disconnect()).catch(() => undefined)
          const latestMeta = await metadataStore.load(input.matchId)
          if (latestMeta) {
            await syncLifecycleFromSession(latestMeta, runtime).catch(() => undefined)
          }
          return null
        }

        const enforceMatchChanceLayer =
          explicitChanceLayer !== undefined || reg.game.information?.hasHiddenState === true
        const matchChanceLayer = chanceLayerForGame(reg.game)

        return {
          get identity() {
            return conn.identity
          },
          send: (raw) =>
            Effect.gen(function* () {
              // Enforce match-owned ChanceService for hidden-state games (ChanceService.live)
              // or when MatchServer has an explicit chanceLayer; allow caller layer for public games (S1).
              const replies = enforceMatchChanceLayer
                ? yield* conn.send(raw).pipe(Effect.provide(matchChanceLayer))
                : yield* conn.send(raw)
              // Trigger bot turns and lifecycle sync after any accepted mutation
              const mutated = replies.some(
                (r) => r._tag === "CommandAck" && !r.deduplicated
              )
              if (mutated) {
                yield* Effect.tryPromise({
                  try: async () => {
                    await withMatchLock(input.matchId, async () => {
                      const latestMeta = await metadataStore.load(input.matchId)
                      if (latestMeta) {
                        await syncLifecycleFromSession(latestMeta, runtime)
                        await driveBotsUnlocked(input.matchId)
                      }
                    })
                  },
                  catch: () => undefined
                }).pipe(Effect.catch(() => Effect.void))
              }
              return replies
            }),
          disconnect: () =>
            Effect.gen(function* () {
              yield* conn.disconnect()
              yield* Effect.tryPromise({
                try: async () => {
                  await withMatchLock(input.matchId, async () => {
                    const latestMeta = await metadataStore.load(input.matchId)
                    if (latestMeta) {
                      await syncLifecycleFromSession(latestMeta, runtime)
                    }
                  })
                },
                catch: () => undefined
              }).pipe(Effect.catch(() => Effect.void))
            })
        } satisfies MultiplayerConnection
      })
    },

    authenticateToken: async (matchId, token) => {
      if (!VALID_ID_RE.test(matchId)) return null
      const meta = await metadataStore.load(matchId)
      if (!meta || meta.lifecycle === "Lobby" || meta.lifecycle === "Archived") return null
      const binding = resolveBinding(meta, token)
      if (!binding) return null
      return {
        clientId: binding.clientId,
        viewer: cloneViewer(binding.viewer),
        ...(binding.isHost ? { isHost: true as const } : {})
      }
    },

    getMatch: async (matchId, authToken) => {
      const meta = await metadataStore.load(matchId)
      if (!meta) return null
      if (meta.visibility === "private") {
        const hasValidToken =
          authToken !== undefined &&
          (resolveBinding(meta, authToken) !== null ||
            (meta.inviteCode !== undefined && authToken === meta.inviteCode))
        if (!hasValidToken) return null
      }
      return toPublicMatch(meta)
    },

    listMatches: async () => {
      const all = await metadataStore.list()
      return all.filter((m) => m.visibility === "public").map(toPublicMatch)
    },

    driveBots: async (matchId) =>
      withMatchLock(matchId, () => driveBotsUnlocked(matchId)),

    sweepDeadlines: async (nowMsInput) => {
      const serverNowMs = nowMsInput ?? clock()
      const all = await metadataStore.list()
      let matchesChecked = 0
      let deadlinesTriggered = 0
      let matchesCompleted = 0

      for (const summary of all) {
        if (summary.lifecycle !== "Active" && summary.lifecycle !== "Dormant") {
          continue
        }
        matchesChecked += 1
        await withMatchLock(summary.matchId, async () => {
          let meta = await metadataStore.load(summary.matchId)
          if (!meta || (meta.lifecycle !== "Active" && meta.lifecycle !== "Dormant")) return
          const reg = games.get(meta.gameId)
          if (!reg) return
          const runtime = await ensureRuntime(meta)
          const gameNowMs = effectiveGameTimeMs(meta, serverNowMs)
          let progressed = false

          // Loop up to 16 chained deadlines in case resolving one opens another already-expired window
          for (let iter = 0; iter < 16; iter++) {
            const snap = await Effect.runPromise(runtime.session.getSnapshot())
            if (snap.status === "finished") break
            const expired = snap.pending.filter(
              (w) =>
                w.deadlineAtMs !== undefined &&
                w.deadlineAtMs !== null &&
                gameNowMs >= w.deadlineAtMs
            )
            if (expired.length === 0) break

            let anyTriggered = false
            for (const win of expired) {
              const dlId = `sweep-${win.windowId}-${win.deadlineAtMs}`
              const ok = await Effect.runPromise(
                runtime.session
                  .triggerDeadline({
                    id: dlId,
                    windowId: win.windowId,
                    observedAtMs: gameNowMs
                  })
                  .pipe(
                    Effect.provide(chanceLayerForGame(reg.game)),
                    Effect.map((ack) => !ack.deduplicated),
                    Effect.catch(() => Effect.succeed(false))
                  )
              )
              if (ok) {
                deadlinesTriggered += 1
                anyTriggered = true
                progressed = true
              }
            }
            if (!anyTriggered) break
          }

          if (progressed) {
            await driveBotsUnlocked(summary.matchId)
            if (runtime.gateway.notifyStateChanged) {
              await Effect.runPromise(runtime.gateway.notifyStateChanged())
            }
            meta = await syncLifecycleFromSession(meta, runtime)
            if (meta.lifecycle === "Completed") {
              matchesCompleted += 1
            }
          }
        })
      }

      return {
        nowMs: serverNowMs,
        matchesChecked,
        deadlinesTriggered,
        matchesCompleted
      }
    },

    recoverMatch: async (matchId) =>
      withMatchLock(matchId, async () => {
        let meta = await metadataStore.load(matchId)
        if (!meta) return null
        if (meta.lifecycle === "Archived") return toPublicMatch(meta)
        if (meta.lifecycle === "Lobby") {
          // Reconcile partially started lobby BEFORE creating gateway so clockOriginMs matches sweepDeadlines (S5)
          const existingSession = await Effect.runPromise(sessionStore.load(meta.matchId))
          if (!existingSession) return toPublicMatch(meta)
          const reg = games.get(meta.gameId)
          if (!reg) {
            throw new Error(`Game "${meta.gameId}" is not registered on this MatchServer`)
          }
          const recoveredSession = await Effect.runPromise(
            recoverPersistentSession(reg.game, meta.matchId).pipe(Effect.provide(storeLayer))
          )
          const snap = await Effect.runPromise(recoveredSession.getSnapshot())
          const reconciled: PersistedMatchMetadata = {
            ...meta,
            lifecycle: snap.status === "finished" ? "Completed" : "Dormant",
            clockMode: meta.clockMode ?? reg.clockMode ?? "relative",
            clockOriginMs: meta.clockOriginMs ?? meta.updatedAtMs,
            updatedAtMs: clock()
          }
          await metadataStore.save(reconciled)
          meta = reconciled
          // Install runtime using the persisted reconciled metadata (exact clockOriginMs)
          if (!runtimes.has(meta.matchId)) {
            const gateway = createMultiplayerGateway(recoveredSession, {
              sessionId: meta.matchId,
              authenticator: makeMatchAuthenticator(meta.matchId),
              resolveDeadlineTime: () => effectiveGameTimeMs(reconciled, clock())
            })
            runtimes.set(meta.matchId, { matchId: meta.matchId, session: recoveredSession, gateway })
          }
          await driveBotsUnlocked(meta.matchId)
          const latest = (await metadataStore.load(meta.matchId)) ?? meta
          return toPublicMatch(latest)
        }
        const runtime = await ensureRuntime(meta)
        const synced = await syncLifecycleFromSession(meta, runtime)
        await driveBotsUnlocked(meta.matchId)
        const latest = (await metadataStore.load(meta.matchId)) ?? synced
        return toPublicMatch(latest)
      }),

    recoverAllMatches: async () => {
      const all = await metadataStore.list()
      const recovered: PublicMatchSummary[] = []
      for (const meta of all) {
        if (meta.lifecycle === "Archived") {
          recovered.push(toPublicMatch(meta))
          continue
        }
        const summary = await withMatchLock(meta.matchId, async () => {
          let latest = await metadataStore.load(meta.matchId)
          if (!latest) return null
          if (latest.lifecycle === "Lobby") {
            const existingSession = await Effect.runPromise(sessionStore.load(latest.matchId))
            if (!existingSession) return toPublicMatch(latest)
            const reg = games.get(latest.gameId)
            if (!reg) {
              throw new Error(`Game "${latest.gameId}" is not registered on this MatchServer`)
            }
            const recoveredSession = await Effect.runPromise(
              recoverPersistentSession(reg.game, latest.matchId).pipe(Effect.provide(storeLayer))
            )
            const snap = await Effect.runPromise(recoveredSession.getSnapshot())
            const reconciled: PersistedMatchMetadata = {
              ...latest,
              lifecycle: snap.status === "finished" ? "Completed" : "Dormant",
              clockMode: latest.clockMode ?? reg.clockMode ?? "relative",
              clockOriginMs: latest.clockOriginMs ?? latest.updatedAtMs,
              updatedAtMs: clock()
            }
            await metadataStore.save(reconciled)
            latest = reconciled
            if (!runtimes.has(latest.matchId)) {
              const gateway = createMultiplayerGateway(recoveredSession, {
                sessionId: latest.matchId,
                authenticator: makeMatchAuthenticator(latest.matchId),
                resolveDeadlineTime: () => effectiveGameTimeMs(reconciled, clock())
              })
              runtimes.set(latest.matchId, { matchId: latest.matchId, session: recoveredSession, gateway })
            }
            await driveBotsUnlocked(latest.matchId)
            const finalMeta = (await metadataStore.load(latest.matchId)) ?? latest
            return toPublicMatch(finalMeta)
          }
          const runtime = await ensureRuntime(latest)
          const synced = await syncLifecycleFromSession(latest, runtime)
          await driveBotsUnlocked(latest.matchId)
          const finalMeta = (await metadataStore.load(latest.matchId)) ?? synced
          return toPublicMatch(finalMeta)
        })
        if (summary) recovered.push(summary)
      }
      return recovered
    },

    archiveMatch: async (input) =>
      withMatchLock(input.matchId, async () => {
        const meta = await metadataStore.load(input.matchId)
        if (!meta) throw new Error(`Match "${input.matchId}" not found`)
        const binding = resolveBinding(meta, input.hostToken)
        if (!binding || !binding.isHost) {
          throw new Error("Only the match host may archive the match")
        }
        if (meta.lifecycle !== "Completed") {
          throw new Error(
            `Only Completed matches may be archived (current state: ${meta.lifecycle})`
          )
        }
        const runtime = runtimes.get(input.matchId)
        if (runtime) {
          runtime.gateway.close?.()
          runtimes.delete(input.matchId)
        }
        const archived: PersistedMatchMetadata = {
          ...meta,
          lifecycle: "Archived",
          updatedAtMs: clock()
        }
        await metadataStore.save(archived)
        return toPublicMatch(archived)
      }),

    getMatchReplayLog: async (matchId) =>
      withMatchLock(matchId, async () => {
        const meta = await metadataStore.load(matchId)
        if (!meta) throw new Error(`Match "${matchId}" not found`)
        if (meta.lifecycle === "Lobby") {
          throw new Error(`Match "${matchId}" has not started yet`)
        }
        const runtime = await ensureRuntime(meta)
        return await Effect.runPromise(runtime.session.getReplayLog())
      }),

    close: async () => {
      serverClosed = true
      for (const runtime of runtimes.values()) {
        runtime.gateway.close?.()
      }
      runtimes.clear()
    }
  }
}

export const GameApplication = {
  make: createMatchServer
} as const
