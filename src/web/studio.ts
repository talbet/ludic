import type {
  ClientCommandResult,
  ClientObservation,
  ClientState,
  GameClient
} from "../client/index.js"
import type { Json } from "../core/types.js"

// ---------------------------------------------------------------------------
// HTML / Attribute Escaping (strict XSS safety for all rendered game data)
// ---------------------------------------------------------------------------

export const escapeStudioHtml = (input: string): string =>
  input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")

const escapeHtml = escapeStudioHtml

// ---------------------------------------------------------------------------
// Shared Flattened Action Descriptor (derived purely from ClientObservation)
// ---------------------------------------------------------------------------

export interface RenderableActionItem {
  readonly index: number
  readonly windowId: string
  readonly actionId: string
  readonly label: string
  readonly description: string
  readonly payload: Json
}

export const flattenLegalActions = (
  obs: ClientObservation<any> | null
): readonly RenderableActionItem[] => {
  if (!obs) return []
  const items: RenderableActionItem[] = []
  for (const group of obs.legalActions) {
    for (const choice of group.payloads) {
      items.push({
        index: items.length,
        windowId: group.windowId,
        actionId: group.actionId,
        label: choice.label,
        description: group.description,
        payload: choice.payload
      })
    }
  }
  return items
}

const formatViewerLabel = (obs: ClientObservation<any> | null): string => {
  if (!obs) return "None"
  if (obs.viewer._tag === "Player") return `Player: ${obs.viewer.playerId}`
  if (obs.viewer._tag === "Public") return "Spectator (Public)"
  return "Privileged (Dev)"
}

// ---------------------------------------------------------------------------
// Renderer 1: Schema-Driven Generic DOM Inspector (WEB-INSPECTOR)
// Zero game-specific rules — works for ANY Ludic game via GameClient!
// ---------------------------------------------------------------------------

export const renderDomInspectorHtml = <Obs = Json>(
  state: ClientState<Obs>
): string => {
  const obs = state.observation
  const actions = flattenLegalActions(obs)
  const caps = state.capabilities
  const badges: string[] = [
    `mode:${caps.mode}`,
    `conn:${state.connectionStatus}`,
    caps.isReadOnly ? "read-only" : "interactive",
    ...(caps.isIsolated ? ["isolated"] : []),
    ...(caps.canStepReplay ? ["replay"] : [])
  ]

  const headerHtml = `<header class="ludic-inspector-header">
  <div class="ludic-title">${escapeHtml(obs ? `${obs.gameId} v${obs.gameVersion}` : "Disconnected")}</div>
  <div class="ludic-viewer">${escapeHtml(formatViewerLabel(obs))}</div>
  <div class="ludic-badges">${badges.map((b) => `<span class="badge">${escapeHtml(b)}</span>`).join("")}</div>
  <div class="ludic-meta">Status: <strong>${escapeHtml(obs?.status ?? "none")}</strong> · Rev: <strong>${obs?.revision ?? 0}</strong> · LogicalTime: <strong>${obs?.logicalTime ?? 0}</strong></div>
</header>`

  const errorHtml = state.lastError
    ? `<div class="ludic-error" role="alert"><strong>${escapeHtml(state.lastError.code)}</strong>: ${escapeHtml(state.lastError.message)}</div>`
    : ""

  const outcomeHtml = obs?.outcome
    ? `<section class="ludic-outcome"><h3>Outcome</h3><p>${escapeHtml(obs.outcome.summary)} (winner: ${escapeHtml(obs.outcome.winner ?? "none")}, draw: ${String(obs.outcome.isDraw)})</p></section>`
    : ""

  const replayHtml = state.replay
    ? `<section class="ludic-replay" data-step="${state.replay.stepIndex}" data-total="${state.replay.totalSteps}">
  <h3>Replay Scrubber</h3>
  <div>Step ${state.replay.stepIndex} / ${state.replay.totalSteps}</div>
</section>`
    : ""

  const observationHtml = `<section class="ludic-observation">
  <h3>Observation</h3>
  <pre class="ludic-formatted">${escapeHtml(obs?.formattedObservation ?? "(no observation yet)")}</pre>
  <details><summary>Structured JSON</summary><pre>${escapeHtml(JSON.stringify(obs?.observation ?? null, null, 2))}</pre></details>
</section>`

  const windowsHtml = `<section class="ludic-windows">
  <h3>Pending Decision Windows (${obs?.pendingWindows.length ?? 0})</h3>
  <ul>${(obs?.pendingWindows ?? [])
    .map(
      (w) =>
        `<li><code>${escapeHtml(w.windowId)}</code> (${escapeHtml(w.mode ?? "single")}, ${escapeHtml(w.visibility ?? "public")}) — participants: ${escapeHtml(w.participants.join(", "))}${w.deadlineAtMs !== undefined && w.deadlineAtMs !== null ? ` · deadline: ${w.deadlineAtMs}` : ""}</li>`
    )
    .join("")}</ul>
</section>`

  const actionsHtml = `<section class="ludic-actions">
  <h3>Permitted Legal Actions (${actions.length})</h3>
  ${
    actions.length === 0
      ? `<p class="muted">${caps.isReadOnly ? "Read-only viewer (no submissions allowed)." : "No legal actions available for this viewer right now."}</p>`
      : `<div class="action-grid">${actions
          .map(
            (a) =>
              `<button type="button" class="ludic-action-btn" data-action-index="${a.index}" data-window-id="${escapeHtml(a.windowId)}" data-action-id="${escapeHtml(a.actionId)}"${caps.canSubmit ? "" : " disabled"}>${escapeHtml(a.label)}</button>`
          )
          .join("")}</div>`
  }
</section>`

  const eventsHtml = `<section class="ludic-events">
  <h3>Permitted Events (${obs?.events.length ?? 0})</h3>
  <ol>${(obs?.events ?? [])
    .slice(-20)
    .map(
      (ev) =>
        `<li>#${ev.seq} <code>${escapeHtml(ev.type)}</code> (${escapeHtml(ev.visibility?._tag ?? "Public")})</li>`
    )
    .join("")}</ol>
</section>`

  return `<div class="ludic-dom-inspector" data-renderer="dom-inspector">${headerHtml}${errorHtml}${outcomeHtml}${replayHtml}${observationHtml}${windowsHtml}${actionsHtml}${eventsHtml}</div>`
}

export interface HeadlessRendererController {
  readonly rendererId: "dom-inspector" | "svg-board"
  readonly render: () => string
  readonly listActions: () => readonly RenderableActionItem[]
  readonly triggerAction: (actionIndex: number) => Promise<ClientCommandResult>
  readonly triggerActionById: (actionId: string, predicate?: (payload: Json) => boolean) => Promise<ClientCommandResult>
}

export const createDomInspectorController = <Obs = Json>(
  client: GameClient<Obs>
): HeadlessRendererController => ({
  rendererId: "dom-inspector",
  render: () => renderDomInspectorHtml(client.getState()),
  listActions: () => flattenLegalActions(client.observe()),
  triggerAction: async (actionIndex) => {
    const obs = client.observe()
    const actions = flattenLegalActions(obs)
    const chosen = actions[actionIndex]
    if (!chosen || !obs) {
      return {
        ok: false,
        code: "InvalidActionIndex",
        message: `No legal action at index ${actionIndex}`
      }
    }
    return client.submit({
      windowId: chosen.windowId,
      actionId: chosen.actionId,
      payload: chosen.payload,
      expectedRevision: obs.revision
    })
  },
  triggerActionById: async (actionId, predicate) => {
    const obs = client.observe()
    const actions = flattenLegalActions(obs)
    const chosen = actions.find(
      (a) => a.actionId === actionId && (!predicate || predicate(a.payload))
    )
    if (!chosen || !obs) {
      return {
        ok: false,
        code: "ActionNotFound",
        message: `No legal action matching "${actionId}"`
      }
    }
    return client.submit({
      windowId: chosen.windowId,
      actionId: chosen.actionId,
      payload: chosen.payload,
      expectedRevision: obs.revision
    })
  }
})

// ---------------------------------------------------------------------------
// Renderer 2: Interactive SVG Renderer (WEB-RENDER)
// Consumes the EXACT same GameClient protocol with ZERO rules logic!
// ---------------------------------------------------------------------------

const isTicTacToeBoard = (obs: unknown): obs is { readonly board: readonly (string | null)[]; readonly activePlayer?: string } => {
  if (obs === null || typeof obs !== "object" || Array.isArray(obs)) return false
  const rec = obs as Record<string, unknown>
  return Array.isArray(rec["board"]) && rec["board"].length === 9
}

const isAuctionObservation = (
  obs: unknown
): obs is {
  readonly balances?: Readonly<Record<string, number>>
  readonly currentLot?: unknown
  readonly currentAuction?: unknown
  readonly round?: number
} => {
  if (obs === null || typeof obs !== "object" || Array.isArray(obs)) return false
  const rec = obs as Record<string, unknown>
  return (
    typeof rec["balances"] === "object" &&
    rec["balances"] !== null &&
    !Array.isArray(rec["balances"])
  )
}

export const renderSvgBoardHtml = <Obs = Json>(
  state: ClientState<Obs>
): string => {
  const obs = state.observation
  const actions = flattenLegalActions(obs)
  const canSubmit = state.capabilities.canSubmit && !state.capabilities.isReadOnly

  if (!obs) {
    return `<svg class="ludic-svg-renderer" data-renderer="svg-board" viewBox="0 0 480 200" xmlns="http://www.w3.org/2000/svg"><rect width="480" height="200" fill="#111827" rx="12"/><text x="240" y="105" text-anchor="middle" fill="#9ca3af" font-size="16">Waiting for observation...</text></svg>`
  }

  // Visual Layout A: 3x3 Grid Board (e.g. Tic-Tac-Toe) — interactivity derived strictly from legalActions!
  if (isTicTacToeBoard(obs.observation)) {
    const board = obs.observation.board
    const actionByCell = new Map<number, RenderableActionItem>()
    for (const a of actions) {
      if (a.payload && typeof a.payload === "object" && !Array.isArray(a.payload)) {
        const rec = a.payload as Record<string, unknown>
        const idx =
          typeof rec["index"] === "number"
            ? rec["index"]
            : typeof rec["row"] === "number" && typeof rec["col"] === "number"
              ? rec["row"] * 3 + rec["col"]
              : -1
        if (idx >= 0 && idx < 9) {
          actionByCell.set(idx, a)
        }
      }
    }

    const cells: string[] = []
    for (let i = 0; i < 9; i++) {
      const col = i % 3
      const row = Math.floor(i / 3)
      const x = 30 + col * 100
      const y = 50 + row * 100
      const mark = board[i]
      const act = actionByCell.get(i)
      const interactive = Boolean(act && canSubmit)
      const fill = interactive ? "#1e293b" : "#0f172a"
      const stroke = interactive ? "#38bdf8" : "#334155"
      const glyph =
        mark === "X"
          ? `<path d="M ${x + 24} ${y + 24} L ${x + 76} ${y + 76} M ${x + 76} ${y + 24} L ${x + 24} ${y + 76}" stroke="#f472b6" stroke-width="8" stroke-linecap="round"/>`
          : mark === "O"
            ? `<circle cx="${x + 50}" cy="${y + 50}" r="28" fill="none" stroke="#34d399" stroke-width="8"/>`
            : interactive
              ? `<text x="${x + 50}" y="${y + 56}" text-anchor="middle" fill="#7dd3fc" font-size="14">${escapeHtml(act!.label)}</text>`
              : ""
      cells.push(
        `<g class="svg-cell${interactive ? " interactive" : ""}" data-cell="${i}"${
          act ? ` data-action-index="${act.index}"` : ""
        }><rect x="${x}" y="${y}" width="92" height="92" rx="10" fill="${fill}" stroke="${stroke}" stroke-width="2"/>${glyph}</g>`
      )
    }

    return `<svg class="ludic-svg-renderer" data-renderer="svg-board" data-layout="grid-3x3" viewBox="0 0 360 390" xmlns="http://www.w3.org/2000/svg">
  <rect width="360" height="390" fill="#020617" rx="14"/>
  <text x="180" y="30" text-anchor="middle" fill="#e2e8f0" font-size="15" font-weight="600">${escapeHtml(obs.gameId)} · ${escapeHtml(formatViewerLabel(obs))} · rev ${obs.revision}</text>
  ${cells.join("\n  ")}
  <text x="180" y="372" text-anchor="middle" fill="#94a3b8" font-size="12">${escapeHtml(obs.outcome ? obs.outcome.summary : `Status: ${obs.status} · Legal moves: ${actions.length}`)}</text>
</svg>`
  }

  // Visual Layout B: Auction Stage (e.g. Modern Art / Sealed Auction) — derived strictly from observation + legalActions!
  if (isAuctionObservation(obs.observation)) {
    const balances = Object.entries(obs.observation.balances ?? {})
    const balanceCards = balances
      .map(([pid, amt], idx) => {
        const bx = 24 + idx * 145
        return `<g data-player="${escapeHtml(pid)}"><rect x="${bx}" y="52" width="132" height="58" rx="8" fill="#1e293b" stroke="#475569"/><text x="${bx + 12}" y="75" fill="#e2e8f0" font-size="13" font-weight="600">${escapeHtml(pid)}</text><text x="${bx + 12}" y="96" fill="#fbbf24" font-size="14">$${escapeHtml(String(amt))}</text></g>`
      })
      .join("\n  ")

    const shownActions = actions.slice(0, 12)
    const chips = shownActions
      .map((a, idx) => {
        const col = idx % 4
        const row = Math.floor(idx / 4)
        const cx = 24 + col * 112
        const cy = 148 + row * 46
        return `<g class="svg-bid-chip${canSubmit ? " interactive" : ""}" data-action-index="${a.index}"><rect x="${cx}" y="${cy}" width="104" height="36" rx="8" fill="${canSubmit ? "#0369a1" : "#1e293b"}" stroke="#38bdf8"/><text x="${cx + 52}" y="${cy + 22}" text-anchor="middle" fill="#f8fafc" font-size="11">${escapeHtml(a.label.slice(0, 16))}</text></g>`
      })
      .join("\n  ")

    return `<svg class="ludic-svg-renderer" data-renderer="svg-board" data-layout="auction-stage" viewBox="0 0 500 320" xmlns="http://www.w3.org/2000/svg">
  <rect width="500" height="320" fill="#020617" rx="14"/>
  <text x="250" y="30" text-anchor="middle" fill="#e2e8f0" font-size="15" font-weight="600">${escapeHtml(obs.gameId)} · ${escapeHtml(formatViewerLabel(obs))} · rev ${obs.revision}</text>
  ${balanceCards}
  <text x="24" y="134" fill="#94a3b8" font-size="12">Legal Actions (${actions.length}${actions.length > shownActions.length ? `, showing ${shownActions.length}` : ""})</text>
  ${chips}
  <text x="250" y="302" text-anchor="middle" fill="#94a3b8" font-size="12">${escapeHtml(obs.outcome ? obs.outcome.summary : `Windows: ${obs.pendingWindows.length} · Status: ${obs.status}`)}</text>
</svg>`
  }

  // Visual Layout C: Universal SVG Action Node Canvas for ANY registered Ludic game
  const nodes = actions.slice(0, 10).map((a, idx) => {
    const col = idx % 2
    const row = Math.floor(idx / 2)
    const nx = 24 + col * 224
    const ny = 64 + row * 44
    return `<g class="svg-action-node${canSubmit ? " interactive" : ""}" data-action-index="${a.index}"><rect x="${nx}" y="${ny}" width="210" height="34" rx="8" fill="${canSubmit ? "#1d4ed8" : "#1e293b"}" stroke="#60a5fa"/><text x="${nx + 105}" y="${ny + 21}" text-anchor="middle" fill="#f8fafc" font-size="11">${escapeHtml(a.label.slice(0, 28))}</text></g>`
  })
  return `<svg class="ludic-svg-renderer" data-renderer="svg-board" data-layout="generic-nodes" viewBox="0 0 480 320" xmlns="http://www.w3.org/2000/svg">
  <rect width="480" height="320" fill="#020617" rx="14"/>
  <text x="240" y="32" text-anchor="middle" fill="#e2e8f0" font-size="15" font-weight="600">${escapeHtml(obs.gameId)} · ${escapeHtml(formatViewerLabel(obs))} · rev ${obs.revision}</text>
  ${nodes.join("\n  ")}
  <text x="240" y="302" text-anchor="middle" fill="#94a3b8" font-size="12">${escapeHtml(obs.outcome ? obs.outcome.summary : `Status: ${obs.status} · Legal actions: ${actions.length}`)}</text>
</svg>`
}

export const createSvgRendererController = <Obs = Json>(
  client: GameClient<Obs>
): HeadlessRendererController => ({
  rendererId: "svg-board",
  render: () => renderSvgBoardHtml(client.getState()),
  listActions: () => flattenLegalActions(client.observe()),
  triggerAction: async (actionIndex) => {
    const obs = client.observe()
    const actions = flattenLegalActions(obs)
    const chosen = actions[actionIndex]
    if (!chosen || !obs) {
      return {
        ok: false,
        code: "InvalidActionIndex",
        message: `No legal action at index ${actionIndex}`
      }
    }
    return client.submit({
      windowId: chosen.windowId,
      actionId: chosen.actionId,
      payload: chosen.payload,
      expectedRevision: obs.revision
    })
  },
  triggerActionById: async (actionId, predicate) => {
    const obs = client.observe()
    const actions = flattenLegalActions(obs)
    const chosen = actions.find(
      (a) => a.actionId === actionId && (!predicate || predicate(a.payload))
    )
    if (!chosen || !obs) {
      return {
        ok: false,
        code: "ActionNotFound",
        message: `No legal action matching "${actionId}"`
      }
    }
    return client.submit({
      windowId: chosen.windowId,
      actionId: chosen.actionId,
      payload: chosen.payload,
      expectedRevision: obs.revision
    })
  }
})

// ---------------------------------------------------------------------------
// Standalone Web Studio Shell HTML (served at `/` by startLudicServer)
// ---------------------------------------------------------------------------

export interface StudioShellRenderOptions {
  readonly title: string
  readonly games: readonly {
    readonly gameId: string
    readonly version: string
    readonly description: string
    readonly seatIds: readonly string[]
  }[]
  readonly scenarios: readonly {
    readonly id: string
    readonly name: string
    readonly description: string
    readonly gameId: string
  }[]
  readonly bots: readonly string[]
  readonly defaultScenarioId?: string
}

export const renderStudioShellHtml = (options: StudioShellRenderOptions): string => {
  const bootstrapJson = JSON.stringify({
    games: options.games,
    scenarios: options.scenarios,
    bots: options.bots,
    defaultScenarioId: options.defaultScenarioId ?? null
  }).replaceAll("<", "\\u003c")

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(options.title)}</title>
  <style>
    :root { color-scheme: dark; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
    body { margin: 0; background: #020617; color: #e2e8f0; }
    header.top { display: flex; justify-content: space-between; align-items: center; padding: 14px 20px; background: #0f172a; border-bottom: 1px solid #1e293b; }
    main { display: grid; grid-template-columns: 320px 1fr; gap: 16px; padding: 16px; max-width: 1280px; margin: 0 auto; }
    .panel { background: #0f172a; border: 1px solid #1e293b; border-radius: 12px; padding: 14px; }
    button, select, input { background: #1e293b; color: #f8fafc; border: 1px solid #334155; border-radius: 8px; padding: 6px 10px; font-size: 13px; cursor: pointer; }
    button:hover { border-color: #38bdf8; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 10px; }
    .action-grid { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; background: #1e293b; color: #7dd3fc; font-size: 11px; margin-right: 4px; }
    pre { background: #020617; padding: 10px; border-radius: 8px; overflow: auto; font-size: 12px; }
    .svg-cell.interactive, .svg-bid-chip.interactive, .svg-action-node.interactive { cursor: pointer; }
    .ludic-error { background: #450a0a; border: 1px solid #dc2626; padding: 8px 10px; border-radius: 8px; margin: 8px 0; }
  </style>
</head>
<body>
  <header class="top">
    <strong>${escapeHtml(options.title)}</strong>
    <div class="row" style="margin:0">
      <label>Renderer:
        <select id="renderer-select">
          <option value="dom">DOM Universal Inspector</option>
          <option value="svg">Interactive SVG Board</option>
        </select>
      </label>
      <button id="reconnect-btn" type="button">Reconnect</button>
    </div>
  </header>
  <main>
    <aside class="panel">
      <h3>Lobby &amp; Scenarios</h3>
      <div class="row">
        <select id="game-select"></select>
        <button id="create-bot-match-btn" type="button">Play vs Bot</button>
      </div>
      <div class="row">
        <select id="scenario-select"></select>
        <button id="load-scenario-btn" type="button">Load Scenario</button>
      </div>
      <div id="seat-switcher" class="row"></div>
      <div id="connection-meta" style="font-size:12px;color:#94a3b8;"></div>
    </aside>
    <section class="panel">
      <div id="stage-root">Create a match or load a scenario to connect via WebSocket GameClient.</div>
    </section>
  </main>
  <script type="module">
    const BOOT = ${bootstrapJson};
    const gameSelect = document.getElementById('game-select');
    const scenarioSelect = document.getElementById('scenario-select');
    const rendererSelect = document.getElementById('renderer-select');
    const stageRoot = document.getElementById('stage-root');
    const seatSwitcher = document.getElementById('seat-switcher');
    const connMeta = document.getElementById('connection-meta');

    for (const g of BOOT.games) {
      const opt = document.createElement('option');
      opt.value = g.gameId;
      opt.textContent = g.gameId + ' (' + g.seatIds.join(', ') + ')';
      gameSelect.appendChild(opt);
    }
    for (const s of BOOT.scenarios) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.name + ' [' + s.gameId + ']';
      scenarioSelect.appendChild(opt);
    }

    let ws = null;
    let connGen = 0;
    let currentMatchId = null;
    let currentToken = null;
    let lastObs = null;
    let lastError = null;
    let progressiveState = null; // { windowId, actionId, partial, nextStep }
    let cmdSeq = 0;

    function esc(s) {
      return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }

    function flattenActions(obs) {
      if (!obs) return [];
      const out = [];
      for (const g of obs.legalActions || []) {
        for (const p of g.payloads || []) {
          out.push({ index: out.length, windowId: g.windowId, actionId: g.actionId, label: p.label, payload: p.payload });
        }
      }
      return out;
    }

    function submitAction(item) {
      if (!ws || ws.readyState !== 1 || !lastObs) return;
      cmdSeq += 1;
      progressiveState = null;
      ws.send(JSON.stringify({
        _tag: 'SubmitCommand',
        commandId: 'studio-' + Date.now() + '-' + cmdSeq,
        windowId: item.windowId,
        actionId: item.actionId,
        payload: item.payload,
        expectedRevision: lastObs.revision
      }));
    }

    function queryProgressiveChoices(windowId, actionId, partial) {
      if (!ws || ws.readyState !== 1) return;
      cmdSeq += 1;
      const requestId = 'studio-choices-' + cmdSeq;
      progressiveState = { requestId, windowId, actionId, partial: { ...(partial || {}) }, nextStep: null };
      ws.send(JSON.stringify({
        _tag: 'QueryActionChoices',
        requestId,
        windowId,
        actionId,
        partial: progressiveState.partial
      }));
    }

    function renderSvgForObs(obs, actions) {
      const canSubmit = !obs.capabilities || obs.capabilities.canSubmit !== false;
      if (obs.observation && Array.isArray(obs.observation.board) && obs.observation.board.length === 9) {
        const byCell = new Map();
        actions.forEach((a) => {
          const p = a.payload || {};
          const idx = typeof p.index === 'number' ? p.index : (typeof p.row === 'number' && typeof p.col === 'number' ? p.row * 3 + p.col : -1);
          if (idx >= 0 && idx < 9) byCell.set(idx, a);
        });
        let cells = '';
        for (let i = 0; i < 9; i++) {
          const x = 30 + (i % 3) * 100, y = 50 + Math.floor(i / 3) * 100;
          const m = obs.observation.board[i];
          const act = byCell.get(i);
          const interactive = Boolean(act && canSubmit);
          cells += '<g class="svg-cell' + (interactive ? ' interactive' : '') + '" data-idx="' + (interactive ? act.index : -1) + '">';
          cells += '<rect x="' + x + '" y="' + y + '" width="92" height="92" rx="10" fill="' + (interactive ? '#1e293b' : '#0f172a') + '" stroke="' + (interactive ? '#38bdf8' : '#334155') + '" stroke-width="2"/>';
          if (m) cells += '<text x="' + (x+46) + '" y="' + (y+60) + '" text-anchor="middle" fill="#f472b6" font-size="38">' + esc(m) + '</text>';
          else if (interactive) cells += '<text x="' + (x+46) + '" y="' + (y+52) + '" text-anchor="middle" fill="#7dd3fc" font-size="13">' + esc(act.label) + '</text>';
          cells += '</g>';
        }
        return '<svg data-renderer="svg-board" data-layout="grid-3x3" viewBox="0 0 360 390" style="max-width:420px;width:100%"><rect width="360" height="390" fill="#020617" rx="14"/><text x="180" y="30" text-anchor="middle" fill="#e2e8f0" font-size="14">' + esc(obs.gameId + ' · rev ' + obs.revision) + '</text>' + cells + '</svg>';
      }
      if (obs.observation && obs.observation.balances && typeof obs.observation.balances === 'object' && !Array.isArray(obs.observation.balances)) {
        const balances = Object.entries(obs.observation.balances).map(([pid, amt], idx) => {
          const bx = 24 + idx * 145;
          return '<g><rect x="' + bx + '" y="52" width="132" height="58" rx="8" fill="#1e293b" stroke="#475569"/><text x="' + (bx+12) + '" y="75" fill="#e2e8f0" font-size="13">' + esc(pid) + '</text><text x="' + (bx+12) + '" y="96" fill="#fbbf24" font-size="14">$' + esc(amt) + '</text></g>';
        }).join('');
        const chips = actions.slice(0, 12).map((a, idx) => {
          const cx = 24 + (idx % 4) * 112, cy = 148 + Math.floor(idx / 4) * 46;
          return '<g class="svg-bid-chip' + (canSubmit ? ' interactive' : '') + '" data-idx="' + (canSubmit ? a.index : -1) + '"><rect x="' + cx + '" y="' + cy + '" width="104" height="36" rx="8" fill="' + (canSubmit ? '#0369a1' : '#1e293b') + '" stroke="#38bdf8"/><text x="' + (cx+52) + '" y="' + (cy+22) + '" text-anchor="middle" fill="#f8fafc" font-size="11">' + esc(a.label.slice(0, 16)) + '</text></g>';
        }).join('');
        return '<svg data-renderer="svg-board" data-layout="auction-stage" viewBox="0 0 500 320" style="max-width:520px;width:100%"><rect width="500" height="320" fill="#020617" rx="14"/><text x="250" y="30" text-anchor="middle" fill="#e2e8f0" font-size="14">' + esc(obs.gameId + ' · rev ' + obs.revision) + '</text>' + balances + chips + '</svg>';
      }
      const nodes = actions.slice(0, 10).map((a, idx) => {
        const nx = 24 + (idx % 2) * 224, ny = 64 + Math.floor(idx / 2) * 44;
        return '<g class="svg-action-node' + (canSubmit ? ' interactive' : '') + '" data-idx="' + (canSubmit ? a.index : -1) + '"><rect x="' + nx + '" y="' + ny + '" width="210" height="34" rx="8" fill="' + (canSubmit ? '#1d4ed8' : '#1e293b') + '" stroke="#60a5fa"/><text x="' + (nx+105) + '" y="' + (ny+21) + '" text-anchor="middle" fill="#f8fafc" font-size="11">' + esc(a.label.slice(0, 28)) + '</text></g>';
      }).join('');
      return '<svg data-renderer="svg-board" data-layout="generic-nodes" viewBox="0 0 480 320" style="max-width:520px;width:100%"><rect width="480" height="320" fill="#020617" rx="14"/><text x="240" y="32" text-anchor="middle" fill="#e2e8f0" font-size="14">' + esc(obs.gameId + ' · rev ' + obs.revision) + '</text>' + nodes + '</svg>';
    }

    function render() {
      if (!lastObs) {
        stageRoot.innerHTML = '<div style="color:#94a3b8">Connecting...</div>';
        return;
      }
      const actions = flattenActions(lastObs);
      const mode = rendererSelect.value;
      const errHtml = lastError ? '<div class="ludic-error">' + esc(lastError.code + ': ' + lastError.message) + '</div>' : '';

      if (mode === 'svg') {
        stageRoot.innerHTML = errHtml + renderSvgForObs(lastObs, actions);
        stageRoot.querySelectorAll('[data-idx]').forEach((el) => {
          const idx = Number(el.getAttribute('data-idx'));
          if (idx >= 0) el.addEventListener('click', () => submitAction(actions[idx]));
        });
        return;
      }

      const uniqueActions = [];
      const seenActionKeys = new Set();
      for (const w of lastObs.pendingWindows || []) {
        for (const aid of w.allowedActions || []) {
          const k = w.windowId + ':' + aid;
          if (!seenActionKeys.has(k)) {
            seenActionKeys.add(k);
            uniqueActions.push({ windowId: w.windowId, actionId: aid });
          }
        }
      }

      let progressiveHtml = '';
      if (progressiveState && progressiveState.nextStep) {
        progressiveHtml = '<div class="panel" style="margin-top:10px"><strong>Progressive choice (' + esc(progressiveState.actionId) + ' → ' + esc(progressiveState.nextStep.name) + '):</strong><div class="action-grid">' +
          (progressiveState.nextStep.options || []).map((opt, idx) => '<button type="button" data-prog-opt="' + idx + '">' + esc(opt.label) + '</button>').join('') +
          '</div></div>';
      }

      stageRoot.innerHTML = errHtml +
        '<div><strong>' + esc(lastObs.gameId) + '</strong> · Status: ' + esc(lastObs.status) + ' · Rev: ' + lastObs.revision + '</div>' +
        '<pre>' + esc(lastObs.formattedObservation) + '</pre>' +
        '<div class="action-grid">' + actions.map((a) => '<button type="button" data-idx="' + a.index + '">' + esc(a.label) + '</button>').join('') + '</div>' +
        (uniqueActions.length > 0 ? '<div class="row" style="margin-top:10px"><span style="font-size:12px;color:#94a3b8">Step-by-step QueryActionChoices:</span>' + uniqueActions.map((u, i) => '<button type="button" data-query-idx="' + i + '">Build ' + esc(u.actionId) + '</button>').join('') + '</div>' : '') +
        progressiveHtml;

      stageRoot.querySelectorAll('button[data-idx]').forEach((btn) => {
        btn.addEventListener('click', () => submitAction(actions[Number(btn.getAttribute('data-idx'))]));
      });
      stageRoot.querySelectorAll('button[data-query-idx]').forEach((btn) => {
        const u = uniqueActions[Number(btn.getAttribute('data-query-idx'))];
        btn.addEventListener('click', () => queryProgressiveChoices(u.windowId, u.actionId, {}));
      });
      stageRoot.querySelectorAll('button[data-prog-opt]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const opt = progressiveState.nextStep.options[Number(btn.getAttribute('data-prog-opt'))];
          const nextPartial = { ...progressiveState.partial, [progressiveState.nextStep.name]: opt.value };
          queryProgressiveChoices(progressiveState.windowId, progressiveState.actionId, nextPartial);
        });
      });
    }

    function connectWs(matchId, token) {
      // Increment generation and clear prior seat state before replacing socket (S6)
      const myGen = ++connGen;
      if (ws) {
        const old = ws;
        ws = null;
        try { old.close(1000, 'switch'); } catch {}
      }
      currentMatchId = matchId;
      currentToken = token;
      lastObs = null;
      lastError = null;
      progressiveState = null;
      render();

      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const sock = new WebSocket(proto + '//' + location.host + '/ws');
      ws = sock;
      sock.addEventListener('open', () => {
        if (myGen !== connGen || ws !== sock) return;
        connMeta.textContent = 'Authenticating for match ' + matchId + '...';
        sock.send(JSON.stringify({ _tag: 'Auth', matchId, token }));
      });
      sock.addEventListener('message', (ev) => {
        if (myGen !== connGen || ws !== sock) return;
        const msg = JSON.parse(ev.data);
        if (msg._tag === 'SnapshotSync' || msg._tag === 'EventsBatch') {
          if (msg._tag === 'SnapshotSync') {
            connMeta.textContent = 'Connected to match ' + matchId;
          }
          lastObs = msg._tag === 'EventsBatch' && lastObs ? { ...lastObs, ...msg } : msg;
          render();
        } else if (msg._tag === 'ActionChoicesReply' && progressiveState && msg.requestId === progressiveState.requestId) {
          if (msg.result && msg.result.complete) {
            submitAction({ windowId: progressiveState.windowId, actionId: progressiveState.actionId, payload: msg.result.partial });
          } else if (msg.result && msg.result.nextStep) {
            progressiveState.nextStep = msg.result.nextStep;
            render();
          }
        } else if (msg._tag === 'ErrorReply') {
          lastError = { code: msg.code, message: msg.message };
          render();
        }
      });
      sock.addEventListener('close', () => {
        if (myGen !== connGen || ws !== sock) return;
        connMeta.textContent = 'Disconnected from match ' + matchId;
      });
    }

    rendererSelect.addEventListener('change', render);
    document.getElementById('reconnect-btn').addEventListener('click', () => {
      if (currentMatchId && currentToken) connectWs(currentMatchId, currentToken);
    });

    document.getElementById('create-bot-match-btn').addEventListener('click', async () => {
      const gameId = gameSelect.value;
      const g = BOOT.games.find((x) => x.gameId === gameId);
      const created = await fetch('/api/lobbies', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gameId, hostClientId: 'studio-human' })
      }).then((r) => r.json());
      await fetch('/api/lobbies/' + encodeURIComponent(created.lobby.lobbyId) + '/ready', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: created.hostToken, ready: true })
      });
      for (const sid of g.seatIds.slice(1)) {
        await fetch('/api/lobbies/' + encodeURIComponent(created.lobby.lobbyId) + '/bot', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hostToken: created.hostToken, seatId: sid, botId: 'first-legal' })
        });
      }
      await fetch('/api/lobbies/' + encodeURIComponent(created.lobby.lobbyId) + '/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hostToken: created.hostToken })
      });
      seatSwitcher.innerHTML = '';
      connectWs(created.lobby.matchId, created.hostToken);
    });

    document.getElementById('load-scenario-btn').addEventListener('click', async () => {
      const scenarioId = scenarioSelect.value;
      if (!scenarioId) return;
      const started = await fetch('/api/scenarios/' + encodeURIComponent(scenarioId) + '/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hostClientId: 'studio-host' })
      }).then((r) => r.json());
      seatSwitcher.innerHTML = '';
      for (const [sid, tok] of Object.entries(started.seatTokens)) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = 'View ' + sid;
        b.addEventListener('click', () => connectWs(started.match.matchId, tok));
        seatSwitcher.appendChild(b);
      }
      const specBtn = document.createElement('button');
      specBtn.type = 'button';
      specBtn.textContent = 'Spectator';
      specBtn.addEventListener('click', () => connectWs(started.match.matchId, started.spectatorToken));
      seatSwitcher.appendChild(specBtn);
      const firstToken = Object.values(started.seatTokens)[0] || started.spectatorToken;
      connectWs(started.match.matchId, firstToken);
    });

    if (BOOT.defaultScenarioId) {
      scenarioSelect.value = BOOT.defaultScenarioId;
      document.getElementById('load-scenario-btn').click();
    }
  </script>
</body>
</html>`
}
