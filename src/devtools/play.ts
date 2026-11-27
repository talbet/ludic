import { argv, exit } from "node:process"
import {
  CantStopGame,
  cantStopThresholdPolicy,
  evaluateCantStopUtility
} from "../examples/cant-stop.js"
import {
  evaluateLoveLetterUtility,
  loveLetterBeliefSampler,
  LoveLetterGame,
  loveLetterHeuristicPolicy
} from "../examples/love-letter.js"
import { TicTacToeGame } from "../examples/tic-tac-toe.js"
import { runInteractiveCli } from "./cli.js"

const gameName = argv[2] ?? "tic-tac-toe"
const seedArg = argv[3] ? Number(argv[3]) : 42
const seed = Number.isInteger(seedArg) ? seedArg : 42

if (gameName === "tic-tac-toe" || gameName === "ttt") {
  await runInteractiveCli(TicTacToeGame, { seed })
} else if (gameName === "cant-stop" || gameName === "cs") {
  await runInteractiveCli(CantStopGame, {
    seed,
    policy: cantStopThresholdPolicy(4),
    evaluate: evaluateCantStopUtility
  })
} else if (gameName === "love-letter" || gameName === "ll") {
  await runInteractiveCli(LoveLetterGame, {
    seed,
    belief: loveLetterBeliefSampler,
    observingPolicy: loveLetterHeuristicPolicy,
    evaluate: evaluateLoveLetterUtility
  })
} else {
  console.error(`Unknown game "${gameName}". Available: tic-tac-toe, cant-stop, love-letter`)
  exit(1)
}
