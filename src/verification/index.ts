import { Effect, Schema } from "effect"
import type { GameDefinition } from "../core/definition.js"
import {
  encodeSnapshot,
  legalActionsForPlayer,
  submitCommand,
  triggerDeadline,
  withdrawSubmission
} from "../core/kernel.js"
import {
  cloneStrictJson,
  type GameEvent,
  type Json,
  type Snapshot,
  type Viewer
} from "../core/types.js"
import {
  observeSnapshot,
  observingRandomPolicy,
  runBeliefRollouts,
  type BeliefSampler,
  type ObservingAgentPolicy
} from "../information/index.js"
import {
  ChanceService,
  createPrngState,
  forkPrng,
  type PrngState
} from "../probability/index.js"

// ---------------------------------------------------------------------------
// 1. Stable Acceptance Contracts & Non-Offsetting Scorecard (§1-§2)
// ---------------------------------------------------------------------------

export const AcceptanceDomainSchema = Schema.Literals(["vision", "web"])
export type AcceptanceDomain = typeof AcceptanceDomainSchema["Type"]

export const ContractStatusSchema = Schema.Literals([
  "unassessed",
  "implemented",
  "tested",
  "independently-verified"
])
export type ContractStatus = typeof ContractStatusSchema["Type"]

export interface AcceptanceContractSpec {
  readonly id: string
  readonly domain: AcceptanceDomain
  readonly critical: boolean
  readonly outcome: string
}

export const ACCEPTANCE_CONTRACTS: readonly AcceptanceContractSpec[] = [
  {
    id: "VISION-HEADLESS",
    domain: "vision",
    critical: true,
    outcome: "Complete games run without browser, network or database."
  },
  {
    id: "VISION-EFFECT",
    domain: "vision",
    critical: false,
    outcome: "Typed failures, explicit services and replaceable environments; pure hot paths remain possible."
  },
  {
    id: "VISION-DECISION",
    domain: "vision",
    critical: false,
    outcome: "Sequential, simultaneous, reactive and automated decisions share primitives rather than separate engines."
  },
  {
    id: "VISION-TYPES",
    domain: "vision",
    critical: false,
    outcome: "Idiomatic typed TypeScript authoring; no mandatory second DSL."
  },
  {
    id: "VISION-INSPECT",
    domain: "vision",
    critical: false,
    outcome: "External consumers discover actions, dependent selections, constraints and supported mechanics without reading implementation source."
  },
  {
    id: "VISION-DETERMINISM",
    domain: "vision",
    critical: true,
    outcome: "Identical rules, initial state and recorded inputs yield equivalent canonical state and events."
  },
  {
    id: "VISION-BRANCH",
    domain: "vision",
    critical: true,
    outcome: "Simulation and branching do not mutate the parent."
  },
  {
    id: "VISION-PRIVATE",
    domain: "vision",
    critical: true,
    outcome: "All player-facing operations respect information boundaries."
  },
  {
    id: "VISION-DURABLE",
    domain: "vision",
    critical: true,
    outcome: "Pending decisions, deadlines, continuations and chance state survive recovery."
  },
  {
    id: "VISION-COMPOSE",
    domain: "vision",
    critical: false,
    outcome: "Reusable mechanics work across games without core changes."
  },
  {
    id: "VISION-AGENTS",
    domain: "vision",
    critical: false,
    outcome: "Human, random, search and LLM policies use the same semantic interaction contract."
  },
  {
    id: "VISION-DOCS",
    domain: "vision",
    critical: false,
    outcome: "Independent authors can implement games using public documentation."
  },
  {
    id: "VISION-RULEBOOK",
    domain: "vision",
    critical: false,
    outcome: "Unfamiliar rulebook becomes a verified playable prototype without engine modifications."
  },
  {
    id: "WEB-TRANSPORT",
    domain: "web",
    critical: true,
    outcome: "Same UI works locally and remotely through one client contract."
  },
  {
    id: "WEB-LOBBY",
    domain: "web",
    critical: false,
    outcome: "A registered game gets standard lobby flows without bespoke lobby code."
  },
  {
    id: "WEB-INSPECTOR",
    domain: "web",
    critical: false,
    outcome: "Reference games playable in a generic inspector without game-specific UI."
  },
  {
    id: "WEB-RULES",
    domain: "web",
    critical: true,
    outcome: "UI consumes rule-derived constraints; server remains authoritative."
  },
  {
    id: "WEB-RECOVERY",
    domain: "web",
    critical: true,
    outcome: "Reconnecting restores the correct seat, observation and pending decisions."
  },
  {
    id: "WEB-SCENARIO",
    domain: "web",
    critical: false,
    outcome: "Developers can load reproducible situations directly."
  },
  {
    id: "WEB-RENDER",
    domain: "web",
    critical: false,
    outcome: "At least two rendering approaches consume the same protocol."
  },
  {
    id: "WEB-AUTHOR",
    domain: "web",
    critical: false,
    outcome: "Independent agent can build a custom UI using public docs."
  },
  {
    id: "WEB-PRIVATE",
    domain: "web",
    critical: true,
    outcome: "Browser never receives unauthorised state."
  }
] as const

export const ContractAssessmentInputSchema = Schema.Struct({
  id: Schema.String,
  status: ContractStatusSchema,
  passed: Schema.Boolean,
  rulesVersion: Schema.String,
  evidence: Schema.Array(Schema.String),
  limitations: Schema.optionalKey(Schema.Array(Schema.String))
})

export type ContractAssessmentInput = typeof ContractAssessmentInputSchema["Type"]

export const ContractScoreEntrySchema = Schema.Struct({
  id: Schema.String,
  domain: AcceptanceDomainSchema,
  critical: Schema.Boolean,
  outcome: Schema.String,
  status: ContractStatusSchema,
  passed: Schema.Boolean,
  rulesVersion: Schema.String,
  evidence: Schema.Array(Schema.String),
  limitations: Schema.Array(Schema.String)
})

export type ContractScoreEntry = typeof ContractScoreEntrySchema["Type"]

export const AcceptanceScorecardSchema = Schema.Struct({
  totalContracts: Schema.Int,
  passedContracts: Schema.Int,
  aggregateScore: Schema.Int,
  criticalFailures: Schema.Array(Schema.String),
  releaseReady: Schema.Boolean,
  entries: Schema.Array(ContractScoreEntrySchema)
})

export type AcceptanceScorecard = typeof AcceptanceScorecardSchema["Type"]

/**
 * Evaluates an acceptance scorecard against `ACCEPTANCE_CONTRACTS`.
 * Enforces the governance invariant: critical correctness and information-security
 * failures CANNOT be offset by aggregate scores.
 */
export const evaluateAcceptanceScorecard = (
  assessments: readonly ContractAssessmentInput[],
  options?: {
    readonly domains?: readonly AcceptanceDomain[]
  }
): AcceptanceScorecard => {
  const activeContracts = options?.domains
    ? ACCEPTANCE_CONTRACTS.filter((c) => options.domains!.includes(c.domain))
    : ACCEPTANCE_CONTRACTS

  const contractById = new Map<string, AcceptanceContractSpec>(
    ACCEPTANCE_CONTRACTS.map((c) => [c.id, c])
  )
  const seen = new Set<string>()
  const byId = new Map<string, ContractAssessmentInput>()

  for (const raw of assessments) {
    const item = Schema.decodeUnknownSync(ContractAssessmentInputSchema)(raw)
    if (!contractById.has(item.id)) {
      throw new Error(`Unknown acceptance contract ID "${item.id}"`)
    }
    if (seen.has(item.id)) {
      throw new Error(`Duplicate acceptance contract assessment for "${item.id}"`)
    }
    seen.add(item.id)
    byId.set(item.id, item)
  }

  const entries: ContractScoreEntry[] = []
  const criticalFailures: string[] = []
  let passedContracts = 0

  for (const spec of activeContracts) {
    const assessment = byId.get(spec.id)
    const status: ContractStatus = assessment?.status ?? "unassessed"
    const trimmedRulesVersion = assessment?.rulesVersion.trim() ?? ""
    const hasAssignedRulesVersion =
      trimmedRulesVersion.length > 0 && trimmedRulesVersion.toLowerCase() !== "unassigned"
    const cleanEvidence = (assessment?.evidence ?? []).map((e) => e.trim())
    const hasValidEvidence =
      cleanEvidence.length > 0 && cleanEvidence.every((e) => e.length > 0)
    const passed =
      assessment !== undefined &&
      assessment.passed &&
      (status === "tested" || status === "independently-verified") &&
      hasAssignedRulesVersion &&
      hasValidEvidence

    if (passed) {
      passedContracts++
    } else if (spec.critical) {
      criticalFailures.push(spec.id)
    }

    entries.push({
      id: spec.id,
      domain: spec.domain,
      critical: spec.critical,
      outcome: spec.outcome,
      status,
      passed,
      rulesVersion: hasAssignedRulesVersion ? trimmedRulesVersion : "unassigned",
      evidence: assessment ? [...assessment.evidence] : [],
      limitations: assessment?.limitations ? [...assessment.limitations] : []
    })
  }

  const totalContracts = entries.length
  const aggregateScore =
    totalContracts > 0 ? Math.round((passedContracts / totalContracts) * 100) : 0
  const releaseReady =
    totalContracts > 0 &&
    criticalFailures.length === 0 &&
    passedContracts === totalContracts

  return cloneStrictJson({
    totalContracts,
    passedContracts,
    aggregateScore,
    criticalFailures,
    releaseReady,
    entries
  } as unknown as Json) as unknown as AcceptanceScorecard
}

export const formatAcceptanceMarkdown = (scorecard: AcceptanceScorecard): string => {
  const lines: string[] = [
    "# Ludic Acceptance Contract Ledger",
    "",
    `- **Passed:** ${scorecard.passedContracts}/${scorecard.totalContracts} (${scorecard.aggregateScore}%)`,
    `- **Critical Failures:** ${scorecard.criticalFailures.length === 0 ? "None" : scorecard.criticalFailures.join(", ")}`,
    `- **Release Ready:** ${scorecard.releaseReady ? "YES" : "NO"}`,
    "",
    "| ID | Domain | Critical | Status | Passed | Rules Version | Evidence | Limitations |",
    "|---|---|---|---|---|---|---|---|"
  ]
  for (const e of scorecard.entries) {
    lines.push(
      `| \`${e.id}\` | ${e.domain} | ${e.critical ? "Yes" : "No"} | \`${e.status}\` | ${e.passed ? "PASS" : "FAIL"} | \`${e.rulesVersion}\` | ${e.evidence.join("; ") || "—"} | ${e.limitations.join("; ") || "—"} |`
    )
  }
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// 2. Canonical Comparison & Seeded Property Runner with Shrinking (§4)
// ---------------------------------------------------------------------------

const TYPED_ARRAY_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  "length"
)?.get

/**
 * Lossless, deterministic canonical stringifier for JSON and common JS value types
 * (`Date`, `BigInt`, `RegExp`, `Map`, `Set`, typed arrays). Preserves every own enumerable
 * key (including `"__proto__"`) and throws explicitly on unsupported values rather than
 * silently collapsing them to `{}`.
 */
export const canonicalJsonString = (value: unknown): string => {
  const seen = new Set<object>()
  const isIndexKey = (k: string, length: number): boolean => {
    if (length <= 0) return false
    const idx = Number(k)
    return Number.isInteger(idx) && idx >= 0 && idx < length && String(idx) === k
  }
  const serializeOwnEntries = (obj: object, excludeKey?: (k: string) => boolean): string[] => {
    const rec = obj as Record<string | symbol, unknown>
    const strKeys = Object.keys(obj)
      .filter((k) => !excludeKey || !excludeKey(k))
      .sort()
    const entries = strKeys.map((k) => `${JSON.stringify(k)}:${serialize(rec[k])}`)
    const symEntries = Object.getOwnPropertySymbols(obj)
      .filter((sym) => Object.prototype.propertyIsEnumerable.call(obj, sym))
      .map((sym) => {
        const globalKey = Symbol.keyFor(sym)
        if (globalKey === undefined) {
          throw new Error(
            `canonicalJsonString: unsupported non-registered symbol key (${String(sym)})`
          )
        }
        return `sym.for(${JSON.stringify(globalKey)}):${serialize(rec[sym])}`
      })
      .sort()
    return [...entries, ...symEntries]
  }
  const serializeExtraProps = (obj: object, excludeKey?: (k: string) => boolean): string => {
    const entries = serializeOwnEntries(obj, excludeKey)
    if (entries.length === 0) return ""
    return `,props:{${entries.join(",")}}`
  }
  const serialize = (v: unknown): string => {
    if (v === undefined) return "undefined"
    if (v === null) return "null"
    if (typeof v === "boolean" || typeof v === "string") return JSON.stringify(v)
    if (typeof v === "number") {
      if (!Number.isFinite(v)) {
        throw new Error(`canonicalJsonString: non-finite number ${String(v)} is not lossless JSON`)
      }
      return JSON.stringify(v)
    }
    if (typeof v === "bigint") {
      return `bigint(${JSON.stringify(v.toString())})`
    }
    if (typeof v === "symbol") {
      const globalKey = Symbol.keyFor(v)
      if (globalKey === undefined) {
        throw new Error(`canonicalJsonString: unsupported non-registered symbol (${String(v)})`)
      }
      return `symbol.for(${JSON.stringify(globalKey)})`
    }
    if (typeof v !== "object") {
      throw new Error(`canonicalJsonString: unsupported value of type "${typeof v}"`)
    }
    if (seen.has(v)) {
      throw new Error("canonicalJsonString: circular object reference")
    }
    seen.add(v)
    try {
      const brand = Object.prototype.toString.call(v)
      if (v instanceof Date || brand === "[object Date]") {
        const ms = Date.prototype.getTime.call(v)
        const iso = Number.isNaN(ms) ? "Invalid Date" : Date.prototype.toISOString.call(v)
        return `date(${JSON.stringify(iso)}${serializeExtraProps(v)})`
      }
      if (v instanceof RegExp || brand === "[object RegExp]") {
        const re = v as RegExp
        return `regexp(${JSON.stringify(re.source)},${JSON.stringify(re.flags)}${serializeExtraProps(v)})`
      }
      if (ArrayBuffer.isView(v)) {
        const bytes = Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))
        const isDataView = brand === "[object DataView]" || v instanceof DataView
        let viewLen = 0
        if (!isDataView && TYPED_ARRAY_LENGTH_GETTER !== undefined) {
          try {
            const len = TYPED_ARRAY_LENGTH_GETTER.call(v)
            if (typeof len === "number" && Number.isInteger(len) && len >= 0) {
              viewLen = len
            }
          } catch {
            viewLen = 0
          }
        }
        const extra = serializeExtraProps(v, isDataView ? undefined : (k) => isIndexKey(k, viewLen))
        return `typed(${JSON.stringify(brand)},[${bytes.join(",")}]${extra})`
      }
      if (v instanceof Map || brand === "[object Map]") {
        const entries = Array.from(Map.prototype.entries.call(v) as Iterable<[unknown, unknown]>)
          .map(([mk, mv]) => `[${serialize(mk)},${serialize(mv)}]`)
          .sort()
        return `map([${entries.join(",")}]${serializeExtraProps(v)})`
      }
      if (v instanceof Set || brand === "[object Set]") {
        const items = Array.from(Set.prototype.values.call(v) as Iterable<unknown>)
          .map((sv) => serialize(sv))
          .sort()
        return `set([${items.join(",")}]${serializeExtraProps(v)})`
      }
      if (Array.isArray(v)) {
        const items = v.map((item) => serialize(item)).join(",")
        const extra = serializeExtraProps(v, (k) => isIndexKey(k, v.length))
        return extra === "" ? `[${items}]` : `array([${items}]${extra})`
      }
      const proto = Object.getPrototypeOf(v)
      if (proto !== Object.prototype && proto !== null) {
        const maybeToJson = (v as { readonly toJSON?: unknown }).toJSON
        if (typeof maybeToJson === "function") {
          const jsonVal = maybeToJson.call(v)
          const extra = serializeExtraProps(v, (k) => k === "toJSON")
          return `tojson(${JSON.stringify(v.constructor?.name ?? "Object")},${serialize(jsonVal)}${extra})`
        }
        throw new Error(
          `canonicalJsonString: unsupported non-plain object instance (${(v as { constructor?: { name?: string } }).constructor?.name ?? "Object"})`
        )
      }
      return `{${serializeOwnEntries(v).join(",")}}`
    } finally {
      seen.delete(v)
    }
  }
  return serialize(value)
}

export interface PropertyCheckSpec<A> {
  readonly name: string
  readonly seed?: number
  readonly iterations?: number
  readonly maxShrinkSteps?: number
  readonly generate: (prng: PrngState) => A
  readonly shrink?: (value: A) => readonly A[]
  readonly check: (value: A) => Effect.Effect<void, unknown> | Promise<void> | void
}

export interface PropertyCheckResult<A> {
  readonly name: string
  readonly passed: boolean
  readonly seed: number
  readonly iterationsRun: number
  readonly counterexample?: A
  readonly shrunkCounterexample?: A
  readonly shrinkSteps: number
  readonly error?: string
}

const runSingleCheck = async <A>(
  check: PropertyCheckSpec<A>["check"],
  value: A
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> => {
  try {
    const out = check(value)
    if (Effect.isEffect(out)) {
      await Effect.runPromise(out as Effect.Effect<void, unknown>)
    } else if (out !== undefined) {
      await out
    }
    return { ok: true }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

/**
 * Pure, deterministic, seeded property-based test runner with greedy counterexample shrinking.
 * Identical across Bun and Node.js ESM with zero external runtime dependencies.
 */
export const runPropertyCheck = <A>(
  spec: PropertyCheckSpec<A>
): Effect.Effect<PropertyCheckResult<A>> =>
  Effect.promise(async () => {
    const seed =
      spec.seed !== undefined && Number.isSafeInteger(spec.seed) ? spec.seed : 2026
    const iterations =
      spec.iterations !== undefined &&
      Number.isSafeInteger(spec.iterations) &&
      spec.iterations >= 1
        ? spec.iterations
        : 50
    const maxShrinkSteps =
      spec.maxShrinkSteps !== undefined &&
      Number.isSafeInteger(spec.maxShrinkSteps) &&
      spec.maxShrinkSteps >= 0
        ? spec.maxShrinkSteps
        : 40

    const rootPrng = createPrngState(seed)

    for (let i = 0; i < iterations; i++) {
      const iterPrng = forkPrng(rootPrng, i + 1)
      const value = spec.generate(iterPrng)
      const outcome = await runSingleCheck(spec.check, value)
      if (!outcome.ok) {
        let shrunk = value
        let lastError = outcome.error
        let shrinkSteps = 0

        if (spec.shrink) {
          while (shrinkSteps < maxShrinkSteps) {
            const candidates = spec.shrink(shrunk)
            let improved = false
            for (const cand of candidates) {
              const candRes = await runSingleCheck(spec.check, cand)
              if (!candRes.ok) {
                shrunk = cand
                lastError = candRes.error
                shrinkSteps++
                improved = true
                break
              }
            }
            if (!improved) break
          }
        }

        return {
          name: spec.name,
          passed: false,
          seed,
          iterationsRun: i + 1,
          counterexample: value,
          shrunkCounterexample: shrunk,
          shrinkSteps,
          error: lastError
        }
      }
    }

    return {
      name: spec.name,
      passed: true,
      seed,
      iterationsRun: iterations,
      shrinkSteps: 0
    }
  })

// ---------------------------------------------------------------------------
// 3. Exhaustive Finite State-Space Explorer & Independent Oracles (§4)
// ---------------------------------------------------------------------------

export interface ExhaustiveExplorationReport {
  readonly reachableStates: number
  readonly terminalStates: number
  readonly nonTerminalStates: number
  readonly winsByPlayer: Readonly<Record<string, number>>
  readonly draws: number
  readonly transitionsChecked: number
  readonly truncated: boolean
  readonly truncatedActionDiscovery: boolean
  readonly allTerminalStatesHaveOutcome: boolean
}

/**
 * Exhaustively explores all reachable states of a finite deterministic game (single-player,
 * alternating, simultaneous, or multi-window) from an initial snapshot using BFS, deduplicating
 * by canonical world, continuation frames, and pending window submission state.
 */
export const exploreFiniteGameGraph = <S>(
  game: GameDefinition<S, any>,
  initialSnapshot: Snapshot<S>,
  options?: {
    readonly maxStates?: number
    readonly stateKey?: (snapshot: Snapshot<S>) => string
    readonly onTransition?: (input: {
      readonly from: Snapshot<S>
      readonly windowId: string
      readonly playerId: string
      readonly actionId: string
      readonly payload: Json
      readonly to: Snapshot<S>
    }) => void
  }
): Effect.Effect<ExhaustiveExplorationReport, unknown> =>
  Effect.gen(function* () {
    const maxStates =
      options?.maxStates !== undefined &&
      Number.isSafeInteger(options.maxStates) &&
      options.maxStates >= 1
        ? options.maxStates
        : 20_000

    const defaultStateKey = (snap: Snapshot<S>): Effect.Effect<string, unknown> =>
      encodeSnapshot(game, snap).pipe(
        Effect.map((enc) => {
          const obj = enc as Record<string, unknown>
          return canonicalJsonString({
            status: obj["status"],
            world: obj["world"],
            frames: obj["frames"],
            pending: snap.pending.map((w) => ({
              specId: w.specId,
              mode: w.mode,
              participants: w.participants,
              parallelBranchId: w.parallelBranchId ?? null,
              nextSubmissionOrder: w.nextSubmissionOrder ?? null,
              deadlineAtMs: w.deadlineAtMs ?? null,
              submissions: w.submissions
                ? Object.fromEntries(
                    Object.entries(w.submissions)
                      .sort(([a], [b]) => a.localeCompare(b))
                      .map(([pid, sub]) => [
                        pid,
                        {
                          actionId: sub.actionId,
                          payload: sub.payload,
                          order: sub.order
                        }
                      ])
                  )
                : {}
            }))
          })
        })
      )

    const getKey = (snap: Snapshot<S>): Effect.Effect<string, unknown> =>
      options?.stateKey ? Effect.succeed(options.stateKey(snap)) : defaultStateKey(snap)

    const visited = new Set<string>()
    const queue: Snapshot<S>[] = []

    const initKey = yield* getKey(initialSnapshot)
    visited.add(initKey)
    queue.push(initialSnapshot)

    let terminalStates = 0
    let nonTerminalStates = 0
    let draws = 0
    let transitionsChecked = 0
    let truncated = false
    let truncatedActionDiscovery = false
    let allTerminalStatesHaveOutcome = true
    const winsByPlayer: Record<string, number> = Object.create(null)

    const enqueueIfNew = (nextSnap: Snapshot<S>) =>
      Effect.gen(function* () {
        const nextKey = yield* getKey(nextSnap)
        if (!visited.has(nextKey)) {
          if (visited.size >= maxStates) {
            truncated = true
            return
          }
          visited.add(nextKey)
          queue.push(nextSnap)
        }
      })

    let head = 0
    while (head < queue.length) {
      const snap = queue[head++]!
      if (snap.status === "finished") {
        terminalStates++
        if (!game.getOutcome) {
          allTerminalStatesHaveOutcome = false
        } else {
          const outcome = game.getOutcome(snap.world)
          if (outcome.isDraw) {
            draws++
          } else if (outcome.winner !== null) {
            winsByPlayer[outcome.winner] = (winsByPlayer[outcome.winner] ?? 0) + 1
          } else {
            allTerminalStatesHaveOutcome = false
          }
        }
        continue
      }

      nonTerminalStates++
      for (const win of snap.pending) {
        // 1. Explore all legal action submissions across eligible participants
        for (const playerId of win.participants) {
          if (
            win.revisionPolicy === "locked" &&
            win.submissions !== undefined &&
            Object.hasOwn(win.submissions, playerId)
          ) {
            continue
          }

          const groups = legalActionsForPlayer(game, snap, playerId).filter(
            (g) => g.windowId === win.windowId
          )

          for (const group of groups) {
            if (group.truncated) {
              truncatedActionDiscovery = true
            }
            for (const p of group.payloads) {
              transitionsChecked++
              const next = yield* submitCommand(game, snap, {
                id: `bfs-${transitionsChecked}`,
                windowId: win.windowId,
                playerId,
                actionId: group.actionId,
                payload: p.payload
              }).pipe(Effect.provide(ChanceService.seeded))

              if (options?.onTransition) {
                options.onTransition({
                  from: snap,
                  windowId: win.windowId,
                  playerId,
                  actionId: group.actionId,
                  payload: p.payload,
                  to: next.snapshot
                })
              }

              yield* enqueueIfNew(next.snapshot)
            }
          }
        }

        // 2. Explore withdrawals when the window allows withdrawable revisions
        if (win.revisionPolicy === "withdrawable" && win.submissions !== undefined) {
          for (const submittedPid of Object.keys(win.submissions)) {
            transitionsChecked++
            const next = yield* withdrawSubmission(game, snap, {
              id: `bfs-wd-${transitionsChecked}`,
              windowId: win.windowId,
              playerId: submittedPid
            }).pipe(Effect.provide(ChanceService.seeded))
            yield* enqueueIfNew(next.snapshot)
          }
        }

        // 3. Explore authoritative deadline expiration when the window defines deadlineAtMs
        if (win.deadlineAtMs !== undefined && win.deadlineAtMs !== null) {
          transitionsChecked++
          const next = yield* triggerDeadline(game, snap, {
            id: `bfs-dl-${transitionsChecked}`,
            windowId: win.windowId,
            observedAtMs: win.deadlineAtMs
          }).pipe(Effect.provide(ChanceService.seeded))
          yield* enqueueIfNew(next.snapshot)
        }
      }
    }

    return {
      reachableStates: visited.size,
      terminalStates,
      nonTerminalStates,
      winsByPlayer,
      draws,
      transitionsChecked,
      truncated,
      truncatedActionDiscovery,
      allTerminalStatesHaveOutcome
    }
  })

/**
 * Independent board-only Tic-Tac-Toe minimax oracle (zero Ludic engine calls).
 * Accepts either a flat 9-cell board or a 3x3 board.
 * Returns +1 if X forces a win, -1 if O forces a win, 0 for optimal draw.
 */
export const solveTicTacToeMinimax = (
  board:
    | readonly ("X" | "O" | null)[]
    | readonly (readonly ("X" | "O" | null)[])[],
  turn: "X" | "O"
): -1 | 0 | 1 => {
  const flat: readonly ("X" | "O" | null)[] =
    board.length === 9 && !Array.isArray(board[0])
      ? (board as readonly ("X" | "O" | null)[])
      : (board as readonly (readonly ("X" | "O" | null)[])[]).flat()

  if (flat.length !== 9) {
    throw new Error(`solveTicTacToeMinimax requires 9 cells, got ${flat.length}`)
  }

  const lines: readonly (readonly [number, number, number])[] = [
    [0, 1, 2],
    [3, 4, 5],
    [6, 7, 8],
    [0, 3, 6],
    [1, 4, 7],
    [2, 5, 8],
    [0, 4, 8],
    [2, 4, 6]
  ]
  const memo = new Map<string, -1 | 0 | 1>()

  const checkWinner = (b: readonly ("X" | "O" | null)[]): "X" | "O" | null => {
    for (const [a, c, d] of lines) {
      if (b[a] && b[a] === b[c] && b[c] === b[d]) return b[a]!
    }
    return null
  }

  const solve = (b: readonly ("X" | "O" | null)[], player: "X" | "O"): -1 | 0 | 1 => {
    const key = `${player}:${b.map((c) => c ?? ".").join("")}`
    const cached = memo.get(key)
    if (cached !== undefined) return cached

    const w = checkWinner(b)
    if (w === "X") return 1
    if (w === "O") return -1

    let hasEmpty = false
    let best: -1 | 0 | 1 = player === "X" ? -1 : 1
    for (let i = 0; i < 9; i++) {
      if (b[i] !== null) continue
      hasEmpty = true
      const next = b.map((cell, idx) => (idx === i ? player : cell))
      const val = solve(next, player === "X" ? "O" : "X")
      if (player === "X" && val > best) best = val
      if (player === "O" && val < best) best = val
    }

    const result: -1 | 0 | 1 = hasEmpty ? best : 0
    memo.set(key, result)
    return result
  }

  return solve(flat, turn)
}

/**
 * Independent brute-force second-price (Vickrey) auction oracle for differential testing.
 * Matches standard reserve-floor and distinct-opponent runner-up payment semantics.
 */
export const independentVickreyOracle = (
  bids: readonly { readonly playerId: string; readonly amount: number; readonly order: number }[],
  reservePrice?: number,
  minimumBid = 1,
  secondPriceFloor?: number
): { readonly winner: string | null; readonly payment: number } => {
  const effectiveReserve = reservePrice ?? minimumBid
  const effectiveFloor = Math.max(effectiveReserve, secondPriceFloor ?? effectiveReserve)
  const qualifying = bids
    .filter((b) => Number.isFinite(b.amount) && b.amount >= minimumBid)
    .sort((a, b) => (b.amount !== a.amount ? b.amount - a.amount : a.order - b.order))
  if (qualifying.length === 0) return { winner: null, payment: 0 }
  const top = qualifying[0]!
  if (top.amount < effectiveFloor) return { winner: null, payment: 0 }
  const otherBidderTop = qualifying.find((b) => b.playerId !== top.playerId)
  const payment = otherBidderTop
    ? Math.max(effectiveFloor, otherBidderTop.amount)
    : effectiveFloor
  return { winner: top.playerId, payment }
}

export interface CallMarketMerchantDelta {
  readonly boughtQty: number
  readonly soldQty: number
  readonly goldDelta: number
  readonly spiceDelta: number
}

const MAX_ORACLE_ORDER_QTY = 10_000

/**
 * Independent brute-force uniform call-market clearing oracle for differential testing.
 * Computes clearing volume, uniform midpoint price, and per-merchant fills & settlement deltas
 * under price-time priority. Validates bounded non-negative integer quantities and uses
 * null-prototype accumulators so arbitrary merchant IDs (including `"__proto__"`) are preserved.
 */
export const independentCallMarketOracle = (
  orders: readonly {
    readonly playerId: string
    readonly side: "buy" | "sell" | "hold"
    readonly limitPrice: number
    readonly quantity: number
    readonly order: number
  }[]
): {
  readonly clearedVolume: number
  readonly clearingPrice: number | null
  readonly fillsByMerchant: Readonly<Record<string, CallMarketMerchantDelta>>
} => {
  const buyUnits: { readonly playerId: string; readonly price: number; readonly order: number }[] =
    []
  const sellUnits: { readonly playerId: string; readonly price: number; readonly order: number }[] =
    []
  const deltas: Record<
    string,
    { boughtQty: number; soldQty: number; goldDelta: bigint; spiceDelta: number }
  > = Object.create(null)

  for (const o of orders) {
    if (
      typeof o.quantity !== "number" ||
      !Number.isSafeInteger(o.quantity) ||
      o.quantity < 0 ||
      o.quantity > MAX_ORACLE_ORDER_QTY
    ) {
      throw new Error(
        `independentCallMarketOracle: invalid order quantity ${String(o.quantity)} for "${o.playerId}" (must be an integer in 0..${MAX_ORACLE_ORDER_QTY})`
      )
    }
    if (
      typeof o.limitPrice !== "number" ||
      !Number.isSafeInteger(o.limitPrice) ||
      o.limitPrice < 0
    ) {
      throw new Error(
        `independentCallMarketOracle: invalid limitPrice ${String(o.limitPrice)} for "${o.playerId}" (must be a non-negative safe integer)`
      )
    }
    if (typeof o.order !== "number" || !Number.isFinite(o.order)) {
      throw new Error(
        `independentCallMarketOracle: invalid order sequence ${String(o.order)} for "${o.playerId}"`
      )
    }
    if (!Object.hasOwn(deltas, o.playerId)) {
      deltas[o.playerId] = { boughtQty: 0, soldQty: 0, goldDelta: 0n, spiceDelta: 0 }
    }
    if (o.side === "buy") {
      for (let q = 0; q < o.quantity; q++) {
        buyUnits.push({ playerId: o.playerId, price: o.limitPrice, order: o.order })
      }
    } else if (o.side === "sell") {
      for (let q = 0; q < o.quantity; q++) {
        sellUnits.push({ playerId: o.playerId, price: o.limitPrice, order: o.order })
      }
    }
  }
  buyUnits.sort((a, b) => (b.price !== a.price ? b.price - a.price : a.order - b.order))
  sellUnits.sort((a, b) => (a.price !== b.price ? a.price - b.price : a.order - b.order))

  const finalizeDeltas = (): Record<string, CallMarketMerchantDelta> => {
    const minSafe = BigInt(Number.MIN_SAFE_INTEGER)
    const maxSafe = BigInt(Number.MAX_SAFE_INTEGER)
    const fillsByMerchant: Record<string, CallMarketMerchantDelta> = Object.create(null)
    for (const playerId of Object.keys(deltas)) {
      const d = deltas[playerId]!
      if (d.goldDelta < minSafe || d.goldDelta > maxSafe) {
        throw new Error(
          `independentCallMarketOracle: settlement goldDelta ${d.goldDelta.toString()} for "${playerId}" exceeded safe integer range`
        )
      }
      fillsByMerchant[playerId] = {
        boughtQty: d.boughtQty,
        soldQty: d.soldQty,
        goldDelta: Number(d.goldDelta),
        spiceDelta: d.spiceDelta
      }
    }
    return fillsByMerchant
  }

  let k = 0
  const maxPairs = Math.min(buyUnits.length, sellUnits.length)
  while (k < maxPairs && buyUnits[k]!.price >= sellUnits[k]!.price) {
    k++
  }
  if (k === 0) {
    return { clearedVolume: 0, clearingPrice: null, fillsByMerchant: finalizeDeltas() }
  }
  const marginalBid = buyUnits[k - 1]!.price
  const marginalAsk = sellUnits[k - 1]!.price
  // Overflow-safe midpoint computation: ask + floor((bid - ask) / 2)
  const clearingPrice = marginalAsk + Math.floor((marginalBid - marginalAsk) / 2)
  if (!Number.isSafeInteger(clearingPrice)) {
    throw new Error(`independentCallMarketOracle: clearingPrice ${String(clearingPrice)} exceeds safe integer range`)
  }
  const clearingPriceBig = BigInt(clearingPrice)
  for (let i = 0; i < k; i++) {
    const buyer = deltas[buyUnits[i]!.playerId]!
    const seller = deltas[sellUnits[i]!.playerId]!
    buyer.boughtQty += 1
    buyer.goldDelta -= clearingPriceBig
    buyer.spiceDelta += 1
    seller.soldQty += 1
    seller.goldDelta += clearingPriceBig
    seller.spiceDelta -= 1
  }
  return { clearedVolume: k, clearingPrice, fillsByMerchant: finalizeDeltas() }
}

// ---------------------------------------------------------------------------
// 4. Observational Equivalence Privacy Audit (§5)
// ---------------------------------------------------------------------------

export interface ObservationalEquivalenceResult {
  readonly observationsMatch: boolean
  readonly legalActionsMatch: boolean
  /** `null` when no BeliefSampler was supplied (rollout equivalence unassessed). */
  readonly beliefRolloutsMatch: boolean | null
  readonly details: string
}

/**
 * Verifies that two authoritative snapshots differing ONLY in hidden state unavailable to `viewer`
 * produce identical observations, legal actions, and (when a BeliefSampler is provided) bit-for-bit
 * identical seeded belief rollouts.
 */
export const auditObservationalEquivalence = <S, Obs>(
  game: GameDefinition<S, Obs>,
  input: {
    readonly snapshotA: Snapshot<S>
    readonly eventsA?: readonly GameEvent[]
    readonly snapshotB: Snapshot<S>
    readonly eventsB?: readonly GameEvent[]
    readonly viewer: Viewer
    readonly belief?: BeliefSampler<S, Obs>
    readonly observingPolicy?: ObservingAgentPolicy<Obs>
    readonly evaluate?: (snapshot: Snapshot<S>, playerId: string) => number
    readonly rolloutSamples?: number
    readonly baseSeed?: number
    /** Optional comparator for typed non-JSON observations. */
    readonly compareObservations?: (obsA: Obs, obsB: Obs) => boolean
  }
): Effect.Effect<ObservationalEquivalenceResult, unknown> =>
  Effect.gen(function* () {
    const obsA = observeSnapshot(game, input.snapshotA, input.viewer, input.eventsA ?? [])
    const obsB = observeSnapshot(game, input.snapshotB, input.viewer, input.eventsB ?? [])

    const { observation: payloadA, ...envelopeA } = obsA
    const { observation: payloadB, ...envelopeB } = obsB

    const envelopesMatch = yield* Effect.try({
      try: () => canonicalJsonString(envelopeA) === canonicalJsonString(envelopeB),
      catch: (e) => e
    })
    const payloadsMatch = input.compareObservations
      ? input.compareObservations(payloadA, payloadB)
      : yield* Effect.try({
          try: () => canonicalJsonString(payloadA) === canonicalJsonString(payloadB),
          catch: (e) => e
        })
    const observationsMatch = envelopesMatch && payloadsMatch
    const legalActionsMatch = yield* Effect.try({
      try: () => canonicalJsonString(obsA.legalActions) === canonicalJsonString(obsB.legalActions),
      catch: (e) => e
    })

    let beliefRolloutsMatch: boolean | null = null
    if (input.belief) {
      const samples = input.rolloutSamples ?? 6
      if (typeof samples !== "number" || !Number.isSafeInteger(samples) || samples < 1) {
        return yield* Effect.fail(
          new Error(`auditObservationalEquivalence requires positive safe integer rolloutSamples, got ${String(samples)}`)
        )
      }
      const baseSeed = input.baseSeed ?? 1337
      if (typeof baseSeed !== "number" || !Number.isSafeInteger(baseSeed)) {
        return yield* Effect.fail(
          new Error(`auditObservationalEquivalence requires safe integer baseSeed, got ${String(baseSeed)}`)
        )
      }
      const evalFn = input.evaluate ?? (() => 0)
      const policy = input.observingPolicy ?? observingRandomPolicy<Obs>()
      const rA = yield* runBeliefRollouts(game, obsA, {
        belief: input.belief,
        policy,
        evaluate: evalFn,
        samples,
        baseSeed
      })
      const rB = yield* runBeliefRollouts(game, obsB, {
        belief: input.belief,
        policy,
        evaluate: evalFn,
        samples,
        baseSeed
      })
      beliefRolloutsMatch = canonicalJsonString(rA) === canonicalJsonString(rB)
    }

    const ok = observationsMatch && legalActionsMatch && beliefRolloutsMatch !== false
    return {
      observationsMatch,
      legalActionsMatch,
      beliefRolloutsMatch,
      details: ok
        ? beliefRolloutsMatch === null
          ? "Observations and legal actions match (belief rollouts unassessed — no BeliefSampler provided)"
          : "Observations, legal actions, and belief rollouts are strictly indistinguishable across hidden-state variants"
        : `Privacy divergence: observationsMatch=${observationsMatch}, legalActionsMatch=${legalActionsMatch}, beliefRolloutsMatch=${String(beliefRolloutsMatch)}`
    }
  })

// ---------------------------------------------------------------------------
// 5. Domain-Specific Mutation Verification Runner (§5)
// ---------------------------------------------------------------------------

export interface DomainMutantSpec {
  readonly id: string
  readonly description: string
  readonly targetInvariant: string
  /**
   * Optional baseline check verifying the unmutated production target PASSES (`true`)
   * the exact same invariant check before evaluating the mutant (prevents vacuous kills).
   */
  readonly verifyBaseline?: () => Effect.Effect<boolean, unknown> | Promise<boolean> | boolean
  /**
   * Executes the conformance/invariant check against the mutated implementation.
   * MUST return `false` when the invariant catches (kills) the mutant, and `true` if the
   * mutant survived. Unexpected exceptions are reported as `"error"`, NOT `"killed"`.
   */
  readonly runSuiteAgainstMutant: () => Effect.Effect<boolean, unknown> | Promise<boolean> | boolean
}

export type MutantOutcomeStatus = "killed" | "survived" | "error"

export interface MutationRunReport {
  readonly allKilled: boolean
  readonly killedCount: number
  readonly survivedCount: number
  readonly errorCount: number
  readonly totalCount: number
  readonly survivingMutantIds: readonly string[]
  readonly errorMutantIds: readonly string[]
  readonly results: readonly {
    readonly id: string
    readonly description: string
    readonly targetInvariant: string
    readonly status: MutantOutcomeStatus
    readonly killed: boolean
    readonly error?: string
  }[]
}

const evalBoolCheck = async (
  fn: () => Effect.Effect<boolean, unknown> | Promise<boolean> | boolean
): Promise<boolean> => {
  const raw = fn()
  if (Effect.isEffect(raw)) {
    return await Effect.runPromise(raw as Effect.Effect<boolean, unknown>)
  }
  return await raw
}

export const runMutationChecks = (
  mutants: readonly DomainMutantSpec[]
): Effect.Effect<MutationRunReport> =>
  Effect.promise(async () => {
    const results: {
      readonly id: string
      readonly description: string
      readonly targetInvariant: string
      readonly status: MutantOutcomeStatus
      readonly killed: boolean
      readonly error?: string
    }[] = []
    const survivingMutantIds: string[] = []
    const errorMutantIds: string[] = []

    for (const m of mutants) {
      if (m.verifyBaseline) {
        let baselineOk = false
        try {
          baselineOk = await evalBoolCheck(m.verifyBaseline)
        } catch (err) {
          errorMutantIds.push(m.id)
          results.push({
            id: m.id,
            description: m.description,
            targetInvariant: m.targetInvariant,
            status: "error",
            killed: false,
            error: `Baseline check threw: ${err instanceof Error ? err.message : String(err)}`
          })
          continue
        }
        if (!baselineOk) {
          errorMutantIds.push(m.id)
          results.push({
            id: m.id,
            description: m.description,
            targetInvariant: m.targetInvariant,
            status: "error",
            killed: false,
            error: "Baseline check returned false; mutation check is vacuous"
          })
          continue
        }
      }

      try {
        const survived = await evalBoolCheck(m.runSuiteAgainstMutant)
        if (survived) {
          survivingMutantIds.push(m.id)
          results.push({
            id: m.id,
            description: m.description,
            targetInvariant: m.targetInvariant,
            status: "survived",
            killed: false
          })
        } else {
          results.push({
            id: m.id,
            description: m.description,
            targetInvariant: m.targetInvariant,
            status: "killed",
            killed: true
          })
        }
      } catch (err) {
        errorMutantIds.push(m.id)
        results.push({
          id: m.id,
          description: m.description,
          targetInvariant: m.targetInvariant,
          status: "error",
          killed: false,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }

    const killedCount = results.filter((r) => r.status === "killed").length
    const survivedCount = survivingMutantIds.length
    const errorCount = errorMutantIds.length

    return {
      allKilled:
        results.length > 0 && survivedCount === 0 && errorCount === 0,
      killedCount,
      survivedCount,
      errorCount,
      totalCount: results.length,
      survivingMutantIds,
      errorMutantIds,
      results
    }
  })
