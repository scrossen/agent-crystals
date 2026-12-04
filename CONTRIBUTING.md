# Contributing to Agent Crystals

Thank you for helping make **Agent Crystals** a fast, auditable, zero-dependency compiler, runner, trace miner, and MCP server for compiled Markdown (`.crystal.json`) tools.

## Repository Layout

- [`FORMAT.md`](FORMAT.md) — Practical reference for the `.crystal.json` (`crystal/0.2`) file format (Knowledge + Procedural compilation, freshness, trace mining, safety rules, and 4-tool MCP server).
- [`docs/HARNESS-INTEGRATION-GUIDE.md`](docs/HARNESS-INTEGRATION-GUIDE.md) — Guide for integrating native or MCP-based agent harnesses with opt-in compile-on-first-use.
- [`src/`](src/) — Zero-dependency Node.js 22+ ESM implementation:
  - `src/crystal.mjs` — Validator, canonical SHA-256 hashing, Zero-Secret scanner/scrubber, atomic `ApprovalStore` and `WriteLockStore`.
  - `src/md-compiler.mjs` — Deterministic `.md -> .crystal` compiler (Procedural + Knowledge Crystals, `source.lastWriteUtc` + `compiledUtc` + `sha256` stamping, plus optional LLM compile mode).
  - `src/runner.mjs` — `checkSourceFreshness`, fail-closed safety gates, workspace confinement, and `node --permission` + `node:vm` isolated script sandbox.
  - `src/trace-miner.mjs` — Scrubbed `TraceStore`, noisy raw-trace subsequence miner, companion `.md` generator, and prompt-fragment matcher with negative-intent filtering.
  - `src/mcp-shim.mjs` — Thin 4-tool stdio MCP compatibility shim (`crystal_list`, `crystal_compile`, `crystal_run`, `crystal_mine`).
  - `src/cli.mjs` — Command-line runner (`compile`, `run`, `list`).
  - `src/index.mjs` — Public ESM exports.
- [`test/`](test/) — Unit, Knowledge Crystal, E2E MCP, red-team attack, and scale/chaos stress tests.
- [`examples/`](examples/) — Runnable Knowledge (`project-memory.md`) and Procedural (`check-module.md`) Markdown examples.
- [`benchmarks/`](benchmarks/) — Reproducible offline + live 3-way benchmark harness, fixtures, and report.
- [`skill/SKILL.md`](skill/SKILL.md) — Companion agent skill for MCP harnesses.

## Pull Request Checklist

1. **Zero external dependencies:** Keep `src/` and `test/` pure Node.js 22+ ESM standard library with no external runtime dependencies.
2. **Preserve all safety invariants:** Never weaken content-hash approval pinning, `sha256` + `mtime` source freshness (`stale_source`), Zero-Secret scanning/scrubbing, `node --permission` sandbox isolation, workspace path confinement, confirmation gates, or write-ahead `uncertain_write` locks.
3. **Keep input regexes linear-time safe:** All input validation `pattern` regexes must pass `isSafeRegexPattern` (no lookarounds, backreferences, stacked quantifiers, nested quantifiers, or quantified alternations).
4. **Add tests for every behavior or security change:** Add focused unit or red-team tests under `test/`.
5. **Run the full test suite and demo locally:**
   ```bash
   npm test
   npm run demo
   ```
6. **Keep commits clean of secrets and local machine paths:** Never commit API keys, tokens, personal emails, or user-specific filesystem paths.
