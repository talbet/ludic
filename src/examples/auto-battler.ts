import { Effect, Schema } from "effect"
import { defineAction } from "../actions/index.js"
import { defineGameSync, type GameDefinition } from "../core/definition.js"
import type { Json } from "../core/types.js"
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
// Critter Clash — Super Auto Pets-Style Auto Battler (Nested Flow.simulate)
// ---------------------------------------------------------------------------

export const PetSpeciesSchema = Schema.Literals([
  "Ant",
  "Cricket",
  "Horse",
  "Mosquito",
  "Hedgehog",
  "Turtle",
  "SoulCollector",
  "Bee"
])
export type PetSpecies = typeof PetSpeciesSchema["Type"]

export const BattleUnitSchema = Schema.Struct({
  uid: Schema.String,
  side: Schema.Literals(["player", "opponent"]),
  species: PetSpeciesSchema,
  attack: Schema.Int,
  health: Schema.Int,
  armor: Schema.Int
})
export type BattleUnit = typeof BattleUnitSchema["Type"]

export const BattleWorldSchema = Schema.Struct({
  round: Schema.Int,
  playerTeam: Schema.Array(BattleUnitSchema),
  opponentTeam: Schema.Array(BattleUnitSchema),
  clashCount: Schema.Int,
  maxClashes: Schema.Int,
  nextSummonSeq: Schema.Int,
  winner: Schema.NullOr(Schema.Literals(["player", "opponent", "draw"])),
  stalemate: Schema.Boolean,
  battleLog: Schema.Array(Schema.String)
}) as unknown as Schema.Codec<BattleWorld, Json, never, never>

export interface BattleWorld {
  readonly round: number
  readonly playerTeam: readonly BattleUnit[]
  readonly opponentTeam: readonly BattleUnit[]
  readonly clashCount: number
  readonly maxClashes: number
  readonly nextSummonSeq: number
  readonly winner: "player" | "opponent" | "draw" | null
  readonly stalemate: boolean
  readonly battleLog: readonly string[]
}

export const PET_CATALOG: Readonly<
  Record<
    Exclude<PetSpecies, "Bee">,
    { readonly attack: number; readonly health: number; readonly ability: string }
  >
> = {
  Ant: { attack: 2, health: 2, ability: "Faint: Give a random ally +2/+1" },
  Cricket: { attack: 1, health: 2, ability: "Faint: Summon a 1/1 Bee" },
  Horse: { attack: 2, health: 1, ability: "Friend summoned: Give it +1/+0" },
  Mosquito: { attack: 2, health: 2, ability: "Start of battle: Deal 1 damage to front enemy" },
  Hedgehog: { attack: 3, health: 2, ability: "Faint: Deal 2 damage to ALL units" },
  Turtle: { attack: 2, health: 4, ability: "Faint: Grant Melon Armor (4) to ally behind" },
  SoulCollector: { attack: 2, health: 3, ability: "Friend summoned: Gain +1/+1" }
}

const SHOP_SPECIES: readonly Exclude<PetSpecies, "Bee">[] = [
  "Ant",
  "Cricket",
  "Horse",
  "Mosquito",
  "Hedgehog",
  "Turtle",
  "SoulCollector"
]

const getTeam = (w: BattleWorld, side: "player" | "opponent"): readonly BattleUnit[] =>
  side === "player" ? w.playerTeam : w.opponentTeam

const setTeam = (
  w: BattleWorld,
  side: "player" | "opponent",
  team: readonly BattleUnit[],
  logLine?: string
): BattleWorld => ({
  ...w,
  ...(side === "player" ? { playerTeam: team } : { opponentTeam: team }),
  ...(logLine !== undefined ? { battleLog: [...w.battleLog, logLine] } : {})
})

const findUnit = (
  w: BattleWorld,
  uid: string
): { readonly unit: BattleUnit; readonly side: "player" | "opponent"; readonly index: number } | null => {
  const pIdx = w.playerTeam.findIndex((u) => u.uid === uid)
  if (pIdx >= 0) return { unit: w.playerTeam[pIdx]!, side: "player", index: pIdx }
  const oIdx = w.opponentTeam.findIndex((u) => u.uid === uid)
  if (oIdx >= 0) return { unit: w.opponentTeam[oIdx]!, side: "opponent", index: oIdx }
  return null
}

// ---------------------------------------------------------------------------
// Standalone Nested Battle Mechanics (Triggers, Replacements, Snapshot Clash)
// ---------------------------------------------------------------------------

const battleProducers: readonly MechanicProducerSpec[] = [
  {
    id: "BattleStart",
    description: "Fires start-of-battle triggers such as Mosquito snipe",
    emits: ["BattleStarted"],
    source: { document: "critter-clash-rules", section: "Start of Battle" }
  },
  {
    id: "FrontlineClash",
    description: "Frontline units strike each other simultaneously using snapshot attack stats",
    emits: ["DamageApplied"],
    source: { document: "critter-clash-rules", section: "Combat Clash" }
  }
]

const battleHandlers: readonly EventHandler<BattleWorld>[] = [
  {
    id: "handleDamageApplied",
    description: "Applies combat or ability damage to a target unit and checks for fainting",
    eventType: "DamageApplied",
    emits: ["UnitFainted"],
    source: { document: "critter-clash-rules", section: "Damage & Fainting" },
    apply: (world, event) => {
      const p = event.payload as {
        readonly targetUid: string
        readonly amount: number
        readonly sourceName: string
      }
      const found = findUnit(world, p.targetUid)
      if (!found || p.amount <= 0) return { world }

      const newHealth = found.unit.health - p.amount
      const team = getTeam(world, found.side)

      if (newHealth <= 0) {
        const remaining = team.filter((u) => u.uid !== found.unit.uid)
        const nextWorld = setTeam(
          world,
          found.side,
          remaining,
          `${found.unit.species}(${found.side}) took ${p.amount} from ${p.sourceName} and fainted!`
        )
        return {
          world: nextWorld,
          emittedEvents: [
            {
              type: "UnitFainted",
              payload: {
                uid: found.unit.uid,
                side: found.side,
                species: found.unit.species,
                slotIndex: found.index
              },
              priority: 90
            }
          ]
        }
      }

      const updated = team.map((u) =>
        u.uid === found.unit.uid ? { ...u, health: newHealth } : u
      )
      return {
        world: setTeam(
          world,
          found.side,
          updated,
          `${found.unit.species}(${found.side}) took ${p.amount} from ${p.sourceName} (hp=${newHealth})`
        )
      }
    }
  },
  {
    id: "handleUnitSummoned",
    description: "Inserts a newly summoned unit onto its team (up to 5 slots)",
    eventType: "UnitSummoned",
    source: { document: "critter-clash-rules", section: "Summoning" },
    apply: (world, event) => {
      const p = event.payload as {
        readonly side: "player" | "opponent"
        readonly species: PetSpecies
        readonly attack: number
        readonly health: number
        readonly slotIndex: number
        readonly summonedUid: string
      }
      const team = getTeam(world, p.side)
      if (team.length >= 5) return { world }
      const newUnit: BattleUnit = {
        uid: p.summonedUid,
        side: p.side,
        species: p.species,
        attack: p.attack,
        health: p.health,
        armor: 0
      }
      const insertAt = Math.min(Math.max(0, p.slotIndex), team.length)
      const nextTeam = [...team.slice(0, insertAt), newUnit, ...team.slice(insertAt)]
      return {
        world: {
          ...setTeam(
            world,
            p.side,
            nextTeam,
            `Summoned ${p.species}(${p.attack}/${p.health}) for ${p.side}`
          ),
          nextSummonSeq: world.nextSummonSeq + 1
        }
      }
    }
  },
  {
    id: "handleArmorBroken",
    description: "Consumes a unit's Melon Armor after reducing or negating incoming damage",
    eventType: "ArmorBroken",
    source: { document: "critter-clash-rules", section: "Melon Armor" },
    apply: (world, event) => {
      const p = event.payload as { readonly targetUid: string; readonly absorbed: number }
      const found = findUnit(world, p.targetUid)
      if (!found) return { world }
      const updated = getTeam(world, found.side).map((u) =>
        u.uid === found.unit.uid ? { ...u, armor: 0 } : u
      )
      return {
        world: setTeam(
          world,
          found.side,
          updated,
          `${found.unit.species}(${found.side}) Melon Armor absorbed ${p.absorbed} damage!`
        )
      }
    }
  }
]

const battleReplacements: readonly ReplacementRule<BattleWorld>[] = [
  {
    id: "MelonArmorReplacement",
    description: "Melon Armor absorbs up to its armor rating of incoming DamageApplied",
    onEvent: "DamageApplied",
    priority: 100,
    produces: ["ArmorBroken", "DamageApplied"],
    source: { document: "critter-clash-rules", section: "Melon Armor" },
    condition: (world, event) => {
      const p = event.payload as { readonly targetUid: string; readonly amount: number }
      const found = findUnit(world, p.targetUid)
      return Boolean(found && found.unit.armor > 0 && p.amount > 0)
    },
    apply: (world, event) => {
      const p = event.payload as {
        readonly targetUid: string
        readonly amount: number
        readonly sourceName: string
      }
      const found = findUnit(world, p.targetUid)!
      const absorbed = Math.min(found.unit.armor, p.amount)
      const remainder = p.amount - absorbed
      const replacements: QueuedTriggerInput[] = [
        {
          type: "ArmorBroken",
          payload: { targetUid: p.targetUid, absorbed },
          priority: 105
        }
      ]
      if (remainder > 0) {
        replacements.push({
          type: "DamageApplied",
          payload: {
            targetUid: p.targetUid,
            amount: remainder,
            sourceName: p.sourceName
          },
          priority: event.priority
        })
      }
      return Replacement.replace(replacements, "Melon Armor reduced damage")
    }
  }
]

const battleTriggers: readonly TriggerRule<BattleWorld>[] = [
  {
    id: "mosquitoStartSnipe",
    description: "Mosquito deals 1 damage to the front enemy at start of battle",
    onEvent: "BattleStarted",
    priority: 80,
    produces: ["DamageApplied"],
    source: { document: "critter-clash-rules", section: "Pet Abilities" },
    apply: (world, _event, ctx) => {
      // Snapshot semantics: all Mosquitos fire based on the pre-battle snapshot
      const snap = ctx.snapshotWorld
      const emitted: QueuedTriggerInput[] = []
      for (const side of ["player", "opponent"] as const) {
        const enemies = getTeam(snap, side === "player" ? "opponent" : "player")
        const frontEnemy = enemies[0]
        if (!frontEnemy) continue
        for (const u of getTeam(snap, side)) {
          if (u.species === "Mosquito") {
            emitted.push({
              type: "DamageApplied",
              payload: {
                targetUid: frontEnemy.uid,
                amount: 1,
                sourceName: `Mosquito(${side})`
              },
              priority: 80
            })
          }
        }
      }
      return { world, emittedEvents: emitted }
    }
  },
  {
    id: "cricketSummonBee",
    description: "Cricket summons a 1/1 Bee when it faints",
    onEvent: "UnitFainted",
    priority: 85,
    produces: ["UnitSummoned"],
    source: { document: "critter-clash-rules", section: "Pet Abilities" },
    condition: (_w, ev) => (ev.payload as { species: string }).species === "Cricket",
    apply: (world, ev) => {
      const p = ev.payload as { side: "player" | "opponent"; slotIndex: number }
      const summonedUid = `${p.side}-bee-${world.nextSummonSeq}`
      return {
        world,
        emittedEvents: [
          {
            type: "UnitSummoned",
            payload: {
              side: p.side,
              species: "Bee",
              attack: 1,
              health: 1,
              slotIndex: p.slotIndex,
              summonedUid
            },
            priority: 85
          }
        ]
      }
    }
  },
  {
    id: "antDeathBuff",
    description: "Ant gives the frontmost surviving ally +2/+1 on faint",
    onEvent: "UnitFainted",
    priority: 80,
    produces: ["BuffApplied"],
    source: { document: "critter-clash-rules", section: "Pet Abilities" },
    condition: (_w, ev) => (ev.payload as { species: string }).species === "Ant",
    apply: (world, ev) => {
      const p = ev.payload as { side: "player" | "opponent" }
      const allies = getTeam(world, p.side)
      const target = allies[0]
      if (!target) return { world }
      const updated = allies.map((u, idx) =>
        idx === 0 ? { ...u, attack: u.attack + 2, health: u.health + 1 } : u
      )
      return {
        world: setTeam(
          world,
          p.side,
          updated,
          `Ant faint buffed ${target.species}(${p.side}) +2/+1`
        ),
        domainEvents: [
          {
            type: "BuffApplied",
            payload: { targetUid: target.uid, attackDelta: 2, healthDelta: 1, source: "Ant" }
          }
        ]
      }
    }
  },
  {
    id: "turtleDeathArmor",
    description: "Turtle grants Melon Armor (4) to the ally immediately behind it on faint",
    onEvent: "UnitFainted",
    priority: 80,
    produces: ["ArmorGranted"],
    source: { document: "critter-clash-rules", section: "Pet Abilities" },
    condition: (_w, ev) => (ev.payload as { species: string }).species === "Turtle",
    apply: (world, ev) => {
      const p = ev.payload as { side: "player" | "opponent"; slotIndex: number }
      const allies = getTeam(world, p.side)
      // After the Turtle is removed from slotIndex, the ally immediately behind it now sits at slotIndex
      const target = allies[p.slotIndex]
      if (!target) return { world }
      const updated = allies.map((u) =>
        u.uid === target.uid ? { ...u, armor: Math.max(u.armor, 4) } : u
      )
      return {
        world: setTeam(
          world,
          p.side,
          updated,
          `Turtle faint granted Melon Armor to ${target.species}(${p.side})`
        ),
        domainEvents: [
          {
            type: "ArmorGranted",
            payload: { targetUid: target.uid, armor: 4, source: "Turtle" }
          }
        ]
      }
    }
  },
  {
    id: "hedgehogSplash",
    description: "Hedgehog deals 2 damage to all remaining units on both teams on faint",
    onEvent: "UnitFainted",
    priority: 75,
    produces: ["DamageApplied"],
    source: { document: "critter-clash-rules", section: "Pet Abilities" },
    condition: (_w, ev) => (ev.payload as { species: string }).species === "Hedgehog",
    apply: (world) => {
      const emitted: QueuedTriggerInput[] = []
      for (const u of [...world.playerTeam, ...world.opponentTeam]) {
        emitted.push({
          type: "DamageApplied",
          payload: { targetUid: u.uid, amount: 2, sourceName: "Hedgehog" },
          priority: 75
        })
      }
      return { world, emittedEvents: emitted }
    }
  },
  {
    id: "horseSummonBuff",
    description: "Horse grants +1/+0 to each newly summoned friendly unit",
    onEvent: "UnitSummoned",
    priority: 70,
    produces: ["BuffApplied"],
    source: { document: "critter-clash-rules", section: "Pet Abilities" },
    apply: (world, ev) => {
      const p = ev.payload as { side: "player" | "opponent"; summonedUid: string }
      const team = getTeam(world, p.side)
      const horseCount = team.filter(
        (u) => u.species === "Horse" && u.uid !== p.summonedUid
      ).length
      if (horseCount === 0) return { world }
      const updated = team.map((u) =>
        u.uid === p.summonedUid ? { ...u, attack: u.attack + horseCount } : u
      )
      return {
        world: setTeam(
          world,
          p.side,
          updated,
          `Horse buffed summoned unit +${horseCount}/+0`
        ),
        domainEvents: [
          {
            type: "BuffApplied",
            payload: {
              targetUid: p.summonedUid,
              attackDelta: horseCount,
              healthDelta: 0,
              source: "Horse"
            }
          }
        ]
      }
    }
  },
  {
    id: "soulCollectorSummonBuff",
    description: "SoulCollector gains +1/+1 whenever any friendly unit is summoned",
    onEvent: "UnitSummoned",
    priority: 70,
    produces: ["BuffApplied"],
    source: { document: "critter-clash-rules", section: "Pet Abilities" },
    apply: (world, ev) => {
      const p = ev.payload as { side: "player" | "opponent"; summonedUid: string }
      const team = getTeam(world, p.side)
      const collectors = team.filter(
        (u) => u.species === "SoulCollector" && u.uid !== p.summonedUid
      )
      if (collectors.length === 0) return { world }
      const updated = team.map((u) =>
        u.species === "SoulCollector" && u.uid !== p.summonedUid
          ? { ...u, attack: u.attack + 1, health: u.health + 1 }
          : u
      )
      return {
        world: setTeam(
          world,
          p.side,
          updated,
          `SoulCollector(${p.side}) gained +1/+1 from summon`
        ),
        domainEvents: collectors.map((c) => ({
          type: "BuffApplied",
          payload: {
            targetUid: c.uid,
            attackDelta: 1,
            healthDelta: 1,
            source: "SoulCollector"
          }
        }))
      }
    }
  }
]

const determineBattleWinner = (
  w: BattleWorld
): "player" | "opponent" | "draw" | null => {
  if (w.stalemate) return "draw"
  const pAlive = w.playerTeam.length > 0
  const oAlive = w.opponentTeam.length > 0
  if (!pAlive && !oAlive) return "draw"
  if (pAlive && !oAlive) return "player"
  if (!pAlive && oAlive) return "opponent"
  if (w.clashCount >= w.maxClashes) return "draw"
  return null
}

/**
 * Standalone, independently executable & replayable battle sub-game.
 * Powered by `resolveTriggerQueue` with snapshot clash semantics and Melon Armor replacement.
 */
export const AutoBattlerCombatGame: GameDefinition<BattleWorld> = defineGameSync({
  id: "critter-clash-battle",
  version: "1.0.0",
  description:
    "Standalone automated auto-battler combat simulation with deterministic trigger queue, Melon Armor replacement, and summon synergies",
  worldSchema: BattleWorldSchema,
  initialWorld: () => ({
    round: 1,
    playerTeam: [
      { uid: "p-0", side: "player", species: "Cricket", attack: 1, health: 2, armor: 0 },
      { uid: "p-1", side: "player", species: "SoulCollector", attack: 2, health: 3, armor: 0 }
    ],
    opponentTeam: [
      { uid: "o-0", side: "opponent", species: "Ant", attack: 2, health: 2, armor: 0 },
      { uid: "o-1", side: "opponent", species: "Mosquito", attack: 2, health: 2, armor: 0 }
    ],
    clashCount: 0,
    maxClashes: 30,
    nextSummonSeq: 1,
    winner: null,
    stalemate: false,
    battleLog: []
  }),
  flow: Flow.sequence(
    "battle.root",
    Flow.transition("battle.start", "runStartOfBattle"),
    Flow.until("battle.clashLoop", {
      predicateId: "isBattleOver",
      maxIterations: 35,
      body: Flow.transition("battle.clash", "resolveSingleClash")
    }),
    Flow.transition("battle.end", "finalizeBattle"),
    Flow.complete("battle.done")
  ),
  actions: [],
  decisions: [],
  predicates: [
    {
      id: "isBattleOver",
      description: "True once either team is eliminated, clash limit is reached, or stalemate occurs",
      evaluate: (w) => determineBattleWinner(w) !== null
    }
  ],
  transitions: [
    {
      id: "runStartOfBattle",
      description: "Dispatches BattleStarted triggers (e.g. Mosquito snipes)",
      apply: (world) =>
        resolveTriggerQueue({
          world,
          initialEvents: [{ type: "BattleStarted", payload: { round: world.round }, virtualTime: 0, priority: 100 }],
          handlers: battleHandlers,
          replacements: battleReplacements,
          triggers: battleTriggers,
          policy: {
            maxEvents: 100,
            simultaneousSemantics: "snapshot",
            onBudgetExceeded: "stalemate"
          }
        }).pipe(
          Effect.map((res) => ({
            world:
              res.status === "stalemate"
                ? { ...res.world, stalemate: true }
                : res.world,
            events: res.trace
          }))
        )
    },
    {
      id: "resolveSingleClash",
      description: "Front units strike simultaneously and drain all resulting faint/summon/buff triggers",
      apply: (world) => {
        const pFront = world.playerTeam[0]
        const oFront = world.opponentTeam[0]
        if (!pFront || !oFront) return { world }

        const nextClash = world.clashCount + 1
        const clashEvents: QueuedTriggerInput[] = [
          {
            type: "DamageApplied",
            payload: {
              targetUid: oFront.uid,
              amount: pFront.attack,
              sourceName: `${pFront.species}(player)`
            },
            virtualTime: nextClash * 10,
            priority: 100
          },
          {
            type: "DamageApplied",
            payload: {
              targetUid: pFront.uid,
              amount: oFront.attack,
              sourceName: `${oFront.species}(opponent)`
            },
            virtualTime: nextClash * 10,
            priority: 100
          }
        ]

        return resolveTriggerQueue({
          world: { ...world, clashCount: nextClash },
          initialEvents: clashEvents,
          handlers: battleHandlers,
          replacements: battleReplacements,
          triggers: battleTriggers,
          policy: {
            maxEvents: 150,
            simultaneousSemantics: "snapshot",
            onBudgetExceeded: "stalemate"
          }
        }).pipe(
          Effect.map((res) => ({
            world:
              res.status === "stalemate"
                ? { ...res.world, stalemate: true }
                : res.world,
            events: res.trace
          }))
        )
      }
    },
    {
      id: "finalizeBattle",
      description: "Records final battle outcome",
      apply: (world) => {
        const winner = determineBattleWinner(world) ?? "draw"
        return {
          world: { ...world, winner },
          events: [
            {
              type: "BattleEnded",
              payload: {
                winner,
                stalemate: world.stalemate,
                playerSurvivors: world.playerTeam.length,
                opponentSurvivors: world.opponentTeam.length
              }
            }
          ]
        }
      }
    }
  ],
  producers: battleProducers,
  eventHandlers: battleHandlers,
  replacements: battleReplacements,
  triggers: battleTriggers,
  formatWorld: (w) => {
    const fmt = (team: readonly BattleUnit[]) =>
      team.length === 0
        ? "(empty)"
        : team
            .map((u) => `${u.species}(${u.attack}/${u.health}${u.armor > 0 ? `+M${u.armor}` : ""})`)
            .join(" | ")
    return [
      `Critter Clash Battle — Round ${w.round} | Clashes: ${w.clashCount}`,
      `  Player  : ${fmt(w.playerTeam)}`,
      `  Opponent: ${fmt(w.opponentTeam)}`,
      ...(w.winner ? [`  Winner  : ${w.winner}${w.stalemate ? " (stalemate)" : ""}`] : [])
    ].join("\n")
  },
  getOutcome: (w) => ({
    winner: w.winner === "draw" ? null : w.winner,
    isDraw: w.winner === "draw",
    scores: {
      player: w.winner === "player" ? 1 : 0,
      opponent: w.winner === "opponent" ? 1 : 0
    },
    summary: `Battle outcome: ${w.winner ?? "in-progress"}`
  })
})

// ---------------------------------------------------------------------------
// Parent Auto Battler Season Game (Shop -> Flow.simulate(Battle) -> Settlement)
// ---------------------------------------------------------------------------

export const ShopPetSchema = Schema.Struct({
  species: Schema.Literals([
    "Ant",
    "Cricket",
    "Horse",
    "Mosquito",
    "Hedgehog",
    "Turtle",
    "SoulCollector"
  ]),
  attack: Schema.Int,
  health: Schema.Int,
  armor: Schema.Int
})
export type ShopPet = typeof ShopPetSchema["Type"]

export const BattleRecordSchema = Schema.Struct({
  round: Schema.Int,
  winner: Schema.Literals(["player", "opponent", "draw"]),
  playerSurvivors: Schema.Int,
  opponentSurvivors: Schema.Int,
  eventCount: Schema.Int
})
export type BattleRecord = typeof BattleRecordSchema["Type"]

export const AutoBattlerWorldSchema = Schema.Struct({
  round: Schema.Int,
  maxRounds: Schema.Int,
  trophies: Schema.Int,
  targetTrophies: Schema.Int,
  lives: Schema.Int,
  gold: Schema.Int,
  shopReady: Schema.Boolean,
  shop: Schema.Array(ShopPetSchema),
  team: Schema.Array(ShopPetSchema),
  opponentTeam: Schema.Array(ShopPetSchema),
  history: Schema.Array(BattleRecordSchema),
  winner: Schema.NullOr(Schema.Literals(["Player", "AI"]))
}) as unknown as Schema.Codec<AutoBattlerWorld, Json, never, never>

export interface AutoBattlerWorld {
  readonly round: number
  readonly maxRounds: number
  readonly trophies: number
  readonly targetTrophies: number
  readonly lives: number
  readonly gold: number
  readonly shopReady: boolean
  readonly shop: readonly ShopPet[]
  readonly team: readonly ShopPet[]
  readonly opponentTeam: readonly ShopPet[]
  readonly history: readonly BattleRecord[]
  readonly winner: "Player" | "AI" | null
}

const makeShopPet = (species: Exclude<PetSpecies, "Bee">): ShopPet => {
  const base = PET_CATALOG[species]
  return { species, attack: base.attack, health: base.health, armor: 0 }
}

const buildOpponentForRound = (round: number): readonly ShopPet[] => {
  if (round === 1) return [makeShopPet("Ant"), makeShopPet("Cricket")]
  if (round === 2) return [makeShopPet("Cricket"), makeShopPet("Horse"), makeShopPet("Mosquito")]
  return [
    { ...makeShopPet("Turtle"), attack: 2 + Math.min(round - 2, 2), health: 4 + Math.min(round - 2, 2) },
    makeShopPet("Cricket"),
    makeShopPet("SoulCollector")
  ]
}

const buyPetAction = defineAction({
  id: "buyPet",
  description: "Buy a pet from the shop for 3 gold (max 3 team slots)",
  source: { document: "critter-clash-rules", section: "Shop Phase" },
  paramsSchema: Schema.Struct({ shopIndex: Schema.Int }) as unknown as Schema.Codec<
    { shopIndex: number },
    Json,
    never,
    never
  >,
  isAvailable: (w: AutoBattlerWorld) => w.gold >= 3 && w.team.length < 3 && w.shop.length > 0,
  validate: (w: AutoBattlerWorld, _p, params) => {
    if (w.gold < 3) return { ok: false, reason: "Requires 3 gold" }
    if (w.team.length >= 3) return { ok: false, reason: "Team is full (max 3 pets)" }
    if (params.shopIndex < 0 || params.shopIndex >= w.shop.length) {
      return { ok: false, reason: `Invalid shopIndex ${params.shopIndex}` }
    }
    return { ok: true }
  },
  legalPayloads: (w: AutoBattlerWorld) =>
    w.gold >= 3 && w.team.length < 3
      ? w.shop.map((_pet, idx) => ({ shopIndex: idx }))
      : [],
  formatPayload: (p) => `shop slot ${p.shopIndex} [3g]`,
  apply: (w: AutoBattlerWorld, _p, params) => {
    const pet = w.shop[params.shopIndex]!
    return {
      world: {
        ...w,
        gold: w.gold - 3,
        shop: w.shop.filter((_, i) => i !== params.shopIndex),
        team: [...w.team, pet]
      },
      events: [{ type: "PetPurchased", payload: { species: pet.species } }]
    }
  }
})

const buyMelonAction = defineAction({
  id: "buyMelon",
  description: "Buy Melon Armor (4) for a pet on your team for 3 gold",
  source: { document: "critter-clash-rules", section: "Shop Phase" },
  paramsSchema: Schema.Struct({ teamIndex: Schema.Int }) as unknown as Schema.Codec<
    { teamIndex: number },
    Json,
    never,
    never
  >,
  isAvailable: (w: AutoBattlerWorld) =>
    w.gold >= 3 && w.team.some((p) => p.armor < 4),
  validate: (w: AutoBattlerWorld, _p, params) => {
    if (w.gold < 3) return { ok: false, reason: "Requires 3 gold" }
    const pet = w.team[params.teamIndex]
    if (!pet) return { ok: false, reason: `Invalid teamIndex ${params.teamIndex}` }
    if (pet.armor >= 4) return { ok: false, reason: "Pet already has Melon Armor" }
    return { ok: true }
  },
  legalPayloads: (w: AutoBattlerWorld) =>
    w.gold >= 3
      ? w.team
          .map((p, idx) => ({ p, idx }))
          .filter(({ p }) => p.armor < 4)
          .map(({ idx }) => ({ teamIndex: idx }))
      : [],
  formatPayload: (p) => `Melon -> team slot ${p.teamIndex} [3g]`,
  apply: (w: AutoBattlerWorld, _p, params) => {
    const nextTeam = w.team.map((p, i) =>
      i === params.teamIndex ? { ...p, armor: 4 } : p
    )
    return {
      world: { ...w, gold: w.gold - 3, team: nextTeam },
      events: [{ type: "MelonEquipped", payload: { teamIndex: params.teamIndex } }]
    }
  }
})

const sellPetAction = defineAction({
  id: "sellPet",
  description: "Sell a pet from your team for 1 gold",
  source: { document: "critter-clash-rules", section: "Shop Phase" },
  paramsSchema: Schema.Struct({ teamIndex: Schema.Int }) as unknown as Schema.Codec<
    { teamIndex: number },
    Json,
    never,
    never
  >,
  isAvailable: (w: AutoBattlerWorld) => w.team.length > 0,
  validate: (w: AutoBattlerWorld, _p, params) =>
    params.teamIndex >= 0 && params.teamIndex < w.team.length
      ? { ok: true }
      : { ok: false, reason: `Invalid teamIndex ${params.teamIndex}` },
  legalPayloads: (w: AutoBattlerWorld) =>
    w.team.map((_p, idx) => ({ teamIndex: idx })),
  formatPayload: (p) => `sell team slot ${p.teamIndex} [+1g]`,
  apply: (w: AutoBattlerWorld, _p, params) => {
    const sold = w.team[params.teamIndex]!
    return {
      world: {
        ...w,
        gold: w.gold + 1,
        team: w.team.filter((_, i) => i !== params.teamIndex)
      },
      events: [{ type: "PetSold", payload: { species: sold.species } }]
    }
  }
})

const endShopAction = defineAction({
  id: "endShop",
  description: "Lock your team and start the automated battle simulation",
  source: { document: "critter-clash-rules", section: "Shop Phase" },
  paramsSchema: Schema.Struct({}) as unknown as Schema.Codec<
    Record<string, never>,
    Json,
    never,
    never
  >,
  legalPayloads: () => [{}],
  formatPayload: () => "start battle",
  apply: (w: AutoBattlerWorld) => ({
    world: { ...w, shopReady: true },
    events: [{ type: "TeamLocked", payload: { teamSize: w.team.length } }]
  })
})

export const makeAutoBattlerGame = (options: {
  readonly targetTrophies?: number
  readonly maxRounds?: number
} = {}): GameDefinition<AutoBattlerWorld> => {
  const targetTrophies = options.targetTrophies ?? 3
  const maxRounds = options.maxRounds ?? 6

  const shopDeckDist = Distribution.permutation(
    "shopPool",
    SHOP_SPECIES,
    Schema.Literals([
      "Ant",
      "Cricket",
      "Horse",
      "Mosquito",
      "Hedgehog",
      "Turtle",
      "SoulCollector"
    ]) as unknown as Schema.Codec<Exclude<PetSpecies, "Bee">, Json, never, never>,
    "Shuffled pet species pool for refreshing the 3-slot shop"
  )

  return defineGameSync<AutoBattlerWorld>({
    id: "critter-clash",
    version: "1.0.0",
    description:
      "Super Auto Pets-inspired auto battler composing persistent shop preparation with isolated nested Flow.simulate combat",
    worldSchema: AutoBattlerWorldSchema,
    initialWorld: () => ({
      round: 0,
      maxRounds,
      trophies: 0,
      targetTrophies,
      lives: 3,
      gold: 0,
      shopReady: false,
      shop: [],
      team: [],
      opponentTeam: [],
      history: [],
      winner: null
    }),
    flow: Flow.sequence(
      "ab.root",
      Flow.until("ab.seasonLoop", {
        predicateId: "isSeasonOver",
        maxIterations: maxRounds + 2,
        body: Flow.sequence(
          "ab.round",
          Flow.chance("ab.refreshShop", {
            distributionId: "shopPool",
            handlerId: "refreshShopHandler"
          }),
          Flow.until("ab.shopLoop", {
            predicateId: "isShopReady",
            maxIterations: 25,
            body: Flow.decision("ab.shopDecision", "shopTurn")
          }),
          Flow.transition("ab.matchOpponent", "matchOpponent"),
          Flow.simulate("ab.runBattle", "resolveBattle"),
          Flow.transition("ab.checkSeason", "checkSeasonWinner")
        )
      }),
      Flow.complete("ab.done")
    ),
    actions: [buyPetAction, buyMelonAction, sellPetAction, endShopAction],
    decisions: [
      {
        id: "shopTurn",
        description: "Buy pets, equip Melon Armor, sell pets, or lock team to battle",
        participants: () => ["Player"],
        actions: ["buyPet", "buyMelon", "sellPet", "endShop"],
        source: { document: "critter-clash-rules", section: "Shop Phase" }
      }
    ],
    predicates: [
      {
        id: "isSeasonOver",
        description: "Ends when Player hits targetTrophies, loses all lives, or completes maxRounds",
        evaluate: (w) =>
          w.winner !== null ||
          w.trophies >= w.targetTrophies ||
          w.lives <= 0 ||
          w.round >= w.maxRounds
      },
      {
        id: "isShopReady",
        description: "Ends shop loop once Player locks team",
        evaluate: (w) => w.shopReady
      }
    ],
    distributions: [shopDeckDist],
    chanceHandlers: [
      {
        id: "refreshShopHandler",
        description: "Advances round, grants 6 gold, and stocks 3 shop pets",
        apply: (world, perm: readonly Exclude<PetSpecies, "Bee">[]) => {
          const nextRound = world.round + 1
          const shop = perm.slice(0, 3).map(makeShopPet)
          return {
            world: {
              ...world,
              round: nextRound,
              gold: 6,
              shopReady: false,
              shop
            },
            events: [
              {
                type: "ShopRefreshed",
                payload: { round: nextRound, shop: shop.map((p) => p.species) }
              }
            ]
          }
        }
      }
    ],
    transitions: [
      {
        id: "matchOpponent",
        description: "Selects the opponent team for the current round",
        apply: (world) => ({
          world: {
            ...world,
            opponentTeam: buildOpponentForRound(world.round)
          },
          events: [
            {
              type: "OpponentMatched",
              payload: {
                round: world.round,
                opponent: buildOpponentForRound(world.round).map((p) => p.species)
              }
            }
          ]
        })
      },
      {
        id: "checkSeasonWinner",
        description: "Checks season win/loss condition after battle settlement",
        apply: (world) => {
          if (world.trophies >= world.targetTrophies) {
            return { world: { ...world, winner: "Player" } }
          }
          if (world.lives <= 0) {
            return { world: { ...world, winner: "AI" } }
          }
          if (world.round >= world.maxRounds) {
            return {
              world: {
                ...world,
                winner: world.trophies >= Math.ceil(world.targetTrophies / 2) ? "Player" : "AI"
              }
            }
          }
          return { world }
        }
      }
    ],
    simulations: [
      {
        id: "resolveBattle",
        description: "Runs isolated AutoBattlerCombatGame and applies persistent trophy/life settlement",
        source: { document: "critter-clash-rules", section: "Battle Settlement" },
        childGame: AutoBattlerCombatGame,
        includeChildTrace: true,
        childTraceVisibility: "inherit",
        createChildWorld: (parent) => ({
          round: parent.round,
          playerTeam: parent.team.map((p, i) => ({
            uid: `p-${parent.round}-${i}`,
            side: "player" as const,
            species: p.species,
            attack: p.attack,
            health: p.health,
            armor: p.armor
          })),
          opponentTeam: parent.opponentTeam.map((p, i) => ({
            uid: `o-${parent.round}-${i}`,
            side: "opponent" as const,
            species: p.species,
            attack: p.attack,
            health: p.health,
            armor: p.armor
          })),
          clashCount: 0,
          maxClashes: 30,
          nextSummonSeq: 1,
          winner: null,
          stalemate: false,
          battleLog: []
        }),
        extractResult: (childSnap, childEvents) => ({
          winner: childSnap.world.winner ?? ("draw" as const),
          playerSurvivors: childSnap.world.playerTeam.length,
          opponentSurvivors: childSnap.world.opponentTeam.length,
          eventCount: childEvents.length
        }),
        applyResult: (parent, result) => {
          // Combat damage resets automatically — persistent team is untouched; only trophies/lives/history update!
          const trophies = parent.trophies + (result.winner === "player" ? 1 : 0)
          const lives = parent.lives - (result.winner === "opponent" ? 1 : 0)
          const record: BattleRecord = {
            round: parent.round,
            winner: result.winner,
            playerSurvivors: result.playerSurvivors,
            opponentSurvivors: result.opponentSurvivors,
            eventCount: result.eventCount
          }
          return {
            world: {
              ...parent,
              trophies,
              lives,
              history: [...parent.history, record]
            },
            events: [
              {
                type: "BattleSettled",
                payload: {
                  round: parent.round,
                  winner: result.winner,
                  trophies,
                  lives
                }
              }
            ]
          }
        }
      }
    ],
    formatWorld: (w) => {
      const fmtTeam = (t: readonly ShopPet[]) =>
        t.length === 0
          ? "(empty)"
          : t
              .map((p, i) => `[${i}] ${p.species}(${p.attack}/${p.health}${p.armor > 0 ? `+M${p.armor}` : ""})`)
              .join(", ")
      const fmtShop = w.shop
        .map((p, i) => `[${i}] ${p.species}(${p.attack}/${p.health})`)
        .join(", ")
      const lines = [
        `Critter Clash — Round ${w.round}/${w.maxRounds} | Trophies: ${w.trophies}/${w.targetTrophies} | Lives: ${w.lives} | Gold: ${w.gold}`,
        `  Your Team: ${fmtTeam(w.team)}`,
        `  Shop     : ${fmtShop || "(empty)"}`
      ]
      if (w.history.length > 0) {
        const last = w.history[w.history.length - 1]!
        lines.push(
          `  Last Battle (R${last.round}): ${last.winner} (survivors: you=${last.playerSurvivors}, opp=${last.opponentSurvivors}, events=${last.eventCount})`
        )
      }
      return lines.join("\n")
    },
    getOutcome: (w) => ({
      winner: w.winner,
      isDraw: w.winner === null,
      scores: { Player: w.trophies, AI: 3 - w.lives },
      summary:
        w.winner === "Player"
          ? `Player won Critter Clash with ${w.trophies} trophies!`
          : `AI won Critter Clash (Player finished with ${w.trophies} trophies).`
    })
  })
}

export const AutoBattlerGame = makeAutoBattlerGame()
