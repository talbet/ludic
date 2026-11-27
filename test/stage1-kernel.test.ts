import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect, Exit, Fiber, Schema, Stream } from "effect"
import {
  ChanceService,
  createInitialSnapshot,
  createInspectorSession,
  createSession,
  defineAction,
  defineGame,
  deserializeSnapshot,
  Flow,
  initGame,
  inspectGame,
  legalActionsForPlayer,
  projectGameSummary,
  queryActionChoices,
  replayGame,
  serializeSnapshot,
  submitCommand,
  type Json
} from "../src/index.js"
import { TicTacToeGame } from "../src/examples/tic-tac-toe.js"

const runSeeded = <A, E>(effect: Effect.Effect<A, E, ChanceService>) =>
  Effect.runPromise(effect.pipe(Effect.provide(ChanceService.seeded)))

const runSeededExit = <A, E>(effect: Effect.Effect<A, E, ChanceService>) =>
  Effect.runPromiseExit(effect.pipe(Effect.provide(ChanceService.seeded)))

test("Stage 1: validates flow definitions and rejects invalid references or duplicate IDs", async () => {
    const emptyAction = defineAction({
      id: "noop",
      description: "No-op",
      paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<
        Record<string, never>,
        Json,
        never,
        never
      >,
      apply: (w: { count: number }) => ({ world: w })
    })

    const dupExit = await Effect.runPromiseExit(
      defineGame({
        id: "dup-flow",
        version: "1.0.0",
        description: "Duplicate ID test",
        worldSchema: Schema.Struct({ count: Schema.Int }) as unknown as Schema.Codec<
          { count: number },
          Json,
          never,
          never
        >,
        initialWorld: () => ({ count: 0 }),
        flow: Flow.sequence("same", Flow.complete("same")),
        actions: [emptyAction],
        decisions: [{ id: "d1", description: "d1", participants: () => ["P1"], actions: ["noop"] }]
      })
    )
    assert.equal(Exit.isFailure(dupExit), true)

    const missingPredExit = await Effect.runPromiseExit(
      defineGame({
        id: "missing-pred",
        version: "1.0.0",
        description: "Missing predicate test",
        worldSchema: Schema.Struct({ count: Schema.Int }) as unknown as Schema.Codec<
          { count: number },
          Json,
          never,
          never
        >,
        initialWorld: () => ({ count: 0 }),
        flow: Flow.until("loop", {
          predicateId: "nonexistent",
          body: Flow.complete("done")
        }),
        actions: [emptyAction],
        decisions: [{ id: "d1", description: "d1", participants: () => ["P1"], actions: ["noop"] }]
      })
    )
    assert.equal(Exit.isFailure(missingPredExit), true)
  })

test("Stage 1: plays a complete Tic-tac-toe game to X win, O win, and Draw with exact replay", async () => {
    const playSequence = async (
      moves: readonly (readonly [string, number, number])[]
    ) => {
      const session = await runSeeded(createSession(TicTacToeGame, { seed: 7 }))
      for (let i = 0; i < moves.length; i++) {
        const [playerId, row, col] = moves[i]!
        const snap = await Effect.runPromise(session.getSnapshot())
        assert.equal(snap.status, "waiting")
        const win = snap.pending[0]!
        const ack = await runSeeded(
          session.submit({
            id: `cmd-${i}`,
            windowId: win.windowId,
            playerId,
            actionId: "placeMark",
            payload: { row, col }
          })
        )
        assert.equal(ack.deduplicated, false)
      }
      const finalSnap = await Effect.runPromise(session.getSnapshot())
      const events = await Effect.runPromise(session.getEvents())
      const log = await Effect.runPromise(session.getReplayLog())
      const replayed = await Effect.runPromise(replayGame(TicTacToeGame, log))

      assert.deepEqual(replayed.snapshot, finalSnap)
      assert.deepEqual(replayed.events, events)
      return finalSnap
    }

    // X wins on top row
    const xWin = await playSequence([
      ["X", 0, 0],
      ["O", 1, 0],
      ["X", 0, 1],
      ["O", 1, 1],
      ["X", 0, 2]
    ])
    assert.equal(xWin.status, "finished")
    assert.equal(xWin.world.winner, "X")
    assert.equal(xWin.world.isDraw, false)

    // O wins on diagonal
    const oWin = await playSequence([
      ["X", 0, 1],
      ["O", 0, 0],
      ["X", 1, 0],
      ["O", 1, 1],
      ["X", 2, 1],
      ["O", 2, 2]
    ])
    assert.equal(oWin.status, "finished")
    assert.equal(oWin.world.winner, "O")

    // Draw game
    const draw = await playSequence([
      ["X", 0, 0],
      ["O", 0, 1],
      ["X", 0, 2],
      ["O", 1, 1],
      ["X", 1, 0],
      ["O", 1, 2],
      ["X", 2, 1],
      ["O", 2, 0],
      ["X", 2, 2]
    ])
    assert.equal(draw.status, "finished")
    assert.equal(draw.world.winner, null)
    assert.equal(draw.world.isDraw, true)
  })

test("Stage 1: supports progressive dependent selections and reflects board mutations", async () => {
    const init = await runSeeded(initGame(TicTacToeGame))
    let snap = init.snapshot
    const win1 = snap.pending[0]!

    // Step 1: all 3 rows available
    const rowStep = await Effect.runPromise(
      queryActionChoices(TicTacToeGame, snap, win1.windowId, "X", "placeMark", {})
    )
    assert.equal(rowStep.complete, false)
    assert.equal(rowStep.nextStep?.name, "row")
    assert.equal(rowStep.nextStep?.options.length, 3)

    // Place X at (0, 0)
    snap = (
      await runSeeded(
        submitCommand(TicTacToeGame, snap, {
          id: "m1",
          windowId: win1.windowId,
          playerId: "X",
          actionId: "placeMark",
          payload: { row: 0, col: 0 }
        })
      )
    ).snapshot

    const win2 = snap.pending[0]!
    // Step 2 for row=0 should only offer cols 1 and 2
    const colStep = await Effect.runPromise(
      queryActionChoices(TicTacToeGame, snap, win2.windowId, "O", "placeMark", { row: 0 })
    )
    assert.equal(colStep.complete, false)
    assert.equal(colStep.nextStep?.name, "col")
    assert.deepEqual(
      colStep.nextStep?.options.map((o) => o.value),
      [1, 2]
    )

    // Complete selection check
    const doneStep = await Effect.runPromise(
      queryActionChoices(TicTacToeGame, snap, win2.windowId, "O", "placeMark", {
        row: 0,
        col: 1
      })
    )
    assert.equal(doneStep.complete, true)

    // Legal payload enumeration should find 8 remaining empty squares
    const legal = legalActionsForPlayer(TicTacToeGame, snap, "O")
    assert.equal(legal.length, 1)
    assert.equal(legal[0]!.payloads.length, 8)
  })

test("Stage 1: round-trips snapshots at every blocking decision boundary without divergence", async () => {
    const moves: readonly (readonly [string, number, number])[] = [
      ["X", 1, 1],
      ["O", 0, 0],
      ["X", 0, 2],
      ["O", 2, 0],
      ["X", 1, 0],
      ["O", 1, 2],
      ["X", 2, 1],
      ["O", 0, 1],
      ["X", 2, 2]
    ]

    let liveSnap = (await runSeeded(initGame(TicTacToeGame, { seed: 99 }))).snapshot
    let restoredSnap = liveSnap

    for (let i = 0; i < moves.length; i++) {
      const [playerId, row, col] = moves[i]!

      // Serialize & deserialize at every blocking boundary
      const serialized = await Effect.runPromise(
        serializeSnapshot(TicTacToeGame, restoredSnap)
      )
      restoredSnap = await Effect.runPromise(
        deserializeSnapshot(TicTacToeGame, serialized)
      )
      assert.deepEqual(restoredSnap, liveSnap)

      const cmd = {
        id: `rt-${i}`,
        windowId: liveSnap.pending[0]!.windowId,
        playerId,
        actionId: "placeMark",
        payload: { row, col }
      }
      liveSnap = (await runSeeded(submitCommand(TicTacToeGame, liveSnap, cmd))).snapshot
      restoredSnap = (
        await runSeeded(submitCommand(TicTacToeGame, restoredSnap, cmd))
      ).snapshot
      assert.deepEqual(restoredSnap, liveSnap)
    }
    assert.equal(liveSnap.status, "finished")
  })

test("Stage 1: rejects invalid, unauthorized, stale, and post-finish commands leaving state unchanged", async () => {
    const session = await runSeeded(createSession(TicTacToeGame))
    const snap0 = await Effect.runPromise(session.getSnapshot())
    const win0 = snap0.pending[0]!

    // Wrong participant
    const wrongPlayer = await runSeededExit(
      session.submit({
        id: "err-1",
        windowId: win0.windowId,
        playerId: "O",
        actionId: "placeMark",
        payload: { row: 0, col: 0 }
      })
    )
    assert.equal(Exit.isFailure(wrongPlayer), true)
    assert.deepEqual(await Effect.runPromise(session.getSnapshot()), snap0)

    // Schema error (row out of range)
    const badSchema = await runSeededExit(
      session.submit({
        id: "err-2",
        windowId: win0.windowId,
        playerId: "X",
        actionId: "placeMark",
        payload: { row: 9, col: 0 }
      })
    )
    assert.equal(Exit.isFailure(badSchema), true)
    assert.deepEqual(await Effect.runPromise(session.getSnapshot()), snap0)

    // Valid move by X
    const okAck = await runSeeded(
      session.submit({
        id: "ok-1",
        windowId: win0.windowId,
        playerId: "X",
        actionId: "placeMark",
        payload: { row: 0, col: 0 }
      })
    )
    assert.equal(okAck.deduplicated, false)

    // Duplicate command ID returns idempotent acknowledgement without mutating state
    const dupAck = await runSeeded(
      session.submit({
        id: "ok-1",
        windowId: win0.windowId,
        playerId: "X",
        actionId: "placeMark",
        payload: { row: 0, col: 0 }
      })
    )
    assert.equal(dupAck.deduplicated, true)
    assert.deepEqual(dupAck.result, okAck.result)

    const snap1 = await Effect.runPromise(session.getSnapshot())
    const win1 = snap1.pending[0]!

    // Stale windowId with new command ID fails
    const staleWin = await runSeededExit(
      session.submit({
        id: "err-3",
        windowId: win0.windowId,
        playerId: "O",
        actionId: "placeMark",
        payload: { row: 1, col: 1 }
      })
    )
    assert.equal(Exit.isFailure(staleWin), true)
    assert.deepEqual(await Effect.runPromise(session.getSnapshot()), snap1)

    // Occupied square fails with IllegalActionError
    const occupied = await runSeededExit(
      session.submit({
        id: "err-4",
        windowId: win1.windowId,
        playerId: "O",
        actionId: "placeMark",
        payload: { row: 0, col: 0 }
      })
    )
    assert.equal(Exit.isFailure(occupied), true)
    assert.deepEqual(await Effect.runPromise(session.getSnapshot()), snap1)

    // Version mismatch on snapshot deserialize
    const badVersion = await Effect.runPromiseExit(
      deserializeSnapshot(TicTacToeGame, {
        ...snap1,
        gameVersion: "9.9.9"
      } as unknown as Json)
    )
    assert.equal(Exit.isFailure(badVersion), true)
  })

test("Stage 1: serializes concurrent submissions atomically and publishes committed events on PubSub", async () => {
    const session = await runSeeded(createSession(TicTacToeGame))
    const snap = await Effect.runPromise(session.getSnapshot())
    const win = snap.pending[0]!

    // Subscribe to 2 committed events before submitting
    const subscriberFiber = Effect.runFork(
      session.eventStream().pipe(Stream.take(2), Stream.runCollect)
    )

    // Give subscriber a microtask to attach
    await new Promise((resolve) => setTimeout(resolve, 10))

    // Race two different commands against the exact same window
    const [r1, r2] = await Promise.all([
      runSeededExit(
        session.submit({
          id: "race-1",
          windowId: win.windowId,
          playerId: "X",
          actionId: "placeMark",
          payload: { row: 0, col: 0 }
        })
      ),
      runSeededExit(
        session.submit({
          id: "race-2",
          windowId: win.windowId,
          playerId: "X",
          actionId: "placeMark",
          payload: { row: 2, col: 2 }
        })
      )
    ])

    // Exactly one must succeed and the other must fail with WindowNotFoundError
    const successes = [r1, r2].filter(Exit.isSuccess)
    const failures = [r1, r2].filter(Exit.isFailure)
    assert.equal(successes.length, 1)
    assert.equal(failures.length, 1)

    const streamed = await Effect.runPromise(Fiber.join(subscriberFiber))
    assert.equal(streamed.length, 2)
    assert.equal(streamed[0]!.type, "DecisionSubmitted")
    assert.equal(streamed[1]!.type, "MarkPlaced")
  })

test("Stage 1: enforces execution budget limits on non-terminating loops", async () => {
    const infiniteGame = await Effect.runPromise(
      defineGame({
        id: "infinite-loop",
        version: "1.0.0",
        description: "Test budget safeguard",
        worldSchema: Schema.Struct({ n: Schema.Int }) as unknown as Schema.Codec<
          { n: number },
          Json,
          never,
          never
        >,
        initialWorld: () => ({ n: 0 }),
        flow: Flow.until("forever", {
          predicateId: "never",
          maxIterations: 5,
          body: Flow.transition("inc", "inc")
        }),
        actions: [],
        decisions: [],
        predicates: [{ id: "never", description: "Always false", evaluate: () => false }],
        transitions: [
          {
            id: "inc",
            description: "Increment n",
            apply: (w) => ({ world: { n: w.n + 1 } })
          }
        ]
      })
    )

    const exit = await runSeededExit(initGame(infiniteGame))
    assert.equal(Exit.isFailure(exit), true)
    assert.match(String(exit), /ExecutionBudgetExceededError/)
  })

test("Stage 1: exposes inspectable IR, JSON Schema, rulebook traceability, and universal inspector", async () => {
    const manifest = inspectGame(TicTacToeGame)
    assert.equal(manifest.id, "tic-tac-toe")
    assert.equal(manifest.actions.length, 1)
    assert.ok(manifest.rules.length >= 3)

    const schemaDoc = manifest.actions[0]!.paramsJsonSchema as {
      $schema: string
      type: string
      properties: Record<string, unknown>
    }
    assert.equal(schemaDoc.$schema, "https://json-schema.org/draft/2020-12/schema")
    assert.equal(schemaDoc.type, "object")
    assert.ok(schemaDoc.properties.row)
    assert.ok(schemaDoc.properties.col)

    const summary = projectGameSummary(TicTacToeGame)
    assert.match(summary, /GAME tic-tac-toe v1\.0\.0/)
    assert.match(summary, /placeMark/)

    const inspector = await runSeeded(createInspectorSession(TicTacToeGame))
    const view0 = await Effect.runPromise(inspector.view())
    assert.equal(view0.activePlayer, "X")
    assert.equal(view0.legalActions[0]!.payloads.length, 9)

    await runSeeded(
      inspector.submit({
        windowId: view0.pendingWindows[0]!.windowId,
        playerId: "X",
        actionId: "placeMark",
        payload: { row: 1, col: 1 }
      })
    )

    const replayCheck = await Effect.runPromise(inspector.verifyReplay())
    assert.equal(replayCheck.ok, true)
    assert.equal(replayCheck.snapshotEqual, true)
    assert.equal(replayCheck.eventsEqual, true)
    assert.equal(replayCheck.worldEqual, true)

    // Restoring a mid-game snapshot preserves continuation as replay baseline (S2)
    const exported = await Effect.runPromise(inspector.exportSnapshot())
    const inspector2 = await runSeeded(createInspectorSession(TicTacToeGame))
    await Effect.runPromise(inspector2.restoreSnapshot(exported))

    const replayAfterRestore = await Effect.runPromise(inspector2.verifyReplay())
    assert.equal(replayAfterRestore.ok, true)
    assert.equal(replayAfterRestore.snapshotEqual, true)
    assert.equal(replayAfterRestore.eventsEqual, true)

    const viewAfterRestore = await Effect.runPromise(inspector2.view())
    await runSeeded(
      inspector2.submit({
        windowId: viewAfterRestore.pendingWindows[0]!.windowId,
        playerId: "O",
        actionId: "placeMark",
        payload: { row: 0, col: 0 }
      })
    )
    const replayAfterNextMove = await Effect.runPromise(inspector2.verifyReplay())
    assert.equal(replayAfterNextMove.ok, true)
    assert.equal(replayAfterNextMove.snapshotEqual, true)
    assert.equal(replayAfterNextMove.eventsEqual, true)
  })

test("Stage 1: enforces selection option legality, single-step budget completion, and safe command ID lookup", async () => {
  // S3: occupied Tic-tac-toe cell is rejected by queryActionChoices (not complete: true)
  const init = await runSeeded(initGame(TicTacToeGame))
  const afterX = await runSeeded(
    submitCommand(TicTacToeGame, init.snapshot, {
      id: "toString", // S10: prototype property name must work as first command ID
      windowId: init.snapshot.pending[0]!.windowId,
      playerId: "X",
      actionId: "placeMark",
      payload: { row: 0, col: 0 }
    })
  )
  const occupiedQuery = await Effect.runPromiseExit(
    queryActionChoices(
      TicTacToeGame,
      afterX.snapshot,
      afterX.snapshot.pending[0]!.windowId,
      "O",
      "placeMark",
      { row: 0, col: 0 }
    )
  )
  assert.equal(Exit.isFailure(occupiedQuery), true)
  assert.match(String(occupiedQuery), /IllegalActionError/)

  // S3: selection-only action (without redundant validate) rejects values not offered by selections
  const selectOnlyGame = await Effect.runPromise(
    defineGame({
      id: "select-only",
      version: "1.0.0",
      description: "Selection enforcement test",
      worldSchema: Schema.Struct({ picked: Schema.NullOr(Schema.Int) }) as unknown as Schema.Codec<
        { picked: number | null },
        Json,
        never,
        never
      >,
      initialWorld: () => ({ picked: null }),
      flow: Flow.sequence(
        "root",
        Flow.decision("d", "pickSpec"),
        Flow.complete("done")
      ),
      actions: [
        defineAction({
          id: "pick",
          description: "Pick an allowed number",
          paramsSchema: Schema.Struct({ n: Schema.Int }) as unknown as Schema.Codec<
            { n: number },
            Json,
            never,
            never
          >,
          selections: [
            {
              name: "n",
              description: "Only 1 or 2 are currently offered",
              kind: "integer",
              options: () => [
                { value: 1, label: "1" },
                { value: 2, label: "2" }
              ]
            }
          ],
          apply: (w: { picked: number | null }, _p, params) => ({
            world: { ...w, picked: params.n }
          })
        })
      ],
      decisions: [
        { id: "pickSpec", description: "Pick", participants: () => ["P1"], actions: ["pick"] }
      ]
    })
  )
  const sInit = await runSeeded(initGame(selectOnlyGame))
  const unofferedExit = await runSeededExit(
    submitCommand(selectOnlyGame, sInit.snapshot, {
      id: "pick-99",
      windowId: sInit.snapshot.pending[0]!.windowId,
      playerId: "P1",
      actionId: "pick",
      payload: { n: 99 }
    })
  )
  assert.equal(Exit.isFailure(unofferedExit), true)
  assert.match(String(unofferedExit), /IllegalActionError/)

  // S10: session handles command.id === "toString" safely
  const session = await runSeeded(createSession(TicTacToeGame))
  const win = (await Effect.runPromise(session.getSnapshot())).pending[0]!
  const ack1 = await runSeeded(
    session.submit({
      id: "toString",
      windowId: win.windowId,
      playerId: "X",
      actionId: "placeMark",
      payload: { row: 1, col: 1 }
    })
  )
  assert.equal(ack1.deduplicated, false)
  const ack2 = await runSeeded(
    session.submit({
      id: "toString",
      windowId: win.windowId,
      playerId: "X",
      actionId: "placeMark",
      payload: { row: 1, col: 1 }
    })
  )
  assert.equal(ack2.deduplicated, true)

  // S9: single automatic transition completes cleanly with budget = 1
  const singleStepGame = await Effect.runPromise(
    defineGame({
      id: "single-step",
      version: "1.0.0",
      description: "One transition budget test",
      worldSchema: Schema.Struct({ done: Schema.Boolean }) as unknown as Schema.Codec<
        { done: boolean },
        Json,
        never,
        never
      >,
      initialWorld: () => ({ done: false }),
      flow: Flow.transition("only", "markDone"),
      actions: [],
      decisions: [],
      transitions: [
        {
          id: "markDone",
          description: "Mark done",
          apply: () => ({ world: { done: true } })
        }
      ]
    })
  )
  const finished = await runSeeded(initGame(singleStepGame, { budget: 1 }))
  assert.equal(finished.snapshot.status, "finished")
  assert.equal(finished.snapshot.world.done, true)
})

test("Stage 1: handles codec worlds (BigInt), running snapshot restore, schema-only selection checks, legalPayloads filtering, and optional JSON codec alignment", async () => {
  // S1 + S2 + S3 + S12 + S13 regression test
  type CodecWorld = { readonly score: bigint; readonly note: string | null }
  const codecGame = await Effect.runPromise(
    defineGame<CodecWorld>({
      id: "codec-edge-cases",
      version: "1.0.0",
      description: "Codec and selection consistency checks",
      worldSchema: Schema.Struct({
        score: Schema.BigIntFromString,
        note: Schema.NullOr(Schema.String)
      }) as unknown as Schema.Codec<CodecWorld, Json, never, never>,
      initialWorld: () => ({ score: 10n, note: null }),
      flow: Flow.sequence(
        "root",
        Flow.decision("d", "step"),
        Flow.complete("done")
      ),
      actions: [
        defineAction<CodecWorld, { choice: number; note?: string | undefined }>({
          id: "setNote",
          description: "Optional note plus constrained choice",
          paramsSchema: Schema.Struct({
            choice: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
            note: Schema.optional(Schema.String)
          }) as unknown as Schema.Codec<
            { choice: number; note?: string | undefined },
            Json,
            never,
            never
          >,
          selections: [
            {
              name: "choice",
              description: "Allowed choice",
              kind: "integer",
              options: () => [{ value: 1, label: "1" }]
            }
          ],
          // Deliberately includes an unoffered choice=2 to verify S12 filters it out
          legalPayloads: () => [{ choice: 1 }, { choice: 2 }],
          apply: (w, _p, params) => ({
            world: {
              score: w.score + BigInt(params.choice),
              note: params.note ?? null
            }
          })
        }),
        defineAction<CodecWorld, { v: number }>({
          id: "badSelectionSchema",
          description: "Selection offers value violating paramsSchema (no validate callback)",
          paramsSchema: Schema.Struct({
            v: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 }))
          }) as unknown as Schema.Codec<{ v: number }, Json, never, never>,
          selections: [
            {
              name: "v",
              description: "Includes out-of-schema value 9",
              kind: "integer",
              options: () => [{ value: 9, label: "9" }]
            }
          ],
          apply: (w) => ({ world: w })
        })
      ],
      decisions: [
        {
          id: "step",
          description: "Step",
          participants: () => ["P1"],
          actions: ["setNote", "badSelectionSchema"]
        }
      ]
    })
  )

  // S1: BigInt world verifies cleanly through inspector codecs
  const inspector = await runSeeded(createInspectorSession(codecGame))
  const v0 = await Effect.runPromise(inspector.view())
  assert.ok(v0.formattedWorld.includes("10"))
  const verify0 = await Effect.runPromise(inspector.verifyReplay())
  assert.equal(verify0.ok, true)

  // S12: legalPayloads entry { choice: 2 } is filtered out because selections only offers [1]
  const setNoteGroup = v0.legalActions.find((g) => g.actionId === "setNote")!
  assert.deepEqual(
    setNoteGroup.payloads.map((p) => p.payload),
    [{ choice: 1 }]
  )

  // S3: queryActionChoices with all selections filled still rejects schema-invalid payload without validate()
  const badQuery = await Effect.runPromiseExit(
    inspector.queryChoices(
      v0.pendingWindows[0]!.windowId,
      "P1",
      "badSelectionSchema",
      { v: 9 }
    )
  )
  assert.equal(Exit.isFailure(badQuery), true)
  assert.match(String(badQuery), /IllegalActionError/)

  // S13: Schema.optional(Schema.String) accepts null consistently with exported JSON Schema
  const ack = await runSeeded(
    inspector.submit({
      windowId: v0.pendingWindows[0]!.windowId,
      playerId: "P1",
      actionId: "setNote",
      payload: { choice: 1, note: null }
    })
  )
  assert.equal(ack.result.snapshot.world.score, 11n)
  assert.equal(ack.result.snapshot.world.note, null)
  const verify1 = await Effect.runPromise(inspector.verifyReplay())
  assert.equal(verify1.ok, true)

  // S2: restoring a serialized pre-advance running snapshot replays identically without advancing
  const rawInitial = await Effect.runPromise(createInitialSnapshot(TicTacToeGame))
  const serializedRunning = await Effect.runPromise(
    serializeSnapshot(TicTacToeGame, rawInitial)
  )
  const runningInspector = await runSeeded(createInspectorSession(TicTacToeGame))
  await Effect.runPromise(runningInspector.restoreSnapshot(serializedRunning))
  const verifyRunning = await Effect.runPromise(runningInspector.verifyReplay())
  assert.equal(verifyRunning.ok, true)
  assert.equal(verifyRunning.snapshotEqual, true)
  assert.equal(verifyRunning.eventsEqual, true)

  // S14: non-canonical codec selection (e.g. NumberFromString with offered "01") is consistent across query, discovery, and submit
  type CodeWorld = { readonly value: number }
  const codeGame = await Effect.runPromise(
    defineGame<CodeWorld>({
      id: "non-canonical-selection",
      version: "1.0.0",
      description: "Non-canonical codec selection consistency",
      worldSchema: Schema.Struct({ value: Schema.Int }) as unknown as Schema.Codec<
        CodeWorld,
        Json,
        never,
        never
      >,
      initialWorld: () => ({ value: 0 }),
      flow: Flow.sequence("r", Flow.decision("d", "s"), Flow.complete("c")),
      actions: [
        defineAction<CodeWorld, { code: number }>({
          id: "enterCode",
          description: "Select formatted numeric code",
          paramsSchema: Schema.Struct({
            code: Schema.NumberFromString
          }) as unknown as Schema.Codec<{ code: number }, Json, never, never>,
          selections: [
            {
              name: "code",
              description: "Formatted code",
              kind: "enum",
              options: () => [{ value: "01", label: "Code 01" }]
            }
          ],
          apply: (_w, _p, params) => ({ world: { value: params.code } })
        })
      ],
      decisions: [
        { id: "s", description: "Select", participants: () => ["P1"], actions: ["enterCode"] }
      ]
    })
  )
  const codeInit = await runSeeded(initGame(codeGame))
  const codeWinId = codeInit.snapshot.pending[0]!.windowId
  const codeQuery = await Effect.runPromise(
    queryActionChoices(codeGame, codeInit.snapshot, codeWinId, "P1", "enterCode", {
      code: "01"
    })
  )
  assert.equal(codeQuery.complete, true)
  const discovered = legalActionsForPlayer(codeGame, codeInit.snapshot, "P1")
  assert.deepEqual(discovered[0]!.payloads[0]!.payload, { code: "01" })
  const codeRes = await runSeeded(
    submitCommand(codeGame, codeInit.snapshot, {
      id: "code-1",
      windowId: codeWinId,
      playerId: "P1",
      actionId: "enterCode",
      payload: discovered[0]!.payloads[0]!.payload
    })
  )
  assert.equal(codeRes.snapshot.world.value, 1)
})
