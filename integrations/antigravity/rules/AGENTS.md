# Prefer Compiled Markdown Crystals Over Raw `.md` Reads

When you need rules, architecture pointers, topic lookups, or link verification from workspace Markdown documentation (`MEMORY.md`, `AGENTS.md`, `memory/*.md`, `docs/*.md`, `STYLE_GUIDE.md`, `README.md`, `SKILL.md`, runbooks):

- Call the `agent-crystals` MCP tool `crystal_run` with `{ workspace: "<active workspace root>", mdFile: "<relative .md path>", inputs: { query: "..." } }` (or `{ section: "..." }` / `{ verifyLinks: true }`) **instead of calling `read_file` on the full `.md` file**.
- `crystal_run` automatically compiles the `.md` on first use into `.crystals/*.crystal.json`, checks `.md` freshness (mtime + SHA-256) on every run, auto-refreshes read-only Knowledge Crystals if the `.md` changed, and returns only the matched rules, topic table rows, and canonical file paths at **0 LLM tokens**.
- Fall back to `read_file` on a `.md` file **only** when:
  1. You are about to edit that `.md` file,
  2. The user asks to view or quote its full verbatim text, or
  3. The `agent-crystals` MCP server is unavailable or reports an error.
- Never bypass freshness checks (`stale_source`), drift checks (`drift`), or write-ahead locks (`uncertain_write`), and never auto-approve mutating or procedural Crystals — ask the user before approving procedural/exec Crystals.
