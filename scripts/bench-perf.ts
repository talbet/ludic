import { performance } from "node:perf_hooks"
import { Effect } from "effect"
import {
  ChanceService,
  createSession,
  decodeGameIR,
  extractGameIR,
  initGame,
  legalActionsForPlayer,
  replayGame,
  runRollouts,
  submitCommand
} from "../src/index.js"
import { CantStopGame } from "../src/examples/cant-stop.js"
import { FantasySkirmishGame } from "../src/examples/fantasy-skirmish.js"
import { MarketMakerGame } from "../src/examples/market-maker.js"
import { TicTacToeGame } from "../src/examples/tic-tac-toe.js"

const measureMs = async <A>(fn: () => Promise<A>): Promise<{ readonly value: A; readonly ms: number }> => {
  const t0 = performance.now()
  const value = await fn()
  return { value, ms: Math.max(0.01, performance.now() - t0) }
}

const main = async () => {
  console.log(`Ludic Performance Baselines (runtime: ${typeof Bun !== "undefined" ? `Bun ${Bun.version}` : `Node ${process.version}`})`)
  console.log("=".repeat(72))

  // 1. Transition throughput (Tic-Tac-Toe opening moves)
  const initTtt = await Effect.runPromise(
    initGame(TicTacToeGame, { seed: 42 }).pipe(Effect.provide(ChanceService.seeded))
  )
  const transIters = 1000
  const trans = await measureMs(async () => {
    const winId = initTtt.snapshot.pending[0]!.windowId
    for (let i = 0; i < transIters; i++) {
      await Effect.runPromise(
        submitCommand(TicTacToeGame, initTtt.snapshot, {
          id: `perf-${i}`,
          windowId: winId,
          playerId: "X",
          actionId: "placeMark",
          payload: { row: 1, col: 1 }
        }).pipe(Effect.provide(ChanceService.seeded))
      )
    }
  })
  console.log(
    `1. Single transition (Tic-Tac-Toe): ${transIters} transitions in ${trans.ms.toFixed(1)} ms (${Math.round((transIters / trans.ms) * 1000).toLocaleString()} trans/s)`
  )

  // 2. Legal-action discovery throughput
  const discIters = 2000
  const disc = await measureMs(async () => {
    for (let i = 0; i < discIters; i++) {
      legalActionsForPlayer(TicTacToeGame, initTtt.snapshot, "X")
    }
  })
  console.log(
    `2. Legal-action discovery (Tic-Tac-Toe): ${discIters} queries in ${disc.ms.toFixed(1)} ms (${Math.round((discIters / disc.ms) * 1000).toLocaleString()} queries/s)`
  )

  // 3. Rollout simulation throughput (Tic-Tac-Toe & Fantasy Skirmish)
  const tttRoll = await measureMs(() =>
    Effect.runPromise(
      runRollouts(TicTacToeGame, initTtt.snapshot, {
        samples: 300,
        baseSeed: 100,
        perspectivePlayerId: "X",
        evaluate: (s, pid) => (TicTacToeGame.getOutcome!(s.world).winner === pid ? 1 : 0)
      })
    )
  )
  console.log(
    `3a. Rollouts (Tic-Tac-Toe): ${tttRoll.value.stats.samples} games (${tttRoll.value.averageDecisions.toFixed(1)} dec/game) in ${tttRoll.ms.toFixed(1)} ms (${Math.round((tttRoll.value.stats.samples / tttRoll.ms) * 1000).toLocaleString()} games/s)`
  )

  const initSkirmish = await Effect.runPromise(
    initGame(FantasySkirmishGame, { seed: 42 }).pipe(Effect.provide(ChanceService.seeded))
  )
  const skirRoll = await measureMs(() =>
    Effect.runPromise(
      runRollouts(FantasySkirmishGame, initSkirmish.snapshot, {
        samples: 150,
        baseSeed: 200,
        perspectivePlayerId: "P1",
        evaluate: (s, pid) => (FantasySkirmishGame.getOutcome!(s.world).winner === pid ? 1 : 0)
      })
    )
  )
  console.log(
    `3b. Rollouts (Fantasy Skirmish): ${skirRoll.value.stats.samples} games (${skirRoll.value.averageDecisions.toFixed(1)} dec/game) in ${skirRoll.ms.toFixed(1)} ms (${Math.round((skirRoll.value.stats.samples / skirRoll.ms) * 1000).toLocaleString()} games/s)`
  )

  // 4. Exact 4d6 Chance Enumeration (Can't Stop)
  const dist4d6 = CantStopGame.distributions["roll4d6"]!
  const enumRuns = 50
  const enumRes = await measureMs(async () => {
    let size = 0
    for (let i = 0; i < enumRuns; i++) {
      size = dist4d6.enumerate()!.length
    }
    return size
  })
  console.log(
    `4. Exact 4d6 enumeration (${enumRes.value} outcomes): ${enumRuns} runs in ${enumRes.ms.toFixed(1)} ms (${(enumRes.ms / enumRuns).toFixed(2)} ms/enum)`
  )

  // 5. Replay throughput (complete Market Maker 3-day session)
  const mmLog = await Effect.runPromise(
    Effect.gen(function* () {
      const session = yield* createSession(MarketMakerGame, { seed: 77 })
      let guard = 0
      while (guard < 30) {
        guard++
        const snap = yield* session.getSnapshot()
        if (snap.status !== "waiting") break
        const w = snap.pending[0]!
        for (const pid of w.participants) {
          const cur = yield* session.getSnapshot()
          if (!cur.pending.some((pw) => pw.windowId === w.windowId)) break
          const legal = legalActionsForPlayer(MarketMakerGame, cur, pid)
          const g = legal[0]!
          yield* session.submit({
            id: `mm-${guard}-${pid}`,
            windowId: w.windowId,
            playerId: pid,
            actionId: g.actionId,
            payload: g.payloads[0]!.payload
          })
        }
      }
      return yield* session.getReplayLog()
    }).pipe(Effect.provide(ChanceService.seeded))
  )
  const replayRuns = 200
  const rep = await measureMs(async () => {
    for (let i = 0; i < replayRuns; i++) {
      await Effect.runPromise(replayGame(MarketMakerGame, mmLog))
    }
  })
  console.log(
    `5. Full Replay (Market Maker 3-day session): ${replayRuns} replays in ${rep.ms.toFixed(1)} ms (${Math.round((replayRuns / rep.ms) * 1000).toLocaleString()} replays/s)`
  )

  // 6. GameIR extract + JSON stringify + decodeGameIR
  const irRuns = 100
  const irBench = await measureMs(async () => {
    let bytes = 0
    for (let i = 0; i < irRuns; i++) {
      const ir = extractGameIR(CantStopGame)
      const json = JSON.stringify(ir)
      bytes = json.length
      await Effect.runPromise(decodeGameIR(json))
    }
    return bytes
  })
  console.log(
    `6. GameIR extract+decode (Can't Stop, ${irBench.value} bytes): ${irRuns} cycles in ${irBench.ms.toFixed(1)} ms (${(irBench.ms / irRuns).toFixed(2)} ms/cycle)`
  )
}

await main()
