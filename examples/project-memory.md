# Project Memory

Authoritative index of Agent Crystals v0.2 architecture, file format, security rules, and verification guides. Compile this file into a zero-token **Knowledge Crystal** (`kind: "knowledge"`) to query topics, read sections, or verify links on disk without re-parsing the Markdown on every turn.

## Topic Directory

| Area | Read |
| --- | --- |
| `.crystal.json` file format (`crystal/0.2`) & safety rules | [FORMAT.md](FORMAT.md) |
| Overview, quickstart & benchmark highlights | [README.md](README.md) |
| Harness integration & compile-on-first-use guide | [docs/HARNESS-INTEGRATION-GUIDE.md](docs/HARNESS-INTEGRATION-GUIDE.md) |
| Reproducible offline & live 3-way benchmarks | [benchmarks/benchmark-report.md](benchmarks/benchmark-report.md) |
| Security invariants & vulnerability reporting | [SECURITY.md](SECURITY.md) |
| Contributing guidelines & PR checklist | [CONTRIBUTING.md](CONTRIBUTING.md) |
| Companion agent skill instructions | [skill/SKILL.md](skill/SKILL.md) |

## Core Engineering Rules

- **Source of truth stays in Markdown:** Always edit the `.md` file rather than patching `.crystals/*.crystal.json`; the runner verifies both `source.sha256` and `source.lastWriteUtc` before every run and halts with `stale_source` whenever the `.md` changes.
- **Zero-Secret invariant:** Never embed API keys, tokens, cookies, passwords, or private keys in `.md` runbooks, Crystals, inputs, or traces; see [SECURITY.md](SECURITY.md).
- **Fail-closed safety gates:** Approval pinning by canonical SHA-256, workspace confinement (`node --permission`), confirmation gates, and write-ahead locks (`uncertain_write`) must never be weakened; see [FORMAT.md](FORMAT.md).
- **Opt-in compile-on-first-use:** Harnesses should compile Markdown documents into `.crystals/` on demand and recompile only when stale; see [docs/HARNESS-INTEGRATION-GUIDE.md](docs/HARNESS-INTEGRATION-GUIDE.md).
- **Zero external dependencies:** Core runtime, compiler, trace miner, CLI, and MCP server run directly on Node.js 22+ built-ins; see [CONTRIBUTING.md](CONTRIBUTING.md).
