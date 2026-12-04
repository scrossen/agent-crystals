# Changelog

All notable changes to the **Agent Crystals** compiler, `.crystal.json` file format, sandboxed runner, trace miner, CLI, 4-tool MCP server, and Antigravity plugin will be documented in this file.

## [0.2.0] - 2026-12-04 (Compiled Markdown: Data + Code)

### Added
- **Practical `crystal/0.2` File Format (`FORMAT.md`):** Concise reference for the compiled JSON schema treating Markdown (`.md`) as source code and `.crystal.json` as the compiled **Data + Code** artifact.
- **Knowledge Crystals (`data.kind: "knowledge"`):** Zero-LLM compilation of reference, index, and policy Markdown files (such as `MEMORY.md` and `AGENTS.md`) with deterministic topic search (`{ query }`), section lookup (`{ section }`), and on-disk link verification (`{ verifyLinks: true }`).
- **Procedural Markdown Compiler (`src/md-compiler.mjs`):** Zero-LLM extraction of frontmatter, Markdown tables, JSON/YAML blocks, workspace-verified checks, fenced shell steps (`code.steps`), and `@crystal-script` JavaScript blocks (`code.script`), plus optional LLM-assisted compilation with automatic repair.
- **Dual Source Freshness Verification (`checkSourceFreshness`):** Compiles `source: { file, sha256, lastWriteUtc, compiledUtc }` and verifies both content hash (`sha256`) and filesystem `mtime` (with 500ms tolerance) before every run so a Crystal older than its `.md` source fails closed (`stale_source`, `isOlderThanSource: true`, `0` tools run).
- **Isolated OS + VM Script Sandbox (`src/runner.mjs`):** Runs `code.script` in a spawned `node --permission --no-addons --disallow-code-generation-from-strings` child worker with a null-prototype `node:vm` realm, strict workspace confinement, and write-ahead `uncertain_write` locks.
- **Noisy-Trace Subsequence Miner (`src/trace-miner.mjs`):** Mines recurring parameterized workflows from raw noisy `(prompt, calls[])` traces without manual projection, emits companion `.md` files, and matches prompts while rejecting negated/unsafe intents.
- **Thin 4-Tool MCP Shim (`src/mcp-shim.mjs`) & CLI (`src/cli.mjs`):** Secure-by-default stdio MCP server (`crystal_list`, `crystal_compile`, `crystal_run`, `crystal_mine`) supporting both NDJSON and `Content-Length` framing, plus a zero-dependency CLI.
- **Reproducible Offline + Live 3-Way Benchmark Suite (`benchmarks/`):** Offline compiler/runner/gate/miner/MCP latency suite plus optional `--live` 3-way LLM vs. `SKILL.md` vs. Crystal v2 comparison (`benchmarks/benchmark-report.md`).
- **Examples & Comprehensive Test Suite:** Crisp Knowledge (`examples/project-memory.md`) and Procedural (`examples/check-module.md`) examples, 60-second zero-mock `demo.mjs`, and 85+ tests covering unit, Knowledge Crystals, E2E MCP, red-team escape attacks, and scale/chaos concurrency.

### Removed
- Retired the obsolete `crystal/0.1` multi-SDK draft (`spec/`, `conformance/`, `sdks/`, `mcp-server/`, `integrations/`, and legacy v0.1 examples/reports) in favor of the unified `crystal/0.2` Compiled Markdown architecture.
