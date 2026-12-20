import { Context, Effect, Layer, Ref, Schema } from "effect"
import { ChanceError } from "../core/errors.js"
import type { ChanceRecord, Json } from "../core/types.js"

// ---------------------------------------------------------------------------
// Deterministic 32-bit counter-based PRNG (SplitMix32)
// Pure 32-bit arithmetic: identical across Bun, Node, browsers, and workers.
// ---------------------------------------------------------------------------

export const PrngStateSchema = Schema.Struct({
  seed: Schema.Int,
  step: Schema.Int
})

export type PrngState = typeof PrngStateSchema["Type"]

export const createPrngState = (seed: number): PrngState => ({
  seed: (seed | 0) >>> 0,
  step: 0
})

const mix32 = (value: number): number => {
  let z = value >>> 0
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0
  return (z ^ (z >>> 16)) >>> 0
}

export const nextUint32 = (
  state: PrngState
): { readonly value: number; readonly nextState: PrngState } => {
  const nextStep = state.step + 1
  const counter = ((state.seed >>> 0) + Math.imul(nextStep >>> 0, 0x9e3779b9)) >>> 0
  return {
    value: mix32(counter),
    nextState: { seed: state.seed, step: nextStep }
  }
}

export const nextFloat = (
  state: PrngState
): { readonly value: number; readonly nextState: PrngState } => {
  const { value, nextState } = nextUint32(state)
  return {
    value: value / 0x100000000,
    nextState
  }
}

export const nextIntInRange = (
  state: PrngState,
  min: number,
  max: number
): { readonly value: number; readonly nextState: PrngState } => {
  const range = max - min + 1
  if (range <= 1) {
    return { value: min, nextState: state }
  }
  // Rejection sampling eliminates modulo bias for non-power-of-two ranges
  const limit = Math.floor(0x100000000 / range) * range
  let current = state
  while (true) {
    const drawn = nextUint32(current)
    current = drawn.nextState
    if (drawn.value < limit) {
      return {
        value: min + (drawn.value % range),
        nextState: current
      }
    }
  }
}

export const forkPrng = (state: PrngState, branchIndex: number): PrngState => {
  const combined =
    ((state.seed >>> 0) ^
      Math.imul((state.step + 1) >>> 0, 0x9e3779b9) ^
      Math.imul((branchIndex + 1) >>> 0, 0x7f4a7c15)) >>>
    0
  return {
    seed: mix32(combined),
    step: 0
  }
}

const decodePrngState = Schema.decodeUnknownSync(PrngStateSchema)

export const parsePrngState = (
  raw: Json,
  distributionId: string
): Effect.Effect<PrngState, ChanceError> =>
  Effect.try({
    try: () => decodePrngState(raw),
    catch: (error) =>
      new ChanceError({
        distributionId,
        message: `Invalid PRNG randomState in snapshot: ${String(error)}`
      })
  })

// ---------------------------------------------------------------------------
// Inspectable Probability Distributions
// ---------------------------------------------------------------------------

export interface WeightedOutcome<A> {
  readonly outcome: A
  readonly probability: number
}

export interface DistributionManifest {
  readonly id: string
  readonly kind: string
  readonly description: string
  readonly exactSupportSize: number | null
  readonly exactEnumerable: boolean
  readonly parameters: Json
}

export interface Distribution<A = Json> {
  readonly id: string
  readonly kind: string
  readonly description: string
  readonly schema: Schema.Codec<A, Json, never, never>
  readonly exactSupportSize: number | null
  readonly parameters: Json
  readonly sample: (prng: PrngState) => { readonly outcome: A; readonly nextPrng: PrngState }
  readonly sampleLive?: () => A
  readonly enumerate: (maxOutcomes?: number) => readonly WeightedOutcome<A>[] | null
}

export type AnyDistribution = Distribution<any>

const cryptoRandomUint32 = (): number => {
  const cryptoObj = (globalThis as {
    readonly crypto?: { readonly getRandomValues?: (arr: Uint32Array) => Uint32Array }
  }).crypto
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
    throw new Error(
      "Cryptographically secure Web Crypto (crypto.getRandomValues) is required for live randomness"
    )
  }
  const buf = new Uint32Array(1)
  cryptoObj.getRandomValues(buf)
  return buf[0]!
}

/**
 * Unbiased cryptographic uniform BigInt in `[0n, boundBig - 1n]` via 64-bit
 * rejection sampling (handles all safe-integer ranges including `[MIN_SAFE_INTEGER, MAX_SAFE_INTEGER]`, S1).
 */
const cryptoRandomBigBelow = (boundBig: bigint): bigint => {
  if (boundBig <= 1n) return 0n
  const range = 1n << 64n
  if (boundBig > range) {
    throw new Error(`cryptoRandomBigBelow: bound ${boundBig.toString()} exceeds 64-bit sampling range`)
  }
  const maxUnbiased = (range / boundBig) * boundBig
  while (true) {
    const hi = BigInt(cryptoRandomUint32())
    const lo = BigInt(cryptoRandomUint32())
    const r = (hi << 32n) | lo
    if (r < maxUnbiased) return r % boundBig
  }
}

const cryptoRandomBelow = (bound: number): number => {
  if (bound <= 1) return 0
  if (!Number.isSafeInteger(bound)) {
    throw new Error(`cryptoRandomBelow requires a safe integer bound, received ${String(bound)}`)
  }
  return Number(cryptoRandomBigBelow(BigInt(bound)))
}

/** 53-bit cryptographic uniform float in `[0, 1)`. */
const cryptoRandomFloat = (): number => {
  const hi = cryptoRandomUint32() >>> 5 // 27 bits
  const lo = cryptoRandomUint32() >>> 6 // 26 bits
  return (hi * 67108864 + lo) / 9007199254740992
}

export const DEFAULT_MAX_ENUMERATE = 10_000

export const describeDistribution = (dist: AnyDistribution): DistributionManifest => ({
  id: dist.id,
  kind: dist.kind,
  description: dist.description,
  exactSupportSize: dist.exactSupportSize,
  exactEnumerable: dist.exactSupportSize !== null && dist.exactSupportSize <= DEFAULT_MAX_ENUMERATE,
  parameters: dist.parameters
})

export const Distribution = {
  uniformInt(
    id: string,
    min: number,
    max: number,
    description = `Uniform integer in [${min}, ${max}]`
  ): Distribution<number> {
    if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) {
      throw new Error(`Distribution.uniformInt("${id}") requires integer min <= max`)
    }
    const supportSize = max - min + 1
    const supportBig = BigInt(max) - BigInt(min) + 1n
    const schema = Schema.Int.check(Schema.isBetween({ minimum: min, maximum: max }))

    return {
      id,
      kind: "uniformInt",
      description,
      schema: schema as unknown as Schema.Codec<number, Json, never, never>,
      exactSupportSize: supportSize,
      parameters: { min, max },
      sample: (prng) => {
        const { value, nextState } = nextIntInRange(prng, min, max)
        return { outcome: value, nextPrng: nextState }
      },
      sampleLive: () => Number(BigInt(min) + cryptoRandomBigBelow(supportBig)),
      enumerate: (maxOutcomes = DEFAULT_MAX_ENUMERATE) => {
        if (supportSize > maxOutcomes) return null
        const p = 1 / supportSize
        const items: WeightedOutcome<number>[] = []
        for (let v = min; v <= max; v++) {
          items.push({ outcome: v, probability: p })
        }
        return items
      }
    }
  },

  dice(
    id: string,
    count: number,
    sides: number,
    description = `Roll ${count}d${sides}`
  ): Distribution<readonly number[]> {
    if (!Number.isSafeInteger(count) || count <= 0) {
      throw new Error(`Distribution.dice("${id}") requires positive safe integer count`)
    }
    if (!Number.isSafeInteger(sides) || sides < 2) {
      throw new Error(`Distribution.dice("${id}") requires safe integer sides >= 2`)
    }
    const rawSupport = Math.pow(sides, count)
    const exactSupportSize = Number.isSafeInteger(rawSupport) ? rawSupport : null
    const dieSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: sides }))
    const schema = Schema.Array(dieSchema).check(
      Schema.isMinLength(count),
      Schema.isMaxLength(count)
    )

    return {
      id,
      kind: "dice",
      description,
      schema: schema as unknown as Schema.Codec<readonly number[], Json, never, never>,
      exactSupportSize,
      parameters: { count, sides },
      sample: (prng) => {
        let current = prng
        const rolls: number[] = []
        for (let i = 0; i < count; i++) {
          const drawn = nextIntInRange(current, 1, sides)
          rolls.push(drawn.value)
          current = drawn.nextState
        }
        return { outcome: rolls, nextPrng: current }
      },
      sampleLive: () => {
        const rolls: number[] = []
        for (let i = 0; i < count; i++) {
          rolls.push(1 + cryptoRandomBelow(sides))
        }
        return rolls
      },
      enumerate: (maxOutcomes = DEFAULT_MAX_ENUMERATE) => {
        if (exactSupportSize === null || exactSupportSize > maxOutcomes) return null
        const p = 1 / exactSupportSize
        const results: WeightedOutcome<readonly number[]>[] = []
        const current: number[] = new Array(count).fill(1)

        const walk = (idx: number): void => {
          if (idx === count) {
            results.push({ outcome: current.slice(), probability: p })
            return
          }
          for (let face = 1; face <= sides; face++) {
            current[idx] = face
            walk(idx + 1)
          }
        }

        walk(0)
        return results
      }
    }
  },

  bernoulli(
    id: string,
    probability: number,
    description = `Bernoulli(p=${probability})`
  ): Distribution<boolean> {
    if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
      throw new Error(`Distribution.bernoulli("${id}") requires probability in [0, 1]`)
    }
    return {
      id,
      kind: "bernoulli",
      description,
      schema: Schema.Boolean as unknown as Schema.Codec<boolean, Json, never, never>,
      exactSupportSize: 2,
      parameters: { probability },
      sample: (prng) => {
        const { value, nextState } = nextFloat(prng)
        return { outcome: value < probability, nextPrng: nextState }
      },
      sampleLive: () => cryptoRandomFloat() < probability,
      enumerate: (maxOutcomes = DEFAULT_MAX_ENUMERATE) => {
        if (maxOutcomes < 2) return null
        return [
          { outcome: true, probability },
          { outcome: false, probability: 1 - probability }
        ]
      }
    }
  },

  categorical<A extends Json>(
    id: string,
    entries: readonly { readonly value: A; readonly weight: number; readonly label?: string }[],
    schema: Schema.Codec<A, Json, never, never>,
    description = `Categorical(${entries.length} outcomes)`
  ): Distribution<A> {
    if (entries.length === 0) {
      throw new Error(`Distribution.categorical("${id}") requires at least one entry`)
    }
    let totalWeight = 0
    for (const entry of entries) {
      if (!Number.isFinite(entry.weight) || entry.weight <= 0) {
        throw new Error(`Distribution.categorical("${id}") requires positive finite weights`)
      }
      totalWeight += entry.weight
    }

    const pickByUnit = (u: number): A => {
      const target = u * totalWeight
      let cumulative = 0
      for (const entry of entries) {
        cumulative += entry.weight
        if (target < cumulative) {
          return entry.value
        }
      }
      return entries[entries.length - 1]!.value
    }

    return {
      id,
      kind: "categorical",
      description,
      schema,
      exactSupportSize: entries.length,
      parameters: {
        entries: entries.map((e) => ({
          value: e.value,
          weight: e.weight,
          ...(e.label ? { label: e.label } : {})
        }))
      },
      sample: (prng) => {
        const { value, nextState } = nextFloat(prng)
        return { outcome: pickByUnit(value), nextPrng: nextState }
      },
      sampleLive: () => pickByUnit(cryptoRandomFloat()),
      enumerate: (maxOutcomes = DEFAULT_MAX_ENUMERATE) => {
        if (entries.length > maxOutcomes) return null
        return entries.map((e) => ({
          outcome: e.value,
          probability: e.weight / totalWeight
        }))
      }
    }
  },

  product<A extends Json, B extends Json>(
    id: string,
    left: Distribution<A>,
    right: Distribution<B>,
    description = `Product(${left.id}, ${right.id})`
  ): Distribution<readonly [A, B]> {
    const exactSupportSize =
      left.exactSupportSize !== null &&
      right.exactSupportSize !== null &&
      Number.isSafeInteger(left.exactSupportSize * right.exactSupportSize)
        ? left.exactSupportSize * right.exactSupportSize
        : null

    const schema = Schema.Tuple([left.schema, right.schema])

    return {
      id,
      kind: "product",
      description,
      schema: schema as unknown as Schema.Codec<readonly [A, B], Json, never, never>,
      exactSupportSize,
      parameters: { left: left.id, right: right.id },
      sample: (prng) => {
        const l = left.sample(prng)
        const r = right.sample(l.nextPrng)
        return { outcome: [l.outcome, r.outcome] as const, nextPrng: r.nextPrng }
      },
      sampleLive: () => {
        const lo = left.sampleLive ? left.sampleLive() : left.sample(createPrngState(cryptoRandomUint32())).outcome
        const ro = right.sampleLive ? right.sampleLive() : right.sample(createPrngState(cryptoRandomUint32())).outcome
        return [lo, ro] as const
      },
      enumerate: (maxOutcomes = DEFAULT_MAX_ENUMERATE) => {
        if (exactSupportSize === null || exactSupportSize > maxOutcomes) return null
        const leftItems = left.enumerate(maxOutcomes)
        const rightItems = right.enumerate(maxOutcomes)
        if (!leftItems || !rightItems) return null
        const combined: WeightedOutcome<readonly [A, B]>[] = []
        for (const l of leftItems) {
          for (const r of rightItems) {
            combined.push({
              outcome: [l.outcome, r.outcome] as const,
              probability: l.probability * r.probability
            })
          }
        }
        return combined
      }
    }
  },

  /**
   * Uniform random permutation (unbiased Fisher-Yates shuffle) of a finite multiset of items.
   * Schema validates exact length and exact item multiset membership using canonical structural keys.
   */
  permutation<A extends Json>(
    id: string,
    items: readonly A[],
    itemSchema: Schema.Codec<A, Json, never, never>,
    description = `Uniform permutation of ${items.length} items`
  ): Distribution<readonly A[]> {
    const canonicalKey = (value: unknown): string => {
      if (value === null || typeof value !== "object") {
        return JSON.stringify(value)
      }
      if (Array.isArray(value)) {
        return `[${value.map(canonicalKey).join(",")}]`
      }
      const obj = value as Record<string, unknown>
      const keys = Object.keys(obj).sort()
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalKey(obj[k])}`).join(",")}}`
    }

    const n = items.length
    const expectedCounts = new Map<string, number>()
    for (const item of items) {
      const key = canonicalKey(item)
      expectedCounts.set(key, (expectedCounts.get(key) ?? 0) + 1)
    }

    // Compute exact distinct multiset permutation count if it fits safely
    const factorial = (k: number): bigint => {
      let acc = 1n
      for (let i = 2n; i <= BigInt(k); i++) acc *= i
      return acc
    }
    let countBig = factorial(n)
    for (const freq of expectedCounts.values()) {
      countBig /= factorial(freq)
    }
    const exactSupportSize =
      countBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(countBig) : null

    const multisetFilter = Schema.makeFilter<readonly A[]>((candidate) => {
      if (candidate.length !== n) {
        return `Expected permutation of length ${n}, got ${candidate.length}`
      }
      const seen = new Map<string, number>()
      for (const item of candidate) {
        const key = canonicalKey(item)
        seen.set(key, (seen.get(key) ?? 0) + 1)
      }
      if (seen.size !== expectedCounts.size) {
        return `Candidate elements do not match expected multiset`
      }
      for (const [k, v] of expectedCounts) {
        if (seen.get(k) !== v) {
          return `Element ${k} count mismatch: expected ${v}, got ${seen.get(k) ?? 0}`
        }
      }
      return true
    })

    const schema = Schema.Array(itemSchema).check(
      Schema.isMinLength(n),
      Schema.isMaxLength(n),
      multisetFilter
    )

    const shuffleWithPrng = (
      prng: PrngState
    ): { readonly outcome: readonly A[]; readonly nextPrng: PrngState } => {
      const arr = items.slice()
      let current = prng
      for (let i = arr.length - 1; i > 0; i--) {
        const drawn = nextIntInRange(current, 0, i)
        current = drawn.nextState
        const tmp = arr[i]!
        arr[i] = arr[drawn.value]!
        arr[drawn.value] = tmp
      }
      return { outcome: arr, nextPrng: current }
    }

    return {
      id,
      kind: "permutation",
      description,
      schema: schema as unknown as Schema.Codec<readonly A[], Json, never, never>,
      exactSupportSize,
      parameters: { length: n },
      sample: shuffleWithPrng,
      sampleLive: () => {
        const arr = items.slice()
        for (let i = arr.length - 1; i > 0; i--) {
          const j = cryptoRandomBelow(i + 1)
          const tmp = arr[i]!
          arr[i] = arr[j]!
          arr[j] = tmp
        }
        return arr
      },
      enumerate: (maxOutcomes = DEFAULT_MAX_ENUMERATE) => {
        if (exactSupportSize === null || exactSupportSize > maxOutcomes) return null
        if (n === 0) return [{ outcome: [], probability: 1 }]

        const uniqueEntries: { readonly key: string; readonly value: A; count: number }[] = []
        const byKey = new Map<string, { readonly key: string; readonly value: A; count: number }>()
        for (const item of items) {
          const key = canonicalKey(item)
          const existing = byKey.get(key)
          if (existing) {
            existing.count++
          } else {
            const entry = { key, value: item, count: 1 }
            byKey.set(key, entry)
            uniqueEntries.push(entry)
          }
        }

        const p = 1 / exactSupportSize
        const results: WeightedOutcome<readonly A[]>[] = []
        const current: A[] = []

        const walk = (): void => {
          if (current.length === n) {
            results.push({ outcome: current.slice(), probability: p })
            return
          }
          for (const entry of uniqueEntries) {
            if (entry.count === 0) continue
            entry.count--
            current.push(entry.value)
            walk()
            current.pop()
            entry.count++
          }
        }

        walk()
        return results
      }
    }
  }
} as const

// ---------------------------------------------------------------------------
// ChanceService (Effect v4 Context.Service + replaceable Layers)
// ---------------------------------------------------------------------------

export interface ChanceSampleResult<A> {
  readonly outcome: A
  readonly nextRandomState: Json
  readonly record: ChanceRecord
}

export class ChanceService extends Context.Service<
  ChanceService,
  {
    readonly sample: <A>(
      distribution: Distribution<A>,
      randomState: Json,
      instructionId: string
    ) => Effect.Effect<ChanceSampleResult<A>, ChanceError>
  }
>()("ludic/probability/ChanceService") {
  /**
   * Deterministic PRNG driven purely by `snapshot.randomState`.
   * Resuming from a serialized snapshot produces the exact same subsequent outcomes.
   */
  static readonly seeded = Layer.succeed(
    ChanceService,
    ChanceService.of({
      sample: <A>(
        distribution: Distribution<A>,
        randomState: Json,
        instructionId: string
      ) =>
        Effect.gen(function* () {
          const prng = yield* parsePrngState(randomState, distribution.id)
          const { outcome, nextPrng } = distribution.sample(prng)
          const encodedOutcome = yield* Effect.try({
            try: () => Schema.encodeSync(distribution.schema)(outcome),
            catch: (error) =>
              new ChanceError({
                distributionId: distribution.id,
                message: `Failed to encode sampled outcome: ${String(error)}`
              })
          })
          const nextRandomState = nextPrng as unknown as Json
          return {
            outcome,
            nextRandomState,
            record: {
              instructionId,
              distributionId: distribution.id,
              outcome: encodedOutcome,
              nextRandomState
            }
          }
        })
    })
  )

  /**
   * Cryptographically secure live randomness (`crypto.getRandomValues`) while still recording
   * exact outcomes so any live game can be replayed deterministically via `ChanceService.replay`.
   */
  static readonly live = Layer.succeed(
    ChanceService,
    ChanceService.of({
      sample: <A>(
        distribution: Distribution<A>,
        randomState: Json,
        instructionId: string
      ) =>
        Effect.gen(function* () {
          const outcome = distribution.sampleLive
            ? distribution.sampleLive()
            : distribution.sample(
                createPrngState(cryptoRandomUint32())
              ).outcome
          const encodedOutcome = yield* Effect.try({
            try: () => Schema.encodeSync(distribution.schema)(outcome),
            catch: (error) =>
              new ChanceError({
                distributionId: distribution.id,
                message: `Failed to encode live outcome: ${String(error)}`
              })
          })
          return {
            outcome,
            nextRandomState: randomState,
            record: {
              instructionId,
              distributionId: distribution.id,
              outcome: encodedOutcome,
              nextRandomState: randomState
            }
          }
        })
    })
  )

  /**
   * Fixed sequence of outcomes for deterministic unit and conformance tests.
   * Each outcome is validated against the distribution's Effect Schema.
   * The cursor is stored in `snapshot.randomState` so failed transitions and
   * snapshot restores roll back cleanly.
   */
  static readonly fixed = (outcomes: readonly Json[]) =>
    Layer.succeed(
      ChanceService,
      ChanceService.of({
        sample: <A>(
          distribution: Distribution<A>,
          randomState: Json,
          instructionId: string
        ) =>
          Effect.gen(function* () {
            const index =
              randomState !== null &&
              typeof randomState === "object" &&
              !Array.isArray(randomState) &&
              typeof (randomState as Record<string, unknown>).fixedCursor === "number" &&
              Number.isInteger((randomState as Record<string, unknown>).fixedCursor) &&
              ((randomState as Record<string, unknown>).fixedCursor as number) >= 0
                ? ((randomState as Record<string, unknown>).fixedCursor as number)
                : 0
            if (index >= outcomes.length) {
              return yield* new ChanceError({
                distributionId: distribution.id,
                message: `Fixed chance outcomes exhausted at index ${index} (instruction "${instructionId}")`
              })
            }
            const raw = outcomes[index]!
            const decoded = yield* Effect.try({
              try: () => Schema.decodeUnknownSync(distribution.schema)(raw),
              catch: (error) =>
                new ChanceError({
                  distributionId: distribution.id,
                  message: `Fixed chance outcome at index ${index} failed schema validation: ${String(error)}`
                })
            })
            const encodedOutcome = yield* Effect.try({
              try: () => Schema.encodeSync(distribution.schema)(decoded),
              catch: (error) =>
                new ChanceError({
                  distributionId: distribution.id,
                  message: `Failed to encode fixed outcome: ${String(error)}`
                })
            })
            const nextRandomState: Json = { fixedCursor: index + 1 }
            return {
              outcome: decoded,
              nextRandomState,
              record: {
                instructionId,
                distributionId: distribution.id,
                outcome: encodedOutcome,
                nextRandomState
              }
            }
          })
      })
    )

  /**
   * Strict replay provider that verifies instructionId, distributionId, and outcome schema
   * against a recorded sequence of ChanceRecords, restoring each recorded post-draw randomState.
   */
  static readonly replay = (records: readonly ChanceRecord[]) =>
    Layer.effect(
      ChanceService,
      Effect.gen(function* () {
        const cursorRef = yield* Ref.make(0)
        return ChanceService.of({
          sample: <A>(
            distribution: Distribution<A>,
            _randomState: Json,
            instructionId: string
          ) =>
            Effect.gen(function* () {
              const index = yield* Ref.getAndUpdate(cursorRef, (n) => n + 1)
              const rec = records[index]
              if (!rec) {
                return yield* new ChanceError({
                  distributionId: distribution.id,
                  message: `Replay chance log exhausted at index ${index} (expected instruction "${instructionId}")`
                })
              }
              if (rec.instructionId !== instructionId || rec.distributionId !== distribution.id) {
                return yield* new ChanceError({
                  distributionId: distribution.id,
                  message: `Replay chance mismatch at index ${index}: expected (${instructionId}, ${distribution.id}) but log had (${rec.instructionId}, ${rec.distributionId})`
                })
              }
              const decoded = yield* Effect.try({
                try: () => Schema.decodeUnknownSync(distribution.schema)(rec.outcome),
                catch: (error) =>
                  new ChanceError({
                    distributionId: distribution.id,
                    message: `Replay chance outcome at index ${index} failed schema validation: ${String(error)}`
                  })
              })
              return {
                outcome: decoded,
                nextRandomState: rec.nextRandomState,
                record: rec
              }
            })
        })
      })
    )
}

// ---------------------------------------------------------------------------
// Dynamic / Mid-Resolution Recorded Chance Sampler
// ---------------------------------------------------------------------------

/**
 * State-dependent, recorded randomness sampler passed to `TransitionSpec.apply`
 * and optionally into `resolveTriggerQueue`. Every draw delegates to `ChanceService`
 * (`seeded`, `live`, `fixed`, or `replay`), advances `randomState`, and emits a
 * replay-verified `ChanceRecord`.
 */
export interface DynamicChanceSampler {
  /** Sample from any explicit `Distribution<A>`, advancing `randomState` and recording a `ChanceRecord`. */
  readonly sample: <A>(
    distribution: Distribution<A>,
    label?: string
  ) => Effect.Effect<A, ChanceError>
  /** Sample a uniform integer in `[min, max]` inclusive. When `min === max`, returns `min` without drawing. */
  readonly int: (
    min: number,
    max: number,
    label?: string
  ) => Effect.Effect<number, ChanceError>
  /** Sample a uniform element from a non-empty array. Fails with `ChanceError` if empty. */
  readonly pick: <T>(
    items: readonly T[],
    label?: string
  ) => Effect.Effect<T, ChanceError>
  /** Deterministically Fisher-Yates shuffle `items` into a new array using recorded integer draws. */
  readonly shuffle: <T>(
    items: readonly T[],
    label?: string
  ) => Effect.Effect<readonly T[], ChanceError>
  /** Sample a Bernoulli trial with probability `p` in `[0, 1]`. */
  readonly chance: (
    probability: number,
    label?: string
  ) => Effect.Effect<boolean, ChanceError>
}

export interface DynamicChanceSession {
  readonly sampler: DynamicChanceSampler
  readonly getRandomState: () => Json
  readonly getRecords: () => readonly ChanceRecord[]
}

/**
 * Creates a scoped `DynamicChanceSampler` backed by `ChanceService` for a single
 * instruction execution (e.g. a `Flow.transition` running `resolveTriggerQueue`).
 * Mutates only local session state; callers commit `getRandomState()` and `getRecords()`
 * atomically once the transition succeeds.
 */
export const createDynamicChanceSampler = (
  chanceService: Context.Service.Shape<typeof ChanceService>,
  initialRandomState: Json,
  baseInstructionId: string
): DynamicChanceSession => {
  let currentRandomState: Json = initialRandomState
  let drawIndex = 0
  const records: ChanceRecord[] = []

  const sample = <A>(
    distribution: Distribution<A>,
    label?: string
  ): Effect.Effect<A, ChanceError> =>
    Effect.gen(function* () {
      const idx = drawIndex
      const drawInstructionId =
        label !== undefined && label.length > 0
          ? `${baseInstructionId}#${idx}:${label}`
          : `${baseInstructionId}#${idx}`
      const sampled = yield* chanceService.sample(
        distribution,
        currentRandomState,
        drawInstructionId
      )
      drawIndex += 1
      currentRandomState = sampled.nextRandomState
      records.push(sampled.record)
      return sampled.outcome
    })

  const int = (
    min: number,
    max: number,
    label?: string
  ): Effect.Effect<number, ChanceError> => {
    if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) {
      return Effect.fail(
        new ChanceError({
          distributionId: label ? `dynamic:int:${label}` : "dynamic:int",
          message: `DynamicChanceSampler.int requires integer min <= max, received [${String(min)}, ${String(max)}]`
        })
      )
    }
    if (min === max) {
      return Effect.succeed(min)
    }
    const distId = label ? `dynamic:int:${label}[${min}..${max}]` : `dynamic:int[${min}..${max}]`
    return sample(Distribution.uniformInt(distId, min, max), label)
  }

  const pick = <T>(
    items: readonly T[],
    label?: string
  ): Effect.Effect<T, ChanceError> => {
    if (items.length === 0) {
      return Effect.fail(
        new ChanceError({
          distributionId: label ? `dynamic:pick:${label}` : "dynamic:pick",
          message: "DynamicChanceSampler.pick requires a non-empty array"
        })
      )
    }
    if (items.length === 1) {
      return Effect.succeed(items[0]!)
    }
    return Effect.map(int(0, items.length - 1, label), (idx) => items[idx]!)
  }

  const shuffle = <T>(
    items: readonly T[],
    label?: string
  ): Effect.Effect<readonly T[], ChanceError> =>
    Effect.gen(function* () {
      const copy = [...items]
      for (let i = copy.length - 1; i > 0; i--) {
        const stepLabel = label ? `${label}[${i}]` : `shuffle[${i}]`
        const j = yield* int(0, i, stepLabel)
        if (j !== i) {
          const tmp = copy[i]!
          copy[i] = copy[j]!
          copy[j] = tmp
        }
      }
      return copy
    })

  const chance = (
    probability: number,
    label?: string
  ): Effect.Effect<boolean, ChanceError> => {
    if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
      return Effect.fail(
        new ChanceError({
          distributionId: label ? `dynamic:chance:${label}` : "dynamic:chance",
          message: `DynamicChanceSampler.chance requires probability in [0, 1], received ${String(probability)}`
        })
      )
    }
    if (probability === 0) return Effect.succeed(false)
    if (probability === 1) return Effect.succeed(true)
    const distId = label ? `dynamic:bernoulli:${label}` : `dynamic:bernoulli(${probability})`
    return sample(Distribution.bernoulli(distId, probability), label)
  }

  return {
    sampler: { sample, int, pick, shuffle, chance },
    getRandomState: () => currentRandomState,
    getRecords: () => records
  }
}
