import { Schema } from "effect"
import type { DomainEventInput, Json, RuleSource } from "../core/types.js"

export type SelectionKind =
  | "enum"
  | "entity"
  | "coordinate"
  | "integer"
  | "boolean"
  | "custom"

export interface SelectionOption {
  readonly value: Json
  readonly label: string
  readonly description?: string
  readonly metadata?: Json
}

export interface SelectionStep<S> {
  readonly name: string
  readonly description: string
  readonly kind: SelectionKind
  readonly options: (
    world: S,
    playerId: string,
    partial: Readonly<Record<string, Json>>
  ) => readonly SelectionOption[]
}

export type ActionValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

export interface ActionResolution<S> {
  readonly world: S
  readonly events?: readonly DomainEventInput[]
}

export interface ActionSpec<S, P = Json> {
  readonly id: string
  readonly description: string
  readonly source?: RuleSource
  readonly paramsSchema: Schema.Codec<P, Json, never, never>
  readonly selections?: readonly SelectionStep<S>[]
  readonly isAvailable?: (world: S, playerId: string) => boolean
  readonly validate?: (world: S, playerId: string, params: P) => ActionValidation
  readonly legalPayloads?: (world: S, playerId: string) => readonly P[]
  readonly formatPayload?: (params: P) => string
  readonly apply: (world: S, playerId: string, params: P) => ActionResolution<S>
}

export type AnyActionSpec<S> = ActionSpec<S, any>

export const defineAction = <S, P>(spec: ActionSpec<S, P>): ActionSpec<S, P> => spec

export const getActionJsonCodec = <S>(action: AnyActionSpec<S>) =>
  Schema.toCodecJson(action.paramsSchema)

export interface SelectionQueryResult {
  readonly complete: boolean
  readonly invalidReason?: string
  readonly nextStep?: {
    readonly name: string
    readonly description: string
    readonly kind: SelectionKind
    readonly options: readonly SelectionOption[]
  }
  readonly partial: Readonly<Record<string, Json>>
}

const jsonEqual = (a: Json, b: Json): boolean => {
  if (a === b) return true
  if (a === null || b === null || typeof a !== typeof b) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!jsonEqual(a[i]!, b[i]!)) return false
    }
    return true
  }
  if (
    typeof a === "object" &&
    typeof b === "object" &&
    !Array.isArray(a) &&
    !Array.isArray(b)
  ) {
    const aObj = a as Readonly<Record<string, Json>>
    const bObj = b as Readonly<Record<string, Json>>
    const aKeys = Object.keys(aObj)
    const bKeys = Object.keys(bObj)
    if (aKeys.length !== bKeys.length) return false
    for (const k of aKeys) {
      if (!Object.hasOwn(bObj, k) || !jsonEqual(aObj[k]!, bObj[k]!)) return false
    }
    return true
  }
  return false
}

export const validateSelectionPath = <S>(
  action: AnyActionSpec<S>,
  world: S,
  playerId: string,
  values: Readonly<Record<string, Json>>,
  requireComplete: boolean
): ActionValidation => {
  const steps = action.selections ?? []
  const prefix: Record<string, Json> = {}

  for (const step of steps) {
    if (!Object.hasOwn(values, step.name)) {
      if (requireComplete) {
        return {
          ok: false,
          reason: `Missing required selection "${step.name}" for action "${action.id}"`
        }
      }
      return { ok: true }
    }
    const chosen = values[step.name]!
    const options = step.options(world, playerId, prefix)
    if (!options.some((opt) => jsonEqual(opt.value, chosen))) {
      return {
        ok: false,
        reason: `Selection "${step.name}" value ${JSON.stringify(chosen)} is not among current legal options`
      }
    }
    prefix[step.name] = chosen
  }

  return { ok: true }
}

export const querySelectionStep = <S>(
  action: AnyActionSpec<S>,
  world: S,
  playerId: string,
  partial: Readonly<Record<string, Json>> = {}
): SelectionQueryResult => {
  const steps = action.selections ?? []
  const prefix: Record<string, Json> = {}

  for (const step of steps) {
    const options = step.options(world, playerId, prefix)
    if (!Object.hasOwn(partial, step.name)) {
      return {
        complete: false,
        nextStep: {
          name: step.name,
          description: step.description,
          kind: step.kind,
          options
        },
        partial
      }
    }
    const chosen = partial[step.name]!
    if (!options.some((opt) => jsonEqual(opt.value, chosen))) {
      return {
        complete: false,
        invalidReason: `Selection "${step.name}" value ${JSON.stringify(chosen)} is not among current legal options`,
        partial
      }
    }
    prefix[step.name] = chosen
  }

  try {
    const decoded = Schema.decodeUnknownSync(getActionJsonCodec(action))(partial)
    if (action.validate) {
      const verdict = action.validate(world, playerId, decoded)
      if (!verdict.ok) {
        return {
          complete: false,
          invalidReason: verdict.reason,
          partial
        }
      }
    }
  } catch (error) {
    return {
      complete: false,
      invalidReason: String(error),
      partial
    }
  }

  return {
    complete: true,
    partial
  }
}

export interface DiscoveredPayload {
  readonly payload: Json
  readonly label: string
}

export interface LegalPayloadDiscovery {
  readonly payloads: readonly DiscoveredPayload[]
  readonly truncated: boolean
}

export const discoverLegalPayloads = <S>(
  action: AnyActionSpec<S>,
  world: S,
  playerId: string,
  maxResults = 256
): LegalPayloadDiscovery => {
  if (action.isAvailable && !action.isAvailable(world, playerId)) {
    return { payloads: [], truncated: false }
  }

  const jsonCodec = getActionJsonCodec(action)
  const encode = Schema.encodeSync(jsonCodec)
  const decode = Schema.decodeUnknownSync(jsonCodec)

  const formatOne = (decoded: unknown, encoded: Json): string => {
    if (action.formatPayload) {
      return action.formatPayload(decoded)
    }
    return JSON.stringify(encoded)
  }

  if (action.legalPayloads) {
    const raw = action.legalPayloads(world, playerId)
    const results: DiscoveredPayload[] = []
    let truncated = false
    for (const item of raw) {
      let encoded: Json
      try {
        encoded = encode(item) as unknown as Json
      } catch {
        continue
      }
      if (action.selections && action.selections.length > 0) {
        if (
          encoded === null ||
          typeof encoded !== "object" ||
          Array.isArray(encoded)
        ) {
          continue
        }
        const selectionVerdict = validateSelectionPath(
          action,
          world,
          playerId,
          encoded as Readonly<Record<string, Json>>,
          true
        )
        if (!selectionVerdict.ok) continue
      }
      if (action.validate) {
        const verdict = action.validate(world, playerId, item)
        if (!verdict.ok) continue
      }
      if (results.length >= maxResults) {
        truncated = true
        break
      }
      results.push({ payload: encoded, label: formatOne(item, encoded) })
    }
    return { payloads: results, truncated }
  }

  const steps = action.selections
  if (!steps || steps.length === 0) {
    // Check if empty object or null is a valid payload (e.g. parameterless actions like "stop" or "rollAgain")
    for (const candidate of [{} as Json, null as Json]) {
      try {
        const decoded = decode(candidate)
        if (!action.validate || action.validate(world, playerId, decoded).ok) {
          const encoded = encode(decoded)
          return {
            payloads: [{ payload: encoded, label: formatOne(decoded, encoded) }],
            truncated: false
          }
        }
      } catch {
        // try next candidate
      }
    }
    return { payloads: [], truncated: false }
  }

  const results: DiscoveredPayload[] = []
  let truncated = false

  const walk = (
    stepIndex: number,
    partial: Record<string, Json>,
    labels: string[]
  ): void => {
    if (truncated) return
    if (stepIndex >= steps.length) {
      try {
        const decoded = decode(partial)
        if (action.validate && !action.validate(world, playerId, decoded).ok) {
          return
        }
        if (results.length >= maxResults) {
          truncated = true
          return
        }
        const payloadSnapshot: Json = { ...partial }
        const label = action.formatPayload
          ? action.formatPayload(decoded)
          : labels.join(", ")
        results.push({ payload: payloadSnapshot, label })
      } catch {
        // invalid combination skipped
      }
      return
    }

    const step = steps[stepIndex]!
    const options = step.options(world, playerId, partial)
    for (const opt of options) {
      if (truncated) return
      partial[step.name] = opt.value
      labels.push(opt.label)
      walk(stepIndex + 1, partial, labels)
      labels.pop()
      delete partial[step.name]
    }
  }

  walk(0, {}, [])
  return { payloads: results, truncated }
}

export interface ActionManifest {
  readonly id: string
  readonly description: string
  readonly source?: RuleSource
  readonly paramsJsonSchema: Json
  readonly selections: readonly {
    readonly name: string
    readonly description: string
    readonly kind: SelectionKind
  }[]
}

export const describeAction = <S>(action: AnyActionSpec<S>): ActionManifest => {
  const doc = Schema.toJsonSchemaDocument(getActionJsonCodec(action))
  const schemaUri =
    doc.dialect === "draft-2020-12"
      ? "https://json-schema.org/draft/2020-12/schema"
      : doc.dialect
  const hasDefs =
    doc.definitions !== undefined && Object.keys(doc.definitions).length > 0
  const paramsJsonSchema = {
    $schema: schemaUri,
    ...doc.schema,
    ...(hasDefs ? { $defs: doc.definitions } : {})
  } as unknown as Json

  return {
    id: action.id,
    description: action.description,
    ...(action.source ? { source: action.source } : {}),
    paramsJsonSchema,
    selections: (action.selections ?? []).map((step) => ({
      name: step.name,
      description: step.description,
      kind: step.kind
    }))
  }
}
