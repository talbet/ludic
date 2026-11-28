import * as path from "node:path"
import { argv, exit } from "node:process"
import { pathToFileURL } from "node:url"
import { Effect } from "effect"
import {
  CrownAndDaggerRulebook,
  HELD_OUT_RULEBOOKS,
  SpiceGuildRulebook,
  type HeldOutRulebookKey
} from "../src/benchmark/held-out.js"
import {
  evaluatePrototype,
  formatBenchmarkReport,
  runBenchmarkSuite
} from "../src/benchmark/index.js"
import type { GameDefinition } from "../src/core/definition.js"
import { CantStopGame } from "../src/examples/cant-stop.js"
import { CoupLiteGame } from "../src/examples/coup-lite.js"
import { FantasyRacingGame } from "../src/examples/fantasy-racing.js"
import { FantasySkirmishGame } from "../src/examples/fantasy-skirmish.js"
import { MarketMakerGame } from "../src/examples/market-maker.js"
import { TicTacToeGame } from "../src/examples/tic-tac-toe.js"

const USAGE =
  "Usage: bun run benchmark [-- --rulebook <crown-and-dagger|spice-guild-exchange> --candidate <module-path> [--export <name>]]"

interface ParsedCliArgs {
  readonly candidate?: string
  readonly rulebook?: string
  readonly exportName?: string
  readonly hasAnyFlag: boolean
}

const parseCliArgs = (rawArgs: readonly string[]): ParsedCliArgs => {
  let candidate: string | undefined
  let rulebook: string | undefined
  let exportName: string | undefined
  let hasAnyFlag = false

  const readFlagValue = (flag: string, idx: number): string => {
    const val = rawArgs[idx + 1]
    if (val === undefined || val.startsWith("--") || val.trim().length === 0) {
      console.error(`Missing value for ${flag}.\n${USAGE}`)
      exit(1)
    }
    return val
  }

  for (let i = 0; i < rawArgs.length; i++) {
    const token = rawArgs[i]!
    if (token === "--") continue
    hasAnyFlag = true
    if (token === "--candidate") {
      candidate = readFlagValue(token, i)
      i++
    } else if (token === "--rulebook") {
      rulebook = readFlagValue(token, i)
      i++
    } else if (token === "--export") {
      exportName = readFlagValue(token, i)
      i++
    } else {
      console.error(`Unknown argument "${token}".\n${USAGE}`)
      exit(1)
    }
  }

  return {
    ...(candidate !== undefined ? { candidate } : {}),
    ...(rulebook !== undefined ? { rulebook } : {}),
    ...(exportName !== undefined ? { exportName } : {}),
    hasAnyFlag
  }
}

const isGameDefinition = (value: unknown): value is GameDefinition<any, any> =>
  value !== null &&
  typeof value === "object" &&
  typeof (value as Record<string, unknown>)["id"] === "string" &&
  typeof (value as Record<string, unknown>)["version"] === "string" &&
  typeof (value as Record<string, unknown>)["program"] === "object" &&
  typeof (value as Record<string, unknown>)["initialWorld"] === "function"

const cli = parseCliArgs(argv.slice(2))

if (cli.hasAnyFlag) {
  if (!cli.candidate || !cli.rulebook) {
    console.error(`Both --rulebook and --candidate are required when evaluating a candidate.\n${USAGE}`)
    exit(1)
  }
  if (!Object.hasOwn(HELD_OUT_RULEBOOKS, cli.rulebook)) {
    console.error(
      `Unknown --rulebook "${cli.rulebook}". Available: ${Object.keys(HELD_OUT_RULEBOOKS).join(", ")}`
    )
    exit(1)
  }
  const resolvedPath = path.resolve(cli.candidate)
  const mod = (await import(pathToFileURL(resolvedPath).href)) as Record<string, unknown>
  let candidate: GameDefinition<any, any> | undefined
  if (cli.exportName) {
    const picked = mod[cli.exportName]
    if (isGameDefinition(picked)) candidate = picked
  } else if (isGameDefinition(mod["default"])) {
    candidate = mod["default"]
  } else {
    for (const val of Object.values(mod)) {
      if (isGameDefinition(val)) {
        candidate = val
        break
      }
    }
  }
  if (!candidate) {
    console.error(
      `Could not find a valid GameDefinition export in ${resolvedPath}${cli.exportName ? ` (export "${cli.exportName}")` : ""}`
    )
    exit(1)
  }

  const rulebook = HELD_OUT_RULEBOOKS[cli.rulebook as HeldOutRulebookKey]
  const report = await Effect.runPromise(
    evaluatePrototype(candidate, {
      rulebook,
      simulatedGames: 5,
      baseSeed: 7001
    })
  )
  console.log(formatBenchmarkReport(report))
  if (!report.passed) {
    exit(1)
  }
  exit(0)
}

// Default self-verification suite: validates bundled reference baselines against
// the separately maintained held-out fixtures plus core engine reference games.
const suite = await Effect.runPromise(
  runBenchmarkSuite([
    {
      game: CoupLiteGame,
      options: {
        rulebook: CrownAndDaggerRulebook,
        simulatedGames: 5,
        baseSeed: 7001
      }
    },
    {
      game: MarketMakerGame,
      options: {
        rulebook: SpiceGuildRulebook,
        simulatedGames: 5,
        baseSeed: 7101
      }
    },
    {
      game: TicTacToeGame,
      options: {
        simulatedGames: 4,
        baseSeed: 7201
      }
    },
    {
      game: CantStopGame,
      options: {
        simulatedGames: 3,
        maxDecisionsPerGame: 600,
        baseSeed: 7301
      }
    },
    {
      game: FantasySkirmishGame,
      options: {
        simulatedGames: 4,
        baseSeed: 7401
      }
    },
    {
      game: FantasyRacingGame,
      options: {
        simulatedGames: 3,
        baseSeed: 7501
      }
    }
  ])
)

for (const report of suite.reports) {
  console.log(formatBenchmarkReport(report))
  console.log("")
}

console.log(
  `Benchmark Suite Summary: ${suite.reports.filter((r) => r.passed).length}/${suite.reports.length} passed | average score ${suite.averageScore}/100`
)
console.log(USAGE)

if (!suite.allPassed) {
  exit(1)
}
