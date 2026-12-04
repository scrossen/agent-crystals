# Agent Crystals

**Compile Markdown docs, skills, and repeated agent runs into fast, freshness-checked, zero-token `.crystal.json` tools.**

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Format: crystal/0.2](https://img.shields.io/badge/format-crystal%2F0.2-brightgreen.svg)](FORMAT.md)
[![Node.js: >=22](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](package.json)

**Authors:** Scott Crossen, Gemini 4 Neon, Gemini 4 Carbon — with Adversarial Reviewing by GPT-6.2 Astra and Claude Opus 5.5

Teams already write `SKILL.md`, runbooks, `MEMORY.md`, and `AGENTS.md` in plain Markdown — and agents re-read and re-interpret that prose with a frontier LLM on every turn, burning tens of thousands of tokens and 30–60 seconds to rediscover the exact same rules and steps.

**Agent Crystals** is an open-source toolkit and reference pattern that compiles workspace `.md` files and recurring tool runs into auditable **Data + Code** `.crystal.json` artifacts that replay in milliseconds at **0 LLM tokens** and fail closed whenever the source `.md` or workspace changes.

### What's Included

- **Zero-Dependency Node.js 22+ Compiler, Runner & Trace Miner (`src/`)** — CLI (`agent-crystals`) and ESM library with Knowledge + Procedural `.md` compilation, `node --permission` + `node:vm` script sandboxing, freshness gates, and noisy-trace workflow mining.
- **4-Tool Stdio MCP Server (`src/mcp-shim.mjs`)** — Plug into Claude Code, Cursor, Codex, Antigravity, or any MCP client (`crystal_list`, `crystal_compile`, `crystal_run`, `crystal_mine`).
- **Drop-In Antigravity Plugin (`integrations/antigravity/`)** — One-command install (`node integrations/antigravity/install.mjs`) bundling `mcp_config.json`, Crystal-first `rules/AGENTS.md`, and `SKILL.md`.
- **Native Harness Integration Pattern (`docs/HARNESS-INTEGRATION-GUIDE.md`)** — Copy-pasteable TypeScript, Python, and C#/.NET implementations for embedding zero-token Crystal execution directly into your own agent harness.

---

## The Core Idea

| Layer | Format | Role | Repeat-Run Cost | Handles Drift? |
| --- | --- | --- | --- | --- |
| **1. Tools** | **MCP / Host Tools** | **Hands** | Tool I/O | N/A |
| **2. Source** | **Markdown (`SKILL.md`, `MEMORY.md`, runbooks)** | **Human-readable source code** | Full LLM interpretation every run | Yes (via LLM every run) |
| **3. Compiled** | **Crystals (`*.crystal.json`)** | **Compiled Data + Code artifact** | **0 LLM tokens** (~milliseconds) | **Yes** — checks `.md` SHA-256 + `mtime` (`stale_source`) & pre-checks (`drift`) before step 0 |

- **Keep writing Markdown.** Never hand-author giant JSON workflows.
- **Works for both Knowledge AND Procedures:**
  - **Knowledge Markdown** (`MEMORY.md`, `AGENTS.md`, architecture indexes) compiles into a read-only **Knowledge Crystal** (`kind: "knowledge"`) for 0-token topic lookup (`{ query }`), section reading (`{ section }`), and on-disk link verification (`{ verifyLinks: true }`).
  - **Procedural Markdown** (`SKILL.md`, runbooks) compiles into a **Procedural Crystal** (`code.steps` or sandboxed `code.script`) with extracted tables, checks, and typed inputs.
- **Opt-in compile-on-first-use & strict freshness:** Every compiled Crystal stamps `source: { file, sha256, lastWriteUtc, compiledUtc }`. Before every run, the runner checks both the file's SHA-256 and whether the `.md` file's `mtime` is newer than the Crystal — a Crystal older than its `.md` file never silently executes (`stale_source`, `isOlderThanSource: true`, `0` tools run).

---

## 60-Second Quickstart (Zero Dependencies, Node.js 22+)

No `npm install` needed — everything runs on Node.js 22+ built-ins:

```bash
# 1. Run the full test suite (unit, Knowledge Crystals, E2E MCP, red-team attacks, scale/chaos)
npm test

# 2. Run the 60-second zero-mock end-to-end demo (Compiled Markdown + Noisy-Trace JIT Mining)
npm run demo

# 3. Compile & query a Knowledge Markdown example at 0 LLM tokens
node src/cli.mjs compile examples/project-memory.md --approve
node src/cli.mjs run project-memory --query "freshness security"
node src/cli.mjs run project-memory --section core_engineering_rules
node src/cli.mjs run project-memory --verifyLinks

# 4. Compile & run a Procedural Markdown example (Data table + sandboxed script)
node src/cli.mjs compile examples/check-module.md --approve
node src/cli.mjs run check-module --inputs '{"module":"runner"}'

# 5. Start the 4-tool MCP server for any MCP harness
node src/mcp-shim.mjs --workspace /path/to/repo

# 6. Or install the drop-in Antigravity plugin in one command
node integrations/antigravity/install.mjs
```

---

## Two Ways Crystals Are Made

### 1. Static Compile (`.md -> .crystal.json`) — Knowledge & Procedural
Compile an existing Markdown file into `.crystals/<name>.crystal.json`:
- **Knowledge example:** [`examples/project-memory.md`](examples/project-memory.md) — prose + topic directory table + links -> compiles with `0` LLM tokens into a queryable, link-verifying Knowledge Crystal.
- **Procedural example:** [`examples/check-module.md`](examples/check-module.md) — frontmatter + registry table + workspace checks + `@crystal-script` -> compiles with `0` LLM tokens into a sandboxed Data + Code Crystal.
- **Source freshness pin:** `source: { file, sha256, lastWriteUtc, compiledUtc }` — edit or touch the `.md` file and the runner immediately stops with `stale_source` (`0` tools run) so the harness recompiles cleanly.

### 2. On-the-Fly JIT Trace Mining (Messy Live Turns -> `.crystal.json` + `.md`)
Nobody has to decide up front that a task deserves a script:
1. The harness logs scrubbed `(prompt -> toolCalls[])` per turn into `.crystals/state/traces.jsonl`.
2. The subsequence miner finds **repeated core tool subsequences** across messy real turns — automatically skipping divergent exploratory `listFiles` / `grep` / `readFile` detours and one-off noise turns.
3. Varying arguments become typed `inputs`, constants become `data` + `checks`, and the shared **prompt fragment** becomes the trigger (strictly rejecting negated prompts like `"don't check..."` or trailing `"cancel"`).
4. It emits **both** a runnable `.crystal.json` **and** a clean human-readable companion `.md` you can inspect, edit, and share.

---

## Security Model

1. **Approve by Content Hash:** Every Crystal is pinned locally by canonical SHA-256 (`.crystals/state/approvals.json`). Cloned or modified Crystals return `needs_approval` (`0` tools run) until explicitly approved by the host/operator (MCP LLM callers cannot self-approve by default).
2. **Zero Hardcoded Secrets:** Crystals, trace logs, inputs, and outputs are scanned and scrubbed for common credentials. Runtime secrets are only read via `secret(name)` and redacted from all logs and results.
3. **Isolated Sandbox (`node --permission` + `node:vm`):** `code.script` runs in an isolated child process (`--permission --no-addons --disallow-code-generation-from-strings`, zero ambient fs/env/network/child_process) talking only to workspace-confined parent tools that block `.env*`, `.git/`, `.crystals/`, Windows 8.3 short-name bypasses, symlink escapes, and shell injection.
4. **No Blind Duplicate Writes:** When `writes: true`, the runner creates `.crystals/state/locks/<name>.lock` atomically before running and removes it only on clean completion. On crash, timeout, or failure, the lock stays on disk (`uncertain_write`) until explicitly cleared after inspection.

See **[FORMAT.md](FORMAT.md)** for the `.crystal.json` file format reference and **[SECURITY.md](SECURITY.md)** for our security policy.

---

## 4-Tool MCP Server & Antigravity Plugin

For harnesses without native Crystal support (Antigravity, Claude Code, Cursor, Codex), run:

```bash
node src/mcp-shim.mjs --workspace /path/to/repo
```

Exposes **4 tools** (with `--allow-exec` and `--allow-tool-approvals` both **off** by default for safe unattended MCP use):
- `crystal_list` — list `.crystals/*.crystal.json` with approval, lock, and `.md` freshness (`fresh` / `stale` / `none`)
- `crystal_compile` — compile a `.md` file or mined candidate into `.crystals/<name>.crystal.json` (+ optional companion `.md`)
- `crystal_run` — run by `name` + `inputs`, by `mdFile` + `inputs` (compile-on-first-use & stale auto-refresh for read-only Knowledge Crystals), or by auto-matching a `prompt` fragment; stops cleanly on `needs_approval`, `stale_source`, `drift`, `needs_confirmation`, or `uncertain_write`
- `crystal_mine` — record a scrubbed `(prompt, calls)` turn and return newly discovered repeatable tool subsequences

**Antigravity one-command plugin install** (bundles `mcp_config.json`, an always-on Crystal-first `rules/AGENTS.md`, and `skills/agent-crystals/SKILL.md`):

```bash
node integrations/antigravity/install.mjs
```

See [`integrations/antigravity/README.md`](integrations/antigravity/README.md), [`skill/SKILL.md`](skill/SKILL.md), and **[docs/HARNESS-INTEGRATION-GUIDE.md](docs/HARNESS-INTEGRATION-GUIDE.md)** for native vs. MCP integration guidance.

---

## Reproducible Benchmarks

Anyone who clones this repository can reproduce the full offline suite in ~15 seconds (and the live 3-way LLM comparison with `--live`):

```bash
npm run bench
node benchmarks/run-v2-benchmarks.mjs --live --out benchmarks/benchmark-report.md
```

### Part A — Local Runtime, Compiler, Miner & MCP Benchmarks (Offline, Node v22.19.0)

| Benchmark | Measured Result | Accuracy / Safety |
| --- | --- | --- |
| **Static `.md -> .crystal` compile** (`SKILL.md` / Data+Code runbook) | **p50 1.11–2.02 ms** (`0` LLM tokens) | 40/40 valid |
| **Deterministic replay (`code.steps`, 30×)** | **p50 144.8 ms** (`p99 162.3 ms`, `0` LLM tokens) | 30/30 verified |
| **Sandboxed replay (`code.script`, `node --permission`, 30×)** | **p50 114.2 ms** (`p99 143.9 ms`, `0` LLM tokens) | 30/30 verified |
| **Fail-closed gates** (`needs_approval` / `stale_source` / `drift` / lock) | **p50 0.41–1.38 ms** | **0 tools dispatched** (80/80) |
| **Messy raw-trace subsequence mining** (200 noisy turns, 6 workflows, 0 manual projection) | **101.6 ms** (`28.3 ms` @ 50 turns) | **6/6 recall (100%)**, **0** false positives, **20/20** negated prompts blocked |
| **Thin 4-tool live stdio MCP shim** (`crystal_list` / prompt-matched `crystal_run`) | **p50 3.39 ms** (`284.5 req/s`) / **p50 138.7 ms** | 30/30 verified (`0` LLM tokens) |

### Part B — Live 3-Way Comparison (Codex CLI `gpt-5.6-luna`, 5 Modules, Real Drift on Run 3)

Uses the checked-in 29-line [`benchmarks/fixtures/SKILL.md`](benchmarks/fixtures/SKILL.md) across identical temporary Git repos (`pyproject.toml` moved to `config/pyproject.toml` and bumped `3.2.0 -> 3.3.0` on Run 3):

| Arm | Verified | Live LLM Calls | Total Tokens (`in+out`) | Uncached In+Out | Total Wall Time | Steady-State Non-Drift Avg |
| --- | :---: | ---: | ---: | ---: | ---: | ---: |
| **Arm 1: Pure LLM** | 5/5 (100%) | 5 | 197,183 | 49,215 | 124.2 s | 26,248 ms |
| **Arm 2: LLM + `SKILL.md`** | 5/5 (100%) | 5 | 410,843 | 43,739 | 173.1 s | 36,060 ms |
| **Arm 3: Crystal v2 (Compiled `SKILL.md`)** | **5/5 (100%)** | **1** *(Run 3 heal)* | **101,497 (-48.5% / -75.3%)** | **10,233 (-79.2% / -76.6%)** | **37.4 s (-69.9% / -78.4%)** | **239.9 ms (~109× faster, 0 tokens)** |

- **Run 3 drift handling:** fail-closed `drift` detected in **6.00 ms** (`0` tools dispatched) -> 1 live LLM heal of `SKILL.md` (`101,497` tokens) -> `4.62 ms` deterministic recompile -> Runs 4–5 replayed in `143–150 ms` at **0 LLM tokens**.
- *Honest disclosure:* Because `benchmarks/fixtures/SKILL.md` includes a fenced `sh` block, initial compilation ran deterministically in `3.56 ms` (`0` LLM tokens). Prose-only procedural Markdown without fenced commands uses 1 initial LLM compile call via `compileMarkdownFile(..., { llm })`.

See **[`benchmarks/benchmark-report.md`](benchmarks/benchmark-report.md)** for the full machine-generated Part A & B report.

### Part C — Real Production Codebase Qualification (17,896-File Repo, 81 KB & 96 KB Markdown Docs)

Tested in [Talavine Code](docs/HARNESS-INTEGRATION-GUIDE.md) against a real 17,896-file `.NET`/Blazor production checkout on two large engineering specification files using **pure IDF (`ln((N+2)/(df+1))`) + parameter-free Otsu (1979) thresholding** (zero arbitrary result caps) and lean JSON responses:

- **SQLite permanent-delete journal** (`96.4 KB` Markdown -> `39.4 KB` Crystal query payload, `-59.1%`): write a read-only SQLite query graded against **24** production-derived databases.
- **Evidence quotation recovery** (`80.6 KB` Markdown -> `21.8 KB` Crystal query payload, `-73.0%`): write a pure JavaScript UTF-16 quotation validator graded in Deno 2 against **29** production-derived passages.

Across **8 completed A/B pairs** (2 models × 2 tasks × 2 trials = `106` executable cases per model, `212` total):

| Model | Executable Cases (Full `.md` → Crystal) | Input Tokens (Full `.md` → Crystal) | Output Tokens (Full `.md` → Crystal) | Total Tokens Saved (`in+out`) |
| --- | :---: | ---: | ---: | ---: |
| **Gemini CLI (`gemini-4-neon-low`)** | 106/106 → **106/106** | 218,591 → **168,148 (-23.1%)** | 13,242 → **10,545 (-20.4%)** | **-22.9%** (-53,140) |
| **Codex CLI (`gpt-5.6-luna`)** | 68/106 → **79/106** (+11) | 160,440 → **114,184 (-28.8%)** | 4,948 → 6,173 (+24.8%)* | **-27.2%** (-45,031) |
| **Combined (8/8 pairs saved input)** | **174/212 (82.1%) → 185/212 (87.3%)** | **379,031 → 282,332 (-25.5%)** | **18,190 → 16,718 (-8.1%)** | **-24.7%** (-98,171) |

*\*On the 81 KB JavaScript task, Codex's Full Markdown runs stopped early and failed (`10/29` × 2), whereas Crystal focused it on the right spec (`28/29` and `16/29`), accounting for its higher output tokens. On Gemini—where both arms solved `106/106`—Crystal cut output/reasoning tokens by **20.4%** overall (and **21.0% / 45.5%** on the 81 KB JS trials).*

- **On-demand compilation & warm reuse (`crystal-tool`, fresh CLI process):** Both Gemini CLI and Codex CLI compiled the `96.4 KB` doc on the first `crystals.query_md` call (`compiledOnFirstUse: true`), reused the persisted `.crystal.json` from a fresh process (`compiledOnFirstUse: false`), and passed **24/24** SQL cases on all 4 cold + warm runs (**96/96 total**).
- **Short-document overhead control:** Across 16 held-out fact, table, and missing-info (`UNKNOWN`) queries on Gemini CLI and Codex CLI, both arms answered **16/16 (100%)**; Crystals saved `1,105–1,468` input tokens per query on a 100-item handbook and added only **`+31` input tokens** on a 2-line note (`ticket.md`).
- *Honest disclosure:* Individual LLM coding trials still exhibit model variance (e.g., Codex scored `24/24` on SQL trial 1 and `11/24` on trial 2 with the exact same `31,079`-token Crystal prompt). Knowledge Crystals reliably cut prompt size and noise on large docs (`8/8` pairs); deterministic `0`-token replay comes from procedural `code.steps`/`code.script` Crystals (Part B).

---

## Prior Art & Positioning

Agent Crystals does **not** claim to invent trace compilation, macro recording, or tracing JIT deoptimization. It is a **practical, security-first, zero-dependency implementation** of an established technique — focused on compiling Markdown teams already keep in Git into reviewable, fail-closed `.crystal.json` artifacts.

Related research and commercial systems exploring the same compile-and-replay loop:

- **[SkillCache](https://arxiv.org/abs/2611.10022)** (*How Much Skill Orchestration Can LLM Agents Compile Away?*) — one-trace specialization of agent skills into executable capsules with natural-language fallback and local deoptimization (reporting 74–81% token reductions on 87 SkillsBench tasks, and showing why zero-shot static compilation of prose without execution evidence is brittle).
- **[FlashScript](https://arxiv.org/abs/2610.33876)** (USC & Microsoft Research) — compiles recurring agent traces into reusable neuro-symbolic programs that keep deterministic steps in code and isolate model calls to explicit judgment points.
- **[PreAct](https://arxiv.org/abs/2606.17929)** (Pine AI) — compiles computer-use agent runs into verified state-machine programs gated by an independent evaluator before admission.
- **[ActionEngine](https://arxiv.org/abs/2602.20502)** (Georgia Tech & Microsoft Research) — builds updatable offline state-machine graphs for programmatic web execution with reactive patching on failure.
- **[Self-Healing Harness](https://arxiv.org/abs/2609.24130)** (UIC & Capital One AI Labs) — admission control and corpus-level regression checking for agent self-modifications, finding that 55% of unchecked repairs fixed the triggering failure while breaking earlier working cases.
- **Commercial browser/agent caches** such as Stagehand and Skyvern cache generated actions/code internally with LLM fallback on failure.

### What Agent Crystals focuses on

1. **Markdown teams already maintain:** compiles existing `SKILL.md`, `MEMORY.md`, `AGENTS.md`, and runbooks directly into `.crystals/*.crystal.json` pinned to source `mtime` + `sha256` (fail-closed `stale_source` if the `.md` changes).
2. **Repo-native trust & security model:** canonical SHA-256 approval pinning, Zero-Secret compile and runtime scrubbing, write-ahead `.lock` (`uncertain_write`) crash barriers, `node --permission` + null-prototype VM sandboxing, and Windows/POSIX path confinement.
3. **Drop-in adoption path:** zero runtime dependencies, a 4-tool MCP server (`src/mcp-shim.mjs`), an Antigravity plugin (`integrations/antigravity/`), and a [Harness Integration Guide](docs/HARNESS-INTEGRATION-GUIDE.md) for teams implementing the pattern natively.

*Roadmap ideas inspired by the literature above: optional golden-case regression suites before promoting a repaired Crystal (from Self-Healing Harness), explicit bounded LLM judgment steps inside compiled artifacts (from FlashScript), and a larger SkillsBench comparison.*

---

## Repository Layout

- [`FORMAT.md`](FORMAT.md) — Practical reference for the `.crystal.json` (`crystal/0.2`) file format
- [`docs/HARNESS-INTEGRATION-GUIDE.md`](docs/HARNESS-INTEGRATION-GUIDE.md) — Native (TypeScript, Python, C#) & MCP harness integration guide
- [`src/`](src/) — Zero-dependency compiler (`md-compiler.mjs`), sandboxed runner & freshness checker (`runner.mjs`), validator & stores (`crystal.mjs`), noisy-trace miner (`trace-miner.mjs`), CLI (`cli.mjs`), and 4-tool MCP server (`mcp-shim.mjs`)
- [`test/`](test/) — Unit, Knowledge Crystal, E2E MCP, 37 red-team attack, and scale/chaos stress suites
- [`examples/`](examples/) — Crisp Knowledge (`project-memory.md`) and Procedural (`check-module.md`) Markdown examples
- [`benchmarks/`](benchmarks/) — Reproducible offline + live 3-way benchmark runner, fixtures, and report
- [`integrations/antigravity/`](integrations/antigravity/) — Drop-in Antigravity plugin (`plugin.json`, `mcp_config.json`, Crystal-first `rules/AGENTS.md`, `SKILL.md`, and cross-platform `install.mjs`)
- [`skill/SKILL.md`](skill/SKILL.md) — Companion agent skill for the 4-tool MCP server

Licensed under the [Apache License, Version 2.0](LICENSE) (`Copyright 2026 Scott Crossen`).
