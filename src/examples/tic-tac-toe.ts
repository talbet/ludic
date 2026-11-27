import { Schema } from "effect"
import { defineAction } from "../actions/index.js"
import { defineGameSync } from "../core/definition.js"
import type { Json } from "../core/types.js"
import { Flow } from "../flow/index.js"

export const MarkSchema = Schema.Literals(["X", "O"])
export type Mark = typeof MarkSchema["Type"]

export const CellSchema = Schema.NullOr(MarkSchema)
export type Cell = typeof CellSchema["Type"]

export const TicTacToeWorldSchema = Schema.Struct({
  board: Schema.Array(CellSchema),
  activePlayer: MarkSchema,
  winner: Schema.NullOr(MarkSchema),
  isDraw: Schema.Boolean,
  turnCount: Schema.Int
})

export type TicTacToeWorld = typeof TicTacToeWorldSchema["Type"]

const WIN_LINES: readonly (readonly [number, number, number])[] = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6]
]

export const findWinner = (board: readonly Cell[]): Mark | null => {
  for (const [a, b, c] of WIN_LINES) {
    const mark = board[a]
    if (mark !== null && mark !== undefined && mark === board[b] && mark === board[c]) {
      return mark
    }
  }
  return null
}

const PlaceMarkParamsSchema = Schema.Struct({
  row: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  col: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))
})

const PlaceMarkAction = defineAction({
  id: "placeMark",
  description: "Place your mark on an empty cell (row 0-2, col 0-2)",
  source: {
    document: "tic-tac-toe-rules",
    section: "Taking a Turn",
    note: "Players alternate placing their mark in any empty square on the 3x3 grid."
  },
  paramsSchema: PlaceMarkParamsSchema as unknown as Schema.Codec<
    { readonly row: number; readonly col: number },
    Json,
    never,
    never
  >,
  selections: [
    {
      name: "row",
      description: "Choose a row with at least one empty cell",
      kind: "coordinate",
      options: (world: TicTacToeWorld) => {
        const rows: { value: Json; label: string }[] = []
        for (let r = 0; r < 3; r++) {
          const hasEmpty =
            world.board[r * 3] === null ||
            world.board[r * 3 + 1] === null ||
            world.board[r * 3 + 2] === null
          if (hasEmpty) {
            rows.push({ value: r, label: `row ${r}` })
          }
        }
        return rows
      }
    },
    {
      name: "col",
      description: "Choose an empty column in the selected row",
      kind: "coordinate",
      options: (world: TicTacToeWorld, _playerId, partial) => {
        const row = typeof partial.row === "number" ? partial.row : -1
        if (row < 0 || row > 2) return []
        const cols: { value: Json; label: string }[] = []
        for (let c = 0; c < 3; c++) {
          if (world.board[row * 3 + c] === null) {
            cols.push({ value: c, label: `col ${c}` })
          }
        }
        return cols
      }
    }
  ],
  formatPayload: (p) => `(${p.row}, ${p.col})`,
  validate: (world, playerId, params) => {
    if (world.winner !== null || world.isDraw) {
      return { ok: false, reason: "Game is already over" }
    }
    if (world.activePlayer !== playerId) {
      return { ok: false, reason: `It is ${world.activePlayer}'s turn` }
    }
    const index = params.row * 3 + params.col
    if (world.board[index] !== null) {
      return { ok: false, reason: `Cell (${params.row}, ${params.col}) is already occupied` }
    }
    return { ok: true }
  },
  apply: (world, playerId, params) => {
    const index = params.row * 3 + params.col
    const nextBoard = world.board.slice()
    nextBoard[index] = playerId as Mark
    return {
      world: {
        ...world,
        board: nextBoard,
        turnCount: world.turnCount + 1
      },
      events: [
        {
          type: "MarkPlaced",
          payload: {
            player: playerId,
            row: params.row,
            col: params.col
          }
        }
      ]
    }
  }
})

export const formatTicTacToeBoard = (world: TicTacToeWorld): string => {
  const cell = (idx: number) => world.board[idx] ?? "."
  const lines = [
    "    0   1   2",
    `0   ${cell(0)} | ${cell(1)} | ${cell(2)}`,
    "   ---+---+---",
    `1   ${cell(3)} | ${cell(4)} | ${cell(5)}`,
    "   ---+---+---",
    `2   ${cell(6)} | ${cell(7)} | ${cell(8)}`
  ]
  if (world.winner) {
    lines.push(`Winner: ${world.winner}`)
  } else if (world.isDraw) {
    lines.push("Result: Draw")
  } else {
    lines.push(`Active player: ${world.activePlayer} (turn ${world.turnCount + 1})`)
  }
  return lines.join("\n")
}

export const TicTacToeGame = defineGameSync<TicTacToeWorld>({
  id: "tic-tac-toe",
  version: "1.0.0",
  description: "Classic 3x3 Tic-tac-toe demonstrating Stage 1 kernel, progressive selections, and deterministic replay.",
  worldSchema: TicTacToeWorldSchema as unknown as Schema.Codec<
    TicTacToeWorld,
    Json,
    never,
    never
  >,
  initialWorld: () => ({
    board: [null, null, null, null, null, null, null, null, null],
    activePlayer: "X",
    winner: null,
    isDraw: false,
    turnCount: 0
  }),
  flow: Flow.sequence(
    "ttt.root",
    Flow.until("ttt.loop", {
      predicateId: "isGameOver",
      maxIterations: 9,
      body: Flow.sequence(
        "ttt.turn",
        Flow.decision("ttt.takeTurn", "activePlayerMove"),
        Flow.transition("ttt.evaluate", "evaluateBoard")
      )
    }),
    Flow.complete("ttt.done")
  ),
  actions: [PlaceMarkAction],
  decisions: [
    {
      id: "activePlayerMove",
      description: "Active player chooses an empty cell to mark",
      source: { document: "tic-tac-toe-rules", section: "Turn Order" },
      participants: (world) => [world.activePlayer],
      actions: ["placeMark"]
    }
  ],
  predicates: [
    {
      id: "isGameOver",
      description: "True when a player has three in a row or all 9 squares are filled",
      source: { document: "tic-tac-toe-rules", section: "Winning & Draw" },
      evaluate: (world) => world.winner !== null || world.isDraw
    }
  ],
  transitions: [
    {
      id: "evaluateBoard",
      description: "Check for three-in-a-row win or draw, otherwise advance turn to the other player",
      source: { document: "tic-tac-toe-rules", section: "Winning & Draw" },
      apply: (world) => {
        const winner = findWinner(world.board)
        if (winner !== null) {
          return {
            world: { ...world, winner },
            events: [{ type: "WinnerDeclared", payload: { winner } }]
          }
        }
        const isDraw = world.board.every((cell) => cell !== null)
        if (isDraw) {
          return {
            world: { ...world, isDraw: true },
            events: [{ type: "GameDrawn", payload: null }]
          }
        }
        const nextPlayer: Mark = world.activePlayer === "X" ? "O" : "X"
        return {
          world: { ...world, activePlayer: nextPlayer },
          events: [{ type: "TurnAdvanced", payload: { activePlayer: nextPlayer } }]
        }
      }
    }
  ],
  formatWorld: formatTicTacToeBoard,
  getOutcome: (world) => ({
    winner: world.winner,
    isDraw: world.isDraw,
    summary: world.winner
      ? `${world.winner} wins in ${world.turnCount} turns`
      : world.isDraw
        ? "Draw"
        : "In progress"
  })
})
