import * as readline from "node:readline/promises"
import { stdin as input, stdout as output } from "node:process"
import { Cause, Effect, Option } from "effect"
import type { GameDefinition } from "../core/definition.js"
import type { GameError } from "../core/errors.js"
import { Viewer, type Json } from "../core/types.js"
import type { BeliefSampler, ObservingAgentPolicy } from "../information/index.js"
import { ChanceService } from "../probability/index.js"
import type { AgentPolicy } from "../simulation/index.js"
import { createInspectorSession } from "./index.js"

export interface CliOptions<S, Obs = S> {
  readonly seed?: number
  readonly policy?: AgentPolicy<S>
  readonly observingPolicy?: ObservingAgentPolicy<Obs>
  readonly belief?: BeliefSampler<S, Obs>
  readonly evaluate?: (snapshot: { readonly world: S }, playerId: string) => number
  readonly initialViewer?: Viewer
}

const HELP_TEXT = [
  "Commands:",
  "  <number>                    Execute the numbered legal action",
  "  select <actionId>           Walk progressive selection steps for an action",
  "  submit <actionId> [json]    Submit an action with an explicit JSON payload",
  "  withdraw                    Withdraw your submission in a withdrawable window",
  "  deadline [observedAtMs]     Trigger an open window's authoritative deadline",
  "  view <privileged|public|playerId|auto>",
  "                              Switch observation perspective (hidden-info safe)",
  "  state                       Show current formatted state and pending windows",
  "  events [n]                  Show last n events visible to current viewer (default 10)",
  "  ir                          Show compact derived game IR summary",
  "  schema <actionId>           Print JSON Schema for an action's parameters",
  "  snapshot                    Export JSON snapshot of the current game state",
  "  restore <json>              Restore game state from an exported JSON snapshot",
  "  replay                      Verify full deterministic replay equivalence",
  "  ev [samples]                Compare legal actions with paired rollouts (belief-sampled for hidden info)",
  "  rollout [samples]           Run isolated rollouts from current state",
  "  help                        Show this help",
  "  quit                        Exit the inspector"
].join("\n")

export const runInteractiveCli = async <S, Obs = S>(
  game: GameDefinition<S, Obs>,
  options: CliOptions<S, Obs> = {}
): Promise<void> => {
  const chanceLayer = ChanceService.seeded
  const inspector = await Effect.runPromise(
    createInspectorSession(game, {
      ...(options.seed !== undefined ? { seed: options.seed } : {})
    }).pipe(Effect.provide(chanceLayer))
  )

  const hasHidden = game.information?.hasHiddenState ?? false
  const hasPrivateWindows = Object.values(game.decisions).some(
    (d) => d.visibility === "private"
  )
  const hasSimultaneousWindows = Object.values(game.decisions).some(
    (d) => d.mode === "simultaneous"
  )
  const requiresPrivacyGuard = hasHidden || hasPrivateWindows
  // Default to "auto" (follow next unsubmitted player's safe view) for hidden-info, private, or simultaneous games
  let viewerMode: "auto" | Viewer =
    options.initialViewer ??
    (requiresPrivacyGuard || hasSimultaneousWindows ? "auto" : Viewer.privileged)

  const resolveCurrentViewer = async (): Promise<Viewer> => {
    if (viewerMode !== "auto") return viewerMode
    const snap = await Effect.runPromise(inspector.session.getSnapshot())
    const win = snap.pending[0]
    if (!win) return Viewer.public
    // In simultaneous windows, focus the first participant who has not yet submitted
    const subs = win.submissions ?? {}
    const nextPending = win.participants.find((p) => !Object.hasOwn(subs, p))
    const active = nextPending ?? win.participants[0]
    return active ? Viewer.player(active) : Viewer.public
  }

  const formatFailure = (cause: Cause.Cause<GameError>, viewer: Viewer): string => {
    const errOpt = Cause.findErrorOption(cause)
    if (Option.isSome(errOpt)) {
      const safe = inspector.sanitizeError(errOpt.value, viewer)
      return `${safe.code}: ${safe.message}`
    }
    return viewer._tag === "Privileged" ? String(cause) : "Request failed"
  }

  const rl = readline.createInterface({ input, output })
  const lineIterator = rl[Symbol.asyncIterator]()
  const readLine = async (promptText: string): Promise<string | null> => {
    output.write(promptText)
    const next = await lineIterator.next()
    return next.done ? null : next.value
  }

  const printView = async () => {
    const viewer = await resolveCurrentViewer()
    const obs = await Effect.runPromise(inspector.observe(viewer))
    const viewerLabel =
      viewer._tag === "Player"
        ? `player:${viewer.playerId}`
        : viewer._tag.toLowerCase()

    console.log("\n" + "=".repeat(60))
    console.log(
      `${obs.gameId} v${obs.gameVersion} | view=${viewerLabel} | status=${obs.status} | rev=${obs.revision} | t=${obs.logicalTime}`
    )
    console.log("-".repeat(60))
    console.log(obs.formattedObservation)

    if (obs.status === "finished") {
      console.log("-".repeat(60))
      console.log(`GAME FINISHED: ${obs.outcome?.summary ?? "Done"}`)
      return { obs, viewer, flat: [] as const }
    }

    console.log("-".repeat(60))
    const flat: {
      readonly windowId: string
      readonly playerId: string
      readonly actionId: string
      readonly payload: Json
      readonly label: string
    }[] = []

    const firstWin = obs.pendingWindows[0]
    const firstWinSubs = firstWin?.submissions ?? {}
    const privilegedActive =
      firstWin?.mode === "simultaneous"
        ? firstWin.participants.find((p) => !Object.hasOwn(firstWinSubs, p)) ??
          firstWin.participants[0] ??
          null
        : firstWin?.participants[0] ?? null
    const actingPlayer =
      viewer._tag === "Player"
        ? viewer.playerId
        : viewer._tag === "Privileged"
          ? privilegedActive
          : null

    if (actingPlayer && obs.legalActions.length > 0) {
      console.log(`Pending decision for ${actingPlayer}:`)
      for (const group of obs.legalActions) {
        for (const p of group.payloads) {
          flat.push({
            windowId: group.windowId,
            playerId: actingPlayer,
            actionId: group.actionId,
            payload: p.payload,
            label: `${group.actionId} ${p.label}`
          })
        }
      }
      flat.forEach((choice, idx) => {
        console.log(`  [${idx + 1}] ${choice.label}`)
      })
    } else if (obs.pendingWindows.length > 0) {
      console.log(
        `Waiting on: ${obs.pendingWindows.map((w) => w.participants.join(",")).join("; ")} (no actions for ${viewerLabel})`
      )
    }

    return { obs, viewer, flat }
  }

  console.log(`Ludic Universal Inspector — ${game.id} v${game.version}`)
  console.log(`Type "help" for commands.\n`)

  try {
    let lastFlat: readonly {
      readonly windowId: string
      readonly playerId: string
      readonly actionId: string
      readonly payload: Json
      readonly label: string
    }[] = []

    const refresh = async () => {
      const res = await printView()
      lastFlat = res.flat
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

      if (cmd === "view") {
        if (!argText) {
          const cur = await resolveCurrentViewer()
          console.log(`Current viewer: ${JSON.stringify(cur)} (mode=${viewerMode === "auto" ? "auto" : "fixed"})`)
          continue
        }
        if (argText === "auto") {
          viewerMode = "auto"
        } else if (argText === "privileged") {
          viewerMode = Viewer.privileged
        } else if (argText === "public") {
          viewerMode = Viewer.public
        } else {
          viewerMode = Viewer.player(argText)
        }
        await refresh()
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
        const viewer = await resolveCurrentViewer()
        const evs = await Effect.runPromise(
          inspector.eventsFor(viewer, Number.isFinite(n) && n > 0 ? n : 10)
        )
        for (const e of evs) {
          console.log(`  #${e.seq} [t=${e.logicalTime}] ${e.type}: ${JSON.stringify(e.payload)}`)
        }
        continue
      }

      if (cmd === "snapshot") {
        const viewer = await resolveCurrentViewer()
        if (requiresPrivacyGuard && viewer._tag !== "Privileged") {
          console.log('Snapshot export requires privileged view (run "view privileged" first).')
          continue
        }
        const snap = await Effect.runPromise(inspector.exportSnapshot())
        console.log(snap)
        continue
      }

      if (cmd === "restore") {
        const viewer = await resolveCurrentViewer()
        if (requiresPrivacyGuard && viewer._tag !== "Privileged") {
          console.log('Snapshot restore requires privileged view (run "view privileged" first).')
          continue
        }
        if (!argText) {
          console.log("Usage: restore <json>")
          continue
        }
        const exit = await Effect.runPromiseExit(inspector.restoreSnapshot(argText))
        if (exit._tag === "Failure") {
          console.log(`Restore failed: ${formatFailure(exit.cause, viewer)}`)
        } else {
          console.log("Snapshot restored.")
          await refresh()
        }
        continue
      }

      if (cmd === "replay") {
        const viewer = await resolveCurrentViewer()
        if (requiresPrivacyGuard && viewer._tag !== "Privileged") {
          console.log('Replay diagnostics require privileged view (run "view privileged" first).')
          continue
        }
        const exit = await Effect.runPromiseExit(inspector.verifyReplay())
        if (exit._tag === "Failure") {
          console.log(`Replay verification failed: ${formatFailure(exit.cause, viewer)}`)
        } else {
          console.log(JSON.stringify(exit.value, null, 2))
        }
        continue
      }

      if (cmd === "ev") {
        const samples = rest[0] ? Number(rest[0]) : 50
        const count = Number.isFinite(samples) && samples > 0 ? samples : 50
        const viewer = await resolveCurrentViewer()

        if (requiresPrivacyGuard) {
          if (viewer._tag === "Public") {
            console.log(
              'Belief EV analysis requires a player view with a belief sampler or privileged view (run "view <playerId>" or "view privileged" first); refusing to use private observations from public view.'
            )
            continue
          }
          if (viewer._tag === "Player") {
            if (!options.belief && !hasHidden) {
              console.log(
                'EV analysis for games with private decisions requires a belief sampler or privileged view (run "view privileged" first).'
              )
              continue
            }
            const exit = await Effect.runPromiseExit(
              inspector.evaluateActionsFromObservation({
                playerId: viewer.playerId,
                ...(options.belief ? { belief: options.belief } : {}),
                samples: count,
                ...(options.observingPolicy ? { policy: options.observingPolicy } : {}),
                ...(options.evaluate ? { evaluate: options.evaluate } : {})
              })
            )
            if (exit._tag === "Failure") {
              console.log(`EV analysis failed: ${formatFailure(exit.cause, viewer)}`)
            } else if (exit.value === null) {
              console.log("No open decision window to evaluate.")
            } else {
              console.log(
                `Information-safe belief rollout comparison for ${exit.value.playerId} (${count} samples, belief=${exit.value.beliefModel}):`
              )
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
          // Privileged view explicitly opts into authoritative analysis below
        }

        const exit = await Effect.runPromiseExit(
          inspector.evaluateActions({
            samples: count,
            ...(viewer._tag === "Privileged" ? { privileged: true } : {}),
            ...(options.policy ? { policy: options.policy } : {}),
            ...(options.evaluate ? { evaluate: options.evaluate } : {})
          })
        )
        if (exit._tag === "Failure") {
          console.log(`EV analysis failed: ${formatFailure(exit.cause, viewer)}`)
        } else if (exit.value === null) {
          console.log("No open decision window to evaluate.")
        } else {
          console.log(`Paired rollout comparison for ${exit.value.playerId} (${count} samples, shared seeds):`)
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
        const count = Number.isFinite(samples) && samples > 0 ? samples : 50
        const viewer = await resolveCurrentViewer()

        if (requiresPrivacyGuard) {
          if (viewer._tag === "Public") {
            console.log(
              'Belief rollouts require a player view with a belief sampler or privileged view (run "view <playerId>" or "view privileged" first); refusing to use private observations from public view.'
            )
            continue
          }
          if (viewer._tag === "Player") {
            if (!options.belief && !hasHidden) {
              console.log(
                'Rollouts for games with private decisions require a belief sampler or privileged view (run "view privileged" first).'
              )
              continue
            }
            const exit = await Effect.runPromiseExit(
              inspector.runBeliefRollouts({
                playerId: viewer.playerId,
                ...(options.belief ? { belief: options.belief } : {}),
                samples: count,
                ...(options.observingPolicy ? { policy: options.observingPolicy } : {}),
                ...(options.evaluate ? { evaluate: options.evaluate } : {})
              })
            )
            if (exit._tag === "Failure") {
              console.log(`Rollout failed: ${formatFailure(exit.cause, viewer)}`)
            } else {
              const r = exit.value
              const s = r.stats
              const wr =
                r.winRate !== null ? ` | winRate=${(r.winRate * 100).toFixed(1)}%` : ""
              console.log(
                `Information-safe belief rollouts for ${r.perspectivePlayerId} (${s.samples} samples, belief=${r.assumptions.beliefModel}, policy=${r.assumptions.defaultPolicy}):`
              )
              console.log(
                `  mean=${s.mean.toFixed(3)} ± ${(1.96 * s.standardError).toFixed(3)} (95% CI [${s.ci95Low.toFixed(3)}, ${s.ci95High.toFixed(3)}])${wr} | completed=${r.completedSamples}, truncated=${r.truncatedSamples}`
              )
            }
            continue
          }
          // Privileged view explicitly opts into authoritative rollouts below
        }

        const v = await Effect.runPromise(inspector.view())
        const perspective =
          viewer._tag === "Player"
            ? viewer.playerId
            : (v.activePlayer ?? v.outcome?.winner)
        if (!perspective) {
          console.log("No player perspective available for rollouts.")
          continue
        }
        const exit = await Effect.runPromiseExit(
          inspector.runRollouts({
            perspectivePlayerId: perspective,
            samples: count,
            ...(viewer._tag === "Privileged" ? { privileged: true } : {}),
            ...(options.policy ? { policy: options.policy } : {}),
            ...(options.evaluate ? { evaluate: options.evaluate } : {})
          })
        )
        if (exit._tag === "Failure") {
          console.log(`Rollout failed: ${formatFailure(exit.cause, viewer)}`)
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

      if (cmd === "withdraw") {
        const viewer = await resolveCurrentViewer()
        const obs = await Effect.runPromise(inspector.observe(viewer))
        const win = obs.pendingWindows[0]
        const playerId =
          viewer._tag === "Player"
            ? viewer.playerId
            : viewer._tag === "Privileged"
              ? win?.participants[0] ?? null
              : null
        if (!win || !playerId) {
          console.log("No pending decision window available for current viewer.")
          continue
        }
        const exit = await Effect.runPromiseExit(
          inspector.withdraw({ windowId: win.windowId, playerId })
        )
        if (exit._tag === "Failure") {
          console.log(`Withdraw failed: ${formatFailure(exit.cause, viewer)}`)
        } else {
          console.log(`Withdrew submission for ${playerId}.`)
          await refresh()
        }
        continue
      }

      if (cmd === "deadline") {
        const viewer = await resolveCurrentViewer()
        const obs = await Effect.runPromise(inspector.observe(viewer))
        const win = obs.pendingWindows[0]
        if (!win) {
          console.log("No pending decision window.")
          continue
        }
        const parsedMs = rest[0] ? Number(rest[0]) : win.deadlineAtMs
        if (parsedMs === undefined || parsedMs === null || !Number.isSafeInteger(parsedMs)) {
          console.log("No deadline configured on window; pass an integer timestamp: deadline <ms>")
          continue
        }
        const exit = await Effect.runPromiseExit(
          inspector
            .triggerDeadline({ windowId: win.windowId, observedAtMs: parsedMs })
            .pipe(Effect.provide(chanceLayer))
        )
        if (exit._tag === "Failure") {
          console.log(`Deadline failed: ${formatFailure(exit.cause, viewer)}`)
        } else {
          await refresh()
        }
        continue
      }

      if (cmd === "submit") {
        const viewer = await resolveCurrentViewer()
        const obs = await Effect.runPromise(inspector.observe(viewer))
        const win = obs.pendingWindows[0]
        const playerId =
          viewer._tag === "Player"
            ? viewer.playerId
            : viewer._tag === "Privileged"
              ? win?.participants[0] ?? null
              : null
        if (!win || !playerId) {
          console.log("No pending decision window available for current viewer.")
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
              playerId,
              actionId,
              payload
            })
            .pipe(Effect.provide(chanceLayer))
        )
        if (submitExit._tag === "Failure") {
          console.log(`Submission failed: ${formatFailure(submitExit.cause, viewer)}`)
        } else {
          await refresh()
        }
        continue
      }

      if (cmd === "select") {
        const viewer = await resolveCurrentViewer()
        const obs = await Effect.runPromise(inspector.observe(viewer))
        const win = obs.pendingWindows[0]
        const playerId =
          viewer._tag === "Player"
            ? viewer.playerId
            : viewer._tag === "Privileged"
              ? win?.participants[0] ?? null
              : null
        if (!win || !playerId) {
          console.log("No pending decision window available for current viewer.")
          continue
        }
        const actionId = argText || win.allowedActions[0]!
        const partial: Record<string, Json> = {}
        let cancelled = false

        while (true) {
          const stepExit = await Effect.runPromiseExit(
            inspector.queryChoices(win.windowId, playerId, actionId, partial)
          )
          if (stepExit._tag === "Failure") {
            console.log(`Selection error: ${formatFailure(stepExit.cause, viewer)}`)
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
                playerId,
                actionId,
                payload: partial
              })
              .pipe(Effect.provide(chanceLayer))
          )
          if (submitExit._tag === "Failure") {
            console.log(`Submission failed: ${formatFailure(submitExit.cause, viewer)}`)
          } else {
            await refresh()
          }
        }
        continue
      }

      const num = Number(cmd)
      if (Number.isInteger(num) && num >= 1 && num <= lastFlat.length) {
        const viewer = await resolveCurrentViewer()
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
          console.log(`Action rejected: ${formatFailure(submitExit.cause, viewer)}`)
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
