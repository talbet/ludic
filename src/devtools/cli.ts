import * as readline from "node:readline/promises"
import { stdin as input, stdout as output } from "node:process"
import { Effect } from "effect"
import type { GameDefinition } from "../core/definition.js"
import type { Json } from "../core/types.js"
import { ChanceService } from "../probability/index.js"
import type { AgentPolicy } from "../simulation/index.js"
import { createInspectorSession } from "./index.js"

export interface CliOptions<S> {
  readonly seed?: number
  readonly policy?: AgentPolicy<S>
  readonly evaluate?: (snapshot: { readonly world: S }, playerId: string) => number
}

const HELP_TEXT = [
  "Commands:",
  "  <number>                    Execute the numbered legal action",
  "  select <actionId>           Walk progressive selection steps for an action",
  "  submit <actionId> [json]    Submit an action with an explicit JSON payload",
  "  state                       Show current formatted state and pending windows",
  "  events [n]                  Show last n events (default 10)",
  "  ir                          Show compact derived game IR summary",
  "  schema <actionId>           Print JSON Schema for an action's parameters",
  "  snapshot                    Export JSON snapshot of the current game state",
  "  restore <json>              Restore game state from an exported JSON snapshot",
  "  replay                      Verify full deterministic replay equivalence",
  "  ev [samples]                Compare legal actions with paired Monte Carlo rollouts",
  "  rollout [samples]           Run isolated Monte Carlo rollouts from current state",
  "  help                        Show this help",
  "  quit                        Exit the inspector"
].join("\n")

export const runInteractiveCli = async <S>(
  game: GameDefinition<S>,
  options: CliOptions<S> = {}
): Promise<void> => {
  const chanceLayer = ChanceService.seeded
  const inspector = await Effect.runPromise(
    createInspectorSession(game, {
      ...(options.seed !== undefined ? { seed: options.seed } : {})
    }).pipe(Effect.provide(chanceLayer))
  )

  const rl = readline.createInterface({ input, output })
  const lineIterator = rl[Symbol.asyncIterator]()
  const readLine = async (promptText: string): Promise<string | null> => {
    output.write(promptText)
    const next = await lineIterator.next()
    return next.done ? null : next.value
  }

  const printView = async () => {
    const v = await Effect.runPromise(inspector.view())
    console.log("\n" + "=".repeat(60))
    console.log(`${v.gameId} v${v.gameVersion} | status=${v.status} | rev=${v.revision} | t=${v.logicalTime}`)
    console.log("-".repeat(60))
    console.log(v.formattedWorld)

    if (v.status === "finished") {
      console.log("-".repeat(60))
      console.log(`GAME FINISHED: ${v.outcome?.summary ?? "Done"}`)
      return v
    }

    console.log("-".repeat(60))
    const flat: {
      readonly windowId: string
      readonly playerId: string
      readonly actionId: string
      readonly payload: Json
      readonly label: string
    }[] = []

    if (v.activePlayer) {
      console.log(`Pending decision for ${v.activePlayer}:`)
      for (const group of v.legalActions) {
        for (const p of group.payloads) {
          flat.push({
            windowId: group.windowId,
            playerId: v.activePlayer,
            actionId: group.actionId,
            payload: p.payload,
            label: `${group.actionId} ${p.label}`
          })
        }
      }
      flat.forEach((choice, idx) => {
        console.log(`  [${idx + 1}] ${choice.label}`)
      })
    }
    return { view: v, flat }
  }

  console.log(`Ludic Universal Inspector — ${game.id} v${game.version}`)
  console.log(`Type "help" for commands.\n`)

  try {
    let lastFlat: {
      readonly windowId: string
      readonly playerId: string
      readonly actionId: string
      readonly payload: Json
      readonly label: string
    }[] = []

    const refresh = async () => {
      const res = await printView()
      lastFlat = "flat" in res ? res.flat : []
    }

    await refresh()

    while (true) {
      const nextLine = await readLine("\nludic> ")
      if (nextLine === null) break
      const rawLine = nextLine.trim()
      if (!rawLine) continue

      const [cmd, ...rest] = rawLine.split(/\s+/)
      const argText = rest.join(" ")

      if (cmd === "quit" || cmd === "exit" || cmd === "q") {
        break
      }

      if (cmd === "help" || cmd === "?") {
        console.log(HELP_TEXT)
        continue
      }

      if (cmd === "state") {
        await refresh()
        continue
      }

      if (cmd === "ir") {
        console.log("\n" + inspector.summary())
        continue
      }

      if (cmd === "schema") {
        const manifest = inspector.manifest()
        const target = manifest.actions.find((a) => a.id === argText)
        if (!target) {
          console.log(`Unknown action "${argText}". Available: ${manifest.actions.map((a) => a.id).join(", ")}`)
        } else {
          console.log(JSON.stringify(target.paramsJsonSchema, null, 2))
        }
        continue
      }

      if (cmd === "events") {
        const n = rest[0] ? Number(rest[0]) : 10
        const evs = await Effect.runPromise(
          inspector.events(Number.isFinite(n) && n > 0 ? n : 10)
        )
        for (const e of evs) {
          console.log(`  #${e.seq} [t=${e.logicalTime}] ${e.type}: ${JSON.stringify(e.payload)}`)
        }
        continue
      }

      if (cmd === "snapshot") {
        const snap = await Effect.runPromise(inspector.exportSnapshot())
        console.log(snap)
        continue
      }

      if (cmd === "restore") {
        if (!argText) {
          console.log("Usage: restore <json>")
          continue
        }
        const exit = await Effect.runPromiseExit(inspector.restoreSnapshot(argText))
        if (exit._tag === "Failure") {
          console.log(`Restore failed: ${String(exit.cause)}`)
        } else {
          console.log("Snapshot restored.")
          await refresh()
        }
        continue
      }

      if (cmd === "replay") {
        const exit = await Effect.runPromiseExit(inspector.verifyReplay())
        if (exit._tag === "Failure") {
          console.log(`Replay verification failed: ${String(exit.cause)}`)
        } else {
          console.log(JSON.stringify(exit.value, null, 2))
        }
        continue
      }

      if (cmd === "ev") {
        const samples = rest[0] ? Number(rest[0]) : 50
        const exit = await Effect.runPromiseExit(
          inspector.evaluateActions({
            samples: Number.isFinite(samples) && samples > 0 ? samples : 50,
            ...(options.policy ? { policy: options.policy } : {}),
            ...(options.evaluate ? { evaluate: options.evaluate } : {})
          })
        )
        if (exit._tag === "Failure") {
          console.log(`EV analysis failed: ${String(exit.cause)}`)
        } else if (exit.value === null) {
          console.log("No open decision window to evaluate.")
        } else {
          console.log(`Paired rollout comparison for ${exit.value.playerId} (${samples} samples, shared seeds):`)
          for (const c of exit.value.candidates) {
            const s = c.summary.stats
            const wr =
              c.summary.winRate !== null
                ? ` | winRate=${(c.summary.winRate * 100).toFixed(1)}%`
                : ""
            console.log(
              `  ${c.label}: mean=${s.mean.toFixed(3)} ± ${(1.96 * s.standardError).toFixed(3)} (95% CI [${s.ci95Low.toFixed(3)}, ${s.ci95High.toFixed(3)}])${wr}`
            )
          }
        }
        continue
      }

      if (cmd === "rollout") {
        const samples = rest[0] ? Number(rest[0]) : 50
        const v = await Effect.runPromise(inspector.view())
        const perspective = v.activePlayer ?? v.outcome?.winner
        if (!perspective) {
          console.log("No player perspective available for rollouts.")
          continue
        }
        const exit = await Effect.runPromiseExit(
          inspector.runRollouts({
            perspectivePlayerId: perspective,
            samples: Number.isFinite(samples) && samples > 0 ? samples : 50,
            ...(options.policy ? { policy: options.policy } : {}),
            ...(options.evaluate ? { evaluate: options.evaluate } : {})
          })
        )
        if (exit._tag === "Failure") {
          console.log(`Rollout failed: ${String(exit.cause)}`)
        } else {
          const r = exit.value
          const s = r.stats
          const wr =
            r.winRate !== null ? ` | winRate=${(r.winRate * 100).toFixed(1)}%` : ""
          console.log(
            `Rollouts for ${r.perspectivePlayerId} (${s.samples} samples, policy=${r.assumptions.defaultPolicy}):`
          )
          console.log(
            `  mean=${s.mean.toFixed(3)} ± ${(1.96 * s.standardError).toFixed(3)} (95% CI [${s.ci95Low.toFixed(3)}, ${s.ci95High.toFixed(3)}])${wr} | completed=${r.completedSamples}, truncated=${r.truncatedSamples}`
          )
        }
        continue
      }

      if (cmd === "submit") {
        const v = await Effect.runPromise(inspector.view())
        const win = v.pendingWindows[0]
        if (!win || !v.activePlayer) {
          console.log("No pending decision window.")
          continue
        }
        const match = /^submit\s+(\S+)(?:\s+([\s\S]*))?$/.exec(rawLine)
        const actionId = match?.[1]
        if (!actionId) {
          console.log("Usage: submit <actionId> [jsonPayload]")
          continue
        }
        const jsonArg = (match[2] ?? "").trim()
        let payload: Json = {}
        if (jsonArg.length > 0) {
          try {
            payload = JSON.parse(jsonArg) as Json
          } catch (error) {
            console.log(`Invalid JSON payload: ${String(error)}`)
            continue
          }
        }
        const submitExit = await Effect.runPromiseExit(
          inspector
            .submit({
              windowId: win.windowId,
              playerId: v.activePlayer,
              actionId,
              payload
            })
            .pipe(Effect.provide(chanceLayer))
        )
        if (submitExit._tag === "Failure") {
          console.log(`Submission failed: ${String(submitExit.cause)}`)
        } else {
          await refresh()
        }
        continue
      }

      if (cmd === "select") {
        const v = await Effect.runPromise(inspector.view())
        const win = v.pendingWindows[0]
        if (!win || !v.activePlayer) {
          console.log("No pending decision window.")
          continue
        }
        const actionId = argText || win.allowedActions[0]!
        const partial: Record<string, Json> = {}
        let cancelled = false

        while (true) {
          const stepExit = await Effect.runPromiseExit(
            inspector.queryChoices(win.windowId, v.activePlayer, actionId, partial)
          )
          if (stepExit._tag === "Failure") {
            console.log(`Selection error: ${String(stepExit.cause)}`)
            cancelled = true
            break
          }
          const query = stepExit.value
          if (query.complete || !query.nextStep) break

          console.log(`Step "${query.nextStep.name}" (${query.nextStep.description}):`)
          query.nextStep.options.forEach((opt, i) => {
            console.log(`  [${i + 1}] ${opt.label}`)
          })
          const pickNext = await readLine("  pick # (or c to cancel)> ")
          if (pickNext === null) {
            cancelled = true
            break
          }
          const pickRaw = pickNext.trim()
          if (pickRaw === "c") {
            cancelled = true
            break
          }
          const idx = Number(pickRaw) - 1
          const chosen = query.nextStep.options[idx]
          if (!chosen) {
            console.log("Invalid choice.")
            continue
          }
          partial[query.nextStep.name] = chosen.value
        }

        if (!cancelled) {
          const submitExit = await Effect.runPromiseExit(
            inspector
              .submit({
                windowId: win.windowId,
                playerId: v.activePlayer,
                actionId,
                payload: partial
              })
              .pipe(Effect.provide(chanceLayer))
          )
          if (submitExit._tag === "Failure") {
            console.log(`Submission failed: ${String(submitExit.cause)}`)
          } else {
            await refresh()
          }
        }
        continue
      }

      const num = Number(cmd)
      if (Number.isInteger(num) && num >= 1 && num <= lastFlat.length) {
        const picked = lastFlat[num - 1]!
        const submitExit = await Effect.runPromiseExit(
          inspector
            .submit({
              windowId: picked.windowId,
              playerId: picked.playerId,
              actionId: picked.actionId,
              payload: picked.payload
            })
            .pipe(Effect.provide(chanceLayer))
        )
        if (submitExit._tag === "Failure") {
          console.log(`Action rejected: ${String(submitExit.cause)}`)
        } else {
          await refresh()
        }
        continue
      }

      console.log(`Unrecognized input "${rawLine}". Type "help" for available commands.`)
    }
  } finally {
    rl.close()
  }
}
