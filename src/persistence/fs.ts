import * as fs from "node:fs/promises"
import * as path from "node:path"
import { Effect, Layer, Semaphore } from "effect"
import { PersistenceError } from "../core/errors.js"
import {
  decodePersistedSessionRecord,
  SessionStore,
  validateSessionId,
  type PersistedSessionRecord,
  type SessionStoreService
} from "./index.js"

const isErrorCode = (error: unknown, code: string): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { code?: unknown }).code === code

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM means the process exists but belongs to another user; ESRCH means dead.
    return !isErrorCode(err, "ESRCH")
  }
}

// Pure lowercase RFC 4648 base32 encoding (alphabet [a-z2-7], no padding) provides a
// case-insensitive-filesystem-safe bijection for all valid session IDs (max 205 chars
// for a 128-char ID, well within POSIX 255-byte NAME_MAX) (S33).
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"
const BASE32_DECODE = new Map<string, number>(
  [...BASE32_ALPHABET].map((ch, idx) => [ch, idx])
)

export const encodeSessionFileKey = (sessionId: string): string => {
  const bytes = new TextEncoder().encode(sessionId)
  let out = ""
  let buffer = 0
  let bits = 0
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += BASE32_ALPHABET[(buffer >>> bits) & 31]!
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31]!
  }
  return out
}

const decodeSessionFileKey = (encoded: string): string | null => {
  if (encoded.length === 0) return null
  const bytes: number[] = []
  let buffer = 0
  let bits = 0
  for (const ch of encoded) {
    const val = BASE32_DECODE.get(ch)
    if (val === undefined) return null
    buffer = (buffer << 5) | val
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push((buffer >>> bits) & 0xff)
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes))
  } catch {
    return null
  }
}

// Per-lock-path in-process semaphore so multiple adapter instances in the same
// process serialize cleanly before contending on the filesystem lockfile (S24).
const inProcessLockMap = new Map<string, Semaphore.Semaphore>()
const getInProcessMutex = (lockPath: string): Semaphore.Semaphore => {
  let sem = inProcessLockMap.get(lockPath)
  if (!sem) {
    sem = Semaphore.makeUnsafe(1)
    inProcessLockMap.set(lockPath, sem)
  }
  return sem
}

export interface JsonFileSessionStoreOptions {
  /** Maximum time to wait for a contended session lock before failing (ms). Default: 5000. */
  readonly lockTimeoutMs?: number
  /** Age threshold after which an unreadable/orphaned lockfile is reaped (ms). Default: 15000. */
  readonly staleLockMs?: number
}

const parseLockMeta = (
  raw: string
): { readonly pid: number | null; readonly token: string | null } => {
  if (raw.trim().length === 0) return { pid: null, token: null }
  try {
    const parsed = JSON.parse(raw) as {
      readonly pid?: unknown
      readonly token?: unknown
    }
    const pid =
      typeof parsed.pid === "number" && Number.isInteger(parsed.pid)
        ? parsed.pid
        : null
    const token = typeof parsed.token === "string" ? parsed.token : null
    return { pid, token }
  } catch {
    return { pid: null, token: null }
  }
}

/**
 * Safely reaps a stranded lockfile using a dedicated per-lock-instance exclusive
 * guard (`<lockPath>.reap.<ino>`), then re-verifying that the exact dead `(ino, raw)`
 * lock is still present before unlinking. A contender can NEVER unlink or move a
 * successor's live lock (S16, S24, S32).
 */
const tryReapStaleLock = async (
  lockPath: string,
  staleLockMs: number
): Promise<boolean> => {
  let stat: Awaited<ReturnType<typeof fs.stat>>
  let rawContent = ""
  try {
    stat = await fs.stat(lockPath)
    rawContent = await fs.readFile(lockPath, "utf8")
  } catch {
    return false
  }

  const meta = parseLockMeta(rawContent)
  const ageMs = Date.now() - stat.mtimeMs
  const isDeadOwner = meta.pid !== null && !isPidAlive(meta.pid)
  const effectiveOrphanMs = Math.max(1_000, staleLockMs)
  const isOrphanedUnowned = meta.pid === null && ageMs >= effectiveOrphanMs

  if (!isDeadOwner && !isOrphanedUnowned) {
    return false
  }

  const targetIno = stat.ino
  const reapGuardPath = `${lockPath}.reap.${String(targetIno)}`

  let guardHandle: fs.FileHandle | null = null
  try {
    guardHandle = await fs.open(reapGuardPath, "wx")
  } catch (err) {
    if (!isErrorCode(err, "EEXIST")) return false
    // If a previous reaper crashed while holding this guard, clean it up once dead
    try {
      const gStat = await fs.stat(reapGuardPath)
      const gRaw = await fs.readFile(reapGuardPath, "utf8")
      const gMeta = parseLockMeta(gRaw)
      if (
        (gMeta.pid !== null && !isPidAlive(gMeta.pid)) ||
        (gMeta.pid === null && Date.now() - gStat.mtimeMs >= effectiveOrphanMs)
      ) {
        await fs.unlink(reapGuardPath).catch(() => undefined)
      }
    } catch {
      // Guard already gone
    }
    return false
  }

  try {
    await guardHandle.writeFile(
      JSON.stringify({ pid: process.pid, at: Date.now() }),
      "utf8"
    )
    await guardHandle.close()
    guardHandle = null

    // Re-verify under the exclusive per-inode reap guard that `lockPath` STILL points
    // to the exact dead/orphaned lock instance we inspected (never a successor's lock!) (S32).
    let curStat: Awaited<ReturnType<typeof fs.stat>>
    let curRaw: string
    try {
      curStat = await fs.stat(lockPath)
      curRaw = await fs.readFile(lockPath, "utf8")
    } catch {
      return false
    }

    if (curStat.ino !== targetIno || curRaw !== rawContent) {
      return false
    }

    const curMeta = parseLockMeta(curRaw)
    const curDead = curMeta.pid !== null && !isPidAlive(curMeta.pid)
    const curOrphan =
      curMeta.pid === null && Date.now() - curStat.mtimeMs >= effectiveOrphanMs
    if (!curDead && !curOrphan) {
      return false
    }

    await fs.unlink(lockPath)
    return true
  } catch {
    return false
  } finally {
    if (guardHandle !== null) {
      await guardHandle.close().catch(() => undefined)
    }
    await fs.unlink(reapGuardPath).catch(() => undefined)
  }
}

/**
 * Acquires an ownership-verified cross-process exclusive filesystem lock inside
 * the dedicated `.locks/` subdirectory so locks never collide with session filenames
 * and cleanup can never unlink a successor's lock (S2, S16, S24, S25, S32, S33).
 */
const withCrossProcessLock = async <A>(
  resolvedDir: string,
  encodedKey: string,
  options: { readonly lockTimeoutMs: number; readonly staleLockMs: number },
  action: () => Promise<A>
): Promise<A> => {
  const locksDir = path.join(resolvedDir, ".locks")
  await fs.mkdir(locksDir, { recursive: true })
  const lockPath = path.join(locksDir, `${encodedKey}.lock`)
  const mutex = getInProcessMutex(lockPath)

  return await Effect.runPromise(
    mutex.withPermits(1)(
      Effect.tryPromise({
        try: async () => {
          const startedAt = Date.now()
          const myToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
          let handle: fs.FileHandle | null = null
          let myIno: number | bigint | null = null

          while (handle === null) {
            try {
              handle = await fs.open(lockPath, "wx")
            } catch (err) {
              if (!isErrorCode(err, "EEXIST")) throw err
              const reaped = await tryReapStaleLock(lockPath, options.staleLockMs)
              if (reaped) continue
              if (Date.now() - startedAt > options.lockTimeoutMs) {
                throw new Error(`Timed out waiting for session lock "${lockPath}"`)
              }
              await sleep(10)
            }
          }

          try {
            await handle.writeFile(
              JSON.stringify({ pid: process.pid, token: myToken, at: Date.now() }),
              "utf8"
            )
            await handle.sync()
            const st = await handle.stat()
            myIno = st.ino
            await handle.close()
            handle = null
            return await action()
          } finally {
            if (handle !== null) {
              await handle.close().catch(() => undefined)
            }
            // Verify lock ownership (inode + fencing token) before unlinking (S24)
            try {
              const curStat = await fs.stat(lockPath)
              const curRaw = await fs.readFile(lockPath, "utf8")
              const curParsed = JSON.parse(curRaw) as { readonly token?: unknown }
              if (
                (myIno === null || curStat.ino === myIno) &&
                curParsed.token === myToken
              ) {
                await fs.unlink(lockPath)
              }
            } catch {
              // Lock already gone or replaced by another owner
            }
          }
        },
        catch: (err) => err
      })
    )
  )
}

const bestEffortFsyncDir = async (dirPath: string): Promise<void> => {
  try {
    const dirHandle = await fs.open(dirPath, "r")
    try {
      await dirHandle.sync()
    } finally {
      await dirHandle.close()
    }
  } catch {
    // Directory fsync is unsupported on some filesystems/platforms
  }
}

/**
 * Creates a durable JSON-file-per-session `SessionStoreService` using case-safe base32
 * filenames, namespaced `.locks/` cross-process lockfiles with atomic per-inode stale-lock
 * recovery and ownership-verified release, generation-checked optimistic concurrency,
 * fsync'd `.tmp/` temp-file + atomic rename writes, and best-effort directory fsync.
 * Intended for Node.js and Bun host runtimes.
 */
export const makeJsonFileSessionStore = (
  directory: string,
  options: JsonFileSessionStoreOptions = {}
): SessionStoreService => {
  const resolvedDir = path.resolve(directory)
  const tmpDir = path.join(resolvedDir, ".tmp")
  const lockOptions = {
    lockTimeoutMs: options.lockTimeoutMs ?? 5_000,
    staleLockMs: options.staleLockMs ?? 15_000
  }

  const filePathFor = (validSessionId: string): string =>
    path.join(resolvedDir, `${encodeSessionFileKey(validSessionId)}.json`)

  const readRecordUnsafe = async (
    validSessionId: string
  ): Promise<PersistedSessionRecord | null> => {
    const filePath = filePathFor(validSessionId)
    let rawText: string
    try {
      rawText = await fs.readFile(filePath, "utf8")
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) return null
      throw new PersistenceError({
        sessionId: validSessionId,
        code: "StorageFailure",
        message: `Failed to read session file "${filePath}": ${String(error)}`
      })
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawText) as unknown
    } catch (error) {
      throw new PersistenceError({
        sessionId: validSessionId,
        code: "CorruptedData",
        message: `Session file "${filePath}" contains invalid JSON: ${String(error)}`
      })
    }

    const decoded = await Effect.runPromise(
      decodePersistedSessionRecord(validSessionId, parsed)
    )
    if (decoded.sessionId !== validSessionId) {
      throw new PersistenceError({
        sessionId: validSessionId,
        code: "CorruptedData",
        message: `Session file "${filePath}" belongs to "${decoded.sessionId}", not "${validSessionId}"`
      })
    }
    return decoded
  }

  const toPersistenceError = (
    sessionId: string,
    fallbackMessage: string,
    error: unknown
  ): PersistenceError => {
    if (error instanceof PersistenceError) return error
    if (
      typeof error === "object" &&
      error !== null &&
      "_tag" in error &&
      (error as { _tag?: unknown })._tag === "PersistenceError"
    ) {
      return error as PersistenceError
    }
    return new PersistenceError({
      sessionId,
      code: "StorageFailure",
      message: `${fallbackMessage}: ${String(error)}`
    })
  }

  return {
    load: (sessionId) =>
      validateSessionId(sessionId).pipe(
        Effect.flatMap((validId) =>
          Effect.tryPromise({
            try: () => readRecordUnsafe(validId),
            catch: (error) =>
              toPersistenceError(
                validId,
                `Failed to load session "${validId}"`,
                error
              )
          })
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

        const encodedKey = encodeSessionFileKey(validId)

        return yield* Effect.tryPromise({
          try: () =>
            withCrossProcessLock(resolvedDir, encodedKey, lockOptions, async () => {
              await fs.mkdir(tmpDir, { recursive: true })
              const existing = await readRecordUnsafe(validId)
              if (expectedRevision === null) {
                if (existing !== null) {
                  throw new PersistenceError({
                    sessionId: validId,
                    code: "VersionConflict",
                    message: `Session "${validId}" already exists at storageRevision ${existing.storageRevision}`
                  })
                }
              } else {
                if (existing === null) {
                  throw new PersistenceError({
                    sessionId: validId,
                    code: "NotFound",
                    message: `Session "${validId}" not found for expectedRevision ${expectedRevision}`
                  })
                }
                if (existing.storageRevision !== expectedRevision) {
                  throw new PersistenceError({
                    sessionId: validId,
                    code: "VersionConflict",
                    message: `Session "${validId}" storageRevision conflict: expected ${expectedRevision}, actual ${existing.storageRevision}`
                  })
                }
                if (
                  existing.generationId !== validated.generationId ||
                  (expectedGenerationId !== undefined &&
                    existing.generationId !== expectedGenerationId)
                ) {
                  throw new PersistenceError({
                    sessionId: validId,
                    code: "VersionConflict",
                    message: `Session "${validId}" generation conflict: handle targets a replaced session`
                  })
                }
              }

              const finalPath = filePathFor(validId)
              const tmpPath = path.join(
                tmpDir,
                `${encodedKey}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`
              )
              const serialized = JSON.stringify(validated, null, 2)

              const tmpHandle = await fs.open(tmpPath, "w")
              try {
                await tmpHandle.writeFile(serialized, "utf8")
                await tmpHandle.sync()
                await tmpHandle.close()
                await fs.rename(tmpPath, finalPath)
                await bestEffortFsyncDir(resolvedDir)
              } catch (err) {
                await tmpHandle.close().catch(() => undefined)
                await fs.unlink(tmpPath).catch(() => undefined)
                throw err
              }

              return validated
            }),
          catch: (error) =>
            toPersistenceError(
              validId,
              `Failed to atomically persist session "${validId}"`,
              error
            )
        })
      }),

    delete: (sessionId) =>
      validateSessionId(sessionId).pipe(
        Effect.flatMap((validId) => {
          const encodedKey = encodeSessionFileKey(validId)
          return Effect.tryPromise({
            try: () =>
              withCrossProcessLock(resolvedDir, encodedKey, lockOptions, async () => {
                try {
                  await fs.unlink(filePathFor(validId))
                  await bestEffortFsyncDir(resolvedDir)
                } catch (err) {
                  if (!isErrorCode(err, "ENOENT")) throw err
                }
              }),
            catch: (error) =>
              toPersistenceError(
                validId,
                `Failed to delete session "${validId}"`,
                error
              )
          })
        })
      ),

    list: () =>
      Effect.tryPromise({
        try: async () => {
          try {
            const entries = await fs.readdir(resolvedDir, { withFileTypes: true })
            const ids: string[] = []
            for (const entry of entries) {
              if (!entry.isFile() || !entry.name.endsWith(".json")) continue
              const decoded = decodeSessionFileKey(
                entry.name.slice(0, -".json".length)
              )
              if (decoded !== null) ids.push(decoded)
            }
            return ids.sort()
          } catch (err) {
            if (isErrorCode(err, "ENOENT")) return []
            throw err
          }
        },
        catch: (error) =>
          toPersistenceError(
            "*",
            `Failed to list sessions in "${resolvedDir}"`,
            error
          )
      })
  }
}

export const jsonFileSessionStoreLayer = (
  directory: string,
  options?: JsonFileSessionStoreOptions
): Layer.Layer<SessionStore> =>
  Layer.succeed(SessionStore, makeJsonFileSessionStore(directory, options))
