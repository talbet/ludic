import * as fs from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { generateDocsSiteFiles, type ApiModuleInput } from "../src/devtools/docs-site.js"
import { PRIMITIVE_CATALOG, renderLlmsFullText } from "../src/ir/index.js"
import { TicTacToeGame } from "../src/examples/tic-tac-toe.js"
import { CantStopGame } from "../src/examples/cant-stop.js"
import { LoveLetterGame } from "../src/examples/love-letter.js"
import { ModernArtGame } from "../src/examples/modern-art.js"
import { WonderDraftGame } from "../src/examples/wonder-draft.js"
import { RoboRallyGame } from "../src/examples/roborally.js"
import { AutoBattlerCombatGame, AutoBattlerGame } from "../src/examples/auto-battler.js"
import { FantasySkirmishGame } from "../src/examples/fantasy-skirmish.js"
import { FantasyRaceSimGame, FantasyRacingGame } from "../src/examples/fantasy-racing.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
const DIST_DIR = path.join(ROOT, "dist")
const OUT_DIR = path.join(ROOT, "docs", "site")

const readDtsFilesInDir = (
  dirName: string,
  excludeFiles: readonly string[] = []
): readonly { readonly fileName: string; readonly content: string }[] => {
  const fullDir = path.join(DIST_DIR, dirName)
  if (!fs.existsSync(fullDir)) {
    throw new Error(
      `Missing compiled declarations in ${fullDir}. Run "bun run build" before generating docs.`
    )
  }
  const excluded = new Set(excludeFiles)
  const entries = fs
    .readdirSync(fullDir)
    .filter((f) => f.endsWith(".d.ts") && !excluded.has(f))
    .sort()
  return entries.map((f) => ({
    fileName: `${dirName}/${f}`,
    content: fs.readFileSync(path.join(fullDir, f), "utf8")
  }))
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
  readonly name: string
  readonly version: string
  readonly description: string
}

const modules: readonly ApiModuleInput[] = [
  {
    id: "core",
    title: "Core Kernel & Session",
    importPath: "ludic/core",
    summary: "Serializable continuation kernel, Snapshots, GameDefinition, typed errors, atomic Sessions, and deterministic Replay.",
    dtsFiles: readDtsFilesInDir("core")
  },
  {
    id: "flow",
    title: "Inspectable Flow IR",
    importPath: "ludic/flow",
    summary: "Declarative resumable flow combinators (sequence, branch, until, repeat, decision, simultaneous, race, chance, transition, simulate, tick, interrupt, parallel, complete).",
    dtsFiles: readDtsFilesInDir("flow")
  },
  {
    id: "actions",
    title: "Actions & Progressive Selections",
    importPath: "ludic/actions",
    summary: "Effect Schema-validated actions, JSON Schema export, dependent progressive selection queries, and bounded legal payload discovery.",
    dtsFiles: readDtsFilesInDir("actions")
  },
  {
    id: "decisions",
    title: "Collective Decisions, Auctions & Conflict",
    importPath: "ludic/decisions",
    summary: "Composable TieBreak rules, first-price and second-price (Vickrey) Auction resolvers, and exclusive claim conflict resolution.",
    dtsFiles: readDtsFilesInDir("decisions")
  },
  {
    id: "events",
    title: "Deterministic Trigger Queue & Dependency Graphs",
    importPath: "ludic/events",
    summary: "Priority event queues with replacement, cancellation, snapshot semantics, budget guards, and static mechanic synergy/cycle graphs.",
    dtsFiles: readDtsFilesInDir("events")
  },
  {
    id: "probability",
    title: "Explicit Probability & ChanceService",
    importPath: "ludic/probability",
    summary: "Deterministic SplitMix32 PRNG, inspectable finite/permutation Distributions, and replaceable Effect ChanceService layers.",
    dtsFiles: readDtsFilesInDir("probability")
  },
  {
    id: "simulation",
    title: "Isolated Rollouts & EV Analysis",
    importPath: "ludic/simulation",
    summary: "AgentPolicy protocol, isolated Monte Carlo rollouts, paired-seed action comparisons, and exact chance-branch expectations.",
    dtsFiles: readDtsFilesInDir("simulation")
  },
  {
    id: "information",
    title: "Information Boundaries & Belief Rollouts",
    importPath: "ludic/information",
    summary: "Player/Public/Privileged observation projection, error sanitization, ObservingAgentPolicy, and consistency-verified belief rollouts.",
    dtsFiles: readDtsFilesInDir("information")
  },
  {
    id: "persistence",
    title: "Durable Persistence & Session Recovery",
    importPath: "ludic/persistence",
    summary: "SessionStore Effect service, optimistic concurrency control, persist-before-publish sessions, crash recovery, forking, and atomic JSON file storage (ludic/persistence/fs).",
    dtsFiles: readDtsFilesInDir("persistence")
  },
  {
    id: "multiplayer",
    title: "Transport-Agnostic Multiplayer Gateway",
    importPath: "ludic/multiplayer",
    summary: "Typed JSON wire protocol schemas, authenticated MultiplayerGateway with viewer-projected fan-out, cursor catchup/reconnect, and LocalTransportHub.",
    dtsFiles: readDtsFilesInDir("multiplayer")
  },
  {
    id: "ir",
    title: "Versioned Game IR, DSL & Primitive Catalog",
    importPath: "ludic/ir",
    summary: "Schema-validated GameIR (1.0.0), compact LLM DSL projection (projectGameDsl), PRIMITIVE_CATALOG, and renderLlmsFullText.",
    dtsFiles: readDtsFilesInDir("ir")
  },
  {
    id: "agents",
    title: "Provider-Neutral Playing-Agent Toolbox",
    importPath: "ludic/agents",
    summary: "8-tool provider-neutral AgentToolbox (observe, legalActions, actionChoices, inspect, explainRule, simulate, compare, commit) with strict viewer isolation and JSON Schema definitions.",
    dtsFiles: readDtsFilesInDir("agents")
  },
  {
    id: "benchmark",
    title: "Rulebook-to-Prototype Evaluation Harness",
    importPath: "ludic/benchmark",
    summary: "Automated prototype conformance suite (evaluatePrototype, runBenchmarkSuite, formatBenchmarkReport) verifying IR, rule coverage, fixtures, rollouts, snapshots, replay, safety, and privacy.",
    dtsFiles: readDtsFilesInDir("benchmark", ["held-out.d.ts"])
  },
  {
    id: "verification",
    title: "Acceptance Contracts, Properties, Oracles & Mutation Testing",
    importPath: "ludic/verification",
    summary: "22 stable acceptance contracts (ACCEPTANCE_CONTRACTS, evaluateAcceptanceScorecard), deterministic seeded property runner with shrinking, finite state-space explorer, independent oracles, observational-equivalence privacy audits, and domain mutation checks.",
    dtsFiles: readDtsFilesInDir("verification")
  },
  {
    id: "client",
    title: "Framework-Neutral GameClient, Transports & Scenarios",
    importPath: "ludic/client",
    summary: "Framework-neutral GameClient protocol with explicit capabilities, pluggable Local/Gateway/WebSocket/Replay/SimulationBranch transports, and declarative Scenario fixtures.",
    dtsFiles: readDtsFilesInDir("client")
  },
  {
    id: "server",
    title: "MatchServer, Lobby Lifecycle, Bots & WebSocket Adapter",
    importPath: "ludic/server",
    summary: "Durable MatchServer lifecycle (Lobby -> Active -> Dormant -> Completed -> Archived), generic public/private lobbies, observing bot seats, offline deadline sweeping, restart recovery, and live HTTP+WebSocket server (ludic/server/ws).",
    dtsFiles: readDtsFilesInDir("server")
  },
  {
    id: "web",
    title: "Web Studio, Universal DOM Inspector & Interactive SVG Renderer",
    importPath: "ludic/web",
    summary: "Two independent zero-rules renderers (schema-driven DOM Inspector and interactive SVG Board Renderer) consuming the same GameClient contract, plus standalone Web Studio shell.",
    dtsFiles: readDtsFilesInDir("web")
  },
  {
    id: "devtools",
    title: "Universal Inspector & Docs Generator",
    importPath: "ludic/devtools",
    summary: "Protocol-first InspectorSession, replay verification, CLI runner, and local static API documentation generator.",
    dtsFiles: readDtsFilesInDir("devtools")
  }
]

// Released reference games (Stages 1-6). Held-out Stage 7 benchmark scenarios
// (`docs/benchmarks/*.md`) are intentionally withheld from `docs/llms-full.txt`
// and the published docs site so coding-agent benchmark runs remain uncontaminated.
const games = [
  TicTacToeGame,
  CantStopGame,
  LoveLetterGame,
  ModernArtGame,
  WonderDraftGame,
  RoboRallyGame,
  AutoBattlerGame,
  AutoBattlerCombatGame,
  FantasySkirmishGame,
  FantasyRacingGame,
  FantasyRaceSimGame
] as const

const guideMarkdown = fs.readFileSync(path.join(ROOT, "docs", "GUIDE.md"), "utf8")
const planMarkdown = fs.readFileSync(path.join(ROOT, "docs", "PLAN.md"), "utf8")
const llmsText = fs.readFileSync(path.join(ROOT, "docs", "llms.txt"), "utf8")
const llmsFullText = renderLlmsFullText({
  packageVersion: pkg.version,
  games,
  guideMarkdown
})

fs.writeFileSync(path.join(ROOT, "docs", "llms-full.txt"), llmsFullText, "utf8")

const site = generateDocsSiteFiles({
  packageName: pkg.name,
  packageVersion: pkg.version,
  description: pkg.description,
  modules,
  games,
  guideMarkdown,
  planMarkdown,
  llmsText,
  llmsFullText,
  primitiveCatalogJson: JSON.stringify(PRIMITIVE_CATALOG, null, 2)
})

fs.rmSync(OUT_DIR, { recursive: true, force: true })
for (const [relPath, content] of Object.entries(site.files)) {
  const fullPath = path.join(OUT_DIR, relPath)
  fs.mkdirSync(path.dirname(fullPath), { recursive: true })
  fs.writeFileSync(fullPath, content, "utf8")
}

console.log(
  `Generated docs/llms-full.txt (${llmsFullText.length} bytes) and local API docs site in ${OUT_DIR} (${site.stats.pageCount} HTML pages, ${site.stats.moduleCount} modules, ${site.stats.symbolCount} symbols, ${site.stats.gameCount} games).`
)
console.log(`Open locally: file://${path.join(OUT_DIR, "index.html")}`)
