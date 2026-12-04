#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  ApprovalStore,
  WriteLockStore,
  containsSecret,
  crystalHash,
  loadCrystal,
  saveCrystal,
  scrubValue,
  validateCrystal
} from "./crystal.mjs";
import { compileMarkdownFile, isReadOnlyKnowledgeCrystal } from "./md-compiler.mjs";
import { checkSourceFreshness, clearWriteLock, resolveConfinedPath, runCrystal } from "./runner.mjs";
import {
  TraceStore,
  generateCompanionMarkdown,
  matchPromptToCrystal,
  mineCrystalCandidates
} from "./trace-miner.mjs";

const realpathNative = fs.realpathSync.native ?? fs.realpathSync;

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = Object.freeze({ name: "agent-crystals", version: "0.2.0" });

export const MAX_HEADER_BYTES = 16 * 1024; // 16 KiB
export const MAX_FRAME_BYTES = 16 * 1024 * 1024; // 16 MiB

const CRYSTAL_NAME_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const HOST_APPROVAL_HINT =
  "Approval/confirmation/unlock must be performed by the host operator (or run server with --allow-tool-approvals for trusted interactive local dev).";

function logErr(msg) {
  process.stderr.write(`[agent-crystals-mcp] ${msg}\n`);
}

function isPlainObject(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function hasProtoKey(value, seen = new WeakSet()) {
  if (!value || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => hasProtoKey(item, seen));
  }
  for (const key of Object.keys(value)) {
    if (key === "__proto__") return true;
    if (hasProtoKey(value[key], seen)) return true;
  }
  return false;
}

function cloneSafeJson(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(cloneSafeJson);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "__proto__") continue;
    Object.defineProperty(out, k, {
      value: cloneSafeJson(v),
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return out;
}

function computeFreshness(crystal, workspaceRoot) {
  const f = checkSourceFreshness(crystal, workspaceRoot);
  if (f.status === "none") return "none";
  return f.fresh ? "fresh" : "stale";
}

function normalizePathForCompare(p) {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function normalizeRelSource(relPath) {
  const s = String(relPath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
  return process.platform === "win32" ? s.toLowerCase() : s;
}

function isSensitiveSystemRoot(realDir) {
  const cleaned = realDir.replace(/[\\/]+$/, "");
  const root = path.parse(realDir).root.replace(/[\\/]+$/, "");
  if (normalizePathForCompare(cleaned) === normalizePathForCompare(root)) {
    return true;
  }

  // Never treat internal metadata directories as workspaces
  const segments = cleaned.split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase());
  if (segments.some((s) => s === ".git" || s === ".crystals" || s === ".ssh" || s === ".gnupg")) {
    return true;
  }

  const slashNorm = cleaned.replace(/\\/g, "/");
  if (process.platform === "win32") {
    const lower = slashNorm.toLowerCase();
    const blockedPrefixes = new Set(["c:/windows", "c:/program files", "c:/program files (x86)", "c:/programdata"]);
    for (const envKey of ["SYSTEMROOT", "WINDIR", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]) {
      const val = process.env[envKey];
      if (typeof val === "string" && val.trim().length > 0) {
        blockedPrefixes.add(val.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase());
      }
    }
    for (const prefix of blockedPrefixes) {
      if (lower === prefix || lower.startsWith(`${prefix}/`)) return true;
    }
    if (lower === "c:/users") return true;
    return false;
  }

  const cmp = process.platform === "darwin" ? slashNorm.toLowerCase() : slashNorm;
  const blockedPrefixes = [
    "/etc", "/proc", "/sys", "/dev", "/boot", "/root",
    "/sbin", "/bin", "/usr", "/lib", "/lib64",
    "/system", "/library"
  ];
  for (const prefix of blockedPrefixes) {
    const p = process.platform === "darwin" ? prefix : prefix;
    if (cmp === p || cmp.startsWith(`${p}/`)) return true;
  }
  if (cmp === "" || cmp === "/users" || cmp === "/home" || cmp === "/var" || cmp === "/private" || cmp === "/private/var") {
    return true;
  }
  return false;
}

function slugifyPathFallback(relPath) {
  const withoutExt = String(relPath ?? "").replace(/\.md$/i, "");
  const slug = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56);
  return /^[a-z0-9][a-z0-9-]{1,63}$/.test(slug) ? slug : "compiled-md";
}

function findCrystalBySourceFile(crystalsDir, relPath) {
  const targetNorm = normalizeRelSource(relPath);
  const all = loadAllWorkspaceCrystals(crystalsDir);
  return (
    all.find((doc) => typeof doc.source?.file === "string" && normalizeRelSource(doc.source.file) === targetNorm) ??
    null
  );
}

function resolveCrystalFilePath(crystalsDir, name) {
  if (typeof name !== "string" || !CRYSTAL_NAME_RE.test(name)) {
    throw new Error(`Invalid crystal name "${String(name)}": must match ^[a-z0-9][a-z0-9-]{1,63}$`);
  }
  const target = path.join(crystalsDir, `${name}.crystal.json`);
  if (path.dirname(target) !== crystalsDir) {
    throw new Error(`Unsafe crystal path for "${name}"`);
  }
  return target;
}

function loadAllWorkspaceCrystals(crystalsDir) {
  if (!fs.existsSync(crystalsDir)) return [];
  const entries = fs.readdirSync(crystalsDir, { withFileTypes: true });
  const crystals = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".crystal.json")) continue;
    const expectedName = entry.name.slice(0, -".crystal.json".length);
    const full = path.join(crystalsDir, entry.name);
    try {
      const doc = loadCrystal(full);
      if (doc.name !== expectedName) {
        logErr(
          `Skipping crystal file ${entry.name}: doc.name "${doc.name}" does not match filename "${expectedName}"`
        );
        continue;
      }
      crystals.push(doc);
    } catch (err) {
      logErr(`Skipping invalid crystal file ${entry.name}: ${err?.message ?? err}`);
    }
  }
  crystals.sort((a, b) => a.name.localeCompare(b.name));
  return crystals;
}

function coerceMatchedInputs(crystal, extracted) {
  const schema = crystal.inputs ?? {};
  const out = {};
  for (const [k, rawVal] of Object.entries(extracted ?? {})) {
    const spec = schema[k];
    if (spec?.type === "number" && typeof rawVal === "string") {
      const n = Number(rawVal);
      out[k] = Number.isFinite(n) ? n : rawVal;
    } else if (spec?.type === "boolean" && typeof rawVal === "string") {
      if (rawVal.toLowerCase() === "true") out[k] = true;
      else if (rawVal.toLowerCase() === "false") out[k] = false;
      else out[k] = rawVal;
    } else {
      out[k] = rawVal;
    }
  }
  return out;
}

const WORKSPACE_SCHEMA_PROP = Object.freeze({
  type: "string",
  description:
    "Optional workspace root directory path (requires server started with --allow-dynamic-workspace; otherwise omit or pass the default workspace)."
});

export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: "crystal_list",
    description:
      "List all Agent Crystals in the workspace (.crystals/*.crystal.json) with freshness, approval, lock, and capability metadata.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: WORKSPACE_SCHEMA_PROP
      },
      additionalProperties: false
    }
  },
  {
    name: "crystal_compile",
    description:
      "Compile a workspace Markdown skill/runbook (mdFile) OR save a mined candidate crystal (fromCandidateName or candidate JSON, optionally writing a companion .md file). Saved crystals remain unapproved until explicitly approved.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: WORKSPACE_SCHEMA_PROP,
        mdFile: {
          type: "string",
          description: "Workspace-relative Markdown file to compile (Mode A)."
        },
        name: {
          type: "string",
          description: "Optional explicit Crystal name override (Mode A: mdFile)."
        },
        fromCandidateName: {
          type: "string",
          description: "Name of a candidate from crystal_mine to compile and save (Mode B)."
        },
        candidate: {
          type: "object",
          description: "Candidate object ({ crystal, markdown? }) or raw Crystal v0.2 JSON (Mode B)."
        },
        writeMarkdown: {
          type: "boolean",
          description: "Mode B only: write a companion Markdown file and link crystal.source to its SHA-256."
        },
        markdownFile: {
          type: "string",
          description: "Optional workspace-relative path for the companion Markdown file (defaults to crystals/<name>.md)."
        },
        overwriteMarkdown: {
          type: "boolean",
          description: "Mode B only: explicitly allow overwriting an existing companion Markdown file (default false)."
        },
        minSupport: {
          type: "number",
          description: "Mode B only (with fromCandidateName): minimum supporting turns required (default 2)."
        },
        minLength: {
          type: "number",
          description: "Mode B only (with fromCandidateName): minimum step count per candidate (default 2)."
        },
        approve: {
          type: "boolean",
          description: "Explicitly approve this exact compiled Crystal hash (default false; requires --allow-tool-approvals)."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "crystal_run",
    description:
      "Execute a Crystal deterministically at 0 LLM tokens by name+inputs, by workspace-relative mdFile (compile-on-first-use & stale auto-refresh for read-only Knowledge Crystals), or by matching a natural-language prompt. Enforces approval pinning, source freshness, drift checks, confirmation gates, write-ahead locks, and Zero-Secret scrubbing.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: WORKSPACE_SCHEMA_PROP,
        name: {
          type: "string",
          description: "Crystal name to execute."
        },
        mdFile: {
          type: "string",
          description:
            "Workspace-relative Markdown file (e.g. MEMORY.md, docs/guide.md). Compiles on first use and auto-refreshes if stale for read-only Knowledge Crystals; procedural/mutating Crystals still require explicit approval."
        },
        inputs: {
          type: "object",
          description: "Typed runtime inputs for the Crystal."
        },
        prompt: {
          type: "string",
          description: "User prompt to match against workspace Crystals and extract inline inputs."
        },
        approve: {
          type: "boolean",
          description: "Pin approval for the exact Crystal SHA-256 before running."
        },
        confirmed: {
          type: "boolean",
          description: "Confirm execution when the Crystal has confirm: true."
        },
        clearLock: {
          type: "boolean",
          description: "Clear an uncertain_write lock after operator inspection before running."
        },
        timeoutMs: {
          type: "number",
          description: "Optional execution timeout in milliseconds."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "crystal_mine",
    description:
      "Optionally record a raw agent turn (scrubbed of secrets and sensitive paths) into the bounded trace store and mine repeated workflows into Crystal v0.2 candidates.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: WORKSPACE_SCHEMA_PROP,
        turnId: { type: "string", description: "Optional unique turn identifier." },
        prompt: { type: "string", description: "Optional user prompt for the turn to record." },
        calls: {
          type: "array",
          description: "Optional array of tool call records for the turn to record.",
          items: { type: "object" }
        },
        succeeded: {
          type: "boolean",
          description: "Whether the recorded turn succeeded (defaults to true when recording)."
        },
        minSupport: { type: "number", description: "Minimum supporting turns required (default 2)." },
        minLength: { type: "number", description: "Minimum step count per candidate (default 2)." }
      },
      additionalProperties: false
    }
  }
]);

/**
 * Create the thin 4-tool MCP request handler bound to a default workspace
 * (and optionally allowing per-call workspace overrides when allowDynamicWorkspace is true).
 */
export function createCrystalMcpHandler({
  workspaceRoot,
  allowExec = false,
  allowToolApprovals = false,
  allowDynamicWorkspace = false
} = {}) {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot) || !fs.statSync(workspaceRoot).isDirectory()) {
    throw new Error(`Workspace directory does not exist: ${String(workspaceRoot)}`);
  }
  const resolvedWorkspace = realpathNative(workspaceRoot);

  function buildWorkspaceContext(rootReal) {
    const crystalsDir = path.join(rootReal, ".crystals");
    const stateDir = path.join(crystalsDir, "state");
    return {
      workspaceRoot: rootReal,
      crystalsDir,
      stateDir,
      approvals: new ApprovalStore(stateDir),
      locks: new WriteLockStore(stateDir),
      traceStore: new TraceStore({ path: path.join(stateDir, "traces.jsonl") })
    };
  }

  const defaultCtx = buildWorkspaceContext(resolvedWorkspace);

  function resolveCallContext(args) {
    const rawWs = args?.workspace;
    if (rawWs === undefined || rawWs === null) {
      return defaultCtx;
    }
    if (typeof rawWs !== "string" || rawWs.includes("\0")) {
      throw new Error("Invalid workspace path");
    }
    const trimmed = rawWs.trim();
    if (trimmed.length === 0) {
      return defaultCtx;
    }

    const candidateResolved = path.resolve(trimmed);

    if (allowDynamicWorkspace !== true) {
      if (fs.existsSync(candidateResolved) && fs.statSync(candidateResolved).isDirectory()) {
        const candReal = realpathNative(candidateResolved);
        if (normalizePathForCompare(candReal) === normalizePathForCompare(defaultCtx.workspaceRoot)) {
          return defaultCtx;
        }
      }
      throw new Error("Dynamic workspace override is disabled (start server with --allow-dynamic-workspace)");
    }

    if (!fs.existsSync(candidateResolved) || !fs.statSync(candidateResolved).isDirectory()) {
      throw new Error(`Workspace directory does not exist: ${trimmed}`);
    }
    const candReal = realpathNative(candidateResolved);
    if (isSensitiveSystemRoot(candReal)) {
      throw new Error(`Refusing sensitive system directory as workspace: ${trimmed}`);
    }
    if (normalizePathForCompare(candReal) === normalizePathForCompare(defaultCtx.workspaceRoot)) {
      return defaultCtx;
    }
    return buildWorkspaceContext(candReal);
  }

  async function handleCrystalList(args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, status: "error", error: "Arguments must be an object" };
    }
    if (hasProtoKey(args)) {
      return { ok: false, status: "error", error: "Forbidden __proto__ key in arguments" };
    }

    let ctx;
    try {
      ctx = resolveCallContext(args);
    } catch (err) {
      return scrubValue({ ok: false, status: "error", error: err?.message ?? String(err) });
    }

    const crystals = loadAllWorkspaceCrystals(ctx.crystalsDir);
    const items = crystals.map((crystal) => {
      const hash = crystalHash(crystal);
      return {
        name: crystal.name,
        description: crystal.description,
        triggers: Array.isArray(crystal.triggers) ? crystal.triggers : [],
        sourceFile: crystal.source?.file ?? null,
        freshness: computeFreshness(crystal, ctx.workspaceRoot),
        approved: ctx.approvals.isApproved(crystal.name, hash),
        locked: Boolean(ctx.locks.get(crystal.name)),
        writes: Boolean(crystal.writes),
        confirm: Boolean(crystal.confirm),
        hasScript: Boolean(crystal.code?.script),
        stepCount: Array.isArray(crystal.code?.steps) ? crystal.code.steps.length : 0
      };
    });
    return scrubValue({ ok: true, count: items.length, crystals: items });
  }

  async function handleCrystalCompile(args) {
    if (!isPlainObject(args)) {
      return { ok: false, status: "error", error: "Arguments must be an object" };
    }
    if (hasProtoKey(args)) {
      return { ok: false, status: "error", error: "Forbidden __proto__ key in arguments" };
    }

    let ctx;
    try {
      ctx = resolveCallContext(args);
    } catch (err) {
      return scrubValue({ ok: false, status: "error", error: err?.message ?? String(err) });
    }

    const hasMd = typeof args.mdFile === "string" && args.mdFile.trim().length > 0;
    const hasCandName = typeof args.fromCandidateName === "string" && args.fromCandidateName.trim().length > 0;
    const hasCandObj = args.candidate !== undefined;

    if (hasMd && (hasCandName || hasCandObj)) {
      return { ok: false, status: "error", error: "Specify either mdFile OR fromCandidateName/candidate, not both" };
    }
    if (!hasMd && !hasCandName && !hasCandObj) {
      return { ok: false, status: "error", error: "Provide mdFile, fromCandidateName, or candidate" };
    }

    if (args.approve === true && !allowToolApprovals) {
      return {
        ok: false,
        status: "needs_approval",
        approved: false,
        toolsRun: 0,
        llmTokens: 0,
        summary: HOST_APPROVAL_HINT,
        repairHint: HOST_APPROVAL_HINT
      };
    }

    try {
      // Mode A: Compile Markdown runbook/skill -> .crystals/<name>.crystal.json
      if (hasMd) {
        const confined = resolveConfinedPath(ctx.workspaceRoot, args.mdFile, { forWrite: false });
        const explicitName =
          typeof args.name === "string" && args.name.trim().length > 0 ? args.name.trim() : undefined;
        if (explicitName && !CRYSTAL_NAME_RE.test(explicitName)) {
          return {
            ok: false,
            status: "error",
            error: `Invalid crystal name "${explicitName}": must match ^[a-z0-9][a-z0-9-]{1,63}$`
          };
        }
        const crystal = await compileMarkdownFile(confined.relPath, {
          workspaceRoot: ctx.workspaceRoot,
          name: explicitName
        });
        const targetPath = resolveCrystalFilePath(ctx.crystalsDir, crystal.name);
        const hash = saveCrystal(targetPath, crystal);
        if (allowToolApprovals && args.approve === true) {
          ctx.approvals.approve(crystal);
        }
        return scrubValue({
          ok: true,
          crystal,
          hash,
          path: `.crystals/${crystal.name}.crystal.json`,
          approved: ctx.approvals.isApproved(crystal.name, hash)
        });
      }

      // Mode B: Save mined candidate crystal (+ optional companion .md)
      let crystal;
      let companionMd = null;

      if (hasCandName) {
        const traces = ctx.traceStore.readAll();
        const candidates = mineCrystalCandidates(traces, {
          minSupport: typeof args.minSupport === "number" ? args.minSupport : undefined,
          minLength: typeof args.minLength === "number" ? args.minLength : undefined
        });
        const found = candidates.find((c) => c.crystal.name === args.fromCandidateName.trim());
        if (!found) {
          return {
            ok: false,
            status: "error",
            error: `Mined candidate not found: ${args.fromCandidateName}`
          };
        }
        crystal = cloneSafeJson(found.crystal);
        companionMd = found.markdown;
      } else {
        if (!isPlainObject(args.candidate)) {
          return { ok: false, status: "error", error: "candidate must be an object" };
        }
        if (isPlainObject(args.candidate.crystal)) {
          crystal = cloneSafeJson(args.candidate.crystal);
          if (typeof args.candidate.companionMarkdown === "string") {
            companionMd = args.candidate.companionMarkdown;
          } else if (typeof args.candidate.markdown === "string") {
            companionMd = args.candidate.markdown;
          }
        } else {
          crystal = cloneSafeJson(args.candidate);
        }
      }

      const preCheck = validateCrystal(crystal);
      if (!preCheck.ok) {
        return { ok: false, status: "error", error: `Invalid Crystal: ${preCheck.errors.join("; ")}` };
      }

      let markdownPath;
      if (args.writeMarkdown === true) {
        const desiredMdRel =
          typeof args.markdownFile === "string" && args.markdownFile.trim().length > 0
            ? args.markdownFile.trim()
            : `crystals/${crystal.name}.md`;
        if (!/\.md$/i.test(desiredMdRel)) {
          return { ok: false, status: "error", error: "markdownFile must end with .md" };
        }
        const { absPath: mdAbsPath, relPath: mdRelPath } = resolveConfinedPath(
          ctx.workspaceRoot,
          desiredMdRel,
          { forWrite: true }
        );
        if (fs.existsSync(mdAbsPath) && args.overwriteMarkdown !== true) {
          return {
            ok: false,
            status: "error",
            error: `Companion Markdown file already exists: ${mdRelPath} (pass overwriteMarkdown: true to overwrite)`
          };
        }
        const mdText = typeof companionMd === "string" && companionMd.trim().length > 0
          ? companionMd
          : generateCompanionMarkdown(crystal);
        if (containsSecret(mdText)) {
          return { ok: false, status: "error", error: "Refusing to write companion Markdown containing secrets" };
        }
        fs.mkdirSync(path.dirname(mdAbsPath), { recursive: true });
        const mdBytes = Buffer.from(mdText, "utf8");
        fs.writeFileSync(
          mdAbsPath,
          mdBytes,
          args.overwriteMarkdown === true ? undefined : { flag: "wx" }
        );
        const sha256 = crypto.createHash("sha256").update(mdBytes).digest("hex");
        const mdStat = fs.statSync(mdAbsPath);
        crystal.source = {
          file: mdRelPath,
          sha256,
          lastWriteUtc: mdStat.mtime.toISOString(),
          compiledUtc: new Date().toISOString()
        };
        markdownPath = mdRelPath;
      }

      const targetPath = resolveCrystalFilePath(ctx.crystalsDir, crystal.name);
      const hash = saveCrystal(targetPath, crystal);
      if (allowToolApprovals && args.approve === true) {
        ctx.approvals.approve(crystal);
      }
      return scrubValue({
        ok: true,
        crystal,
        hash,
        path: `.crystals/${crystal.name}.crystal.json`,
        approved: ctx.approvals.isApproved(crystal.name, hash),
        ...(markdownPath ? { markdownPath } : {})
      });
    } catch (err) {
      return scrubValue({
        ok: false,
        status: "error",
        error: err?.message ?? String(err)
      });
    }
  }

  async function handleCrystalRun(args) {
    const t0 = Date.now();
    if (!isPlainObject(args)) {
      return {
        ok: false,
        status: "error",
        summary: "Arguments must be an object",
        result: null,
        sourceFile: null,
        repairHint: null,
        elapsedMs: Date.now() - t0
      };
    }
    if (hasProtoKey(args)) {
      return {
        ok: false,
        status: "error",
        summary: "Forbidden __proto__ key in arguments",
        result: null,
        sourceFile: null,
        repairHint: null,
        elapsedMs: Date.now() - t0
      };
    }

    let ctx;
    try {
      ctx = resolveCallContext(args);
    } catch (err) {
      const msg = err?.message ?? String(err);
      return scrubValue({
        ok: false,
        status: "error",
        summary: msg,
        error: msg,
        result: null,
        sourceFile: null,
        repairHint: null,
        elapsedMs: Date.now() - t0
      });
    }

    const hasName = typeof args.name === "string" && args.name.trim().length > 0;
    const hasMdFile = typeof args.mdFile === "string" && args.mdFile.trim().length > 0;
    const hasPrompt = typeof args.prompt === "string" && args.prompt.trim().length > 0;

    if (hasName && hasMdFile) {
      return {
        ok: false,
        status: "error",
        summary: "Specify either name or mdFile, not both",
        result: null,
        sourceFile: null,
        repairHint: null,
        elapsedMs: Date.now() - t0
      };
    }

    if (!hasName && !hasMdFile && !hasPrompt) {
      return {
        ok: false,
        status: "error",
        summary: "Provide name, mdFile, or prompt",
        result: null,
        sourceFile: null,
        repairHint: null,
        elapsedMs: Date.now() - t0
      };
    }

    let crystal;
    let runtimeInputs;
    let matchedPrompt = null;
    let compiledOnFirstUse = false;
    let recompiledBecauseStale = false;

    try {
      if (hasMdFile) {
        const confined = resolveConfinedPath(ctx.workspaceRoot, args.mdFile, { forWrite: false });
        if (!fs.existsSync(confined.absPath) || !fs.statSync(confined.absPath).isFile()) {
          return {
            ok: false,
            status: "error",
            summary: `Markdown file not found: ${confined.relPath}`,
            result: null,
            sourceFile: confined.relPath,
            repairHint: null,
            elapsedMs: Date.now() - t0
          };
        }

        const existing = findCrystalBySourceFile(ctx.crystalsDir, confined.relPath);
        if (!existing) {
          let compiled = await compileMarkdownFile(confined.relPath, { workspaceRoot: ctx.workspaceRoot });
          let targetPath = resolveCrystalFilePath(ctx.crystalsDir, compiled.name);

          // Avoid clobbering an existing Crystal belonging to a different Markdown source file.
          if (fs.existsSync(targetPath)) {
            let collidesWithDifferentSource = false;
            try {
              const occupying = loadCrystal(targetPath);
              if (
                typeof occupying.source?.file !== "string" ||
                normalizeRelSource(occupying.source.file) !== normalizeRelSource(confined.relPath)
              ) {
                collidesWithDifferentSource = true;
              }
            } catch {
              collidesWithDifferentSource = true;
            }
            if (collidesWithDifferentSource) {
              const baseSlug = slugifyPathFallback(confined.relPath);
              let candidateName = baseSlug;
              let suffix = 2;
              while (fs.existsSync(resolveCrystalFilePath(ctx.crystalsDir, candidateName))) {
                candidateName = `${baseSlug.slice(0, 58)}-${suffix++}`;
              }
              compiled = await compileMarkdownFile(confined.relPath, {
                workspaceRoot: ctx.workspaceRoot,
                name: candidateName
              });
              targetPath = resolveCrystalFilePath(ctx.crystalsDir, compiled.name);
            }
          }

          saveCrystal(targetPath, compiled);
          compiledOnFirstUse = true;
          // CRITICAL SECURITY INVARIANT: ONLY auto-approve strictly read-only Knowledge Crystals
          // (zero shell commands, zero writes, no confirm gate, exact built-in knowledge script).
          if (isReadOnlyKnowledgeCrystal(compiled)) {
            ctx.approvals.approve(compiled);
          }
          crystal = compiled;
        } else {
          const freshness = checkSourceFreshness(existing, ctx.workspaceRoot);
          if (freshness.fresh) {
            crystal = existing;
            if (isReadOnlyKnowledgeCrystal(crystal) && !ctx.approvals.isApproved(crystal.name, crystalHash(crystal))) {
              ctx.approvals.approve(crystal);
            }
          } else if (isReadOnlyKnowledgeCrystal(existing)) {
            const recompiled = await compileMarkdownFile(confined.relPath, {
              workspaceRoot: ctx.workspaceRoot,
              name: existing.name
            });
            const targetPath = resolveCrystalFilePath(ctx.crystalsDir, recompiled.name);
            if (isReadOnlyKnowledgeCrystal(recompiled)) {
              saveCrystal(targetPath, recompiled);
              ctx.approvals.approve(recompiled);
              crystal = recompiled;
              recompiledBecauseStale = true;
            } else {
              // The .md edit turned a Knowledge doc into a procedural/mutating Crystal:
              // NEVER auto-approve it; save unapproved so runCrystal fails closed with needs_approval.
              saveCrystal(targetPath, recompiled);
              crystal = recompiled;
            }
          } else {
            // Existing procedural/mutating Crystal drifted: fail closed with stale_source / needs_approval.
            crystal = existing;
          }
        }
        runtimeInputs = isPlainObject(args.inputs) ? cloneSafeJson(args.inputs) : {};
      } else if (hasName) {
        const requestedName = args.name.trim();
        const filePath = resolveCrystalFilePath(ctx.crystalsDir, requestedName);
        if (!fs.existsSync(filePath)) {
          return {
            ok: false,
            status: "error",
            summary: `Crystal not found: ${requestedName}`,
            result: null,
            sourceFile: null,
            repairHint: "Use crystal_list to inspect available Crystals or crystal_compile to create one.",
            elapsedMs: Date.now() - t0
          };
        }
        crystal = loadCrystal(filePath);
        if (crystal.name !== requestedName) {
          return {
            ok: false,
            status: "error",
            summary: `Crystal file "${requestedName}.crystal.json" has mismatched internal name "${crystal.name}"`,
            result: null,
            sourceFile: null,
            repairHint: null,
            elapsedMs: Date.now() - t0
          };
        }

        // Auto-refresh stale read-only Knowledge Crystals when their source .md still exists on disk.
        if (isReadOnlyKnowledgeCrystal(crystal) && crystal.source?.file) {
          const freshness = checkSourceFreshness(crystal, ctx.workspaceRoot);
          if (!freshness.fresh && freshness.actualSha256 !== null) {
            const recompiled = await compileMarkdownFile(crystal.source.file, {
              workspaceRoot: ctx.workspaceRoot,
              name: crystal.name
            });
            if (isReadOnlyKnowledgeCrystal(recompiled)) {
              saveCrystal(filePath, recompiled);
              ctx.approvals.approve(recompiled);
              crystal = recompiled;
              recompiledBecauseStale = true;
            }
            // If the edit made it procedural/mutating, leave `crystal` untouched so runCrystal fails closed with stale_source.
          }
        }

        runtimeInputs = isPlainObject(args.inputs) ? cloneSafeJson(args.inputs) : {};
      } else {
        const allCrystals = loadAllWorkspaceCrystals(ctx.crystalsDir);
        // Only match approved + non-stale Crystals so untrusted/unapproved trigger/pattern regexes never execute
        const eligibleCrystals = allCrystals.filter((c) => {
          const h = crystalHash(c);
          if (!ctx.approvals.isApproved(c.name, h)) return false;
          return computeFreshness(c, ctx.workspaceRoot) !== "stale";
        });
        const match = matchPromptToCrystal(args.prompt, eligibleCrystals);
        if (!match) {
          return {
            ok: false,
            status: "no_match",
            summary: "No matching approved, fresh Crystal found for prompt (or prompt contained negative/unsafe intent).",
            result: null,
            sourceFile: null,
            repairHint: null,
            toolsRun: 0,
            llmTokens: 0,
            elapsedMs: Date.now() - t0
          };
        }
        crystal = match.crystal;
        matchedPrompt = match;
        const coerced = coerceMatchedInputs(crystal, match.inputs);
        runtimeInputs = isPlainObject(args.inputs)
          ? { ...coerced, ...cloneSafeJson(args.inputs) }
          : coerced;
      }
    } catch (err) {
      return scrubValue({
        ok: false,
        status: "error",
        summary: err?.message ?? String(err),
        result: null,
        sourceFile: null,
        repairHint: null,
        elapsedMs: Date.now() - t0
      });
    }

    const effectiveApprove = allowToolApprovals && args.approve === true;
    const effectiveConfirmed = allowToolApprovals && args.confirmed === true;
    const effectiveClearLock = allowToolApprovals && args.clearLock === true;
    const hadPreExistingLock = Boolean(ctx.locks.get(crystal.name));

    let res = await runCrystal(crystal, {
      workspaceRoot: ctx.workspaceRoot,
      stateDir: ctx.stateDir,
      inputs: runtimeInputs,
      approve: effectiveApprove,
      confirmed: effectiveConfirmed,
      allowExec,
      timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined
    });

    // Post-gate lock clearing: NEVER clear an existing write lock before approval,
    // source freshness, drift checks, and confirmation gates have all passed.
    if (
      hadPreExistingLock &&
      effectiveClearLock &&
      res.status === "uncertain_write" &&
      (res.toolsRun ?? 0) === 0
    ) {
      clearWriteLock(ctx.stateDir, crystal.name);
      res = await runCrystal(crystal, {
        workspaceRoot: ctx.workspaceRoot,
        stateDir: ctx.stateDir,
        inputs: runtimeInputs,
        approve: effectiveApprove,
        confirmed: effectiveConfirmed,
        allowExec,
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined
      });
    }

    const knownStatuses = new Set([
      "ok",
      "needs_approval",
      "stale_source",
      "drift",
      "needs_confirmation",
      "uncertain_write"
    ]);
    const status = knownStatuses.has(res.status) ? res.status : "error";

    let summary = res.summary;
    if (!summary) {
      if (res.reason) summary = res.reason;
      else if (res.error) summary = res.error;
      else if (Array.isArray(res.errors) && res.errors.length > 0) summary = res.errors.join("; ");
      else if (status === "needs_approval") summary = `Approval required for "${crystal.name}" (hash ${res.hash}).`;
      else summary = status;
    }

    let repairHint = res.repairHint ?? null;
    if (!repairHint) {
      if (status === "stale_source" && crystal.source?.file) {
        repairHint = `Source file "${crystal.source.file}" changed; recompile with crystal_compile.`;
      } else if (status === "uncertain_write") {
        repairHint = allowToolApprovals
          ? `Inspect workspace state for "${crystal.name}" and re-run with clearLock: true.`
          : HOST_APPROVAL_HINT;
      } else if (status === "needs_approval") {
        repairHint = allowToolApprovals
          ? `Inspect Crystal "${crystal.name}" and re-run with approve: true.`
          : HOST_APPROVAL_HINT;
      } else if (status === "needs_confirmation") {
        repairHint = allowToolApprovals
          ? `Confirm execution of "${crystal.name}" and re-run with confirmed: true.`
          : HOST_APPROVAL_HINT;
      }
    }

    const logs = Array.isArray(res.logs) ? res.logs : [];
    const sourceFile = res.sourceFile ?? crystal.source?.file ?? null;
    return scrubValue({
      ok: Boolean(res.ok),
      status,
      name: crystal.name,
      ...(status !== "ok" || compiledOnFirstUse || recompiledBecauseStale ? { hash: res.hash ?? crystalHash(crystal) } : {}),
      ...(summary ? { summary } : {}),
      ...(res.result !== undefined && res.result !== null ? { result: res.result } : {}),
      ...(logs.length > 0 ? { logs } : {}),
      ...(sourceFile ? { sourceFile } : {}),
      ...(repairHint ? { repairHint } : {}),
      toolsRun: res.toolsRun ?? 0,
      llmTokens: res.llmTokens ?? 0,
      ...(compiledOnFirstUse ? { compiledOnFirstUse: true } : {}),
      ...(recompiledBecauseStale ? { recompiledBecauseStale: true } : {}),
      ...(matchedPrompt
        ? {
            matchedTrigger: matchedPrompt.matchedTrigger,
            extractedInputs: matchedPrompt.inputs
          }
        : {}),
      ...(res.isOlderThanSource !== undefined ? { isOlderThanSource: res.isOlderThanSource } : {}),
      ...(res.lockInfo ? { lockInfo: res.lockInfo } : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(res.errors ? { errors: res.errors } : {}),
      elapsedMs: Date.now() - t0
    });
  }

  async function handleCrystalMine(args = {}) {
    if (!isPlainObject(args)) {
      return { ok: false, status: "error", error: "Arguments must be an object" };
    }
    if (hasProtoKey(args)) {
      return { ok: false, status: "error", error: "Forbidden __proto__ key in arguments" };
    }

    let ctx;
    try {
      ctx = resolveCallContext(args);
    } catch (err) {
      return scrubValue({ ok: false, status: "error", error: err?.message ?? String(err) });
    }

    let recorded = false;
    if (args.prompt !== undefined || Array.isArray(args.calls)) {
      ctx.traceStore.record({
        turnId: typeof args.turnId === "string" ? args.turnId : undefined,
        prompt: typeof args.prompt === "string" ? args.prompt : "",
        calls: Array.isArray(args.calls) ? cloneSafeJson(args.calls) : [],
        succeeded: args.succeeded !== false
      });
      recorded = true;
    }

    const traces = ctx.traceStore.readAll();
    const mined = mineCrystalCandidates(traces, {
      minSupport: typeof args.minSupport === "number" ? args.minSupport : undefined,
      minLength: typeof args.minLength === "number" ? args.minLength : undefined
    });

    const candidates = mined.map((m) => ({
      name: m.crystal.name,
      support: m.support,
      confidence: m.confidence,
      triggers: m.crystal.triggers,
      inputs: m.crystal.inputs,
      crystal: m.crystal,
      companionMarkdown: m.markdown
    }));

    return scrubValue({
      ok: true,
      recorded,
      totalTraces: traces.length,
      candidates
    });
  }

  async function handleRpcMessage(msg) {
    if (!isPlainObject(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      if (msg && typeof msg === "object" && msg.id !== undefined) {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" }
        };
      }
      return null;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const id = msg.id;

    if (hasProtoKey(msg)) {
      if (!hasId) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Forbidden __proto__ key in JSON-RPC request" }
      };
    }

    // Notifications (no id) never return a JSON-RPC response.
    if (!hasId) {
      return null;
    }

    try {
      switch (msg.method) {
        case "initialize": {
          const requested = msg.params?.protocolVersion;
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
            ? requested
            : DEFAULT_PROTOCOL_VERSION;
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion,
              capabilities: { tools: {} },
              serverInfo: SERVER_INFO
            }
          };
        }

        case "ping":
          return { jsonrpc: "2.0", id, result: {} };

        case "tools/list":
          return { jsonrpc: "2.0", id, result: { tools: TOOL_DEFINITIONS } };

        case "tools/call": {
          const toolName = msg.params?.name;
          const toolArgs = msg.params?.arguments ?? {};
          let payload;
          if (toolName === "crystal_list") {
            payload = await handleCrystalList(toolArgs);
          } else if (toolName === "crystal_compile") {
            payload = await handleCrystalCompile(toolArgs);
          } else if (toolName === "crystal_run") {
            payload = await handleCrystalRun(toolArgs);
          } else if (toolName === "crystal_mine") {
            payload = await handleCrystalMine(toolArgs);
          } else {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: `Unknown tool: ${String(toolName)}` }
            };
          }

          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
              isError: payload.ok === false && payload.status === "error"
            }
          };
        }

        default:
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${msg.method}` }
          };
      }
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err?.message ?? String(err) }
      };
    }
  }

  return {
    workspaceRoot: defaultCtx.workspaceRoot,
    crystalsDir: defaultCtx.crystalsDir,
    stateDir: defaultCtx.stateDir,
    allowDynamicWorkspace: allowDynamicWorkspace === true,
    handleRpcMessage
  };
}

/**
 * Dual-framing stdio parser supporting BOTH:
 *  - NDJSON (newline-delimited JSON objects)
 *  - Header-framed JSON-RPC (Content-Length / Content-Type in any order, 16 KiB header cap, 16 MiB body cap)
 */
export class McpFrameParser {
  constructor({ onMessage, onError }) {
    this.onMessage = onMessage;
    this.onError = onError;
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    if (incoming.length === 0) return;

    if (this.buffer.length + incoming.length > MAX_FRAME_BYTES + MAX_HEADER_BYTES + 1024) {
      this.buffer = Buffer.alloc(0);
      this.onError({ code: -32600, message: "Incoming stream exceeded maximum frame buffer cap" }, "ndjson");
      return;
    }

    this.buffer = this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming]);
    this._drain();
  }

  _skipLeadingWhitespace() {
    let offset = 0;
    while (offset < this.buffer.length) {
      const b = this.buffer[offset];
      if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) {
        offset++;
      } else {
        break;
      }
    }
    if (offset > 0) {
      this.buffer = this.buffer.subarray(offset);
    }
  }

  _drain() {
    while (true) {
      this._skipLeadingWhitespace();
      if (this.buffer.length === 0) return;

      const firstByte = this.buffer[0];

      // Mode 1: NDJSON framing (starts with '{' or '[')
      if (firstByte === 0x7b || firstByte === 0x5b) {
        const nlIdx = this.buffer.indexOf(0x0a);
        if (nlIdx === -1) {
          if (this.buffer.length > MAX_FRAME_BYTES) {
            this.buffer = Buffer.alloc(0);
            this.onError({ code: -32600, message: "NDJSON frame exceeded 16 MiB limit" }, "ndjson");
          }
          return;
        }
        if (nlIdx > MAX_FRAME_BYTES) {
          this.buffer = this.buffer.subarray(nlIdx + 1);
          this.onError({ code: -32600, message: "NDJSON frame exceeded 16 MiB limit" }, "ndjson");
          continue;
        }
        const rawLine = this.buffer.subarray(0, nlIdx).toString("utf8").replace(/\r$/, "");
        this.buffer = this.buffer.subarray(nlIdx + 1);
        try {
          const parsed = JSON.parse(rawLine);
          this.onMessage(parsed, "ndjson");
        } catch (err) {
          this.onError({ code: -32700, message: `Parse error: ${err.message}` }, "ndjson");
        }
        continue;
      }

      // Mode 2: Content-Length / Content-Type-first header framing
      const crlfcrlf = this.buffer.indexOf("\r\n\r\n", 0, "latin1");
      const lflf = this.buffer.indexOf("\n\n", 0, "latin1");
      let headerEnd = -1;
      let sepLen = 0;
      if (crlfcrlf !== -1 && (lflf === -1 || crlfcrlf < lflf)) {
        headerEnd = crlfcrlf;
        sepLen = 4;
      } else if (lflf !== -1) {
        headerEnd = lflf;
        sepLen = 2;
      }

      if (headerEnd === -1) {
        if (this.buffer.length > MAX_HEADER_BYTES) {
          this.buffer = Buffer.alloc(0);
          this.onError({ code: -32600, message: "Header block exceeded 16 KiB limit" }, "lsp");
        }
        return;
      }

      if (headerEnd > MAX_HEADER_BYTES) {
        this.buffer = Buffer.alloc(0);
        this.onError({ code: -32600, message: "Header block exceeded 16 KiB limit" }, "lsp");
        return;
      }

      const headerBlock = this.buffer.subarray(0, headerEnd).toString("latin1");
      const headerLines = headerBlock.split(/\r?\n/);
      let contentLength = null;
      let headerValid = true;

      for (const line of headerLines) {
        if (!line.trim()) continue;
        const colon = line.indexOf(":");
        if (colon <= 0) {
          headerValid = false;
          break;
        }
        const key = line.slice(0, colon).trim().toLowerCase();
        const val = line.slice(colon + 1).trim();
        if (key === "content-length") {
          if (!/^\d+$/.test(val) || contentLength !== null) {
            headerValid = false;
            break;
          }
          contentLength = Number.parseInt(val, 10);
        }
      }

      if (!headerValid || contentLength === null || !Number.isSafeInteger(contentLength) || contentLength < 0) {
        this.buffer = Buffer.alloc(0);
        this.onError({ code: -32700, message: "Invalid or missing Content-Length header" }, "lsp");
        return;
      }

      if (contentLength > MAX_FRAME_BYTES) {
        this.buffer = Buffer.alloc(0);
        this.onError({ code: -32600, message: `Content-Length ${contentLength} exceeds 16 MiB limit` }, "lsp");
        return;
      }

      const bodyStart = headerEnd + sepLen;
      if (this.buffer.length < bodyStart + contentLength) {
        return; // Wait for remaining body bytes
      }

      const bodyText = this.buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
      this.buffer = this.buffer.subarray(bodyStart + contentLength);

      try {
        const parsed = JSON.parse(bodyText);
        this.onMessage(parsed, "lsp");
      } catch (err) {
        this.onError({ code: -32700, message: `Parse error: ${err.message}` }, "lsp");
      }
    }
  }
}

export function encodeMcpFrame(payload, framing = "ndjson") {
  const json = JSON.stringify(payload);
  if (framing === "lsp") {
    const body = Buffer.from(json, "utf8");
    return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "latin1"), body]);
  }
  return Buffer.from(`${json}\n`, "utf8");
}

function parseCliArgs(argv) {
  let workspaceRoot = process.env.CRYSTAL_WORKSPACE || process.cwd();
  let allowExec =
    process.env.CRYSTAL_ALLOW_EXEC === "1" ||
    process.env.CRYSTAL_ALLOW_EXEC === "true";
  let allowToolApprovals = false;
  let allowDynamicWorkspace = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--workspace" && i + 1 < argv.length) {
      workspaceRoot = argv[++i];
    } else if (arg.startsWith("--workspace=")) {
      workspaceRoot = arg.slice("--workspace=".length);
    } else if (arg === "--allow-exec") {
      allowExec = true;
    } else if (arg === "--no-allow-exec") {
      allowExec = false;
    } else if (arg === "--allow-tool-approvals") {
      allowToolApprovals = true;
    } else if (arg === "--no-allow-tool-approvals") {
      allowToolApprovals = false;
    } else if (arg === "--allow-dynamic-workspace") {
      allowDynamicWorkspace = true;
    } else if (arg === "--no-allow-dynamic-workspace") {
      allowDynamicWorkspace = false;
    } else if (arg === "--help" || arg === "-h") {
      logErr(
        "Usage: node mcp-shim.mjs [--workspace <dir>] [--allow-exec | --no-allow-exec] [--allow-tool-approvals | --no-allow-tool-approvals] [--allow-dynamic-workspace | --no-allow-dynamic-workspace]"
      );
      process.exit(0);
    }
  }

  return {
    workspaceRoot: path.resolve(workspaceRoot),
    allowExec,
    allowToolApprovals,
    allowDynamicWorkspace
  };
}

export function startStdioServer(options) {
  const handler = createCrystalMcpHandler(options);
  let writeChain = Promise.resolve();

  const writeResponse = (payload, framing) => {
    const frame = encodeMcpFrame(payload, framing);
    process.stdout.write(frame);
  };

  const parser = new McpFrameParser({
    onMessage: (msg, framing) => {
      writeChain = writeChain
        .then(async () => {
          const response = await handler.handleRpcMessage(msg);
          if (response) {
            writeResponse(response, framing);
          }
        })
        .catch((err) => {
          logErr(`Unhandled dispatch error: ${err?.stack ?? err}`);
        });
    },
    onError: (errorObj, framing) => {
      writeChain = writeChain.then(() => {
        writeResponse({ jsonrpc: "2.0", id: null, error: errorObj }, framing);
      });
    }
  });

  process.stdin.on("data", (chunk) => parser.push(chunk));
  process.stdin.on("error", (err) => logErr(`stdin error: ${err.message}`));
  process.stdin.resume();

  logErr(
    `Ready (workspace=${handler.workspaceRoot}, allowExec=${options.allowExec === true}, allowToolApprovals=${options.allowToolApprovals === true}, allowDynamicWorkspace=${options.allowDynamicWorkspace === true})`
  );
  return handler;
}

const isMain =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    startStdioServer(opts);
  } catch (err) {
    logErr(`Startup failed: ${err?.message ?? err}`);
    process.exit(1);
  }
}
