# Security Policy

Agent Crystals (`crystal/0.2`) is designed around fail-closed deterministic execution. The runner enforces the four core safety guarantees documented in [`FORMAT.md`](FORMAT.md):

1. **Approve by Content Hash:** Crystals are pinned locally by canonical SHA-256 (`.crystals/state/approvals.json`). Newly compiled, cloned, or modified Crystals return `needs_approval` (`0` tools run) until explicitly approved by the host/operator. By default, `src/mcp-shim.mjs` disables both `--allow-exec` and `--allow-tool-approvals`.
2. **Source Freshness Gate:** Every Crystal linked to a `.md` source checks both `source.sha256` and file `mtime` vs. `source.lastWriteUtc`/`compiledUtc` before step 0, halting with `stale_source` (`0` tools run) whenever the Markdown source is modified or newer than the Crystal.
3. **Zero Hardcoded Secrets & Runtime Scrubbing:** Crystals, inputs, trace logs, tool outputs, and script results are scanned and scrubbed for credentials. Runtime secrets are only injected via `secret(name)` and redacted from all logs and return payloads.
4. **Isolated Sandbox & Write-Ahead Locks:** `code.script` executes in a `node --permission --no-addons --disallow-code-generation-from-strings` child process with a null-prototype `node:vm` context and workspace-confined parent tools (blocking `.env*`, `.git/`, `.crystals/`, symlink/junction escapes, Windows reserved device names, and shell injection). Mutating Crystals (`writes: true`) hold an atomic lockfile (`.crystals/state/locks/<name>.lock`) so crashes, timeouts, or unawaited tool calls fail closed as `uncertain_write` until cleared after inspection.

## Reporting a Vulnerability

Please report security vulnerabilities privately via GitHub Security Advisories on `scrossen/agent-crystals` rather than opening a public issue. Include:
- Affected component (`md-compiler.mjs`, `runner.mjs`, `crystal.mjs`, `trace-miner.mjs`, `mcp-shim.mjs`, or `FORMAT.md`)
- Minimal reproduction `.md` or `*.crystal.json` and test command
- Expected vs. actual runner behavior
