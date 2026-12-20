import test from "node:test"
import assert from "node:assert/strict"
import { Effect, Schema } from "effect"
import {
  canonicalJsonString,
  ChanceError,
  ChanceService,
  createSession,
  defineAction,
  defineGameSync,
  Flow,
  replayGame,
  resolveTriggerQueue,
  type Json
} from "../src/index.js"

const DynamicArenaWorldSchema = Schema.Struct({
  deck: Schema.Array(Schema.String),
  drawn: Schema.Array(Schema.String),
  targets: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      hp: Schema.Int
    })
  ),
  pendingCast: Schema.NullOr(Schema.Literals(["missile", "fail_after_draw"])),
  done: Schema.Boolean,
  turn: Schema.Int
})

type DynamicArenaWorld = typeof DynamicArenaWorldSchema["Type"]

const CastAction = defineAction<DynamicArenaWorld, { mode: "missile" | "fail_after_draw" }>({
  id: "cast",
  description: "Queue a spell that triggers dynamic RNG resolution",
  paramsSchema: Schema.Struct({
    mode: Schema.Literals(["missile", "fail_after_draw"])
  }) as unknown as Schema.Codec<{ mode: "missile" | "fail_after_draw" }, Json, never, never>,
  legalPayloads: () => [{ mode: "missile" }],
  apply: (world, _playerId, params) => ({
    world: { ...world, pendingCast: params.mode },
    events: [{ type: "CastQueued", payload: { mode: params.mode } }]
  })
})

const DynamicArenaGame = defineGameSync<DynamicArenaWorld>({
  id: "dynamic-arena-test",
  version: "1.0.0",
  description: "Exercises TransitionContext.chance and effectful resolveTriggerQueue with dynamic RNG",
  worldSchema: DynamicArenaWorldSchema as unknown as Schema.Codec<
    DynamicArenaWorld,
    Json,
    never,
    never
  >,
  initialWorld: () => ({
    deck: ["a", "b", "c", "d", "e"],
    drawn: [],
    targets: [
      { id: "m1", hp: 2 },
      { id: "m2", hp: 2 },
      { id: "m3", hp: 2 }
    ],
    pendingCast: null,
    done: false,
    turn: 0
  }),
  flow: Flow.sequence(
    "root",
    Flow.transition("shuffleDeck", "shuffleDeck"),
    Flow.until("loop", {
      predicateId: "isDone",
      maxIterations: 20,
      body: Flow.sequence(
        "step",
        Flow.decision("chooseCast", "pickCast"),
        Flow.transition("resolveCast", "resolveCast")
      )
    }),
    Flow.complete("done")
  ),
  actions: [CastAction],
  decisions: [
    {
      id: "pickCast",
      description: "Choose a spell to cast",
      participants: () => ["P1"],
      actions: ["cast"]
    }
  ],
  predicates: [
    {
      id: "isDone",
      description: "All targets eliminated or turn limit reached",
      evaluate: (w) => w.done
    }
  ],
  transitions: [
    {
      id: "shuffleDeck",
      description: "Shuffle initial deck using dynamic Fisher-Yates draws",
      apply: (world, _args, ctx) =>
        Effect.gen(function* () {
          const shuffled = yield* ctx!.chance.shuffle(world.deck, "initial-deck")
          return {
            world: { ...world, deck: [...shuffled] },
            events: [{ type: "DeckShuffled", payload: { count: shuffled.length } }]
          }
        })
    },
    {
      id: "resolveCast",
      description: "Resolve queued spell via resolveTriggerQueue with mid-chain dynamic RNG",
      apply: (world, _args, ctx) =>
        Effect.gen(function* () {
          if (world.pendingCast === "fail_after_draw") {
            yield* ctx!.chance.int(1, 6, "doomed-draw")
            return yield* new ChanceError({
              distributionId: "forced-failure",
              message: "Intentional failure after dynamic draw"
            })
          }

          const queueRes = yield* resolveTriggerQueue<DynamicArenaWorld>({
            world: { ...world, pendingCast: null },
            chance: ctx!.chance,
            initialEvents: [{ type: "FireMissile", payload: { damage: 2 } }],
            handlers: [
              {
                id: "fire-missile",
                description: "Hit a random living target",
                eventType: "FireMissile",
                apply: (w, ev, hCtx) =>
                  Effect.gen(function* () {
                    const living = w.targets.filter((t) => t.hp > 0)
                    if (living.length === 0) {
                      return { world: w }
                    }
                    const chosen = yield* hCtx.chance!.pick(living, "missile-target")
                    const dmg = Number((ev.payload as { damage: number }).damage)
                    const nextTargets = w.targets.map((t) =>
                      t.id === chosen.id ? { ...t, hp: Math.max(0, t.hp - dmg) } : t
                    )
                    const died = chosen.hp - dmg <= 0
                    return {
                      world: { ...w, targets: nextTargets },
                      domainEvents: [
                        { type: "MissileHit", payload: { targetId: chosen.id, damage: dmg } }
                      ],
                      emittedEvents: died
                        ? [{ type: "UnitDied", payload: { targetId: chosen.id } }]
                        : []
                    }
                  })
              }
            ],
            triggers: [
              {
                id: "deathwatch-draw",
                description: "On death, flip a coin and optionally draw a card",
                onEvent: "UnitDied",
                apply: (w, _ev, tCtx) =>
                  Effect.gen(function* () {
                    const bonus = yield* tCtx.chance!.chance(0.5, "deathwatch-coin")
                    if (!bonus || w.deck.length === 0) {
                      return { world: w }
                    }
                    const [top, ...rest] = w.deck
                    return {
                      world: { ...w, deck: rest, drawn: [...w.drawn, top!] },
                      domainEvents: [{ type: "BonusCardDrawn", payload: { card: top! } }]
                    }
                  })
              }
            ]
          })

          const nextTurn = queueRes.world.turn + 1
          const allDead = queueRes.world.targets.every((t) => t.hp <= 0)
          return {
            world: { ...queueRes.world, turn: nextTurn, done: allDead || nextTurn >= 3 },
            events: queueRes.trace
          }
        })
    }
  ]
})

test("Stage 10 Dynamic Chance: seeded determinism, snapshot resume, and exact replay", async () => {
  const runSeeded = async (seed: number) => {
    return Effect.runPromise(
      Effect.gen(function* () {
        const session = yield* createSession(DynamicArenaGame, { seed })
        for (let i = 0; i < 3; i++) {
          const snap = yield* session.getSnapshot()
          const win = snap.pending[0]!
          yield* session.submit({
            id: `cmd-${i}`,
            windowId: win.windowId,
            playerId: "P1",
            actionId: "cast",
            payload: { mode: "missile" }
          })
        }
        const finalSnap = yield* session.getSnapshot()
        const log = yield* session.getReplayLog()
        const replayed = yield* replayGame(DynamicArenaGame, log)
        return { finalSnap, log, replayed }
      }).pipe(Effect.provide(ChanceService.seeded))
    )
  }

  const r1 = await runSeeded(1337)
  const r2 = await runSeeded(1337)

  assert.equal(r1.finalSnap.status, "finished")
  assert.equal(canonicalJsonString(r1.finalSnap), canonicalJsonString(r2.finalSnap))
  assert.equal(
    canonicalJsonString(r1.replayed.snapshot),
    canonicalJsonString(r1.finalSnap)
  )
  // Shuffle draws (4) + missile pick draws (2 -> picks from 3, then 2; 3rd has 1 living so 0 draws) + 3 coin flips = 9
  const chanceEntries = r1.log.entries.filter((e) => e._tag === "Chance")
  assert.equal(chanceEntries.length, 9)
})

test("Stage 10 Dynamic Chance: fixed outcome injection and live-to-replay equivalence", async () => {
  // Shuffle of 5 items draws 4 ints (i=4,3,2,1): [4,3,2,1] = identity permutation
  // Turn 1: pick index 2 ("m3"), coin true -> draws "a"
  // Turn 2: pick index 0 ("m1"), coin false -> no draw
  // Turn 3: only "m2" alive (0 pick draws), coin true -> draws "b"
  const fixedOutcomes: Json[] = [4, 3, 2, 1, 2, true, 0, false, true]

  const fixedResult = await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(DynamicArenaGame)
      for (let i = 0; i < 3; i++) {
        const snap = yield* session.getSnapshot()
        yield* session.submit({
          id: `fix-${i}`,
          windowId: snap.pending[0]!.windowId,
          playerId: "P1",
          actionId: "cast",
          payload: { mode: "missile" }
        })
      }
      return {
        snap: yield* session.getSnapshot(),
        log: yield* session.getReplayLog()
      }
    }).pipe(Effect.provide(ChanceService.fixed(fixedOutcomes)))
  )

  assert.deepEqual(fixedResult.snap.world.drawn, ["a", "b"])
  assert.equal(fixedResult.snap.world.targets.every((t) => t.hp === 0), true)

  const fixedReplay = await Effect.runPromise(replayGame(DynamicArenaGame, fixedResult.log))
  assert.equal(
    canonicalJsonString(fixedReplay.snapshot),
    canonicalJsonString(fixedResult.snap)
  )

  // Live CSPRNG run must also replay byte-for-byte
  const liveResult = await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(DynamicArenaGame)
      for (let i = 0; i < 3; i++) {
        const snap = yield* session.getSnapshot()
        yield* session.submit({
          id: `live-${i}`,
          windowId: snap.pending[0]!.windowId,
          playerId: "P1",
          actionId: "cast",
          payload: { mode: "missile" }
        })
      }
      return {
        snap: yield* session.getSnapshot(),
        log: yield* session.getReplayLog()
      }
    }).pipe(Effect.provide(ChanceService.live))
  )

  const liveReplay = await Effect.runPromise(replayGame(DynamicArenaGame, liveResult.log))
  assert.equal(
    canonicalJsonString(liveReplay.snapshot),
    canonicalJsonString(liveResult.snap)
  )
})

test("Stage 10 Dynamic Chance: failed transition rolls back randomState and replay rejects tampering", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(DynamicArenaGame, { seed: 99 })
      const before = yield* session.getSnapshot()
      const failedExit = yield* Effect.exit(
        session.submit({
          id: "fail-cmd",
          windowId: before.pending[0]!.windowId,
          playerId: "P1",
          actionId: "cast",
          payload: { mode: "fail_after_draw" }
        })
      )
      const after = yield* session.getSnapshot()
      const log = yield* session.getReplayLog()
      return { before, after, failedExit, log }
    }).pipe(Effect.provide(ChanceService.seeded))
  )

  assert.equal(result.failedExit._tag, "Failure")
  assert.equal(canonicalJsonString(result.before), canonicalJsonString(result.after))

  // Tamper with a recorded chance outcome and verify replay fails
  const tamperedEntries = result.log.entries.map((entry, idx) =>
    idx === 0 && entry._tag === "Chance"
      ? {
          ...entry,
          record: { ...entry.record, distributionId: "tampered:dist" }
        }
      : entry
  )
  const tamperExit = await Effect.runPromiseExit(
    replayGame(DynamicArenaGame, { ...result.log, entries: tamperedEntries })
  )
  assert.equal(tamperExit._tag, "Failure")
})
