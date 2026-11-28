import { Schema } from "effect"
import { defineAction } from "../actions/index.js"
import {
  defineGameSync,
  TimeoutPolicy,
  type GameDefinition
} from "../core/definition.js"
import type { DomainEventInput } from "../core/types.js"
import { Flow } from "../flow/index.js"

// ---------------------------------------------------------------------------
// Schema & Domain Types
// ---------------------------------------------------------------------------

export const FighterSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  hp: Schema.Int,
  maxHp: Schema.Int,
  stamina: Schema.Int,
  mana: Schema.Int
})

export type Fighter = typeof FighterSchema["Type"]

export const PendingDeclaredActionSchema = Schema.Struct({
  attackerId: Schema.String,
  defenderId: Schema.String,
  kind: Schema.Literals(["strike", "fireball", "meditate"]),
  cancelled: Schema.Boolean,
  cancelledBy: Schema.NullOr(Schema.Literals(["parry", "counterspell"]))
})

export type PendingDeclaredAction = typeof PendingDeclaredActionSchema["Type"]

export const FantasySkirmishWorldSchema = Schema.Struct({
  players: Schema.Array(Schema.String),
  fighters: Schema.Record(Schema.String, FighterSchema),
  activeIndex: Schema.Int,
  round: Schema.Int,
  maxRounds: Schema.Int,
  pendingAction: Schema.NullOr(PendingDeclaredActionSchema),
  turnTimestampMs: Schema.Int,
  reactionTimeoutMs: Schema.Int,
  combatLog: Schema.Array(Schema.String)
})

export type FantasySkirmishWorld = typeof FantasySkirmishWorldSchema["Type"]

export interface FantasySkirmishConfig {
  readonly players?: readonly [string, string]
  readonly maxRounds?: number
  readonly startingHp?: number
  /**
   * Starting clock value (ms) for deterministic reaction deadlines.
   * Defaults to `0` (synthetic deterministic fixture clock); pass `Date.now()`
   * when hosting live wall-clock matches.
   */
  readonly startTimeMs?: number
  readonly reactionTimeoutMs?: number
}

const EmptyPayloadSchema = Schema.Struct({})

const opponentOf = (world: FantasySkirmishWorld, playerId: string): string =>
  world.players[0] === playerId ? world.players[1]! : world.players[0]!

const isSkirmishOver = (world: FantasySkirmishWorld): boolean => {
  if (world.round > world.maxRounds) return true
  return world.players.some((p) => (world.fighters[p]?.hp ?? 0) <= 0)
}

const canDefenderReact = (world: FantasySkirmishWorld): boolean => {
  const pending = world.pendingAction
  if (!pending) return false
  if (pending.kind === "meditate") return false
  const defender = world.fighters[pending.defenderId]
  if (!defender || defender.hp <= 0) return false
  if (pending.kind === "strike") return defender.stamina >= 2
  if (pending.kind === "fireball") return defender.mana >= 2
  return false
}

// ---------------------------------------------------------------------------
// Game Builder
// ---------------------------------------------------------------------------

/**
 * 2-player tactical fantasy duel showcasing `Flow.interrupt` reaction windows
 * (`parry` vs `strike`, `counterspell` vs `fireball`), reaction deadlines,
 * `onCancel` counter-effects, and mid-interrupt snapshot recovery.
 */
export const makeFantasySkirmishGame = (
  config: FantasySkirmishConfig = {}
): GameDefinition<FantasySkirmishWorld> => {
  const players: readonly [string, string] = config.players ?? ["p1", "p2"]
  const maxRounds = config.maxRounds ?? 8
  const startingHp = config.startingHp ?? 12
  const startTimeMs = config.startTimeMs ?? 0
  const reactionTimeoutMs = config.reactionTimeoutMs ?? 5_000

  const strikeAction = defineAction<FantasySkirmishWorld, Record<string, never>>({
    id: "strike",
    description: "Spend 1 stamina to declare a melee strike (4 dmg; interruptible by Parry)",
    source: { document: "fantasy-skirmish-rules", section: "2.1-attacks" },
    paramsSchema: EmptyPayloadSchema,
    isAvailable: (world, playerId) => (world.fighters[playerId]?.stamina ?? 0) >= 1,
    legalPayloads: (world, playerId) =>
      (world.fighters[playerId]?.stamina ?? 0) >= 1 ? [{}] : [],
    validate: (world, playerId) =>
      (world.fighters[playerId]?.stamina ?? 0) >= 1
        ? { ok: true }
        : { ok: false, reason: "Requires at least 1 stamina to strike" },
    apply: (world, playerId) => {
      const attacker = world.fighters[playerId]!
      const defenderId = opponentOf(world, playerId)
      const nextFighters = {
        ...world.fighters,
        [playerId]: { ...attacker, stamina: attacker.stamina - 1 }
      }
      return {
        world: {
          ...world,
          fighters: nextFighters,
          pendingAction: {
            attackerId: playerId,
            defenderId,
            kind: "strike",
            cancelled: false,
            cancelledBy: null
          },
          combatLog: [
            ...world.combatLog,
            `R${world.round}: ${attacker.name} declares Strike against ${world.fighters[defenderId]!.name}`
          ]
        },
        events: [
          {
            type: "ActionDeclared",
            payload: { attackerId: playerId, defenderId, kind: "strike" }
          }
        ]
      }
    },
    formatPayload: () => "strike"
  })

  const fireballAction = defineAction<FantasySkirmishWorld, Record<string, never>>({
    id: "fireball",
    description: "Spend 2 mana to cast Fireball (5 dmg; interruptible by Counterspell)",
    source: { document: "fantasy-skirmish-rules", section: "2.2-spells" },
    paramsSchema: EmptyPayloadSchema,
    isAvailable: (world, playerId) => (world.fighters[playerId]?.mana ?? 0) >= 2,
    legalPayloads: (world, playerId) =>
      (world.fighters[playerId]?.mana ?? 0) >= 2 ? [{}] : [],
    validate: (world, playerId) =>
      (world.fighters[playerId]?.mana ?? 0) >= 2
        ? { ok: true }
        : { ok: false, reason: "Requires at least 2 mana to cast Fireball" },
    apply: (world, playerId) => {
      const attacker = world.fighters[playerId]!
      const defenderId = opponentOf(world, playerId)
      const nextFighters = {
        ...world.fighters,
        [playerId]: { ...attacker, mana: attacker.mana - 2 }
      }
      return {
        world: {
          ...world,
          fighters: nextFighters,
          pendingAction: {
            attackerId: playerId,
            defenderId,
            kind: "fireball",
            cancelled: false,
            cancelledBy: null
          },
          combatLog: [
            ...world.combatLog,
            `R${world.round}: ${attacker.name} channels Fireball at ${world.fighters[defenderId]!.name}`
          ]
        },
        events: [
          {
            type: "ActionDeclared",
            payload: { attackerId: playerId, defenderId, kind: "fireball" }
          }
        ]
      }
    },
    formatPayload: () => "fireball"
  })

  const meditateAction = defineAction<FantasySkirmishWorld, Record<string, never>>({
    id: "meditate",
    description: "Recover +2 stamina and +2 mana (cannot be interrupted)",
    source: { document: "fantasy-skirmish-rules", section: "2.3-recovery" },
    paramsSchema: EmptyPayloadSchema,
    legalPayloads: () => [{}],
    apply: (world, playerId) => {
      const attacker = world.fighters[playerId]!
      const defenderId = opponentOf(world, playerId)
      return {
        world: {
          ...world,
          pendingAction: {
            attackerId: playerId,
            defenderId,
            kind: "meditate",
            cancelled: false,
            cancelledBy: null
          },
          combatLog: [
            ...world.combatLog,
            `R${world.round}: ${attacker.name} meditates`
          ]
        },
        events: [
          {
            type: "ActionDeclared",
            payload: { attackerId: playerId, defenderId, kind: "meditate" }
          }
        ]
      }
    },
    formatPayload: () => "meditate"
  })

  const parryAction = defineAction<FantasySkirmishWorld, Record<string, never>>({
    id: "parry",
    description: "Reaction: spend 2 stamina to cancel a Strike and riposte for 2 damage",
    source: { document: "fantasy-skirmish-rules", section: "3.1-reactions" },
    paramsSchema: EmptyPayloadSchema,
    isAvailable: (world, playerId) =>
      world.pendingAction?.kind === "strike" &&
      world.pendingAction.defenderId === playerId &&
      (world.fighters[playerId]?.stamina ?? 0) >= 2,
    legalPayloads: (world, playerId) =>
      world.pendingAction?.kind === "strike" &&
      world.pendingAction.defenderId === playerId &&
      (world.fighters[playerId]?.stamina ?? 0) >= 2
        ? [{}]
        : [],
    validate: (world, playerId) => {
      if (world.pendingAction?.kind !== "strike") {
        return { ok: false, reason: "Parry can only interrupt a Strike" }
      }
      if ((world.fighters[playerId]?.stamina ?? 0) < 2) {
        return { ok: false, reason: "Parry requires 2 stamina" }
      }
      return { ok: true }
    },
    apply: (world, playerId) => {
      const defender = world.fighters[playerId]!
      const pending = world.pendingAction!
      return {
        world: {
          ...world,
          fighters: {
            ...world.fighters,
            [playerId]: { ...defender, stamina: defender.stamina - 2 }
          },
          pendingAction: {
            ...pending,
            cancelled: true,
            cancelledBy: "parry"
          }
        },
        events: [
          {
            type: "ReactionTriggered",
            payload: { defenderId: playerId, reaction: "parry" }
          }
        ]
      }
    },
    formatPayload: () => "parry"
  })

  const counterspellAction = defineAction<FantasySkirmishWorld, Record<string, never>>({
    id: "counterspell",
    description: "Reaction: spend 2 mana to negate Fireball and drain 1 mana from caster",
    source: { document: "fantasy-skirmish-rules", section: "3.2-reactions" },
    paramsSchema: EmptyPayloadSchema,
    isAvailable: (world, playerId) =>
      world.pendingAction?.kind === "fireball" &&
      world.pendingAction.defenderId === playerId &&
      (world.fighters[playerId]?.mana ?? 0) >= 2,
    legalPayloads: (world, playerId) =>
      world.pendingAction?.kind === "fireball" &&
      world.pendingAction.defenderId === playerId &&
      (world.fighters[playerId]?.mana ?? 0) >= 2
        ? [{}]
        : [],
    validate: (world, playerId) => {
      if (world.pendingAction?.kind !== "fireball") {
        return { ok: false, reason: "Counterspell can only interrupt Fireball" }
      }
      if ((world.fighters[playerId]?.mana ?? 0) < 2) {
        return { ok: false, reason: "Counterspell requires 2 mana" }
      }
      return { ok: true }
    },
    apply: (world, playerId) => {
      const defender = world.fighters[playerId]!
      const pending = world.pendingAction!
      return {
        world: {
          ...world,
          fighters: {
            ...world.fighters,
            [playerId]: { ...defender, mana: defender.mana - 2 }
          },
          pendingAction: {
            ...pending,
            cancelled: true,
            cancelledBy: "counterspell"
          }
        },
        events: [
          {
            type: "ReactionTriggered",
            payload: { defenderId: playerId, reaction: "counterspell" }
          }
        ]
      }
    },
    formatPayload: () => "counterspell"
  })

  const passReactionAction = defineAction<FantasySkirmishWorld, Record<string, never>>({
    id: "passReaction",
    description: "Decline to react and allow the declared action to resolve",
    source: { document: "fantasy-skirmish-rules", section: "3.3-pass" },
    paramsSchema: EmptyPayloadSchema,
    legalPayloads: () => [{}],
    apply: (world, playerId) => ({
      world,
      events: [
        {
          type: "ReactionPassed",
          payload: { defenderId: playerId }
        }
      ]
    }),
    formatPayload: () => "pass"
  })

  return defineGameSync<FantasySkirmishWorld>({
    id: "fantasy-skirmish",
    version: "1.0.0",
    description:
      "Tactical 2-player fantasy duel featuring Flow.interrupt reaction windows (Parry, Counterspell, and timed passes).",
    worldSchema: FantasySkirmishWorldSchema,
    initialWorld: () => ({
      players: [...players],
      fighters: {
        [players[0]]: {
          id: players[0],
          name: "Vanguard",
          hp: startingHp,
          maxHp: startingHp,
          stamina: 4,
          mana: 4
        },
        [players[1]]: {
          id: players[1],
          name: "Arcanist",
          hp: startingHp,
          maxHp: startingHp,
          stamina: 4,
          mana: 4
        }
      },
      activeIndex: 0,
      round: 1,
      maxRounds,
      pendingAction: null,
      turnTimestampMs: startTimeMs,
      reactionTimeoutMs,
      combatLog: ["The duel begins!"]
    }),
    flow: Flow.sequence(
      "skirmishRoot",
      Flow.until("skirmishLoop", {
        predicateId: "isSkirmishOver",
        maxIterations: 200,
        body: Flow.sequence(
          "skirmishTurn",
          Flow.decision("declareActionStep", "declareAction"),
          Flow.interrupt("reactionInterrupt", {
            predicateId: "canDefenderReact",
            specId: "reactToAction",
            cancelledPredicateId: "pendingActionCancelled",
            body: Flow.transition("resolveActionStep", "resolveDeclaredAction"),
            onCancel: Flow.transition("resolveCancelStep", "resolveCancelledAction")
          }),
          Flow.transition("advanceTurnStep", "advanceSkirmishTurn")
        )
      }),
      Flow.complete("skirmishComplete")
    ),
    actions: [
      strikeAction,
      fireballAction,
      meditateAction,
      parryAction,
      counterspellAction,
      passReactionAction
    ],
    decisions: [
      {
        id: "declareAction",
        description: "Active fighter declares Strike, Fireball, or Meditate",
        source: { document: "fantasy-skirmish-rules", section: "2-turn" },
        participants: (world) => [world.players[world.activeIndex]!],
        actions: ["strike", "fireball", "meditate"]
      },
      {
        id: "reactToAction",
        description: "Defending fighter may Parry, Counterspell, or Pass before resolution",
        source: { document: "fantasy-skirmish-rules", section: "3-interrupt" },
        participants: (world) => [world.pendingAction!.defenderId],
        actions: ["parry", "counterspell", "passReaction"],
        deadlineAtMs: (world) => world.turnTimestampMs + world.reactionTimeoutMs,
        timeoutPolicy: TimeoutPolicy.defaultAction("passReaction", () => ({}))
      }
    ],
    predicates: [
      {
        id: "isSkirmishOver",
        description: "True when a fighter drops to 0 HP or maxRounds is exceeded",
        evaluate: isSkirmishOver
      },
      {
        id: "canDefenderReact",
        description: "True when the pending action is interruptible and the defender has resources",
        evaluate: canDefenderReact
      },
      {
        id: "pendingActionCancelled",
        description: "True when the defender's reaction cancelled the pending action",
        evaluate: (world) => world.pendingAction?.cancelled === true
      }
    ],
    transitions: [
      {
        id: "resolveDeclaredAction",
        description: "Resolves an uncancelled Strike, Fireball, or Meditate",
        source: { document: "fantasy-skirmish-rules", section: "4.1-resolution" },
        apply: (world) => {
          const pending = world.pendingAction
          if (!pending) return { world }
          const attacker = world.fighters[pending.attackerId]!
          const defender = world.fighters[pending.defenderId]!
          const events: DomainEventInput[] = []

          if (pending.kind === "meditate") {
            const nextAttacker: Fighter = {
              ...attacker,
              stamina: Math.min(6, attacker.stamina + 2),
              mana: Math.min(6, attacker.mana + 2)
            }
            events.push({
              type: "MeditateResolved",
              payload: {
                playerId: attacker.id,
                stamina: nextAttacker.stamina,
                mana: nextAttacker.mana
              }
            })
            return {
              world: {
                ...world,
                fighters: { ...world.fighters, [attacker.id]: nextAttacker },
                pendingAction: null,
                combatLog: [
                  ...world.combatLog,
                  `${attacker.name} recovers to ${nextAttacker.stamina} STA / ${nextAttacker.mana} MP`
                ]
              },
              events
            }
          }

          const dmg = pending.kind === "strike" ? 4 : 5
          const nextDefender: Fighter = {
            ...defender,
            hp: Math.max(0, defender.hp - dmg)
          }
          events.push({
            type: "DamageApplied",
            payload: {
              attackerId: attacker.id,
              defenderId: defender.id,
              kind: pending.kind,
              damage: dmg,
              remainingHp: nextDefender.hp
            }
          })
          return {
            world: {
              ...world,
              fighters: { ...world.fighters, [defender.id]: nextDefender },
              pendingAction: null,
              combatLog: [
                ...world.combatLog,
                `${attacker.name}'s ${pending.kind} hits ${defender.name} for ${dmg} dmg (${nextDefender.hp} HP left)`
              ]
            },
            events
          }
        }
      },
      {
        id: "resolveCancelledAction",
        description: "Applies counter-effect (Parry riposte or Counterspell drain) after an interrupt",
        source: { document: "fantasy-skirmish-rules", section: "4.2-counter" },
        apply: (world) => {
          const pending = world.pendingAction
          if (!pending) return { world }
          const attacker = world.fighters[pending.attackerId]!
          const defender = world.fighters[pending.defenderId]!

          if (pending.cancelledBy === "parry") {
            const nextAttacker: Fighter = {
              ...attacker,
              hp: Math.max(0, attacker.hp - 2)
            }
            return {
              world: {
                ...world,
                fighters: { ...world.fighters, [attacker.id]: nextAttacker },
                pendingAction: null,
                combatLog: [
                  ...world.combatLog,
                  `${defender.name} parries and ripostes ${attacker.name} for 2 dmg (${nextAttacker.hp} HP left)`
                ]
              },
              events: [
                {
                  type: "ParryRiposte",
                  payload: {
                    defenderId: defender.id,
                    attackerId: attacker.id,
                    damage: 2,
                    attackerRemainingHp: nextAttacker.hp
                  }
                }
              ]
            }
          }

          const nextAttacker: Fighter = {
            ...attacker,
            mana: Math.max(0, attacker.mana - 1)
          }
          return {
            world: {
              ...world,
              fighters: { ...world.fighters, [attacker.id]: nextAttacker },
              pendingAction: null,
              combatLog: [
                ...world.combatLog,
                `${defender.name} counterspells Fireball and drains 1 mana from ${attacker.name}`
              ]
            },
            events: [
              {
                type: "CounterspellDrained",
                payload: {
                  defenderId: defender.id,
                  attackerId: attacker.id,
                  attackerMana: nextAttacker.mana
                }
              }
            ]
          }
        }
      },
      {
        id: "advanceSkirmishTurn",
        description: "Advances active fighter, increments round after second turn, and refreshes passive resources",
        apply: (world) => {
          if (isSkirmishOver(world)) return { world }
          const nextIndex = (world.activeIndex + 1) % world.players.length
          const nextRound = nextIndex === 0 ? world.round + 1 : world.round
          const nextActiveId = world.players[nextIndex]!
          const nextActive = world.fighters[nextActiveId]!
          return {
            world: {
              ...world,
              activeIndex: nextIndex,
              round: nextRound,
              turnTimestampMs: world.turnTimestampMs + 10_000,
              fighters: {
                ...world.fighters,
                [nextActiveId]: {
                  ...nextActive,
                  stamina: Math.min(6, nextActive.stamina + 1),
                  mana: Math.min(6, nextActive.mana + 1)
                }
              }
            }
          }
        }
      }
    ],
    formatWorld: (world) => {
      const lines = [
        `=== Fantasy Skirmish — Round ${Math.min(world.round, world.maxRounds)}/${world.maxRounds} ===`
      ]
      for (const pid of world.players) {
        const f = world.fighters[pid]!
        const marker = world.players[world.activeIndex] === pid ? "*" : " "
        lines.push(
          `${marker} ${pid} (${f.name}): HP ${f.hp}/${f.maxHp} | STA ${f.stamina} | MP ${f.mana}`
        )
      }
      if (world.pendingAction) {
        lines.push(
          `  Pending: ${world.pendingAction.attackerId} -> ${world.pendingAction.kind} (react: ${world.pendingAction.defenderId})`
        )
      }
      const recent = world.combatLog.slice(-3)
      if (recent.length > 0) {
        lines.push("  Log:", ...recent.map((entry) => `    - ${entry}`))
      }
      return lines.join("\n")
    },
    getOutcome: (world) => {
      const [p1, p2] = world.players
      const hp1 = world.fighters[p1!]!.hp
      const hp2 = world.fighters[p2!]!.hp
      const scores = { [p1!]: hp1, [p2!]: hp2 }
      if (hp1 > hp2) {
        return {
          winner: p1!,
          isDraw: false,
          scores,
          summary: `${p1} (${world.fighters[p1!]!.name}) wins with ${hp1} HP remaining!`
        }
      }
      if (hp2 > hp1) {
        return {
          winner: p2!,
          isDraw: false,
          scores,
          summary: `${p2} (${world.fighters[p2!]!.name}) wins with ${hp2} HP remaining!`
        }
      }
      return {
        winner: null,
        isDraw: true,
        scores,
        summary: `Draw at ${hp1} HP each!`
      }
    }
  })
}

export const FantasySkirmishGame = makeFantasySkirmishGame()
