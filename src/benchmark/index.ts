import { Effect, Schema } from "effect"
import { createAgentToolbox } from "../agents/index.js"
import type { GameDefinition } from "../core/definition.js"
import {
  deserializeSnapshot,
  encodeSnapshot,
  legalActionsForPlayer,
  replayGame,
  serializeSnapshot,
  submitCommand,
  triggerDeadline
} from "../core/kernel.js"
import { createSession } from "../core/session.js"
import { Viewer, type Json, type Snapshot } from "../core/types.js"
import { createInspectorSession } from "../devtools/index.js"
import {
  observeSnapshot,
  observingRandomPolicy,
  runBeliefRollouts,
  toSimulationPolicy
} from "../information/index.js"
import { decodeGameIR, extractGameIR, projectGameDsl } from "../ir/index.js"
import { ChanceService, createPrngState, forkPrng } from "../probability/index.js"
import { randomPolicy, type AgentPolicy } from "../simulation/index.js"

// ---------------------------------------------------------------------------
// Rulebook Specification & Conformance Fixture Types (Manifesto §11, §15)
// ---------------------------------------------------------------------------

export interface RuleRequirement {
  readonly id: string
  readonly document: string
  readonly section: string
  readonly description: string
  readonly required?: boolean
}

export interface AmbiguityRecord {
  readonly id: string
  readonly section: string
  readonly question: string
  readonly assumption: string
}

export interface ConformanceFixture<S, Obs = S> {
  readonly id: string
  readonly description: string
  readonly requirementIds?: readonly string[]
  readonly run: (
    game: GameDefinition<S, Obs>
  ) => Effect.Effect<void, unknown> | Promise<void> | void
}

export interface RulebookSpec<S, Obs = S> {
  readonly id: string
  readonly title: string
  readonly summary: string
  readonly requirements: readonly RuleRequirement[]
  readonly ambiguities?: readonly AmbiguityRecord[]
  readonly fixtures: readonly ConformanceFixture<S, Obs>[]
}

// ---------------------------------------------------------------------------
// Benchmark Report Schemas
// ---------------------------------------------------------------------------

export const BenchmarkCheckSchema = Schema.Struct({
  name: Schema.String,
  passed: Schema.Boolean,
  details: Schema.String
})

export type BenchmarkCheck = typeof BenchmarkCheckSchema["Type"]

export const FixtureResultSchema = Schema.Struct({
  id: Schema.String,
  description: Schema.String,
  passed: Schema.Boolean,
  error: Schema.optionalKey(Schema.String)
})

export type FixtureResult = typeof FixtureResultSchema["Type"]

export const BenchmarkReportSchema = Schema.Struct({
  gameId: Schema.String,
  gameVersion: Schema.String,
  rulebookId: Schema.optionalKey(Schema.String),
  passed: Schema.Boolean,
  score: Schema.Int,
  checks: Schema.Array(BenchmarkCheckSchema),
  ruleCoverage: Schema.Struct({
    coveredCount: Schema.Int,
    totalCount: Schema.Int,
    coverageRatio: Schema.Number,
    missingRequirementIds: Schema.Array(Schema.String),
    untestedRequirementIds: Schema.Array(Schema.String)
  }),
  fixtures: Schema.Array(FixtureResultSchema),
  metrics: Schema.Struct({
    simulatedGames: Schema.Int,
    completedGames: Schema.Int,
    totalDecisions: Schema.Int,
    snapshotBoundariesChecked: Schema.Int,
    elapsedMs: Schema.Number,
    decisionsPerSec: Schema.Number,
    dslCharLength: Schema.Int
  })
})

export type BenchmarkReport = typeof BenchmarkReportSchema["Type"]

export interface EvaluatePrototypeOptions<S, Obs = S> {
  readonly rulebook?: RulebookSpec<S, Obs>
  readonly simulatedGames?: number
  readonly baseSeed?: number
  readonly maxDecisionsPerGame?: number
  readonly maxSnapshotChecks?: number
  readonly policy?: AgentPolicy<S>
}

const canonicalEquals = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== typeof b) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!canonicalEquals(a[i], b[i])) return false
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
      if (!Object.hasOwn(bObj, k) || !canonicalEquals(aObj[k], bObj[k])) return false
    }
    return true
  }
  return false
}

const chooseNextStepForSnapshot = <S, Obs>(
  game: GameDefinition<S, Obs>,
  snapshot: Snapshot<S>,
  policy: AgentPolicy<S>,
  prng: ReturnType<typeof createPrngState>
): {
  readonly nextPrng: ReturnType<typeof createPrngState>
  readonly action:
    | {
        readonly _tag: "Command"
        readonly windowId: string
        readonly playerId: string
        readonly actionId: string
        readonly payload: Json
      }
    | { readonly _tag: "Deadline"; readonly windowId: string; readonly observedAtMs: number }
    | null
} => {
  let curPrng = prng
  for (const win of snapshot.pending) {
    const subs = win.submissions ?? {}
    const candidates =
      win.mode === "simultaneous"
        ? win.participants.filter((p) => !Object.hasOwn(subs, p))
        : win.participants
    for (const pid of candidates) {
      const legal = legalActionsForPlayer(game, snapshot, pid).filter(
        (g) => g.windowId === win.windowId
      )
      const picked = policy.choose({
        game,
        snapshot,
        playerId: pid,
        legalActions: legal,
        prng: curPrng
      })
      curPrng = picked.nextPrng
      if (picked.choice !== null) {
        return {
          nextPrng: curPrng,
          action: {
            _tag: "Command",
            windowId: picked.choice.windowId,
            playerId: pid,
            actionId: picked.choice.actionId,
            payload: picked.choice.payload
          }
        }
      }
    }
  }
  const dlWin = snapshot.pending.find(
    (w) => w.deadlineAtMs !== undefined && w.deadlineAtMs !== null
  )
  if (dlWin && dlWin.deadlineAtMs !== undefined && dlWin.deadlineAtMs !== null) {
    return {
      nextPrng: curPrng,
      action: {
        _tag: "Deadline",
        windowId: dlWin.windowId,
        observedAtMs: dlWin.deadlineAtMs
      }
    }
  }
  return { nextPrng: curPrng, action: null }
}

/**
 * Runs the automated Stage 7 rulebook-to-prototype evaluation battery against
 * any candidate `GameDefinition`, checking IR validity, rule traceability,
 * independent fixtures, simulated game completion, snapshot round-trip equivalence,
 * deterministic replay, error/idempotency safety, information boundaries, and
 * generic inspector/agent-toolbox interoperability.
 */
export const evaluatePrototype = <S, Obs = S>(
  game: GameDefinition<S, Obs>,
  options: EvaluatePrototypeOptions<S, Obs> = {}
): Effect.Effect<BenchmarkReport> =>
  Effect.gen(function* () {
    const startedAt = Date.now()
    const simulatedGames = Math.max(
      1,
      Math.floor(options.simulatedGames ?? 4)
    )
    const baseSeed = options.baseSeed ?? 101
    const maxDecisionsPerGame = Math.max(
      1,
      Math.floor(options.maxDecisionsPerGame ?? 150)
    )
    const maxSnapshotChecks = Math.max(
      1,
      Math.floor(options.maxSnapshotChecks ?? 8)
    )
    const policy: AgentPolicy<S> =
      options.policy ??
      (game.information?.hasHiddenState
        ? toSimulationPolicy<S, Obs>(observingRandomPolicy<Obs>())
        : randomPolicy<S>())

    const checks: BenchmarkCheck[] = []

    // 1. Versioned IR & DSL projection check
    let dslCharLength = 0
    const irCheck = yield* Effect.gen(function* () {
      const ir = extractGameIR(game)
      const roundTripped = yield* decodeGameIR(JSON.stringify(ir))
      const dsl = projectGameDsl(roundTripped)
      dslCharLength = dsl.length
      if (roundTripped.gameId !== game.id || roundTripped.gameVersion !== game.version) {
        return {
          name: "ir-validity",
          passed: false,
          details: "Decoded GameIR gameId/gameVersion mismatch"
        }
      }
      return {
        name: "ir-validity",
        passed: true,
        details: `IR v${roundTripped.irVersion} valid (${Object.keys(roundTripped.flow.instructions).length} flow instructions, DSL ${dsl.length} chars)`
      }
    }).pipe(
      Effect.catch((err) =>
        Effect.succeed({
          name: "ir-validity",
          passed: false,
          details: `GameIR extraction/decode failed: ${String(err)}`
        })
      )
    )
    checks.push(irCheck)

    // 2. Rulebook traceability coverage
    const ir = extractGameIR(game)
    const missingRequirementIds: string[] = []
    let coveredCount = 0
    const totalReqCount = options.rulebook?.requirements.length ?? 0
    if (options.rulebook) {
      for (const req of options.rulebook.requirements) {
        const matched = ir.rules.some(
          (r) =>
            r.source.document === req.document &&
            r.source.section === req.section
        )
        if (matched) {
          coveredCount++
        } else {
          missingRequirementIds.push(req.id)
        }
      }
    }
    const coverageRatio =
      totalReqCount > 0 ? coveredCount / totalReqCount : 1
    if (options.rulebook) {
      const requiredMissing = options.rulebook.requirements
        .filter((r) => r.required !== false && missingRequirementIds.includes(r.id))
        .map((r) => r.id)
      checks.push({
        name: "rule-traceability",
        passed: requiredMissing.length === 0,
        details:
          requiredMissing.length === 0
            ? `Covered ${coveredCount}/${totalReqCount} rulebook requirements`
            : `Missing required rulebook citations: ${requiredMissing.join(", ")}`
      })
    }

    // 3. Independent rulebook conformance fixtures
    const fixtureResults: FixtureResult[] = []
    const testedRequirementIds = new Set<string>()
    const unknownFixtureReqRefs: string[] = []
    let untestedRequirementIds: string[] = []
    if (options.rulebook) {
      const validReqIds = new Set(options.rulebook.requirements.map((r) => r.id))
      for (const fixture of options.rulebook.fixtures) {
        for (const reqId of fixture.requirementIds ?? []) {
          if (!validReqIds.has(reqId)) {
            unknownFixtureReqRefs.push(`${fixture.id}->${reqId}`)
          }
        }
        const fixRes = yield* Effect.tryPromise({
          try: async () => {
            const raw = fixture.run(game)
            if (Effect.isEffect(raw)) {
              await Effect.runPromise(raw as Effect.Effect<void, unknown>)
            } else {
              await raw
            }
            return {
              id: fixture.id,
              description: fixture.description,
              passed: true
            } satisfies FixtureResult
          },
          catch: (error) =>
            ({
              id: fixture.id,
              description: fixture.description,
              passed: false,
              error: error instanceof Error ? error.message : String(error)
            }) satisfies FixtureResult
        }).pipe(Effect.catch((res) => Effect.succeed(res)))
        if (fixRes.passed) {
          for (const reqId of fixture.requirementIds ?? []) {
            if (validReqIds.has(reqId)) {
              testedRequirementIds.add(reqId)
            }
          }
        }
        fixtureResults.push(fixRes)
      }
      untestedRequirementIds = options.rulebook.requirements
        .filter((r) => r.required !== false && !testedRequirementIds.has(r.id))
        .map((r) => r.id)
      const passedFixtures = fixtureResults.filter((f) => f.passed).length
      const fixturesPassed =
        fixtureResults.length > 0 &&
        passedFixtures === fixtureResults.length &&
        untestedRequirementIds.length === 0 &&
        unknownFixtureReqRefs.length === 0
      const fixtureDetails =
        fixtureResults.length === 0
          ? "Unverified: rulebook defines 0 conformance fixtures"
          : unknownFixtureReqRefs.length > 0
            ? `Unknown requirementIds in fixtures: ${unknownFixtureReqRefs.join(", ")}`
            : passedFixtures !== fixtureResults.length
              ? `${passedFixtures}/${fixtureResults.length} independent rulebook fixtures passed`
              : untestedRequirementIds.length > 0
                ? `${passedFixtures}/${fixtureResults.length} fixtures passed, but required requirements lack fixture coverage: ${untestedRequirementIds.join(", ")}`
                : `${passedFixtures}/${fixtureResults.length} independent rulebook fixtures passed (all required requirements exercised)`
      checks.push({
        name: "rulebook-fixtures",
        passed: fixturesPassed,
        details: fixtureDetails
      })
    }

    // 4. Complete simulated games + 5. Snapshot round-trip + 6. Exact replay
    let completedGames = 0
    let totalDecisions = 0
    let snapshotBoundariesChecked = 0
    let snapshotRecoveryOk = true
    let snapshotRecoveryDetail = "All sampled blocking boundaries matched after JSON round-trip"
    let replayOk = true
    let replayDetail = "Replay matched final world, virtualTime, and event stream byte-for-byte"
    let safetyOk = true
    let safetyDetail = "Invalid window/action rejected cleanly; duplicate command deduplicated"
    let safetyChecked = false
    let infoBoundaryOk = true
    const gameHasPrivateWindow = Object.values(game.decisions).some(
      (d) => d.visibility === "private"
    )
    let infoBoundaryDetail = "Observation envelope and belief-sampler guards enforced"
    let privateWindowProbeCompleted = false

    const rootPrng = createPrngState(baseSeed)

    for (let gIdx = 0; gIdx < simulatedGames; gIdx++) {
      const gameSeed = baseSeed + gIdx * 17
      let polPrng = forkPrng(rootPrng, gIdx + 1)

      const runOneGame = Effect.gen(function* () {
        const session = yield* createSession(game, { seed: gameSeed })
        let decisions = 0

        // Check info boundaries & safety on game 0 at initial waiting state
        if (gIdx === 0) {
          const initSnap = yield* session.getSnapshot()
          const initEvents = yield* session.getEvents()

          // Structural envelope check: public observation must never expose internal Snapshot fields
          const pubObs = observeSnapshot(game, initSnap, Viewer.public, initEvents)
          const pubEnvelope = pubObs as unknown as Record<string, unknown>
          if (
            Object.hasOwn(pubEnvelope, "randomState") ||
            Object.hasOwn(pubEnvelope, "frames") ||
            Object.hasOwn(pubEnvelope, "world")
          ) {
            infoBoundaryOk = false
            infoBoundaryDetail =
              "Public observation envelope exposed internal snapshot fields (randomState/frames/world)"
          }

          if (game.information?.hasHiddenState) {
            const firstPlayer = initSnap.pending[0]?.participants[0] ?? "p1"
            const playerObs = observeSnapshot(
              game,
              initSnap,
              Viewer.player(firstPlayer),
              initEvents
            )
            const missingBeliefRes = yield* runBeliefRollouts(game, playerObs, {
              samples: 1,
              evaluate: () => 0
            }).pipe(
              Effect.map(() => false),
              Effect.catch((e) => Effect.succeed(e._tag === "MissingBeliefModelError"))
            )
            if (!missingBeliefRes) {
              infoBoundaryOk = false
              infoBoundaryDetail =
                "Hidden-information game failed to reject runBeliefRollouts without BeliefSampler"
            }
          }

          // Invalid windowId must fail cleanly without mutating state
          const beforeEnc = yield* encodeSnapshot(game, initSnap)
          const badWin = yield* session
            .submit({
              id: "bench-bad-win",
              windowId: "nonexistent-window-id",
              playerId: initSnap.pending[0]?.participants[0] ?? "p1",
              actionId: initSnap.pending[0]?.allowedActions[0] ?? "noop",
              payload: {}
            })
            .pipe(
              Effect.map(() => false),
              Effect.catch((e) => Effect.succeed(e._tag === "WindowNotFoundError"))
            )
          const afterEnc = yield* encodeSnapshot(game, yield* session.getSnapshot())
          if (!badWin || !canonicalEquals(beforeEnc, afterEnc)) {
            safetyOk = false
            safetyDetail = "Invalid windowId failed to reject cleanly or mutated state"
          }
        }

        while (decisions < maxDecisionsPerGame) {
          const snap = yield* session.getSnapshot()
          if (snap.status !== "waiting") break

          const picked = chooseNextStepForSnapshot(game, snap, policy, polPrng)
          polPrng = picked.nextPrng
          if (picked.action === null) break

          decisions++
          totalDecisions++

          // On game 0, check mid-game JSON snapshot round-trip equivalence at blocking boundaries
          let restoredBefore: Snapshot<S> | null = null
          if (gIdx === 0 && snapshotBoundariesChecked < maxSnapshotChecks) {
            const rawJson = yield* serializeSnapshot(game, snap)
            restoredBefore = yield* deserializeSnapshot(game, JSON.parse(rawJson) as Json)
          }

          if (picked.action._tag === "Command") {
            const cmd = {
              id: `bench-${gIdx}-${decisions}`,
              windowId: picked.action.windowId,
              playerId: picked.action.playerId,
              actionId: picked.action.actionId,
              payload: picked.action.payload
            }

            // Exercise private submission secrecy through AgentToolbox on first qualifying private submission
            const targetWin = snap.pending.find((w) => w.windowId === cmd.windowId)
            let observerBox: ReturnType<typeof createAgentToolbox<S, Obs>> | null = null
            let obsBeforePrivCount = 0
            if (
              gIdx === 0 &&
              !privateWindowProbeCompleted &&
              targetWin !== undefined &&
              targetWin.visibility === "private"
            ) {
              const otherParticipant = targetWin.participants.find((p) => p !== cmd.playerId)
              const observerViewer = otherParticipant
                ? Viewer.player(otherParticipant)
                : Viewer.public
              observerBox = createAgentToolbox(session, { viewer: observerViewer })
              const beforeObs = yield* observerBox.observe()
              obsBeforePrivCount = beforeObs.events.length
              const simWithoutBelief = yield* observerBox.simulate({ samples: 1 })
              if (
                simWithoutBelief.ok ||
                simWithoutBelief.error.code !== "MissingBeliefModelError"
              ) {
                infoBoundaryOk = false
                infoBoundaryDetail =
                  "AgentToolbox failed to require BeliefSampler during open private window"
              }
            }

            const liveAck = yield* session.submit(cmd)

            if (observerBox !== null && targetWin !== undefined) {
              const afterSnap = liveAck.result.snapshot
              if (afterSnap.pending.some((w) => w.windowId === targetWin.windowId)) {
                const afterObs = yield* observerBox.observe()
                const winView = afterObs.pendingWindows.find(
                  (w) => w.windowId === targetWin.windowId
                )
                const leakedSubmission =
                  winView?.submissions !== undefined &&
                  Object.hasOwn(winView.submissions, cmd.playerId)
                const leakedEvent = afterObs.events
                  .slice(obsBeforePrivCount)
                  .some(
                    (ev) =>
                      ev.type === "DecisionSubmitted" &&
                      ev.payload !== null &&
                      typeof ev.payload === "object" &&
                      !Array.isArray(ev.payload) &&
                      (ev.payload as Record<string, unknown>)["playerId"] === cmd.playerId
                  )
                if (leakedSubmission || leakedEvent) {
                  infoBoundaryOk = false
                  infoBoundaryDetail =
                    "Private submission leaked to uninvolved viewer through AgentToolbox.observe()"
                } else {
                  privateWindowProbeCompleted = true
                  if (infoBoundaryOk) {
                    infoBoundaryDetail =
                      "Observation envelope, private-window toolbox isolation, and belief-sampler guards enforced"
                  }
                }
              }
            }

            // Verify idempotent retry on first command of game 0
            if (gIdx === 0 && !safetyChecked) {
              safetyChecked = true
              const dupAck = yield* session.submit(cmd)
              if (!dupAck.deduplicated) {
                safetyOk = false
                safetyDetail = "Duplicate command retry did not return deduplicated=true"
              }
            }

            if (restoredBefore !== null) {
              snapshotBoundariesChecked++
              const restoredRes = yield* submitCommand(game, restoredBefore, cmd)
              const liveEnc = yield* encodeSnapshot(game, liveAck.result.snapshot)
              const restEnc = yield* encodeSnapshot(game, restoredRes.snapshot)
              if (
                !canonicalEquals(liveEnc, restEnc) ||
                !canonicalEquals(liveAck.result.events, restoredRes.events)
              ) {
                snapshotRecoveryOk = false
                snapshotRecoveryDetail = `Snapshot round-trip diverged at decision #${decisions}`
              }
            }
          } else {
            const dl = {
              id: `bench-dl-${gIdx}-${decisions}`,
              windowId: picked.action.windowId,
              observedAtMs: picked.action.observedAtMs
            }
            const liveAck = yield* session.triggerDeadline(dl)
            if (restoredBefore !== null) {
              snapshotBoundariesChecked++
              const restoredRes = yield* triggerDeadline(game, restoredBefore, dl)
              const liveEnc = yield* encodeSnapshot(game, liveAck.result.snapshot)
              const restEnc = yield* encodeSnapshot(game, restoredRes.snapshot)
              if (
                !canonicalEquals(liveEnc, restEnc) ||
                !canonicalEquals(liveAck.result.events, restoredRes.events)
              ) {
                snapshotRecoveryOk = false
                snapshotRecoveryDetail = `Snapshot round-trip diverged at deadline #${decisions}`
              }
            }
          }
        }

        const endSnap = yield* session.getSnapshot()
        if (endSnap.status === "finished") {
          completedGames++
        }

        // Verify deterministic replay on game 0
        if (gIdx === 0) {
          const log = yield* session.getReplayLog()
          const replayed = yield* replayGame(game, log)
          const liveEnc = yield* encodeSnapshot(game, endSnap)
          const replayEnc = yield* encodeSnapshot(game, replayed.snapshot)
          const liveEvents = yield* session.getEvents()
          if (
            !canonicalEquals(liveEnc, replayEnc) ||
            !canonicalEquals(liveEvents, replayed.events)
          ) {
            replayOk = false
            replayDetail = "Replayed snapshot or events diverged from authoritative session"
          }
        }
      }).pipe(
        Effect.provide(ChanceService.seeded),
        Effect.catch((err) =>
          Effect.sync(() => {
            replayOk = false
            replayDetail = `Simulation/replay error on game #${gIdx + 1}: ${String(err)}`
          })
        )
      )

      yield* runOneGame
    }

    checks.push({
      name: "complete-simulations",
      passed: completedGames === simulatedGames,
      details: `${completedGames}/${simulatedGames} simulated games finished cleanly (${totalDecisions} total decisions)`
    })
    checks.push({
      name: "snapshot-round-trip",
      passed: snapshotRecoveryOk && (snapshotBoundariesChecked > 0 || totalDecisions === 0),
      details: `${snapshotRecoveryDetail} (${snapshotBoundariesChecked} boundaries verified)`
    })
    checks.push({
      name: "deterministic-replay",
      passed: replayOk,
      details: replayDetail
    })
    checks.push({
      name: "error-and-idempotency-safety",
      passed: safetyOk,
      details: safetyDetail
    })
    if (gameHasPrivateWindow && !privateWindowProbeCompleted && infoBoundaryOk) {
      infoBoundaryOk = false
      infoBoundaryDetail =
        "Unverified: game defines private decision windows but no qualifying before-and-after private-submission toolbox probe completed"
    }

    checks.push({
      name: "information-boundaries",
      passed: infoBoundaryOk,
      details: infoBoundaryDetail
    })

    // 7. Generic Inspector & Agent Toolbox interoperability
    const inspectorCheck = yield* Effect.gen(function* () {
      const inspector = yield* createInspectorSession(game, { seed: baseSeed })
      const view = yield* inspector.view()
      const toolbox = createAgentToolbox(inspector.session, {
        viewer: view.activePlayer ? Viewer.player(view.activePlayer) : Viewer.public
      })
      const obs = yield* toolbox.observe()
      const inspected = toolbox.inspect()
      if (
        inspected.gameId !== game.id ||
        inspected.dsl.length === 0 ||
        toolbox.toolDefinitions.length < 8 ||
        obs.gameId !== game.id
      ) {
        return {
          name: "inspector-and-agent-interop",
          passed: false,
          details: "Inspector or AgentToolbox returned incomplete metadata"
        }
      }
      return {
        name: "inspector-and-agent-interop",
        passed: true,
        details: `Generic Inspector + AgentToolbox (${toolbox.toolDefinitions.length} tools) verified`
      }
    }).pipe(
      Effect.provide(ChanceService.seeded),
      Effect.catch((err) =>
        Effect.succeed({
          name: "inspector-and-agent-interop",
          passed: false,
          details: `Inspector/AgentToolbox check failed: ${String(err)}`
        })
      )
    )
    checks.push(inspectorCheck)

    const elapsedMs = Math.max(1, Date.now() - startedAt)
    const passedChecks = checks.filter((c) => c.passed).length
    const score = Math.round((passedChecks / checks.length) * 100)
    const passed = passedChecks === checks.length

    return {
      gameId: game.id,
      gameVersion: game.version,
      ...(options.rulebook ? { rulebookId: options.rulebook.id } : {}),
      passed,
      score,
      checks,
      ruleCoverage: {
        coveredCount,
        totalCount: totalReqCount,
        coverageRatio,
        missingRequirementIds,
        untestedRequirementIds
      },
      fixtures: fixtureResults,
      metrics: {
        simulatedGames,
        completedGames,
        totalDecisions,
        snapshotBoundariesChecked,
        elapsedMs,
        decisionsPerSec: Math.round((totalDecisions / elapsedMs) * 1000),
        dslCharLength
      }
    }
  })

export interface BenchmarkSuiteEntry {
  readonly game: GameDefinition<any, any>
  readonly options?: EvaluatePrototypeOptions<any, any>
}

export interface BenchmarkSuiteReport {
  readonly allPassed: boolean
  readonly totalGames: number
  readonly passedGames: number
  readonly averageScore: number
  readonly reports: readonly BenchmarkReport[]
}

export const runBenchmarkSuite = (
  entries: readonly BenchmarkSuiteEntry[]
): Effect.Effect<BenchmarkSuiteReport> =>
  Effect.gen(function* () {
    const reports: BenchmarkReport[] = []
    for (const entry of entries) {
      reports.push(yield* evaluatePrototype(entry.game, entry.options))
    }
    const passedGames = reports.filter((r) => r.passed).length
    const averageScore =
      reports.length > 0
        ? Math.round(reports.reduce((acc, r) => acc + r.score, 0) / reports.length)
        : 100
    return {
      allPassed: passedGames === reports.length,
      totalGames: reports.length,
      passedGames,
      averageScore,
      reports
    }
  })

export const formatBenchmarkReport = (report: BenchmarkReport): string => {
  const lines: string[] = [
    `BENCHMARK ${report.gameId}@${report.gameVersion} — ${report.passed ? "PASS" : "FAIL"} (${report.score}/100)`,
    `  Simulations: ${report.metrics.completedGames}/${report.metrics.simulatedGames} finished (${report.metrics.totalDecisions} decisions, ${report.metrics.decisionsPerSec} dec/s, DSL=${report.metrics.dslCharLength} chars)`,
    ...(report.ruleCoverage.totalCount > 0
      ? [
          `  Rule Coverage: ${report.ruleCoverage.coveredCount}/${report.ruleCoverage.totalCount} (${Math.round(report.ruleCoverage.coverageRatio * 100)}%)`
        ]
      : []),
    "  Checks:"
  ]
  for (const c of report.checks) {
    lines.push(`    [${c.passed ? "PASS" : "FAIL"}] ${c.name}: ${c.details}`)
  }
  if (report.fixtures.length > 0) {
    lines.push("  Fixtures:")
    for (const f of report.fixtures) {
      lines.push(
        `    [${f.passed ? "PASS" : "FAIL"}] ${f.id}: ${f.description}${f.error ? ` — ${f.error}` : ""}`
      )
    }
  }
  return lines.join("\n")
}
