import assert from "node:assert/strict"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import test from "node:test"
import { Effect, Fiber, Layer, Schema } from "effect"
import { defineAction } from "../src/actions/index.js"
import {
  CompletionPolicy,
  defineGame,
  defineGameSync,
  inspectGame,
  MergePolicy,
  projectGameSummary,
  TimeoutPolicy
} from "../src/core/definition.js"
import { PersistenceError } from "../src/core/errors.js"
import {
  deserializeSnapshot,
  initGame,
  legalActionsForPlayer,
  queryActionChoices,
  replayGame,
  serializeSnapshot,
  submitCommand,
  triggerDeadline,
  withdrawSubmission
} from "../src/core/kernel.js"
import { createSession } from "../src/core/session.js"
import { Viewer, type Json } from "../src/core/types.js"
import {
  FantasyRacingGame,
  makeFantasyRacingGame
} from "../src/examples/fantasy-racing.js"
import {
  FantasySkirmishGame,
  makeFantasySkirmishGame
} from "../src/examples/fantasy-skirmish.js"
import { LoveLetterGame } from "../src/examples/love-letter.js"
import { TicTacToeGame } from "../src/examples/tic-tac-toe.js"
import { WonderDraftGame } from "../src/examples/wonder-draft.js"
import { Flow } from "../src/flow/index.js"
import { observeSnapshot } from "../src/information/index.js"
import {
  createLocalTransportHub,
  createMultiplayerGateway,
  tokenAuthenticator,
  type ServerMessage
} from "../src/multiplayer/index.js"
import {
  createPersistentSession,
  forkPersistentSession,
  makeMemorySessionStore,
  recoverPersistentSession,
  SessionStore,
  type SessionStoreService
} from "../src/persistence/index.js"
import {
  encodeSessionFileKey,
  jsonFileSessionStoreLayer,
  makeJsonFileSessionStore
} from "../src/persistence/fs.js"
import { ChanceService } from "../src/probability/index.js"
import { randomPolicy, runRollouts } from "../src/simulation/index.js"

const runSeeded = <A, E>(eff: Effect.Effect<A, E, ChanceService>): Promise<A> =>
  Effect.runPromise(eff.pipe(Effect.provide(ChanceService.seeded)))

const runSeededEither = <A, E>(eff: Effect.Effect<A, E, ChanceService>) =>
  Effect.runPromise(
    eff.pipe(
      Effect.provide(ChanceService.seeded),
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, error }))
    )
  )

// ---------------------------------------------------------------------------
// 1. Flow.tick & Virtual Clock
// ---------------------------------------------------------------------------

test("Stage 6: Flow.tick advances virtualTime independently from logicalTime and rejects invalid amounts", async () => {
  const WorldSchema = Schema.Struct({
    steps: Schema.Int
  })
  type W = typeof WorldSchema["Type"]

  const badTick = Effect.runSync(
    defineGame({
      id: "bad-tick",
      version: "1.0.0",
      description: "Invalid tick amount",
      worldSchema: WorldSchema,
      initialWorld: () => ({ steps: 0 }),
      flow: Flow.tick("t", 0),
      actions: [],
      decisions: []
    }).pipe(
      Effect.map(() => null),
      Effect.catch((e) => Effect.succeed(e))
    )
  )
  assert.equal(badTick?._tag, "InvalidFlowProgramError")

  const TickGame = defineGameSync<W>({
    id: "tick-clock",
    version: "1.0.0",
    description: "Virtual clock advancement fixture",
    worldSchema: WorldSchema,
    initialWorld: () => ({ steps: 0 }),
    flow: Flow.sequence(
      "root",
      Flow.tick("tick1", 15),
      Flow.transition("step1", "inc"),
      Flow.tick("tick2", 25),
      Flow.complete("done")
    ),
    actions: [],
    decisions: [],
    transitions: [
      {
        id: "inc",
        description: "Increment steps",
        apply: (w) => ({ world: { steps: w.steps + 1 } })
      }
    ]
  })

  const res = await runSeeded(initGame(TickGame, { seed: 1 }))
  assert.equal(res.snapshot.status, "finished")
  assert.equal(res.snapshot.world.steps, 1)
  assert.equal(res.snapshot.virtualTime, 40)
  assert.notEqual(res.snapshot.logicalTime, res.snapshot.virtualTime)

  const tickEvents = res.events.filter((e) => e.type === "VirtualTimeAdvanced")
  assert.equal(tickEvents.length, 2)
  assert.deepEqual(tickEvents[1]!.payload, {
    instructionId: "tick2",
    amount: 25,
    previousVirtualTime: 15,
    virtualTime: 40
  })

  const obs = observeSnapshot(TickGame, res.snapshot, Viewer.public, res.events)
  assert.equal(obs.virtualTime, 40)

  const roundTripped = Effect.runSync(
    serializeSnapshot(TickGame, res.snapshot).pipe(
      Effect.flatMap((json) => deserializeSnapshot(TickGame, json))
    )
  )
  assert.equal(roundTripped.virtualTime, 40)
})

// ---------------------------------------------------------------------------
// 2. Flow.interrupt & Fantasy Skirmish
// ---------------------------------------------------------------------------

test("Stage 6: Flow.interrupt handles skip-on-guard, cancel-into-onCancel, pass-to-body, deadline timeout, and mid-interrupt snapshot round-trip", async () => {
  const session = await runSeeded(createSession(FantasySkirmishGame, { seed: 7 }))

  // Turn 1 (p1): Meditate is NOT interruptible -> Flow.interrupt guard skips reaction window
  let snap = await Effect.runPromise(session.getSnapshot())
  assert.equal(snap.pending[0]!.specId, "declareAction")
  const medAck = await runSeeded(
    session.submit({
      id: "cmd-med",
      windowId: snap.pending[0]!.windowId,
      playerId: "p1",
      actionId: "meditate",
      payload: {}
    })
  )
  assert.equal(
    medAck.result.events.some((e) => e.type === "MeditateResolved"),
    true
  )
  assert.equal(
    medAck.result.events.some((e) => e.type === "InterruptResolved"),
    false
  )

  // Turn 2 (p2): Strike -> opens reaction window for p1
  snap = await Effect.runPromise(session.getSnapshot())
  assert.equal(snap.pending[0]!.participants[0], "p2")
  await runSeeded(
    session.submit({
      id: "cmd-strike",
      windowId: snap.pending[0]!.windowId,
      playerId: "p2",
      actionId: "strike",
      payload: {}
    })
  )

  // Verify mid-interrupt snapshot serialization & deserialization equivalence
  snap = await Effect.runPromise(session.getSnapshot())
  assert.equal(snap.pending[0]!.specId, "reactToAction")
  assert.equal(snap.pending[0]!.participants[0], "p1")
  const serializedMidInterrupt = await Effect.runPromise(session.exportSnapshot())
  const restoredMidInterrupt = await Effect.runPromise(
    deserializeSnapshot(FantasySkirmishGame, serializedMidInterrupt)
  )

  // p1 Parries -> cancels strike and triggers onCancel riposte (-2 HP to p2)
  const parryCmd = {
    id: "cmd-parry",
    windowId: snap.pending[0]!.windowId,
    playerId: "p1",
    actionId: "parry",
    payload: {}
  }
  const liveParry = await runSeeded(session.submit(parryCmd))
  const restoredParry = await runSeeded(
    submitCommand(FantasySkirmishGame, restoredMidInterrupt, parryCmd)
  )

  assert.deepEqual(restoredParry.snapshot.world, liveParry.result.snapshot.world)
  assert.equal(liveParry.result.snapshot.world.fighters["p1"]!.hp, 12) // took 0 damage
  assert.equal(liveParry.result.snapshot.world.fighters["p2"]!.hp, 10) // took 2 riposte dmg
  assert.equal(
    liveParry.result.events.some(
      (e) =>
        e.type === "InterruptResolved" &&
        (e.payload as { cancelled?: boolean }).cancelled === true
    ),
    true
  )
  assert.equal(
    liveParry.result.events.some((e) => e.type === "ParryRiposte"),
    true
  )

  // Turn 3 (p1): Fireball -> p2 times out via triggerDeadline -> TimeoutPolicy passes -> Fireball lands (5 dmg)
  snap = await Effect.runPromise(session.getSnapshot())
  await runSeeded(
    session.submit({
      id: "cmd-fb",
      windowId: snap.pending[0]!.windowId,
      playerId: "p1",
      actionId: "fireball",
      payload: {}
    })
  )
  snap = await Effect.runPromise(session.getSnapshot())
  assert.equal(snap.pending[0]!.specId, "reactToAction")
  const dlAck = await runSeeded(
    session.triggerDeadline({
      id: "dl-react-1",
      windowId: snap.pending[0]!.windowId,
      observedAtMs: snap.pending[0]!.deadlineAtMs!
    })
  )
  assert.equal(dlAck.result.snapshot.world.fighters["p2"]!.hp, 5) // 10 - 5 = 5
  assert.equal(
    dlAck.result.events.some(
      (e) =>
        e.type === "InterruptResolved" &&
        (e.payload as { cancelled?: boolean }).cancelled === false
    ),
    true
  )

  // Exact replay matches authoritative session state & events
  const replayLog = await Effect.runPromise(session.getReplayLog())
  const replayed = await Effect.runPromise(replayGame(FantasySkirmishGame, replayLog))
  const finalSnap = await Effect.runPromise(session.getSnapshot())
  const finalEvents = await Effect.runPromise(session.getEvents())
  assert.deepEqual(replayed.snapshot.world, finalSnap.world)
  assert.deepEqual(replayed.events, finalEvents)

  // Isolated rollouts complete cleanly on FantasySkirmishGame
  const rollout = await Effect.runPromise(
    runRollouts(FantasySkirmishGame, finalSnap, {
      samples: 4,
      baseSeed: 99,
      maxDecisions: 80,
      policy: randomPolicy(),
      perspectivePlayerId: "p1",
      evaluate: (s, pid) => s.world.fighters[pid]!.hp
    })
  )
  assert.equal(rollout.completedSamples, 4)
})

// ---------------------------------------------------------------------------
// 3. Flow.parallel & Explicit Merge Policies
// ---------------------------------------------------------------------------

test("Stage 6: Flow.parallel supports disjoint merge, conflict rejection, branch isolation, withdrawal, deadline, nested parallel, virtualTime max, budget sharing, and exact replay", async () => {
  const ParWorldSchema = Schema.Struct({
    left: Schema.Int,
    right: Schema.Int,
    shared: Schema.Int
  })
  type PW = typeof ParWorldSchema["Type"]

  const setLeft = defineAction<PW, { readonly value: number }>({
    id: "setLeft",
    description: "Set left field",
    paramsSchema: Schema.Struct({ value: Schema.Int }),
    selections: [
      {
        name: "value",
        kind: "integer",
        description: "Pick left value",
        options: (w) => [
          { value: w.left + 10, label: `+10 (${w.left + 10})` },
          { value: w.left + 20, label: `+20 (${w.left + 20})` }
        ]
      }
    ],
    apply: (w, _p, params) => ({
      world: { ...w, left: params.value },
      events: [{ type: "LeftUpdated", payload: { value: params.value } }]
    })
  })

  const setRight = defineAction<PW, { readonly value: number }>({
    id: "setRight",
    description: "Set right field",
    paramsSchema: Schema.Struct({ value: Schema.Int }),
    legalPayloads: () => [{ value: 5 }, { value: 7 }],
    apply: (w, _p, params) => ({
      world: { ...w, right: params.value },
      events: [{ type: "RightUpdated", payload: { value: params.value } }]
    })
  })

  const touchShared = defineAction<PW, { readonly value: number }>({
    id: "touchShared",
    description: "Mutate shared field",
    paramsSchema: Schema.Struct({ value: Schema.Int }),
    legalPayloads: () => [{ value: 1 }, { value: 2 }],
    apply: (w, _p, params) => ({ world: { ...w, shared: params.value } })
  })

  // Disjoint merge + interleaved withdrawal + deadline + virtualTime max
  const DisjointParGame = defineGameSync<PW>({
    id: "parallel-disjoint",
    version: "1.0.0",
    description: "Parallel disjoint merge fixture",
    worldSchema: ParWorldSchema,
    initialWorld: () => ({ left: 1, right: 2, shared: 0 }),
    flow: Flow.sequence(
      "root",
      Flow.parallel("fork", {
        mergeId: "disjoint",
        branches: [
          {
            branchId: "branchLeft",
            flow: Flow.sequence(
              "leftSeq",
              Flow.tick("leftTick", 30),
              Flow.simultaneous("leftDec", "leftWindow")
            )
          },
          {
            branchId: "branchRight",
            flow: Flow.sequence(
              "rightSeq",
              Flow.tick("rightTick", 12),
              Flow.decision("rightDec", "rightWindow")
            )
          }
        ]
      }),
      Flow.complete("done")
    ),
    actions: [setLeft, setRight],
    decisions: [
      {
        id: "leftWindow",
        description: "Left branch simultaneous withdrawable decision",
        participants: () => ["p1", "p2"],
        actions: ["setLeft"],
        mode: "simultaneous",
        visibility: "public",
        revisionPolicy: "withdrawable",
        completion: CompletionPolicy.all,
        resolveJoint: (w, subs) => {
          const sum = subs.reduce(
            (acc, s) => acc + (s.decodedPayload as { value: number }).value,
            0
          )
          return { world: { ...w, left: sum } }
        }
      },
      {
        id: "rightWindow",
        description: "Right branch timed decision",
        participants: () => ["p2"],
        actions: ["setRight"],
        deadlineAtMs: () => 5000,
        timeoutPolicy: TimeoutPolicy.defaultAction("setRight", () => ({ value: 7 }))
      }
    ],
    merges: [
      MergePolicy.disjointFields<PW>({
        id: "disjoint",
        description: "Merge disjoint fields"
      })
    ]
  })

  const session = await runSeeded(createSession(DisjointParGame, { seed: 3 }))
  let snap = await Effect.runPromise(session.getSnapshot())
  assert.equal(snap.pending.length, 2)
  assert.equal(snap.virtualTime, 30) // max(30, 12)

  const leftWin = snap.pending.find((w) => w.parallelBranchId === "branchLeft")!
  const rightWin = snap.pending.find((w) => w.parallelBranchId === "branchRight")!

  // Progressive query works against branch-isolated world
  const queryRes = await Effect.runPromise(
    queryActionChoices(DisjointParGame, snap, leftWin.windowId, "p1", "setLeft")
  )
  assert.equal(queryRes.complete, false)
  assert.equal(queryRes.nextStep?.options.length, 2)

  // p1 submits then withdraws inside branchLeft
  await runSeeded(
    session.submit({
      id: "l-p1-a",
      windowId: leftWin.windowId,
      playerId: "p1",
      actionId: "setLeft",
      payload: { value: 11 }
    })
  )
  await Effect.runPromise(
    session.withdraw({
      id: "l-p1-w",
      windowId: leftWin.windowId,
      playerId: "p1"
    })
  )

  // Mid-parallel snapshot round-trip
  const midJson = await Effect.runPromise(session.exportSnapshot())
  const midSnap = await Effect.runPromise(
    deserializeSnapshot(DisjointParGame, midJson)
  )
  assert.equal(midSnap.pending.length, 2)

  // Resolve right branch via deadline BEFORE finishing left branch
  await runSeeded(
    session.triggerDeadline({
      id: "r-dl",
      windowId: rightWin.windowId,
      observedAtMs: 5000
    })
  )
  snap = await Effect.runPromise(session.getSnapshot())
  assert.equal(snap.status, "waiting")
  assert.equal(snap.pending.length, 1) // only leftWin remains

  // Finish left branch -> triggers Parallel merge!
  await runSeeded(
    session.submit({
      id: "l-p1-b",
      windowId: leftWin.windowId,
      playerId: "p1",
      actionId: "setLeft",
      payload: { value: 11 }
    })
  )
  const finalAck = await runSeeded(
    session.submit({
      id: "l-p2",
      windowId: leftWin.windowId,
      playerId: "p2",
      actionId: "setLeft",
      payload: { value: 21 }
    })
  )
  assert.equal(finalAck.result.snapshot.status, "finished")
  assert.deepEqual(finalAck.result.snapshot.world, {
    left: 32,
    right: 7,
    shared: 0
  })
  assert.equal(finalAck.result.snapshot.virtualTime, 30)
  assert.equal(
    finalAck.result.events.some((e) => e.type === "ParallelMerged"),
    true
  )

  // Replay matches byte-for-byte
  const replayLog = await Effect.runPromise(session.getReplayLog())
  const replayed = await Effect.runPromise(replayGame(DisjointParGame, replayLog))
  assert.deepEqual(replayed.snapshot.world, finalAck.result.snapshot.world)
  assert.deepEqual(replayed.events, await Effect.runPromise(session.getEvents()))

  // Conflict rejection test: two branches both mutate `shared` under disjointFields
  const ConflictParGame = defineGameSync<PW>({
    id: "parallel-conflict",
    version: "1.0.0",
    description: "Conflicting parallel writes",
    worldSchema: ParWorldSchema,
    initialWorld: () => ({ left: 0, right: 0, shared: 0 }),
    flow: Flow.sequence(
      "root",
      Flow.parallel("fork", {
        mergeId: "disjoint",
        branches: [
          { branchId: "b1", flow: Flow.decision("d1", "w1") },
          { branchId: "b2", flow: Flow.decision("d2", "w2") }
        ]
      }),
      Flow.complete("done")
    ),
    actions: [touchShared],
    decisions: [
      { id: "w1", description: "b1", participants: () => ["p1"], actions: ["touchShared"] },
      { id: "w2", description: "b2", participants: () => ["p2"], actions: ["touchShared"] }
    ],
    merges: [
      MergePolicy.disjointFields<PW>({ id: "disjoint", description: "Disjoint only" })
    ]
  })

  const cInit = await runSeeded(initGame(ConflictParGame, { seed: 1 }))
  const c1 = await runSeeded(
    submitCommand(ConflictParGame, cInit.snapshot, {
      id: "c1",
      windowId: cInit.snapshot.pending[0]!.windowId,
      playerId: "p1",
      actionId: "touchShared",
      payload: { value: 1 }
    })
  )
  const c2 = await runSeededEither(
    submitCommand(ConflictParGame, c1.snapshot, {
      id: "c2",
      windowId: c1.snapshot.pending[0]!.windowId,
      playerId: "p2",
      actionId: "touchShared",
      payload: { value: 2 }
    })
  )
  assert.equal(c2.ok, false)
  if (!c2.ok) {
    assert.equal(c2.error._tag, "ParallelMergeConflictError")
    if (c2.error._tag === "ParallelMergeConflictError") {
      assert.deepEqual(c2.error.conflictingBranches, ["b1", "b2"])
    }
  }

  // Shared execution budget enforcement across parallel branches
  const BudgetParGame = defineGameSync<PW>({
    id: "parallel-budget",
    version: "1.0.0",
    description: "Budget exhaustion inside parallel branches",
    worldSchema: ParWorldSchema,
    initialWorld: () => ({ left: 0, right: 0, shared: 0 }),
    flow: Flow.parallel("fork", {
      mergeId: "byOrder",
      branches: [
        {
          branchId: "a",
          flow: Flow.repeat("ra", { count: 10, body: Flow.tick("ta", 1) })
        },
        {
          branchId: "b",
          flow: Flow.repeat("rb", { count: 10, body: Flow.tick("tb", 1) })
        }
      ]
    }),
    actions: [],
    decisions: [],
    merges: [
      MergePolicy.byBranchOrder<PW>({ id: "byOrder", description: "Branch order" })
    ]
  })
  const budgetFail = await runSeededEither(initGame(BudgetParGame, { budget: 12 }))
  assert.equal(budgetFail.ok, false)
  if (!budgetFail.ok) {
    assert.equal(budgetFail.error._tag, "ExecutionBudgetExceededError")
  }
})

// ---------------------------------------------------------------------------
// 4. Durable Persistence (Persist-Before-Publish, Concurrency, Recovery, Fork, FS)
// ---------------------------------------------------------------------------

test("Stage 6: PersistentSession enforces persist-before-publish, optimistic VersionConflict, restart recovery with idempotency, forking, and atomic disk JSON store", async () => {
  const baseStore = makeMemorySessionStore()
  let failNextSave = false
  const flakyStore: SessionStoreService = {
    load: (id) => baseStore.load(id),
    save: (rec, expectedRev) =>
      failNextSave
        ? Effect.fail(
            new PersistenceError({
              sessionId: rec.sessionId,
              code: "StorageFailure",
              message: "Simulated disk write outage"
            })
          )
        : baseStore.save(rec, expectedRev),
    delete: (id) => baseStore.delete(id),
    list: () => baseStore.list()
  }

  const storeLayer = Layer.succeed(SessionStore, flakyStore)
  const runWithStore = <A, E>(
    eff: Effect.Effect<A, E, ChanceService | SessionStore>
  ) =>
    Effect.runPromise(
      eff.pipe(Effect.provide(Layer.merge(ChanceService.seeded, storeLayer)))
    )

  const session = await runWithStore(
    createPersistentSession(TicTacToeGame, { sessionId: "ttt-durable-1", seed: 1 })
  )
  assert.equal(await Effect.runPromise(session.getStorageRevision()), 1)

  const snap0 = await Effect.runPromise(session.getSnapshot())
  const eventsBefore = await Effect.runPromise(session.getEvents())

  // Simulate storage failure during submit -> state & events MUST NOT advance (persist-before-publish!)
  failNextSave = true
  const failedSubmit = await Effect.runPromise(
    session
      .submit({
        id: "move-1",
        windowId: snap0.pending[0]!.windowId,
        playerId: "X",
        actionId: "placeMark",
        payload: { row: 0, col: 0 }
      })
      .pipe(
        Effect.provide(ChanceService.seeded),
        Effect.map(() => null),
        Effect.catch((e) => Effect.succeed(e))
      )
  )
  assert.equal(failedSubmit?._tag, "PersistenceError")
  assert.deepEqual(
    (await Effect.runPromise(session.getSnapshot())).world,
    snap0.world
  )
  assert.equal(
    (await Effect.runPromise(session.getEvents())).length,
    eventsBefore.length
  )

  // Re-enable storage -> retry same commandId succeeds!
  failNextSave = false
  const move1 = await runWithStore(
    session.submit({
      id: "move-1",
      windowId: snap0.pending[0]!.windowId,
      playerId: "X",
      actionId: "placeMark",
      payload: { row: 0, col: 0 }
    })
  )
  assert.equal(move1.deduplicated, false)
  assert.equal(await Effect.runPromise(session.getStorageRevision()), 2)

  // Crash/restart recovery -> restores state + preserves idempotency of "move-1"!
  const recovered = await runWithStore(
    recoverPersistentSession(TicTacToeGame, "ttt-durable-1")
  )
  assert.equal(await Effect.runPromise(recovered.getStorageRevision()), 2)
  assert.deepEqual(
    (await Effect.runPromise(recovered.getSnapshot())).world,
    move1.result.snapshot.world
  )
  const dupRetry = await runWithStore(
    recovered.submit({
      id: "move-1",
      windowId: snap0.pending[0]!.windowId,
      playerId: "X",
      actionId: "placeMark",
      payload: { row: 0, col: 0 }
    })
  )
  assert.equal(dupRetry.deduplicated, true)

  // Optimistic concurrency conflict: stale `session` handle writes after `recovered` advanced storageRevision
  const recSnap = await Effect.runPromise(recovered.getSnapshot())
  await runWithStore(
    recovered.submit({
      id: "move-2",
      windowId: recSnap.pending[0]!.windowId,
      playerId: "O",
      actionId: "placeMark",
      payload: { row: 1, col: 1 }
    })
  )
  const conflict = await Effect.runPromise(
    session
      .submit({
        id: "move-2-stale",
        windowId: recSnap.pending[0]!.windowId,
        playerId: "O",
        actionId: "placeMark",
        payload: { row: 2, col: 2 }
      })
      .pipe(
        Effect.provide(ChanceService.seeded),
        Effect.map(() => null),
        Effect.catch((e) => Effect.succeed(e))
      )
  )
  assert.equal(conflict?._tag, "PersistenceError")
  if (conflict?._tag === "PersistenceError") {
    assert.equal(conflict.code, "VersionConflict")
  }

  // Fork session -> independent timeline with full causal replay history
  const forked = await runWithStore(
    forkPersistentSession(TicTacToeGame, "ttt-durable-1", "ttt-fork-1")
  )
  const forkSnap = await Effect.runPromise(forked.getSnapshot())
  await runWithStore(
    forked.submit({
      id: "fork-move-3",
      windowId: forkSnap.pending[0]!.windowId,
      playerId: "X",
      actionId: "placeMark",
      payload: { row: 0, col: 1 }
    })
  )
  const origAfterFork = await Effect.runPromise(recovered.getSnapshot())
  const forkAfterMove = await Effect.runPromise(forked.getSnapshot())
  assert.equal(origAfterFork.world.board[1], null)
  assert.equal(forkAfterMove.world.board[1], "X")

  const forkReplay = await Effect.runPromise(
    replayGame(TicTacToeGame, await Effect.runPromise(forked.getReplayLog()))
  )
  assert.deepEqual(forkReplay.snapshot.world, forkAfterMove.world)

  // Real disk atomic JSON file store round-trip (cleaned up in finally)
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ludic-fs-store-"))
  try {
    const fsLayer = jsonFileSessionStoreLayer(tmpDir)
    const runFs = <A, E>(eff: Effect.Effect<A, E, ChanceService | SessionStore>) =>
      Effect.runPromise(
        eff.pipe(Effect.provide(Layer.merge(ChanceService.seeded, fsLayer)))
      )

    const diskSession = await runFs(
      createPersistentSession(FantasySkirmishGame, {
        sessionId: "disk-skirmish-1",
        seed: 5
      })
    )
    const dSnap = await Effect.runPromise(diskSession.getSnapshot())
    await runFs(
      diskSession.submit({
        id: "d-strike",
        windowId: dSnap.pending[0]!.windowId,
        playerId: "p1",
        actionId: "strike",
        payload: {}
      })
    )

    // Recover from a brand-new fs store layer pointing at the same directory
    const diskRecovered = await Effect.runPromise(
      recoverPersistentSession(FantasySkirmishGame, "disk-skirmish-1").pipe(
        Effect.provide(jsonFileSessionStoreLayer(tmpDir))
      )
    )
    const rSnap = await Effect.runPromise(diskRecovered.getSnapshot())
    assert.equal(rSnap.pending[0]!.specId, "reactToAction")

    // Reject path traversal sessionId
    const badId = await Effect.runPromise(
      recoverPersistentSession(FantasySkirmishGame, "../escape").pipe(
        Effect.provide(jsonFileSessionStoreLayer(tmpDir)),
        Effect.map(() => null),
        Effect.catch((e) => Effect.succeed(e))
      )
    )
    assert.equal(badId?._tag, "PersistenceError")
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. Transport-Agnostic Multiplayer Gateway & Local JSON-Wire Hub
// ---------------------------------------------------------------------------

test("Stage 6: Multiplayer gateway enforces auth, hidden-info isolation, zero-leak private fan-out, reconnect cursor catchup, sanitized errors, and host deadlines", async () => {
  // Part A: Hidden information isolation on Love Letter over JSON wire
  const llSession = await runSeeded(createSession(LoveLetterGame, { seed: 42 }))
  const llGateway = createMultiplayerGateway(llSession, {
    sessionId: "ll-room-1",
    authenticator: tokenAuthenticator({
      "tok-p1": { clientId: "c1", viewer: Viewer.player("P1"), isHost: true },
      "tok-p2": { clientId: "c2", viewer: Viewer.player("P2") },
      "tok-spec": { clientId: "c3", viewer: Viewer.public }
    })
  })
  const llHub = createLocalTransportHub(llGateway)

  // Invalid token rejected
  assert.equal(await Effect.runPromise(llHub.connectClient("invalid-token")), null)

  const p1Client = (await Effect.runPromise(llHub.connectClient("tok-p1")))!
  const p2Client = (await Effect.runPromise(llHub.connectClient("tok-p2")))!
  const specClient = (await Effect.runPromise(llHub.connectClient("tok-spec")))!

  const llAuthSnap = await Effect.runPromise(llSession.getSnapshot())
  const p1Sync = p1Client.received[0]!
  const p2Sync = p2Client.received[0]!
  const specSync = specClient.received[0]!
  assert.equal(p1Sync._tag, "SnapshotSync")
  assert.equal(p2Sync._tag, "SnapshotSync")
  assert.equal(specSync._tag, "SnapshotSync")

  // Neither player nor spectator ever receives raw deck or other player's hand on the wire
  assert.equal(p1Client.rawReceivedFrames[0]!.includes('"deck"'), false)
  assert.equal(specClient.rawReceivedFrames[0]!.includes('"deck"'), false)
  if (p1Sync._tag === "SnapshotSync" && p2Sync._tag === "SnapshotSync") {
    assert.equal((p1Sync.observation as Record<string, unknown>)["deck"], undefined)
    assert.equal((p2Sync.observation as Record<string, unknown>)["deck"], undefined)
    // P2 tries to act in P1's window -> sanitized UnauthorizedParticipantError (no impersonation possible!)
    const activeWindow = llAuthSnap.pending[0]!
    const activePlayer = activeWindow.participants[0]!
    const offTurnClient = activePlayer === "P1" ? p2Client : p1Client
    const spoofAttempt = await runSeeded(
      offTurnClient.send({
        _tag: "SubmitCommand",
        commandId: "spoof-1",
        windowId: activeWindow.windowId,
        actionId: activeWindow.allowedActions[0]!,
        payload: {}
      })
    )
    assert.equal(spoofAttempt[0]!._tag, "ErrorReply")
    if (spoofAttempt[0]!._tag === "ErrorReply") {
      assert.equal(spoofAttempt[0]!.code, "UnauthorizedParticipantError")
    }
  }

  // Part B: Private simultaneous zero-leak fan-out + reconnect catchup on Fantasy Racing
  const raceSession = await runSeeded(
    createSession(FantasyRacingGame, { seed: 11 })
  )
  const raceGateway = createMultiplayerGateway(raceSession, {
    sessionId: "race-room-1",
    authenticator: tokenAuthenticator({
      "tok-p1": { clientId: "m1", viewer: Viewer.player("p1"), isHost: true },
      "tok-p2": { clientId: "m2", viewer: Viewer.player("p2") }
    })
  })
  const raceHub = createLocalTransportHub(raceGateway)
  const m1 = (await Effect.runPromise(raceHub.connectClient("tok-p1")))!
  const m2 = (await Effect.runPromise(raceHub.connectClient("tok-p2")))!

  const m1Init = m1.received[0]!
  assert.equal(m1Init._tag, "SnapshotSync")
  const auctionWindowId =
    m1Init._tag === "SnapshotSync" ? m1Init.pendingWindows[0]!.windowId : ""

  const m2FrameCountBeforeP1Bid = m2.received.length

  // p1 submits private sealed bid -> m2 MUST receive ZERO wire frames!
  const bid1Replies = await runSeeded(
    m1.send({
      _tag: "SubmitCommand",
      commandId: "bid-p1",
      windowId: auctionWindowId,
      actionId: "submitBid",
      payload: { amount: 6 }
    })
  )
  assert.equal(bid1Replies[0]!._tag, "CommandAck")
  assert.equal(m2.received.length, m2FrameCountBeforeP1Bid)

  // Non-host p2 attempts TriggerDeadline -> rejected
  const nonHostDl = await runSeeded(
    m2.send({
      _tag: "TriggerDeadline",
      deadlineId: "dl-unauth",
      windowId: auctionWindowId,
      observedAtMs: 999999
    })
  )
  assert.equal(nonHostDl[0]!._tag, "ErrorReply")
  if (nonHostDl[0]!._tag === "ErrorReply") {
    assert.equal(nonHostDl[0]!.code, "UnauthorizedParticipantError")
  }

  // Disconnect m1 before p2 finishes the auction, then reconnect m1 with sinceEventSeq cursor!
  const m1CursorBeforeDisconnect =
    m1.received[m1.received.length - 1]!._tag === "EventsBatch" ||
    m1.received[m1.received.length - 1]!._tag === "SnapshotSync"
      ? (m1.received[m1.received.length - 1] as Extract<ServerMessage, { readonly eventCursor: number }>).eventCursor
      : (m1Init as Extract<ServerMessage, { readonly _tag: "SnapshotSync" }>).eventCursor
  await Effect.runPromise(m1.disconnect())
  assert.equal(raceHub.connectedClientCount(), 1)

  // p2 submits sealed bid -> resolves auction and enters Flow.parallel!
  await runSeeded(
    m2.send({
      _tag: "SubmitCommand",
      commandId: "bid-p2",
      windowId: auctionWindowId,
      actionId: "submitBid",
      payload: { amount: 4 }
    })
  )

  // m1 reconnects directly with sinceEventSeq cursor on connect -> zero duplicate replay (S12)!
  const m1Reconnected = (await Effect.runPromise(
    raceHub.connectClient("tok-p1", { sinceEventSeq: m1CursorBeforeDisconnect })
  ))!
  const initialReconnectMsg = m1Reconnected.received[0]!
  assert.equal(initialReconnectMsg._tag, "SnapshotSync")
  if (initialReconnectMsg._tag === "SnapshotSync") {
    assert.equal(
      initialReconnectMsg.events.every((e) => e.seq > m1CursorBeforeDisconnect),
      true
    )
    assert.equal(
      initialReconnectMsg.events.some((e) => e.type === "AuctionResolved"),
      true
    )
    assert.equal(initialReconnectMsg.pendingWindows.length, 2) // training + betting parallel windows!
  }

  // Part C: Progressive QueryActionChoices over JSON wire on TicTacToe
  const tttSession = await runSeeded(createSession(TicTacToeGame, { seed: 1 }))
  const tttGateway = createMultiplayerGateway(tttSession, {
    sessionId: "ttt-wire",
    authenticator: tokenAuthenticator({
      "tok-x": { clientId: "x", viewer: Viewer.player("X") }
    })
  })
  const tttHub = createLocalTransportHub(tttGateway)
  const xClient = (await Effect.runPromise(tttHub.connectClient("tok-x")))!
  const xWinId =
    xClient.received[0]!._tag === "SnapshotSync"
      ? xClient.received[0]!.pendingWindows[0]!.windowId
      : ""
  const qReply = await runSeeded(
    xClient.send({
      _tag: "QueryActionChoices",
      requestId: "q-1",
      windowId: xWinId,
      actionId: "placeMark",
      partial: { row: 1 }
    })
  )
  assert.equal(qReply[0]!._tag, "ActionChoicesReply")
})

// ---------------------------------------------------------------------------
// 6. Fantasy Racing Manager (Manifesto §6 Full Hybrid Season + Replay + Rollout)
// ---------------------------------------------------------------------------

test("Stage 6: Fantasy Racing Manager composes sealed auction, Flow.parallel training+betting, nested virtual-time Flow.simulate races, and replays identically", async () => {
  const manifest = inspectGame(FantasyRacingGame)
  assert.equal(manifest.merges.length, 1)
  assert.equal(manifest.simulations.length, 1)
  assert.equal(projectGameSummary(FantasyRacingGame).includes("MERGES"), true)

  const session = await runSeeded(createSession(FantasyRacingGame, { seed: 2026 }))

  for (let week = 1; week <= 2; week++) {
    // 1. Private sealed recruitment auction (with withdrawal on week 1)
    let snap = await Effect.runPromise(session.getSnapshot())
    assert.equal(snap.pending.length, 1)
    const aucWin = snap.pending[0]!
    assert.equal(aucWin.specId, "sealedMountAuction")

    await runSeeded(
      session.submit({
        id: `w${week}-bid-p1-initial`,
        windowId: aucWin.windowId,
        playerId: "p1",
        actionId: "submitBid",
        payload: { amount: 2 }
      })
    )
    if (week === 1) {
      await Effect.runPromise(
        session.withdraw({
          id: "w1-bid-p1-withdraw",
          windowId: aucWin.windowId,
          playerId: "p1"
        })
      )
      await runSeeded(
        session.submit({
          id: "w1-bid-p1-final",
          windowId: aucWin.windowId,
          playerId: "p1",
          actionId: "submitBid",
          payload: { amount: 6 }
        })
      )
    }
    await runSeeded(
      session.submit({
        id: `w${week}-bid-p2`,
        windowId: aucWin.windowId,
        playerId: "p2",
        actionId: "submitBid",
        payload: { amount: 4 }
      })
    )

    // 2. Flow.parallel: concurrent training & pari-mutuel betting windows!
    snap = await Effect.runPromise(session.getSnapshot())
    assert.equal(snap.pending.length, 2)
    const trainWin = snap.pending.find((w) => w.parallelBranchId === "training")!
    const betWin = snap.pending.find((w) => w.parallelBranchId === "betting")!

    // Interleave submissions across both parallel branches
    await runSeeded(
      session.submit({
        id: `w${week}-train-p1`,
        windowId: trainWin.windowId,
        playerId: "p1",
        actionId: "setTraining",
        payload: { regimen: "sprint" }
      })
    )
    await runSeeded(
      session.submit({
        id: `w${week}-bet-p2`,
        windowId: betWin.windowId,
        playerId: "p2",
        actionId: "placeBet",
        payload: { backedOwnerId: "p2", stake: 2 }
      })
    )
    await runSeeded(
      session.submit({
        id: `w${week}-bet-p1`,
        windowId: betWin.windowId,
        playerId: "p1",
        actionId: "placeBet",
        payload: { backedOwnerId: "p1", stake: 2 }
      })
    )
    await runSeeded(
      session.submit({
        id: `w${week}-train-p2`,
        windowId: trainWin.windowId,
        playerId: "p2",
        actionId: "setTraining",
        payload: { regimen: "endurance" }
      })
    )
  }

  const finalSnap = await Effect.runPromise(session.getSnapshot())
  const allEvents = await Effect.runPromise(session.getEvents())
  assert.equal(finalSnap.status, "finished")
  assert.equal(finalSnap.world.raceHistory.length, 2)
  assert.equal(finalSnap.virtualTime, 14) // 2 calendar weeks * 7 virtual days
  assert.equal(
    finalSnap.world.raceHistory.every((r) => r.raceDurationSeconds >= 10),
    true
  )
  assert.equal(
    allEvents.some((e) => e.type === "ParallelMerged"),
    true
  )
  assert.equal(
    allEvents.some((e) => e.type === "SimulationCompleted"),
    true
  )
  assert.equal(
    allEvents.some((e) => e.type === "sim:runAutomatedRace:VirtualTimeAdvanced"),
    true
  )

  // Exact replay verification
  const replayLog = await Effect.runPromise(session.getReplayLog())
  const replayed = await Effect.runPromise(replayGame(FantasyRacingGame, replayLog))
  assert.deepEqual(replayed.snapshot.world, finalSnap.world)
  assert.equal(replayed.snapshot.virtualTime, finalSnap.virtualTime)
  assert.deepEqual(replayed.events, allEvents)

  // Isolated multi-window rollouts complete full FantasyRacingGame seasons
  const startSnap = (await runSeeded(initGame(FantasyRacingGame, { seed: 77 }))).snapshot
  const rollout = await Effect.runPromise(
    runRollouts(FantasyRacingGame, startSnap, {
      samples: 3,
      baseSeed: 55,
      maxDecisions: 40,
      policy: randomPolicy(),
      perspectivePlayerId: "p1",
      evaluate: (s, pid) => s.world.managers[pid]!.points * 10 + s.world.managers[pid]!.gold
    })
  )
  assert.equal(rollout.completedSamples, 3)
  assert.equal(legalActionsForPlayer(FantasyRacingGame, startSnap, "p1").length, 1)
})

// ---------------------------------------------------------------------------
// 7. Stage 6 Round 1 Regressions (S1–S13)
// ---------------------------------------------------------------------------

test("Stage 6 Round 1 regressions: S1 nested parallel withdraw, S3 rejected merge event isolation, S5 private interrupt/tick telemetry, S8 shared resumed branch budget, S9 snapshot integrity", async () => {
  const WSchema = Schema.Struct({
    a: Schema.Int,
    b: Schema.Int,
    c: Schema.Int,
    cancelled: Schema.Boolean
  })
  type W = typeof WSchema["Type"]

  const pickA = defineAction<W, { readonly v: number }>({
    id: "pickA",
    description: "Set a",
    paramsSchema: Schema.Struct({ v: Schema.Int }),
    legalPayloads: () => [{ v: 1 }, { v: 2 }],
    apply: (w, _p, p) => ({ world: { ...w, a: p.v } })
  })
  const pickB = defineAction<W, { readonly v: number }>({
    id: "pickB",
    description: "Set b",
    paramsSchema: Schema.Struct({ v: Schema.Int }),
    legalPayloads: () => [{ v: 1 }],
    apply: (w, _p, p) => ({ world: { ...w, b: p.v } })
  })

  // S1: Nested Flow.parallel withdraw persists inner frames so second withdrawal fails
  const NestedParGame = defineGameSync<W>({
    id: "nested-par-withdraw",
    version: "1.0.0",
    description: "Nested parallel withdrawable window",
    worldSchema: WSchema,
    initialWorld: () => ({ a: 0, b: 0, c: 0, cancelled: false }),
    flow: Flow.parallel("outer", {
      mergeId: "order",
      branches: [
        {
          branchId: "outerLeft",
          flow: Flow.parallel("inner", {
            mergeId: "order",
            branches: [
              { branchId: "innerA", flow: Flow.simultaneous("dA", "wA") },
              { branchId: "innerB", flow: Flow.decision("dB", "wB") }
            ]
          })
        },
        { branchId: "outerRight", flow: Flow.decision("dC", "wC") }
      ]
    }),
    actions: [pickA, pickB],
    decisions: [
      {
        id: "wA",
        description: "Withdrawable inner simultaneous",
        participants: () => ["p1", "p2"],
        actions: ["pickA"],
        mode: "simultaneous",
        revisionPolicy: "withdrawable",
        completion: CompletionPolicy.all,
        resolveJoint: (w, subs) => ({
          world: {
            ...w,
            a: subs.reduce((acc, s) => acc + (s.decodedPayload as { v: number }).v, 0)
          }
        })
      },
      { id: "wB", description: "innerB", participants: () => ["p2"], actions: ["pickB"] },
      { id: "wC", description: "outerRight", participants: () => ["p2"], actions: ["pickB"] }
    ],
    merges: [MergePolicy.byBranchOrder<W>({ id: "order", description: "By order" })]
  })

  const nInit = await runSeeded(initGame(NestedParGame, { seed: 1 }))
  const winA = nInit.snapshot.pending.find((w) => w.specId === "wA")!
  const nSub = await runSeeded(
    submitCommand(NestedParGame, nInit.snapshot, {
      id: "sub-1",
      windowId: winA.windowId,
      playerId: "p1",
      actionId: "pickA",
      payload: { v: 1 }
    })
  )
  const nW1 = await Effect.runPromise(
    withdrawSubmission(NestedParGame, nSub.snapshot, {
      id: "w-1",
      windowId: winA.windowId,
      playerId: "p1"
    })
  )
  const nW2 = await Effect.runPromise(
    withdrawSubmission(NestedParGame, nW1.snapshot, {
      id: "w-2",
      windowId: winA.windowId,
      playerId: "p1"
    }).pipe(
      Effect.map(() => null),
      Effect.catch((e) => Effect.succeed(e))
    )
  )
  assert.equal(nW2?._tag, "WithdrawalNotAllowedError")

  // S3: Rejected custom merge mutating branch events cannot mutate committed events
  const MutatingMergeGame = defineGameSync<W>({
    id: "mutating-merge",
    version: "1.0.0",
    description: "Merge mutating event payload before conflict",
    worldSchema: WSchema,
    initialWorld: () => ({ a: 0, b: 0, c: 0, cancelled: false }),
    flow: Flow.parallel("p", {
      mergeId: "badMerge",
      branches: [
        {
          branchId: "b1",
          flow: Flow.sequence("s1", Flow.tick("t1", 1), Flow.decision("d1", "w1"))
        },
        { branchId: "b2", flow: Flow.tick("t2", 2) }
      ]
    }),
    actions: [pickA],
    decisions: [
      { id: "w1", description: "w1", participants: () => ["p1"], actions: ["pickA"] }
    ],
    merges: [
      MergePolicy.custom<W>({
        id: "badMerge",
        description: "Mutates event payload then rejects",
        merge: (_base, branches) => {
          const tickEv = branches[0]!.events.find((e) => e.type === "VirtualTimeAdvanced")
          if (tickEv && tickEv.payload && typeof tickEv.payload === "object") {
            ;(tickEv.payload as Record<string, unknown>)["amount"] = 999
          }
          return { ok: false, conflictingBranches: ["b1", "b2"], reason: "Rejected" }
        }
      })
    ]
  })
  const mInit = await runSeeded(initGame(MutatingMergeGame, { seed: 1 }))
  const committedTick = mInit.events.find((e) => e.type === "VirtualTimeAdvanced")!
  const mFail = await runSeededEither(
    submitCommand(MutatingMergeGame, mInit.snapshot, {
      id: "m1",
      windowId: mInit.snapshot.pending[0]!.windowId,
      playerId: "p1",
      actionId: "pickA",
      payload: { v: 1 }
    })
  )
  assert.equal(mFail.ok, false)
  assert.equal((committedTick.payload as { amount: number }).amount, 1)

  // S5: Private interrupt + conditional tick produces identical public projections on both paths
  const reactAct = defineAction<W, { readonly cancel: boolean }>({
    id: "react",
    description: "Private reaction",
    paramsSchema: Schema.Struct({ cancel: Schema.Boolean }),
    legalPayloads: () => [{ cancel: true }, { cancel: false }],
    apply: (w, _p, params) => ({
      world: { ...w, cancelled: params.cancel }
    })
  })
  const PrivIntGame = defineGameSync<W, { readonly visible: boolean }>({
    id: "priv-interrupt",
    version: "1.0.0",
    description: "Private interrupt with conditional tick",
    worldSchema: WSchema,
    initialWorld: () => ({ a: 0, b: 0, c: 0, cancelled: false }),
    flow: Flow.sequence(
      "root",
      Flow.interrupt("privInt", {
        specId: "privReact",
        cancelledPredicateId: "wasCancelled",
        body: Flow.tick("bodyTick", 10),
        onCancel: Flow.parallel("cancelPar", {
          mergeId: "order",
          branches: [
            { branchId: "x", flow: Flow.tick("tx", 25) },
            { branchId: "y", flow: Flow.tick("ty", 5) }
          ]
        })
      }),
      Flow.complete("done")
    ),
    actions: [reactAct],
    decisions: [
      {
        id: "privReact",
        description: "Private reaction",
        participants: () => ["p1"],
        actions: ["react"],
        visibility: "private"
      }
    ],
    predicates: [
      { id: "wasCancelled", description: "Cancelled", evaluate: (w) => w.cancelled }
    ],
    merges: [MergePolicy.byBranchOrder<W>({ id: "order", description: "Order" })],
    information: {
      hasHiddenState: true,
      observeWorld: () => ({ visible: true })
    }
  })
  const pInit = await runSeeded(initGame(PrivIntGame, { seed: 1 }))
  const pathCancel = await runSeeded(
    submitCommand(PrivIntGame, pInit.snapshot, {
      id: "r1",
      windowId: pInit.snapshot.pending[0]!.windowId,
      playerId: "p1",
      actionId: "react",
      payload: { cancel: true }
    })
  )
  const pathAllow = await runSeeded(
    submitCommand(PrivIntGame, pInit.snapshot, {
      id: "r2",
      windowId: pInit.snapshot.pending[0]!.windowId,
      playerId: "p1",
      actionId: "react",
      payload: { cancel: false }
    })
  )
  const pubCancel = observeSnapshot(
    PrivIntGame,
    pathCancel.snapshot,
    Viewer.public,
    [...pInit.events, ...pathCancel.events]
  )
  const pubAllow = observeSnapshot(
    PrivIntGame,
    pathAllow.snapshot,
    Viewer.public,
    [...pInit.events, ...pathAllow.events]
  )
  assert.deepEqual(pubCancel, pubAllow)
  assert.equal(pubCancel.virtualTime, undefined)
  assert.equal(pathCancel.snapshot.virtualTime, 25)
  assert.equal(pathAllow.snapshot.virtualTime, 10)

  // S8: Resumed parallel branch and parent join share a SINGLE execution budget
  const BudgetJoinGame = defineGameSync<W>({
    id: "budget-join",
    version: "1.0.0",
    description: "Branch steps + join must share budget",
    worldSchema: WSchema,
    initialWorld: () => ({ a: 0, b: 0, c: 0, cancelled: false }),
    flow: Flow.sequence(
      "root",
      Flow.parallel("fork", {
        mergeId: "order",
        branches: [
          {
            branchId: "b1",
            flow: Flow.sequence(
              "seq1",
              Flow.decision("d1", "w1"),
              Flow.tick("t1", 1),
              Flow.tick("t2", 1)
            )
          },
          { branchId: "b2", flow: Flow.tick("t3", 1) }
        ]
      }),
      Flow.complete("done")
    ),
    actions: [pickA],
    decisions: [
      { id: "w1", description: "w1", participants: () => ["p1"], actions: ["pickA"] }
    ],
    merges: [MergePolicy.byBranchOrder<W>({ id: "order", description: "Order" })]
  })
  const bInit = await runSeeded(initGame(BudgetJoinGame, { seed: 1 }))
  // Resuming b1 executes seq1->t1->t2->branch finish (5 steps) + parent Parallel merge + Complete;
  // budget: 3 MUST fail with ExecutionBudgetExceededError!
  const bFail = await runSeededEither(
    submitCommand(
      BudgetJoinGame,
      bInit.snapshot,
      {
        id: "b1-go",
        windowId: bInit.snapshot.pending[0]!.windowId,
        playerId: "p1",
        actionId: "pickA",
        payload: { v: 1 }
      },
      { budget: 3 }
    )
  )
  assert.equal(bFail.ok, false)
  if (!bFail.ok) {
    assert.equal(bFail.error._tag, "ExecutionBudgetExceededError")
  }

  // S9: deserializeSnapshot rejects NaN/Infinity/negative virtualTime and empty/corrupted parallel locals
  for (const badVt of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const badSnap = {
      ...bInit.snapshot,
      virtualTime: badVt
    } as unknown as Json
    const badRes = await Effect.runPromise(
      deserializeSnapshot(BudgetJoinGame, badSnap).pipe(
        Effect.map(() => null),
        Effect.catch((e) => Effect.succeed(e))
      )
    )
    assert.equal(badRes?._tag, "SnapshotDecodeError")
  }
  const emptyBranchSnap = {
    ...bInit.snapshot,
    frames: [
      ...bInit.snapshot.frames.slice(0, -1),
      {
        ...bInit.snapshot.frames[bInit.snapshot.frames.length - 1]!,
        locals: { baseWorld: bInit.snapshot.world, branches: [] }
      }
    ]
  } as unknown as Json
  const badParRes = await Effect.runPromise(
    deserializeSnapshot(BudgetJoinGame, emptyBranchSnap).pipe(
      Effect.map(() => null),
      Effect.catch((e) => Effect.succeed(e))
    )
  )
  assert.equal(badParRes?._tag, "SnapshotDecodeError")
})

test("Stage 6 Round 1 regressions: S2 cross-adapter file CAS, S4/S6/S11/S12 multiplayer & scoped dedup, S7 in-place callback staging, S10 envelope/ack checks, S13 clock & pari-mutuel", async () => {
  // S2: Two independent file store instances racing on the same directory cannot both save rev 2
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ludic-s2-race-"))
  try {
    const storeA = makeJsonFileSessionStore(tmpDir)
    const storeB = makeJsonFileSessionStore(tmpDir)
    const initRec = {
      sessionId: "race-1",
      generationId: "gen-race-1",
      gameId: TicTacToeGame.id,
      gameVersion: TicTacToeGame.version,
      storageRevision: 1,
      snapshot: {},
      events: [],
      initialSnapshot: {},
      advanceInitial: true,
      replayEntries: [],
      acknowledgements: {}
    }
    await Effect.runPromise(storeA.save(initRec, null))
    const rev2A = { ...initRec, storageRevision: 2 }
    const rev2B = { ...initRec, storageRevision: 2 }
    const [resA, resB] = await Promise.all([
      Effect.runPromise(
        storeA.save(rev2A, 1).pipe(
          Effect.map(() => "ok" as const),
          Effect.catch((e) => Effect.succeed(e.code))
        )
      ),
      Effect.runPromise(
        storeB.save(rev2B, 1).pipe(
          Effect.map(() => "ok" as const),
          Effect.catch((e) => Effect.succeed(e.code))
        )
      )
    ])
    assert.deepEqual([resA, resB].sort(), ["VersionConflict", "ok"])
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }

  // S7: In-place mutating action callback + failing save leaves live world unchanged
  const MutWorldSchema = Schema.Struct({ n: Schema.Int })
  type MutW = { n: number }
  const MutGame = defineGameSync<MutW>({
    id: "in-place-mut",
    version: "1.0.0",
    description: "In-place mutating callback test",
    worldSchema: MutWorldSchema as unknown as Schema.Codec<MutW, Json, never, never>,
    initialWorld: () => ({ n: 0 }),
    flow: Flow.decision("d", "w"),
    actions: [
      defineAction<MutW, Record<string, never>>({
        id: "bump",
        description: "Mutates world in place",
        paramsSchema: Schema.Struct({}),
        legalPayloads: () => [{}],
        apply: (world) => {
          world.n += 1 // deliberately mutate input in place!
          return { world }
        }
      })
    ],
    decisions: [{ id: "w", description: "w", participants: () => ["p1"], actions: ["bump"] }]
  })
  const mem = makeMemorySessionStore()
  let shouldFail = false
  const failingStore: SessionStoreService = {
    load: (id) => mem.load(id),
    save: (r, rev) =>
      shouldFail
        ? Effect.fail(new PersistenceError({ sessionId: r.sessionId, code: "StorageFailure", message: "boom" }))
        : mem.save(r, rev),
    delete: (id) => mem.delete(id),
    list: () => mem.list()
  }
  const mutLayer = Layer.merge(ChanceService.seeded, Layer.succeed(SessionStore, failingStore))
  const mutSess = await Effect.runPromise(
    createPersistentSession(MutGame, { sessionId: "mut-1", seed: 1 }).pipe(Effect.provide(mutLayer))
  )
  const mutWinId = (await Effect.runPromise(mutSess.getSnapshot())).pending[0]!.windowId
  shouldFail = true
  const mutFail = await Effect.runPromise(
    mutSess
      .submit({ id: "b1", windowId: mutWinId, playerId: "p1", actionId: "bump", payload: {} })
      .pipe(
        Effect.provide(ChanceService.seeded),
        Effect.map(() => null),
        Effect.catch((e) => Effect.succeed(e))
      )
  )
  assert.equal(mutFail?._tag, "PersistenceError")
  assert.equal((await Effect.runPromise(mutSess.getSnapshot())).world.n, 0)

  // S10: Recovery & fork reject mismatched gameVersion and unsupported acknowledgements
  const rawSaved = (await Effect.runPromise(mem.load("mut-1")))!
  const tamperedStore: SessionStoreService = {
    load: () =>
      Effect.succeed({
        ...rawSaved,
        gameVersion: "9.9.9"
      }),
    save: (r, rev) => mem.save(r, rev),
    delete: (id) => mem.delete(id),
    list: () => mem.list()
  }
  const badVerRec = await Effect.runPromise(
    recoverPersistentSession(MutGame, "mut-1").pipe(
      Effect.provide(Layer.succeed(SessionStore, tamperedStore)),
      Effect.map(() => null),
      Effect.catch((e) => Effect.succeed(e))
    )
  )
  assert.equal(badVerRec?._tag, "SnapshotVersionMismatchError")

  const forgedAckStore: SessionStoreService = {
    load: () =>
      Effect.succeed({
        ...rawSaved,
        acknowledgements: {
          'Command:"p1":forged': {
            requestFingerprint: "fake",
            snapshot: rawSaved.snapshot,
            events: [],
            chanceRecords: []
          }
        }
      }),
    save: (r, rev) => mem.save(r, rev),
    delete: (id) => mem.delete(id),
    list: () => mem.list()
  }
  const forgedRec = await Effect.runPromise(
    recoverPersistentSession(MutGame, "mut-1").pipe(
      Effect.provide(Layer.succeed(SessionStore, forgedAckStore)),
      Effect.map(() => null),
      Effect.catch((e) => Effect.succeed(e))
    )
  )
  assert.equal(forgedRec?._tag, "PersistenceError")

  // S4 + S6 + S11 + S12: Immutable principal, host-only deadline, player-scoped dedup, delivery isolation
  const tttSession = await runSeeded(createSession(TicTacToeGame, { seed: 1 }))
  const rawTokens = {
    "tok-x": { clientId: "cx", viewer: Viewer.player("X"), isHost: false },
    "tok-o": { clientId: "co", viewer: Viewer.player("O") },
    "tok-priv": { clientId: "cp", viewer: Viewer.privileged }
  }
  const auth = tokenAuthenticator(rawTokens)
  // Mutating caller's token object after creating authenticator must NOT grant host privileges (S4)
  rawTokens["tok-x"].isHost = true
  const gw = createMultiplayerGateway(tttSession, {
    sessionId: "ttt-hardened",
    authenticator: auth
  })

  // Privileged non-host cannot trigger deadlines (S4)
  const privDl = await runSeeded(
    gw.handleMessage("tok-priv", {
      _tag: "TriggerDeadline",
      deadlineId: "d1",
      windowId: "w",
      observedAtMs: 100
    })
  )
  assert.equal(privDl[0]!._tag, "ErrorReply")
  if (privDl[0]!._tag === "ErrorReply") {
    assert.equal(privDl[0]!.code, "UnauthorizedParticipantError")
  }

  // Delivery failure on one slot must NOT block ack or other healthy slots (S11)
  const xMsgs: ServerMessage[] = []
  const oMsgs: ServerMessage[] = []
  let failOnBatch = false
  const flakyConn = (await Effect.runPromise(
    gw.connect("tok-priv", (m) => {
      if (m._tag === "EventsBatch" && failOnBatch) {
        throw new Error("Simulated socket drop")
      }
    })
  ))!
  assert.notEqual(flakyConn, null)
  const xConn = (await Effect.runPromise(gw.connect("tok-x", (m) => xMsgs.push(m))))!
  const oConn = (await Effect.runPromise(gw.connect("tok-o", (m) => oMsgs.push(m))))!

  // Failed initial sync does not leak a registered slot (S11)
  const countBeforeBadConnect = gw.connectedClientCount()
  const badConnect = await Effect.runPromise(
    gw.connect("tok-o", () => {
      throw new Error("Handshake failed")
    })
  )
  assert.equal(badConnect, null)
  assert.equal(gw.connectedClientCount(), countBeforeBadConnect)

  // S6: Player X submits with commandId "shared-1", then Player O ALSO submits with commandId "shared-1"
  failOnBatch = true
  const win0 = (await Effect.runPromise(tttSession.getSnapshot())).pending[0]!.windowId
  const xAck = await runSeeded(
    xConn.send({
      _tag: "SubmitCommand",
      commandId: "shared-1",
      windowId: win0,
      actionId: "placeMark",
      payload: { row: 0, col: 0 }
    })
  )
  assert.equal(xAck[0]!._tag, "CommandAck")
  assert.equal(oMsgs.some((m) => m._tag === "EventsBatch"), true)

  // X reusing "shared-1" with DIFFERENT payload fails instead of silently deduplicating (S6)
  const xConflict = await runSeeded(
    xConn.send({
      _tag: "SubmitCommand",
      commandId: "shared-1",
      windowId: win0,
      actionId: "placeMark",
      payload: { row: 2, col: 2 }
    })
  )
  assert.equal(xConflict[0]!._tag, "ErrorReply")

  // O using the same commandId "shared-1" executes normally (player-scoped dedup, S6)!
  const win1 = (await Effect.runPromise(tttSession.getSnapshot())).pending[0]!.windowId
  const oAck = await runSeeded(
    oConn.send({
      _tag: "SubmitCommand",
      commandId: "shared-1",
      windowId: win1,
      actionId: "placeMark",
      payload: { row: 1, col: 1 }
    })
  )
  assert.equal(oAck[0]!._tag, "CommandAck")
  if (oAck[0]!._tag === "CommandAck") {
    assert.equal(oAck[0]!.deduplicated, false)
  }

  // S12: Reconnect with stale higher cursor after restoreSnapshot triggers cursorReset
  const savedSnap = await Effect.runPromise(tttSession.exportSnapshot())
  await Effect.runPromise(tttSession.restoreSnapshot(savedSnap))
  const resetMsgs: ServerMessage[] = []
  const resetConn = (await Effect.runPromise(
    gw.connect("tok-x", (m) => resetMsgs.push(m), { sinceEventSeq: 999 })
  ))!
  assert.notEqual(resetConn, null)
  assert.equal(resetMsgs[0]!._tag, "SnapshotSync")
  if (resetMsgs[0]!._tag === "SnapshotSync") {
    assert.equal(resetMsgs[0]!.cursorReset, true)
  }

  // S13: Fantasy Skirmish configurable wall-clock startTimeMs & Fantasy Racing true pari-mutuel pool payout + betting deadline
  const hostSkirmish = makeFantasySkirmishGame({ startTimeMs: 1_700_000_000_000 })
  const skInit = await runSeeded(initGame(hostSkirmish, { seed: 1 }))
  const skAfterStrike = await runSeeded(
    submitCommand(hostSkirmish, skInit.snapshot, {
      id: "sk1",
      windowId: skInit.snapshot.pending[0]!.windowId,
      playerId: "p1",
      actionId: "strike",
      payload: {}
    })
  )
  assert.equal(skAfterStrike.snapshot.pending[0]!.deadlineAtMs, 1_700_000_005_000)

  const singlePoolRacing = makeFantasyRacingGame({ maxRounds: 1, startTimeMs: 1000, bettingTimeoutMs: 5000 })
  const rInit = await runSeeded(initGame(singlePoolRacing, { seed: 3 }))
  // Both pass auction (0g)
  const rAuc1 = await runSeeded(
    submitCommand(singlePoolRacing, rInit.snapshot, {
      id: "a1",
      windowId: rInit.snapshot.pending[0]!.windowId,
      playerId: "p1",
      actionId: "submitBid",
      payload: { amount: 0 }
    })
  )
  const rAuc2 = await runSeeded(
    submitCommand(singlePoolRacing, rAuc1.snapshot, {
      id: "a2",
      windowId: rInit.snapshot.pending[0]!.windowId,
      playerId: "p2",
      actionId: "submitBid",
      payload: { amount: 0 }
    })
  )
  const trainW = rAuc2.snapshot.pending.find((w) => w.parallelBranchId === "training")!
  const betW = rAuc2.snapshot.pending.find((w) => w.parallelBranchId === "betting")!
  assert.equal(betW.deadlineAtMs, 6000)

  // Only p1 places a 2g bet on p1; p2 times out (0g) via betting deadline!
  // Total pool = 2g -> payout can NEVER exceed totalPool (2g)!
  const rB1 = await runSeeded(
    submitCommand(singlePoolRacing, rAuc2.snapshot, {
      id: "b1",
      windowId: betW.windowId,
      playerId: "p1",
      actionId: "placeBet",
      payload: { backedOwnerId: "p1", stake: 2 }
    })
  )
  const rB2 = await runSeeded(
    triggerDeadline(singlePoolRacing, rB1.snapshot, {
      id: "bdl",
      windowId: betW.windowId,
      observedAtMs: 6000
    })
  )
  const rT1 = await runSeeded(
    submitCommand(singlePoolRacing, rB2.snapshot, {
      id: "t1",
      windowId: trainW.windowId,
      playerId: "p1",
      actionId: "setTraining",
      payload: { regimen: "sprint" }
    })
  )
  const rT2 = await runSeeded(
    submitCommand(singlePoolRacing, rT1.snapshot, {
      id: "t2",
      windowId: trainW.windowId,
      playerId: "p2",
      actionId: "setTraining",
      payload: { regimen: "rest" }
    })
  )
  const settledEv = rT2.events.find((e) => e.type === "RaceSettled")!
  const settledPayload = settledEv.payload as {
    readonly totalPool: number
    readonly payouts: Record<string, number>
  }
  assert.equal(settledPayload.totalPool, 2)
  const totalPaid = Object.values(settledPayload.payouts).reduce((a, b) => a + b, 0)
  assert.ok(totalPaid <= settledPayload.totalPool)
})

// ---------------------------------------------------------------------------
// 8. Stage 6 Round 2 Regressions (S14–S23)
// ---------------------------------------------------------------------------

test("Stage 6 Round 2 regressions: S14 public tick projection, S18 codec-backed Date merge, S19 cursor & decision binding, S23 racing clock replay", async () => {
  // S14: Privileged tick (+25) followed by public tick (+10) must NOT leak 25->35 in public event
  const ClockSchema = Schema.Struct({ done: Schema.Boolean })
  const MixedTickGame = defineGameSync({
    id: "mixed-tick",
    version: "1.0.0",
    description: "Private tick followed by public tick",
    worldSchema: ClockSchema,
    initialWorld: () => ({ done: false }),
    flow: Flow.sequence(
      "root",
      Flow.tick("secretTick", 25, { visibility: "privileged" }),
      Flow.tick("publicTick", 10),
      Flow.complete("done")
    ),
    actions: [],
    decisions: []
  })
  const mtRes = await runSeeded(initGame(MixedTickGame, { seed: 1 }))
  const pubObs = observeSnapshot(MixedTickGame, mtRes.snapshot, Viewer.public, mtRes.events)
  const privObs = observeSnapshot(MixedTickGame, mtRes.snapshot, Viewer.privileged, mtRes.events)
  assert.equal(pubObs.virtualTime, 10)
  assert.equal(privObs.virtualTime, 35)
  const pubTickEvs = pubObs.events.filter((e) => e.type === "VirtualTimeAdvanced")
  assert.equal(pubTickEvs.length, 1)
  assert.deepEqual(pubTickEvs[0]!.payload, {
    instructionId: "publicTick",
    amount: 10,
    previousVirtualTime: 0,
    virtualTime: 10
  })
  const privTickEvs = privObs.events.filter((e) => e.type === "VirtualTimeAdvanced")
  assert.equal(privTickEvs.length, 2)
  assert.deepEqual(privTickEvs[1]!.payload, {
    instructionId: "publicTick",
    amount: 10,
    previousVirtualTime: 25,
    virtualTime: 35
  })

  // S18: Built-in parallel merges preserve changes to codec-backed Schema.DateFromString fields
  const DateWorldSchema = Schema.Struct({
    updatedAt: Schema.DateFromString,
    label: Schema.String
  }) as unknown as Schema.Codec<{ readonly updatedAt: Date; readonly label: string }, Json, never, never>
  type DW = { readonly updatedAt: Date; readonly label: string }
  const DateParGame = defineGameSync<DW>({
    id: "date-par",
    version: "1.0.0",
    description: "Codec-backed Date field updated in parallel branch",
    worldSchema: DateWorldSchema,
    initialWorld: () => ({
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      label: "init"
    }),
    flow: Flow.sequence(
      "root",
      Flow.parallel("p", {
        mergeId: "disjoint",
        branches: [
          { branchId: "bDate", flow: Flow.transition("tDate", "bumpDate") },
          { branchId: "bLabel", flow: Flow.transition("tLabel", "setLabel") }
        ]
      }),
      Flow.complete("done")
    ),
    actions: [],
    decisions: [],
    transitions: [
      {
        id: "bumpDate",
        description: "Update Date field",
        apply: (w) => ({
          world: { ...w, updatedAt: new Date("2026-06-15T12:00:00.000Z") }
        })
      },
      {
        id: "setLabel",
        description: "Update label field",
        apply: (w) => ({ world: { ...w, label: "updated" } })
      }
    ],
    merges: [MergePolicy.disjointFields<DW>({ id: "disjoint", description: "Disjoint" })]
  })
  const dRes = await runSeeded(initGame(DateParGame, { seed: 1 }))
  assert.equal(dRes.snapshot.world.updatedAt.toISOString(), "2026-06-15T12:00:00.000Z")
  assert.equal(dRes.snapshot.world.label, "updated")

  // S19: deserializeSnapshot rejects out-of-bounds cursor and unknown/mismatched specId
  const tttInit = await runSeeded(initGame(TicTacToeGame, { seed: 1 }))
  const badCursorSnap = {
    ...tttInit.snapshot,
    frames: tttInit.snapshot.frames.map((f, idx) =>
      idx === tttInit.snapshot.frames.length - 1 ? { ...f, cursor: 999 } : f
    )
  } as unknown as Json
  const badCursorErr = await Effect.runPromise(
    deserializeSnapshot(TicTacToeGame, badCursorSnap).pipe(
      Effect.map(() => null),
      Effect.catch((e) => Effect.succeed(e))
    )
  )
  assert.equal(badCursorErr?._tag, "SnapshotDecodeError")

  const badSpecSnap = {
    ...tttInit.snapshot,
    pending: [{ ...tttInit.snapshot.pending[0]!, specId: "unknownSpec" }]
  } as unknown as Json
  const badSpecErr = await Effect.runPromise(
    deserializeSnapshot(TicTacToeGame, badSpecSnap).pipe(
      Effect.map(() => null),
      Effect.catch((e) => Effect.succeed(e))
    )
  )
  assert.equal(badSpecErr?._tag, "SnapshotDecodeError")

  // S23: Replay log created with custom Fantasy Racing betting clock replays under default FantasyRacingGame
  const customRacing = makeFantasyRacingGame({
    maxRounds: 1,
    startTimeMs: 1000,
    bettingTimeoutMs: 5000
  })
  const customSess = await runSeeded(createSession(customRacing, { seed: 5 }))
  let cSnap = await Effect.runPromise(customSess.getSnapshot())
  await runSeeded(
    customSess.submit({
      id: "a1",
      windowId: cSnap.pending[0]!.windowId,
      playerId: "p1",
      actionId: "submitBid",
      payload: { amount: 0 }
    })
  )
  await runSeeded(
    customSess.submit({
      id: "a2",
      windowId: cSnap.pending[0]!.windowId,
      playerId: "p2",
      actionId: "submitBid",
      payload: { amount: 0 }
    })
  )
  cSnap = await Effect.runPromise(customSess.getSnapshot())
  const customBetW = cSnap.pending.find((w) => w.parallelBranchId === "betting")!
  const customTrainW = cSnap.pending.find((w) => w.parallelBranchId === "training")!
  assert.equal(customBetW.deadlineAtMs, 6000)
  await runSeeded(
    customSess.triggerDeadline({
      id: "dl-custom",
      windowId: customBetW.windowId,
      observedAtMs: 6000
    })
  )
  await runSeeded(
    customSess.submit({
      id: "t1",
      windowId: customTrainW.windowId,
      playerId: "p1",
      actionId: "setTraining",
      payload: { regimen: "rest" }
    })
  )
  await runSeeded(
    customSess.submit({
      id: "t2",
      windowId: customTrainW.windowId,
      playerId: "p2",
      actionId: "setTraining",
      payload: { regimen: "rest" }
    })
  )
  const customLog = await Effect.runPromise(customSess.getReplayLog())
  // Replay against the DEFAULT FantasyRacingGame (same id/version!) succeeds!
  const replayedUnderDefault = await Effect.runPromise(
    replayGame(FantasyRacingGame, customLog)
  )
  assert.deepEqual(
    replayedUnderDefault.snapshot.world,
    (await Effect.runPromise(customSess.getSnapshot())).world
  )
})

test("Stage 6 Round 2 regressions: S15 uninterruptible commit, S16 dead-PID lock recovery, S17 delete+recreate generation conflict, S20 tampered ack rejection, S21/S22 delivery & timelineId", async () => {
  // S15: Interrupting a fiber while async store.save is in flight keeps live handle & store in sync
  const backing = makeMemorySessionStore()
  let saveStarted!: () => void
  const saveStartedPromise = new Promise<void>((r) => {
    saveStarted = r
  })
  const slowStore: SessionStoreService = {
    load: (id) => backing.load(id),
    save: (rec, rev, gen) =>
      rec.storageRevision === 2
        ? Effect.tryPromise({
            try: async () => {
              saveStarted()
              await new Promise((r) => setTimeout(r, 30))
              return await Effect.runPromise(backing.save(rec, rev, gen))
            },
            catch: (e) =>
              e instanceof PersistenceError
                ? e
                : new PersistenceError({
                    sessionId: rec.sessionId,
                    code: "StorageFailure",
                    message: String(e)
                  })
          })
        : backing.save(rec, rev, gen),
    delete: (id) => backing.delete(id),
    list: () => backing.list()
  }
  const slowLayer = Layer.merge(ChanceService.seeded, Layer.succeed(SessionStore, slowStore))
  const s15Sess = await Effect.runPromise(
    createPersistentSession(TicTacToeGame, { sessionId: "s15-int", seed: 1 }).pipe(
      Effect.provide(slowLayer)
    )
  )
  const s15Win = (await Effect.runPromise(s15Sess.getSnapshot())).pending[0]!.windowId
  const submitFiber = Effect.runFork(
    s15Sess
      .submit({
        id: "m1",
        windowId: s15Win,
        playerId: "X",
        actionId: "placeMark",
        payload: { row: 0, col: 0 }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )
  await saveStartedPromise
  await Effect.runPromise(Fiber.interrupt(submitFiber))
  // Both storage and live handle committed rev 2 cleanly!
  const storedAfterInt = (await Effect.runPromise(backing.load("s15-int")))!
  assert.equal(storedAfterInt.storageRevision, 2)
  assert.equal(await Effect.runPromise(s15Sess.getStorageRevision()), 2)

  // S16: Stranded dead-PID lockfile is reaped immediately without 5s timeout
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ludic-s16-lock-"))
  try {
    const fsStore = makeJsonFileSessionStore(tmpDir, { lockTimeoutMs: 1000 })
    // Plant a lockfile owned by a guaranteed dead PID in the dedicated .locks/ directory
    await fs.mkdir(path.join(tmpDir, ".locks"), { recursive: true })
    await fs.writeFile(
      path.join(tmpDir, ".locks", `${encodeSessionFileKey("dead-sess")}.lock`),
      JSON.stringify({ pid: 999999999, token: "dead-tok", at: Date.now() }),
      "utf8"
    )
    const t0 = Date.now()
    const saved = await Effect.runPromise(
      fsStore.save(
        {
          sessionId: "dead-sess",
          generationId: "gen-dead-1",
          gameId: TicTacToeGame.id,
          gameVersion: TicTacToeGame.version,
          storageRevision: 1,
          snapshot: {},
          events: [],
          initialSnapshot: {},
          advanceInitial: true,
          replayEntries: [],
          acknowledgements: {}
        },
        null
      )
    )
    assert.equal(saved.storageRevision, 1)
    assert.ok(Date.now() - t0 < 800)

    // S17 (fs store): Delete and recreate session at rev 1 -> old handle cannot overwrite replacement
    const fsLayer = Layer.merge(ChanceService.seeded, Layer.succeed(SessionStore, fsStore))
    const oldFsSess = await Effect.runPromise(
      createPersistentSession(TicTacToeGame, { sessionId: "recreate-fs", seed: 1 }).pipe(
        Effect.provide(fsLayer)
      )
    )
    await Effect.runPromise(fsStore.delete("recreate-fs"))
    const newFsSess = await Effect.runPromise(
      createPersistentSession(TicTacToeGame, { sessionId: "recreate-fs", seed: 2 }).pipe(
        Effect.provide(fsLayer)
      )
    )
    assert.notEqual(oldFsSess.generationId, newFsSess.generationId)
    const oldWin = (await Effect.runPromise(oldFsSess.getSnapshot())).pending[0]!.windowId
    const staleOverwrite = await Effect.runPromise(
      oldFsSess
        .submit({
          id: "stale-1",
          windowId: oldWin,
          playerId: "X",
          actionId: "placeMark",
          payload: { row: 0, col: 0 }
        })
        .pipe(
          Effect.provide(ChanceService.seeded),
          Effect.map(() => null),
          Effect.catch((e) => Effect.succeed(e))
        )
    )
    assert.equal(staleOverwrite?._tag, "PersistenceError")
    if (staleOverwrite?._tag === "PersistenceError") {
      assert.equal(staleOverwrite.code, "VersionConflict")
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }

  // S17 (memory store) + S20 (tampered ack result with real fingerprint rejected!)
  const memStore = makeMemorySessionStore()
  const memLayer = Layer.merge(ChanceService.seeded, Layer.succeed(SessionStore, memStore))
  const origMem = await Effect.runPromise(
    createPersistentSession(TicTacToeGame, { sessionId: "recreate-mem", seed: 1 }).pipe(
      Effect.provide(memLayer)
    )
  )
  const memWin0 = (await Effect.runPromise(origMem.getSnapshot())).pending[0]!.windowId
  await Effect.runPromise(
    origMem
      .submit({
        id: "m-1",
        windowId: memWin0,
        playerId: "X",
        actionId: "placeMark",
        payload: { row: 0, col: 0 }
      })
      .pipe(Effect.provide(ChanceService.seeded))
  )

  // S20: Tamper with ack snapshot/events while keeping exact real requestFingerprint
  const savedRec = (await Effect.runPromise(memStore.load("recreate-mem")))!
  const realAckKey = Object.keys(savedRec.acknowledgements)[0]!
  const realAck = savedRec.acknowledgements[realAckKey]!
  const tamperedAckStore: SessionStoreService = {
    load: () =>
      Effect.succeed({
        ...savedRec,
        acknowledgements: {
          [realAckKey]: {
            ...realAck,
            snapshot: savedRec.initialSnapshot, // pre-command snapshot!
            events: []
          }
        }
      }),
    save: (r, rev, gen) => memStore.save(r, rev, gen),
    delete: (id) => memStore.delete(id),
    list: () => memStore.list()
  }
  const s20RecErr = await Effect.runPromise(
    recoverPersistentSession(TicTacToeGame, "recreate-mem").pipe(
      Effect.provide(Layer.succeed(SessionStore, tamperedAckStore)),
      Effect.map(() => null),
      Effect.catch((e) => Effect.succeed(e))
    )
  )
  assert.equal(s20RecErr?._tag, "PersistenceError")
  const s20ForkErr = await Effect.runPromise(
    forkPersistentSession(TicTacToeGame, "recreate-mem", "recreate-fork").pipe(
      Effect.provide(Layer.succeed(SessionStore, tamperedAckStore)),
      Effect.map(() => null),
      Effect.catch((e) => Effect.succeed(e))
    )
  )
  assert.equal(s20ForkErr?._tag, "PersistenceError")

  // S17 (memory store delete+recreate)
  const oldMemHandle = await Effect.runPromise(
    createPersistentSession(TicTacToeGame, { sessionId: "mem-gen", seed: 1 }).pipe(
      Effect.provide(memLayer)
    )
  )
  await Effect.runPromise(memStore.delete("mem-gen"))
  await Effect.runPromise(
    createPersistentSession(TicTacToeGame, { sessionId: "mem-gen", seed: 2 }).pipe(
      Effect.provide(memLayer)
    )
  )
  const oldMemWin = (await Effect.runPromise(oldMemHandle.getSnapshot())).pending[0]!.windowId
  const memGenConflict = await Effect.runPromise(
    oldMemHandle
      .submit({
        id: "old-write",
        windowId: oldMemWin,
        playerId: "X",
        actionId: "placeMark",
        payload: { row: 0, col: 0 }
      })
      .pipe(
        Effect.provide(ChanceService.seeded),
        Effect.map(() => null),
        Effect.catch((e) => Effect.succeed(e))
      )
  )
  assert.equal(memGenConflict?._tag, "PersistenceError")

  // S21 + S22: Failed Sync delivery keeps old cursor; async rejected connect does not leak slot; restoreSnapshot emits cursorReset + new timelineId!
  const mpSession = await runSeeded(createSession(TicTacToeGame, { seed: 1 }))
  const mpGw = createMultiplayerGateway(mpSession, {
    sessionId: "mp-s21-s22",
    authenticator: tokenAuthenticator({
      "tok-x": { clientId: "x", viewer: Viewer.player("X") },
      "tok-o": { clientId: "o", viewer: Viewer.player("O") }
    })
  })

  // S21: Async rejecting initial connect does not register slot or trigger unhandled rejection
  const asyncRejected = await Effect.runPromise(
    mpGw.connect("tok-x", async () => {
      throw new Error("Async socket rejected")
    })
  )
  assert.equal(asyncRejected, null)
  assert.equal(mpGw.connectedClientCount(), 0)

  // S21: Throwing Sync callback must NOT advance cursor
  const oEvents: ServerMessage[] = []
  let failNextSync = false
  let failNextBatch = false
  const oConn = (await Effect.runPromise(
    mpGw.connect("tok-o", (m) => {
      if (m._tag === "SnapshotSync" && failNextSync) {
        throw new Error("Sync delivery dropped")
      }
      if (m._tag === "EventsBatch" && failNextBatch) {
        throw new Error("Batch delivery dropped")
      }
      oEvents.push(m)
    })
  ))!
  const xConn = (await Effect.runPromise(mpGw.connect("tok-x", () => undefined)))!
  const initSyncO = oEvents[0]!
  assert.equal(initSyncO._tag, "SnapshotSync")
  const origTimelineId =
    initSyncO._tag === "SnapshotSync" ? initSyncO.timelineId : ""
  const initCursorO =
    initSyncO._tag === "SnapshotSync" ? initSyncO.eventCursor : 0

  // Submit m1 while oConn's batch fails, then call Sync while oConn's Sync fails -> cursor MUST remain at initCursorO!
  const snapBeforeRestore = await Effect.runPromise(mpSession.exportSnapshot())
  const w0 = (await Effect.runPromise(mpSession.getSnapshot())).pending[0]!.windowId
  failNextBatch = true
  await runSeeded(
    xConn.send({
      _tag: "SubmitCommand",
      commandId: "m1",
      windowId: w0,
      actionId: "placeMark",
      payload: { row: 0, col: 0 }
    })
  )
  failNextBatch = false
  failNextSync = true
  await runSeeded(oConn.send({ _tag: "Sync", sinceEventSeq: initCursorO }))
  failNextSync = false

  // Next healthy move (m2) -> oConn's EventsBatch MUST include the missed events starting at initCursorO + 1 (S21)!
  const w1 = (await Effect.runPromise(mpSession.getSnapshot())).pending[0]!.windowId
  await runSeeded(
    oConn.send({
      _tag: "SubmitCommand",
      commandId: "m2",
      windowId: w1,
      actionId: "placeMark",
      payload: { row: 1, col: 1 }
    })
  )
  const batchAfterM2 = [...oEvents]
    .reverse()
    .find((m): m is Extract<ServerMessage, { readonly _tag: "EventsBatch" }> => m._tag === "EventsBatch")!
  assert.equal(batchAfterM2.events[0]!.seq, initCursorO + 1)
  const cursorBeforeRestore = batchAfterM2.eventCursor

  // Restore snapshot -> replaces timeline and IMMEDIATELY notifies active clients with cursorReset: true (S22, S31)!
  await Effect.runPromise(mpSession.restoreSnapshot(snapBeforeRestore))
  const restoreBatchO = oEvents[oEvents.length - 1]!
  assert.equal(restoreBatchO._tag, "EventsBatch")
  if (restoreBatchO._tag === "EventsBatch") {
    assert.equal(restoreBatchO.cursorReset, true)
    assert.notEqual(restoreBatchO.timelineId, origTimelineId)
    assert.equal(restoreBatchO.events.length, 0)
  }

  const rw0 = (await Effect.runPromise(mpSession.getSnapshot())).pending[0]!.windowId
  await runSeeded(
    xConn.send({
      _tag: "SubmitCommand",
      commandId: "rm1",
      windowId: rw0,
      actionId: "placeMark",
      payload: { row: 2, col: 2 }
    })
  )

  const latestBatchO = oEvents[oEvents.length - 1]!
  assert.equal(latestBatchO._tag, "EventsBatch")
  if (latestBatchO._tag === "EventsBatch") {
    assert.notEqual(latestBatchO.timelineId, origTimelineId)
    assert.equal(latestBatchO.events[0]!.seq, 1)
  }

  // Grow replacement timeline past cursorBeforeRestore, then reconnect with old timelineId -> MUST reset and send full replacement history (S22)!
  const rw1 = (await Effect.runPromise(mpSession.getSnapshot())).pending[0]!.windowId
  await runSeeded(
    oConn.send({
      _tag: "SubmitCommand",
      commandId: "rm2",
      windowId: rw1,
      actionId: "placeMark",
      payload: { row: 0, col: 1 }
    })
  )
  const rw2 = (await Effect.runPromise(mpSession.getSnapshot())).pending[0]!.windowId
  await runSeeded(
    xConn.send({
      _tag: "SubmitCommand",
      commandId: "rm3",
      windowId: rw2,
      actionId: "placeMark",
      payload: { row: 2, col: 1 }
    })
  )
  const rw3 = (await Effect.runPromise(mpSession.getSnapshot())).pending[0]!.windowId
  await runSeeded(
    oConn.send({
      _tag: "SubmitCommand",
      commandId: "rm4",
      windowId: rw3,
      actionId: "placeMark",
      payload: { row: 1, col: 0 }
    })
  )
  const reconnectedMsgs: ServerMessage[] = []
  await Effect.runPromise(
    mpGw.connect("tok-x", (m) => reconnectedMsgs.push(m), {
      sinceEventSeq: cursorBeforeRestore,
      timelineId: origTimelineId
    })
  )
  const recSync = reconnectedMsgs[0]!
  assert.equal(recSync._tag, "SnapshotSync")
  if (recSync._tag === "SnapshotSync") {
    assert.equal(recSync.cursorReset, true)
    assert.equal(recSync.events[0]!.seq, 1)
    assert.ok(recSync.eventCursor > cursorBeforeRestore)
  }
})

// ---------------------------------------------------------------------------
// 9. Stage 6 Round 3 Regressions (S24–S31)
// ---------------------------------------------------------------------------

test("Stage 6 Round 3 regressions: S24/S25 file lock ownership & namespace, S26 renamed codec keys merge, S27 restore decision metadata, S28/S29 replay staging & budgets, S30/S31 serialized async delivery & standalone restore", async () => {
  // S24 + S25: staleLockMs: 0 never breaks CAS; `.lock-match` and `match.json` never collide
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ludic-s24-s25-"))
  try {
    const storeA = makeJsonFileSessionStore(tmpDir, { staleLockMs: 0 })
    const storeB = makeJsonFileSessionStore(tmpDir, { staleLockMs: 0 })
    const baseRec = {
      sessionId: "cas-zero-stale",
      generationId: "gen-cas-1",
      gameId: TicTacToeGame.id,
      gameVersion: TicTacToeGame.version,
      storageRevision: 1,
      snapshot: { v: 1 },
      events: [],
      initialSnapshot: { v: 1 },
      advanceInitial: true,
      replayEntries: [],
      acknowledgements: {}
    }
    await Effect.runPromise(storeA.save(baseRec, null))
    const [rA, rB] = await Promise.all([
      Effect.runPromise(
        storeA.save({ ...baseRec, storageRevision: 2, snapshot: { v: 2 } }, 1).pipe(
          Effect.map(() => "ok" as const),
          Effect.catch((e) => Effect.succeed(e.code))
        )
      ),
      Effect.runPromise(
        storeB.save({ ...baseRec, storageRevision: 2, snapshot: { v: 3 } }, 1).pipe(
          Effect.map(() => "ok" as const),
          Effect.catch((e) => Effect.succeed(e.code))
        )
      )
    ])
    assert.deepEqual([rA, rB].sort(), ["VersionConflict", "ok"])

    // S25: Saving `.lock-match` then `match.json` keeps BOTH intact
    await Effect.runPromise(
      storeA.save({ ...baseRec, sessionId: ".lock-match", generationId: "g-lm" }, null)
    )
    await Effect.runPromise(
      storeA.save({ ...baseRec, sessionId: "match.json", generationId: "g-mj" }, null)
    )
    const loadedLm = await Effect.runPromise(storeA.load(".lock-match"))
    const loadedMj = await Effect.runPromise(storeA.load("match.json"))
    assert.equal(loadedLm?.sessionId, ".lock-match")
    assert.equal(loadedMj?.sessionId, "match.json")
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }

  // S26: Both built-in parallel merge policies preserve changes when codec renames fields (Schema.encodeKeys)
  const RenamedSchema = Schema.Struct({
    score: Schema.Int,
    tag: Schema.String
  }).pipe(Schema.encodeKeys({ score: "encoded_score", tag: "encoded_tag" })) as unknown as Schema.Codec<
    { readonly score: number; readonly tag: string },
    Json,
    never,
    never
  >
  type RW = { readonly score: number; readonly tag: string }
  for (const mergeSpec of [
    MergePolicy.disjointFields<RW>({ id: "m", description: "Disjoint" }),
    MergePolicy.byBranchOrder<RW>({ id: "m", description: "Order" })
  ]) {
    const RenamedGame = defineGameSync<RW>({
      id: "renamed-merge",
      version: "1.0.0",
      description: "Codec-renamed field updated in parallel branch",
      worldSchema: RenamedSchema,
      initialWorld: () => ({ score: 0, tag: "a" }),
      flow: Flow.sequence(
        "root",
        Flow.parallel("p", {
          mergeId: "m",
          branches: [
            { branchId: "b1", flow: Flow.transition("t1", "incScore") },
            { branchId: "b2", flow: Flow.transition("t2", "setTag") }
          ]
        }),
        Flow.complete("done")
      ),
      actions: [],
      decisions: [],
      transitions: [
        { id: "incScore", description: "Inc score", apply: (w) => ({ world: { ...w, score: w.score + 1 } }) },
        { id: "setTag", description: "Set tag", apply: (w) => ({ world: { ...w, tag: "b" } }) }
      ],
      merges: [mergeSpec]
    })
    const r = await runSeeded(initGame(RenamedGame, { seed: 1 }))
    assert.deepEqual(r.snapshot.world, { score: 1, tag: "b" })
  }

  // S27: deserializeSnapshot rejects tampered pending participants on waiting Tic-tac-toe snapshot
  const tInit = await runSeeded(initGame(TicTacToeGame, { seed: 1 }))
  const wrongParticipantSnap = {
    ...tInit.snapshot,
    pending: [{ ...tInit.snapshot.pending[0]!, participants: ["O"] }]
  } as unknown as Json
  const s27Err = await Effect.runPromise(
    deserializeSnapshot(TicTacToeGame, wrongParticipantSnap).pipe(
      Effect.map(() => null),
      Effect.catch((e) => Effect.succeed(e))
    )
  )
  assert.equal(s27Err?._tag, "SnapshotDecodeError")

  // S28: In-place mutating action across 2 commands preserves exact historical acks on recover & fork
  const MutSchema = Schema.Struct({ n: Schema.Int })
  type MutW = { n: number }
  const TwoBumpGame = defineGameSync<MutW>({
    id: "two-bumps",
    version: "1.0.0",
    description: "Two sequential in-place bumps",
    worldSchema: MutSchema as unknown as Schema.Codec<MutW, Json, never, never>,
    initialWorld: () => ({ n: 0 }),
    flow: Flow.sequence("r", Flow.decision("d1", "w"), Flow.decision("d2", "w"), Flow.complete("c")),
    actions: [
      defineAction<MutW, Record<string, never>>({
        id: "bump",
        description: "In-place bump",
        paramsSchema: Schema.Struct({}),
        legalPayloads: () => [{}],
        apply: (world) => {
          world.n += 1
          return { world }
        }
      })
    ],
    decisions: [{ id: "w", description: "w", participants: () => ["p1"], actions: ["bump"] }]
  })
  const s28Store = makeMemorySessionStore()
  const s28Layer = Layer.merge(ChanceService.seeded, Layer.succeed(SessionStore, s28Store))
  const s28Sess = await Effect.runPromise(
    createPersistentSession(TwoBumpGame, { sessionId: "s28", seed: 1 }).pipe(Effect.provide(s28Layer))
  )
  const s28w1 = (await Effect.runPromise(s28Sess.getSnapshot())).pending[0]!.windowId
  const origAck1 = await Effect.runPromise(
    s28Sess
      .submit({ id: "c1", windowId: s28w1, playerId: "p1", actionId: "bump", payload: {} })
      .pipe(Effect.provide(ChanceService.seeded))
  )
  const s28w2 = (await Effect.runPromise(s28Sess.getSnapshot())).pending[0]!.windowId
  await Effect.runPromise(
    s28Sess
      .submit({ id: "c2", windowId: s28w2, playerId: "p1", actionId: "bump", payload: {} })
      .pipe(Effect.provide(ChanceService.seeded))
  )
  assert.equal(origAck1.result.snapshot.world.n, 1)

  const s28Rec = await Effect.runPromise(
    recoverPersistentSession(TwoBumpGame, "s28").pipe(Effect.provide(s28Layer))
  )
  const recAck1 = await Effect.runPromise(
    s28Rec
      .submit({ id: "c1", windowId: s28w1, playerId: "p1", actionId: "bump", payload: {} })
      .pipe(Effect.provide(ChanceService.seeded))
  )
  assert.equal(recAck1.deduplicated, true)
  assert.equal(recAck1.result.snapshot.world.n, 1)

  const s28Fork = await Effect.runPromise(
    forkPersistentSession(TwoBumpGame, "s28", "s28-fork").pipe(Effect.provide(s28Layer))
  )
  const forkAck1 = await Effect.runPromise(
    s28Fork
      .submit({ id: "c1", windowId: s28w1, playerId: "p1", actionId: "bump", payload: {} })
      .pipe(Effect.provide(ChanceService.seeded))
  )
  assert.equal(forkAck1.deduplicated, true)
  assert.equal(forkAck1.result.snapshot.world.n, 1)

  // S29: Session created with custom budget > DEFAULT_EXECUTION_BUDGET (10_000) recovers & forks cleanly
  const BigTickGame = defineGameSync({
    id: "big-budget-ticks",
    version: "1.0.0",
    description: "Exceeds default 10,000 step budget",
    worldSchema: Schema.Struct({ ok: Schema.Boolean }),
    initialWorld: () => ({ ok: true }),
    flow: Flow.sequence(
      "r",
      Flow.repeat("rep", { count: 10_001, body: Flow.tick("t", 1) }),
      Flow.complete("c")
    ),
    actions: [],
    decisions: []
  })
  const s29Sess = await Effect.runPromise(
    createPersistentSession(BigTickGame, { sessionId: "s29", budget: 25_000 }).pipe(
      Effect.provide(s28Layer)
    )
  )
  assert.equal((await Effect.runPromise(s29Sess.getSnapshot())).virtualTime, 10_001)
  const s29Rec = await Effect.runPromise(
    recoverPersistentSession(BigTickGame, "s29").pipe(Effect.provide(s28Layer))
  )
  assert.equal((await Effect.runPromise(s29Rec.getSnapshot())).virtualTime, 10_001)
  const s29Fork = await Effect.runPromise(
    forkPersistentSession(BigTickGame, "s29", "s29-fork").pipe(Effect.provide(s28Layer))
  )
  assert.equal((await Effect.runPromise(s29Fork.getSnapshot())).virtualTime, 10_001)

  // S30 + S31: Async delivery serialization prevents old timeline arriving after restore reset
  const asyncSess = await runSeeded(createSession(TicTacToeGame, { seed: 1 }))
  const asyncGw = createMultiplayerGateway(asyncSess, {
    sessionId: "async-order",
    authenticator: tokenAuthenticator({
      "tok-x": { clientId: "x", viewer: Viewer.player("X") },
      "tok-o": { clientId: "o", viewer: Viewer.player("O") }
    })
  })
  const receivedOrder: ServerMessage[] = []
  let delayFirstBatch = true
  const oAsync = (await Effect.runPromise(
    asyncGw.connect("tok-o", async (m) => {
      if (m._tag === "EventsBatch" && delayFirstBatch) {
        delayFirstBatch = false
        await new Promise((r) => setTimeout(r, 30))
      }
      receivedOrder.push(m)
    })
  ))!
  const xAsync = (await Effect.runPromise(asyncGw.connect("tok-x", () => undefined)))!
  assert.notEqual(oAsync, null)
  const savedBefore = await Effect.runPromise(asyncSess.exportSnapshot())
  const aw0 = (await Effect.runPromise(asyncSess.getSnapshot())).pending[0]!.windowId

  // Fire submit (triggers slow async batch) and standalone restoreSnapshot concurrently!
  const submitP = runSeeded(
    xAsync.send({
      _tag: "SubmitCommand",
      commandId: "am1",
      windowId: aw0,
      actionId: "placeMark",
      payload: { row: 0, col: 0 }
    })
  )
  await new Promise((r) => setTimeout(r, 5))
  const restoreP = Effect.runPromise(asyncSess.restoreSnapshot(savedBefore))
  await Promise.all([submitP, restoreP])

  // Final delivered message to oAsync MUST be on the new restored timeline (never overwritten by delayed old batch)!
  const finalTimelineId = (await Effect.runPromise(asyncSess.getCommittedState!())).timelineId
  const lastDelivered = receivedOrder[receivedOrder.length - 1]!
  assert.equal(lastDelivered._tag, "EventsBatch")
  if (lastDelivered._tag === "EventsBatch") {
    assert.equal(lastDelivered.timelineId, finalTimelineId)
    assert.equal(lastDelivered.cursorReset, true)
  }
  asyncGw.close?.()
})

// ---------------------------------------------------------------------------
// 10. Stage 6 Round 4 Regressions (S32–S40)
// ---------------------------------------------------------------------------

test("Stage 6 Round 4 regressions: S32/S33 dead-lock contention & case-distinct FS IDs, S34 coupled renamed merge fields, S35 extended window metadata & payload validation, S36/S37 isolated replay baseline & budgets, S38/S39/S40 async Sync/handshake/interrupted restore", async () => {
  // S32 + S33: Concurrent dead-lock takeover preserves CAS; `match` and `MATCH` stay distinct on case-insensitive volumes
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ludic-s32-s33-"))
  try {
    const storeA = makeJsonFileSessionStore(tmpDir, { lockTimeoutMs: 2000 })
    const storeB = makeJsonFileSessionStore(tmpDir, { lockTimeoutMs: 2000 })
    const baseRec = {
      sessionId: "match",
      generationId: "gen-lower",
      gameId: TicTacToeGame.id,
      gameVersion: TicTacToeGame.version,
      storageRevision: 1,
      snapshot: { id: "lower" },
      events: [],
      initialSnapshot: { id: "lower" },
      advanceInitial: true,
      replayEntries: [],
      acknowledgements: {}
    }
    await Effect.runPromise(storeA.save(baseRec, null))
    // S33: Loading `MATCH` must NOT return `match`
    assert.equal(await Effect.runPromise(storeA.load("MATCH")), null)
    await Effect.runPromise(
      storeA.save(
        { ...baseRec, sessionId: "MATCH", generationId: "gen-upper", snapshot: { id: "upper" } },
        null
      )
    )
    assert.equal(((await Effect.runPromise(storeA.load("match")))!.snapshot as { id: string }).id, "lower")
    assert.equal(((await Effect.runPromise(storeA.load("MATCH")))!.snapshot as { id: string }).id, "upper")
    assert.deepEqual(await Effect.runPromise(storeA.list()), ["MATCH", "match"])

    // S32: Plant dead lock and race two rev-2 contenders simultaneously -> exactly ONE wins!
    await fs.mkdir(path.join(tmpDir, ".locks"), { recursive: true })
    await fs.writeFile(
      path.join(tmpDir, ".locks", `${encodeSessionFileKey("match")}.lock`),
      JSON.stringify({ pid: 999999999, token: "dead-race", at: Date.now() }),
      "utf8"
    )
    const [resA, resB] = await Promise.all([
      Effect.runPromise(
        storeA.save({ ...baseRec, storageRevision: 2, snapshot: { id: "a" } }, 1).pipe(
          Effect.map(() => "ok" as const),
          Effect.catch((e) => Effect.succeed(e.code))
        )
      ),
      Effect.runPromise(
        storeB.save({ ...baseRec, storageRevision: 2, snapshot: { id: "b" } }, 1).pipe(
          Effect.map(() => "ok" as const),
          Effect.catch((e) => Effect.succeed(e.code))
        )
      )
    ])
    assert.deepEqual([resA, resB].sort(), ["VersionConflict", "ok"])
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }

  // S34: Swapped/renamed coupled fields (cross-field refinement) are preserved by BOTH built-in merge policies
  const CoupledRenamedSchema = Schema.Struct({
    a: Schema.Int,
    b: Schema.Int,
    other: Schema.Int
  }).pipe(
    Schema.check(Schema.makeFilter((w) => w.a === w.b || "a must equal b")),
    Schema.encodeKeys({ a: "b", b: "a", other: "other" })
  ) as unknown as Schema.Codec<
    { readonly a: number; readonly b: number; readonly other: number },
    Json,
    never,
    never
  >
  type CRW = { readonly a: number; readonly b: number; readonly other: number }
  for (const policy of [
    MergePolicy.disjointFields<CRW>({ id: "m", description: "Disjoint" }),
    MergePolicy.byBranchOrder<CRW>({ id: "m", description: "Order" })
  ]) {
    const CoupledGame = defineGameSync<CRW>({
      id: "coupled-renamed",
      version: "1.0.0",
      description: "Coupled swapped keys",
      worldSchema: CoupledRenamedSchema,
      initialWorld: () => ({ a: 0, b: 0, other: 0 }),
      flow: Flow.sequence(
        "r",
        Flow.parallel("p", {
          mergeId: "m",
          branches: [
            { branchId: "b1", flow: Flow.transition("t1", "bumpPair") },
            { branchId: "b2", flow: Flow.transition("t2", "bumpOther") }
          ]
        }),
        Flow.complete("c")
      ),
      actions: [],
      decisions: [],
      transitions: [
        { id: "bumpPair", description: "Bump a and b together", apply: (w) => ({ world: { ...w, a: w.a + 1, b: w.b + 1 } }) },
        { id: "bumpOther", description: "Bump other", apply: (w) => ({ world: { ...w, other: w.other + 5 } }) }
      ],
      merges: [policy]
    })
    const crRes = await runSeeded(initGame(CoupledGame, { seed: 1 }))
    assert.deepEqual(crRes.snapshot.world, { a: 1, b: 1, other: 5 })
  }

  // S35: deserializeSnapshot rejects private Wonder Draft window with missing `visibility` AND invalid recorded submission payload
  const wdInit = await runSeeded(initGame(WonderDraftGame, { seed: 1 }))
  const wdWin = wdInit.snapshot.pending[0]!
  const { visibility: _omittedVis, ...winWithoutVis } = wdWin
  const missingVisErr = await Effect.runPromise(
    deserializeSnapshot(WonderDraftGame, {
      ...wdInit.snapshot,
      pending: [winWithoutVis]
    } as unknown as Json).pipe(
      Effect.map(() => null),
      Effect.catch((e) => Effect.succeed(e))
    )
  )
  assert.equal(missingVisErr?._tag, "SnapshotDecodeError")

  const badSubPayloadErr = await Effect.runPromise(
    deserializeSnapshot(WonderDraftGame, {
      ...wdInit.snapshot,
      pending: [
        {
          ...wdWin,
          submissions: {
            [wdWin.participants[0]!]: {
              commandId: "bad-1",
              playerId: wdWin.participants[0]!,
              actionId: wdWin.allowedActions[0]!,
              payload: { notAValidField: 999 },
              submittedAtRevision: wdWin.openedAtRevision + 1,
              order: 1
            }
          },
          nextSubmissionOrder: 2
        }
      ]
    } as unknown as Json).pipe(
      Effect.map(() => null),
      Effect.catch((e) => Effect.succeed(e))
    )
  )
  assert.equal(badSubPayloadErr?._tag, "SnapshotDecodeError")

  // S36 + S37: Schema.Json in-place init transition & replayGame(getReplayLog()) never corrupt live baseline; exported log carries custom budget!
  const JsonInitMutGame = defineGameSync<Json>({
    id: "json-init-mut",
    version: "1.0.0",
    description: "In-place init transition on Schema.Json world",
    worldSchema: Schema.Json,
    initialWorld: () => ({ count: 0 }),
    flow: Flow.sequence(
      "r",
      Flow.transition("tInit", "bumpInPlace"),
      Flow.repeat("rep", { count: 10_001, body: Flow.tick("tk", 1) }),
      Flow.complete("c")
    ),
    actions: [],
    decisions: [],
    transitions: [
      {
        id: "bumpInPlace",
        description: "Mutates Schema.Json world in place",
        apply: (world) => {
          const obj = world as Record<string, number>
          obj["count"] = (obj["count"] ?? 0) + 1
          return { world }
        }
      }
    ]
  })
  const s36Store = makeMemorySessionStore()
  const s36Layer = Layer.merge(ChanceService.seeded, Layer.succeed(SessionStore, s36Store))
  const s36Sess = await Effect.runPromise(
    createPersistentSession(JsonInitMutGame, { sessionId: "s36", budget: 25_000 }).pipe(
      Effect.provide(s36Layer)
    )
  )
  assert.deepEqual((await Effect.runPromise(s36Sess.getSnapshot())).world, { count: 1 })
  // Recovery succeeds (baseline was detached before in-place init transition!) (S36)
  const s36Rec = await Effect.runPromise(
    recoverPersistentSession(JsonInitMutGame, "s36").pipe(Effect.provide(s36Layer))
  )
  assert.deepEqual((await Effect.runPromise(s36Rec.getSnapshot())).world, { count: 1 })
  // Exported replay log carries custom budget and replays cleanly with default options (S37),
  // without mutating the live handle's baseline (S36)!
  const exportedLog = await Effect.runPromise(s36Rec.getReplayLog())
  assert.equal(exportedLog.initialBudget, 25_000)
  const replayedLogRes = await Effect.runPromise(replayGame(JsonInitMutGame, exportedLog))
  assert.deepEqual(replayedLogRes.snapshot.world, { count: 1 })
  const exportedLog2 = await Effect.runPromise(s36Rec.getReplayLog())
  assert.deepEqual(
    (exportedLog2.initialSnapshot as { world: { count: number } }).world,
    { count: 0 }
  )

  // S38: Interrupting an in-flight async Sync keeps slot serialized so old Sync settles BEFORE reset batch
  const s38Sess = await runSeeded(createSession(TicTacToeGame, { seed: 1 }))
  const s38Gw = createMultiplayerGateway(s38Sess, {
    sessionId: "s38-int-sync",
    authenticator: tokenAuthenticator({
      "tok-x": { clientId: "x", viewer: Viewer.player("X") }
    })
  })
  const s38TimelineOrder: string[] = []
  let syncStarted!: () => void
  const syncStartedP = new Promise<void>((r) => {
    syncStarted = r
  })
  let slowNextSync = false
  const s38Conn = (await Effect.runPromise(
    s38Gw.connect("tok-x", async (m) => {
      if (m._tag === "SnapshotSync" && slowNextSync) {
        slowNextSync = false
        syncStarted()
        await new Promise((r) => setTimeout(r, 35))
      }
      if (m._tag === "SnapshotSync" || m._tag === "EventsBatch") {
        s38TimelineOrder.push(`${m._tag}:${m.timelineId}`)
      }
    })
  ))!
  const snap38 = await Effect.runPromise(s38Sess.exportSnapshot())
  slowNextSync = true
  const syncFiber = Effect.runFork(
    s38Conn.send({ _tag: "Sync", sinceEventSeq: 0 }).pipe(Effect.provide(ChanceService.seeded))
  )
  await syncStartedP
  // Interrupt Sync fiber AND trigger standalone restoreSnapshot concurrently!
  const intP = Effect.runPromise(Fiber.interrupt(syncFiber))
  const rstP = Effect.runPromise(s38Sess.restoreSnapshot(snap38))
  await Promise.all([intP, rstP])
  const newTl38 = (await Effect.runPromise(s38Sess.getCommittedState!())).timelineId
  // Last message delivered MUST be the new restored timeline (NEVER the old Sync!)
  assert.equal(s38TimelineOrder[s38TimelineOrder.length - 1], `EventsBatch:${newTl38}`)

  // S39: Restore occurring while initial connect async callback is pending reconciles before connect resolves
  const s39Sess = await runSeeded(createSession(TicTacToeGame, { seed: 1 }))
  const s39Gw = createMultiplayerGateway(s39Sess, {
    sessionId: "s39-handshake",
    authenticator: tokenAuthenticator({
      "tok-x": { clientId: "x", viewer: Viewer.player("X") }
    })
  })
  const snap39 = await Effect.runPromise(s39Sess.exportSnapshot())
  const s39Msgs: ServerMessage[] = []
  let handshakeStarted!: () => void
  const handshakeStartedP = new Promise<void>((r) => {
    handshakeStarted = r
  })
  let firstHandshake = true
  const connectP = Effect.runPromise(
    s39Gw.connect("tok-x", async (m) => {
      if (firstHandshake) {
        firstHandshake = false
        handshakeStarted()
        await new Promise((r) => setTimeout(r, 30))
      }
      s39Msgs.push(m)
    })
  )
  await handshakeStartedP
  await Effect.runPromise(s39Sess.restoreSnapshot(snap39))
  await connectP
  const finalTl39 = (await Effect.runPromise(s39Sess.getCommittedState!())).timelineId
  const lastS39 = s39Msgs[s39Msgs.length - 1]!
  assert.equal(lastS39._tag, "EventsBatch")
  if (lastS39._tag === "EventsBatch") {
    assert.equal(lastS39.timelineId, finalTl39)
    assert.equal(lastS39.cursorReset, true)
  }

  // S40: Interrupting persistent restoreSnapshot during delayed async save still notifies connected clients
  const s40Back = makeMemorySessionStore()
  let s40SaveStarted!: () => void
  const s40SaveStartedP = new Promise<void>((r) => {
    s40SaveStarted = r
  })
  const s40SlowStore: SessionStoreService = {
    load: (id) => s40Back.load(id),
    save: (rec, rev, gen) =>
      rev !== null
        ? Effect.tryPromise({
            try: async () => {
              s40SaveStarted()
              await new Promise((r) => setTimeout(r, 30))
              return await Effect.runPromise(s40Back.save(rec, rev, gen))
            },
            catch: (e) =>
              e instanceof PersistenceError
                ? e
                : new PersistenceError({
                    sessionId: rec.sessionId,
                    code: "StorageFailure",
                    message: String(e)
                  })
          })
        : s40Back.save(rec, rev, gen),
    delete: (id) => s40Back.delete(id),
    list: () => s40Back.list()
  }
  const s40Sess = await Effect.runPromise(
    createPersistentSession(TicTacToeGame, { sessionId: "s40-rst", seed: 1 }).pipe(
      Effect.provide(Layer.merge(ChanceService.seeded, Layer.succeed(SessionStore, s40SlowStore)))
    )
  )
  const s40Gw = createMultiplayerGateway(s40Sess, {
    sessionId: "s40-gw",
    authenticator: tokenAuthenticator({
      "tok-x": { clientId: "x", viewer: Viewer.player("X") }
    })
  })
  const s40Msgs: ServerMessage[] = []
  await Effect.runPromise(s40Gw.connect("tok-x", (m) => s40Msgs.push(m)))
  const snap40 = await Effect.runPromise(s40Sess.exportSnapshot())
  const rstFiber = Effect.runFork(s40Sess.restoreSnapshot(snap40))
  await s40SaveStartedP
  await Effect.runPromise(Fiber.interrupt(rstFiber))
  const finalTl40 = (await Effect.runPromise(s40Sess.getCommittedState!())).timelineId
  const lastS40 = s40Msgs[s40Msgs.length - 1]!
  assert.equal(lastS40._tag, "EventsBatch")
  if (lastS40._tag === "EventsBatch") {
    assert.equal(lastS40.timelineId, finalTl40)
    assert.equal(lastS40.cursorReset, true)
  }

  // Handshake interruption during reconcileSlot cleans up slot rather than leaking an orphan
  const cancelSess = await runSeeded(createSession(TicTacToeGame, { seed: 1 }))
  const cancelGw = createMultiplayerGateway(cancelSess, {
    sessionId: "cancel-handshake",
    authenticator: tokenAuthenticator({
      "tok-x": { clientId: "x", viewer: Viewer.player("X") }
    })
  })
  const cancelSnap = await Effect.runPromise(cancelSess.exportSnapshot())
  let reconcileStarted!: () => void
  const reconcileStartedP = new Promise<void>((r) => {
    reconcileStarted = r
  })
  let firstCall = true
  const cancelFiber = Effect.runFork(
    cancelGw.connect("tok-x", async (m) => {
      if (firstCall) {
        firstCall = false
        // Trigger restore during initial sync so reconcileSlot runs immediately after
        await Effect.runPromise(cancelSess.restoreSnapshot(cancelSnap))
      } else if (m._tag === "EventsBatch") {
        reconcileStarted()
        await new Promise((r) => setTimeout(r, 30))
      }
    })
  )
  await reconcileStartedP
  await Effect.runPromise(Fiber.interrupt(cancelFiber))
  assert.equal(cancelGw.connectedClientCount(), 0)

  // Re-entrant delivery callback calling back into session.submit during restoreSnapshot must NOT deadlock!
  const reentSess = await runSeeded(createSession(TicTacToeGame, { seed: 1 }))
  const reentGw = createMultiplayerGateway(reentSess, {
    sessionId: "reent-restore",
    authenticator: tokenAuthenticator({
      "tok-x": { clientId: "x", viewer: Viewer.player("X") }
    })
  })
  let reentrantSubmitted = false
  await Effect.runPromise(
    reentGw.connect("tok-x", async (m) => {
      if (m._tag === "EventsBatch" && m.cursorReset && !reentrantSubmitted) {
        reentrantSubmitted = true
        const winId = m.pendingWindows[0]!.windowId
        await runSeeded(
          reentSess.submit({
            id: "reent-m1",
            windowId: winId,
            playerId: "X",
            actionId: "placeMark",
            payload: { row: 0, col: 0 }
          })
        )
      }
    })
  )
  const reentSnap = await Effect.runPromise(reentSess.exportSnapshot())
  await Effect.runPromise(reentSess.restoreSnapshot(reentSnap))
  assert.equal(reentrantSubmitted, true)
  assert.equal((await Effect.runPromise(reentSess.getSnapshot())).world.board[0], "X")
})




