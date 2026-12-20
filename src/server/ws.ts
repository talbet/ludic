import { Effect, Layer } from "effect"
import * as fs from "node:fs"
import * as http from "node:http"
import * as path from "node:path"
import { WebSocketServer, type WebSocket as WsSocket } from "ws"
import { cloneStrictJson } from "../core/kernel.js"
import type { Json } from "../core/types.js"
import {
  encodeServerMessage,
  type MultiplayerConnection,
  type ServerMessage
} from "../multiplayer/index.js"
import { ChanceService } from "../probability/index.js"
import { renderStudioShellHtml } from "../web/studio.js"
import type {
  LobbyVisibility,
  MatchMetadataStore,
  MatchServer,
  PersistedMatchMetadata
} from "./index.js"

// ---------------------------------------------------------------------------
// Atomic Disk-Backed MatchMetadataStore (for durable server restart recovery)
// ---------------------------------------------------------------------------

const SAFE_META_ID_RE = /^[A-Za-z0-9._-]{1,128}$/

const assertSafeMatchId = (matchId: string): string => {
  if (
    typeof matchId !== "string" ||
    matchId === "." ||
    matchId === ".." ||
    !SAFE_META_ID_RE.test(matchId)
  ) {
    throw new Error(`Invalid matchId "${String(matchId)}"`)
  }
  return matchId
}

export const makeJsonFileMatchMetadataStore = (directory: string): MatchMetadataStore => {
  const rootDir = path.resolve(directory)
  fs.mkdirSync(rootDir, { recursive: true })

  const filePathFor = (matchId: string): string => {
    const safe = assertSafeMatchId(matchId)
    return path.join(rootDir, `${safe}.meta.json`)
  }

  let tmpSeq = 0

  return {
    load: async (matchId) => {
      let fp: string
      try {
        fp = filePathFor(matchId)
      } catch {
        return null
      }
      if (!fs.existsSync(fp)) return null
      const raw = fs.readFileSync(fp, "utf8")
      const parsed = JSON.parse(raw) as PersistedMatchMetadata
      return cloneStrictJson(parsed as unknown as Json) as unknown as PersistedMatchMetadata
    },

    save: async (meta) => {
      const fp = filePathFor(meta.matchId)
      fs.mkdirSync(rootDir, { recursive: true })
      tmpSeq += 1
      const tmpPath = `${fp}.tmp.${process.pid}.${Date.now()}.${tmpSeq}`
      const payload = JSON.stringify(
        cloneStrictJson(meta as unknown as Json),
        null,
        2
      )
      fs.writeFileSync(tmpPath, payload, "utf8")
      fs.renameSync(tmpPath, fp)
    },

    delete: async (matchId) => {
      const fp = filePathFor(matchId)
      if (fs.existsSync(fp)) {
        fs.unlinkSync(fp)
      }
    },

    list: async () => {
      if (!fs.existsSync(rootDir)) return []
      const entries = fs.readdirSync(rootDir).filter((name) => name.endsWith(".meta.json"))
      const result: PersistedMatchMetadata[] = []
      for (const name of entries) {
        const raw = fs.readFileSync(path.join(rootDir, name), "utf8")
        const parsed = JSON.parse(raw) as PersistedMatchMetadata
        result.push(
          cloneStrictJson(parsed as unknown as Json) as unknown as PersistedMatchMetadata
        )
      }
      return result
    }
  }
}

// ---------------------------------------------------------------------------
// Live HTTP + WebSocket Server wrapping MatchServer (§8, §9, §11)
// ---------------------------------------------------------------------------

export interface LudicServerOptions {
  readonly matchServer: MatchServer
  readonly host?: string
  readonly port?: number
  readonly chanceLayer?: Layer.Layer<ChanceService>
  readonly authTimeoutMs?: number
  readonly deadlineSweepIntervalMs?: number
  readonly enableStudioUi?: boolean
  /**
   * Gate the all-seat scenario launch endpoint (`POST /api/scenarios/:id/start`).
   * Defaults to `enableStudioUi` (false when Studio UI is disabled, S2).
   */
  readonly enableScenarioAuthoringApi?: boolean
  /**
   * Permit untrusted HTTP `POST /api/lobbies` callers to supply an explicit `seed`
   * (disabled by default to protect hidden-information games, S1).
   */
  readonly allowClientSeed?: boolean
  readonly defaultScenarioId?: string
  readonly maxHttpBodyBytes?: number
  readonly maxWsPayloadBytes?: number
  readonly maxPendingInboundFrames?: number
  readonly maxOutboundFrames?: number
  readonly maxOutboundBufferedBytes?: number
  readonly outboundSendTimeoutMs?: number
  /**
   * Optional custom HTTP route handler invoked before the default 404 response.
   * Return `true` when the request has been handled.
   */
  readonly customHttpHandler?: (ctx: {
    readonly req: http.IncomingMessage
    readonly res: http.ServerResponse
    readonly method: string
    readonly pathname: string
    readonly matchServer: MatchServer
    readonly readJsonBody: () => Promise<Record<string, unknown>>
    readonly sendJson: (statusCode: number, body: unknown) => void
  }) => Promise<boolean> | boolean
}

export interface RunningLudicServer {
  readonly host: string
  readonly port: number
  readonly httpUrl: string
  readonly wsUrl: string
  readonly matchServer: MatchServer
  readonly close: () => Promise<void>
}

const sendJsonResponse = (
  res: http.ServerResponse,
  statusCode: number,
  body: unknown
) => {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload)
  })
  res.end(payload)
}

const readJsonBody = (
  req: http.IncomingMessage,
  maxBytes: number
): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on("data", (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error(`Request body exceeded ${maxBytes} bytes`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("Request body must be a JSON object"))
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch {
        reject(new Error("Invalid JSON request body"))
      }
    })
    req.on("error", reject)
  })

const isAuthHandshake = (
  value: unknown
): value is {
  readonly _tag: "Auth"
  readonly matchId: string
  readonly token: string
  readonly sinceEventSeq?: number
  readonly timelineId?: string
} => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (rec["_tag"] !== "Auth") return false
  if (typeof rec["matchId"] !== "string" || typeof rec["token"] !== "string") return false
  if (
    rec["sinceEventSeq"] !== undefined &&
    (typeof rec["sinceEventSeq"] !== "number" ||
      !Number.isSafeInteger(rec["sinceEventSeq"]) ||
      rec["sinceEventSeq"] < 0)
  ) {
    return false
  }
  if (rec["timelineId"] !== undefined && typeof rec["timelineId"] !== "string") {
    return false
  }
  return true
}

export const startLudicServer = async (
  options: LudicServerOptions
): Promise<RunningLudicServer> => {
  const host = options.host ?? "127.0.0.1"
  const requestedPort = options.port ?? 0
  const chanceLayer = options.chanceLayer ?? ChanceService.seeded
  const authTimeoutMs = options.authTimeoutMs ?? 5_000
  const maxHttpBodyBytes = options.maxHttpBodyBytes ?? 128 * 1024
  const maxWsPayloadBytes = options.maxWsPayloadBytes ?? 256 * 1024
  const maxPendingInboundFrames = options.maxPendingInboundFrames ?? 32
  const maxOutboundFrames = options.maxOutboundFrames ?? 64
  const maxOutboundBufferedBytes = options.maxOutboundBufferedBytes ?? 512 * 1024
  const outboundSendTimeoutMs = options.outboundSendTimeoutMs ?? 5_000
  const enableStudioUi = options.enableStudioUi ?? true
  const enableScenarioAuthoringApi = options.enableScenarioAuthoringApi ?? enableStudioUi
  const allowClientSeed = options.allowClientSeed === true
  const { matchServer } = options

  const extractAuthToken = (req: http.IncomingMessage): string | undefined => {
    const authHeader = req.headers["authorization"]
    if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
      const tok = authHeader.slice(7).trim()
      if (tok.length > 0) return tok
    }
    const alt = req.headers["x-ludic-token"]
    if (typeof alt === "string" && alt.trim().length > 0) {
      return alt.trim()
    }
    return undefined
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET"
      const parsedUrl = new URL(req.url ?? "/", `http://${host}`)
      const pathname = parsedUrl.pathname

      // Studio UI Shell
      if (enableStudioUi && method === "GET" && (pathname === "/" || pathname === "/studio")) {
        const html = renderStudioShellHtml({
          title: "Ludic Web Studio",
          games: matchServer.listGames(),
          scenarios: matchServer.listScenarios(),
          bots: matchServer.listBots(),
          ...(options.defaultScenarioId ? { defaultScenarioId: options.defaultScenarioId } : {})
        })
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(html)
        })
        res.end(html)
        return
      }

      if (method === "GET" && pathname === "/api/health") {
        sendJsonResponse(res, 200, { ok: true })
        return
      }

      if (method === "GET" && pathname === "/api/games") {
        sendJsonResponse(res, 200, { games: matchServer.listGames() })
        return
      }

      if (method === "GET" && pathname === "/api/bots") {
        sendJsonResponse(res, 200, { bots: matchServer.listBots() })
        return
      }

      if (method === "GET" && pathname === "/api/scenarios") {
        sendJsonResponse(res, 200, { scenarios: matchServer.listScenarios() })
        return
      }

      if (method === "GET" && pathname === "/api/lobbies") {
        const lobbies = await matchServer.listPublicLobbies()
        sendJsonResponse(res, 200, { lobbies })
        return
      }

      if (method === "POST" && pathname === "/api/lobbies") {
        const body = await readJsonBody(req, maxHttpBodyBytes)
        if (!allowClientSeed && body["seed"] !== undefined) {
          sendJsonResponse(res, 403, { error: "Client-supplied seed is disabled on this server" })
          return
        }
        const result = await matchServer.createLobby({
          gameId: String(body["gameId"] ?? ""),
          hostClientId: String(body["hostClientId"] ?? ""),
          ...(body["visibility"] === "public" || body["visibility"] === "private"
            ? { visibility: body["visibility"] as LobbyVisibility }
            : {}),
          ...(allowClientSeed && typeof body["seed"] === "number" ? { seed: body["seed"] } : {}),
          ...(typeof body["seatId"] === "string" ? { seatId: body["seatId"] } : {})
        })
        sendJsonResponse(res, 201, result)
        return
      }

      const lobbyJoinMatch = /^\/api\/lobbies\/([^/]+)\/join$/.exec(pathname)
      if (method === "POST" && lobbyJoinMatch) {
        const body = await readJsonBody(req, maxHttpBodyBytes)
        const result = await matchServer.joinLobby({
          lobbyId: decodeURIComponent(lobbyJoinMatch[1]!),
          clientId: String(body["clientId"] ?? ""),
          ...(typeof body["seatId"] === "string" ? { seatId: body["seatId"] } : {}),
          ...(typeof body["inviteCode"] === "string" ? { inviteCode: body["inviteCode"] } : {})
        })
        sendJsonResponse(res, 200, result)
        return
      }

      const lobbyReadyMatch = /^\/api\/lobbies\/([^/]+)\/ready$/.exec(pathname)
      if (method === "POST" && lobbyReadyMatch) {
        const body = await readJsonBody(req, maxHttpBodyBytes)
        const lobby = await matchServer.setReady({
          lobbyId: decodeURIComponent(lobbyReadyMatch[1]!),
          token: String(body["token"] ?? ""),
          ready: body["ready"] !== false
        })
        sendJsonResponse(res, 200, { lobby })
        return
      }

      const lobbyBotMatch = /^\/api\/lobbies\/([^/]+)\/bot$/.exec(pathname)
      if (method === "POST" && lobbyBotMatch) {
        const body = await readJsonBody(req, maxHttpBodyBytes)
        const lobby = await matchServer.assignBotSeat({
          lobbyId: decodeURIComponent(lobbyBotMatch[1]!),
          hostToken: String(body["hostToken"] ?? ""),
          seatId: String(body["seatId"] ?? ""),
          botId: String(body["botId"] ?? "first-legal")
        })
        sendJsonResponse(res, 200, { lobby })
        return
      }

      const lobbyStartMatch = /^\/api\/lobbies\/([^/]+)\/start$/.exec(pathname)
      if (method === "POST" && lobbyStartMatch) {
        const body = await readJsonBody(req, maxHttpBodyBytes)
        const match = await matchServer.startMatch({
          lobbyId: decodeURIComponent(lobbyStartMatch[1]!),
          hostToken: String(body["hostToken"] ?? "")
        })
        sendJsonResponse(res, 200, { match })
        return
      }

      const scenarioStartMatch = /^\/api\/scenarios\/([^/]+)\/start$/.exec(pathname)
      if (method === "POST" && scenarioStartMatch) {
        if (!enableScenarioAuthoringApi) {
          sendJsonResponse(res, 403, { error: "Scenario authoring endpoint is disabled" })
          return
        }
        const body = await readJsonBody(req, maxHttpBodyBytes)
        const started = await matchServer.startScenarioMatch({
          scenarioId: decodeURIComponent(scenarioStartMatch[1]!),
          hostClientId: String(body["hostClientId"] ?? "studio-host"),
          ...(body["visibility"] === "public" || body["visibility"] === "private"
            ? { visibility: body["visibility"] as LobbyVisibility }
            : {}),
          ...(typeof body["fillUnclaimedWithBot"] === "string"
            ? { fillUnclaimedWithBot: body["fillUnclaimedWithBot"] }
            : {})
        })
        sendJsonResponse(res, 201, started)
        return
      }

      if (method === "GET" && pathname === "/api/matches") {
        const matches = await matchServer.listMatches()
        sendJsonResponse(res, 200, { matches })
        return
      }

      const matchSpectate = /^\/api\/matches\/([^/]+)\/spectate$/.exec(pathname)
      if (method === "POST" && matchSpectate) {
        const body = await readJsonBody(req, maxHttpBodyBytes)
        const result = await matchServer.joinSpectator({
          matchId: decodeURIComponent(matchSpectate[1]!),
          clientId: String(body["clientId"] ?? "spectator"),
          ...(typeof body["inviteCode"] === "string" ? { inviteCode: body["inviteCode"] } : {})
        })
        sendJsonResponse(res, 200, result)
        return
      }

      const matchGet = /^\/api\/matches\/([^/]+)$/.exec(pathname)
      if (method === "GET" && matchGet) {
        const token = extractAuthToken(req)
        const match = await matchServer.getMatch(decodeURIComponent(matchGet[1]!), token)
        if (!match) {
          sendJsonResponse(res, 404, { error: "Match not found" })
          return
        }
        sendJsonResponse(res, 200, { match })
        return
      }

      if (options.customHttpHandler) {
        const handled = await options.customHttpHandler({
          req,
          res,
          method,
          pathname,
          matchServer,
          readJsonBody: () => readJsonBody(req, maxHttpBodyBytes),
          sendJson: (statusCode, body) => sendJsonResponse(res, statusCode, body)
        })
        if (handled) return
      }

      sendJsonResponse(res, 404, { error: "Not found" })
    } catch (err) {
      sendJsonResponse(res, 400, {
        error: err instanceof Error ? err.message : String(err)
      })
    }
  })

  const wss = new WebSocketServer({
    server: httpServer,
    path: "/ws",
    maxPayload: maxWsPayloadBytes
  })

  const activeSockets = new Set<WsSocket>()

  const sendWireFrameDirect = (ws: WsSocket, encoded: string): Promise<void> =>
    new Promise((resolve, reject) => {
      if (ws.readyState !== 1) {
        reject(new Error("Socket is not open"))
        return
      }
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          reject(new Error("WebSocket send timed out"))
        }
      }, outboundSendTimeoutMs)
      ws.send(encoded, (err) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          if (err) reject(err)
          else resolve()
        }
      })
    })

  wss.on("connection", (ws: WsSocket) => {
    activeSockets.add(ws)
    let connection: MultiplayerConnection | null = null
    let closed = false
    let processingQueue: Promise<void> = Promise.resolve()
    let pendingInbound = 0

    // Bounded, non-blocking per-socket outbound pump (S8): slow sockets never stall writers or other clients
    const outboundQueue: string[] = []
    let drainingOutbound = false

    const cleanup = () => {
      if (closed) return
      closed = true
      clearTimeout(authTimer)
      outboundQueue.length = 0
      activeSockets.delete(ws)
      const conn = connection
      connection = null
      if (conn) {
        void Effect.runPromise(conn.disconnect()).catch(() => undefined)
      }
    }

    const pumpOutbound = () => {
      if (drainingOutbound || closed) return
      drainingOutbound = true
      void (async () => {
        try {
          while (!closed && outboundQueue.length > 0) {
            const nextFrame = outboundQueue.shift()!
            await sendWireFrameDirect(ws, nextFrame)
          }
        } catch {
          try {
            ws.terminate()
          } catch {
            // ignore
          }
          cleanup()
        } finally {
          drainingOutbound = false
          if (!closed && outboundQueue.length > 0) {
            pumpOutbound()
          }
        }
      })()
    }

    const enqueueServerMessage = (msg: ServerMessage): void => {
      if (closed || ws.readyState !== 1) {
        throw new Error("Socket closed")
      }
      if (
        outboundQueue.length >= maxOutboundFrames ||
        ws.bufferedAmount > maxOutboundBufferedBytes
      ) {
        // Disconnect stalled client cleanly so it can resume from its event cursor (S8)
        try {
          ws.close(1008, "SlowConsumer")
          ws.terminate()
        } catch {
          // ignore
        }
        cleanup()
        throw new Error("Outbound backpressure limit exceeded")
      }
      outboundQueue.push(encodeServerMessage(msg))
      pumpOutbound()
    }

    const authTimer = setTimeout(() => {
      if (!connection && !closed) {
        const errMsg: ServerMessage = {
          _tag: "ErrorReply",
          sessionId: "unauthenticated",
          code: "AuthTimeout",
          message: "Authentication handshake timed out"
        }
        try {
          ws.send(encodeServerMessage(errMsg))
        } catch {
          // ignore
        }
        ws.close(4008, "AuthTimeout")
        cleanup()
      }
    }, authTimeoutMs)

    ws.on("close", cleanup)
    ws.on("error", cleanup)

    ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
      if (closed) return
      // Enforce bounded inbound frame queue per socket (S8)
      if (pendingInbound >= maxPendingInboundFrames) {
        try {
          ws.send(
            encodeServerMessage({
              _tag: "ErrorReply",
              sessionId: "backpressure",
              code: "BackpressureError",
              message: "Too many in-flight client messages"
            })
          )
          ws.close(1008, "BackpressureError")
        } catch {
          // ignore
        }
        cleanup()
        return
      }

      const rawText = Array.isArray(data)
        ? Buffer.concat(data).toString("utf8")
        : Buffer.isBuffer(data)
          ? data.toString("utf8")
          : Buffer.from(data).toString("utf8")

      pendingInbound += 1
      processingQueue = processingQueue.then(async () => {
        try {
          if (closed) return

          // Phase 1: First-frame authentication handshake
          if (!connection) {
            let parsed: unknown
            try {
              parsed = JSON.parse(rawText)
            } catch {
              await sendWireFrameDirect(
                ws,
                encodeServerMessage({
                  _tag: "ErrorReply",
                  sessionId: "unauthenticated",
                  code: "InvalidWireMessage",
                  message: "First frame must be a valid JSON Auth handshake"
                })
              ).catch(() => undefined)
              ws.close(4000, "InvalidWireMessage")
              cleanup()
              return
            }
            if (!isAuthHandshake(parsed)) {
              await sendWireFrameDirect(
                ws,
                encodeServerMessage({
                  _tag: "ErrorReply",
                  sessionId: "unauthenticated",
                  code: "UnauthorizedParticipantError",
                  message: "First frame must be an Auth handshake with matchId and token"
                })
              ).catch(() => undefined)
              ws.close(4001, "Unauthorized")
              cleanup()
              return
            }

            // Keep authTimer active through connectClient() and catch any recovery/save errors (S7)
            let conn: MultiplayerConnection | null = null
            try {
              conn = await matchServer.connectClient({
                matchId: parsed.matchId,
                token: parsed.token,
                onServerMessage: (serverMsg) => enqueueServerMessage(serverMsg),
                isAborted: () => closed,
                connectOptions: {
                  ...(parsed.sinceEventSeq !== undefined
                    ? { sinceEventSeq: parsed.sinceEventSeq }
                    : {}),
                  ...(parsed.timelineId !== undefined
                    ? { timelineId: parsed.timelineId }
                    : {})
                }
              })
            } catch {
              await sendWireFrameDirect(
                ws,
                encodeServerMessage({
                  _tag: "ErrorReply",
                  sessionId: parsed.matchId,
                  code: "ServerRecoveryError",
                  message: "Unable to attach to match session"
                })
              ).catch(() => undefined)
              ws.close(1011, "ServerRecoveryError")
              cleanup()
              return
            }

            if (!conn) {
              await sendWireFrameDirect(
                ws,
                encodeServerMessage({
                  _tag: "ErrorReply",
                  sessionId: parsed.matchId,
                  code: "UnauthorizedParticipantError",
                  message: "Invalid matchId, token, or match state"
                })
              ).catch(() => undefined)
              ws.close(4001, "Unauthorized")
              cleanup()
              return
            }
            if (closed) {
              await Effect.runPromise(conn.disconnect()).catch(() => undefined)
              return
            }
            clearTimeout(authTimer)
            connection = conn
            return
          }

          // Phase 2: Forward authenticated JSON wire frame to MultiplayerConnection
          await Effect.runPromise(
            connection.send(rawText).pipe(Effect.provide(chanceLayer))
          )
        } catch {
          if (!connection && !closed) {
            try {
              ws.close(1011, "InternalError")
            } catch {
              // ignore
            }
            cleanup()
          }
        } finally {
          pendingInbound = Math.max(0, pendingInbound - 1)
        }
      })
    })
  })

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject)
    httpServer.listen(requestedPort, host, () => {
      httpServer.off("error", reject)
      resolve()
    })
  })

  const addr = httpServer.address()
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind Ludic HTTP/WS server address")
  }
  const actualPort = addr.port

  let sweepTimer: ReturnType<typeof setInterval> | null = null
  if (
    options.deadlineSweepIntervalMs !== undefined &&
    options.deadlineSweepIntervalMs > 0
  ) {
    sweepTimer = setInterval(() => {
      void matchServer.sweepDeadlines().catch(() => undefined)
    }, options.deadlineSweepIntervalMs)
    if (typeof sweepTimer.unref === "function") {
      sweepTimer.unref()
    }
  }

  return {
    host,
    port: actualPort,
    httpUrl: `http://${host}:${actualPort}`,
    wsUrl: `ws://${host}:${actualPort}/ws`,
    matchServer,
    close: async () => {
      if (sweepTimer !== null) {
        clearInterval(sweepTimer)
        sweepTimer = null
      }
      for (const sock of [...activeSockets, ...wss.clients]) {
        try {
          sock.terminate()
        } catch {
          // ignore
        }
      }
      activeSockets.clear()
      await new Promise<void>((resolve) => {
        wss.close(() => resolve())
      })
      httpServer.closeAllConnections?.()
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve())
      })
    }
  }
}
