import { Effect, Match, Schema } from "effect"
import { InvalidFlowProgramError } from "../core/errors.js"
import { WindowModeSchema, type Json, type WindowMode } from "../core/types.js"

export const InstructionSchema = Schema.Union([
  Schema.TaggedStruct("Sequence", {
    id: Schema.String,
    children: Schema.Array(Schema.String)
  }),
  Schema.TaggedStruct("Branch", {
    id: Schema.String,
    predicateId: Schema.String,
    yes: Schema.String,
    no: Schema.NullOr(Schema.String)
  }),
  Schema.TaggedStruct("Until", {
    id: Schema.String,
    predicateId: Schema.String,
    body: Schema.String,
    maxIterations: Schema.Int
  }),
  Schema.TaggedStruct("Repeat", {
    id: Schema.String,
    count: Schema.Int,
    body: Schema.String
  }),
  Schema.TaggedStruct("Decision", {
    id: Schema.String,
    specId: Schema.String,
    expectedMode: Schema.optional(WindowModeSchema)
  }),
  Schema.TaggedStruct("Chance", {
    id: Schema.String,
    distributionId: Schema.String,
    handlerId: Schema.String
  }),
  Schema.TaggedStruct("Transition", {
    id: Schema.String,
    transitionId: Schema.String,
    args: Schema.Json
  }),
  Schema.TaggedStruct("Simulate", {
    id: Schema.String,
    simulationId: Schema.String
  }),
  Schema.TaggedStruct("Tick", {
    id: Schema.String,
    amount: Schema.Number,
    visibility: Schema.optionalKey(Schema.Literals(["public", "privileged"]))
  }),
  Schema.TaggedStruct("Interrupt", {
    id: Schema.String,
    predicateId: Schema.NullOr(Schema.String),
    specId: Schema.String,
    cancelledPredicateId: Schema.String,
    body: Schema.String,
    onCancel: Schema.NullOr(Schema.String)
  }),
  Schema.TaggedStruct("Parallel", {
    id: Schema.String,
    branches: Schema.Array(
      Schema.Struct({
        branchId: Schema.String,
        entryId: Schema.String
      })
    ),
    mergeId: Schema.String
  }),
  Schema.TaggedStruct("Complete", {
    id: Schema.String
  })
])

export type Instruction = typeof InstructionSchema["Type"]

export const FlowProgramSchema = Schema.Struct({
  entryId: Schema.String,
  instructions: Schema.Record(Schema.String, InstructionSchema)
})

export type FlowProgram = typeof FlowProgramSchema["Type"]

export type FlowNode =
  | { readonly _tag: "Sequence"; readonly id: string; readonly children: readonly FlowNode[] }
  | {
      readonly _tag: "Branch"
      readonly id: string
      readonly predicateId: string
      readonly yes: FlowNode
      readonly no?: FlowNode
    }
  | {
      readonly _tag: "Until"
      readonly id: string
      readonly predicateId: string
      readonly body: FlowNode
      readonly maxIterations?: number
    }
  | {
      readonly _tag: "Repeat"
      readonly id: string
      readonly count: number
      readonly body: FlowNode
    }
  | {
      readonly _tag: "Decision"
      readonly id: string
      readonly specId: string
      readonly expectedMode?: WindowMode
    }
  | {
      readonly _tag: "Chance"
      readonly id: string
      readonly distributionId: string
      readonly handlerId: string
    }
  | {
      readonly _tag: "Transition"
      readonly id: string
      readonly transitionId: string
      readonly args?: Json
    }
  | {
      readonly _tag: "Simulate"
      readonly id: string
      readonly simulationId: string
    }
  | {
      readonly _tag: "Tick"
      readonly id: string
      readonly amount: number
      readonly visibility?: "public" | "privileged"
    }
  | {
      readonly _tag: "Interrupt"
      readonly id: string
      readonly predicateId?: string
      readonly specId: string
      readonly cancelledPredicateId: string
      readonly body: FlowNode
      readonly onCancel?: FlowNode
    }
  | {
      readonly _tag: "Parallel"
      readonly id: string
      readonly branches: readonly { readonly branchId: string; readonly flow: FlowNode }[]
      readonly mergeId: string
    }
  | { readonly _tag: "Complete"; readonly id: string }

export const DEFAULT_MAX_LOOP_ITERATIONS = 10_000

export const Flow = {
  sequence(id: string, ...children: readonly FlowNode[]): FlowNode {
    return { _tag: "Sequence", id, children }
  },

  branch(
    id: string,
    options: {
      readonly predicateId: string
      readonly yes: FlowNode
      readonly no?: FlowNode
    }
  ): FlowNode {
    return { _tag: "Branch", id, ...options }
  },

  until(
    id: string,
    options: {
      readonly predicateId: string
      readonly body: FlowNode
      readonly maxIterations?: number
    }
  ): FlowNode {
    return { _tag: "Until", id, ...options }
  },

  repeat(
    id: string,
    options: {
      readonly count: number
      readonly body: FlowNode
    }
  ): FlowNode {
    return { _tag: "Repeat", id, ...options }
  },

  decision(id: string, specId: string): FlowNode {
    return { _tag: "Decision", id, specId }
  },

  simultaneous(id: string, specId: string): FlowNode {
    return { _tag: "Decision", id, specId, expectedMode: "simultaneous" }
  },

  race(id: string, specId: string): FlowNode {
    return { _tag: "Decision", id, specId, expectedMode: "race" }
  },

  chance(
    id: string,
    options: {
      readonly distributionId: string
      readonly handlerId: string
    }
  ): FlowNode {
    return { _tag: "Chance", id, ...options }
  },

  transition(id: string, transitionId: string, args: Json = null): FlowNode {
    return { _tag: "Transition", id, transitionId, args }
  },

  simulate(id: string, simulationId: string): FlowNode {
    return { _tag: "Simulate", id, simulationId }
  },

  /** Advances the virtual simulation clock (`Snapshot.virtualTime`) deterministically by `amount`. */
  tick(
    id: string,
    amount: number,
    options?: { readonly visibility?: "public" | "privileged" }
  ): FlowNode {
    return {
      _tag: "Tick",
      id,
      amount,
      ...(options?.visibility ? { visibility: options.visibility } : {})
    }
  },

  /**
   * Opens a reaction/interrupt decision window before executing `body`.
   * If `predicateId` evaluates false, skips the interrupt window and runs `body` directly.
   * After the reaction resolves, if `cancelledPredicateId` is true, skips `body` (running `onCancel` if supplied).
   */
  interrupt(
    id: string,
    options: {
      readonly predicateId?: string
      readonly specId: string
      readonly cancelledPredicateId: string
      readonly body: FlowNode
      readonly onCancel?: FlowNode
    }
  ): FlowNode {
    return { _tag: "Interrupt", id, ...options }
  },

  /**
   * Executes multiple independent sub-flows concurrently from a shared base world and
   * joins them via the explicit `MergePolicySpec` named by `mergeId`.
   */
  parallel(
    id: string,
    options: {
      readonly branches: readonly { readonly branchId: string; readonly flow: FlowNode }[]
      readonly mergeId: string
    }
  ): FlowNode {
    return { _tag: "Parallel", id, ...options }
  },

  complete(id: string): FlowNode {
    return { _tag: "Complete", id }
  }
} as const

export const compileFlow = (
  root: FlowNode
): Effect.Effect<FlowProgram, InvalidFlowProgramError> =>
  Effect.suspend(() => {
    const instructions: Record<string, Instruction> = {}

    const register = (instr: Instruction): InvalidFlowProgramError | null => {
      if (instr.id.trim().length === 0) {
        return new InvalidFlowProgramError({
          message: "Flow instruction IDs must be non-empty strings"
        })
      }
      if (Object.hasOwn(instructions, instr.id)) {
        return new InvalidFlowProgramError({
          message: `Duplicate flow instruction ID: "${instr.id}"`
        })
      }
      instructions[instr.id] = instr
      return null
    }

    const visit = (node: FlowNode): InvalidFlowProgramError | null =>
      Match.value(node).pipe(
        Match.tagsExhaustive({
          Sequence: (n) => {
            const err = register({
              _tag: "Sequence",
              id: n.id,
              children: n.children.map((c) => c.id)
            })
            if (err) return err
            for (const child of n.children) {
              const childErr = visit(child)
              if (childErr) return childErr
            }
            return null
          },
          Branch: (n) => {
            const err = register({
              _tag: "Branch",
              id: n.id,
              predicateId: n.predicateId,
              yes: n.yes.id,
              no: n.no ? n.no.id : null
            })
            if (err) return err
            const yesErr = visit(n.yes)
            if (yesErr) return yesErr
            if (n.no) {
              return visit(n.no)
            }
            return null
          },
          Until: (n) => {
            const maxIterations = n.maxIterations ?? DEFAULT_MAX_LOOP_ITERATIONS
            if (!Number.isInteger(maxIterations) || maxIterations <= 0) {
              return new InvalidFlowProgramError({
                message: `Until instruction "${n.id}" requires a positive integer maxIterations`
              })
            }
            const err = register({
              _tag: "Until",
              id: n.id,
              predicateId: n.predicateId,
              body: n.body.id,
              maxIterations
            })
            if (err) return err
            return visit(n.body)
          },
          Repeat: (n) => {
            if (!Number.isInteger(n.count) || n.count < 0) {
              return new InvalidFlowProgramError({
                message: `Repeat instruction "${n.id}" requires a non-negative integer count`
              })
            }
            const err = register({
              _tag: "Repeat",
              id: n.id,
              count: n.count,
              body: n.body.id
            })
            if (err) return err
            return visit(n.body)
          },
          Decision: (n) =>
            register({
              _tag: "Decision",
              id: n.id,
              specId: n.specId,
              ...(n.expectedMode ? { expectedMode: n.expectedMode } : {})
            }),
          Chance: (n) =>
            register({
              _tag: "Chance",
              id: n.id,
              distributionId: n.distributionId,
              handlerId: n.handlerId
            }),
          Transition: (n) =>
            register({
              _tag: "Transition",
              id: n.id,
              transitionId: n.transitionId,
              args: n.args ?? null
            }),
          Simulate: (n) =>
            register({
              _tag: "Simulate",
              id: n.id,
              simulationId: n.simulationId
            }),
          Tick: (n) => {
            if (!Number.isFinite(n.amount) || n.amount <= 0) {
              return new InvalidFlowProgramError({
                message: `Tick instruction "${n.id}" requires a positive finite amount`
              })
            }
            return register({
              _tag: "Tick",
              id: n.id,
              amount: n.amount,
              ...(n.visibility ? { visibility: n.visibility } : {})
            })
          },
          Interrupt: (n) => {
            const err = register({
              _tag: "Interrupt",
              id: n.id,
              predicateId: n.predicateId ?? null,
              specId: n.specId,
              cancelledPredicateId: n.cancelledPredicateId,
              body: n.body.id,
              onCancel: n.onCancel ? n.onCancel.id : null
            })
            if (err) return err
            const bodyErr = visit(n.body)
            if (bodyErr) return bodyErr
            if (n.onCancel) return visit(n.onCancel)
            return null
          },
          Parallel: (n) => {
            if (n.branches.length < 2) {
              return new InvalidFlowProgramError({
                message: `Parallel instruction "${n.id}" requires at least 2 branches`
              })
            }
            const seenBranches = new Set<string>()
            for (const b of n.branches) {
              if (b.branchId.trim().length === 0) {
                return new InvalidFlowProgramError({
                  message: `Parallel instruction "${n.id}" has an empty branchId`
                })
              }
              if (seenBranches.has(b.branchId)) {
                return new InvalidFlowProgramError({
                  message: `Parallel instruction "${n.id}" has duplicate branchId "${b.branchId}"`
                })
              }
              seenBranches.add(b.branchId)
            }
            const err = register({
              _tag: "Parallel",
              id: n.id,
              branches: n.branches.map((b) => ({
                branchId: b.branchId,
                entryId: b.flow.id
              })),
              mergeId: n.mergeId
            })
            if (err) return err
            for (const b of n.branches) {
              const bErr = visit(b.flow)
              if (bErr) return bErr
            }
            return null
          },
          Complete: (n) =>
            register({
              _tag: "Complete",
              id: n.id
            })
        })
      )

    const error = visit(root)
    if (error) {
      return Effect.fail(error)
    }

    return Effect.succeed({
      entryId: root.id,
      instructions
    })
  })

export const formatFlowProgram = (program: FlowProgram): string => {
  const lines: string[] = []
  const visited = new Set<string>()

  const render = (id: string, indent: number): void => {
    const pad = "  ".repeat(indent)
    const instr = program.instructions[id]
    if (!instr) {
      lines.push(`${pad}MISSING ${id}`)
      return
    }
    if (visited.has(id)) {
      lines.push(`${pad}REF ${id}`)
      return
    }
    visited.add(id)

    Match.value(instr).pipe(
      Match.tagsExhaustive({
        Sequence: (i) => {
          lines.push(`${pad}SEQUENCE ${i.id}`)
          for (const childId of i.children) {
            render(childId, indent + 1)
          }
        },
        Branch: (i) => {
          lines.push(`${pad}BRANCH ${i.id} IF ${i.predicateId}`)
          lines.push(`${pad}  THEN`)
          render(i.yes, indent + 2)
          if (i.no !== null) {
            lines.push(`${pad}  ELSE`)
            render(i.no, indent + 2)
          }
        },
        Until: (i) => {
          lines.push(`${pad}UNTIL ${i.id} (${i.predicateId}, max=${i.maxIterations})`)
          render(i.body, indent + 1)
        },
        Repeat: (i) => {
          lines.push(`${pad}REPEAT ${i.id} (${i.count}x)`)
          render(i.body, indent + 1)
        },
        Decision: (i) => {
          const keyword =
            i.expectedMode === "simultaneous"
              ? "SIMULTANEOUS"
              : i.expectedMode === "race"
                ? "RACE"
                : "DECISION"
          lines.push(`${pad}${keyword} ${i.id} -> spec:${i.specId}`)
        },
        Chance: (i) => {
          lines.push(`${pad}CHANCE ${i.id} -> dist:${i.distributionId} handler:${i.handlerId}`)
        },
        Transition: (i) => {
          lines.push(`${pad}TRANSITION ${i.id} -> ${i.transitionId}`)
        },
        Simulate: (i) => {
          lines.push(`${pad}SIMULATE ${i.id} -> sim:${i.simulationId}`)
        },
        Tick: (i) => {
          lines.push(`${pad}TICK ${i.id} (+${i.amount} virtual)`)
        },
        Interrupt: (i) => {
          const guard = i.predicateId ? ` IF ${i.predicateId}` : ""
          lines.push(
            `${pad}INTERRUPT ${i.id}${guard} -> spec:${i.specId} (cancelIf=${i.cancelledPredicateId})`
          )
          lines.push(`${pad}  BODY`)
          render(i.body, indent + 2)
          if (i.onCancel !== null) {
            lines.push(`${pad}  ON_CANCEL`)
            render(i.onCancel, indent + 2)
          }
        },
        Parallel: (i) => {
          lines.push(`${pad}PARALLEL ${i.id} (merge:${i.mergeId})`)
          for (const b of i.branches) {
            lines.push(`${pad}  BRANCH ${b.branchId}`)
            render(b.entryId, indent + 2)
          }
        },
        Complete: (i) => {
          lines.push(`${pad}COMPLETE ${i.id}`)
        }
      })
    )
  }

  render(program.entryId, 0)
  return lines.join("\n")
}
