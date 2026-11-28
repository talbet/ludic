import { Scenario, Viewer } from "../src/index.js"
import { CantStopGame } from "../src/examples/cant-stop.js"
import { LoveLetterGame } from "../src/examples/love-letter.js"
import { makeSealedAuctionFixture, ModernArtGame } from "../src/examples/modern-art.js"
import { TicTacToeGame } from "../src/examples/tic-tac-toe.js"
import { createMatchServer } from "../src/server/index.js"
import { startLudicServer } from "../src/server/ws.js"

const args = process.argv.slice(2)
let port = 4173
let host = "127.0.0.1"
let defaultScenarioId: string | undefined

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--port" && args[i + 1]) {
    port = Number(args[++i])
  } else if (args[i] === "--host" && args[i + 1]) {
    host = args[++i]!
  } else if (args[i] === "--scenario" && args[i + 1]) {
    defaultScenarioId = args[++i]
  }
}

const SealedAuctionGame = makeSealedAuctionFixture({
  balances: { Alice: 30, Bob: 30, Cara: 30 },
  payment: "first-price",
  deadlineMs: 60_000
})

const scenarios = [
  Scenario.fromActions({
    id: "tic-tac-toe:final-turn",
    name: "Tic-Tac-Toe Final Turn",
    description: "X is one move away from winning along the top row",
    game: TicTacToeGame,
    seed: 1,
    steps: [
      { kind: "submit", playerId: "X", actionId: "placeMark", payload: { row: 0, col: 0 } },
      { kind: "submit", playerId: "O", actionId: "placeMark", payload: { row: 1, col: 0 } },
      { kind: "submit", playerId: "X", actionId: "placeMark", payload: { row: 0, col: 1 } },
      { kind: "submit", playerId: "O", actionId: "placeMark", payload: { row: 1, col: 1 } }
    ],
    defaultViewer: Viewer.player("X")
  }),
  Scenario.fromActions({
    id: "sealed-auction:mid-bidding",
    name: "Sealed Auction Mid-Bidding",
    description: "Alice has already submitted a hidden sealed bid; Bob & Cara still deciding",
    game: SealedAuctionGame,
    seed: 7,
    steps: [
      { kind: "submit", playerId: "Alice", actionId: "submitSealedBid", payload: { bid: 14 } }
    ],
    defaultViewer: Viewer.player("Bob")
  })
]

const matchServer = createMatchServer({
  games: [
    { game: TicTacToeGame, seatIds: ["X", "O"] },
    { game: SealedAuctionGame, seatIds: ["Alice", "Bob", "Cara"] },
    { game: ModernArtGame, seatIds: ["Alice", "Bob", "Cara"] },
    { game: LoveLetterGame, seatIds: ["Alice", "Bob", "Cara"] },
    { game: CantStopGame, seatIds: ["P1", "P2"] }
  ],
  scenarios
})

const running = await startLudicServer({
  matchServer,
  host,
  port,
  deadlineSweepIntervalMs: 1_000,
  enableStudioUi: true,
  ...(defaultScenarioId ? { defaultScenarioId } : {})
})

console.log(`Ludic Web Studio running at ${running.httpUrl}`)
console.log(`WebSocket endpoint:         ${running.wsUrl}`)
if (defaultScenarioId) {
  console.log(`Default scenario:           ${defaultScenarioId}`)
}
console.log("Registered games:           " + matchServer.listGames().map((g) => g.gameId).join(", "))
console.log("Registered scenarios:       " + matchServer.listScenarios().map((s) => s.id).join(", "))
