import { Effect, Schema } from "effect"
import { defineAction } from "../actions/index.js"
import {
  CompletionPolicy,
  defineGameSync,
  TimeoutPolicy,
  type GameDefinition
} from "../core/definition.js"
import type { DomainEventInput, Json, Viewer } from "../core/types.js"
import {
  Replacement,
  resolveTriggerQueue,
  type EventHandler,
  type MechanicProducerSpec,
  type QueuedTriggerInput,
  type ReplacementRule,
  type TriggerRule
} from "../events/index.js"
import { Flow } from "../flow/index.js"
import { Distribution } from "../probability/index.js"

// ---------------------------------------------------------------------------
// RoboRally Factory Arena — Secret Simultaneous Programming + Trigger Queue
// ---------------------------------------------------------------------------

export const DirectionSchema = Schema.Literals(["N", "E", "S", "W"])
export type Direction = typeof DirectionSchema["Type"]

export const ProgramCardKindSchema = Schema.Literals([
  "Move1",
  "Move2",
  "Backup",
  "TurnLeft",
  "TurnRight",
  "UTurn"
])
export type ProgramCardKind = typeof ProgramCardKindSchema["Type"]

export const ProgramCardSchema = Schema.Struct({
  id: Schema.String,
  kind: ProgramCardKindSchema,
  priority: Schema.Int
})
export type ProgramCard = typeof ProgramCardSchema["Type"]

export const RobotStateSchema = Schema.Struct({
  id: Schema.String,
  x: Schema.Int,
  y: Schema.Int,
  dir: DirectionSchema,
  startX: Schema.Int,
  startY: Schema.Int,
  damage: Schema.Int,
  shield: Schema.Boolean,
  flagsCaptured: Schema.Int,
  hand: Schema.Array(ProgramCardSchema),
  program: Schema.Array(ProgramCardSchema)
})
export type RobotState = typeof RobotStateSchema["Type"]

export const RoboRallyWorldSchema = Schema.Struct({
  width: Schema.Int,
  height: Schema.Int,
  round: Schema.Int,
  maxRounds: Schema.Int,
  robots: Schema.Record(Schema.String, RobotStateSchema),
  robotOrder: Schema.Array(Schema.String),
  winner: Schema.NullOr(Schema.String),
  log: Schema.Array(Schema.String)
}) as unknown as Schema.Codec<RoboRallyWorld, Json, never, never>

export interface RoboRallyWorld {
  readonly width: number
  readonly height: number
  readonly round: number
  readonly maxRounds: number
  readonly robots: Readonly<Record<string, RobotState>>
  readonly robotOrder: readonly string[]
  readonly winner: string | null
  readonly log: readonly string[]
}

export interface RoboRallyObservation {
  readonly width: number
  readonly height: number
  readonly round: number
  readonly maxRounds: number
  readonly robots: Readonly<
    Record<
      string,
      {
        readonly id: string
        readonly x: number
        readonly y: number
        readonly dir: Direction
        readonly damage: number
        readonly shield: boolean
        readonly flagsCaptured: number
        readonly hand: readonly ProgramCard[] | "[HIDDEN]"
        readonly programmedCount: number
      }
    >
  >
  readonly robotOrder: readonly string[]
  readonly winner: string | null
  readonly log: readonly string[]
}

const BOARD_WIDTH = 5
const BOARD_HEIGHT = 5
const PIT_POS = { x: 2, y: 3 } as const
const GEAR_CW_POS = { x: 3, y: 1 } as const
const CONVEYORS: readonly { readonly x: number; readonly y: number; readonly dir: Direction }[] = [
  { x: 1, y: 2, dir: "E" },
  { x: 2, y: 2, dir: "N" },
  { x: 3, y: 2, dir: "E" }
]
const FLAGS: readonly { readonly flag: number; readonly x: number; readonly y: number }[] = [
  { flag: 1, x: 2, y: 1 },
  { flag: 2, x: 4, y: 0 }
]
const LASER_ROW_Y = 1

export const PROGRAM_DECK: readonly ProgramCard[] = [
  { id: "c-m2-a", kind: "Move2", priority: 740 },
  { id: "c-m2-b", kind: "Move2", priority: 700 },
  { id: "c-m1-a", kind: "Move1", priority: 560 },
  { id: "c-m1-b", kind: "Move1", priority: 520 },
  { id: "c-m1-c", kind: "Move1", priority: 480 },
  { id: "c-bk-a", kind: "Backup", priority: 430 },
  { id: "c-tr-a", kind: "TurnRight", priority: 340 },
  { id: "c-tr-b", kind: "TurnRight", priority: 300 },
  { id: "c-tl-a", kind: "TurnLeft", priority: 240 },
  { id: "c-tl-b", kind: "TurnLeft", priority: 200 },
  { id: "c-ut-a", kind: "UTurn", priority: 120 },
  { id: "c-m1-d", kind: "Move1", priority: 500 }
]

const DIR_DELTA: Readonly<Record<Direction, { readonly dx: number; readonly dy: number }>> = {
  N: { dx: 0, dy: -1 },
  E: { dx: 1, dy: 0 },
  S: { dx: 0, dy: 1 },
  W: { dx: -1, dy: 0 }
}

const TURN_LEFT: Readonly<Record<Direction, Direction>> = {
  N: "W",
  W: "S",
  S: "E",
  E: "N"
}

const TURN_RIGHT: Readonly<Record<Direction, Direction>> = {
  N: "E",
  E: "S",
  S: "W",
  W: "N"
}

const TURN_U: Readonly<Record<Direction, Direction>> = {
  N: "S",
  S: "N",
  E: "W",
  W: "E"
}

const isOutOfBoundsOrPit = (w: RoboRallyWorld, x: number, y: number): boolean =>
  x < 0 || x >= w.width || y < 0 || y >= w.height || (x === PIT_POS.x && y === PIT_POS.y)

const robotAt = (w: RoboRallyWorld, x: number, y: number, excludeId?: string): RobotState | null => {
  for (const id of w.robotOrder) {
    if (id === excludeId) continue
    const r = w.robots[id]!
    if (r.x === x && r.y === y) return r
  }
  return null
}

const updateRobot = (
  w: RoboRallyWorld,
  id: string,
  fn: (r: RobotState) => RobotState,
  logLine?: string
): RoboRallyWorld => ({
  ...w,
  robots: {
    ...w.robots,
    [id]: fn(w.robots[id]!)
  },
  ...(logLine !== undefined ? { log: [...w.log, logLine] } : {})
})

// ---------------------------------------------------------------------------
// Declarative Trigger Queue Mechanics (Handlers, Replacements, Triggers)
// ---------------------------------------------------------------------------

const roboProducers: readonly MechanicProducerSpec[] = [
  {
    id: "RegisterDeck",
    description: "Executes programmed movement cards ordered by card speed priority",
    emits: ["ExecuteRegister"],
    source: { document: "roborally-rules", section: "Registers" }
  },
  {
    id: "FactoryBoard",
    description: "Runs conveyor belts, gears, factory lasers, and flag checks each register",
    emits: ["ConveyorPhase", "GearPhase", "LaserFired", "CheckFlags"],
    source: { document: "roborally-rules", section: "Board Elements" }
  }
]

const roboHandlers: readonly EventHandler<RoboRallyWorld>[] = [
  {
    id: "handleExecuteRegister",
    description: "Executes a single robot's programmed register card",
    eventType: "ExecuteRegister",
    emits: ["RobotMoved", "RobotRotated"],
    source: { document: "roborally-rules", section: "Register Execution" },
    apply: (world, event) => {
      const p = event.payload as { readonly robotId: string; readonly card: ProgramCard }
      const robot = world.robots[p.robotId]
      if (!robot) return { world }

      if (p.card.kind === "TurnLeft" || p.card.kind === "TurnRight" || p.card.kind === "UTurn") {
        const nextDir =
          p.card.kind === "TurnLeft"
            ? TURN_LEFT[robot.dir]
            : p.card.kind === "TurnRight"
              ? TURN_RIGHT[robot.dir]
              : TURN_U[robot.dir]
        const nextW = updateRobot(
          world,
          robot.id,
          (r) => ({ ...r, dir: nextDir }),
          `${robot.id} ${p.card.kind} -> facing ${nextDir}`
        )
        return {
          world: nextW,
          emittedEvents: [
            {
              type: "RobotRotated",
              payload: { robotId: robot.id, dir: nextDir, card: p.card.kind },
              priority: 50
            }
          ]
        }
      }

      const steps = p.card.kind === "Move2" ? 2 : 1
      const moveDir = p.card.kind === "Backup" ? TURN_U[robot.dir] : robot.dir
      // Emit only step 1; handleRobotStep schedules remaining steps after step 1 hazards resolve
      const emitted: QueuedTriggerInput[] = [
        {
          type: "RobotStep",
          payload: { robotId: robot.id, dir: moveDir, remainingSteps: steps },
          priority: 100
        }
      ]
      return { world, emittedEvents: emitted }
    }
  },
  {
    id: "handleRobotStep",
    description: "Moves a robot 1 tile in a direction, resolving full push chains before scheduling remaining steps",
    eventType: "RobotStep",
    emits: ["RobotMoved", "RobotPushed"],
    source: { document: "roborally-rules", section: "Movement & Pushing" },
    apply: (world, event) => {
      const p = event.payload as {
        readonly robotId: string
        readonly dir: Direction
        readonly remainingSteps?: number
      }
      const robot = world.robots[p.robotId]
      if (!robot) return { world }

      const delta = DIR_DELTA[p.dir]
      const nx = robot.x + delta.dx
      const ny = robot.y + delta.dy
      const remainingSteps = p.remainingSteps ?? 1

      // Collect the full contiguous push chain starting at (nx, ny)
      const pushChain: RobotState[] = []
      const visited = new Set<string>([robot.id])
      let cx = nx
      let cy = ny
      while (true) {
        const blocker = robotAt(world, cx, cy, robot.id)
        if (!blocker || visited.has(blocker.id)) break
        visited.add(blocker.id)
        pushChain.push(blocker)
        cx += delta.dx
        cy += delta.dy
      }

      const emitted: QueuedTriggerInput[] = []
      let currentWorld = world

      // Move farthest blocker first so no two robots share a tile and every pushed robot checks hazards
      for (let idx = pushChain.length - 1; idx >= 0; idx--) {
        const pushed = pushChain[idx]!
        const px = pushed.x + delta.dx
        const py = pushed.y + delta.dy
        const pusherId = idx === 0 ? robot.id : pushChain[idx - 1]!.id
        currentWorld = updateRobot(
          currentWorld,
          pushed.id,
          (r) => ({ ...r, x: px, y: py }),
          `${pusherId} pushed ${pushed.id} to (${px},${py})`
        )
        emitted.push({
          type: "RobotPushed",
          payload: { pusherId, robotId: pushed.id, x: px, y: py },
          priority: 120
        })
      }

      currentWorld = updateRobot(
        currentWorld,
        robot.id,
        (r) => ({ ...r, x: nx, y: ny }),
        `${robot.id} moved ${p.dir} to (${nx},${ny})`
      )
      // Emit RobotMoved at higher priority than next RobotStep so pit/edge hazards resolve first
      emitted.push({
        type: "RobotMoved",
        payload: { robotId: robot.id, x: nx, y: ny, dir: p.dir },
        priority: 115
      })

      // Only schedule the next step if the robot did not fall into a pit or off the board
      if (remainingSteps > 1 && !isOutOfBoundsOrPit(currentWorld, nx, ny)) {
        emitted.push({
          type: "RobotStep",
          payload: { robotId: robot.id, dir: p.dir, remainingSteps: remainingSteps - 1 },
          priority: 100
        })
      }

      return { world: currentWorld, emittedEvents: emitted }
    }
  },
  {
    id: "handleConveyorPhase",
    description: "Advances robots standing on conveyor belts by 1 tile",
    eventType: "ConveyorPhase",
    emits: ["RobotMoved"],
    source: { document: "roborally-rules", section: "Conveyors" },
    apply: (world) => {
      let current = world
      const emitted: QueuedTriggerInput[] = []
      // Snapshot pre-conveyor positions so simultaneous conveyor moves don't double-slide a robot
      const moves: { readonly id: string; readonly dir: Direction }[] = []
      for (const id of world.robotOrder) {
        const r = world.robots[id]!
        const conv = CONVEYORS.find((c) => c.x === r.x && c.y === r.y)
        if (conv) moves.push({ id, dir: conv.dir })
      }
      for (const m of moves) {
        const r = current.robots[m.id]!
        const delta = DIR_DELTA[m.dir]
        const nx = r.x + delta.dx
        const ny = r.y + delta.dy
        if (!robotAt(current, nx, ny, m.id)) {
          current = updateRobot(
            current,
            m.id,
            (rb) => ({ ...rb, x: nx, y: ny }),
            `Conveyor moved ${m.id} ${m.dir} to (${nx},${ny})`
          )
          emitted.push({
            type: "RobotMoved",
            payload: { robotId: m.id, x: nx, y: ny, dir: m.dir, via: "conveyor" },
            priority: 80
          })
        }
      }
      return { world: current, emittedEvents: emitted }
    }
  },
  {
    id: "handleGearPhase",
    description: "Rotates any robot on the clockwise gear tile 90 degrees right",
    eventType: "GearPhase",
    emits: ["RobotRotated"],
    source: { document: "roborally-rules", section: "Gears" },
    apply: (world) => {
      let current = world
      const emitted: QueuedTriggerInput[] = []
      for (const id of world.robotOrder) {
        const r = current.robots[id]!
        if (r.x === GEAR_CW_POS.x && r.y === GEAR_CW_POS.y) {
          const nextDir = TURN_RIGHT[r.dir]
          current = updateRobot(
            current,
            id,
            (rb) => ({ ...rb, dir: nextDir }),
            `Gear rotated ${id} clockwise to ${nextDir}`
          )
          emitted.push({
            type: "RobotRotated",
            payload: { robotId: id, dir: nextDir, via: "gear" },
            priority: 75
          })
        }
      }
      return { world: current, emittedEvents: emitted }
    }
  },
  {
    id: "handleLaserFired",
    description: "Fires the horizontal factory laser on row y=1 hitting the first robot in line",
    eventType: "LaserFired",
    emits: ["DamageApplied"],
    source: { document: "roborally-rules", section: "Board Lasers" },
    apply: (world) => {
      let target: RobotState | null = null
      for (let x = 0; x < world.width; x++) {
        const hit = robotAt(world, x, LASER_ROW_Y)
        if (hit) {
          target = hit
          break
        }
      }
      if (!target) return { world }
      return {
        world: {
          ...world,
          log: [...world.log, `Factory laser hit ${target.id} at (${target.x},${target.y})`]
        },
        emittedEvents: [
          {
            type: "DamageApplied",
            payload: { robotId: target.id, amount: 1, source: "laser", unblockable: false },
            priority: 70
          }
        ]
      }
    }
  },
  {
    id: "handleDamageApplied",
    description: "Applies damage points to a robot",
    eventType: "DamageApplied",
    emits: ["RobotDamaged"],
    source: { document: "roborally-rules", section: "Damage" },
    apply: (world, event) => {
      const p = event.payload as { readonly robotId: string; readonly amount: number; readonly source: string }
      const robot = world.robots[p.robotId]
      if (!robot || p.amount <= 0) return { world }
      const nextDamage = robot.damage + p.amount
      return {
        world: updateRobot(
          world,
          robot.id,
          (r) => ({ ...r, damage: nextDamage }),
          `${robot.id} took ${p.amount} damage from ${p.source} (total=${nextDamage})`
        ),
        emittedEvents: [
          {
            type: "RobotDamaged",
            payload: { robotId: robot.id, amount: p.amount, totalDamage: nextDamage },
            priority: 65
          }
        ]
      }
    }
  },
  {
    id: "handleShieldAbsorbed",
    description: "Consumes a robot's energy shield after absorbing laser damage",
    eventType: "ShieldAbsorbed",
    source: { document: "roborally-rules", section: "Energy Shield" },
    apply: (world, event) => {
      const p = event.payload as { readonly robotId: string }
      return {
        world: updateRobot(
          world,
          p.robotId,
          (r) => ({ ...r, shield: false }),
          `${p.robotId}'s energy shield absorbed the laser!`
        )
      }
    }
  }
]

const roboReplacements: readonly ReplacementRule<RoboRallyWorld>[] = [
  {
    id: "ShieldAbsorbReplacement",
    description: "Energy shield replaces blockable damage with a ShieldAbsorbed event",
    onEvent: "DamageApplied",
    priority: 100,
    produces: ["ShieldAbsorbed"],
    source: { document: "roborally-rules", section: "Energy Shield" },
    condition: (world, event) => {
      const p = event.payload as { readonly robotId: string; readonly unblockable?: boolean }
      const robot = world.robots[p.robotId]
      return Boolean(robot && robot.shield && !p.unblockable)
    },
    apply: (_world, event) => {
      const p = event.payload as { readonly robotId: string }
      return Replacement.replace(
        [
          {
            type: "ShieldAbsorbed",
            payload: { robotId: p.robotId },
            priority: 72
          }
        ],
        "Energy shield absorbed incoming damage"
      )
    }
  }
]

const roboTriggers: readonly TriggerRule<RoboRallyWorld>[] = [
  {
    id: "pitAndEdgeHazard",
    description: "Robots moving into a pit or off the factory floor fall and respawn with damage",
    onEvent: ["RobotMoved", "RobotPushed"],
    priority: 95,
    produces: ["RobotFell", "DamageApplied"],
    source: { document: "roborally-rules", section: "Pits & Board Edges" },
    condition: (world, event) => {
      const p = event.payload as { readonly robotId: string }
      const r = world.robots[p.robotId]
      return Boolean(r && isOutOfBoundsOrPit(world, r.x, r.y))
    },
    apply: (world, event) => {
      const p = event.payload as { readonly robotId: string }
      const r = world.robots[p.robotId]!
      const respawned = updateRobot(
        world,
        r.id,
        (rb) => ({ ...rb, x: rb.startX, y: rb.startY, dir: "N" }),
        `${r.id} fell into a hazard and respawned at (${r.startX},${r.startY})`
      )
      const emitted: QueuedTriggerInput[] = [
        {
          type: "RobotFell",
          payload: { robotId: r.id },
          priority: 96
        },
        {
          type: "DamageApplied",
          payload: { robotId: r.id, amount: 2, source: "pit", unblockable: true },
          priority: 94
        }
      ]
      return {
        world: respawned,
        emittedEvents: emitted
      }
    }
  },
  {
    id: "destructionRespawn",
    description: "Robots reaching 5 damage shut down and respawn at start with reset damage",
    onEvent: "RobotDamaged",
    priority: 90,
    produces: ["RobotDestroyed"],
    source: { document: "roborally-rules", section: "Destruction" },
    condition: (world, event) => {
      const p = event.payload as { readonly robotId: string }
      const r = world.robots[p.robotId]
      return Boolean(r && r.damage >= 5)
    },
    apply: (world, event) => {
      const p = event.payload as { readonly robotId: string }
      const r = world.robots[p.robotId]!
      return {
        world: updateRobot(
          world,
          r.id,
          (rb) => ({ ...rb, x: rb.startX, y: rb.startY, dir: "N", damage: 0 }),
          `${r.id} reached 5 damage and rebooted at (${r.startX},${r.startY})`
        ),
        emittedEvents: [{ type: "RobotDestroyed", payload: { robotId: r.id }, priority: 92 }]
      }
    }
  },
  {
    id: "flagCaptureTrigger",
    description: "Robots standing on their next checkpoint flag at register end capture it",
    onEvent: "CheckFlags",
    priority: 60,
    produces: ["FlagCaptured"],
    source: { document: "roborally-rules", section: "Checkpoints" },
    apply: (world) => {
      let current = world
      const domainEvents: DomainEventInput[] = []
      for (const id of current.robotOrder) {
        const r = current.robots[id]!
        const nextFlag = FLAGS[r.flagsCaptured]
        if (nextFlag && r.x === nextFlag.x && r.y === nextFlag.y) {
          const captured = r.flagsCaptured + 1
          current = updateRobot(
            current,
            id,
            (rb) => ({ ...rb, flagsCaptured: captured }),
            `${id} captured Flag ${nextFlag.flag}!`
          )
          // Record directly in domainEvents so winning capture is committed even when queue stops immediately
          domainEvents.push({
            type: "FlagCaptured",
            payload: { robotId: id, flag: nextFlag.flag }
          })
          if (captured >= FLAGS.length && current.winner === null) {
            current = { ...current, winner: id }
          }
        }
      }
      return { world: current, domainEvents }
    }
  }
]

// ---------------------------------------------------------------------------
// Actions, Game Factory & Default Export
// ---------------------------------------------------------------------------

const ProgramParamsSchema = Schema.Struct({
  r1: Schema.Int,
  r2: Schema.Int,
  r3: Schema.Int
}) as unknown as Schema.Codec<{ r1: number; r2: number; r3: number }, Json, never, never>

const programRegistersAction = defineAction({
  id: "programRegisters",
  description: "Secretly program 3 distinct card indices (0..3) from your hand for registers 1-3",
  source: { document: "roborally-rules", section: "Programming Phase" },
  paramsSchema: ProgramParamsSchema,
  validate: (world: RoboRallyWorld, playerId, params) => {
    const robot = world.robots[playerId]
    if (!robot) return { ok: false, reason: `Unknown robot "${playerId}"` }
    const indices = [params.r1, params.r2, params.r3]
    for (const idx of indices) {
      if (idx < 0 || idx >= robot.hand.length) {
        return { ok: false, reason: `Card index ${idx} out of range (0..${robot.hand.length - 1})` }
      }
    }
    if (new Set(indices).size !== 3) {
      return { ok: false, reason: "Each register must use a distinct card index from your hand" }
    }
    return { ok: true }
  },
  legalPayloads: (world: RoboRallyWorld, playerId) => {
    const robot = world.robots[playerId]
    if (!robot || robot.hand.length < 3) return []
    const out: { r1: number; r2: number; r3: number }[] = []
    for (let i = 0; i < robot.hand.length; i++) {
      for (let j = 0; j < robot.hand.length; j++) {
        if (j === i) continue
        for (let k = 0; k < robot.hand.length; k++) {
          if (k === i || k === j) continue
          out.push({ r1: i, r2: j, r3: k })
        }
      }
    }
    return out
  },
  formatPayload: (p) => `registers [${p.r1}, ${p.r2}, ${p.r3}]`,
  apply: (world: RoboRallyWorld) => ({ world })
})

export const makeRoboRallyGame = (options: {
  readonly maxRounds?: number
  readonly deadlineMs?: number
} = {}): GameDefinition<RoboRallyWorld, RoboRallyObservation> => {
  const maxRounds = options.maxRounds ?? 6
  const deadlineMs = options.deadlineMs ?? 60_000

  const deckDist = Distribution.permutation(
    "programDeck",
    PROGRAM_DECK,
    ProgramCardSchema as unknown as Schema.Codec<ProgramCard, Json, never, never>,
    "Shuffled 12-card RoboRally movement deck"
  )

  return defineGameSync<RoboRallyWorld, RoboRallyObservation>({
    id: "roborally-factory",
    version: "1.0.0",
    description:
      "RoboRally-inspired factory arena with secret simultaneous 3-register programming and deterministic trigger-queue resolution",
    worldSchema: RoboRallyWorldSchema,
    initialWorld: () => ({
      width: BOARD_WIDTH,
      height: BOARD_HEIGHT,
      round: 0,
      maxRounds,
      robotOrder: ["Alpha", "Beta"],
      robots: {
        Alpha: {
          id: "Alpha",
          x: 0,
          y: 4,
          dir: "N",
          startX: 0,
          startY: 4,
          damage: 0,
          shield: true,
          flagsCaptured: 0,
          hand: [],
          program: []
        },
        Beta: {
          id: "Beta",
          x: 4,
          y: 4,
          dir: "N",
          startX: 4,
          startY: 4,
          damage: 0,
          shield: true,
          flagsCaptured: 0,
          hand: [],
          program: []
        }
      },
      winner: null,
      log: []
    }),
    flow: Flow.sequence(
      "rr.root",
      Flow.until("rr.roundLoop", {
        predicateId: "isRaceOver",
        maxIterations: maxRounds + 2,
        body: Flow.sequence(
          "rr.round",
          Flow.chance("rr.deal", {
            distributionId: "programDeck",
            handlerId: "dealHands"
          }),
          Flow.simultaneous("rr.program", "programSpec"),
          Flow.transition("rr.resolve", "resolveRegisters")
        )
      }),
      Flow.transition("rr.finalize", "finalizeRace"),
      Flow.complete("rr.done")
    ),
    actions: [programRegistersAction],
    decisions: [
      {
        id: "programSpec",
        description: "Secretly program 3 registers simultaneously",
        mode: "simultaneous",
        visibility: "private",
        revisionPolicy: "editable",
        completion: CompletionPolicy.all,
        deadlineAtMs: () => deadlineMs,
        timeoutPolicy: TimeoutPolicy.defaultAction("programRegisters", () => ({
          r1: 0,
          r2: 1,
          r3: 2
        })),
        participants: (w) => w.robotOrder,
        actions: ["programRegisters"],
        source: { document: "roborally-rules", section: "Programming Phase" },
        resolveJoint: (world, submissions) => {
          const nextRobots: Record<string, RobotState> = { ...world.robots }
          const events: DomainEventInput[] = []
          for (const sub of submissions) {
            const r = nextRobots[sub.playerId]!
            const p = sub.decodedPayload as { r1: number; r2: number; r3: number }
            const chosen = [r.hand[p.r1]!, r.hand[p.r2]!, r.hand[p.r3]!]
            nextRobots[sub.playerId] = { ...r, program: chosen }
            events.push({
              type: "ProgramLocked",
              payload: {
                robotId: sub.playerId,
                registers: chosen.map((c) => ({ kind: c.kind, priority: c.priority })),
                timedOut: sub.timedOut
              }
            })
          }
          return {
            world: { ...world, robots: nextRobots },
            events
          }
        }
      }
    ],
    predicates: [
      {
        id: "isRaceOver",
        description: "Ends when a robot captures all flags or maxRounds is reached",
        evaluate: (w) => w.winner !== null || w.round >= w.maxRounds
      }
    ],
    distributions: [deckDist],
    chanceHandlers: [
      {
        id: "dealHands",
        description: "Deals 4 private program cards to each robot",
        chanceEventVisibility: { _tag: "Privileged" },
        apply: (world, deck: readonly ProgramCard[]) => {
          const nextRound = world.round + 1
          const nextRobots: Record<string, RobotState> = {}
          const events: DomainEventInput[] = [
            { type: "RoundStarted", payload: { round: nextRound } }
          ]
          world.robotOrder.forEach((id, idx) => {
            const hand = deck.slice(idx * 4, idx * 4 + 4)
            nextRobots[id] = { ...world.robots[id]!, hand, program: [] }
            events.push({
              type: "ProgramHandDealt",
              payload: { robotId: id, hand },
              visibility: { _tag: "Players", playerIds: [id], redactedPayload: { robotId: id, count: hand.length } }
            })
          })
          return {
            world: { ...world, round: nextRound, robots: nextRobots },
            events
          }
        }
      }
    ],
    transitions: [
      {
        id: "resolveRegisters",
        description: "Resolves all 3 programmed registers and board phases via the deterministic trigger queue",
        source: { document: "roborally-rules", section: "Automated Resolution" },
        apply: (world) => {
          const initialEvents: QueuedTriggerInput[] = []
          for (let reg = 0; reg < 3; reg++) {
            const baseT = reg * 100
            // Order robots by card priority DESC (tie-break robotId ASC) and give each card its own
            // virtualTime slot so multi-step cards and their hazards finish completely before the next card runs.
            const regEntries = world.robotOrder
              .map((id) => ({ id, card: world.robots[id]!.program[reg] }))
              .filter(
                (entry): entry is { readonly id: string; readonly card: ProgramCard } =>
                  entry.card !== undefined
              )
              .sort((a, b) => {
                if (a.card.priority !== b.card.priority) {
                  return b.card.priority - a.card.priority
                }
                return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
              })

            regEntries.forEach((entry, rank) => {
              initialEvents.push({
                type: "ExecuteRegister",
                payload: { register: reg + 1, robotId: entry.id, card: entry.card },
                virtualTime: baseT + rank * 10,
                priority: entry.card.priority,
                sourceRuleId: entry.id
              })
            })
            const boardBaseT = baseT + (regEntries.length + 1) * 10
            initialEvents.push(
              { type: "ConveyorPhase", payload: { register: reg + 1 }, virtualTime: boardBaseT, priority: 50 },
              { type: "GearPhase", payload: { register: reg + 1 }, virtualTime: boardBaseT + 2, priority: 40 },
              { type: "LaserFired", payload: { register: reg + 1 }, virtualTime: boardBaseT + 4, priority: 30 },
              { type: "CheckFlags", payload: { register: reg + 1 }, virtualTime: boardBaseT + 6, priority: 20 }
            )
          }

          return resolveTriggerQueue({
            world,
            initialEvents,
            handlers: roboHandlers,
            replacements: roboReplacements,
            triggers: roboTriggers,
            isTerminal: (w) => w.winner !== null,
            policy: {
              maxEvents: 200,
              tieBreak: "ruleId",
              simultaneousSemantics: "sequential"
            }
          }).pipe(
            Effect.map((res) => ({
              world: res.world,
              events: res.trace
            }))
          )
        }
      },
      {
        id: "finalizeRace",
        description: "Determines final winner by flags captured then lowest damage",
        apply: (world) => {
          if (world.winner !== null) return { world }
          const ranked = [...world.robotOrder].sort((a, b) => {
            const ra = world.robots[a]!
            const rb = world.robots[b]!
            if (ra.flagsCaptured !== rb.flagsCaptured) return rb.flagsCaptured - ra.flagsCaptured
            if (ra.damage !== rb.damage) return ra.damage - rb.damage
            return 0
          })
          const top = world.robots[ranked[0]!]!
          const second = world.robots[ranked[1]!]!
          const tied =
            top.flagsCaptured === second.flagsCaptured && top.damage === second.damage
          const winner = tied ? null : top.id
          return {
            world: { ...world, winner },
            events: [{ type: "RaceFinished", payload: { winner, isDraw: tied } }]
          }
        }
      }
    ],
    producers: roboProducers,
    eventHandlers: roboHandlers,
    replacements: roboReplacements,
    triggers: roboTriggers,
    information: {
      hasHiddenState: true,
      observeWorld: (world, viewer): RoboRallyObservation => {
        const robots: Record<string, RoboRallyObservation["robots"][string]> = {}
        for (const id of world.robotOrder) {
          const r = world.robots[id]!
          const canSeeHand =
            viewer._tag === "Privileged" ||
            (viewer._tag === "Player" && viewer.playerId === id)
          robots[id] = {
            id: r.id,
            x: r.x,
            y: r.y,
            dir: r.dir,
            damage: r.damage,
            shield: r.shield,
            flagsCaptured: r.flagsCaptured,
            hand: canSeeHand ? r.hand : "[HIDDEN]",
            programmedCount: r.program.length
          }
        }
        return {
          width: world.width,
          height: world.height,
          round: world.round,
          maxRounds: world.maxRounds,
          robots,
          robotOrder: world.robotOrder,
          winner: world.winner,
          log: world.log.slice(-8)
        }
      },
      formatObservation: (obs, viewer) => {
        const tag =
          viewer._tag === "Player"
            ? `[${viewer.playerId} view]`
            : `[${viewer._tag} view]`
        const lines: string[] = [
          `${tag} RoboRally Factory Arena — Round ${obs.round}/${obs.maxRounds}`,
          `Flags: F1=(2,1) F2=(4,0) | Pit=(2,3) | GearCW=(3,1) | Laser: row y=1`
        ]
        for (const id of obs.robotOrder) {
          const r = obs.robots[id]!
          const handStr =
            r.hand === "[HIDDEN]"
              ? "[HIDDEN]"
              : r.hand.map((c, i) => `${i}:${c.kind}(${c.priority})`).join(", ")
          lines.push(
            `  ${r.id.padEnd(6)} pos=(${r.x},${r.y}) dir=${r.dir} dmg=${r.damage}/5 shield=${r.shield ? "ON" : "off"} flags=${r.flagsCaptured}/2 | hand: ${handStr}`
          )
        }
        if (obs.log.length > 0) {
          lines.push("Recent trace:", ...obs.log.slice(-5).map((l) => `  • ${l}`))
        }
        return lines.join("\n")
      }
    },
    getOutcome: (w) => {
      const scores: Record<string, number> = {}
      for (const id of w.robotOrder) {
        const r = w.robots[id]!
        scores[id] = r.flagsCaptured * 10 - r.damage
      }
      return {
        winner: w.winner,
        isDraw: w.winner === null,
        scores,
        summary: w.winner
          ? `${w.winner} wins RoboRally Factory Arena!`
          : "RoboRally Factory Arena ends in a draw!"
      }
    }
  })
}

export const RoboRallyGame = makeRoboRallyGame()
