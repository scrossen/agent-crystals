# Production Quality vs. Overhead Report (17,896-File Codebase)

The first question any engineer asks about context compression, Markdown compilation, or smart retrieval is simple:

> **Does cutting token overhead hurt the quality of the answer?**

Toy fixtures and LLM-as-a-judge scores cannot answer that convincingly. To test this rigorously, we ran end-to-end live coding benchmarks against a real **17,896-file `.NET`/Blazor production codebase** (using [Talavine Code](../docs/HARNESS-INTEGRATION-GUIDE.md) as the host harness), across **4 distinct subsystems (`640 KB` of real engineering Markdown specifications)**, grading every generated SQL and JavaScript implementation directly against the production codebase's own compiled C# oracle assemblies (**107 held-out executable test cases per model**).

---

## 1. Benchmark Suite (4 Real Production Subsystems, 107 Executable Oracle Cases)

Every task requires subtle, repository-specific invariants documented in large Markdown specifications (none guessable from general LLM training):

| # | Production Subsystem Specification | Raw Markdown | Crystal Query Payload (IDF + Otsu) | Objective Executable Oracle |
| --- | --- | ---: | ---: | --- |
| 1 | **Messaging & sync deletion contract** | 96.6 KB | 39.4 KB (`-59.2%`) | SQLite read-only permanent-delete journal preview with tombstones & canonical survivor tie-breaking (**24** SQLite DBs) |
| 2 | **Document evidence & citation recovery** | 80.8 KB | 21.8 KB (`-73.0%`) | Pure JavaScript UTF-16 / astral-surrogate / wrapped-PDF quotation validator (**29** Deno 2 passages) |
| 3 | **Coding harness tool-permission policy** | 279.3 KB | 75.1 KB (`-73.1%`) | Pure JavaScript glob, alias, mode, and risky-floor permission evaluator (**30** Deno 2 policy cases) |
| 4 | **Model routing & context-fit ranker** | 183.6 KB | 93.7 KB (`-49.0%`) | Pure JavaScript current-vs-growable window, irreducible-input, and compaction-tier ranker (**24** Deno 2 routing cases) |
| **Total** | **4 subsystems (17,896 tracked files)** | **640.3 KB** | **230.0 KB (`-64.1%`)** | **107 executable production-oracle cases per model** |

Each A/B pair runs two fresh isolated checkouts of the full repository in alternating arm order:
- **Baseline:** Context Engine OFF, `crystals.*` and `context.search` denied (standard file read / grep / glob exploration).
- **Combined:** Dynamic-headroom Context Engine ON (route-window headroom scaling + per-lane Otsu thresholding + overflow manifest + SHA-256 Crystal deduplication) + Markdown Crystals ON (`crystals.query_md` with pure IDF `ln((N+2)/(df+1))` + Otsu retrieval and lean JSON responses).

---

## 2. Primary 4-Subsystem Live A/B Results

### Per-Subsystem Breakdown

| Model / Subsystem | Baseline Passed | Combined Passed | +Imp / -Reg | Input Tokens (Base → Comb) | Output Tokens (Base → Comb) | Wall Time | Tool Calls |
| --- | ---: | ---: | :---: | ---: | ---: | ---: | :---: |
| **Gemini (`gemini-4-neon-low`)** / SQLite delete journal | 24/24 | **24/24** | +0 / -0 | 75,654 → **61,865** (`-18.2%`) | 3,636 → 3,996 (`+9.9%`) | 85.6s → 88.2s | 3 → 3 |
| **Gemini (`gemini-4-neon-low`)** / Evidence JS validator | 29/29 | **29/29** | +0 / -0 | 102,752 → **73,973** (`-28.0%`) | 4,315 → **3,221** (`-25.4%`) | 75.4s → **45.6s** | 4 → 3 |
| **Gemini (`gemini-4-neon-low`)** / Harness permissions | 30/30 | **30/30** | +0 / -0 | 141,129 → **77,669** (`-45.0%`) | 3,500 → **2,923** (`-16.5%`) | 71.0s → **63.4s** | 5 → **2** |
| **Gemini (`gemini-4-neon-low`)** / Model context-fit ranker | 24/24 | **24/24** | +0 / -0 | 141,223 → **117,249** (`-17.0%`) | 4,287 → **3,603** (`-16.0%`) | 73.3s → **57.8s** | 3 → 3 |
| **Codex (`gpt-5.6-luna`)** / SQLite delete journal | *(upstream content-policy error on baseline arm)* | — | — | — | — | — | — |
| **Codex (`gpt-5.6-luna`)** / Evidence JS validator | 18/29 | 10/29 | +1 / -9 | 386,620 → **50,820** (`-86.9%`) | 1,876 → 2,265 (`+20.7%`) | 66.3s → 66.8s | 3 → **1** |
| **Codex (`gpt-5.6-luna`)** / Harness permissions | 30/30 | 21/30 | +0 / -9 | 490,861 → **67,815** (`-86.2%`) | 1,589 → **914** (`-42.5%`) | 87.8s → **62.8s** | 4 → **1** |
| **Codex (`gpt-5.6-luna`)** / Model context-fit ranker | 12/24 | **24/24** | **+12 / -0** | 23,800 → 104,348 | 643 → 1,405 | 21.5s → 81.1s | 0 → **3** |

### Aggregate by Model (Completed Pairs)

| Model | Baseline Passed | Combined Passed | Net (+Imp / -Reg) | Input Saved | Output Saved | Total Saved (`in+out`) | Wall Time | Tool Calls |
| --- | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: |
| **Gemini CLI (`gemini-4-neon-low`)** | 107/107 (100%) | **107/107 (100%)** | **+0 / -0** | **-28.2%** | **-12.7%** | **-27.7%** (-131,997) | **-16.5%** | **-26.7%** |
| **Codex CLI (`gpt-5.6-luna`)** | 60/83 (72.3%) | 55/83 (66.3%) | +13 / -18 | **-75.3%** | +11.6% | **-74.9%** (-678,342) | +20.0% | **-28.6%** |

---

## 3. All Companion Qualification Runs (No Cherry-Picking)

Every qualification run executed on this codebase is reported here — including earlier runs that surfaced real failure modes we subsequently fixed:

1. **2-Subsystem Live Combined A/B (SQLite delete journal + Evidence JS validator, 4 pairs):**
   - **Gemini:** `53/53 → 53/53` (`+0/-0`), **-47.4% input**, **-33.9% output**, **-46.8% total tokens**, **2.3× faster** (`175.8s → 75.6s`), solving the 24-case SQLite task with **0 tool calls** directly from the dynamic Context Pack.
   - **Codex:** `34/53 → 42/53` (**+8 cases better than baseline**), **-67.3% input**, **-28.9% output**, **-67.2% total tokens**, **1.5× faster** (`273.1s → 183.2s`).
2. **4-Subsystem Run 1 — Before the "Starting Pointer" Guidance Fix (6 completed pairs):**
   - **Gemini:** `77/77 → 77/77` (`+0/-0`), **-39.1% input**, **-23.4% output**, **-45.7% wall time**, **-60.0% tool calls**.
   - **Codex:** `70/77 → 40/77` (`+4/-34`), **-86.0% input**, **-87.0% tool calls** — surfaced a **premature-stop failure mode** where overconfident prompt wording (*"if the context pack already gives you the answer, use it directly"*) caused Codex to stop at **0 tool calls** and guess implementation details from clipped prose excerpts.
   - Reframing injected excerpts and `crystals.query_md` explicitly as **starting pointers** (instructing models to verify exact code/contract behavior in the cited source file before coding) cut Codex's premature-stop regressions nearly in half (`-34 → -18`) and lifted the Model Context-Fit task from `12/24 → 24/24` (`+12/-0`) in the primary run above.
3. **Static Payload A/B (Context Engine OFF, Crystals-only IDF + Otsu, 8 pairs, 212 executable cases):**
   - **Gemini:** `106/106 → 106/106` (`+0/-0`), **-23.1% input**, **-20.4% output** (`-22.9%` total).
   - **Codex:** `68/106 → 79/106` (**+11 net cases higher**), **-28.8% input** (`-27.2%` total).
4. **On-Demand CLI Cold Compile + Fresh-Process Warm Reuse:**
   - **4/4 PASS (96/96 SQL cases)** across Gemini and Codex cold + warm runs (removing the earlier arbitrary 8-rule cap fixed Codex's warm-run regression from `11/24` to `24/24`).
5. **Short-Document Overhead Control (16 held-out fact, table, and missing-info queries):**
   - **16/16 (100%)** on both models; saved `1,105–1,468` input tokens per query on a 100-item handbook and added only **`+31` input tokens** on a 2-line control note.

---

## 4. Honest Verdict

1. **Zero quality loss when the model uses Crystals + Context Engine to navigate and verifies cited source code:**
   - Across **all 4** qualification runs on Gemini (**343 executable production-oracle evaluations**: `106/106`, `53/53`, `77/77`, `107/107`), Gemini hit **343/343 (100.0%) with zero regressions**, while cutting **23–47% total tokens**, **13–34% output tokens**, and **17–57% wall time**.
   - On Codex's Model Context-Fit task—where it paired `crystals.query_md` with targeted source verification (`3` tool calls)—accuracy doubled from **`12/24` (Baseline) → `24/24` (Combined, `+12/-0`)**.
2. **Real behavioral pitfall to design around — premature stopping on prose summaries:**
   - On eager/shortcutting models, getting a fast, clean Crystal query response on Turn 1 can tempt the model to stop after **1 tool call** (`-86%` input tokens) without checking the underlying implementation file. Whenever a Markdown summary abbreviates an edge case (e.g., listing 6 of 10 risky tool globs in prose while the C# class enforces all 10), stopping early loses edge-case accuracy (`30/30 → 21/30`).
3. **Practical engineering takeaway:**
   - **Knowledge Crystals + Dynamic-Headroom Context Engine** eliminate 28–75% of exploration bloat without degrading answer quality *provided your harness treats compiled Markdown as a high-signal index and requires targeted source verification for exact code reproduction*.
   - **Procedural Crystals (`code.steps` / `code.script`)** remain the deterministic path for repeatable tasks—replaying verified workflows in ~145 ms at **0 LLM tokens** with fail-closed drift and freshness gates (see [`benchmark-report.md`](benchmark-report.md)).
