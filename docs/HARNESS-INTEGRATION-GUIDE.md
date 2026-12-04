# Harness Integration Guide — Agent Crystals (`crystal/0.2`)

**Source code is `.md`. A Crystal is the compiled artifact (Data + Code).**

This guide shows how to add **Agent Crystals v0.2** to any AI coding assistant, IDE agent, or CLI harness. Every code sample below is copy-pasteable and matches the `.crystal.json` file format and runtime in [`FORMAT.md`](../FORMAT.md), [`src/md-compiler.mjs`](../src/md-compiler.mjs), [`src/runner.mjs`](../src/runner.mjs), [`src/trace-miner.mjs`](../src/trace-miner.mjs), and [`src/mcp-shim.mjs`](../src/mcp-shim.mjs).

---

## 1. Overview & Choose Your Integration Tier

Pick the level of integration that matches how much control you have over the host harness:

| Tier | Effort | Execution Cost on Hit | `.md` Freshness Gate | Approval Enforcement | Auto Trace Mining | Best For |
| --- | --- | --- | --- | --- | --- | --- |
| **Tier 1 — Drop-In MCP Shim** | ~5 minutes (zero harness code) | 0 internal LLM tokens (1 host tool call) | On every `crystal_run` (SHA-256) | Host CLI / local store (`--allow-tool-approvals` OFF by default) | Manual/tool-driven via `crystal_mine` | Claude Code, Cursor, Codex, Antigravity, any MCP client |
| **Tier 2 — Native Markdown Crystalizer** *(Recommended)* | Weekend build | **0 LLM tokens** (in-process) | Mandatory on every run (`.md` mtime + SHA-256) | Native host permission & approval UI | Optional | Custom agents, IDE extensions, desktop/CLI coding harnesses |
| **Tier 3 — Full Self-Crystallizing Harness** | Tier 2 + 1–2 days | **0 LLM tokens** (prompt-matched pre-LLM) | Mandatory on every run (`.md` mtime + SHA-256) | Native host permission & approval UI | Automatic JIT mining across noisy turns | Autonomous harnesses that learn recurring repo workflows |

### Choosing Between Tiers

- **Tier 1 — Drop-In MCP Shim:** Connect `node src/mcp-shim.mjs --workspace <repo>` and load [`skill/SKILL.md`](../skill/SKILL.md). Works immediately in Claude Code, Cursor, Codex, and Antigravity.
  - **Upgrade boundary:** An MCP server cannot intercept the host application's native permission/approval prompts or bypass the host's initial model turn. Move to **Tier 2** when you want native approval dialogs, compile-on-first-use, and zero-token pre-LLM execution.
- **Tier 2 — Native Markdown Crystalizer (Recommended):** Embed a `.md -> .crystals/<slug>.crystal.json` compiler directly in your harness with **opt-in compile-on-first-use (default ON)**, a **mandatory freshness check on every run** (`.md` mtime + SHA-256), instant Knowledge queries + Procedural step execution, and your harness's native approval/confirmation gates.
- **Tier 3 — Full Self-Crystallizing Harness (+ JIT Trace Miner):** Everything in Tier 2, plus a hook on your agent's tool-execution loop that records scrubbed turns in `TraceStore`, mines repeated `prompt-fragment -> tool-calls[]` subsequences across noisy exploratory sessions, and proposes new Crystals with human-readable companion `.md` files.

---

## 2. Tier 1: Drop-In MCP Integration (Working Configs)

The MCP shim ([`src/mcp-shim.mjs`](../src/mcp-shim.mjs)) runs over stdio and exposes 4 tools: `crystal_list`, `crystal_compile`, `crystal_run`, and `crystal_mine`.

**Secure defaults:** Both `--allow-exec` and `--allow-tool-approvals` are **OFF by default**.
- Without `--allow-exec`, read-only Knowledge Crystals, `readFile`, `listFiles`, and read-only `git` work, while shell command execution (`exec`) is blocked.
- Without `--allow-tool-approvals`, the model cannot self-approve, self-confirm, or clear write locks; approvals must be recorded by the host operator. Add `--allow-exec` only when you want shell steps enabled, and add `--allow-tool-approvals` only in trusted interactive local sessions where the host UI already prompts before every MCP tool call.

### Claude Code (`.mcp.json` in repo root or CLI)

```json
{
  "mcpServers": {
    "agent-crystals": {
      "command": "node",
      "args": [
        "/path/to/agent-crystals/src/mcp-shim.mjs",
        "--workspace",
        "."
      ]
    }
  }
}
```

Or register via CLI:

```bash
claude mcp add agent-crystals -- node /path/to/agent-crystals/src/mcp-shim.mjs --workspace /path/to/your-repo
```

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "agent-crystals": {
      "command": "node",
      "args": [
        "/path/to/agent-crystals/src/mcp-shim.mjs",
        "--workspace",
        "/path/to/your-repo"
      ]
    }
  }
}
```

### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "agent-crystals": {
      "command": "node",
      "args": [
        "/path/to/agent-crystals/src/mcp-shim.mjs",
        "--workspace",
        "${workspaceFolder}"
      ]
    }
  }
}
```

### Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.agent-crystals]
command = "node"
args = [
  "/path/to/agent-crystals/src/mcp-shim.mjs",
  "--workspace",
  "/path/to/your-repo"
]
```

### Any Stdio MCP Host (Antigravity / Custom Clients)

Spawn `node /path/to/agent-crystals/src/mcp-shim.mjs --workspace /path/to/your-repo` with stdio transport (supports both NDJSON and LSP `Content-Length` framing automatically). Pair it with [`skill/SKILL.md`](../skill/SKILL.md) in your host's skill/rules directory so the agent checks `crystal_list` before re-running recurring workflows.

---

## 3. Tier 2: Building Native Crystal Support Into Your Harness (Complete Code)

### Step 1 — Storage Layout & Settings

Keep portable compiled artifacts inside the workspace and machine-local trust state **outside** Git:

```text
<repo>/
  AGENTS.md                              # Human-authored Markdown source
  docs/release-runbook.md                # Human-authored runbook source
  .crystals/
    agents.crystal.json                  # Compiled Knowledge Crystal (Data + Code)
    release-runbook.crystal.json         # Compiled Procedural Crystal

<HOST_DATA_DIR>/                         # e.g. ~/.my-harness/ or %LOCALAPPDATA%/MyHarness/
  crystal-approvals.json                 # Local SHA-256 approval pins (NEVER in Git!)
  crystal-locks/
    release-runbook.lock                 # Write-ahead lock for mutating runs
  crystal-traces.jsonl                   # Optional Tier 3 scrubbed trace store
```

> **Why approvals live in `<HOST_DATA_DIR>`:** Storing `crystal-approvals.json` outside the repository ensures `git status` stays clean and prevents a cloned repo from smuggling pre-approved executables into `.crystals/`.

Expose one user setting, **enabled by default**:

```json
{
  "crystals": {
    "autoCompileMarkdownCrystalsOnFirstUse": true
  }
}
```

When `autoCompileMarkdownCrystalsOnFirstUse` is `true`, the first time the user or agent queries or runs a workspace `.md` file that has not been compiled yet, the harness compiles it deterministically in milliseconds and saves `<repo>/.crystals/<slug>.crystal.json`. Procedural Crystals still stop at your native approval gate before running any shell command.

---

### Step 2 — Mandatory Freshness Gate on Every Run (CRITICAL)

Every Crystal execution checks source freshness **before** running any check, script, or tool step.

Check **both** signals on the source `.md` file:
1. **Modification timestamp (`mtime` / `sourceLastWriteUtc`)** — A compiled Crystal must **never** be older than its source `.md` file (allow a small ~500 ms tolerance for filesystem timestamp granularity across NTFS/FAT/containers).
2. **Exact content `sha256`** — Catches sub-second writes, `git checkout`/`git switch` restoring older mtimes with different bytes, and out-of-band edits.

#### Freshness Decision Matrix

| Freshness Result | Crystal Type | `autoCompileOnFirstUse` | Required Harness Action |
| --- | --- | --- | --- |
| **`Fresh`** | Any | Any | Run immediately at **0 LLM tokens**. |
| **`SourceMissing`** or **`InvalidSource`** | Any | Any | **Fail closed** (`source_missing` / `invalid`). Run 0 tools. |
| **`Stale`** | **Read-only Knowledge Crystal** (`writes: false`, no shell/exec steps) | `true` | Deterministically recompile in ~2–20 ms (re-running Zero-Secret + path confinement checks), save atomically, verify fresh, and execute (`recompiled: true`). |
| **`Stale`** | **Procedural / mutating Crystal** (`steps`, `writes: true`, or custom `script`) | Any | **Fail closed (`stale_source`).** Do NOT silently execute stale commands or auto-approve new ones. Prompt explicit recompile + re-approval. |
| **`Stale`** | Read-only Knowledge Crystal | `false` | **Fail closed (`stale_source`).** Ask the user or agent to recompile explicitly. |

---

### Step 3 — Complete Working Harness Code in 3 Languages

#### A. TypeScript / Node.js (Using `src/md-compiler.mjs` + `src/runner.mjs` Directly)

```ts
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ApprovalStore,
  crystalHash,
  loadCrystal,
  saveCrystal,
} from "./src/crystal.mjs";
import { compileMarkdownFile } from "./src/md-compiler.mjs";
import { resolveConfinedPath, runCrystal } from "./src/runner.mjs";

const MTIME_TOLERANCE_MS = 500;

export interface HarnessCrystalSettings {
  autoCompileMarkdownCrystalsOnFirstUse: boolean;
  hostDataDir: string;
  allowExec?: boolean;
}

export type FreshnessStatus = "fresh" | "stale" | "source_missing" | "invalid_source";

export interface FreshnessResult {
  status: FreshnessStatus;
  reason: string;
  recordedSha256?: string;
  actualSha256?: string;
  isOlderThanSource?: boolean;
}

export function isReadOnlyKnowledgeCrystal(crystal: any): boolean {
  return (
    crystal?.writes !== true &&
    crystal?.data?.kind === "knowledge" &&
    !Array.isArray(crystal?.code?.steps)
  );
}

/**
 * Mandatory freshness gate: verifies BOTH source .md mtime AND exact SHA-256.
 * A compiled Crystal is never allowed to run if it is older than its source .md.
 */
export function checkMarkdownFreshness(
  crystal: any,
  crystalFilePath: string,
  workspaceRoot: string
): FreshnessResult {
  if (!crystal?.source?.file || !crystal?.source?.sha256) {
    return { status: "invalid_source", reason: "Crystal is missing source provenance." };
  }

  let absSource: string;
  try {
    absSource = resolveConfinedPath(workspaceRoot, crystal.source.file, { forWrite: false }).absPath;
  } catch (err: any) {
    return { status: "invalid_source", reason: err?.message ?? "Source path escapes workspace." };
  }

  if (!fs.existsSync(absSource)) {
    return { status: "source_missing", reason: `Source file missing: ${crystal.source.file}` };
  }

  const mdStat = fs.statSync(absSource);
  const rawBytes = fs.readFileSync(absSource);
  const actualSha256 = crypto.createHash("sha256").update(rawBytes).digest("hex");
  const recordedSha256 = String(crystal.source.sha256).toLowerCase();

  // Baseline timestamp: recorded sourceLastWriteUtc if present, otherwise compiled artifact mtime.
  const recordedMtimeMs =
    typeof crystal.source.sourceLastWriteUtc === "string"
      ? Date.parse(crystal.source.sourceLastWriteUtc)
      : fs.existsSync(crystalFilePath)
        ? fs.statSync(crystalFilePath).mtimeMs
        : NaN;

  const isOlderThanSource =
    Number.isFinite(recordedMtimeMs) && mdStat.mtimeMs > recordedMtimeMs + MTIME_TOLERANCE_MS;
  const hashChanged = actualSha256 !== recordedSha256;

  if (hashChanged || isOlderThanSource) {
    return {
      status: "stale",
      reason: hashChanged
        ? `Source .md hash changed (${recordedSha256.slice(0, 12)} -> ${actualSha256.slice(0, 12)}).`
        : `Crystal is older than source .md (${crystal.source.file}).`,
      recordedSha256,
      actualSha256,
      isOlderThanSource,
    };
  }

  return { status: "fresh", reason: "Matches source .md content and timestamp.", recordedSha256, actualSha256, isOlderThanSource: false };
}

export class NativeCrystalService {
  private readonly stateDir: string;
  private readonly approvals: ApprovalStore;

  constructor(private readonly settings: HarnessCrystalSettings) {
    this.stateDir = path.join(settings.hostDataDir || path.join(os.homedir(), ".my-harness"), "crystals-state");
    this.approvals = new ApprovalStore(this.stateDir);
  }

  async compileMarkdown(workspaceRoot: string, mdFile: string) {
    const compiled = await compileMarkdownFile(mdFile, { workspaceRoot });
    const { absPath } = resolveConfinedPath(workspaceRoot, compiled.source.file, { forWrite: false });
    // Stamp source mtime alongside sha256 for strict timestamp + hash freshness checks.
    compiled.source.sourceLastWriteUtc = fs.statSync(absPath).mtime.toISOString();

    const targetPath = path.join(workspaceRoot, ".crystals", `${compiled.name}.crystal.json`);
    const hash = saveCrystal(targetPath, compiled);
    return { crystal: compiled, filePath: targetPath, hash };
  }

  /**
   * Core Tier 2 entry point:
   * - Compiles on first use (when enabled)
   * - Runs mandatory freshness gate (mtime + SHA-256)
   * - Auto-recompiles stale read-only Knowledge Crystals; fails closed on stale Procedural Crystals
   * - Executes at 0 LLM tokens via runCrystal()
   */
  async runOrCompileMarkdown(params: {
    workspaceRoot: string;
    mdFile?: string;
    name?: string;
    inputs?: Record<string, unknown>;
    confirmed?: boolean;
    knowledgeOnly?: boolean;
  }) {
    const crystalsDir = path.join(params.workspaceRoot, ".crystals");
    let crystal: any = null;
    let filePath = "";
    let compiledOnFirstUse = false;
    let recompiled = false;

    if (params.name) {
      filePath = path.join(crystalsDir, `${params.name}.crystal.json`);
      if (fs.existsSync(filePath)) crystal = loadCrystal(filePath);
    } else if (params.mdFile && fs.existsSync(crystalsDir)) {
      const { relPath } = resolveConfinedPath(params.workspaceRoot, params.mdFile, { forWrite: false });
      for (const f of fs.readdirSync(crystalsDir).filter((n) => n.endsWith(".crystal.json"))) {
        const candidatePath = path.join(crystalsDir, f);
        const doc = loadCrystal(candidatePath);
        if (doc.source?.file?.toLowerCase() === relPath.toLowerCase()) {
          crystal = doc;
          filePath = candidatePath;
          break;
        }
      }
    }

    // 1. Compile on first use (default ON).
    if (!crystal && params.mdFile) {
      if (!this.settings.autoCompileMarkdownCrystalsOnFirstUse) {
        return { ok: false, status: "not_found", error: `No compiled Crystal for ${params.mdFile} (auto-compile disabled).` };
      }
      const built = await this.compileMarkdown(params.workspaceRoot, params.mdFile);
      crystal = built.crystal;
      filePath = built.filePath;
      compiledOnFirstUse = true;
    }

    if (!crystal) {
      return { ok: false, status: "not_found", error: "Crystal not found." };
    }

    // 2. Mandatory freshness gate on EVERY run.
    let freshness = checkMarkdownFreshness(crystal, filePath, params.workspaceRoot);
    if (freshness.status === "source_missing" || freshness.status === "invalid_source") {
      return { ok: false, status: freshness.status, error: freshness.reason, toolsRun: 0, llmTokens: 0 };
    }
    if (freshness.status === "stale") {
      if (isReadOnlyKnowledgeCrystal(crystal) && this.settings.autoCompileMarkdownCrystalsOnFirstUse) {
        const rebuilt = await this.compileMarkdown(params.workspaceRoot, crystal.source.file);
        crystal = rebuilt.crystal;
        filePath = rebuilt.filePath;
        freshness = checkMarkdownFreshness(crystal, filePath, params.workspaceRoot);
        if (freshness.status !== "fresh") {
          return { ok: false, status: "stale_source", error: freshness.reason, toolsRun: 0, llmTokens: 0 };
        }
        recompiled = true;
      } else {
        // Procedural / mutating Crystal (or auto-compile disabled): FAIL CLOSED.
        return {
          ok: false,
          status: "stale_source",
          sourceFile: crystal.source.file,
          error: `${freshness.reason} Explicit recompile and re-approval required.`,
          toolsRun: 0,
          llmTokens: 0,
        };
      }
    }

    // 3. Enforce read-only boundary for crystals.query_md.
    const knowledge = isReadOnlyKnowledgeCrystal(crystal);
    if (params.knowledgeOnly && !knowledge) {
      return { ok: false, status: "invalid", error: `Crystal "${crystal.name}" is procedural; use crystals.run instead.` };
    }

    // 4. Execute deterministically at 0 LLM tokens.
    // Read-only Knowledge Crystals can be host-approved automatically; procedural Crystals require explicit user approval.
    const hash = crystalHash(crystal);
    if (knowledge && !this.approvals.isApproved(crystal.name, hash)) {
      this.approvals.approve(crystal);
    }

    const res = await runCrystal(crystal, {
      workspaceRoot: params.workspaceRoot,
      stateDir: this.stateDir,
      inputs: params.inputs ?? {},
      confirmed: params.confirmed === true,
      approve: false, // Never auto-approve procedural Crystals inside run().
      allowExec: knowledge ? false : this.settings.allowExec === true,
    });

    return { ...res, compiledOnFirstUse, recompiled, freshness };
  }

  /** Register the 4-tool surface into any agent harness tool registry. */
  createAgentTools(workspaceRoot: string) {
    return [
      {
        name: "crystals.list",
        readOnly: true,
        execute: async () => {
          const dir = path.join(workspaceRoot, ".crystals");
          if (!fs.existsSync(dir)) return { ok: true, crystals: [] };
          return {
            ok: true,
            crystals: fs.readdirSync(dir).filter((f) => f.endsWith(".crystal.json")).map((f) => {
              const full = path.join(dir, f);
              const doc = loadCrystal(full);
              const hash = crystalHash(doc);
              return {
                name: doc.name,
                sourceFile: doc.source?.file ?? null,
                kind: isReadOnlyKnowledgeCrystal(doc) ? "knowledge" : "procedural",
                freshness: checkMarkdownFreshness(doc, full, workspaceRoot).status,
                approved: this.approvals.isApproved(doc.name, hash),
              };
            }),
          };
        },
      },
      {
        name: "crystals.query_md",
        readOnly: true,
        execute: async (args: { mdFile?: string; name?: string; query?: string; section?: string; verifyLinks?: boolean }) =>
          this.runOrCompileMarkdown({
            workspaceRoot,
            mdFile: args.mdFile,
            name: args.name,
            knowledgeOnly: true,
            inputs: { query: args.query, section: args.section, verifyLinks: args.verifyLinks },
          }),
      },
      {
        name: "crystals.compile_md",
        readOnly: false,
        execute: async (args: { mdFile: string }) => {
          const { crystal, hash } = await this.compileMarkdown(workspaceRoot, args.mdFile);
          return { ok: true, name: crystal.name, hash, sourceFile: crystal.source.file };
        },
      },
      {
        name: "crystals.run",
        readOnly: false,
        execute: async (args: { name: string; inputs?: Record<string, unknown>; confirmed?: boolean }) =>
          this.runOrCompileMarkdown({ workspaceRoot, name: args.name, inputs: args.inputs, confirmed: args.confirmed }),
      },
    ];
  }
}
```

---

#### B. Python 3.10+ (Self-Contained, Zero Third-Party Dependencies)

A ~90-line drop-in Knowledge Crystal compiler, freshness verifier, keyword searcher, and on-disk link checker using only the Python standard library:

```python
from __future__ import annotations
import hashlib, json, re, time
from pathlib import Path

SECRET_RE = re.compile(
    r"(?:gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)"
)
BLOCKED_PARTS = {".git", ".crystals", ".ssh"}

class MarkdownCrystalEngine:
    def __init__(self, repo_root: str | Path, auto_compile: bool = True) -> None:
        self.root = Path(repo_root).resolve(strict=True)
        self.crystals_dir = self.root / ".crystals"
        self.auto_compile = auto_compile

    def _confine(self, rel_path: str) -> tuple[Path, str]:
        p = Path(rel_path)
        if p.is_absolute() or ".." in p.parts:
            raise PermissionError(f"Path escapes workspace: {rel_path}")
        cur = self.root
        for part in p.parts:
            low = part.lower()
            if low in BLOCKED_PARTS or low == ".env" or low.startswith(".env."):
                raise PermissionError(f"Sensitive path blocked: {rel_path}")
            cur = cur / part
            if cur.is_symlink():
                raise PermissionError(f"Symlink blocked: {rel_path}")
        resolved = cur.resolve(strict=False)
        if not resolved.is_relative_to(self.root):
            raise PermissionError(f"Resolved path escapes workspace: {rel_path}")
        return resolved, resolved.relative_to(self.root).as_posix()

    def compile_md(self, md_file: str) -> dict:
        abs_path, rel_path = self._confine(md_file)
        raw = abs_path.read_bytes()
        text = raw.decode("utf-8")
        if SECRET_RE.search(text):
            raise ValueError(f"Zero-Secret violation in {rel_path}")
        slug = re.sub(r"[^a-z0-9]+", "-", rel_path.rsplit(".", 1)[0].lower()).strip("-")[:64] or "crystal"
        sections, links, cur = [], [], {"id": "overview", "heading": "Overview", "items": []}
        for line in text.splitlines():
            if m := re.match(r"^(#{1,6})\s+(.+?)\s*$", line):
                if cur["items"]:
                    sections.append(cur)
                heading = m.group(2).strip()
                cur = {"id": re.sub(r"[^a-z0-9]+", "_", heading.lower()).strip("_"), "heading": heading, "items": []}
            else:
                for label, target in re.findall(r"\[([^\]\r\n]+)\]\(([^)\r\n]+)\)", line):
                    clean = target.split("#")[0].split("?")[0].strip().lstrip("./")
                    if clean and not re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", clean):
                        links.append({"label": label.strip(), "path": clean, "section": cur["heading"]})
                if stripped := line.strip():
                    cur["items"].append(stripped)
        if cur["items"]:
            sections.append(cur)
        doc = {
            "crystal": "0.2", "name": slug, "description": f"Compiled from {rel_path}", "writes": False,
            "source": {"file": rel_path, "sha256": hashlib.sha256(raw).hexdigest(), "mtime": abs_path.stat().st_mtime},
            "data": {"kind": "knowledge", "sections": sections, "links": links},
        }
        self.crystals_dir.mkdir(parents=True, exist_ok=True)
        out = self.crystals_dir / f"{slug}.crystal.json"
        tmp = out.with_suffix(".tmp")
        tmp.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
        tmp.replace(out)
        return doc

    def check_freshness(self, doc: dict) -> str:
        try:
            abs_path, _ = self._confine(doc["source"]["file"])
        except PermissionError:
            return "invalid_source"
        if not abs_path.exists():
            return "source_missing"
        st = abs_path.stat()
        sha = hashlib.sha256(abs_path.read_bytes()).hexdigest()
        if sha != doc["source"]["sha256"] or st.st_mtime > doc["source"]["mtime"] + 0.5:
            return "stale"
        return "fresh"

    def query_md(self, md_file: str, *, query: str = "", verify_links: bool = False) -> dict:
        t0 = time.perf_counter()
        _, rel_path = self._confine(md_file)
        slug = re.sub(r"[^a-z0-9]+", "-", rel_path.rsplit(".", 1)[0].lower()).strip("-")[:64] or "crystal"
        path = self.crystals_dir / f"{slug}.crystal.json"
        recompiled = False
        if not path.exists():
            if not self.auto_compile:
                return {"ok": False, "status": "not_found", "llmTokens": 0}
            doc = self.compile_md(rel_path)
        else:
            doc = json.loads(path.read_text(encoding="utf-8"))
            state = self.check_freshness(doc)
            if state in ("source_missing", "invalid_source"):
                return {"ok": False, "status": state, "llmTokens": 0}
            if state == "stale":
                if not self.auto_compile or doc.get("writes") or doc["data"].get("kind") != "knowledge":
                    return {"ok": False, "status": "stale_source", "llmTokens": 0}
                doc, recompiled = self.compile_md(rel_path), True
        if verify_links:
            missing = []
            for link in doc["data"]["links"]:
                try:
                    target, _ = self._confine(link["path"])
                    if not target.exists():
                        missing.append(link)
                except PermissionError:
                    missing.append(link)
            return {"ok": not missing, "missing": missing, "recompiled": recompiled, "llmTokens": 0, "ms": round((time.perf_counter() - t0) * 1000, 2)}
        terms = [t for t in re.split(r"[^a-z0-9._-]+", query.lower()) if len(t) >= 2]
        hits = []
        for sec in doc["data"]["sections"]:
            for item in sec["items"]:
                low = f"{sec['heading']} {item}".lower()
                score = (5 if query and query.lower() in low else 0) + sum(2 for t in terms if t in low)
                if score > 0:
                    hits.append({"score": score, "section": sec["heading"], "text": item})
        hits.sort(key=lambda h: h["score"], reverse=True)
        return {"ok": True, "hits": hits[:8], "recompiled": recompiled, "llmTokens": 0, "ms": round((time.perf_counter() - t0) * 1000, 2)}
```

---

#### C. C# / .NET (DI, Policy Provider, Freshness Gate, `RunOrCompileAsync`)

Clean, idiomatic .NET 8+ pattern separating host persistence (`IMarkdownCrystalStore`), host policy (`IMarkdownCrystalPolicyProvider`), and deterministic zero-LLM execution (`MarkdownCrystalRunner`):

```csharp
using System.Diagnostics;
using System.Security.Cryptography;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace AgentHarness.Crystals;

public enum CrystalFreshnessStatus { Fresh, Stale, SourceMissing, InvalidSource }
public enum CrystalRunStatus { Succeeded, NotFound, StaleSource, SourceMissing, NotApproved, ConfirmationRequired, SecretDetected, Invalid }

public sealed record CrystalSource(string File, string Sha256, DateTimeOffset SourceLastWriteUtc, DateTimeOffset CompiledUtc);
public sealed record CrystalDocument(string Name, string Kind, CrystalSource Source, bool Writes, bool Confirm, string ContentSha256);
public sealed record CrystalFreshness(CrystalFreshnessStatus Status, string Reason, bool IsOlderThanSource = false);
public sealed record CrystalRunRequest(string RepoRoot, string? Name = null, string? MarkdownFile = null, string? Query = null, bool VerifyLinks = false, bool Confirmed = false);
public sealed record CrystalRunResult(bool Ok, CrystalRunStatus Status, string? Summary = null, string? Error = null, bool CompiledOnFirstUse = false, bool Recompiled = false, long ElapsedMs = 0, int LlmTokens = 0);

public sealed class MarkdownCrystalOptions
{
    public bool AutoCompileOnFirstUse { get; set; } = true;
    public List<string> ProtectedPaths { get; set; } = [];
}

public interface IMarkdownCrystalPolicyProvider
{
    bool AutoCompileOnFirstUse { get; }
    IReadOnlyList<string> ProtectedPaths { get; }
}

public interface IMarkdownCrystalStore
{
    Task<CrystalDocument?> GetByNameAsync(string repoRoot, string name, CancellationToken ct = default);
    Task<CrystalDocument?> FindBySourceFileAsync(string repoRoot, string relativeMdPath, CancellationToken ct = default);
    Task<CrystalDocument> SaveAsync(string repoRoot, CrystalDocument doc, CancellationToken ct = default);
    Task<bool> IsApprovedAsync(string repoRoot, string name, string contentSha256, CancellationToken ct = default);
}

public sealed class OptionsMarkdownCrystalPolicyProvider(IOptionsMonitor<MarkdownCrystalOptions> options)
    : IMarkdownCrystalPolicyProvider
{
    public bool AutoCompileOnFirstUse => options.CurrentValue.AutoCompileOnFirstUse;
    public IReadOnlyList<string> ProtectedPaths => options.CurrentValue.ProtectedPaths;
}

public sealed class MarkdownCrystalRunner(
    IMarkdownCrystalStore store,
    IMarkdownCrystalPolicyProvider policy,
    Func<string, string, CrystalDocument> compileFile,
    Func<CrystalDocument, CrystalRunRequest, CancellationToken, Task<CrystalRunResult>> executeVerified)
{
    private static readonly TimeSpan TimestampTolerance = TimeSpan.FromMilliseconds(500);

    public static CrystalFreshness CheckFreshness(CrystalDocument doc, string repoRoot)
    {
        var cmp = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
            ? StringComparison.OrdinalIgnoreCase
            : StringComparison.Ordinal;
        var fullRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(repoRoot));
        var physicalPath = Path.GetFullPath(Path.Combine(fullRoot, doc.Source.File));
        if (!physicalPath.StartsWith(fullRoot + Path.DirectorySeparatorChar, cmp))
            return new(CrystalFreshnessStatus.InvalidSource, "Source path escapes workspace.");

        if (!File.Exists(physicalPath))
            return new(CrystalFreshnessStatus.SourceMissing, $"Source '{doc.Source.File}' no longer exists.");

        // Block symlinks / NTFS reparse points on intermediate segments and target before reading.
        var walk = fullRoot;
        foreach (var seg in doc.Source.File.Replace('\\', '/').Split('/', StringSplitOptions.RemoveEmptyEntries))
        {
            walk = Path.Combine(walk, seg);
            if ((File.Exists(walk) || Directory.Exists(walk)) && File.GetAttributes(walk).HasFlag(FileAttributes.ReparsePoint))
                return new(CrystalFreshnessStatus.InvalidSource, $"Reparse point / symlink blocked: '{doc.Source.File}'.");
        }

        var actualLastWriteUtc = new DateTimeOffset(File.GetLastWriteTimeUtc(physicalPath), TimeSpan.Zero);
        var actualSha256 = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(physicalPath))).ToLowerInvariant();
        var baselineUtc = doc.Source.SourceLastWriteUtc != default ? doc.Source.SourceLastWriteUtc : doc.Source.CompiledUtc;

        var isOlderThanSource = baselineUtc != default && actualLastWriteUtc > baselineUtc.Add(TimestampTolerance);
        var hashChanged = !string.Equals(actualSha256, doc.Source.Sha256, StringComparison.OrdinalIgnoreCase);

        if (hashChanged || isOlderThanSource)
        {
            return new(
                CrystalFreshnessStatus.Stale,
                hashChanged
                    ? $"Source '{doc.Source.File}' content hash changed."
                    : $"Crystal is older than source '{doc.Source.File}'.",
                IsOlderThanSource: isOlderThanSource);
        }

        return new(CrystalFreshnessStatus.Fresh, "Matches source .md content and timestamp.");
    }

    public async Task<CrystalRunResult> RunOrCompileAsync(CrystalRunRequest req, CancellationToken ct = default)
    {
        var sw = Stopwatch.StartNew();
        var compiledOnFirstUse = false;
        var recompiled = false;

        CrystalDocument? doc = !string.IsNullOrWhiteSpace(req.Name)
            ? await store.GetByNameAsync(req.RepoRoot, req.Name, ct)
            : null;

        if (doc is null && !string.IsNullOrWhiteSpace(req.MarkdownFile))
        {
            doc = await store.FindBySourceFileAsync(req.RepoRoot, req.MarkdownFile, ct);
            if (doc is null)
            {
                if (!policy.AutoCompileOnFirstUse)
                    return new(false, CrystalRunStatus.NotFound, Error: "No compiled Crystal exists and auto-compile is disabled.", ElapsedMs: sw.ElapsedMilliseconds);

                doc = await store.SaveAsync(req.RepoRoot, compileFile(req.RepoRoot, req.MarkdownFile), ct);
                compiledOnFirstUse = true;
            }
        }

        if (doc is null)
            return new(false, CrystalRunStatus.NotFound, Error: "Crystal not found.", ElapsedMs: sw.ElapsedMilliseconds);

        // Mandatory freshness check on EVERY run before executing anything.
        var freshness = CheckFreshness(doc, req.RepoRoot);
        if (freshness.Status is CrystalFreshnessStatus.SourceMissing or CrystalFreshnessStatus.InvalidSource)
            return new(false, freshness.Status == CrystalFreshnessStatus.SourceMissing ? CrystalRunStatus.SourceMissing : CrystalRunStatus.Invalid, Error: freshness.Reason, ElapsedMs: sw.ElapsedMilliseconds);

        if (freshness.Status == CrystalFreshnessStatus.Stale)
        {
            var isReadOnlyKnowledge = string.Equals(doc.Kind, "knowledge", StringComparison.OrdinalIgnoreCase) && !doc.Writes;
            if (isReadOnlyKnowledge && policy.AutoCompileOnFirstUse)
            {
                doc = await store.SaveAsync(req.RepoRoot, compileFile(req.RepoRoot, doc.Source.File), ct);
                if (CheckFreshness(doc, req.RepoRoot).Status != CrystalFreshnessStatus.Fresh)
                    return new(false, CrystalRunStatus.StaleSource, Error: "Crystal remained stale after recompile.", ElapsedMs: sw.ElapsedMilliseconds);
                recompiled = true;
            }
            else
            {
                // Procedural / mutating Crystal: ALWAYS fail closed.
                return new(false, CrystalRunStatus.StaleSource, Error: $"{freshness.Reason} Recompile and re-approve required.", ElapsedMs: sw.ElapsedMilliseconds);
            }
        }

        // Procedural Crystals require exact content SHA-256 approval in <HOST_DATA_DIR>.
        if (!string.Equals(doc.Kind, "knowledge", StringComparison.OrdinalIgnoreCase)
            && !await store.IsApprovedAsync(req.RepoRoot, doc.Name, doc.ContentSha256, ct))
        {
            return new(false, CrystalRunStatus.NotApproved, Error: $"Crystal '{doc.Name}' requires operator approval.", CompiledOnFirstUse: compiledOnFirstUse, ElapsedMs: sw.ElapsedMilliseconds);
        }

        if (doc.Confirm && !req.Confirmed)
            return new(false, CrystalRunStatus.ConfirmationRequired, Error: $"Crystal '{doc.Name}' requires explicit confirmation.", ElapsedMs: sw.ElapsedMilliseconds);

        var result = await executeVerified(doc, req, ct);
        return result with { CompiledOnFirstUse = compiledOnFirstUse, Recompiled = recompiled, ElapsedMs = sw.ElapsedMilliseconds, LlmTokens = 0 };
    }
}

public static class CrystalServiceCollectionExtensions
{
    public static IServiceCollection AddAgentCrystals(
        this IServiceCollection services,
        Action<MarkdownCrystalOptions>? configure = null)
    {
        services.AddOptions<MarkdownCrystalOptions>();
        if (configure is not null) services.Configure(configure);
        services.AddSingleton<IMarkdownCrystalPolicyProvider, OptionsMarkdownCrystalPolicyProvider>();
        // Register your file-backed IMarkdownCrystalStore (storing approvals in <HOST_DATA_DIR>) + MarkdownCrystalRunner.
        return services;
    }
}
```

---

### Step 4 — Exposing Agent Tools & System Prompt Guidance

Expose a tight 4-tool surface with explicit read/write separation so your harness's safety modes (e.g., Plan Mode / Ask-Before-Write) can auto-allow read-only lookups:

| Tool | Side Effect | Safe in Plan / Read-Only Mode? | Purpose |
| --- | --- | :---: | --- |
| `crystals.list` | Read-only | **Yes** | List `.crystals/*.crystal.json` with freshness (`fresh`/`stale`), kind, and approval state. |
| `crystals.query_md` | Read-only (+ local compile cache) | **Yes** | Query sections/tables/links or verify local links in any `.md` Crystal at 0 LLM tokens. Never runs shell steps. |
| `crystals.compile_md` | Writes `.crystals/*.crystal.json` | Ask / local write | Explicitly compile or recompile a workspace `.md` file. |
| `crystals.run` | Executes `steps` or `script` | Gate by approval + `writes`/`confirm` | Run a verified Crystal by `name` or `prompt` after freshness, approval, and lock checks. |

#### Copy-Paste System Prompt Snippet (4 Lines)

Add this to your agent's system prompt so it stops burning thousands of tokens re-reading large Markdown handbooks raw:

```text
Before reading large repository Markdown docs (AGENTS.md, MEMORY.md, README.md, runbooks, or docs/*.md) raw, query them via `crystals.query_md` with a targeted `query`, `section`, or `verifyLinks: true` — it compiles on first use and checks freshness automatically.
Only read the raw `.md` file when you need to edit it or when `crystals.query_md` does not return the exact detail you need.
Before repeating a recurring multi-step build, lint, or verification procedure, check `crystals.list` and prefer `crystals.run` if a fresh, approved Crystal matches.
If `crystals.run` returns `stale_source`, `needs_approval`, `needs_confirmation`, or `uncertain_write`, stop and follow the returned status instead of bypassing the gate.
```

---

## 4. Tier 3: Adding Automatic JIT Prompt-Fragment Trace Mining (Code)

In Tier 3, your harness does two extra things around its normal agent loop:
1. **Pre-LLM fast path:** Try `matchPromptToCrystal(userPrompt, approvedFreshCrystals)` before calling the model (with built-in negative-intent and shell-injection guards).
2. **Post-turn JIT mining:** Record every completed turn in `TraceStore` (which automatically scrubs secrets and sensitive paths) and run `mineCrystalCandidates()` to surface repeated workflows across 2+ noisy exploratory sessions — complete with a companion `.md` file via `generateCompanionMarkdown()`.

```ts
import fs from "node:fs";
import path from "node:path";

import { ApprovalStore, crystalHash, loadCrystal } from "./src/crystal.mjs";
import { runCrystal } from "./src/runner.mjs";
import {
  TraceStore,
  generateCompanionMarkdown,
  matchPromptToCrystal,
  mineCrystalCandidates,
} from "./src/trace-miner.mjs";
import { checkMarkdownFreshness } from "./native-crystal-service"; // From Tier 2 above

export interface TurnToolCall {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  exitCode?: number;
}

export class SelfCrystallizingAgentLoop {
  private readonly stateDir: string;
  private readonly approvals: ApprovalStore;
  private readonly traceStore: TraceStore;
  private readonly proposedNames = new Set<string>();

  constructor(
    private readonly workspaceRoot: string,
    hostDataDir: string
  ) {
    this.stateDir = path.join(hostDataDir, "crystals-state");
    this.approvals = new ApprovalStore(this.stateDir);
    // Bounded JSONL store outside Git; scrubs secrets and sensitive paths before writing.
    this.traceStore = new TraceStore({
      path: path.join(this.stateDir, "traces.jsonl"),
      maxEntries: 500,
    });
  }

  /** Step A: Before invoking the LLM, attempt a 0-token replay against approved, fresh Crystals. */
  async tryFastPath(userPrompt: string) {
    const crystalsDir = path.join(this.workspaceRoot, ".crystals");
    if (!fs.existsSync(crystalsDir)) return null;

    const approvedFreshCrystals = fs
      .readdirSync(crystalsDir)
      .filter((f) => f.endsWith(".crystal.json"))
      .map((f) => ({ full: path.join(crystalsDir, f), doc: loadCrystal(path.join(crystalsDir, f)) }))
      .filter(({ full, doc }) => {
        if (!this.approvals.isApproved(doc.name, crystalHash(doc))) return false;
        return !doc.source?.file || checkMarkdownFreshness(doc, full, this.workspaceRoot).status === "fresh";
      })
      .map(({ doc }) => doc);

    // Built-in negative-intent guard ("don't", "skip", "never") and shell-injection guard.
    const match = matchPromptToCrystal(userPrompt, approvedFreshCrystals, { minConfidence: 0.5 });
    if (!match) return null;

    const runResult = await runCrystal(match.crystal, {
      workspaceRoot: this.workspaceRoot,
      stateDir: this.stateDir,
      inputs: match.inputs,
      approve: false,
      allowExec: true,
    });

    // Only short-circuit the LLM when replay actually succeeded; otherwise fall back cleanly.
    return runResult.ok ? { matchedTrigger: match.matchedTrigger, runResult } : null;
  }

  /** Step B: After a normal LLM turn finishes, record scrubbed traces and mine candidates. */
  recordTurnAndMine(turn: {
    turnId: string;
    prompt: string;
    calls: TurnToolCall[];
    succeeded: boolean;
  }) {
    // 1. Scrubs API keys, tokens, passwords, .env/.git/.ssh paths before persisting.
    this.traceStore.record(turn);

    if (!turn.succeeded || turn.calls.length < 2) return [];

    // 2. Mine repeated tool subsequences across noisy exploratory turns (2+ sessions).
    const candidates = mineCrystalCandidates(this.traceStore.readAll(), {
      minSupport: 2,
      minLength: 2,
    });

    // 3. Propose brand-new candidates to the user with companion .md (NEVER auto-approve).
    const proposals = [];
    for (const cand of candidates) {
      const existingPath = path.join(this.workspaceRoot, ".crystals", `${cand.crystal.name}.crystal.json`);
      if (fs.existsSync(existingPath) || this.proposedNames.has(cand.crystal.name)) continue;

      this.proposedNames.add(cand.crystal.name);
      proposals.push({
        name: cand.crystal.name,
        support: cand.support,
        confidence: cand.confidence,
        triggers: cand.crystal.triggers,
        crystal: cand.crystal,
        companionMarkdown: cand.markdown || generateCompanionMarkdown(cand.crystal),
        suggestedMarkdownPath: `crystals/${cand.crystal.name}.md`,
      });
    }
    return proposals;
  }
}
```

When `recordTurnAndMine()` returns a proposal, display a non-blocking banner in your UI:

> **Repeatable workflow detected (`check-python-module`, seen 3 times)**
> `[Preview .md & Steps]` `[Save & Approve]` `[Dismiss]`

Saving writes both the companion `.md` file and `.crystals/<name>.crystal.json` linked to its SHA-256, then pins the approval in `<HOST_DATA_DIR>/crystal-approvals.json`.

---

## 5. Security Checklist for Harness Implementers

Before shipping native Crystal execution, verify every item on this 7-point checklist:

- [ ] **1. Workspace Confinement (`realpath` & Reparse-Point Blocking):** Reject absolute paths, drive prefixes, NUL bytes, `..` traversal, Windows reserved device names (`CON`, `NUL`, `AUX`), sensitive paths (`.env*`, `.git/`, `.crystals/`, `.ssh/`), and symlinks or NTFS junctions on **every** intermediate path segment and target.
- [ ] **2. Zero-Secret Compile & Runtime Scrubbing:** Reject credential literals (tokens, private keys, basic-auth URLs, suspicious secret property keys) during compilation, validation, and input checking. Scrub all traces, logs, and tool outputs. Inject runtime secrets only via a dedicated `secret(name)` provider and redact injected values before returning results.
- [ ] **3. SHA-256 Approval Pinning for `steps` / `writes`:** Pin approvals to the canonical JSON SHA-256 of the Crystal in `<HOST_DATA_DIR>/crystal-approvals.json` (never committed to Git). Any edit to a procedural Crystal or its source `.md` invalidates the hash and returns `needs_approval` with 0 tools run.
- [ ] **4. Freshness Gate on Every Run:** Check **both** source `.md` modification timestamp (`mtime` / `sourceLastWriteUtc`) and exact `sha256` before every run. Auto-refresh only read-only Knowledge Crystals when `autoCompileOnFirstUse` is enabled; always fail closed (`stale_source`) for procedural or mutating Crystals.
- [ ] **5. Write-Ahead `.lock` Barrier (`uncertain_write`):** When `writes: true`, atomically create (`O_CREAT | O_EXCL` / `wx`) a lock file before step 0 and remove it only on clean completion. On error, crash, or timeout, leave the lock on disk and block retries (`uncertain_write`) until an operator inspects workspace/external state and clears it explicitly.
- [ ] **6. No Shell String Expansion (`shell: false` / `ArgumentList`):** Tokenize command templates *before* interpolating `{{inputs.*}}` per individual argument token. Spawn executables directly with `shell: false` (Node/Python) or `ProcessStartInfo.ArgumentList` (.NET), exclude workspace-local binaries from `PATH`, strip child env to a minimal allowlist, and block raw shells (`sh`, `bash`, `cmd`, `pwsh`) and inline-eval interpreter flags (`-e`, `-c`, `--eval`).
- [ ] **7. Sandboxed `code.script` (`node --permission` + Null-Prototype VM):** If you support `code.script`, execute it in an isolated child process with `node --permission --disallow-code-generation-from-strings`, wiped `process.env`, deleted network globals (`fetch`, `WebSocket`), blocked `Module._load`, and a null-prototype `vm` context that reaches the workspace solely via RPC to confined parent tools.

---

## 6. UI/UX Patterns That Make Crystals Effortless

Keep Crystal controls plain, visible, and low-friction so developers and non-specialists trust them immediately:

1. **"Compile any `.md`" Picker with Repo Quick-Picks**
   - Offer a single **Compile `.md`** button that opens a filterable picker pre-populated with discovered workspace Markdown files (`AGENTS.md`, `MEMORY.md`, `README.md`, `docs/*.md`, `runbooks/*.md`), automatically skipping `.git`, `node_modules`, build folders, and symlinks.
   - Show what compilation produced in plain language: *"Compiled `MEMORY.md` — 9 sections, 3 tables, 24 links (11 ms, 0 LLM tokens)."*

2. **Explicit Text Fresh / Stale Badges (Never Color Alone)**
   - Pair any status dot or icon with clear text labels on every Crystal card:
     - **`Fresh`** — matches source `.md` content and timestamp
     - **`Stale — .md changed`** — source edited since last compile
     - **`Approval needed`** — procedural Crystal not yet approved for this hash
     - **`Write lock active`** — prior mutating run did not finish cleanly; inspect before clearing
   - Display scope and cost up front: **`Read-only · 0 LLM tokens`** vs **`Modifies workspace · Confirmation required`**.

3. **One-Click Actions**
   - On Knowledge Crystals: **`Query`** (inline search box returning ranked rules + recommended files), **`Verify Links`** (instant check for broken local links), **`Recompile`**, and **`Open .md`**.
   - On Procedural Crystals: **`Approve & Run`** (shows exact steps, declared `writes` flag, and inputs before pinning SHA-256), **`Recompile`**, and **`Open .md`**.

4. **Default-ON Auto-Compile Toggle**
   - Place **`Auto-compile .md files on first use`** (default **ON**) in both **Settings** and the top of the **Crystals** panel.
   - Include a one-line helper description so there are no surprises:
     > *"Compiles Markdown docs into `.crystals/` on first query and refreshes read-only docs when edited. Runbooks with shell commands still ask for approval before running."*
