---
name: agent-crystals
description: Compile workspace Markdown skills, runbooks, and knowledge indexes into Agent Crystals (crystal/0.2), replay them deterministically at 0 LLM tokens, check freshness, and mine repeated workflows via the 4-tool MCP shim.
---

# Agent Crystals (`crystal/0.2`)

Use the **Agent Crystals** compiler, sandboxed runner, trace miner, and 4-tool MCP server to compile workspace `.md` files — both **Knowledge Markdown** (`MEMORY.md`, `AGENTS.md`, topic directories) and **Procedural Markdown** (`SKILL.md`, runbooks) — into fast, freshness-checked `.crystals/*.crystal.json` tools that execute in milliseconds at **0 LLM tokens** and fail closed whenever the `.md` source or workspace changes.

> **Antigravity Plugin Note:** This plugin runs the shared MCP server with `--allow-dynamic-workspace` (and keeps `--allow-exec` and `--allow-tool-approvals` **off** for security). Always pass `workspace: "<active workspace root>"` in tool calls, and use one-call `crystal_run({ workspace, mdFile, inputs })` to compile-on-first-use, auto-refresh when stale, and query read-only Knowledge Markdown files directly.

## Available MCP Tools (4 Tools)

1. `crystal_list` — List workspace `.crystals/*.crystal.json` artifacts with `freshness` (`fresh` | `stale` | `none`), `approved`, `locked`, `writes`, and `confirm` status.
2. `crystal_compile` — Compile a workspace `.md` file (`mdFile`, optional `name`) into `.crystals/<name>.crystal.json` (Mode A), or save a mined workflow candidate (`fromCandidateName` / `candidate`, optionally generating a companion `.md` via `writeMarkdown: true`) (Mode B).
3. `crystal_run` — Execute a Crystal deterministically at **0 LLM tokens** by `name` + `inputs`, by `mdFile` + `inputs` (compile-on-first-use & stale auto-refresh for read-only Knowledge Crystals), or by auto-matching a user `prompt` fragment.
4. `crystal_mine` — Record a scrubbed `(prompt, calls)` turn and mine recurring multi-step tool subsequences into Crystal v0.2 candidates.

## Core Workflow

### 1. Check before redoing repeatable work (compile-on-first-use)
- For **Knowledge Markdown** (`MEMORY.md`, `AGENTS.md`, `memory/*.md`, `docs/*.md`, `STYLE_GUIDE.md`, `README.md`), call `crystal_run({ workspace: "<active workspace root>", mdFile: "<relative .md path>", inputs: { query: "<topic>" } })` (or `{ section: "<heading>" }` / `{ verifyLinks: true }`) directly. Read-only Knowledge Crystals compile on first use and auto-refresh whenever the `.md` file's mtime or SHA-256 changes.
- Call `crystal_list({ workspace: "<active workspace root>" })` before repeating a recurring procedural check or runbook.
- If a `fresh`, `approved` Crystal matches the task, run it with `crystal_run` instead of re-reading and re-interpreting the `.md` prose.
- If the user asks to use a procedural workspace `.md` skill or runbook that has not been compiled yet, compile it on demand with `crystal_compile({ workspace, mdFile })` (procedural/mutating Crystals always remain unapproved until explicitly approved by the host/user).

### 2. Respect freshness (`stale_source`) & drift (`drift`)
- Every compiled Crystal records `source: { file, sha256, lastWriteUtc, compiledUtc }`.
- Read-only Knowledge Crystals auto-refresh on `crystal_run` when their `.md` source changes (and fail closed with `stale_source` if the `.md` is missing or edited to add procedural/mutating steps).
- For procedural/mutating Crystals, if `crystal_run` returns `status: "stale_source"` (either `sha256` changed or `isOlderThanSource: true` because the `.md` file's `mtime` is newer than the Crystal), **never guess or bypass**: recompile from the updated `.md` file via `crystal_compile({ workspace, mdFile: sourceFile })`.
- If `crystal_run` returns `status: "drift"` (a required `fileExists`, `dirExists`, or `envSet` check failed with `0` tools run), inspect the workspace, update the `.md` source file if the layout changed, and recompile.

### 3. Mine repeated workflows on the fly
- When a multi-step tool sequence recurs across turns, record clean turns with `crystal_mine` (secrets and sensitive paths like `.env` are automatically scrubbed).
- When `crystal_mine` surfaces a candidate (`support >= 2`), offer to crystallize it via `crystal_compile({ workspace, fromCandidateName, writeMarkdown: true })` so the user gets both `.crystals/<name>.crystal.json` and an editable companion `.md`.

### 4. Never bypass safety barriers
- **Approval pinning (`needs_approval`):** Newly compiled or recompiled procedural/mutating Crystals are pinned by canonical SHA-256 and start unapproved. By default, MCP callers cannot self-approve — present the Crystal summary, `sourceFile`, `writes`, and `checks` to the host/user for approval.
- **Confirmation gates (`needs_confirmation`):** If `crystal_run` returns `needs_confirmation`, present the action summary and scrubbed inputs to the user and retry with `confirmed: true` only after explicit confirmation.
- **Write-ahead locks (`uncertain_write`):** If a `writes: true` Crystal fails, crashes, or times out, its lockfile stays on disk and blocks retries. Never clear a lock blindly — inspect real workspace state with the user first.
- **Zero-Secret invariant:** Never place tokens, API keys, cookies, passwords, or private keys in `.md` runbooks, Crystals, inputs, or trace prompts.
