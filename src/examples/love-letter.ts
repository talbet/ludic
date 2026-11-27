import { Effect, Schema } from "effect"
import { defineAction } from "../actions/index.js"
import { defineGameSync } from "../core/definition.js"
import { BeliefSamplingError } from "../core/errors.js"
import { EventVisibility, Viewer, type Json, type Snapshot } from "../core/types.js"
import { Flow } from "../flow/index.js"
import type {
  BeliefSampler,
  ObservingAgentPolicy,
  PlayerObservation
} from "../information/index.js"
import { Distribution, nextIntInRange } from "../probability/index.js"

// ---------------------------------------------------------------------------
// Love Letter Cards & Deck Constants (Classic 16-card deck)
// ---------------------------------------------------------------------------

export const LOVE_LETTER_CARDS = [
  "Guard",
  "Priest",
  "Baron",
  "Handmaid",
  "Prince",
  "King",
  "Countess",
  "Princess"
] as const

export const LoveLetterCardSchema = Schema.Literals(LOVE_LETTER_CARDS)
export type LoveLetterCard = typeof LoveLetterCardSchema["Type"]

export const GUESSABLE_CARDS = [
  "Priest",
  "Baron",
  "Handmaid",
  "Prince",
  "King",
  "Countess",
  "Princess"
] as const

export const GuessableCardSchema = Schema.Literals(GUESSABLE_CARDS)
export type GuessableCard = typeof GuessableCardSchema["Type"]

export const CARD_VALUES: Readonly<Record<LoveLetterCard, number>> = {
  Guard: 1,
  Priest: 2,
  Baron: 3,
  Handmaid: 4,
  Prince: 5,
  King: 6,
  Countess: 7,
  Princess: 8
}

export const FULL_LOVE_LETTER_DECK: readonly LoveLetterCard[] = [
  "Guard",
  "Guard",
  "Guard",
  "Guard",
  "Guard",
  "Priest",
  "Priest",
  "Baron",
  "Baron",
  "Handmaid",
  "Handmaid",
  "Prince",
  "Prince",
  "King",
  "Countess",
  "Princess"
]

export const ShuffleLoveLetterDeckDistribution = Distribution.permutation(
  "shuffleLoveLetterDeck",
  FULL_LOVE_LETTER_DECK,
  LoveLetterCardSchema as unknown as Schema.Codec<LoveLetterCard, Json, never, never>,
  "Uniformly shuffle the 16-card Love Letter deck"
)

// ---------------------------------------------------------------------------
// Authoritative World & Projected Observation Schemas
// ---------------------------------------------------------------------------

export const LoveLetterWorldSchema = Schema.Struct({
  players: Schema.Array(Schema.String),
  activePlayerIndex: Schema.Int,
  deck: Schema.Array(LoveLetterCardSchema),
  burnedCard: Schema.NullOr(LoveLetterCardSchema),
  faceUpRemoved: Schema.Array(LoveLetterCardSchema),
  hands: Schema.Record(Schema.String, Schema.Array(LoveLetterCardSchema)),
  discards: Schema.Record(Schema.String, Schema.Array(LoveLetterCardSchema)),
  eliminated: Schema.Array(Schema.String),
  protectedPlayers: Schema.Array(Schema.String),
  knownCards: Schema.Record(Schema.String, Schema.Record(Schema.String, LoveLetterCardSchema)),
  roundOver: Schema.Boolean,
  showdownOccurred: Schema.Boolean,
  winner: Schema.NullOr(Schema.String),
  winners: Schema.Array(Schema.String),
  turnCount: Schema.Int
})

export type LoveLetterWorld = typeof LoveLetterWorldSchema["Type"]

export interface LoveLetterObservation {
  readonly players: readonly string[]
  readonly activePlayer: string
  readonly deckCount: number
  readonly burnedCardPresent: boolean
  readonly faceUpRemoved: readonly LoveLetterCard[]
  readonly handCounts: Readonly<Record<string, number>>
  readonly yourHand: readonly LoveLetterCard[] | null
  readonly discards: Readonly<Record<string, readonly LoveLetterCard[]>>
  readonly eliminated: readonly string[]
  readonly protectedPlayers: readonly string[]
  readonly knownCards: Readonly<Record<string, LoveLetterCard>>
  readonly revealedShowdownHands: Readonly<Record<string, readonly LoveLetterCard[]>> | null
  readonly roundOver: boolean
  readonly winner: string | null
  readonly winners: readonly string[]
  readonly turnCount: number
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export const getLoveLetterActivePlayer = (world: LoveLetterWorld): string =>
  world.players[world.activePlayerIndex]!

export const getRemainingPlayers = (world: LoveLetterWorld): readonly string[] =>
  world.players.filter((p) => !world.eliminated.includes(p))

export const getPlayableCards = (hand: readonly LoveLetterCard[]): readonly LoveLetterCard[] => {
  const unique = Array.from(new Set(hand))
  if (
    unique.includes("Countess") &&
    (unique.includes("King") || unique.includes("Prince"))
  ) {
    return ["Countess"]
  }
  return unique
}

export const getValidTargetsForCard = (
  world: LoveLetterWorld,
  actor: string,
  card: LoveLetterCard
): readonly (string | null)[] => {
  if (card === "Handmaid" || card === "Countess" || card === "Princess") {
    return [null]
  }
  if (card === "Prince") {
    const targets = world.players.filter(
      (p) => !world.eliminated.includes(p) && !world.protectedPlayers.includes(p)
    )
    return targets.length > 0 ? targets : [actor]
  }
  // Guard, Priest, Baron, King target another active non-protected player (or null if all protected)
  const others = world.players.filter(
    (p) =>
      p !== actor &&
      !world.eliminated.includes(p) &&
      !world.protectedPlayers.includes(p)
  )
  return others.length > 0 ? others : [null]
}

const cloneHands = (
  hands: Readonly<Record<string, readonly LoveLetterCard[]>>
): Record<string, LoveLetterCard[]> => {
  const out: Record<string, LoveLetterCard[]> = {}
  for (const [k, v] of Object.entries(hands)) {
    out[k] = [...v]
  }
  return out
}

const cloneDiscards = (
  discards: Readonly<Record<string, readonly LoveLetterCard[]>>
): Record<string, LoveLetterCard[]> => {
  const out: Record<string, LoveLetterCard[]> = {}
  for (const [k, v] of Object.entries(discards)) {
    out[k] = [...v]
  }
  return out
}

const cloneKnown = (
  known: Readonly<Record<string, Readonly<Record<string, LoveLetterCard>>>>
): Record<string, Record<string, LoveLetterCard>> => {
  const out: Record<string, Record<string, LoveLetterCard>> = {}
  for (const [viewerId, map] of Object.entries(known)) {
    out[viewerId] = { ...map }
  }
  return out
}

const clearKnowledgeAbout = (
  known: Record<string, Record<string, LoveLetterCard>>,
  subjectId: string
): void => {
  for (const viewerMap of Object.values(known)) {
    delete viewerMap[subjectId]
  }
}

const discardSum = (cards: readonly LoveLetterCard[]): number =>
  cards.reduce((acc, c) => acc + CARD_VALUES[c], 0)

// ---------------------------------------------------------------------------
// Observation & Formatting
// ---------------------------------------------------------------------------

export const observeLoveLetterWorld = (
  world: LoveLetterWorld,
  viewer: Viewer
): LoveLetterObservation => {
  const handCounts: Record<string, number> = {}
  for (const p of world.players) {
    handCounts[p] = world.hands[p]?.length ?? 0
  }

  const viewerId = viewer._tag === "Player" ? viewer.playerId : null
  const yourHand =
    viewerId !== null && Object.hasOwn(world.hands, viewerId)
      ? [...world.hands[viewerId]!]
      : null
  const knownCards =
    viewerId !== null && Object.hasOwn(world.knownCards, viewerId)
      ? { ...world.knownCards[viewerId]! }
      : {}

  const revealedShowdownHands = world.showdownOccurred
    ? (() => {
        const revealed: Record<string, readonly LoveLetterCard[]> = {}
        for (const p of world.players) {
          if (!world.eliminated.includes(p)) {
            revealed[p] = [...(world.hands[p] ?? [])]
          }
        }
        return revealed
      })()
    : null

  return {
    players: [...world.players],
    activePlayer: getLoveLetterActivePlayer(world),
    deckCount: world.deck.length,
    burnedCardPresent: world.burnedCard !== null,
    faceUpRemoved: [...world.faceUpRemoved],
    handCounts,
    yourHand,
    discards: cloneDiscards(world.discards),
    eliminated: [...world.eliminated],
    protectedPlayers: [...world.protectedPlayers],
    knownCards,
    revealedShowdownHands,
    roundOver: world.roundOver,
    winner: world.winner,
    winners: [...world.winners],
    turnCount: world.turnCount
  }
}

export const formatLoveLetterObservation = (
  obs: LoveLetterObservation,
  viewer: Viewer
): string => {
  const viewerLabel =
    viewer._tag === "Player"
      ? `Player ${viewer.playerId}`
      : viewer._tag === "Public"
        ? "Public"
        : "Privileged"
  const lines: string[] = [
    `Love Letter (${viewerLabel} view) — Turn ${obs.turnCount + 1} | Active: ${obs.activePlayer} | Deck: ${obs.deckCount} | Burned: ${obs.burnedCardPresent ? "1 hidden" : "drawn"}`
  ]
  if (obs.faceUpRemoved.length > 0) {
    lines.push(`Face-up removed: [${obs.faceUpRemoved.join(", ")}]`)
  }
  for (const p of obs.players) {
    const status = obs.eliminated.includes(p)
      ? "OUT"
      : obs.protectedPlayers.includes(p)
        ? "PROTECTED"
        : "ACTIVE"
    const count = obs.handCounts[p] ?? 0
    const known = obs.knownCards[p]
    const showdown = obs.revealedShowdownHands?.[p]
    const handDesc =
      viewer._tag === "Player" && viewer.playerId === p
        ? `[${(obs.yourHand ?? []).map((c) => `${c}(${CARD_VALUES[c]})`).join(", ")}]`
        : showdown
          ? `[${showdown.map((c) => `${c}(${CARD_VALUES[c]})`).join(", ")}]`
          : known
            ? `[known: ${known}(${CARD_VALUES[known]})]`
            : `${count} hidden`
    const disc = (obs.discards[p] ?? []).join(", ")
    lines.push(`  ${p.padEnd(8)} ${status.padEnd(9)} hand=${handDesc} | discards=[${disc}]`)
  }
  if (obs.roundOver) {
    lines.push(
      obs.winner
        ? `Winner: ${obs.winner}`
        : `Tie between: ${obs.winners.join(", ")}`
    )
  }
  return lines.join("\n")
}

export const formatLoveLetterWorldPrivileged = (world: LoveLetterWorld): string => {
  const lines: string[] = [
    `Love Letter (Privileged) — Turn ${world.turnCount + 1} | Active: ${getLoveLetterActivePlayer(world)} | Deck(${world.deck.length}): [${world.deck.join(", ")}] | Burned: ${world.burnedCard ?? "none"}`
  ]
  if (world.faceUpRemoved.length > 0) {
    lines.push(`Face-up removed: [${world.faceUpRemoved.join(", ")}]`)
  }
  for (const p of world.players) {
    const status = world.eliminated.includes(p)
      ? "OUT"
      : world.protectedPlayers.includes(p)
        ? "PROTECTED"
        : "ACTIVE"
    const hand = (world.hands[p] ?? []).map((c) => `${c}(${CARD_VALUES[c]})`).join(", ")
    const disc = (world.discards[p] ?? []).join(", ")
    lines.push(`  ${p.padEnd(8)} ${status.padEnd(9)} hand=[${hand}] | discards=[${disc}]`)
  }
  if (world.roundOver) {
    lines.push(
      world.winner
        ? `Winner: ${world.winner}`
        : `Tie between: ${world.winners.join(", ")}`
    )
  }
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// PlayCard Action (Progressive 3-step selections: card -> target -> guess)
// ---------------------------------------------------------------------------

const PlayCardParamsSchema = Schema.Struct({
  card: LoveLetterCardSchema,
  target: Schema.NullOr(Schema.String),
  guess: Schema.NullOr(GuessableCardSchema)
})

type PlayCardParams = typeof PlayCardParamsSchema["Type"]

const PlayCardAction = defineAction<LoveLetterWorld, PlayCardParams>({
  id: "playCard",
  description: "Play one card from your hand, selecting target and Guard guess if applicable",
  source: {
    document: "love-letter-rules",
    section: "Taking a Turn & Card Effects"
  },
  paramsSchema: PlayCardParamsSchema as unknown as Schema.Codec<
    PlayCardParams,
    Json,
    never,
    never
  >,
  selections: [
    {
      name: "card",
      description: "Choose a legal card from your hand (Countess must be played with King or Prince)",
      kind: "enum",
      options: (world, playerId) => {
        const hand = world.hands[playerId] ?? []
        return getPlayableCards(hand).map((card) => ({
          value: card,
          label: `${card} (${CARD_VALUES[card]})`
        }))
      }
    },
    {
      name: "target",
      description: "Choose a valid target player (or none if card has no target / all others protected)",
      kind: "entity",
      options: (world, playerId, partial) => {
        const card = partial.card as LoveLetterCard | undefined
        if (!card) return []
        return getValidTargetsForCard(world, playerId, card).map((t) => ({
          value: t,
          label: t === null ? "no target" : t
        }))
      }
    },
    {
      name: "guess",
      description: "If playing Guard on a target, guess a non-Guard card",
      kind: "enum",
      options: (_world, _playerId, partial) => {
        if (partial.card === "Guard" && typeof partial.target === "string") {
          return GUESSABLE_CARDS.map((c) => ({
            value: c,
            label: `${c} (${CARD_VALUES[c]})`
          }))
        }
        return [{ value: null, label: "no guess" }]
      }
    }
  ],
  formatPayload: (p) => {
    const parts: string[] = [p.card]
    if (p.target !== null) parts.push(`-> ${p.target}`)
    if (p.guess !== null) parts.push(`guessing ${p.guess}`)
    return parts.join(" ")
  },
  validate: (world, playerId, params) => {
    if (world.roundOver) {
      return { ok: false, reason: "Round is already over" }
    }
    if (getLoveLetterActivePlayer(world) !== playerId) {
      return { ok: false, reason: "It is not your turn" }
    }
    const hand = world.hands[playerId] ?? []
    if (!hand.includes(params.card)) {
      return { ok: false, reason: "Card is not in your hand" }
    }
    const playable = getPlayableCards(hand)
    if (!playable.includes(params.card)) {
      return {
        ok: false,
        reason: "Countess must be discarded when held alongside King or Prince"
      }
    }
    const validTargets = getValidTargetsForCard(world, playerId, params.card)
    if (!validTargets.includes(params.target)) {
      return { ok: false, reason: "Invalid target for this card" }
    }
    if (params.card === "Guard" && params.target !== null) {
      if (params.guess === null) {
        return { ok: false, reason: "Guard requires guessing a non-Guard card" }
      }
    } else if (params.guess !== null) {
      return { ok: false, reason: "Only Guard targeting a player may include a guess" }
    }
    return { ok: true }
  },
  apply: (world, actor, params) => {
    const hands = cloneHands(world.hands)
    const discards = cloneDiscards(world.discards)
    const known = cloneKnown(world.knownCards)
    let deck = world.deck.slice()
    let burnedCard = world.burnedCard
    const eliminated = world.eliminated.slice()
    const protectedPlayers = world.protectedPlayers.slice()

    // Remove played card from actor's hand & add to public discards
    const actorHand = hands[actor]!
    const cardIdx = actorHand.indexOf(params.card)
    actorHand.splice(cardIdx, 1)
    discards[actor]!.push(params.card)
    clearKnowledgeAbout(known, actor)

    const events: {
      readonly type: string
      readonly payload: Json
      readonly visibility?: EventVisibility
    }[] = [
      {
        type: "CardPlayed",
        payload: {
          player: actor,
          card: params.card,
          target: params.target,
          guess: params.guess
        },
        visibility: EventVisibility.public
      }
    ]

    const eliminate = (
      victim: string,
      reason: string
    ): void => {
      if (!eliminated.includes(victim)) {
        eliminated.push(victim)
      }
      const victimHand = hands[victim]!
      const revealed = victimHand.splice(0, victimHand.length)
      for (const c of revealed) {
        discards[victim]!.push(c)
      }
      clearKnowledgeAbout(known, victim)
      const protIdx = protectedPlayers.indexOf(victim)
      if (protIdx !== -1) protectedPlayers.splice(protIdx, 1)
      events.push({
        type: "PlayerEliminated",
        payload: {
          player: victim,
          by: actor,
          reason,
          revealedCards: revealed
        },
        visibility: EventVisibility.public
      })
    }

    switch (params.card) {
      case "Princess": {
        eliminate(actor, "Discarded Princess")
        break
      }

      case "Countess": {
        break
      }

      case "Handmaid": {
        if (!protectedPlayers.includes(actor)) {
          protectedPlayers.push(actor)
        }
        events.push({
          type: "PlayerProtected",
          payload: { player: actor },
          visibility: EventVisibility.public
        })
        break
      }

      case "Guard": {
        if (params.target !== null && params.guess !== null) {
          const targetCard = hands[params.target]![0]
          if (targetCard === params.guess) {
            eliminate(params.target, `Guessed ${params.guess} with Guard`)
          } else {
            events.push({
              type: "GuardMissed",
              payload: { actor, target: params.target, guess: params.guess },
              visibility: EventVisibility.public
            })
          }
        }
        break
      }

      case "Priest": {
        if (params.target !== null) {
          const seenCard = hands[params.target]![0]!
          known[actor] = { ...(known[actor] ?? {}), [params.target]: seenCard }
          events.push({
            type: "PriestPeeked",
            payload: { actor, target: params.target, seenCard },
            visibility: EventVisibility.players([actor, params.target], {
              actor,
              target: params.target,
              seenCard: "[HIDDEN]"
            })
          })
        }
        break
      }

      case "Baron": {
        if (params.target !== null) {
          const actorCard = hands[actor]![0]!
          const targetCard = hands[params.target]![0]!
          const actorVal = CARD_VALUES[actorCard]
          const targetVal = CARD_VALUES[targetCard]

          events.push({
            type: "BaronCompared",
            payload: {
              actor,
              target: params.target,
              actorCard,
              targetCard
            },
            visibility: EventVisibility.players([actor, params.target], {
              actor,
              target: params.target,
              actorCard: "[HIDDEN]",
              targetCard: "[HIDDEN]"
            })
          })

          if (actorVal > targetVal) {
            eliminate(params.target, "Lost Baron comparison")
          } else if (actorVal < targetVal) {
            eliminate(actor, "Lost Baron comparison")
          } else {
            // Tie: both players now know each other's card
            known[actor] = { ...(known[actor] ?? {}), [params.target]: targetCard }
            known[params.target] = { ...(known[params.target] ?? {}), [actor]: actorCard }
            events.push({
              type: "BaronTied",
              payload: { actor, target: params.target },
              visibility: EventVisibility.public
            })
          }
        }
        break
      }

      case "Prince": {
        if (params.target !== null) {
          const targetHand = hands[params.target]!
          const discarded = targetHand.pop()!
          discards[params.target]!.push(discarded)
          clearKnowledgeAbout(known, params.target)

          events.push({
            type: "ForcedDiscard",
            payload: { actor, target: params.target, card: discarded },
            visibility: EventVisibility.public
          })

          if (discarded === "Princess") {
            eliminate(params.target, "Forced to discard Princess by Prince")
          } else if (deck.length > 0) {
            const drawn = deck.shift()!
            targetHand.push(drawn)
            events.push({
              type: "CardDrawn",
              payload: { player: params.target, card: drawn, fromBurned: false },
              visibility: EventVisibility.players([params.target], {
                player: params.target,
                card: "[HIDDEN]",
                fromBurned: false
              })
            })
          } else if (burnedCard !== null) {
            const drawn = burnedCard
            burnedCard = null
            targetHand.push(drawn)
            events.push({
              type: "CardDrawn",
              payload: { player: params.target, card: drawn, fromBurned: true },
              visibility: EventVisibility.players([params.target], {
                player: params.target,
                card: "[HIDDEN]",
                fromBurned: true
              })
            })
          }
        }
        break
      }

      case "King": {
        if (params.target !== null) {
          const actorCard = hands[actor]![0]!
          const targetCard = hands[params.target]![0]!
          hands[actor] = [targetCard]
          hands[params.target] = [actorCard]
          clearKnowledgeAbout(known, actor)
          clearKnowledgeAbout(known, params.target)
          // Both players know the card they just handed to the other
          known[actor] = { ...(known[actor] ?? {}), [params.target]: actorCard }
          known[params.target] = { ...(known[params.target] ?? {}), [actor]: targetCard }

          events.push({
            type: "HandsSwapped",
            payload: {
              actor,
              target: params.target,
              actorGave: actorCard,
              targetGave: targetCard
            },
            visibility: EventVisibility.players([actor, params.target], {
              actor,
              target: params.target
            })
          })
        }
        break
      }
    }

    return {
      world: {
        ...world,
        deck,
        burnedCard,
        hands,
        discards,
        eliminated,
        protectedPlayers,
        knownCards: known,
        turnCount: world.turnCount + 1
      },
      events
    }
  }
})

// ---------------------------------------------------------------------------
// Game Factory & Default 3-Player Reference Instance
// ---------------------------------------------------------------------------

export const createEmptyLoveLetterWorld = (
  players: readonly string[] = ["Alice", "Bob", "Cara"]
): LoveLetterWorld => {
  const hands: Record<string, LoveLetterCard[]> = {}
  const discards: Record<string, LoveLetterCard[]> = {}
  const knownCards: Record<string, Record<string, LoveLetterCard>> = {}
  for (const p of players) {
    hands[p] = []
    discards[p] = []
    knownCards[p] = {}
  }
  return {
    players: [...players],
    activePlayerIndex: 0,
    deck: [],
    burnedCard: null,
    faceUpRemoved: [],
    hands,
    discards,
    eliminated: [],
    protectedPlayers: [],
    knownCards,
    roundOver: false,
    showdownOccurred: false,
    winner: null,
    winners: [],
    turnCount: 0
  }
}

export const makeLoveLetterGame = (
  players: readonly string[] = ["Alice", "Bob", "Cara"]
) => {
  if (players.length < 2 || players.length > 4) {
    throw new Error("Love Letter supports 2 to 4 players")
  }

  return defineGameSync<LoveLetterWorld, LoveLetterObservation>({
    id: "love-letter",
    version: "1.0.0",
    description:
      "Classic 16-card Love Letter demonstrating Stage 3 hidden state, asymmetric observations, redacted logs, and belief-sampled rollouts.",
    worldSchema: LoveLetterWorldSchema as unknown as Schema.Codec<
      LoveLetterWorld,
      Json,
      never,
      never
    >,
    initialWorld: () => createEmptyLoveLetterWorld(players),
    flow: Flow.sequence(
      "ll.root",
      Flow.chance("ll.shuffle", {
        distributionId: "shuffleLoveLetterDeck",
        handlerId: "dealInitialHands"
      }),
      Flow.until("ll.roundLoop", {
        predicateId: "isRoundOver",
        maxIterations: 32,
        body: Flow.sequence(
          "ll.turn",
          Flow.transition("ll.startTurn", "startTurn"),
          Flow.decision("ll.playCard", "playCardSpec"),
          Flow.transition("ll.checkEnd", "checkRoundEnd")
        )
      }),
      Flow.complete("ll.done")
    ),
    actions: [PlayCardAction],
    decisions: [
      {
        id: "playCardSpec",
        description: "Active player plays one of their two cards",
        source: { document: "love-letter-rules", section: "Taking a Turn" },
        participants: (world) => [getLoveLetterActivePlayer(world)],
        actions: ["playCard"]
      }
    ],
    predicates: [
      {
        id: "isRoundOver",
        description: "True when only one player remains or the deck runs out after a turn",
        source: { document: "love-letter-rules", section: "End of a Round" },
        evaluate: (world) => world.roundOver
      }
    ],
    distributions: [ShuffleLoveLetterDeckDistribution],
    chanceHandlers: [
      {
        id: "dealInitialHands",
        description: "Set aside 1 face-down burned card (plus 3 face-up in 2p) and deal 1 private card to each player",
        source: { document: "love-letter-rules", section: "Setup" },
        chanceEventVisibility: EventVisibility.privileged({
          instructionId: "ll.shuffle",
          distributionId: "shuffleLoveLetterDeck",
          outcome: "[SHUFFLED]"
        }),
        apply: (world, shuffled: readonly LoveLetterCard[]) => {
          const deck = shuffled.slice()
          const burnedCard = deck.shift()!
          const faceUpRemoved = world.players.length === 2 ? deck.splice(0, 3) : []
          const hands = cloneHands(world.hands)
          const events: {
            readonly type: string
            readonly payload: Json
            readonly visibility: EventVisibility
          }[] = [
            {
              type: "RoundSetup",
              payload: {
                playerCount: world.players.length,
                burnedCardCount: 1,
                faceUpRemoved,
                remainingDeckCount: deck.length - world.players.length
              },
              visibility: EventVisibility.public
            }
          ]

          for (const p of world.players) {
            const card = deck.shift()!
            hands[p] = [card]
            events.push({
              type: "CardDealt",
              payload: { player: p, card },
              visibility: EventVisibility.players([p], {
                player: p,
                card: "[HIDDEN]"
              })
            })
          }

          return {
            world: {
              ...world,
              deck,
              burnedCard,
              faceUpRemoved,
              hands
            },
            events
          }
        }
      }
    ],
    transitions: [
      {
        id: "startTurn",
        description: "Clear active player's Handmaid protection and draw 1 private card from the deck",
        source: { document: "love-letter-rules", section: "Taking a Turn" },
        apply: (world) => {
          const actor = getLoveLetterActivePlayer(world)
          const deck = world.deck.slice()
          const hands = cloneHands(world.hands)
          const protectedPlayers = world.protectedPlayers.filter((p) => p !== actor)
          const drawn = deck.shift()!
          hands[actor]!.push(drawn)

          return {
            world: {
              ...world,
              deck,
              hands,
              protectedPlayers
            },
            events: [
              {
                type: "CardDrawn",
                payload: { player: actor, card: drawn, fromBurned: false },
                visibility: EventVisibility.players([actor], {
                  player: actor,
                  card: "[HIDDEN]",
                  fromBurned: false
                })
              }
            ]
          }
        }
      },
      {
        id: "checkRoundEnd",
        description: "Check for last player standing or empty-deck showdown; otherwise advance to next active player",
        source: { document: "love-letter-rules", section: "End of a Round" },
        apply: (world) => {
          const remaining = getRemainingPlayers(world)
          if (remaining.length <= 1) {
            const champ = remaining[0] ?? null
            return {
              world: {
                ...world,
                roundOver: true,
                winner: champ,
                winners: champ ? [champ] : []
              },
              events: [
                {
                  type: "RoundWon",
                  payload: { winner: champ, reason: "Last player standing" },
                  visibility: EventVisibility.public
                }
              ]
            }
          }

          if (world.deck.length === 0) {
            let bestCardVal = -1
            let bestDiscardSum = -1
            let winners: string[] = []
            const revealedHands: Record<string, LoveLetterCard> = {}

            for (const p of remaining) {
              const card = world.hands[p]![0]!
              revealedHands[p] = card
              const val = CARD_VALUES[card]
              const dSum = discardSum(world.discards[p] ?? [])
              if (
                val > bestCardVal ||
                (val === bestCardVal && dSum > bestDiscardSum)
              ) {
                bestCardVal = val
                bestDiscardSum = dSum
                winners = [p]
              } else if (val === bestCardVal && dSum === bestDiscardSum) {
                winners.push(p)
              }
            }

            const winner = winners.length === 1 ? winners[0]! : null
            return {
              world: {
                ...world,
                roundOver: true,
                showdownOccurred: true,
                winner,
                winners
              },
              events: [
                {
                  type: "RoundShowdown",
                  payload: {
                    revealedHands,
                    winners,
                    winner
                  },
                  visibility: EventVisibility.public
                }
              ]
            }
          }

          // Advance to next non-eliminated player
          let nextIdx = (world.activePlayerIndex + 1) % world.players.length
          while (world.eliminated.includes(world.players[nextIdx]!)) {
            nextIdx = (nextIdx + 1) % world.players.length
          }

          return {
            world: {
              ...world,
              activePlayerIndex: nextIdx
            },
            events: [
              {
                type: "TurnAdvanced",
                payload: { activePlayer: world.players[nextIdx]! },
                visibility: EventVisibility.public
              }
            ]
          }
        }
      }
    ],
    information: {
      hasHiddenState: true,
      observeWorld: observeLoveLetterWorld,
      formatObservation: formatLoveLetterObservation
    },
    formatWorld: formatLoveLetterWorldPrivileged,
    getOutcome: (world) => ({
      winner: world.winner,
      isDraw: world.roundOver && world.winners.length > 1,
      summary: world.roundOver
        ? world.winner
          ? `${world.winner} wins the round`
          : `Tie between ${world.winners.join(", ")}`
        : "In progress"
    })
  })
}

export const LoveLetterGame = makeLoveLetterGame(["Alice", "Bob", "Cara"])

// ---------------------------------------------------------------------------
// Information-Safe Belief Sampler (NEVER touches live hidden state!)
// ---------------------------------------------------------------------------

interface PublicSlotConstraints {
  /** Cards excluded from hands[playerId][0] (preserved across ordinary startTurn draws). */
  readonly slot0Exclusions: Map<string, Set<LoveLetterCard>>
  /** Pairs [a, b] whose hands[a][0] must equal hands[b][0] (e.g. after BaronTied). */
  readonly slot0EqualPairs: Array<readonly [string, string]>
}

const extractPublicSlotConstraints = (
  events: readonly { readonly type: string; readonly payload: Json }[]
): PublicSlotConstraints => {
  const slot0Exclusions = new Map<string, Set<LoveLetterCard>>()
  let slot0EqualPairs: Array<readonly [string, string]> = []

  const clearPlayerSlot0 = (pid: string): void => {
    slot0Exclusions.delete(pid)
    slot0EqualPairs = slot0EqualPairs.filter(([a, b]) => a !== pid && b !== pid)
  }

  const addSlot0Exclusion = (pid: string, card: LoveLetterCard): void => {
    let set = slot0Exclusions.get(pid)
    if (!set) {
      set = new Set<LoveLetterCard>()
      slot0Exclusions.set(pid, set)
    }
    set.add(card)
  }

  let pendingBaronCompare: { readonly actor: string; readonly target: string } | null = null

  for (const ev of events) {
    if (ev.payload === null || typeof ev.payload !== "object" || Array.isArray(ev.payload)) {
      pendingBaronCompare = null
      continue
    }
    const p = ev.payload as Record<string, Json>
    const prevBaron = pendingBaronCompare
    pendingBaronCompare = null

    switch (ev.type) {
      case "GuardMissed": {
        if (typeof p.target === "string" && typeof p.guess === "string") {
          addSlot0Exclusion(p.target, p.guess as LoveLetterCard)
        }
        break
      }
      case "BaronCompared": {
        if (typeof p.actor === "string" && typeof p.target === "string") {
          pendingBaronCompare = { actor: p.actor, target: p.target }
        }
        break
      }
      case "BaronTied": {
        if (typeof p.actor === "string" && typeof p.target === "string" && p.actor !== p.target) {
          slot0EqualPairs.push([p.actor, p.target])
          // Unique single-copy cards cannot be held by two tied players simultaneously
          for (const uniqueCard of ["King", "Countess", "Princess"] as const) {
            addSlot0Exclusion(p.actor, uniqueCard)
            addSlot0Exclusion(p.target, uniqueCard)
          }
        }
        break
      }
      case "CardPlayed": {
        if (typeof p.player === "string") {
          const playedCard = typeof p.card === "string" ? (p.card as LoveLetterCard) : null
          const excl = slot0Exclusions.get(p.player)
          // If the played card was excluded from slot 0, it must have come from slot 1,
          // so the player's slot-0 card and its constraints remain intact!
          if (playedCard === null || !excl || !excl.has(playedCard)) {
            clearPlayerSlot0(p.player)
          }
        }
        break
      }
      case "PlayerEliminated": {
        if (typeof p.player === "string") {
          const victim = p.player
          clearPlayerSlot0(victim)
          if (
            prevBaron !== null &&
            p.reason === "Lost Baron comparison" &&
            Array.isArray(p.revealedCards) &&
            typeof p.revealedCards[0] === "string"
          ) {
            const loserCard = p.revealedCards[0] as LoveLetterCard
            const loserRank = CARD_VALUES[loserCard]
            const survivor =
              victim === prevBaron.target
                ? prevBaron.actor
                : victim === prevBaron.actor
                  ? prevBaron.target
                  : null
            if (survivor !== null && loserRank !== undefined) {
              for (const c of LOVE_LETTER_CARDS) {
                if (CARD_VALUES[c] <= loserRank) {
                  addSlot0Exclusion(survivor, c)
                }
              }
            }
          }
        }
        break
      }
      case "ForcedDiscard": {
        if (typeof p.target === "string") {
          clearPlayerSlot0(p.target)
        }
        break
      }
      case "HandsSwapped": {
        if (typeof p.actor === "string" && typeof p.target === "string") {
          const actor = p.actor
          const target = p.target
          const actorExcl = slot0Exclusions.get(actor)
          const targetExcl = slot0Exclusions.get(target)

          if (targetExcl) {
            slot0Exclusions.set(actor, new Set(targetExcl))
          } else {
            slot0Exclusions.delete(actor)
          }

          if (actorExcl) {
            slot0Exclusions.set(target, new Set(actorExcl))
          } else {
            slot0Exclusions.delete(target)
          }

          slot0EqualPairs = slot0EqualPairs.map(([a, b]) => [
            a === target ? actor : a === actor ? target : a,
            b === target ? actor : b === actor ? target : b
          ] as const)
        }
        break
      }
      // Note: ordinary CardDrawn appends to slot 1 and leaves slot 0 intact!
      default:
        break
    }
  }

  return { slot0Exclusions, slot0EqualPairs }
}

const shuffleCards = (
  cards: readonly LoveLetterCard[],
  prng: { readonly seed: number; readonly step: number }
): { readonly cards: LoveLetterCard[]; readonly nextPrng: { readonly seed: number; readonly step: number } } => {
  const arr = cards.slice()
  let current = prng
  for (let i = arr.length - 1; i > 0; i--) {
    const drawn = nextIntInRange(current, 0, i)
    current = drawn.nextState
    const tmp = arr[i]!
    arr[i] = arr[drawn.value]!
    arr[drawn.value] = tmp
  }
  return { cards: arr, nextPrng: current }
}

export const loveLetterBeliefSampler: BeliefSampler<
  LoveLetterWorld,
  LoveLetterObservation
> = {
  id: "love-letter-uniform-unseen",
  description:
    "Uniformly samples unseen opponent hands, burned card, and deck order consistent with the viewer's private hand, known peeks/swaps, public discards, and active Guard-miss constraints.",
  sample: (observation, prng) =>
    Effect.suspend(() => {
      if (observation.viewer._tag !== "Player") {
        return Effect.fail(
          new BeliefSamplingError({
            samplerId: "love-letter-uniform-unseen",
            message: "Love Letter belief sampler requires a Player viewer observation"
          })
        )
      }

      const viewerId = observation.viewer.playerId
      const obs = observation.observation

      // Start from full 16-card multiset and subtract every card known to viewerId
      const pool: LoveLetterCard[] = FULL_LOVE_LETTER_DECK.slice()
      const removeCard = (card: LoveLetterCard, context: string): string | null => {
        const idx = pool.indexOf(card)
        if (idx === -1) {
          return `Card "${card}" (${context}) not available in remaining Love Letter multiset`
        }
        pool.splice(idx, 1)
        return null
      }

      for (const c of obs.faceUpRemoved) {
        const err = removeCard(c, "faceUpRemoved")
        if (err) return Effect.fail(new BeliefSamplingError({ samplerId: "love-letter-uniform-unseen", message: err }))
      }
      for (const [pid, cards] of Object.entries(obs.discards)) {
        for (const c of cards) {
          const err = removeCard(c, `discards.${pid}`)
          if (err) return Effect.fail(new BeliefSamplingError({ samplerId: "love-letter-uniform-unseen", message: err }))
        }
      }

      const hands: Record<string, LoveLetterCard[]> = {}
      const assignedPlayers = new Set<string>()

      if (obs.yourHand) {
        hands[viewerId] = [...obs.yourHand]
        assignedPlayers.add(viewerId)
        for (const c of obs.yourHand) {
          const err = removeCard(c, `yourHand.${viewerId}`)
          if (err) return Effect.fail(new BeliefSamplingError({ samplerId: "love-letter-uniform-unseen", message: err }))
        }
      }

      if (obs.revealedShowdownHands) {
        for (const [pid, cards] of Object.entries(obs.revealedShowdownHands)) {
          if (assignedPlayers.has(pid)) continue
          hands[pid] = [...cards]
          assignedPlayers.add(pid)
          for (const c of cards) {
            const err = removeCard(c, `showdown.${pid}`)
            if (err) return Effect.fail(new BeliefSamplingError({ samplerId: "love-letter-uniform-unseen", message: err }))
          }
        }
      }

      // Apply viewer's private knownCards (from Priest, Baron tie, King swap) pinned to slot 0,
      // even when the target has since drawn a second card into slot 1!
      for (const [pid, card] of Object.entries(obs.knownCards)) {
        if (assignedPlayers.has(pid) || obs.eliminated.includes(pid)) continue
        const expectedCount = obs.handCounts[pid] ?? 0
        if (expectedCount >= 1) {
          hands[pid] = [card]
          const err = removeCard(card, `knownCards.${pid}`)
          if (err) return Effect.fail(new BeliefSamplingError({ samplerId: "love-letter-uniform-unseen", message: err }))
          if (expectedCount === 1) {
            assignedPlayers.add(pid)
          }
        }
      }

      // Build list of remaining unassigned card slots and public slot-0 constraints (GuardMissed + Baron)
      const { slot0Exclusions, slot0EqualPairs } = extractPublicSlotConstraints(observation.events)
      const unassigned: {
        readonly playerId: string
        readonly need: number
        readonly startSlot: number
      }[] = []
      let totalNeeded = 0
      for (const pid of obs.players) {
        if (assignedPlayers.has(pid)) continue
        if (obs.eliminated.includes(pid)) {
          hands[pid] = []
          assignedPlayers.add(pid)
          continue
        }
        const pinnedCount = hands[pid]?.length ?? 0
        const expectedCount = obs.handCounts[pid] ?? 0
        const need = expectedCount - pinnedCount
        if (need <= 0) {
          hands[pid] = hands[pid] ?? []
          assignedPlayers.add(pid)
          continue
        }
        unassigned.push({ playerId: pid, need, startSlot: pinnedCount })
        totalNeeded += need
      }

      if (pool.length < totalNeeded) {
        return Effect.fail(
          new BeliefSamplingError({
            samplerId: "love-letter-uniform-unseen",
            message: `Insufficient unseen cards (${pool.length}) to deal ${totalNeeded} card(s)`
          })
        )
      }

      const satisfiesSlot0Constraints = (
        allHands: Readonly<Record<string, readonly LoveLetterCard[]>>
      ): boolean => {
        for (const [pid, forbidden] of slot0Exclusions) {
          const card0 = allHands[pid]?.[0]
          if (card0 !== undefined && forbidden.has(card0)) return false
        }
        for (const [a, b] of slot0EqualPairs) {
          const cardA = allHands[a]?.[0]
          const cardB = allHands[b]?.[0]
          if (cardA !== undefined && cardB !== undefined && cardA !== cardB) {
            return false
          }
        }
        return true
      }

      // Sample unseen cards conditioned on active slot-0 constraints (GuardMissed & Baron)
      let currentPrng = prng
      let remainingPool: LoveLetterCard[] | null = null
      const MAX_REJECTION_TRIES = 32

      for (let attempt = 0; attempt < MAX_REJECTION_TRIES; attempt++) {
        const shuffled = shuffleCards(pool, currentPrng)
        currentPrng = shuffled.nextPrng
        const candidate = shuffled.cards

        let cursor = 0
        const combinedHands: Record<string, LoveLetterCard[]> = {}
        for (const [k, v] of Object.entries(hands)) {
          combinedHands[k] = v.slice()
        }

        for (const req of unassigned) {
          const prefix = combinedHands[req.playerId] ?? []
          combinedHands[req.playerId] = [
            ...prefix,
            ...candidate.slice(cursor, cursor + req.need)
          ]
          cursor += req.need
        }

        if (satisfiesSlot0Constraints(combinedHands)) {
          for (const req of unassigned) {
            hands[req.playerId] = combinedHands[req.playerId]!
            assignedPlayers.add(req.playerId)
          }
          remainingPool = candidate.slice(cursor)
          break
        }
      }

      // Deterministic backtracking fallback over shuffled pool for tightly constrained states
      if (remainingPool === null) {
        const shuffled = shuffleCards(pool, currentPrng)
        currentPrng = shuffled.nextPrng
        const candidate = shuffled.cards
        const slots: { readonly playerId: string; readonly slotIndex: number }[] = []
        for (const req of unassigned) {
          for (let k = 0; k < req.need; k++) {
            slots.push({ playerId: req.playerId, slotIndex: req.startSlot + k })
          }
        }
        const used = new Array<boolean>(candidate.length).fill(false)
        const workingHands: Record<string, LoveLetterCard[]> = {}
        for (const [k, v] of Object.entries(hands)) {
          workingHands[k] = v.slice()
        }
        for (const req of unassigned) {
          if (!workingHands[req.playerId]) {
            workingHands[req.playerId] = []
          }
        }

        const backtrack = (slotIdx: number): boolean => {
          if (slotIdx === slots.length) return true
          const { playerId: pid, slotIndex } = slots[slotIdx]!
          const forbidden = slotIndex === 0 ? slot0Exclusions.get(pid) : undefined
          const triedCard = new Set<LoveLetterCard>()
          for (let i = 0; i < candidate.length; i++) {
            if (used[i]) continue
            const card = candidate[i]!
            if (triedCard.has(card)) continue
            if (forbidden && forbidden.has(card)) continue

            if (slotIndex === 0) {
              let eqViolation = false
              for (const [a, b] of slot0EqualPairs) {
                const partner = a === pid ? b : b === pid ? a : null
                if (partner !== null) {
                  const partnerCard = workingHands[partner]?.[0]
                  if (partnerCard !== undefined && partnerCard !== card) {
                    eqViolation = true
                    break
                  }
                }
              }
              if (eqViolation) continue
            }

            triedCard.add(card)
            used[i] = true
            workingHands[pid]!.push(card)
            if (backtrack(slotIdx + 1)) return true
            workingHands[pid]!.pop()
            used[i] = false
          }
          return false
        }

        if (!backtrack(0)) {
          return Effect.fail(
            new BeliefSamplingError({
              samplerId: "love-letter-uniform-unseen",
              message: "No unseen-card assignment satisfies active public card constraints"
            })
          )
        }

        for (const req of unassigned) {
          hands[req.playerId] = workingHands[req.playerId]!
          assignedPlayers.add(req.playerId)
        }
        remainingPool = candidate.filter((_, idx) => !used[idx])
      }

      let burnedCard: LoveLetterCard | null = null
      if (obs.burnedCardPresent) {
        if (remainingPool.length < 1) {
          return Effect.fail(
            new BeliefSamplingError({
              samplerId: "love-letter-uniform-unseen",
              message: "Insufficient unseen cards for burnedCard"
            })
          )
        }
        burnedCard = remainingPool.shift()!
      }

      if (remainingPool.length !== obs.deckCount) {
        return Effect.fail(
          new BeliefSamplingError({
            samplerId: "love-letter-uniform-unseen",
            message: `Remaining unseen card count (${remainingPool.length}) does not match deckCount (${obs.deckCount})`
          })
        )
      }

      const knownCards: Record<string, Record<string, LoveLetterCard>> = {}
      for (const pid of obs.players) {
        knownCards[pid] = pid === viewerId ? { ...obs.knownCards } : {}
      }

      const activePlayerIndex = obs.players.indexOf(obs.activePlayer)
      if (activePlayerIndex === -1) {
        return Effect.fail(
          new BeliefSamplingError({
            samplerId: "love-letter-uniform-unseen",
            message: `Active player "${obs.activePlayer}" not found in players list`
          })
        )
      }

      const sampledWorld: LoveLetterWorld = {
        players: [...obs.players],
        activePlayerIndex,
        deck: remainingPool,
        burnedCard,
        faceUpRemoved: [...obs.faceUpRemoved],
        hands,
        discards: cloneDiscards(obs.discards),
        eliminated: [...obs.eliminated],
        protectedPlayers: [...obs.protectedPlayers],
        knownCards,
        roundOver: obs.roundOver,
        showdownOccurred: obs.revealedShowdownHands !== null,
        winner: obs.winner,
        winners: [...obs.winners],
        turnCount: obs.turnCount
      }

      const frames =
        observation.status === "finished"
          ? []
          : [
              { instructionId: "ll.root", cursor: 2, locals: null },
              { instructionId: "ll.roundLoop", cursor: obs.turnCount + 1, locals: null },
              { instructionId: "ll.turn", cursor: 2, locals: null },
              { instructionId: "ll.playCard", cursor: 0, locals: null }
            ]

      // When viewing off-turn, observation.pendingWindows is empty; reconstruct the public active turn window
      const pending =
        observation.status === "finished"
          ? []
          : observation.pendingWindows.length > 0
            ? observation.pendingWindows
            : [
                {
                  windowId: `win-${observation.logicalTime}-ll.playCard`,
                  specId: "playCardSpec",
                  instructionId: "ll.playCard",
                  participants: [obs.activePlayer],
                  allowedActions: ["playCard"],
                  openedAtRevision: observation.revision,
                  logicalTime: observation.logicalTime
                }
              ]

      const nextEventSeq =
        observation.events.reduce((max, ev) => Math.max(max, ev.seq), 0) + 1

      const snapshot: Snapshot<LoveLetterWorld> = {
        gameId: observation.gameId,
        gameVersion: observation.gameVersion,
        revision: observation.revision,
        logicalTime: observation.logicalTime,
        status: observation.status,
        world: sampledWorld,
        frames,
        pending,
        queue: [],
        randomState: currentPrng as unknown as Json,
        nextEventSeq
      }

      return Effect.succeed({ snapshot, nextPrng: currentPrng })
    })
}

// ---------------------------------------------------------------------------
// Information-Safe Heuristic Policy & Utility Function
// ---------------------------------------------------------------------------

/**
 * Observation-only Love Letter heuristic policy:
 * - Never discards Princess if another legal card exists.
 * - Uses known Priest/King/Baron card info to snipe with Guard when possible!
 * - Otherwise prefers Handmaid / Guard / lower-value cards over discarding high cards.
 */
export const loveLetterHeuristicPolicy: ObservingAgentPolicy<LoveLetterObservation> = {
  name: "love-letter-observing-heuristic",
  choose: ({ observation, prng }) => {
    const obs = observation.observation
    const group = observation.legalActions[0]
    if (!group || group.payloads.length === 0) {
      throw new Error("No legal actions in Love Letter observation")
    }

    let best = group.payloads[0]!
    let bestScore = -Infinity

    for (const item of group.payloads) {
      const p = item.payload as PlayCardParams
      let score = 0
      if (p.card === "Princess") score -= 100
      if (p.card === "Guard" && p.target !== null && p.guess !== null) {
        const known = obs.knownCards[p.target]
        if (known === p.guess) {
          score += 80 // Guaranteed elimination using private knowledge!
        } else if (known && known !== p.guess) {
          score -= 30
        } else {
          score += 10
        }
      } else if (p.card === "Handmaid") {
        score += 18
      } else if (p.card === "Priest" && p.target !== null && !obs.knownCards[p.target]) {
        score += 14
      } else if (p.card === "Baron" && p.target !== null) {
        const remainingCard = (obs.yourHand ?? []).find((c) => c !== "Baron") ?? "Baron"
        const myVal = CARD_VALUES[remainingCard]
        const targetKnown = obs.knownCards[p.target]
        if (targetKnown) {
          score += myVal > CARD_VALUES[targetKnown] ? 70 : myVal < CARD_VALUES[targetKnown] ? -60 : 0
        } else {
          score += myVal >= 6 ? 25 : -15
        }
      } else if (p.card === "Prince" && p.target !== null) {
        const targetKnown = obs.knownCards[p.target]
        if (targetKnown === "Princess") score += 90
        else if (p.target === obs.activePlayer) score -= 5
        else score += 8
      } else if (p.card === "Countess") {
        score += 5
      } else {
        score += 9 - CARD_VALUES[p.card]
      }

      if (score > bestScore) {
        bestScore = score
        best = item
      }
    }

    return {
      choice: {
        windowId: group.windowId,
        actionId: group.actionId,
        payload: best.payload
      },
      nextPrng: prng
    }
  }
}

export const evaluateLoveLetterUtility = (
  snapshot: { readonly world: LoveLetterWorld },
  playerId: string
): number => {
  const w = snapshot.world
  if (w.roundOver) {
    if (w.winner === playerId) return 1
    if (w.winners.includes(playerId)) return 1 / w.winners.length
    return 0
  }
  if (w.eliminated.includes(playerId)) return 0
  const handVal = CARD_VALUES[w.hands[playerId]?.[0] ?? "Guard"]
  return 0.2 + (handVal / 8) * 0.4
}
