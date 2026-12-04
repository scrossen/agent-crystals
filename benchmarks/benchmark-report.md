# Agent Crystals v2 (`crystal/0.2`) — Reproducible Benchmark Report

- **Generated (UTC):** `2026-12-04 00:37:35Z`
- **Runtime:** Node.js `v22.19.0`, Python `3.10.2`, Git `2.56.0.windows.3` on `Windows_NT 10.0.26300` (`x64`, 32 logical cores)
- **Checked-In Skill Fixture:** [`fixtures/SKILL.md`](fixtures/SKILL.md) (exact `SKILL.md` used in both Part A and Part B Arm 2 & Arm 3)
- **Mode:** Full Suite (Part A Offline + Part B Live 3-Way via Codex CLI `gpt-5.6-luna`, reasoning=`low`)

## Reproduce Locally

```bash
# Part A — 100% offline, zero external dependencies (~10-20s):
node benchmarks/run-v2-benchmarks.mjs

# Part A + Part B — Live 3-way LLM vs. SKILL.md vs. Crystal v2 (requires Codex CLI):
node benchmarks/run-v2-benchmarks.mjs --live --out benchmarks/benchmark-report.md
```

---

## Part A — Reproducible Local Runtime, Compiler, Miner & MCP Benchmarks

All Part A measurements execute on a fresh isolated temporary copy of `fixtures/repo/` initialized with a real Git history (5 per-module commits) and cleaned up in `finally`.

### A.1 Static `.md -> .crystal` Compilation (0 LLM Tokens)

| Source Markdown | Mode | Runs | Valid | LLM Tokens | Min (ms) | p50 (ms) | p95 (ms) | Max (ms) |
| --- | --- | ---: | :---: | ---: | ---: | ---: | ---: | ---: |
| `fixtures/SKILL.md` | `code.steps` (3 steps + 2 checks) | 20 | 20/20 | 0 | 1.80 | 2.02 | 4.31 | 7.73 |
| `runbooks/release-check.md` | Data + Code (Markdown table + `code.script`) | 20 | 20/20 | 0 | 0.98 | 1.11 | 1.29 | 1.55 |

### A.2 Deterministic Replay Latency (0 LLM Tokens)

| Crystal Path | Workload | Warm Runs | Verified Accuracy | LLM Tokens | Min (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
| --- | --- | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `code.steps` | `readFile` + `python -m py_compile` + `git log` (5 modules) | 30 | 30/30 (100%) | 0 | 128.1 | 144.8 | 162.1 | 162.3 | 162.3 |
| `code.script` (OS-isolated) | `node --permission --disallow-code-generation-from-strings` + `node:vm` + `data` table + `readFile` + `git` | 30 | 30/30 (100%) | 0 | 108.8 | 114.2 | 135.2 | 143.9 | 143.9 |

### A.3 Fail-Closed Gate Detection Latency (`0` Tools Dispatched)

| Safety Gate | Trigger Condition | Runs | `toolsRun === 0` | Min (ms) | p50 (ms) | p95 (ms) | Max (ms) |
| --- | --- | ---: | :---: | ---: | ---: | ---: | ---: |
| `stale_source` | 1-byte edit to `SKILL.md` | 20 | 20/20 | 0.83 | 1.08 | 1.40 | 2.00 |
| `drift` | Checked file `pyproject.toml` moved to `config/pyproject.toml` | 20 | 20/20 | 0.91 | 1.09 | 2.07 | 2.41 |
| `needs_approval` | Unapproved Crystal SHA-256 hash | 20 | 20/20 | 0.32 | 0.41 | 0.63 | 1.89 |
| `uncertain_write` | Pre-existing write-ahead lock on `writes: true` Crystal | 20 | 20/20 | 1.08 | 1.38 | 2.41 | 2.62 |

### A.4 Noisy Raw-Trace Subsequence Mining Scalability (Zero Manual Projection)

Synthetic noisy agent traces bury recurring multi-step workflows inside 3–8 random exploratory detours (`listFiles`, `grep`, `readFile`) plus 20% unrelated one-off noise turns. Zero manual projection is performed.

| Total Turns (`N`) | Recurring Turns | 1-Off Noise Turns (20%) | Workflow Recall | False-Positive Candidates | Mining Latency (ms) |
| ---: | ---: | ---: | :---: | ---: | ---: |
| 10 | 8 | 2 | 4/4 (100%) | 0 | 12.6 |
| 50 | 40 | 10 | 6/6 (100%) | 0 | 28.3 |
| 100 | 80 | 20 | 6/6 (100%) | 0 | 46.3 |
| 200 | 160 | 40 | 6/6 (100%) | 0 | 101.6 |

- **Negated & Unsafe Prompt Rejection:** `20/20` rejected (`no_match`, covering leading negations, trailing multi-clause cancellations, and compound destructive prompts).
- **Note on `N = 10`:** With 20% (2) one-off noise turns and `minSupport = 2`, 8 recurring turns can hold at most 4 recurring workflows (4 × 2); at `N = 50, 100, 200`, all 6 distinct recurring workflows are active and recalled at `6/6` with `0` false positives.

### A.5 Thin 4-Tool Live Stdio MCP Shim Throughput

Spawned live `node src/mcp-shim.mjs --allow-exec` (exposed tools: `crystal_list`, `crystal_compile`, `crystal_run`, `crystal_mine`, pre-approved via host `ApprovalStore` without `--allow-tool-approvals`).

| JSON-RPC Method | Calls | Verified | LLM Tokens | Min (ms) | p50 (ms) | p95 (ms) | Max (ms) | Throughput (req/s) |
| --- | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `crystal_list` | 30 | 30/30 | 0 | 2.64 | 3.39 | 5.00 | 5.57 | 284.5 |
| `crystal_run` (prompt-matched, 3 real steps) | 30 | 30/30 | 0 | 128.5 | 138.7 | 161.7 | 162.0 | 7.0 |

---

## Part B — Live 3-Way Comparison: Pure LLM vs. `SKILL.md` vs. Crystal v2

- **Live Provider / Model:** Codex CLI (`codex-cli 0.164.0`), model `gpt-5.6-luna`, `model_reasoning_effort="low"`, `mcp_servers={}`, `--sandbox workspace-write`.
- **Workload:** 5 real Python modules (`src/billing.py`, `src/auth.py`, `src/orders.py`, `src/reports.py`, `src/sync.py`), verifying (1) `pyproject.toml` project name & version, (2) `python -m py_compile <module>`, and (3) `git log -n 1 --oneline <module>`.
- **Real Drift Injection (Run 3):** Before Run 3 (`src/orders.py`), `pyproject.toml` is physically moved to `config/pyproject.toml` and its version bumped `3.2.0` -> `3.3.0`.
- **Arm 3 Compilation Mode:** Deterministic zero-LLM Markdown compile (`compileMarkdownFile("SKILL.md")`, `3.56 ms`, `0` LLM tokens, `v1=3b931b829433`). On Run 3 drift: fail-closed in `6.00 ms` (`0` tools) -> 1 live LLM repair of `SKILL.md` -> deterministic recompile (`4.62 ms`, `v2=04046df3207b`) -> 0-token replays on Runs 4–5.

### Aggregate 3-Way Results (Runs 1–5)

| Arm | Verified Accuracy | Live LLM Calls | Total Tokens (`in + out`) | Uncached Input + Output | Cached Input Tokens | Tool Calls | Total Wall Time (ms) | Non-Drift Run Avg Wall (ms) |
| --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Arm 1: Pure LLM** | 5/5 (100%) | 5 | 197,183 | 49,215 | 147,968 | 5 | 124231.9 | 26248.0 |
| **Arm 2: LLM + SKILL.md** | 5/5 (100%) | 5 | 410,843 | 43,739 | 367,104 | 15 | 173076.4 | 36059.5 |
| **Arm 3: Crystal v2** | 5/5 (100%) | 1 | 101,497 | 10,233 | 91,264 | 19 | 37350.9 | 239.9 |

### Measured Amortization Savings (Arm 3 Crystal v2)

- **Total Tokens Saved vs. Arm 1 (Pure LLM):** `48.5%` (197,183 -> 101,497 tokens across 5 runs including live Run 3 drift heal)
- **Total Tokens Saved vs. Arm 2 (LLM + `SKILL.md`):** `75.3%` (410,843 -> 101,497 tokens across 5 runs)
- **Total Wall-Clock Time Saved vs. Arm 1 (Pure LLM):** `69.9%` (124231.9 ms -> 37350.9 ms)
- **Total Wall-Clock Time Saved vs. Arm 2 (LLM + `SKILL.md`):** `78.4%` (173076.4 ms -> 37350.9 ms)
- **Steady-State Non-Drift Replay Speedup vs. Pure LLM:** `109.4x` faster (`239.9 ms` vs. `26248.0 ms`, `0` LLM tokens per replay)

### Per-Run Breakdown

| Arm | Run | Module | Execution Path | Drift | Verified | Total Tokens | Input (Cached) | Output | Tools | Wall (ms) | Verification Notes |
| --- | ---: | --- | --- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | --- |
| Arm 1: Pure LLM | 1 | `src/billing.py` | Live LLM | No | PASS | 37,459 | 37,104 (30,080) | 355 | 1 | 43418.8 | proj=true ver=true(3.2.0) py_compile=true hash=true(8c59968) |
| Arm 1: Pure LLM | 2 | `src/auth.py` | Live LLM | No | PASS | 39,852 | 39,535 (31,360) | 317 | 1 | 18702.3 | proj=true ver=true(3.2.0) py_compile=true hash=true(0152fcf) |
| Arm 1: Pure LLM | 3 | `src/orders.py` | Live LLM | Yes | PASS | 39,803 | 39,533 (31,360) | 270 | 1 | 19239.8 | proj=true ver=true(3.3.0) py_compile=true hash=true(b5ee811) |
| Arm 1: Pure LLM | 4 | `src/reports.py` | Live LLM | Yes | PASS | 39,818 | 39,534 (31,360) | 284 | 1 | 19823.7 | proj=true ver=true(3.3.0) py_compile=true hash=true(8dcf7f7) |
| Arm 1: Pure LLM | 5 | `src/sync.py` | Live LLM | Yes | PASS | 40,251 | 39,734 (23,808) | 517 | 1 | 23047.3 | proj=true ver=true(3.3.0) py_compile=true hash=true(c0edcd5) |
| Arm 2: LLM + SKILL.md | 1 | `src/billing.py` | Live LLM + SKILL.md | No | PASS | 81,987 | 81,413 (71,808) | 574 | 3 | 29426.0 | proj=true ver=true(3.2.0) py_compile=true hash=true(4b8138b1e4a467d789cd7ce810ed0fac9a76f13e) |
| Arm 2: LLM + SKILL.md | 2 | `src/auth.py` | Live LLM + SKILL.md | No | PASS | 81,640 | 81,145 (71,680) | 495 | 3 | 26271.3 | proj=true ver=true(3.2.0) py_compile=true hash=true(0f2fb51) |
| Arm 2: LLM + SKILL.md | 3 | `src/orders.py` | Live LLM + SKILL.md | Yes | PASS | 81,967 | 81,356 (71,680) | 611 | 3 | 28838.5 | proj=true ver=true(3.3.0) py_compile=true hash=true(da031b0) |
| Arm 2: LLM + SKILL.md | 4 | `src/reports.py` | Live LLM + SKILL.md | Yes | PASS | 82,904 | 82,182 (72,192) | 722 | 3 | 32301.3 | proj=true ver=true(3.3.0) py_compile=true hash=true(4e83558b9eb2b3672e505e4c3964fad93a1f0c15) |
| Arm 2: LLM + SKILL.md | 5 | `src/sync.py` | Live LLM + SKILL.md | Yes | PASS | 82,345 | 81,716 (79,744) | 629 | 3 | 56239.4 | proj=true ver=true(3.3.0) py_compile=true hash=true(e7f341182192ca3f658fb98ee31a8a84bf59be20) |
| Arm 3: Crystal v2 | 1 | `src/billing.py` | Crystal v1 Replay | No | PASS | 0 | 0 (0) | 0 | 3 | 430.9 | 0tok=true proj=true ver=3.2.0 py_compile=true hash=4b8138b |
| Arm 3: Crystal v2 | 2 | `src/auth.py` | Crystal v1 Replay | No | PASS | 0 | 0 (0) | 0 | 3 | 235.6 | 0tok=true proj=true ver=3.2.0 py_compile=true hash=0f2fb51 |
| Arm 3: Crystal v2 | 3 | `src/orders.py` | Drift (0 tools) + 1x LLM Heal -> v2 | Yes | PASS | 101,497 | 100,833 (91,264) | 664 | 7 | 36387.7 | drift(6.00ms, 0 tools) -> heal(36221.2ms) -> v2(04046df3) ver=3.3.0 hash=da031b0 |
| Arm 3: Crystal v2 | 4 | `src/reports.py` | Crystal v2 Replay | Yes | PASS | 0 | 0 (0) | 0 | 3 | 143.2 | 0tok=true proj=true ver=3.3.0 py_compile=true hash=4e83558 |
| Arm 3: Crystal v2 | 5 | `src/sync.py` | Crystal v2 Replay | Yes | PASS | 0 | 0 (0) | 0 | 3 | 149.9 | 0tok=true proj=true ver=3.3.0 py_compile=true hash=e7f3411 |

---

## Honest Methodology & Scope Disclosures

- **Fairness Across Live Arms:** All three Part B arms ran on identical fresh copies of `fixtures/repo/` with identical deterministic Git histories, identical `codex exec` model/reasoning/sandbox flags, and explicit drift-fallback instructions so Arm 1 and Arm 2 are not penalized by ambiguous prompts. `fixtures/SKILL.md` is a concise, idiomatic 29-line skill checked into this repository for full inspection.
- **Deterministic Compile vs. Prose-Only Compile:** Because `fixtures/SKILL.md` includes an explicit fenced `sh` command block, Arm 3 used `compileMarkdownFile("SKILL.md")` in zero-LLM deterministic mode (`0` tokens to compile v1 and recompile v2 after the live LLM updated `SKILL.md`). A prose-only `SKILL.md` without fenced commands would incur 1 initial LLM compile call via `compileMarkdownFile(..., { llm })`.
- **Token Accounting & Caching:** Codex CLI reports `input_tokens`, `cached_input_tokens`, and `output_tokens` per turn. Total tokens are reported as `input_tokens + output_tokens` alongside separate uncached-input+output and cached-input columns for full transparency. Dollar cost is not estimated for subscription CLIs.
- **Transport Variance:** In environments where Codex WebSocket transport falls back to HTTPS, per-turn live LLM wall-clock includes that CLI transport handshake equally across Arms 1, 2, and Arm 3's Run 3 heal call.
- **Deterministic Scope:** Agent Crystals accelerate repeatable, verifiable multi-tool procedures (read/check/compile/build/test/git inspection). Open-ended design, creative writing, and judgment tasks remain on the LLM.
- **Zero Temp Residue:** All temporary Git workspaces, `.crystals/` stores, and MCP child processes are created under OS temp storage and verified deleted in `finally`.
