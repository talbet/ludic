import { Effect, Match, Schema } from "effect"
import {
  inspectGame,
  type GameDefinition,
  type GameManifest
} from "../core/definition.js"
import { InvalidFlowProgramError } from "../core/errors.js"
import {
  cloneStrictJson,
  RevisionPolicySchema,
  RuleSourceSchema,
  WindowModeSchema,
  WindowVisibilitySchema,
  type Json,
  type Viewer
} from "../core/types.js"
import { FlowProgramSchema, type FlowProgram } from "../flow/index.js"

// ---------------------------------------------------------------------------
// Stable Versioned Game IR (Manifesto §14 Stage 7, §16)
// ---------------------------------------------------------------------------

export const GAME_IR_SCHEMA_VERSION = "1.0.0" as const

export const GameCapabilitiesSchema = Schema.Struct({
  hasHiddenState: Schema.Boolean,
  hasChance: Schema.Boolean,
  hasSimultaneousDecisions: Schema.Boolean,
  hasRaceDecisions: Schema.Boolean,
  hasDeadlines: Schema.Boolean,
  hasInterrupts: Schema.Boolean,
  hasParallelFlows: Schema.Boolean,
  hasNestedSimulations: Schema.Boolean,
  hasVirtualClock: Schema.Boolean,
  hasTriggers: Schema.Boolean,
  hasCustomMerges: Schema.Boolean,
  hasProgressiveSelections: Schema.Boolean
})

export type GameCapabilities = typeof GameCapabilitiesSchema["Type"]

export const GameIRDecisionSchema = Schema.Struct({
  id: Schema.String,
  description: Schema.String,
  actions: Schema.Array(Schema.String),
  mode: WindowModeSchema,
  visibility: WindowVisibilitySchema,
  revisionPolicy: RevisionPolicySchema,
  completionKind: Schema.Literals(["All", "Quorum", "FirstValid", "DeadlineOnly"]),
  hasDeadline: Schema.Boolean,
  timeoutPolicyKind: Schema.Literals(["Pass", "DefaultAction"]),
  hasJointResolver: Schema.Boolean,
  source: Schema.optionalKey(RuleSourceSchema)
})

export type GameIRDecision = typeof GameIRDecisionSchema["Type"]

export const GameIRActionSchema = Schema.Struct({
  id: Schema.String,
  description: Schema.String,
  paramsJsonSchema: Schema.Json,
  selections: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.String,
      kind: Schema.String
    })
  ),
  source: Schema.optionalKey(RuleSourceSchema)
})

export const GameIRRuleRefSchema = Schema.Struct({
  kind: Schema.String,
  id: Schema.String,
  description: Schema.String,
  source: RuleSourceSchema
})

export const GameIRDependencyNodeSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["producer", "handler", "replacement", "trigger", "event"]),
  label: Schema.String,
  description: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(RuleSourceSchema)
})

export const GameIRDependencyEdgeSchema = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  relation: Schema.Literals(["emits", "triggers", "replaces", "handles"])
})

export const GameIRDependencyCycleSchema = Schema.Struct({
  nodes: Schema.Array(Schema.String)
})

export const GameIRSynergyHypothesisSchema = Schema.Struct({
  producerId: Schema.String,
  viaEvent: Schema.String,
  consumerId: Schema.String,
  consumerKind: Schema.Literals(["trigger", "replacement", "handler"]),
  resultingEvents: Schema.Array(Schema.String)
})

export const GameIRDependencyGraphSchema = Schema.Struct({
  nodes: Schema.Array(GameIRDependencyNodeSchema),
  edges: Schema.Array(GameIRDependencyEdgeSchema),
  cycles: Schema.Array(GameIRDependencyCycleSchema),
  synergies: Schema.Array(GameIRSynergyHypothesisSchema)
})

export const GameIRSchema = Schema.Struct({
  irVersion: Schema.Literal(GAME_IR_SCHEMA_VERSION),
  gameId: Schema.String,
  gameVersion: Schema.String,
  description: Schema.String,
  hasHiddenInformation: Schema.Boolean,
  capabilities: GameCapabilitiesSchema,
  worldJsonSchema: Schema.NullOr(Schema.Json),
  flow: FlowProgramSchema,
  actions: Schema.Array(GameIRActionSchema),
  decisions: Schema.Array(GameIRDecisionSchema),
  predicates: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      description: Schema.String,
      source: Schema.optionalKey(RuleSourceSchema)
    })
  ),
  transitions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      description: Schema.String,
      source: Schema.optionalKey(RuleSourceSchema)
    })
  ),
  distributions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      description: Schema.String,
      exactSupportSize: Schema.NullOr(Schema.Int)
    })
  ),
  chanceHandlers: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      description: Schema.String,
      source: Schema.optionalKey(RuleSourceSchema)
    })
  ),
  simulations: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      description: Schema.String,
      childGameId: Schema.String,
      childGameVersion: Schema.String,
      source: Schema.optionalKey(RuleSourceSchema)
    })
  ),
  merges: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      description: Schema.String,
      source: Schema.optionalKey(RuleSourceSchema)
    })
  ),
  dependencyGraph: GameIRDependencyGraphSchema,
  rules: Schema.Array(GameIRRuleRefSchema)
})

export type GameIR = typeof GameIRSchema["Type"]

const extractWorldJsonSchema = <S>(
  game: GameDefinition<S, any>
): Json | null => {
  try {
    const doc = Schema.toJsonSchemaDocument(Schema.toCodecJson(game.worldSchema))
    const schemaUri =
      doc.dialect === "draft-2020-12"
        ? "https://json-schema.org/draft/2020-12/schema"
        : doc.dialect
    const hasDefs =
      doc.definitions !== undefined && Object.keys(doc.definitions).length > 0
    return cloneStrictJson({
      $schema: schemaUri,
      ...doc.schema,
      ...(hasDefs ? { $defs: doc.definitions } : {})
    })
  } catch {
    return null
  }
}

const inferCapabilities = <S, Obs>(
  game: GameDefinition<S, Obs>,
  manifest: GameManifest
): GameCapabilities => {
  const instrs = Object.values(game.program.instructions)
  const decisionList = Object.values(game.decisions)
  return {
    hasHiddenState: manifest.hasHiddenInformation,
    hasChance:
      instrs.some((i) => i._tag === "Chance") || manifest.distributions.length > 0,
    hasSimultaneousDecisions: decisionList.some((d) => d.mode === "simultaneous"),
    hasRaceDecisions: decisionList.some((d) => d.mode === "race"),
    hasDeadlines: decisionList.some((d) => d.deadlineAtMs !== undefined),
    hasInterrupts: instrs.some((i) => i._tag === "Interrupt"),
    hasParallelFlows: instrs.some((i) => i._tag === "Parallel"),
    hasNestedSimulations:
      instrs.some((i) => i._tag === "Simulate") || manifest.simulations.length > 0,
    hasVirtualClock: instrs.some((i) => i._tag === "Tick"),
    hasTriggers:
      game.triggers.length > 0 ||
      game.replacements.length > 0 ||
      game.eventHandlers.length > 0,
    hasCustomMerges: manifest.merges.length > 0,
    hasProgressiveSelections: manifest.actions.some((a) => a.selections.length > 0)
  }
}

/**
 * Extracts a stable, versioned, JSON-serializable `GameIR` from any `GameDefinition`.
 */
export const extractGameIR = <S, Obs>(
  game: GameDefinition<S, Obs>
): GameIR => {
  const manifest = inspectGame(game)
  const capabilities = inferCapabilities(game, manifest)

  const decisions: GameIRDecision[] = Object.values(game.decisions).map((d) => ({
    id: d.id,
    description: d.description,
    actions: [...d.actions],
    mode: d.mode ?? "single",
    visibility: d.visibility ?? "public",
    revisionPolicy: d.revisionPolicy ?? "locked",
    completionKind: d.completion?._tag ?? (d.mode === "simultaneous" ? "All" : "FirstValid"),
    hasDeadline: d.deadlineAtMs !== undefined,
    timeoutPolicyKind: d.timeoutPolicy?._tag ?? "Pass",
    hasJointResolver: d.resolveJoint !== undefined,
    ...(d.source ? { source: d.source } : {})
  }))

  const raw: GameIR = {
    irVersion: GAME_IR_SCHEMA_VERSION,
    gameId: manifest.id,
    gameVersion: manifest.version,
    description: manifest.description,
    hasHiddenInformation: manifest.hasHiddenInformation,
    capabilities,
    worldJsonSchema: extractWorldJsonSchema(game),
    flow: cloneStrictJson(manifest.flow as unknown as Json) as unknown as FlowProgram,
    actions: manifest.actions.map((a) => ({
      id: a.id,
      description: a.description,
      paramsJsonSchema: cloneStrictJson(a.paramsJsonSchema),
      selections: a.selections.map((s) => ({
        name: s.name,
        description: s.description,
        kind: s.kind
      })),
      ...(a.source ? { source: a.source } : {})
    })),
    decisions,
    predicates: manifest.predicates.map((p) => ({
      id: p.id,
      description: p.description,
      ...(p.source ? { source: p.source } : {})
    })),
    transitions: manifest.transitions.map((t) => ({
      id: t.id,
      description: t.description,
      ...(t.source ? { source: t.source } : {})
    })),
    distributions: manifest.distributions.map((d) => ({
      id: d.id,
      kind: d.kind,
      description: d.description,
      exactSupportSize: d.exactSupportSize
    })),
    chanceHandlers: Object.values(game.chanceHandlers).map((h) => ({
      id: h.id,
      description: h.description,
      ...(h.source ? { source: h.source } : {})
    })),
    simulations: manifest.simulations.map((s) => ({
      id: s.id,
      description: s.description,
      childGameId: s.childGameId,
      childGameVersion: s.childGameVersion,
      ...(s.source ? { source: s.source } : {})
    })),
    merges: manifest.merges.map((m) => ({
      id: m.id,
      description: m.description,
      ...(m.source ? { source: m.source } : {})
    })),
    dependencyGraph: cloneStrictJson(
      manifest.dependencyGraph as unknown as Json
    ) as unknown as typeof GameIRDependencyGraphSchema["Type"],
    rules: manifest.rules.map((r) => ({
      kind: r.kind,
      id: r.id,
      description: r.description,
      source: r.source
    }))
  }

  return cloneStrictJson(raw as unknown as Json) as unknown as GameIR
}

/**
 * Validates and decodes a serialized `GameIR` JSON string or object.
 */
export const decodeGameIR = (
  input: string | Json
): Effect.Effect<GameIR, InvalidFlowProgramError> =>
  Effect.try({
    try: () => {
      const parsed: unknown =
        typeof input === "string" ? JSON.parse(input) : cloneStrictJson(input)
      const decoded = Schema.decodeUnknownSync(GameIRSchema)(parsed)
      const instrs = decoded.flow.instructions
      if (!Object.hasOwn(instrs, decoded.flow.entryId)) {
        throw new Error(
          `GameIR flow entryId "${decoded.flow.entryId}" does not exist in flow.instructions`
        )
      }

      const collectUniqueIds = (
        kind: string,
        items: readonly { readonly id: string }[]
      ): Set<string> => {
        const ids = new Set<string>()
        for (const item of items) {
          if (item.id.trim().length === 0) {
            throw new Error(`GameIR ${kind} contains an empty ID`)
          }
          if (ids.has(item.id)) {
            throw new Error(`GameIR ${kind} contains duplicate ID "${item.id}"`)
          }
          ids.add(item.id)
        }
        return ids
      }

      const actionIds = collectUniqueIds("actions", decoded.actions)
      collectUniqueIds("decisions", decoded.decisions)
      const decisionMap = new Map(decoded.decisions.map((d) => [d.id, d] as const))
      const predicateIds = collectUniqueIds("predicates", decoded.predicates)
      const transitionIds = collectUniqueIds("transitions", decoded.transitions)
      const distributionIds = collectUniqueIds("distributions", decoded.distributions)
      const chanceHandlerIds = collectUniqueIds("chanceHandlers", decoded.chanceHandlers)
      const simulationIds = collectUniqueIds("simulations", decoded.simulations)
      const mergeIds = collectUniqueIds("merges", decoded.merges)

      const depNodeIds = collectUniqueIds("dependencyGraph.nodes", decoded.dependencyGraph.nodes)
      for (const edge of decoded.dependencyGraph.edges) {
        if (!depNodeIds.has(edge.from)) {
          throw new Error(
            `GameIR dependencyGraph edge references unknown source node "${edge.from}"`
          )
        }
        if (!depNodeIds.has(edge.to)) {
          throw new Error(
            `GameIR dependencyGraph edge references unknown target node "${edge.to}"`
          )
        }
      }
      for (const cycle of decoded.dependencyGraph.cycles) {
        for (const nodeId of cycle.nodes) {
          if (!depNodeIds.has(nodeId)) {
            throw new Error(
              `GameIR dependencyGraph cycle references unknown node "${nodeId}"`
            )
          }
        }
      }

      for (const dec of decoded.decisions) {
        for (const actionId of dec.actions) {
          if (!actionIds.has(actionId)) {
            throw new Error(
              `GameIR decision "${dec.id}" references unknown action "${actionId}"`
            )
          }
        }
      }

      const assertRef = (ownerId: string, refId: string): void => {
        if (!Object.hasOwn(instrs, refId)) {
          throw new Error(
            `GameIR instruction "${ownerId}" references unknown target "${refId}"`
          )
        }
      }
      const getChildren = (instr: (typeof instrs)[string]): readonly string[] => {
        switch (instr._tag) {
          case "Sequence":
            return instr.children
          case "Branch":
            return instr.no !== null ? [instr.yes, instr.no] : [instr.yes]
          case "Until":
          case "Repeat":
            return [instr.body]
          case "Interrupt":
            return instr.onCancel !== null ? [instr.body, instr.onCancel] : [instr.body]
          case "Parallel":
            return instr.branches.map((b) => b.entryId)
          default:
            return []
        }
      }

      for (const [key, instr] of Object.entries(instrs)) {
        if (instr.id !== key) {
          throw new Error(
            `GameIR instruction key "${key}" does not match instr.id "${instr.id}"`
          )
        }
        for (const childId of getChildren(instr)) {
          assertRef(key, childId)
        }
        switch (instr._tag) {
          case "Branch":
            if (!predicateIds.has(instr.predicateId)) {
              throw new Error(
                `GameIR Branch "${key}" references unknown predicate "${instr.predicateId}"`
              )
            }
            break
          case "Until":
            if (!predicateIds.has(instr.predicateId)) {
              throw new Error(
                `GameIR Until "${key}" references unknown predicate "${instr.predicateId}"`
              )
            }
            break
          case "Decision": {
            const spec = decisionMap.get(instr.specId)
            if (!spec) {
              throw new Error(
                `GameIR Decision "${key}" references unknown decision spec "${instr.specId}"`
              )
            }
            if (instr.expectedMode !== undefined && spec.mode !== instr.expectedMode) {
              throw new Error(
                `GameIR Decision "${key}" expects mode "${instr.expectedMode}" but spec "${instr.specId}" has mode "${spec.mode}"`
              )
            }
            break
          }
          case "Chance":
            if (!distributionIds.has(instr.distributionId)) {
              throw new Error(
                `GameIR Chance "${key}" references unknown distribution "${instr.distributionId}"`
              )
            }
            if (!chanceHandlerIds.has(instr.handlerId)) {
              throw new Error(
                `GameIR Chance "${key}" references unknown chance handler "${instr.handlerId}"`
              )
            }
            break
          case "Transition":
            if (!transitionIds.has(instr.transitionId)) {
              throw new Error(
                `GameIR Transition "${key}" references unknown transition "${instr.transitionId}"`
              )
            }
            break
          case "Simulate":
            if (!simulationIds.has(instr.simulationId)) {
              throw new Error(
                `GameIR Simulate "${key}" references unknown simulation "${instr.simulationId}"`
              )
            }
            break
          case "Interrupt":
            if (!decisionMap.has(instr.specId)) {
              throw new Error(
                `GameIR Interrupt "${key}" references unknown decision spec "${instr.specId}"`
              )
            }
            if (!predicateIds.has(instr.cancelledPredicateId)) {
              throw new Error(
                `GameIR Interrupt "${key}" references unknown cancelledPredicateId "${instr.cancelledPredicateId}"`
              )
            }
            if (instr.predicateId !== null && !predicateIds.has(instr.predicateId)) {
              throw new Error(
                `GameIR Interrupt "${key}" references unknown predicate "${instr.predicateId}"`
              )
            }
            break
          case "Parallel": {
            if (!mergeIds.has(instr.mergeId)) {
              throw new Error(
                `GameIR Parallel "${key}" references unknown merge "${instr.mergeId}"`
              )
            }
            const seenBranches = new Set<string>()
            for (const b of instr.branches) {
              if (b.branchId.trim().length === 0 || seenBranches.has(b.branchId)) {
                throw new Error(
                  `GameIR Parallel "${key}" has invalid or duplicate branchId "${b.branchId}"`
                )
              }
              seenBranches.add(b.branchId)
            }
            break
          }
          default:
            break
        }
      }

      // Reject structural cycles in the flow instruction graph
      const color = new Map<string, 1 | 2>()
      const checkAcyclic = (nodeId: string): void => {
        const state = color.get(nodeId)
        if (state === 1) {
          throw new Error(`GameIR flow graph contains a structural cycle at "${nodeId}"`)
        }
        if (state === 2) return
        color.set(nodeId, 1)
        const instr = instrs[nodeId]!
        for (const childId of getChildren(instr)) {
          checkAcyclic(childId)
        }
        color.set(nodeId, 2)
      }
      for (const nodeId of Object.keys(instrs)) {
        if (!color.has(nodeId)) {
          checkAcyclic(nodeId)
        }
      }

      return cloneStrictJson(decoded as unknown as Json) as unknown as GameIR
    },
    catch: (error) =>
      new InvalidFlowProgramError({
        message: `GameIR validation failed: ${String(error)}`
      })
  })

// ---------------------------------------------------------------------------
// Compact LLM DSL Projection (Playing Agents & Rule Audits)
// ---------------------------------------------------------------------------

export interface ProjectDslOptions {
  /** Viewer perspective; when set to non-Privileged, omits privileged-only internal hints. */
  readonly viewer?: Viewer
  /** Include rulebook `@doc:section` citations on actions/decisions/transitions. Default: true. */
  readonly includeRuleCitations?: boolean
}

const formatSourceCitation = (
  source?: { readonly document: string; readonly section?: string; readonly page?: number }
): string => {
  if (!source) return ""
  const parts = [source.document]
  if (source.section) parts.push(source.section)
  if (source.page !== undefined) parts.push(`p.${source.page}`)
  return ` [@${parts.join(":")}]`
}

const summarizeParamsSchema = (schema: Json): string => {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    return "any"
  }
  const obj = schema as Record<string, Json>
  const props = obj["properties"]
  if (props === null || typeof props !== "object" || Array.isArray(props)) {
    return ""
  }
  const required = new Set<string>(
    Array.isArray(obj["required"])
      ? obj["required"].filter((v): v is string => typeof v === "string")
      : []
  )
  const fields: string[] = []
  for (const [key, fieldSchema] of Object.entries(props)) {
    let typeLabel = "json"
    if (fieldSchema && typeof fieldSchema === "object" && !Array.isArray(fieldSchema)) {
      const fs = fieldSchema as Record<string, Json>
      if (Array.isArray(fs["enum"])) {
        typeLabel = fs["enum"].map((v) => JSON.stringify(v)).join("|")
      } else if (typeof fs["type"] === "string") {
        typeLabel = fs["type"]
      } else if (Array.isArray(fs["anyOf"])) {
        typeLabel = "union"
      }
    }
    const opt = required.has(key) ? "" : "?"
    fields.push(`${key}${opt}:${typeLabel}`)
  }
  return fields.join(", ")
}

const renderCompactFlow = (
  ir: GameIR,
  hidePrivilegedTicks: boolean
): readonly string[] => {
  const program = ir.flow
  const privateDecisionIds = new Set(
    ir.decisions.filter((d) => d.visibility === "private").map((d) => d.id)
  )
  const lines: string[] = []
  const visited = new Set<string>()

  const visit = (id: string, depth: number, inPrivateContext: boolean): void => {
    const pad = "  ".repeat(depth)
    const instr = program.instructions[id]
    if (!instr) {
      lines.push(`${pad}!missing(${id})`)
      return
    }
    if (visited.has(id)) {
      lines.push(`${pad}ref(${id})`)
      return
    }
    visited.add(id)

    Match.value(instr).pipe(
      Match.tagsExhaustive({
        Sequence: (i) => {
          lines.push(`${pad}seq ${i.id}:`)
          for (const childId of i.children) visit(childId, depth + 1, inPrivateContext)
        },
        Branch: (i) => {
          lines.push(`${pad}if ${i.predicateId}:`)
          visit(i.yes, depth + 1, inPrivateContext)
          if (i.no !== null) {
            lines.push(`${pad}else:`)
            visit(i.no, depth + 1, inPrivateContext)
          }
        },
        Until: (i) => {
          lines.push(`${pad}until ${i.predicateId} (max=${i.maxIterations}):`)
          visit(i.body, depth + 1, inPrivateContext)
        },
        Repeat: (i) => {
          lines.push(`${pad}repeat ${i.count}x:`)
          visit(i.body, depth + 1, inPrivateContext)
        },
        Decision: (i) => {
          const kw =
            i.expectedMode === "simultaneous"
              ? "simultaneous"
              : i.expectedMode === "race"
                ? "race"
                : "decide"
          lines.push(`${pad}${kw} ${i.specId}`)
        },
        Chance: (i) => {
          lines.push(`${pad}chance ${i.distributionId} -> ${i.handlerId}`)
        },
        Transition: (i) => {
          lines.push(`${pad}do ${i.transitionId}`)
        },
        Simulate: (i) => {
          lines.push(`${pad}simulate ${i.simulationId}`)
        },
        Tick: (i) => {
          if (hidePrivilegedTicks && (i.visibility === "privileged" || inPrivateContext)) {
            lines.push(`${pad}tick [privileged]`)
          } else {
            lines.push(`${pad}tick +${i.amount}`)
          }
        },
        Interrupt: (i) => {
          const guard = i.predicateId ? ` if ${i.predicateId}` : ""
          const childPrivate = inPrivateContext || privateDecisionIds.has(i.specId)
          lines.push(
            `${pad}interrupt${guard} via ${i.specId} (cancelIf=${i.cancelledPredicateId}):`
          )
          lines.push(`${pad}  body:`)
          visit(i.body, depth + 2, childPrivate)
          if (i.onCancel !== null) {
            lines.push(`${pad}  onCancel:`)
            visit(i.onCancel, depth + 2, childPrivate)
          }
        },
        Parallel: (i) => {
          lines.push(`${pad}parallel (merge=${i.mergeId}):`)
          for (const b of i.branches) {
            lines.push(`${pad}  branch ${b.branchId}:`)
            visit(b.entryId, depth + 2, inPrivateContext)
          }
        },
        Complete: () => {
          lines.push(`${pad}complete`)
        }
      })
    )
  }

  visit(program.entryId, 1, false)
  return lines
}

/**
 * Projects a `GameDefinition` or `GameIR` into a compact, deterministic LLM-friendly DSL
 * representation suitable for playing agents and rulebook audits without framework source code.
 */
export const projectGameDsl = (
  gameOrIr: GameDefinition<any, any> | GameIR,
  options: ProjectDslOptions = {}
): string => {
  const ir: GameIR =
    "irVersion" in gameOrIr ? gameOrIr : extractGameIR(gameOrIr)
  const includeCitations = options.includeRuleCitations ?? true
  const isNonPrivileged =
    options.viewer !== undefined && options.viewer._tag !== "Privileged"

  const activeCaps = Object.entries(ir.capabilities)
    .filter(([, enabled]) => enabled)
    .map(([cap]) => cap.replace(/^has/, "").toLowerCase())

  const lines: string[] = [
    `GAME ${ir.gameId}@${ir.gameVersion} (ir=${ir.irVersion})${activeCaps.length > 0 ? ` [${activeCaps.join(", ")}]` : ""}`,
    `DESC ${ir.description}`,
    "FLOW",
    ...renderCompactFlow(ir, isNonPrivileged),
    "ACTIONS"
  ]

  for (const a of ir.actions) {
    const params = summarizeParamsSchema(a.paramsJsonSchema)
    const sels =
      a.selections.length > 0
        ? ` [select: ${a.selections.map((s) => `${s.name}:${s.kind}`).join(" -> ")}]`
        : ""
    const cite = includeCitations ? formatSourceCitation(a.source) : ""
    lines.push(`  action ${a.id}(${params})${sels} — ${a.description}${cite}`)
  }

  if (ir.decisions.length > 0) {
    lines.push("DECISIONS")
    for (const d of ir.decisions) {
      const flags = [
        `mode=${d.mode}`,
        `vis=${d.visibility}`,
        `rev=${d.revisionPolicy}`,
        `comp=${d.completionKind}`,
        ...(d.hasDeadline ? [`deadline(timeout=${d.timeoutPolicyKind})`] : [])
      ]
      const cite = includeCitations ? formatSourceCitation(d.source) : ""
      lines.push(
        `  decision ${d.id} [${flags.join(" ")}] actions=[${d.actions.join(", ")}] — ${d.description}${cite}`
      )
    }
  }

  if (ir.distributions.length > 0) {
    lines.push("CHANCE")
    for (const dist of ir.distributions) {
      const sup =
        dist.exactSupportSize !== null ? ` support=${dist.exactSupportSize}` : ""
      lines.push(`  dist ${dist.id} (${dist.kind}${sup}) — ${dist.description}`)
    }
  }

  if (ir.simulations.length > 0) {
    lines.push("SIMULATIONS")
    for (const sim of ir.simulations) {
      lines.push(
        `  sim ${sim.id} -> ${sim.childGameId}@${sim.childGameVersion} — ${sim.description}`
      )
    }
  }

  if (ir.merges.length > 0) {
    lines.push("MERGES")
    for (const m of ir.merges) {
      lines.push(`  merge ${m.id} — ${m.description}`)
    }
  }

  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// Machine-Readable Primitive Catalog & `llms-full.txt` Generator (Manifesto §10)
// ---------------------------------------------------------------------------

export const PrimitiveEntrySchema = Schema.Struct({
  id: Schema.String,
  module: Schema.String,
  category: Schema.Literals([
    "kernel",
    "flow",
    "actions",
    "decisions",
    "events",
    "probability",
    "simulation",
    "information",
    "persistence",
    "multiplayer",
    "ir",
    "agents",
    "benchmark",
    "devtools"
  ]),
  signature: Schema.String,
  summary: Schema.String,
  invariants: Schema.Array(Schema.String),
  example: Schema.String,
  antiPatterns: Schema.optionalKey(Schema.Array(Schema.String))
})

export type PrimitiveEntry = typeof PrimitiveEntrySchema["Type"]

export const PrimitiveCatalogSchema = Schema.Struct({
  catalogVersion: Schema.Literal(GAME_IR_SCHEMA_VERSION),
  primitives: Schema.Array(PrimitiveEntrySchema)
})

export type PrimitiveCatalog = typeof PrimitiveCatalogSchema["Type"]

export const PRIMITIVE_CATALOG: PrimitiveCatalog = {
  catalogVersion: GAME_IR_SCHEMA_VERSION,
  primitives: [
    {
      id: "defineGameSync",
      module: "ludic/core",
      category: "kernel",
      signature: "defineGameSync<S, Obs = S>(input: GameDefinitionInput<S, Obs>): GameDefinition<S, Obs>",
      summary: "Compiles and cross-validates a complete game definition (Flow IR, actions, decisions, predicates, transitions, distributions, simulations, merges, information policy).",
      invariants: [
        "All instruction IDs, decision modes, and registry references are validated at definition time.",
        "World state must satisfy `worldSchema` and remain strictly JSON-serializable (no closures, generators, or fibers)."
      ],
      example: `const Game = defineGameSync<World>({ id: "my-game", version: "1.0.0", description: "...", worldSchema, initialWorld, flow, actions, decisions })`,
      antiPatterns: [
        "Do not mutate `world` in place inside actions or transitions; always return a new immutable object.",
        "Do not capture mutable runtime configuration (like wall-clock start times) in closures outside `world`."
      ]
    },
    {
      id: "createSession",
      module: "ludic/core",
      category: "kernel",
      signature: "createSession<S, Obs>(game, options?: InitOptions<S>): Effect<GameSession<S, Obs>, GameError, ChanceService>",
      summary: "Creates an in-memory authoritative game session with mutex-serialized atomic commands, player-scoped idempotency, replay logging, snapshot export/restore, and PubSub event streaming.",
      invariants: [
        "Commands are deduplicated per `(playerId, commandId)` and bound to canonical request parameters.",
        "Invalid commands fail with typed `GameError` and leave state unchanged."
      ],
      example: `const session = yield* createSession(Game, { seed: 42 })`
    },
    {
      id: "replayGame",
      module: "ludic/core",
      category: "kernel",
      signature: "replayGame<S>(game, log: ReplayLog, options?: AdvanceOptions): Effect<TransitionResult<S>, GameError>",
      summary: "Deterministically replays an entire `ReplayLog` (initial snapshot, commands, withdrawals, deadlines, chance records, and custom budgets) and verifies causal alignment.",
      invariants: [
        "Replayed final snapshot, virtualTime, and event stream match the authoritative session byte-for-byte."
      ],
      example: `const replayed = yield* replayGame(Game, yield* session.getReplayLog())`
    },
    {
      id: "Flow",
      module: "ludic/flow",
      category: "flow",
      signature: "Flow.{sequence, branch, until, repeat, decision, simultaneous, race, chance, transition, simulate, tick, interrupt, parallel, complete}",
      summary: "Declarative, serializable control-flow combinators compiled into a flat instruction table with explicit loop and execution budgets.",
      invariants: [
        "Every instruction has a unique non-empty ID so continuations serialize as pure JSON frames.",
        "Use `Flow.simultaneous` for private/public joint collection barriers, `Flow.interrupt` for guarded reactions, `Flow.parallel` + `MergePolicy` for concurrent sub-flows, `Flow.simulate` for nested child games, and `Flow.tick` for virtual simulation clocks."
      ],
      example: `Flow.sequence("root", Flow.until("loop", { predicateId: "isDone", body: Flow.decision("turn", "pickMove") }), Flow.complete("end"))`,
      antiPatterns: [
        "Never use JS async/await or generator suspension to model game turns or reactions."
      ]
    },
    {
      id: "MergePolicy",
      module: "ludic/core",
      category: "flow",
      signature: "MergePolicy.{disjointFields, byBranchOrder, custom}",
      summary: "Explicit merge policies for joining concurrent `Flow.parallel` branches with codec-aware field diffing and typed `ParallelMergeConflictError` rejection.",
      invariants: [
        "`disjointFields` fails atomically if two branches modify the same top-level field or if an encoded change cannot map to decoded fields.",
        "Branch worlds and branch events are deep-cloned before merge so rejected merges never mutate prior state."
      ],
      example: `MergePolicy.disjointFields<World>({ id: "disjoint", description: "Require disjoint branch edits" })`
    },
    {
      id: "defineAction",
      module: "ludic/actions",
      category: "actions",
      signature: "defineAction<S, P>(spec: ActionSpec<S, P>): ActionSpec<S, P>",
      summary: "Declares an inspectable player intent with Effect `Schema` parameter codec, Draft 2020-12 JSON Schema export, optional progressive dependent `selections`, `validate`, `legalPayloads`, and pure `apply`.",
      invariants: [
        "Action payloads are strict JSON cloned and schema-decoded before `validate` and `apply`.",
        "Supply `legalPayloads` or `selections` so generic inspectors, rollouts, and agents can discover legal moves."
      ],
      example: `defineAction<World, { amount: number }>({ id: "bid", description: "Place bid", paramsSchema: Schema.Struct({ amount: Schema.Int }), legalPayloads: ..., apply: ... })`
    },
    {
      id: "Auction & Conflict",
      module: "ludic/decisions",
      category: "decisions",
      signature: "Auction.{resolveHighestBid, bidsFromSubmissions}, TieBreak.{firstSubmitted, seatOrder, noWinnerOnTie, custom}, Conflict.resolveExclusiveClaims",
      summary: "Composable resolvers for first-price/second-price (Vickrey) sealed auctions, tie-breaking, and exclusive resource claims inside simultaneous `resolveJoint` callbacks.",
      invariants: [
        "All tie-breaking is deterministic based on participant order or explicit submission order."
      ],
      example: `Auction.resolveHighestBid(bids, { pricing: "second-price", tieBreak: TieBreak.firstSubmitted })`
    },
    {
      id: "resolveTriggerQueue & buildDependencyGraph",
      module: "ludic/events",
      category: "events",
      signature: "resolveTriggerQueue(input): Effect<TriggerQueueResult<S>, TriggerBudgetExceededError>; buildDependencyGraph(input): MechanicDependencyGraph",
      summary: "Deterministic priority event queue supporting `Replacement` (keep/cancel/replace), primary handlers, reactive triggers, sequential/snapshot simultaneous semantics, cycle/budget guards, and static synergy/cycle graphs.",
      invariants: [
        "Events order deterministically by `(virtualTime ASC, priority DESC, tieBreak)`.",
        "Explicit `maxEvents` and `maxReplacementDepth` prevent infinite trigger loops."
      ],
      example: `resolveTriggerQueue({ world, initialEvents, handlers, replacements, triggers, maxEvents: 100 })`
    },
    {
      id: "Distribution & ChanceService",
      module: "ludic/probability",
      category: "probability",
      signature: "Distribution.{uniformInt, dice, bernoulli, categorical, product, permutation}; ChanceService.{seeded, fixed, replay, live}",
      summary: "Inspectable probability distributions (with exact finite enumeration) and replaceable Effect `ChanceService` layers emitting replayable `ChanceRecord`s.",
      invariants: [
        "Never call `Math.random()` inside game rules; route all randomness through `Flow.chance` and `ChanceService`."
      ],
      example: `Distribution.dice("roll2d6", 2, 6, "Roll 2d6")`
    },
    {
      id: "runRollouts & compareActions",
      module: "ludic/simulation",
      category: "simulation",
      signature: "runRollouts(game, snapshot, options); compareActions(game, snapshot, options); evaluateChanceBranches(dist, evaluate)",
      summary: "Isolated Monte Carlo rollouts, paired-seed candidate action comparisons with 95% confidence intervals, and exact probability-weighted expectation over finite distributions.",
      invariants: [
        "Simulations always clone via schema codecs and never mutate the source snapshot."
      ],
      example: `yield* compareActions(Game, snapshot, { windowId, samples: 50, perspectivePlayerId: "p1", evaluate })`
    },
    {
      id: "observeSnapshot & runBeliefRollouts",
      module: "ludic/information",
      category: "information",
      signature: "observeSnapshot(game, snapshot, viewer, events); runBeliefRollouts(game, observation, options); compareActionsFromObservation(...)",
      summary: "Viewer-scoped projection for state, pending windows, legal actions, events, and errors, plus consistency-verified belief-sampled rollouts for hidden-information games.",
      invariants: [
        "Hidden-information rollouts take ONLY `PlayerObservation` + an explicit `BeliefSampler` and fail with `MissingBeliefModelError` rather than reading hidden state."
      ],
      example: `const obs = observeSnapshot(Game, snapshot, Viewer.player("p1"), events)`
    },
    {
      id: "createPersistentSession & makeJsonFileSessionStore",
      module: "ludic/persistence",
      category: "persistence",
      signature: "createPersistentSession(game, { sessionId }); recoverPersistentSession(game, id); forkPersistentSession(game, src, dst); makeJsonFileSessionStore(dir)",
      summary: "Durable persist-before-publish sessions backed by `SessionStore`, optimistic `(storageRevision, generationId)` concurrency, replay-verified crash recovery, timeline forking, and cross-process locked atomic JSON file storage (`ludic/persistence/fs`).",
      invariants: [
        "Failed `store.save` leaves in-memory state and PubSub completely unchanged.",
        "Recovery verifies envelope metadata, replay alignment, and historical acknowledgements."
      ],
      example: `const sess = yield* createPersistentSession(Game, { sessionId: "match-1", seed: 7 })`
    },
    {
      id: "createMultiplayerGateway & createLocalTransportHub",
      module: "ludic/multiplayer",
      category: "multiplayer",
      signature: "createMultiplayerGateway(session, { sessionId, authenticator }); tokenAuthenticator(map); createLocalTransportHub(gateway)",
      summary: "Transport-agnostic JSON wire gateway with non-spoofable frozen principals, leak-free viewer-projected fan-out, serialized async delivery, cursor/timelineId reconnect, and sanitized errors.",
      invariants: [
        "`ClientMessage` carries no `playerId`; identity is derived strictly from the authenticated principal.",
        "Private submissions emit zero wire frames to uninvolved viewers."
      ],
      example: `const gateway = createMultiplayerGateway(session, { sessionId: "room-1", authenticator: tokenAuthenticator(tokens) })`
    },
    {
      id: "extractGameIR & projectGameDsl",
      module: "ludic/ir",
      category: "ir",
      signature: "extractGameIR(game): GameIR; decodeGameIR(raw); projectGameDsl(gameOrIr, options?): string",
      summary: "Versioned, schema-validated `GameIR` extraction with inferred capabilities and Draft 2020-12 schemas, plus compact LLM DSL projection for playing and developer agents.",
      invariants: [
        "`GameIR` is strictly JSON-serializable and pinned by `irVersion` (`1.0.0`)."
      ],
      example: `const ir = extractGameIR(Game); const dsl = projectGameDsl(ir, { viewer: Viewer.player("p1") })`
    },
    {
      id: "createAgentToolbox",
      module: "ludic/agents",
      category: "agents",
      signature: "createAgentToolbox(session, options): AgentToolbox<S, Obs>",
      summary: "Provider-neutral LLM playing-agent tool surface (`observe`, `legalActions`, `actionChoices`, `inspect`, `explainRule`, `simulate`, `compare`, `commit`, `toolDefinitions`) enforcing viewer visibility and information-safe rollouts.",
      invariants: [
        "Agent tools obey the exact same visibility, authorization, and belief-sampling rules as human clients."
      ],
      example: `const tools = createAgentToolbox(session, { viewer: Viewer.player("p1"), belief, evaluate })`
    },
    {
      id: "evaluatePrototype & runBenchmarkSuite",
      module: "ludic/benchmark",
      category: "benchmark",
      signature: "evaluatePrototype(game, options?): Effect<BenchmarkReport>; runBenchmarkSuite(entries): Effect<BenchmarkSuiteReport>",
      summary: "Automated rulebook-to-prototype evaluation harness checking IR validity, rulebook traceability coverage, independent conformance fixtures, complete simulated games, snapshot round-trip equivalence, exact replay, error/idempotency safety, information boundaries, and inspector interoperability.",
      invariants: [
        "Runs deterministically across both Bun and Node.js ESM with zero provider or UI dependencies."
      ],
      example: `const report = yield* evaluatePrototype(MyGame, { rulebook: MyRulebookSpec, seed: 42 })`
    }
  ]
}

export interface LlmsFullInput {
  readonly packageVersion: string
  readonly games: readonly GameDefinition<any, any>[]
  readonly guideMarkdown: string
}

/**
 * Renders the comprehensive, self-contained `docs/llms-full.txt` reference for coding
 * and playing LLM agents from the primitive catalog, guide, and compact game DSLs.
 */
export const renderLlmsFullText = (input: LlmsFullInput): string => {
  const lines: string[] = [
    `# ludic v${input.packageVersion} — Complete LLM Reference (llms-full.txt)`,
    "",
    "> Effect-native (effect@^4.1), headless, deterministic, JS-engine-agnostic TypeScript game engine.",
    "> Verified identically on Bun and Node.js ESM.",
    "",
    "## 1. Core Architectural Invariants",
    "1. **Pure JSON-serializable state:** All state lives in `Snapshot.world` validated by `worldSchema`. Never store closures, generators, or fibers in game state.",
    "2. **Compiled inspectable Flow IR:** Author control flow with `Flow.*` combinators (`sequence`, `branch`, `until`, `repeat`, `decision`, `simultaneous`, `race`, `chance`, `transition`, `simulate`, `tick`, `interrupt`, `parallel`, `complete`).",
    "3. **Zero unrecorded randomness:** Never call `Math.random()`. Use `Distribution.*` + `Flow.chance` + `ChanceService`.",
    "4. **Typed non-mutating errors:** Every invalid command, withdrawal, premature deadline, or merge conflict fails with a `Schema.TaggedError` and leaves state unchanged.",
    "5. **Information boundaries everywhere:** Enforce `Viewer` (`Player`, `Public`, `Privileged`) across observations, pending windows, legal actions, events, errors, simulations, and multiplayer wire frames. Hidden-information rollouts require an explicit `BeliefSampler`.",
    "6. **Deterministic replay & persist-before-publish:** Replay logs capture initial snapshot, inputs, chance outcomes, and custom budgets; persistent sessions commit to `SessionStore` before updating memory or publishing events.",
    "",
    "## 2. Primitive Catalog",
    ""
  ]

  for (const p of PRIMITIVE_CATALOG.primitives) {
    lines.push(`### ${p.id} (\`${p.module}\`)`)
    lines.push(`- **Signature:** \`${p.signature}\``)
    lines.push(`- **Summary:** ${p.summary}`)
    for (const inv of p.invariants) {
      lines.push(`- **Invariant:** ${inv}`)
    }
    if (p.antiPatterns && p.antiPatterns.length > 0) {
      for (const ap of p.antiPatterns) {
        lines.push(`- **Avoid:** ${ap}`)
      }
    }
    lines.push("```ts")
    lines.push(p.example)
    lines.push("```")
    lines.push("")
  }

  lines.push("## 3. Rulebook-to-Prototype Workflow")
  lines.push("1. Inventory entities, state schema, objectives, decision windows, chance nodes, and resolution order from the rulebook.")
  lines.push("2. Tag actions, decisions, transitions, triggers, simulations, and merges with `source: { document, section, page? }` for rule traceability.")
  lines.push("3. Author independent conformance fixtures (`ConformanceFixture`) directly from rulebook examples and edge cases.")
  lines.push("4. Verify with `evaluatePrototype(game, { rulebook })` — checking IR validity, rule coverage, fixtures, complete games, mid-game snapshot round-trip, exact replay, safety, and information boundaries.")
  lines.push("")
  lines.push("## 4. Reference Game DSL Projections")
  lines.push("")

  for (const g of input.games) {
    lines.push(`### ${g.id} v${g.version}`)
    lines.push("```text")
    lines.push(projectGameDsl(g))
    lines.push("```")
    lines.push("")
  }

  lines.push("## 5. Developer Guide")
  lines.push("")
  lines.push(input.guideMarkdown.trim())
  lines.push("")

  return lines.join("\n")
}
