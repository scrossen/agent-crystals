# Agent Crystals Plugin for Antigravity

This plugin wires **Antigravity** to the **Agent Crystals** compiler, freshness-checked runner, trace miner, and 4-tool MCP server so the agent queries compiled `.crystal.json` tools instead of reading full `.md` files raw. See [`FORMAT.md`](../../FORMAT.md) for the `.crystal.json` file format reference.

## What it installs

- **`mcp_config.json`** — Launches the zero-dependency 4-tool MCP shim (`src/mcp-shim.mjs --allow-dynamic-workspace`) with `--allow-exec` and `--allow-tool-approvals` **off** by default.
- **`rules/AGENTS.md`** — Always-on Crystal-first rule instructing Antigravity to call `crystal_run({ workspace, mdFile, inputs })` for lookups, topic routing, and link verification on `MEMORY.md`, `AGENTS.md`, `memory/*.md`, `docs/*.md`, `STYLE_GUIDE.md`, `README.md`, and `SKILL.md` (falling back to `read_file` only when editing or quoting verbatim).
- **`skills/agent-crystals/SKILL.md`** — Companion workflow guide for compiling, refreshing, and mining Crystals.
- **`plugin.json`** — Antigravity plugin manifest (`0.2.0`).

## One-command install (Windows, macOS, Linux)

From the root of your `agent-crystals` clone:

```bash
node integrations/antigravity/install.mjs
```

This copies the plugin into `~/.gemini/config/plugins/agent-crystals/` and automatically wires `mcp_config.json` to your local `src/mcp-shim.mjs` path. Start a new Antigravity conversation (or reload plugins) to activate.

### Optional custom target directory

```bash
node integrations/antigravity/install.mjs --target=/path/to/plugins/agent-crystals
```
