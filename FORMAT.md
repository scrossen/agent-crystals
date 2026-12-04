# The `.crystal.json` File Format (`crystal/0.2`)

**Source code is `.md`. A Crystal is the compiled JSON artifact (Data + Code).**

This document is the practical reference for the `crystal/0.2` file format used by the **Agent Crystals** compiler, sandboxed runner, trace miner, and 4-tool MCP server — and by any agent harness implementing the pattern natively (see [`docs/HARNESS-INTEGRATION-GUIDE.md`](docs/HARNESS-INTEGRATION-GUIDE.md)).

---

## 1. How It Works in 4 Steps

1. **Static Compile (`.md -> .crystal.json`):** Compile any workspace Markdown file into `.crystals/<name>.crystal.json` containing extracted **Data** (tables, sections, links, constants, checks) + **Code** (tool steps or a sandboxed script), pinned to the `.md` file's `sha256` and `lastWriteUtc` timestamp.
2. **JIT Trace Mining (Messy Turns -> `.crystal.json` + `.md`):** Record scrubbed `(prompt -> toolCalls[])` turns, mine repeated core tool subsequences across noisy exploratory turns, parameterize varying arguments, bind the shared **prompt fragment**, and emit both `.crystal.json` and an editable companion `.md`.
3. **Deterministic Run (0 LLM Tokens):** Check content-hash approval -> check `.md` freshness (`sha256` + `mtime`) -> run pre-checks -> verify confirmation -> acquire write lock (if `writes: true`) -> execute **Data + Code** in a workspace-confined sandbox at **0 LLM tokens**.
4. **Fail-Closed Recompile:** If the `.md` file was edited or touched (`stale_source`), a pre-check fails (`drift`), or a step breaks, stop with `0` tools guessed and return a compact secret-scrubbed hint + `source.file` so the harness can recompile from `.md`.

---

## 2. Two Kinds of Compiled Markdown

### A. Procedural Crystals (`code.steps` or `code.script`)
Compiled from skills, runbooks, and recipes containing fenced `bash`/`sh` steps or an explicit `// @crystal-script` JavaScript block alongside Markdown tables, YAML/JSON blocks, and prerequisite checks.
- **Data:** Markdown tables (2-column tables become key-value maps; 3+ column tables become row arrays) and fenced JSON/YAML constants.
- **Code:** Either declarative `code.steps` (`readFile`, `listFiles`, `writeFile`, `exec`, `git`) or an isolated `code.script` receiving `{ inputs, data, tools, secret, log }`.

### B. Knowledge Crystals (`data.kind: "knowledge"`)
Compiled automatically (zero LLM tokens) from reference, index, or policy Markdown files without fenced command blocks (such as `MEMORY.md`, `AGENTS.md`, or topic directories):
- **Data:** Structured `sections[]`, parsed Markdown tables (`tableKeys[]`), and local Markdown `links[]` (`data.kind = "knowledge"`).
- **Code:** Synthesized read-only query and verification script accepting optional inputs:
  - `{}` — returns title, section index, table list, and link count.
  - `{ query: "..." }` — deterministic keyword-scored lookup across tables, rules, and links returning `recommendedFiles`, `matchedTopics`, and `matchedRules` at **0 LLM tokens**.
  - `{ section: "..." }` — returns the exact section text, tables, and links matching a heading or section ID.
  - `{ verifyLinks: true }` — verifies every local linked file on disk via workspace-confined `listFiles` and reports missing links deterministically.

---

## 3. Compiled JSON Schema (`*.crystal.json`)

```json
{
  "crystal": "0.2",
  "name": "release-check",
  "description": "Verify project version and check target Python module.",
  "source": {
    "file": "runbooks/release-check.md",
    "sha256": "e3b0c442...",
    "lastWriteUtc": "2026-12-04T00:00:00.000Z",
    "compiledUtc": "2026-12-04T00:00:01.000Z"
  },
  "triggers": [
    "check {{path}} and give me the latest commit"
  ],
  "inputs": {
    "path": { "type": "path", "required": true }
  },
  "checks": [
    { "fileExists": "pyproject.toml" }
  ],
  "data": {
    "manifestFile": "pyproject.toml",
    "expectedVersion": "1.2.0"
  },
  "code": {
    "steps": [
      { "tool": "readFile", "args": { "path": "pyproject.toml" }, "saveAs": "manifest" },
      { "tool": "exec", "args": { "command": "python -m py_compile {{path}}" }, "expect": { "exitCode": 0 } }
    ]
  },
  "writes": false,
  "confirm": false
}
```

### Field Reference

| Field | Required | Description |
| --- | :---: | --- |
| `crystal` | Yes | Format version (`"0.2"`). Unknown versions fail closed during validation. |
| `name` | Yes | Slug identifier (`^[a-z0-9][a-z0-9-]{1,63}$`). Matches the filename `<name>.crystal.json`. |
| `description` | Yes | Short human-readable summary. |
| `source` | No | `{ file, sha256, lastWriteUtc?, compiledUtc? }` linking back to the Markdown source. Editing or touching `file` triggers `stale_source` before any tool runs. |
| `triggers` | No | Prompt fragments with optional `{{input}}` placeholders. Negated or unsafe prompts (`don't`, `skip`, `never`, `without`, trailing `cancel`/`no`) are rejected at match time. |
| `inputs` | No | Typed parameters (`path`, `string`, `number`, `boolean`, `enum`) with optional linear-time `pattern` regex checked before execution. |
| `checks` | No | Pre-checks (`fileExists`, `dirExists`, `envSet`) evaluated before step 0 (`drift` halts with `0` tools run; `envSet` checks presence only and never reads values). |
| `data` | No | Structured constants, extracted Markdown tables, knowledge sections/links, or lookup maps passed to `code`. |
| `code` | Yes | Exactly one of `steps[]` (ordered tool calls: `readFile`, `listFiles`, `writeFile`, `exec`, `git`) **or** `script` (deterministic JS body receiving `{ inputs, data, tools, secret, log }`). |
| `writes` | No | `true` if the Crystal mutates files or external state (default `false`). Required for `writeFile`, non-allowlisted `exec`, and mutating `git`. Enables write-ahead lock protection. |
| `confirm` | No | `true` to require per-invocation user confirmation before running (default `false`). |

---

## 4. Compile-on-First-Use & Source Freshness Gate

Harnesses work best with **opt-in compile-on-first-use**:
- Don't eagerly pre-compile every `.md` file in a repository.
- Compile a Markdown skill, runbook, or knowledge index into `.crystals/<name>.crystal.json` the first time an agent or user consults it, stamping:
  ```json
  "source": {
    "file": "runbooks/release-check.md",
    "sha256": "<64-char-hex>",
    "lastWriteUtc": "2026-12-04T00:00:00.000Z",
    "compiledUtc": "2026-12-04T00:00:01.000Z"
  }
  ```
- **Freshness Check on Every Run:** Before running any pre-check or tool, `checkSourceFreshness` verifies both:
  1. The `.md` file exists inside the workspace and its current SHA-256 matches `source.sha256`.
  2. The `.md` file's current filesystem `mtime` is not newer than `source.lastWriteUtc` (or `source.compiledUtc` if `lastWriteUtc` is omitted), allowing a `500ms` clock/filesystem tolerance.
- If either check fails, execution stops immediately with `status: "stale_source"`, `toolsRun: 0`, `llmTokens: 0`, and `isOlderThanSource: true` when `mtime` is newer than the Crystal baseline — so a Crystal older than its `.md` source never silently executes.
- Hand-authored or legacy Crystals providing `source: { file, sha256 }` without timestamps remain supported and verify `sha256`.

---

## 5. Prompt-Fragment Trace Mining

When a harness records scrubbed `(prompt, calls[], succeeded)` turns into `TraceStore` (`.crystals/state/traces.jsonl`):
- `mineCrystalCandidates` extracts recurring core tool subsequences across noisy turns without manual trace projection, automatically skipping divergent exploratory detours (`listFiles`, `grep`, `readFile`) and one-off noise turns.
- Varying arguments become typed `inputs`; invariant arguments become constants and `fileExists` checks; shared prompt phrases become `triggers` with `{{param}}` placeholders.
- `generateCompanionMarkdown` emits a clean `.md` companion file so mined workflows stay human-readable and editable like any other Markdown runbook.
- `matchPromptToCrystal` filters out negative intent (leading negations, trailing multi-clause cancellations, and destructive compounds) and matches only approved, fresh Crystals.

---

## 6. Safety Guarantees

1. **Approval Pinning by Content Hash:** Every Crystal is pinned locally by its canonical SHA-256 hash (`.crystals/state/approvals.json`). A newly cloned, imported, or edited Crystal returns `needs_approval` (`0` tools run) until explicitly approved by the host/operator.
2. **Zero Hardcoded Secrets:** Crystals, inputs, traces, and outputs are scanned and scrubbed for credentials (tokens, keys, PEM blocks, JWTs, Basic Auth URLs, secret flags/properties). Runtime secrets are fetched only through `secret(name)` and redacted from all logs and results.
3. **Confined Sandbox (`Data + Code`):** `code.script` executes in an isolated OS child process (`node --permission --no-addons --disallow-code-generation-from-strings`, wiped env, blocked dynamic `import` / `Module._load`) inside a null-prototype `node:vm` context talking strictly to workspace-confined parent tools that block `.env*`, `.git/`, `.crystals/`, Windows reserved device names / 8.3 short-name bypasses, symlink escapes, and shell injection.
4. **Write-Ahead Locks (`uncertain_write`):** When `writes: true`, the runner atomically creates `.crystals/state/locks/<name>.lock` before running and removes it only on clean completion. On error, crash, timeout, or unawaited in-flight tool calls, the lock stays on disk (`uncertain_write`), blocking retries (even if a recompiled revision flips `writes: false`) until explicitly cleared after inspection.

---

## 7. 4-Tool MCP Server Surface

Harnesses with native Crystal support execute Crystals directly at 0 LLM tokens. For any MCP-capable harness (Antigravity, Claude Code, Cursor, Codex), `src/mcp-shim.mjs` exposes **4 tools** (with `--allow-exec` and `--allow-tool-approvals` both **off** by default):

- `crystal_list` — list `.crystals/*.crystal.json` with approval, lock, and `.md` freshness (`fresh` / `stale` / `none`) status
- `crystal_compile` — compile a `.md` file (Mode A) or mined trace candidate (Mode B) into `.crystals/<name>.crystal.json` (plus optional companion `.md`)
- `crystal_run` — run by `name` + `inputs`, by `mdFile` + `inputs` (compile-on-first-use + stale auto-refresh for read-only Knowledge Crystals), or by auto-matching a `prompt` fragment; returns `ok`, `needs_approval`, `stale_source`, `drift`, `needs_confirmation`, `uncertain_write`, or `no_match`
- `crystal_mine` — record a scrubbed `(prompt, calls)` turn and return newly discovered repeatable tool subsequences ready to crystallize

See **[docs/HARNESS-INTEGRATION-GUIDE.md](docs/HARNESS-INTEGRATION-GUIDE.md)** for full native and MCP integration code in TypeScript, Python, and C#.

---

## 8. Verify Locally

```bash
npm test      # node --test test/*.test.mjs
npm run demo  # node demo.mjs
```
