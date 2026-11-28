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
import { AutoBattlerCombatGame, AutoBattlerGame } from "../examples/auto-battler.js"
import { CoupLiteGame } from "../examples/coup-lite.js"
import { FantasyRacingGame } from "../examples/fantasy-racing.js"
import { FantasySkirmishGame } from "../examples/fantasy-skirmish.js"
import { MarketMakerGame } from "../examples/market-maker.js"
import { ModernArtGame } from "../examples/modern-art.js"
import { RoboRallyGame } from "../examples/roborally.js"
import { TicTacToeGame } from "../examples/tic-tac-toe.js"
import { WonderDraftGame } from "../examples/wonder-draft.js"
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
} else if (gameName === "modern-art" || gameName === "ma") {
  await runInteractiveCli(ModernArtGame, { seed })
} else if (gameName === "wonder-draft" || gameName === "wd") {
  await runInteractiveCli(WonderDraftGame, { seed })
} else if (gameName === "roborally" || gameName === "rr") {
  await runInteractiveCli(RoboRallyGame, { seed })
} else if (gameName === "auto-battler" || gameName === "ab" || gameName === "critter-clash") {
  await runInteractiveCli(AutoBattlerGame, { seed })
} else if (gameName === "auto-battler-combat") {
  await runInteractiveCli(AutoBattlerCombatGame, { seed })
} else if (gameName === "fantasy-skirmish" || gameName === "skirmish") {
  await runInteractiveCli(FantasySkirmishGame, { seed })
} else if (gameName === "fantasy-racing" || gameName === "racing") {
  await runInteractiveCli(FantasyRacingGame, { seed })
} else if (gameName === "coup-lite" || gameName === "coup" || gameName === "crown-and-dagger") {
  await runInteractiveCli(CoupLiteGame, { seed })
} else if (gameName === "market-maker" || gameName === "market" || gameName === "spice-guild") {
  await runInteractiveCli(MarketMakerGame, { seed })
} else {
  console.error(
    `Unknown game "${gameName}". Available: tic-tac-toe, cant-stop, love-letter, modern-art, wonder-draft, roborally, auto-battler, auto-battler-combat, fantasy-skirmish, fantasy-racing, coup-lite, market-maker`
  )
  exit(1)
}
