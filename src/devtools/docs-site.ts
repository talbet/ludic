import {
  inspectGame,
  type GameDefinition,
  type GameManifest
} from "../core/definition.js"
import { formatDependencyGraphMermaid } from "../events/index.js"
import { formatFlowProgram } from "../flow/index.js"
import { projectGameDsl } from "../ir/index.js"

// ---------------------------------------------------------------------------
// Local Static API Documentation Site Generator (Pure, Zero-Dependency)
// ---------------------------------------------------------------------------

export type ApiSymbolKind = "function" | "const" | "class" | "interface" | "type"

export interface ApiSymbolDoc {
  readonly name: string
  readonly kind: ApiSymbolKind
  readonly module: string
  readonly sourceFile: string
  readonly signature: string
  readonly description: string
}

export interface ApiModuleInput {
  readonly id: string
  readonly title: string
  readonly importPath: string
  readonly summary: string
  readonly dtsFiles: readonly { readonly fileName: string; readonly content: string }[]
}

export interface DocsSiteInput {
  readonly packageName: string
  readonly packageVersion: string
  readonly description: string
  readonly modules: readonly ApiModuleInput[]
  readonly games: readonly GameDefinition<any, any>[]
  readonly guideMarkdown: string
  readonly planMarkdown: string
  readonly llmsText: string
  readonly llmsFullText?: string
  readonly primitiveCatalogJson?: string
}

export interface GeneratedDocsSite {
  /** Map of relative file path (e.g. `"index.html"`, `"modules/core.html"`) to UTF-8 content. */
  readonly files: Readonly<Record<string, string>>
  readonly stats: {
    readonly moduleCount: number
    readonly symbolCount: number
    readonly gameCount: number
    readonly pageCount: number
  }
}

export const escapeHtml = (raw: string): string =>
  raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")

const slugify = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")

const cleanJsDoc = (raw: string): string =>
  raw
    .replace(/^\/\*\*/, "")
    .replace(/\*\/$/, "")
    .split("\n")
    .map((line) => line.replace(/^\s*\*\s?/, ""))
    .join("\n")
    .trim()

/**
 * Extracts exported API symbols, signatures, and preceding JSDoc comments from
 * TypeScript declaration (`.d.ts`) text without external parser dependencies.
 */
export const extractApiSymbolsFromDts = (
  moduleId: string,
  sourceFile: string,
  dtsContent: string
): readonly ApiSymbolDoc[] => {
  const lines = dtsContent.split("\n")
  const symbols: ApiSymbolDoc[] = []
  let pendingDocLines: string[] | null = null
  let inDocComment = false
  let inSkipBlockComment = false
  let lastDoc = ""

  const declRegex =
    /^export\s+(?:declare\s+)?(function|const|class|interface|type)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!
    while (inSkipBlockComment) {
      const endIdx = line.indexOf("*/")
      if (endIdx === -1) {
        line = ""
        break
      }
      inSkipBlockComment = false
      const afterClose = line.slice(endIdx + 2)
      const nextOpen = afterClose.indexOf("/*")
      if (
        nextOpen >= 0 &&
        afterClose.slice(0, nextOpen).trim() === "" &&
        !afterClose.slice(nextOpen).startsWith("/**")
      ) {
        inSkipBlockComment = true
        line = afterClose.slice(nextOpen + 2)
      } else {
        line = afterClose
      }
    }
    let trimmed = line.trim()

    if (!inDocComment && trimmed.startsWith("/*") && !trimmed.startsWith("/**")) {
      inSkipBlockComment = true
      let rest = trimmed.slice(2)
      while (inSkipBlockComment) {
        const endIdx = rest.indexOf("*/")
        if (endIdx === -1) {
          rest = ""
          break
        }
        inSkipBlockComment = false
        const afterClose = rest.slice(endIdx + 2)
        const nextOpen = afterClose.indexOf("/*")
        if (
          nextOpen >= 0 &&
          afterClose.slice(0, nextOpen).trim() === "" &&
          !afterClose.slice(nextOpen).startsWith("/**")
        ) {
          inSkipBlockComment = true
          rest = afterClose.slice(nextOpen + 2)
        } else {
          rest = afterClose
        }
      }
      if (!rest.trim()) continue
      line = rest
      trimmed = line.trim()
    }

    if (trimmed.startsWith("/**")) {
      inDocComment = true
      pendingDocLines = [trimmed]
      if (trimmed.endsWith("*/") && trimmed.length >= 5) {
        inDocComment = false
        lastDoc = cleanJsDoc(pendingDocLines.join("\n"))
        pendingDocLines = null
      }
      continue
    }

    if (inDocComment && pendingDocLines) {
      pendingDocLines.push(trimmed)
      if (trimmed.endsWith("*/")) {
        inDocComment = false
        lastDoc = cleanJsDoc(pendingDocLines.join("\n"))
        pendingDocLines = null
      }
      continue
    }

    if (trimmed === "" || trimmed.startsWith("//")) {
      continue
    }

    const match = declRegex.exec(trimmed)
    if (!match) {
      // Non-matching top-level line resets stale JSDoc so it doesn't attach to a distant export
      if (!trimmed.startsWith("import ") && !trimmed.startsWith("export {") && !trimmed.startsWith("export type {")) {
        lastDoc = ""
      }
      continue
    }

    const kind = match[1] as ApiSymbolKind
    const name = match[2]!
    const doc = lastDoc
    lastDoc = ""

    // Capture full balanced multi-line declaration block (skipping block & line comments)
    const sigLines: string[] = [line]
    let braceDepth = 0
    let parenDepth = 0
    let angleDepth = 0
    let inBlockComment = false
    let unclosedBlockCommentStart = -1

    const scanLine = (text: string): string => {
      let inStr: string | null = null
      let codeOnly = ""
      unclosedBlockCommentStart = inBlockComment ? 0 : -1
      for (let c = 0; c < text.length; c++) {
        const ch = text[c]!
        const next = text[c + 1] ?? ""
        const prev = c > 0 ? text[c - 1] : ""
        if (inBlockComment) {
          if (ch === "*" && next === "/") {
            inBlockComment = false
            unclosedBlockCommentStart = -1
            c += 1
          }
          continue
        }
        if (inStr) {
          codeOnly += ch
          if (ch === inStr && prev !== "\\") inStr = null
          continue
        }
        if (ch === "/" && next === "/") {
          break
        }
        if (ch === "/" && next === "*") {
          inBlockComment = true
          unclosedBlockCommentStart = c
          c += 1
          continue
        }
        codeOnly += ch
        if (ch === '"' || ch === "'" || ch === "`") {
          inStr = ch
          continue
        }
        if (ch === "{") braceDepth++
        else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1)
        else if (ch === "(") parenDepth++
        else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1)
        else if (ch === "<" && next !== "=") angleDepth++
        else if (ch === ">" && prev !== "=") angleDepth = Math.max(0, angleDepth - 1)
      }
      return codeOnly
    }

    let lastCode = scanLine(line)

    const isStatementComplete = (codeText: string): boolean => {
      const t = codeText.trimEnd()
      if (t.length === 0) return false
      if (braceDepth > 0 || parenDepth > 0) return false
      if (kind === "interface" || kind === "class") {
        return t.endsWith("}") || t.endsWith(";")
      }
      // type, const, and function declarations in .d.ts terminate on a semicolon
      return angleDepth === 0 && t.endsWith(";")
    }

    while (!isStatementComplete(lastCode) && i + 1 < lines.length) {
      i += 1
      const nextLine = lines[i]!
      // Safety cap to prevent runaway capture on unusual syntax
      if (sigLines.length > 200 && braceDepth === 0 && parenDepth === 0 && !inBlockComment) {
        i -= 1
        break
      }
      sigLines.push(nextLine)
      lastCode = scanLine(nextLine)
    }

    // If a trailing block comment opened after the statement terminator, let the outer loop skip until `*/`
    if (inBlockComment) {
      inSkipBlockComment = true
      const lastIdx = sigLines.length - 1
      if (unclosedBlockCommentStart >= 0) {
        sigLines[lastIdx] = sigLines[lastIdx]!.slice(0, unclosedBlockCommentStart).trimEnd()
      }
    }

    // Preserve full declaration text cleanly (only summarize extreme >80-line blocks)
    const rawSig =
      sigLines.length > 80
        ? [...sigLines.slice(0, 78), "  // ... (see source for full type)", sigLines[sigLines.length - 1]!].join("\n")
        : sigLines.join("\n")

    symbols.push({
      name,
      kind,
      module: moduleId,
      sourceFile,
      signature: rawSig.trimEnd(),
      description: doc
    })
  }

  return symbols
}

const renderInlineMarkdown = (raw: string): string => {
  let out = escapeHtml(raw)
  // Inline code first (protecting content inside backticks)
  const codeSpans: string[] = []
  out = out.replace(/`([^`]+)`/g, (_m, code: string) => {
    const idx = codeSpans.length
    codeSpans.push(`<code>${code}</code>`)
    return `@@CODE_${idx}@@`
  })
  // Links [label](url)
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, url: string) => {
    const safeUrl = /^(https?:|#|\/|\.\.?\/|[a-zA-Z0-9._-]+\.html)/.test(url)
      ? url
      : "#"
    return `<a href="${safeUrl}">${label}</a>`
  })
  // Bold & italic
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
  out = out.replace(/\*([^*]+)\*/g, "<em>$1</em>")
  // Restore code spans
  out = out.replace(/@@CODE_(\d+)@@/g, (_m, idx: string) => codeSpans[Number(idx)] ?? "")
  return out
}

/**
 * Lightweight, zero-dependency Markdown-to-HTML renderer supporting headings,
 * fenced code blocks, tables, lists, blockquotes, horizontal rules, and inline formatting.
 */
export const renderMarkdown = (markdown: string): string => {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n")
  const html: string[] = []
  let inCode = false
  let codeLang = ""
  let codeBuf: string[] = []
  let inUl = false
  let inOl = false
  let inTable = false
  let tableHeaderDone = false

  const closeLists = (): void => {
    if (inUl) {
      html.push("</ul>")
      inUl = false
    }
    if (inOl) {
      html.push("</ol>")
      inOl = false
    }
  }

  const closeTable = (): void => {
    if (inTable) {
      html.push("</tbody></table></div>")
      inTable = false
      tableHeaderDone = false
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const trimmed = line.trim()

    if (trimmed.startsWith("```")) {
      closeLists()
      closeTable()
      if (!inCode) {
        inCode = true
        codeLang = trimmed.slice(3).trim()
        codeBuf = []
      } else {
        inCode = false
        const langClass = codeLang ? ` class="lang-${escapeHtml(codeLang)}"` : ""
        html.push(`<pre><code${langClass}>${escapeHtml(codeBuf.join("\n"))}</code></pre>`)
      }
      continue
    }

    if (inCode) {
      codeBuf.push(line)
      continue
    }

    if (trimmed === "") {
      closeLists()
      closeTable()
      continue
    }

    if (/^---+$/.test(trimmed)) {
      closeLists()
      closeTable()
      html.push("<hr />")
      continue
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      closeLists()
      closeTable()
      const level = headingMatch[1]!.length
      const text = headingMatch[2]!
      const id = slugify(text)
      html.push(`<h${level} id="${id}">${renderInlineMarkdown(text)}</h${level}>`)
      continue
    }

    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      closeLists()
      const cells = trimmed
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim())
      if (cells.every((c) => /^:?-+:?$/.test(c))) {
        continue
      }
      if (!inTable) {
        inTable = true
        tableHeaderDone = true
        html.push('<div class="table-wrap"><table><thead><tr>')
        for (const c of cells) html.push(`<th>${renderInlineMarkdown(c)}</th>`)
        html.push("</tr></thead><tbody>")
      } else {
        if (!tableHeaderDone) {
          tableHeaderDone = true
        }
        html.push("<tr>")
        for (const c of cells) html.push(`<td>${renderInlineMarkdown(c)}</td>`)
        html.push("</tr>")
      }
      continue
    }

    closeTable()

    if (trimmed.startsWith("> ")) {
      closeLists()
      html.push(`<blockquote>${renderInlineMarkdown(trimmed.slice(2))}</blockquote>`)
      continue
    }

    const ulMatch = /^[-*]\s+(.+)$/.exec(trimmed)
    if (ulMatch) {
      if (inOl) {
        html.push("</ol>")
        inOl = false
      }
      if (!inUl) {
        html.push("<ul>")
        inUl = true
      }
      html.push(`<li>${renderInlineMarkdown(ulMatch[1]!)}</li>`)
      continue
    }

    const olMatch = /^\d+\.\s+(.+)$/.exec(trimmed)
    if (olMatch) {
      if (inUl) {
        html.push("</ul>")
        inUl = false
      }
      if (!inOl) {
        html.push("<ol>")
        inOl = true
      }
      html.push(`<li>${renderInlineMarkdown(olMatch[1]!)}</li>`)
      continue
    }

    closeLists()
    html.push(`<p>${renderInlineMarkdown(trimmed)}</p>`)
  }

  closeLists()
  closeTable()
  if (inCode) {
    html.push(`<pre><code>${escapeHtml(codeBuf.join("\n"))}</code></pre>`)
  }
  return html.join("\n")
}

// ---------------------------------------------------------------------------
// Shared Stylesheet & Page Chrome (Works offline over file:// URLs)
// ---------------------------------------------------------------------------

const SITE_CSS = `:root {
  --bg: #f8fafc;
  --surface: #ffffff;
  --border: #e2e8f0;
  --text: #0f172a;
  --muted: #475569;
  --accent: #2563eb;
  --accent-soft: #eff6ff;
  --code-bg: #0f172a;
  --code-fg: #e2e8f0;
  --badge-fn: #2563eb;
  --badge-const: #7c3aed;
  --badge-class: #b45309;
  --badge-interface: #059669;
  --badge-type: #0891b2;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
  color: var(--text);
  background: var(--bg);
  line-height: 1.6;
  display: flex;
  min-height: 100vh;
}
aside.sidebar {
  width: 270px;
  flex-shrink: 0;
  background: var(--surface);
  border-right: 1px solid var(--border);
  padding: 20px 16px;
  position: sticky;
  top: 0;
  height: 100vh;
  overflow-y: auto;
}
.brand {
  font-size: 1.25rem;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--text);
  text-decoration: none;
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 14px;
}
.brand span.ver {
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--muted);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 1px 8px;
}
.search-box {
  position: relative;
  margin-bottom: 16px;
}
.search-box input {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 0.875rem;
  background: var(--bg);
  color: var(--text);
}
.search-results {
  position: absolute;
  left: 0;
  right: 0;
  top: 38px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 10px 25px rgba(15, 23, 42, 0.12);
  max-height: 360px;
  overflow-y: auto;
  z-index: 40;
  display: none;
}
.search-results.open { display: block; }
.search-results a {
  display: block;
  padding: 8px 10px;
  text-decoration: none;
  color: var(--text);
  border-bottom: 1px solid var(--border);
  font-size: 0.82rem;
}
.search-results a:hover { background: var(--accent-soft); }
.search-results .sr-meta { color: var(--muted); font-size: 0.74rem; display: block; }
nav.side-nav h3 {
  font-size: 0.72rem;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
  margin: 18px 0 6px;
}
nav.side-nav ul { list-style: none; padding: 0; margin: 0; }
nav.side-nav li { margin: 2px 0; }
nav.side-nav a {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 5px 8px;
  border-radius: 6px;
  color: var(--text);
  text-decoration: none;
  font-size: 0.88rem;
}
nav.side-nav a:hover { background: var(--bg); }
nav.side-nav a.active {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
nav.side-nav .count {
  font-size: 0.72rem;
  color: var(--muted);
}
main.content {
  flex: 1;
  max-width: 980px;
  padding: 32px 44px 72px;
  min-width: 0;
}
h1 { font-size: 2rem; letter-spacing: -0.025em; margin-top: 0; margin-bottom: 8px; }
h2 { font-size: 1.35rem; margin-top: 32px; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
h3 { font-size: 1.05rem; margin-top: 22px; }
.lead { font-size: 1.05rem; color: var(--muted); margin-top: 0; }
code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.86em;
  background: #e2e8f0;
  color: #0f172a;
  padding: 1px 5px;
  border-radius: 4px;
}
pre {
  background: var(--code-bg);
  color: var(--code-fg);
  padding: 14px 16px;
  border-radius: 8px;
  overflow-x: auto;
  font-size: 0.84rem;
  line-height: 1.5;
}
pre code { background: transparent; color: inherit; padding: 0; }
.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 14px;
  margin: 18px 0;
}
.card {
  display: block;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 16px;
  text-decoration: none;
  color: var(--text);
  transition: border-color 0.12s, box-shadow 0.12s;
}
.card:hover {
  border-color: var(--accent);
  box-shadow: 0 4px 14px rgba(37, 99, 235, 0.08);
}
.card h3 { margin: 0 0 6px; font-size: 1rem; color: var(--accent); }
.card p { margin: 0; font-size: 0.86rem; color: var(--muted); }
.pill-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.pill {
  font-size: 0.72rem;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--bg);
  border: 1px solid var(--border);
  color: var(--muted);
}
.badge {
  display: inline-block;
  font-size: 0.72rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 2px 7px;
  border-radius: 4px;
  color: #fff;
  vertical-align: middle;
  margin-right: 8px;
}
.badge-function { background: var(--badge-fn); }
.badge-const { background: var(--badge-const); }
.badge-class { background: var(--badge-class); }
.badge-interface { background: var(--badge-interface); }
.badge-type { background: var(--badge-type); }
.symbol-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 16px 18px;
  margin: 16px 0;
}
.symbol-card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}
.symbol-name { font-size: 1.05rem; font-weight: 700; font-family: ui-monospace, monospace; }
.symbol-src { font-size: 0.76rem; color: var(--muted); }
.symbol-doc { color: var(--muted); font-size: 0.92rem; margin: 6px 0 10px; white-space: pre-wrap; }
.table-wrap { overflow-x: auto; margin: 14px 0; }
table {
  width: 100%;
  border-collapse: collapse;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  font-size: 0.88rem;
}
th, td {
  text-align: left;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
}
th { background: var(--bg); font-weight: 600; color: var(--muted); font-size: 0.78rem; text-transform: uppercase; }
blockquote {
  margin: 12px 0;
  padding: 10px 14px;
  border-left: 3px solid var(--accent);
  background: var(--accent-soft);
  border-radius: 0 6px 6px 0;
}
details {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 14px;
  margin: 10px 0;
}
details summary { cursor: pointer; font-weight: 600; }
.import-banner {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 14px;
  margin: 12px 0 20px;
  font-size: 0.9rem;
}
@media (max-width: 820px) {
  body { flex-direction: column; }
  aside.sidebar { width: 100%; height: auto; position: static; }
  main.content { padding: 20px; }
}
`

const SEARCH_SCRIPT = `
(function () {
  var input = document.getElementById("ludic-search");
  var box = document.getElementById("ludic-search-results");
  if (!input || !box || !window.LUDIC_SEARCH_INDEX) return;
  var rootPrefix = document.body.getAttribute("data-root") || "";
  function clearBox() {
    while (box.firstChild) box.removeChild(box.firstChild);
  }
  input.addEventListener("input", function () {
    var q = input.value.trim().toLowerCase();
    clearBox();
    if (!q) { box.classList.remove("open"); return; }
    var hits = window.LUDIC_SEARCH_INDEX.filter(function (item) {
      return item.name.toLowerCase().indexOf(q) !== -1 ||
        item.module.toLowerCase().indexOf(q) !== -1 ||
        item.summary.toLowerCase().indexOf(q) !== -1;
    }).slice(0, 15);
    if (hits.length === 0) {
      var empty = document.createElement("div");
      empty.style.padding = "10px";
      empty.style.color = "#64748b";
      empty.style.fontSize = "0.82rem";
      empty.textContent = "No matches found.";
      box.appendChild(empty);
      box.classList.add("open");
      return;
    }
    hits.forEach(function (h) {
      var a = document.createElement("a");
      a.setAttribute("href", rootPrefix + h.href);
      var strong = document.createElement("strong");
      strong.textContent = h.name;
      var meta = document.createElement("span");
      meta.className = "sr-meta";
      meta.textContent = h.kind + " \\u00b7 " + h.module;
      a.appendChild(strong);
      a.appendChild(document.createTextNode(" "));
      a.appendChild(meta);
      box.appendChild(a);
    });
    box.classList.add("open");
  });
  document.addEventListener("click", function (ev) {
    if (!box.contains(ev.target) && ev.target !== input) box.classList.remove("open");
  });
})();
`

const serializeSafeScriptJson = (value: unknown): string =>
  JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")

const allocateUniqueId = (used: Set<string>, base: string): string => {
  if (!used.has(base)) {
    used.add(base)
    return base
  }
  let suffix = 2
  while (used.has(`${base}-${suffix}`)) {
    suffix += 1
  }
  const candidate = `${base}-${suffix}`
  used.add(candidate)
  return candidate
}

/**
 * Generates a complete, self-contained local static HTML API documentation site
 * (plus `api-manifest.json` and `search-data.js`) in memory.
 */
export const generateDocsSiteFiles = (input: DocsSiteInput): GeneratedDocsSite => {
  const files: Record<string, string> = {}

  const usedModuleSlugs = new Set<string>()
  const modulesWithSymbols = input.modules.map((mod) => {
    const safeSlug = allocateUniqueId(usedModuleSlugs, slugify(mod.id) || "module")

    const seenExact = new Set<string>()
    const rawSymbols: ApiSymbolDoc[] = []
    for (const f of mod.dtsFiles) {
      for (const sym of extractApiSymbolsFromDts(mod.id, f.fileName, f.content)) {
        // Deduplicate only identical (kind, name, signature) so function overloads are preserved
        const key = `${sym.kind}:${sym.name}:${sym.signature}`
        if (!seenExact.has(key)) {
          seenExact.add(key)
          rawSymbols.push(sym)
        }
      }
    }
    const kindOrder: Readonly<Record<ApiSymbolKind, number>> = {
      function: 0,
      const: 1,
      class: 2,
      interface: 3,
      type: 4
    }
    rawSymbols.sort((a, b) => {
      if (kindOrder[a.kind] !== kindOrder[b.kind]) return kindOrder[a.kind] - kindOrder[b.kind]
      return a.name.localeCompare(b.name)
    })

    // Assign guaranteed-unique HTML anchor IDs across kind pairs, overloads, and colliding names
    const usedAnchors = new Set<string>()
    const allSymbols = rawSymbols.map((sym) => {
      const anchorId = allocateUniqueId(
        usedAnchors,
        `sym-${sym.kind}-${slugify(sym.name) || "symbol"}`
      )
      return { ...sym, anchorId }
    })

    return { ...mod, safeSlug, symbols: allSymbols }
  })

  const usedGameSlugs = new Set<string>()
  const gameManifests: readonly {
    readonly game: GameDefinition<any, any>
    readonly manifest: GameManifest
    readonly slug: string
  }[] = input.games.map((g) => {
    const manifest = inspectGame(g)
    return { game: g, manifest, slug: allocateUniqueId(usedGameSlugs, slugify(manifest.id) || "game") }
  })

  // Build search index embedded as JS (works cleanly over file:// without CORS)
  const searchEntries: {
    readonly name: string
    readonly kind: string
    readonly module: string
    readonly summary: string
    readonly href: string
  }[] = []

  for (const mod of modulesWithSymbols) {
    searchEntries.push({
      name: mod.importPath,
      kind: "module",
      module: mod.title,
      summary: mod.summary,
      href: `modules/${mod.safeSlug}.html`
    })
    for (const sym of mod.symbols) {
      searchEntries.push({
        name: sym.name,
        kind: sym.kind,
        module: mod.importPath,
        summary: sym.description || sym.signature.slice(0, 120),
        href: `modules/${mod.safeSlug}.html#${sym.anchorId}`
      })
    }
  }

  for (const { manifest, slug } of gameManifests) {
    searchEntries.push({
      name: manifest.id,
      kind: "game",
      module: "Reference Game",
      summary: manifest.description,
      href: `games/${slug}.html`
    })
  }

  const renderPage = (opts: {
    readonly title: string
    readonly activePath: string
    readonly rootPrefix: string
    readonly bodyHtml: string
  }): string => {
    const r = opts.rootPrefix
    const navLink = (href: string, label: string, count?: number): string => {
      const active = opts.activePath === href ? ' class="active"' : ""
      const countHtml = count !== undefined ? `<span class="count">${count}</span>` : ""
      return `<li><a href="${escapeHtml(r + href)}"${active}><span>${escapeHtml(label)}</span>${countHtml}</a></li>`
    }

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(opts.title)} — ${escapeHtml(input.packageName)} Docs</title>
  <link rel="stylesheet" href="${escapeHtml(r)}style.css" />
</head>
<body data-root="${escapeHtml(r)}">
  <aside class="sidebar">
    <a class="brand" href="${escapeHtml(r)}index.html">${escapeHtml(input.packageName)} <span class="ver">v${escapeHtml(input.packageVersion)}</span></a>
    <div class="search-box">
      <input id="ludic-search" type="search" placeholder="Search API symbols & games..." autocomplete="off" />
      <div id="ludic-search-results" class="search-results"></div>
    </div>
    <nav class="side-nav">
      <h3>Overview</h3>
      <ul>
        ${navLink("index.html", "Home")}
        ${navLink("guide.html", "Developer Guide")}
        ${navLink("plan.html", "Staged Roadmap")}
        ${navLink("llms.html", "llms.txt Reference")}
        ${input.llmsFullText ? navLink("llms-full.html", "llms-full.txt") : ""}
      </ul>
      <h3>API Modules</h3>
      <ul>
        ${modulesWithSymbols.map((m) => navLink(`modules/${m.safeSlug}.html`, m.importPath, m.symbols.length)).join("\n        ")}
      </ul>
      <h3>Reference Games</h3>
      <ul>
        ${gameManifests.map(({ manifest, slug }) => navLink(`games/${slug}.html`, manifest.id)).join("\n        ")}
      </ul>
    </nav>
  </aside>
  <main class="content">
    ${opts.bodyHtml}
  </main>
  <script src="${escapeHtml(r)}search-data.js"></script>
  <script>${SEARCH_SCRIPT}</script>
</body>
</html>`
  }

  files["style.css"] = SITE_CSS
  files["search-data.js"] = `window.LUDIC_SEARCH_INDEX = ${serializeSafeScriptJson(searchEntries)};\n`

  // 1. Index Page
  const totalSymbols = modulesWithSymbols.reduce((acc, m) => acc + m.symbols.length, 0)
  const indexBody = `
    <h1>${escapeHtml(input.packageName)} API Documentation</h1>
    <p class="lead">${escapeHtml(input.description)}</p>
    <div class="pill-row">
      <span class="pill">${modulesWithSymbols.length} API Modules</span>
      <span class="pill">${totalSymbols} Exported Symbols</span>
      <span class="pill">${gameManifests.length} Reference Games</span>
      <span class="pill">Offline Static HTML</span>
    </div>

    <h2>Quick Start</h2>
    <pre><code class="lang-ts">import { Effect } from "effect"
import { ChanceService, createSession, observeSnapshot, Viewer } from "ludic"
import { AutoBattlerGame } from "ludic/examples/auto-battler"

const session = await Effect.runPromise(
  createSession(AutoBattlerGame, { seed: 42 }).pipe(Effect.provide(ChanceService.seeded))
)
const obs = await Effect.runPromise(session.getSnapshot()).then((snap) =>
  observeSnapshot(AutoBattlerGame, snap, Viewer.player("Player"))
)</code></pre>

    <h2>API Modules</h2>
    <div class="card-grid">
      ${modulesWithSymbols
        .map(
          (m) => `<a class="card" href="${escapeHtml(`modules/${m.safeSlug}.html`)}">
        <h3>${escapeHtml(m.importPath)}</h3>
        <p>${escapeHtml(m.summary)}</p>
        <div class="pill-row"><span class="pill">${m.symbols.length} symbols</span></div>
      </a>`
        )
        .join("\n")}
    </div>

    <h2>Executable Reference Games</h2>
    <p>Every reference game below is introspected directly from its live <code>GameDefinition</code> via <code>inspectGame()</code>.</p>
    <div class="card-grid">
      ${gameManifests
        .map(({ manifest, slug }) => {
          const tags: string[] = []
          if (manifest.hasHiddenInformation) tags.push("Hidden Info")
          if (manifest.decisions.some((d) => d.mode === "simultaneous")) tags.push("Simultaneous")
          if (manifest.decisions.some((d) => d.mode === "race")) tags.push("Race")
          if (manifest.distributions.length > 0) tags.push("Chance")
          if (manifest.simulations.length > 0) tags.push("Nested Simulation")
          if (manifest.dependencyGraph.nodes.length > 0) tags.push("Trigger Graph")
          return `<a class="card" href="games/${slug}.html">
            <h3>${escapeHtml(manifest.id)}</h3>
            <p>${escapeHtml(manifest.description)}</p>
            <div class="pill-row">${tags.map((t) => `<span class="pill">${escapeHtml(t)}</span>`).join("")}</div>
          </a>`
        })
        .join("\n")}
    </div>
  `
  files["index.html"] = renderPage({
    title: "Home",
    activePath: "index.html",
    rootPrefix: "",
    bodyHtml: indexBody
  })

  // 2. Per-Module API Reference Pages
  for (const mod of modulesWithSymbols) {
    const tableRows = mod.symbols
      .map(
        (s) => `<tr>
          <td><span class="badge badge-${s.kind}">${s.kind}</span></td>
          <td><a href="#${escapeHtml(s.anchorId)}"><code>${escapeHtml(s.name)}</code></a></td>
          <td>${escapeHtml((s.description.split("\n")[0] ?? "").slice(0, 140))}</td>
        </tr>`
      )
      .join("\n")

    const symbolCards = mod.symbols
      .map(
        (s) => `<section class="symbol-card" id="${escapeHtml(s.anchorId)}">
          <div class="symbol-card-header">
            <div><span class="badge badge-${s.kind}">${s.kind}</span><span class="symbol-name">${escapeHtml(s.name)}</span></div>
            <span class="symbol-src">${escapeHtml(s.sourceFile)}</span>
          </div>
          ${s.description ? `<div class="symbol-doc">${escapeHtml(s.description)}</div>` : ""}
          <pre><code class="lang-ts">${escapeHtml(s.signature)}</code></pre>
        </section>`
      )
      .join("\n")

    const bodyHtml = `
      <h1>${escapeHtml(mod.title)}</h1>
      <p class="lead">${escapeHtml(mod.summary)}</p>
      <div class="import-banner">Import from <code>${escapeHtml(mod.importPath)}</code> (or root <code>${escapeHtml(input.packageName)}</code>)</div>
      <h2>Exports (${mod.symbols.length})</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Kind</th><th>Symbol</th><th>Summary</th></tr></thead>
          <tbody>${tableRows}</tbody>
        </table>
      </div>
      <h2>Reference</h2>
      ${symbolCards}
    `
    files[`modules/${mod.safeSlug}.html`] = renderPage({
      title: mod.importPath,
      activePath: `modules/${mod.safeSlug}.html`,
      rootPrefix: "../",
      bodyHtml
    })
  }

  // 3. Per-Game Live-Introspected Reference Pages
  for (const { game, manifest, slug } of gameManifests) {
    const actionsHtml =
      manifest.actions.length === 0
        ? "<p><em>Automated game — no manual player actions.</em></p>"
        : manifest.actions
            .map(
              (a) => `<details>
                <summary><code>${escapeHtml(a.id)}</code> — ${escapeHtml(a.description)}</summary>
                ${
                  a.selections.length > 0
                    ? `<p><strong>Progressive Selections:</strong> ${a.selections.map((s) => `<code>${escapeHtml(s.name)}:${escapeHtml(s.kind)}</code>`).join(" → ")}</p>`
                    : ""
                }
                <pre><code class="lang-json">${escapeHtml(JSON.stringify(a.paramsJsonSchema, null, 2))}</code></pre>
              </details>`
            )
            .join("\n")

    const decisionsHtml =
      manifest.decisions.length === 0
        ? "<p><em>No manual decision windows.</em></p>"
        : `<div class="table-wrap"><table>
            <thead><tr><th>ID</th><th>Mode</th><th>Visibility</th><th>Revision</th><th>Allowed Actions</th><th>Description</th></tr></thead>
            <tbody>
              ${manifest.decisions
                .map(
                  (d) => `<tr>
                    <td><code>${escapeHtml(d.id)}</code></td>
                    <td>${escapeHtml(d.mode)}</td>
                    <td>${escapeHtml(d.visibility)}</td>
                    <td>${escapeHtml(d.revisionPolicy)}</td>
                    <td>${d.actions.map((a) => `<code>${escapeHtml(a)}</code>`).join(", ")}</td>
                    <td>${escapeHtml(d.description)}</td>
                  </tr>`
                )
                .join("\n")}
            </tbody>
          </table></div>`

    const simulationsHtml =
      manifest.simulations.length === 0
        ? ""
        : `<h2>Nested Simulations (<code>Flow.simulate</code>)</h2>
          <div class="table-wrap"><table>
            <thead><tr><th>Simulation ID</th><th>Child Game</th><th>Description</th></tr></thead>
            <tbody>
              ${manifest.simulations
                .map(
                  (s) => `<tr>
                    <td><code>${escapeHtml(s.id)}</code></td>
                    <td><a href="${slugify(s.childGameId)}.html"><code>${escapeHtml(s.childGameId)}</code></a> v${escapeHtml(s.childGameVersion)}</td>
                    <td>${escapeHtml(s.description)}</td>
                  </tr>`
                )
                .join("\n")}
            </tbody>
          </table></div>`

    const depGraph = manifest.dependencyGraph
    const depHtml =
      depGraph.nodes.length === 0
        ? ""
        : `<h2>Mechanic Dependency Graph</h2>
          <p>${depGraph.nodes.length} nodes, ${depGraph.edges.length} edges, ${depGraph.synergies.length} synergy hypotheses, ${depGraph.cycles.length} potential cycles.</p>
          ${
            depGraph.synergies.length > 0
              ? `<div class="table-wrap"><table>
                  <thead><tr><th>Producer</th><th>Via Event</th><th>Consumer</th><th>Kind</th><th>Emits</th></tr></thead>
                  <tbody>
                    ${depGraph.synergies
                      .map(
                        (sy) => `<tr>
                          <td><code>${escapeHtml(sy.producerId)}</code></td>
                          <td><code>${escapeHtml(sy.viaEvent)}</code></td>
                          <td><code>${escapeHtml(sy.consumerId)}</code></td>
                          <td>${escapeHtml(sy.consumerKind)}</td>
                          <td>${sy.resultingEvents.map((e) => `<code>${escapeHtml(e)}</code>`).join(", ") || "—"}</td>
                        </tr>`
                      )
                      .join("\n")}
                  </tbody>
                </table></div>`
              : ""
          }
          ${
            depGraph.cycles.length > 0
              ? `<p><strong>Potential Cycles (guarded by queue budget):</strong></p><ul>${depGraph.cycles
                  .map((c) => `<li><code>${escapeHtml(c.nodes.join(" → "))}</code></li>`)
                  .join("")}</ul>`
              : ""
          }
          <details>
            <summary>Mermaid Flowchart Source</summary>
            <pre><code class="lang-mermaid">${escapeHtml(formatDependencyGraphMermaid(depGraph))}</code></pre>
          </details>`

    const rulesHtml =
      manifest.rules.length === 0
        ? ""
        : `<h2>Rulebook Traceability</h2>
          <div class="table-wrap"><table>
            <thead><tr><th>Kind</th><th>Rule ID</th><th>Source</th><th>Description</th></tr></thead>
            <tbody>
              ${manifest.rules
                .map(
                  (r) => `<tr>
                    <td>${escapeHtml(r.kind)}</td>
                    <td><code>${escapeHtml(r.id)}</code></td>
                    <td>${escapeHtml(r.source.document)}${r.source.section ? ` §${escapeHtml(r.source.section)}` : ""}${r.source.page !== undefined ? ` p.${r.source.page}` : ""}</td>
                    <td>${escapeHtml(r.description)}</td>
                  </tr>`
                )
                .join("\n")}
            </tbody>
          </table></div>`

    const dslText = projectGameDsl(game)
    const gameBody = `
      <h1>${escapeHtml(manifest.id)} <span style="font-size:0.95rem;color:var(--muted);font-weight:500;">v${escapeHtml(manifest.version)}</span></h1>
      <p class="lead">${escapeHtml(manifest.description)}</p>
      <h2>Flow IR</h2>
      <pre><code>${escapeHtml(formatFlowProgram(manifest.flow))}</code></pre>
      <details>
        <summary>Compact LLM DSL Projection (<code>projectGameDsl</code>)</summary>
        <pre><code>${escapeHtml(dslText)}</code></pre>
      </details>
      <h2>Decisions</h2>
      ${decisionsHtml}
      <h2>Actions &amp; JSON Schemas</h2>
      ${actionsHtml}
      ${simulationsHtml}
      ${depHtml}
      ${rulesHtml}
    `
    files[`games/${slug}.html`] = renderPage({
      title: manifest.id,
      activePath: `games/${slug}.html`,
      rootPrefix: "../",
      bodyHtml: gameBody
    })
  }

  // 4. Narrative Guide, Plan & llms.txt pages
  files["guide.html"] = renderPage({
    title: "Developer Guide",
    activePath: "guide.html",
    rootPrefix: "",
    bodyHtml: renderMarkdown(input.guideMarkdown)
  })
  files["plan.html"] = renderPage({
    title: "Staged Roadmap",
    activePath: "plan.html",
    rootPrefix: "",
    bodyHtml: renderMarkdown(input.planMarkdown)
  })
  files["llms.html"] = renderPage({
    title: "llms.txt",
    activePath: "llms.html",
    rootPrefix: "",
    bodyHtml: `<h1>llms.txt — Compact LLM Reference</h1><pre><code>${escapeHtml(input.llmsText)}</code></pre>`
  })
  if (input.llmsFullText) {
    files["llms-full.html"] = renderPage({
      title: "llms-full.txt",
      activePath: "llms-full.html",
      rootPrefix: "",
      bodyHtml: `<h1>llms-full.txt — Complete Machine-Generated LLM Reference</h1><p>Raw downloads: <a href="llms-full.txt"><code>llms-full.txt</code></a>${input.primitiveCatalogJson ? ` · <a href="primitive-catalog.json"><code>primitive-catalog.json</code></a>` : ""}</p><pre><code>${escapeHtml(input.llmsFullText)}</code></pre>`
    })
    files["llms-full.txt"] = input.llmsFullText
  }
  if (input.primitiveCatalogJson) {
    files["primitive-catalog.json"] = input.primitiveCatalogJson
  }

  // 5. Machine-readable API manifest JSON
  files["api-manifest.json"] = JSON.stringify(
    {
      package: input.packageName,
      version: input.packageVersion,
      modules: modulesWithSymbols.map((m) => ({
        id: m.id,
        title: m.title,
        importPath: m.importPath,
        summary: m.summary,
        symbols: m.symbols
      })),
      games: gameManifests.map(({ manifest }) => ({
        id: manifest.id,
        version: manifest.version,
        description: manifest.description,
        hasHiddenInformation: manifest.hasHiddenInformation,
        actions: manifest.actions.map((a) => a.id),
        decisions: manifest.decisions.map((d) => ({ id: d.id, mode: d.mode, visibility: d.visibility })),
        simulations: manifest.simulations,
        dependencyGraph: manifest.dependencyGraph
      }))
    },
    null,
    2
  )

  return {
    files,
    stats: {
      moduleCount: modulesWithSymbols.length,
      symbolCount: totalSymbols,
      gameCount: gameManifests.length,
      pageCount: Object.keys(files).filter((k) => k.endsWith(".html")).length
    }
  }
}
