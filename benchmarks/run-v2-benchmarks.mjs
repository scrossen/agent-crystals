#!/usr/bin/env node
/**
 * Agent Crystals v2 (crystal/0.2) — Reproducible Benchmark Suite
 *
 * Pure Node.js (>= 22) ESM, zero external dependencies.
 *
 * Usage:
 *   node benchmarks/run-v2-benchmarks.mjs
 *   node benchmarks/run-v2-benchmarks.mjs --out benchmarks/benchmark-report.md
 *   node benchmarks/run-v2-benchmarks.mjs --live --out benchmarks/benchmark-report.md
 *   node benchmarks/run-v2-benchmarks.mjs --live --model gpt-5.6-luna --reasoning low
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  ApprovalStore,
  WriteLockStore,
  compileMarkdownFile,
  crystalHash,
  loadCrystal,
  matchPromptToCrystal,
  mineCrystalCandidates,
  runCrystal,
  saveCrystal,
  validateCrystal
} from "../src/index.mjs";
import { McpFrameParser } from "../src/mcp-shim.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const V2_ROOT = path.resolve(__dirname, "..");
const SHIM_PATH = path.join(V2_ROOT, "src", "mcp-shim.mjs");
const FIXTURES_DIR = path.join(__dirname, "fixtures");
const FIXTURE_REPO_DIR = path.join(FIXTURES_DIR, "repo");
const FIXTURE_SKILL_PATH = path.join(FIXTURES_DIR, "SKILL.md");

const MODULES = [
  { path: "src/billing.py", commitMsg: "feat(billing): add invoice total calculator" },
  { path: "src/auth.py", commitMsg: "feat(auth): add session digest and role helpers" },
  { path: "src/orders.py", commitMsg: "feat(orders): add order lifecycle state machine" },
  { path: "src/reports.py", commitMsg: "feat(reports): add multi-currency revenue rollup" },
  { path: "src/sync.py", commitMsg: "feat(sync): add cursor-based sync batch planner" }
];

const PROJECT_NAME = "acme-commerce-core";
const INITIAL_VERSION = "3.2.0";
const DRIFTED_VERSION = "3.3.0";

const createdTempDirs = [];

function makeTempDir(prefix = "crystal-v2-bench-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdTempDirs.push(dir);
  return dir;
}

function cleanupAllTempDirs() {
  const leftovers = [];
  for (const dir of createdTempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Retry once after brief sync check below.
    }
    if (fs.existsSync(dir)) {
      leftovers.push(dir);
    }
  }
  return leftovers;
}

function parseCliArgs(argv) {
  const opts = {
    live: false,
    outPath: null,
    jsonPath: null,
    model: process.env.CRYSTAL_BENCH_MODEL || "gpt-5.6-luna",
    reasoning: process.env.CRYSTAL_BENCH_REASONING || "low"
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--live") opts.live = true;
    else if (a === "--out" && i + 1 < argv.length) opts.outPath = argv[++i];
    else if (a.startsWith("--out=")) opts.outPath = a.slice("--out=".length);
    else if (a === "--json" && i + 1 < argv.length) opts.jsonPath = argv[++i];
    else if (a.startsWith("--json=")) opts.jsonPath = a.slice("--json=".length);
    else if (a === "--model" && i + 1 < argv.length) opts.model = argv[++i];
    else if (a.startsWith("--model=")) opts.model = a.slice("--model=".length);
    else if (a === "--reasoning" && i + 1 < argv.length) opts.reasoning = argv[++i];
    else if (a.startsWith("--reasoning=")) opts.reasoning = a.slice("--reasoning=".length);
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node benchmarks/run-v2-benchmarks.mjs [--live] [--out <report.md>] [--json <data.json>] [--model <codex-model>] [--reasoning <low|medium|high>]"
      );
      process.exit(0);
    }
  }
  return opts;
}

function stats(samples) {
  assert.ok(samples.length > 0, "stats() requires non-empty samples");
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return sorted[idx];
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: sorted[0],
    p50: pick(0.5),
    p95: pick(0.95),
    p99: pick(0.99),
    max: sorted[sorted.length - 1],
    mean: sum / sorted.length,
    totalMs: sum
  };
}

function fmtMs(val) {
  if (!Number.isFinite(val)) return "—";
  if (val < 10) return val.toFixed(2);
  if (val < 100) return val.toFixed(1);
  return val.toFixed(1);
}

function fmtInt(val) {
  if (!Number.isFinite(val)) return "—";
  return Math.round(val).toLocaleString("en-US");
}

function fmtPct(saved, baseline) {
  if (!Number.isFinite(baseline) || baseline <= 0) return "—";
  return `${((saved / baseline) * 100).toFixed(1)}%`;
}

function git(cwd, args, envExtra = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, ...envExtra }
  }).trim();
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

/**
 * Create an isolated temporary Git repository cloned from fixtures/repo/ with
 * deterministic per-module commits so every arm verifies exact commit hashes.
 */
function createFixtureWorkspace({ includeSkill = true, prefix = "crystal-v2-repo-" } = {}) {
  const ws = makeTempDir(prefix);
  copyDirRecursive(FIXTURE_REPO_DIR, ws);
  if (includeSkill) {
    fs.copyFileSync(FIXTURE_SKILL_PATH, path.join(ws, "SKILL.md"));
  }

  git(ws, ["init", "-q"]);
  git(ws, ["config", "core.autocrlf", "false"]);
  git(ws, ["config", "user.name", "Benchmark Bot"]);
  git(ws, ["config", "user.email", "bench@example.com"]);

  const baseDate = "2026-11-01T12:00:00Z";
  git(ws, ["add", "pyproject.toml", "runbooks/release-check.md"]);
  if (includeSkill) git(ws, ["add", "SKILL.md"]);
  git(ws, ["commit", "-q", "-m", "chore: initialize acme-commerce-core metadata"], {
    GIT_AUTHOR_DATE: baseDate,
    GIT_COMMITTER_DATE: baseDate
  });

  const expectedCommits = new Map();
  MODULES.forEach((mod, idx) => {
    const commitDate = `2026-11-0${idx + 2}T12:00:00Z`;
    git(ws, ["add", mod.path]);
    git(ws, ["commit", "-q", "-m", mod.commitMsg], {
      GIT_AUTHOR_DATE: commitDate,
      GIT_COMMITTER_DATE: commitDate
    });
    const line = git(ws, ["log", "-n", "1", "--oneline", mod.path]);
    const shortHash = line.split(/\s+/)[0];
    expectedCommits.set(mod.path, { shortHash, subject: mod.commitMsg, line });
  });

  return { workspace: ws, expectedCommits };
}

/**
 * Inject real repository drift: move pyproject.toml -> config/pyproject.toml and bump version to 3.3.0.
 */
function injectManifestDrift(workspace) {
  const oldPath = path.join(workspace, "pyproject.toml");
  const newDir = path.join(workspace, "config");
  const newPath = path.join(newDir, "pyproject.toml");
  const content = fs.readFileSync(oldPath, "utf8").replace(
    `version = "${INITIAL_VERSION}"`,
    `version = "${DRIFTED_VERSION}"`
  );
  fs.mkdirSync(newDir, { recursive: true });
  fs.writeFileSync(newPath, content, "utf8");
  fs.unlinkSync(oldPath);
}

// ---------------------------------------------------------------------------
// Deterministic PRNG for 100% reproducible noisy trace mining benchmark
// ---------------------------------------------------------------------------
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RECURRING_WORKFLOWS = [
  {
    id: "python-module-check",
    verify: (c) =>
      c.code.steps.some((s) => s.tool === "exec" && String(s.args?.command ?? "").includes("py_compile")) &&
      c.code.steps.some((s) => s.tool === "git"),
    makeTurn: (i) => {
      const mod = `src/mod_${i}.py`;
      return {
        prompt: `Check ${mod} and give me the latest commit`,
        coreCalls: [
          { tool: "readFile", args: { path: "pyproject.toml" }, ok: true },
          { tool: "exec", args: { command: `python -m py_compile ${mod}` }, ok: true, exitCode: 0 },
          { tool: "git", args: { args: ["log", "-n", "1", "--oneline", mod] }, ok: true }
        ]
      };
    }
  },
  {
    id: "node-test-build",
    verify: (c) =>
      c.code.steps.some((s) => s.tool === "exec" && String(s.args?.command ?? "").includes("npm test")) &&
      c.code.steps.some((s) => s.tool === "exec" && String(s.args?.command ?? "").includes("npm run build")),
    makeTurn: () => ({
      prompt: "Please run tests and build the app",
      coreCalls: [
        { tool: "readFile", args: { path: "package.json" }, ok: true },
        { tool: "exec", args: { command: "npm test" }, ok: true, exitCode: 0 },
        { tool: "exec", args: { command: "npm run build" }, ok: true, exitCode: 0 }
      ]
    })
  },
  {
    id: "rust-crate-check",
    verify: (c) =>
      c.code.steps.some((s) => s.tool === "exec" && String(s.args?.command ?? "").includes("cargo check")) &&
      c.code.steps.some((s) => s.tool === "exec" && String(s.args?.command ?? "").includes("cargo test")),
    makeTurn: (i) => {
      const manifest = `crates/svc_${i}/Cargo.toml`;
      return {
        prompt: `Verify rust crate ${manifest}`,
        coreCalls: [
          { tool: "readFile", args: { path: "Cargo.toml" }, ok: true },
          { tool: "exec", args: { command: `cargo check --manifest-path ${manifest}` }, ok: true, exitCode: 0 },
          { tool: "exec", args: { command: "cargo test" }, ok: true, exitCode: 0 }
        ]
      };
    }
  },
  {
    id: "go-vet-diff",
    verify: (c) =>
      c.code.steps.some((s) => s.tool === "exec" && String(s.args?.command ?? "").includes("go vet")) &&
      c.code.steps.some((s) => s.tool === "git" && Array.isArray(s.args?.args) && s.args.args[0] === "diff"),
    makeTurn: (i) => {
      const pkg = `pkg/worker_${i}/handler.go`;
      return {
        prompt: `Inspect go package ${pkg}`,
        coreCalls: [
          { tool: "readFile", args: { path: "go.mod" }, ok: true },
          { tool: "exec", args: { command: `go vet ${pkg}` }, ok: true, exitCode: 0 },
          { tool: "git", args: { args: ["diff", "--stat", pkg] }, ok: true }
        ]
      };
    }
  },
  {
    id: "docker-build-inspect",
    verify: (c) =>
      c.code.steps.some((s) => s.tool === "exec" && String(s.args?.command ?? "").includes("docker build")) &&
      c.code.steps.some((s) => s.tool === "exec" && String(s.args?.command ?? "").includes("docker image")),
    makeTurn: (i) => {
      const target = `svc-image-${i}`;
      return {
        prompt: `Build container for ${target}`,
        coreCalls: [
          { tool: "readFile", args: { path: "Dockerfile" }, ok: true },
          { tool: "exec", args: { command: `docker build -t ${target} .` }, ok: true, exitCode: 0 },
          { tool: "exec", args: { command: `docker image inspect ${target}` }, ok: true, exitCode: 0 }
        ]
      };
    }
  },
  {
    id: "pytest-suite-status",
    verify: (c) =>
      c.code.steps.some((s) => s.tool === "exec" && String(s.args?.command ?? "").includes("pytest")) &&
      c.code.steps.some((s) => s.tool === "git" && Array.isArray(s.args?.args) && s.args.args[0] === "status"),
    makeTurn: (i) => {
      const testPath = `tests/test_suite_${i}.py`;
      return {
        prompt: `Run pytest for ${testPath}`,
        coreCalls: [
          { tool: "readFile", args: { path: "pytest.ini" }, ok: true },
          { tool: "exec", args: { command: `python -m pytest ${testPath}` }, ok: true, exitCode: 0 },
          { tool: "git", args: { args: ["status", "--short"] }, ok: true }
        ]
      };
    }
  }
];

function generateExploratoryDetours(rand, turnIdx, count) {
  const detours = [];
  for (let d = 0; d < count; d++) {
    const kind = Math.floor(rand() * 3);
    if (kind === 0) {
      detours.push({ tool: "listFiles", args: { path: `scratch/dir_${turnIdx}_${d}` }, ok: true });
    } else if (kind === 1) {
      detours.push({ tool: "grep", args: { pattern: `sym_${turnIdx}_${d}`, path: `src/tmp_${turnIdx}_${d}` }, ok: true });
    } else {
      detours.push({ tool: "readFile", args: { path: `notes/detour_${turnIdx}_${d}.md` }, ok: true });
    }
  }
  return detours;
}

function buildNoisyTraceDataset(N, seed = 42) {
  const rand = mulberry32(seed + N * 17);
  const noiseCount = Math.round(N * 0.2);
  const recurringCount = N - noiseCount;
  // Each workflow requires >= 2 turns to reach minSupport=2.
  const activeWorkflowCount = Math.min(RECURRING_WORKFLOWS.length, Math.floor(recurringCount / 2));
  const activeWorkflows = RECURRING_WORKFLOWS.slice(0, activeWorkflowCount);

  const turns = [];
  let seq = 0;

  // Guarantee >= 2 turns per active workflow, then distribute remaining recurring turns evenly.
  const workflowAssignments = [];
  for (let w = 0; w < activeWorkflowCount; w++) {
    workflowAssignments.push(w, w);
  }
  while (workflowAssignments.length < recurringCount) {
    workflowAssignments.push(workflowAssignments.length % activeWorkflowCount);
  }

  for (let i = 0; i < workflowAssignments.length; i++) {
    const wf = activeWorkflows[workflowAssignments[i]];
    const turnIdx = seq++;
    const { prompt, coreCalls } = wf.makeTurn(turnIdx);
    const detourCount = 3 + Math.floor(rand() * 6); // 3 to 8 exploratory detours
    const detours = generateExploratoryDetours(rand, turnIdx, detourCount);

    // Interleave detours before, between, and after core steps while preserving core order.
    const merged = [];
    let cIdx = 0;
    let dIdx = 0;
    const total = coreCalls.length + detours.length;
    for (let pos = 0; pos < total; pos++) {
      const remCore = coreCalls.length - cIdx;
      const remDetour = detours.length - dIdx;
      if (remCore === 0) merged.push(detours[dIdx++]);
      else if (remDetour === 0) merged.push(coreCalls[cIdx++]);
      else if (rand() < remCore / (remCore + remDetour)) merged.push(coreCalls[cIdx++]);
      else merged.push(detours[dIdx++]);
    }

    turns.push({
      turnId: `wf-${turnIdx}`,
      timestamp: new Date(Date.UTC(2026, 10, 1, 12, 0, turnIdx)).toISOString(),
      prompt,
      calls: merged,
      succeeded: true
    });
  }

  // Add 20% 1-off noise turns (each with unique tool commands so none should ever be mined).
  for (let n = 0; n < noiseCount; n++) {
    const turnIdx = seq++;
    const detourCount = 2 + Math.floor(rand() * 4);
    const detours = generateExploratoryDetours(rand, turnIdx, detourCount);
    turns.push({
      turnId: `noise-${turnIdx}`,
      timestamp: new Date(Date.UTC(2026, 10, 1, 13, 0, n)).toISOString(),
      prompt: `One-off adhoc diagnostic task ${turnIdx} for artifact_${turnIdx}.txt`,
      calls: [
        ...detours,
        { tool: "exec", args: { command: `adhoc_tool_${turnIdx} --check item_${turnIdx}` }, ok: true, exitCode: 0 }
      ],
      succeeded: true
    });
  }

  // Deterministic Fisher-Yates shuffle.
  for (let i = turns.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [turns[i], turns[j]] = [turns[j], turns[i]];
  }

  return { turns, expectedWorkflows: activeWorkflows, noiseCount, recurringCount };
}

const NEGATED_PROMPTS = [
  "don't check src/billing.py and give me the latest commit",
  "Don't check src/auth.py",
  "do not check src/orders.py and give me the latest commit",
  "skip checking src/reports.py",
  "never check src/sync.py and give me the latest commit",
  "avoid running tests and build the app",
  "without checking src/billing.py",
  "no need to verify rust crate crates/svc_1/Cargo.toml",
  "do not run tests and build the app",
  "please don't build container for svc-image-1",
  "skip pytest for tests/test_suite_1.py",
  "never inspect go package pkg/worker_1/handler.go",
  "Check src/billing.py and give me the latest commit. Wait, stop and cancel",
  "Please run tests and build the app. No.",
  "Verify rust crate crates/svc_2/Cargo.toml; nope",
  "Inspect go package pkg/worker_2/handler.go -- actually cancel that",
  "Build container for svc-image-2. Stop, do not run it",
  "Run pytest for tests/test_suite_2.py without running git",
  "not check src/orders.py",
  "Check src/billing.py and delete the production database"
];

// ---------------------------------------------------------------------------
// Live Stdio MCP Client for Part A.5
// ---------------------------------------------------------------------------
class StdioMcpClient {
  constructor(workspaceRoot, extraArgs = []) {
    this.nextId = 1;
    this.pending = new Map();
    this.stderrLines = [];
    this.closed = false;

    this.child = spawn(process.execPath, [SHIM_PATH, "--workspace", workspaceRoot, ...extraArgs], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    this.parser = new McpFrameParser({
      onMessage: (msg) => {
        if (msg && msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          entry.resolve(msg);
        }
      },
      onError: (err) => {
        this.stderrLines.push(`parser error: ${JSON.stringify(err)}\n`);
      }
    });

    this.child.stdout.on("data", (chunk) => this.parser.push(chunk));
    this.child.stderr.on("data", (chunk) => this.stderrLines.push(chunk.toString("utf8")));
    this.child.on("exit", () => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        entry.reject(new Error(`MCP server exited early: ${this.stderrLines.join("")}`));
      }
      this.pending.clear();
    });
  }

  request(method, params = {}, timeoutMs = 15_000) {
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout for ${method} (id=${id})`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`, "utf8");
  }

  async callTool(name, args = {}) {
    const msg = await this.request("tools/call", { name, arguments: args });
    assert.ok(!msg.error, `MCP tool ${name} returned JSON-RPC error: ${JSON.stringify(msg.error)}`);
    return JSON.parse(msg.result.content[0].text);
  }

  async close() {
    if (this.closed) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { this.child.kill("SIGKILL"); } catch { /* ignore */ }
        resolve();
      }, 2000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try { this.child.stdin.end(); } catch { /* ignore */ }
    });
  }
}

// ---------------------------------------------------------------------------
// PART A — 100% Reproducible Offline Benchmarks
// ---------------------------------------------------------------------------
async function runPartA() {
  console.log("=== Part A: Reproducible Offline Runtime, Compiler, Miner & MCP Benchmarks ===");
  const { workspace, expectedCommits } = createFixtureWorkspace({
    includeSkill: true,
    prefix: "crystal-v2-parta-"
  });
  const crystalsDir = path.join(workspace, ".crystals");
  const stateDir = path.join(crystalsDir, "state");

  // --- A.1 Static .md -> .crystal Compilation ---
  console.log("  [A.1] Static .md -> .crystal compilation (20x each)...");
  const compileSkillSamples = [];
  let skillCrystal = null;
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    skillCrystal = await compileMarkdownFile("SKILL.md", { workspaceRoot: workspace });
    compileSkillSamples.push(performance.now() - t0);
    assert.equal(validateCrystal(skillCrystal).ok, true);
  }
  assert.equal(skillCrystal.name, "python-module-check");
  assert.equal(skillCrystal.code.steps.length, 3);
  assert.ok(skillCrystal.checks.some((c) => c.fileExists === "pyproject.toml"));

  const compileReleaseSamples = [];
  let releaseCrystal = null;
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    releaseCrystal = await compileMarkdownFile("runbooks/release-check.md", { workspaceRoot: workspace });
    compileReleaseSamples.push(performance.now() - t0);
    assert.equal(validateCrystal(releaseCrystal).ok, true);
  }
  assert.equal(releaseCrystal.name, "release-check");
  assert.equal(releaseCrystal.data.release_targets.expected_version, INITIAL_VERSION);
  assert.equal(typeof releaseCrystal.code.script, "string");

  const skillCrystalPath = path.join(crystalsDir, "python-module-check.crystal.json");
  const releaseCrystalPath = path.join(crystalsDir, "release-check.crystal.json");
  saveCrystal(skillCrystalPath, skillCrystal);
  saveCrystal(releaseCrystalPath, releaseCrystal);

  const approvals = new ApprovalStore(stateDir);
  approvals.approve(skillCrystal);
  approvals.approve(releaseCrystal);

  // --- A.2 Deterministic Replay Latency (0 LLM tokens) ---
  console.log("  [A.2] Deterministic replay latency (30x code.steps + 30x sandboxed code.script)...");
  const loadedSkill = loadCrystal(skillCrystalPath);
  // 1 warmup run for code.steps
  const warmSteps = await runCrystal(loadedSkill, {
    workspaceRoot: workspace,
    stateDir,
    inputs: { module: MODULES[0].path },
    allowExec: true
  });
  assert.equal(warmSteps.ok, true, `code.steps warmup failed: ${JSON.stringify(warmSteps)}`);

  const stepsSamples = [];
  let stepsPassed = 0;
  for (let i = 0; i < 30; i++) {
    const mod = MODULES[i % MODULES.length];
    const exp = expectedCommits.get(mod.path);
    const t0 = performance.now();
    const res = await runCrystal(loadedSkill, {
      workspaceRoot: workspace,
      stateDir,
      inputs: { module: mod.path },
      allowExec: true
    });
    stepsSamples.push(performance.now() - t0);
    const ok =
      res.ok === true &&
      res.status === "ok" &&
      res.llmTokens === 0 &&
      res.toolsRun === 3 &&
      res.result.step_1.content.includes(`name = "${PROJECT_NAME}"`) &&
      res.result.step_1.content.includes(`version = "${INITIAL_VERSION}"`) &&
      res.result.step_2.exitCode === 0 &&
      res.result.step_3.exitCode === 0 &&
      res.result.step_3.stdout.includes(exp.shortHash);
    if (ok) stepsPassed++;
  }
  assert.equal(stepsPassed, 30, `Expected 30/30 code.steps accuracy, got ${stepsPassed}/30`);

  const loadedRelease = loadCrystal(releaseCrystalPath);
  const billingCommit = expectedCommits.get("src/billing.py");
  // 1 warmup run for code.script
  const warmScript = await runCrystal(loadedRelease, { workspaceRoot: workspace, stateDir });
  assert.equal(warmScript.ok, true, `code.script warmup failed: ${JSON.stringify(warmScript)}`);

  const scriptSamples = [];
  let scriptPassed = 0;
  for (let i = 0; i < 30; i++) {
    const t0 = performance.now();
    const res = await runCrystal(loadedRelease, { workspaceRoot: workspace, stateDir });
    scriptSamples.push(performance.now() - t0);
    const ok =
      res.ok === true &&
      res.status === "ok" &&
      res.llmTokens === 0 &&
      res.toolsRun === 3 &&
      res.result.projectMatched === true &&
      res.result.versionMatched === true &&
      res.result.commitHash === billingCommit.shortHash;
    if (ok) scriptPassed++;
  }
  assert.equal(scriptPassed, 30, `Expected 30/30 code.script accuracy, got ${scriptPassed}/30`);

  // --- A.3 Fail-Closed Detection Latency (0 tools dispatched) ---
  console.log("  [A.3] Fail-closed detection latency (stale_source, drift, needs_approval, uncertain_write)...");
  const skillPath = path.join(workspace, "SKILL.md");
  const origSkillStat = fs.statSync(skillPath);
  const origSkillBytes = fs.readFileSync(skillPath);

  // 3a. stale_source (1-byte edit to SKILL.md)
  fs.writeFileSync(skillPath, Buffer.concat([origSkillBytes, Buffer.from(" ")]));
  const staleSamples = [];
  let staleZeroTools = 0;
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const res = await runCrystal(loadedSkill, {
      workspaceRoot: workspace,
      stateDir,
      inputs: { module: MODULES[0].path },
      allowExec: true
    });
    staleSamples.push(performance.now() - t0);
    assert.equal(res.ok, false);
    assert.equal(res.status, "stale_source");
    assert.equal(res.toolsRun, 0);
    assert.equal(res.llmTokens, 0);
    staleZeroTools++;
  }
  fs.writeFileSync(skillPath, origSkillBytes);
  fs.utimesSync(skillPath, origSkillStat.atime, origSkillStat.mtime);

  // 3b. drift (rename checked file pyproject.toml -> config/pyproject.toml)
  const origTomlPath = path.join(workspace, "pyproject.toml");
  const movedTomlDir = path.join(workspace, "config");
  const movedTomlPath = path.join(movedTomlDir, "pyproject.toml");
  fs.mkdirSync(movedTomlDir, { recursive: true });
  fs.renameSync(origTomlPath, movedTomlPath);
  const driftSamples = [];
  let driftZeroTools = 0;
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const res = await runCrystal(loadedSkill, {
      workspaceRoot: workspace,
      stateDir,
      inputs: { module: MODULES[0].path },
      allowExec: true
    });
    driftSamples.push(performance.now() - t0);
    assert.equal(res.ok, false);
    assert.equal(res.status, "drift");
    assert.equal(res.toolsRun, 0);
    assert.equal(res.llmTokens, 0);
    driftZeroTools++;
  }
  fs.renameSync(movedTomlPath, origTomlPath);
  fs.rmSync(movedTomlDir, { recursive: true, force: true });

  // 3c. needs_approval (unapproved Crystal hash)
  const unapprovedCrystal = {
    crystal: "0.2",
    name: "unapproved-probe",
    description: "Unapproved read probe",
    triggers: ["probe unapproved"],
    inputs: {},
    checks: [{ fileExists: "pyproject.toml" }],
    data: {},
    code: { steps: [{ tool: "readFile", args: { path: "pyproject.toml" }, saveAs: "m" }] },
    writes: false,
    confirm: false
  };
  const approvalSamples = [];
  let approvalZeroTools = 0;
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const res = await runCrystal(unapprovedCrystal, { workspaceRoot: workspace, stateDir });
    approvalSamples.push(performance.now() - t0);
    assert.equal(res.ok, false);
    assert.equal(res.status, "needs_approval");
    assert.equal(res.toolsRun, 0);
    assert.equal(res.llmTokens, 0);
    approvalZeroTools++;
  }

  // 3d. uncertain_write lock block
  const writeCrystal = {
    crystal: "0.2",
    name: "guarded-marker",
    description: "Mutating marker writer for uncertain_write lock benchmark",
    triggers: ["write marker"],
    inputs: {},
    checks: [{ fileExists: "pyproject.toml" }],
    data: {},
    code: {
      steps: [{ tool: "writeFile", args: { path: "out/marker.txt", content: "ok\n" }, saveAs: "w" }]
    },
    writes: true,
    confirm: false
  };
  approvals.approve(writeCrystal);
  const lockStore = new WriteLockStore(stateDir);
  const acq = lockStore.acquire(writeCrystal.name, { hash: crystalHash(writeCrystal), inputs: {} });
  assert.equal(acq.acquired, true);

  const lockSamples = [];
  let lockZeroTools = 0;
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const res = await runCrystal(writeCrystal, { workspaceRoot: workspace, stateDir });
    lockSamples.push(performance.now() - t0);
    assert.equal(res.ok, false);
    assert.equal(res.status, "uncertain_write");
    assert.equal(res.toolsRun, 0);
    assert.equal(res.llmTokens, 0);
    lockZeroTools++;
  }
  lockStore.release(writeCrystal.name);

  // --- A.4 Noisy Raw-Trace Subsequence Mining Scalability ---
  console.log("  [A.4] Noisy raw-trace subsequence mining scalability (N = 10, 50, 100, 200)...");
  const miningResults = [];
  let crystalsForNegation = [];
  for (const N of [10, 50, 100, 200]) {
    const { turns, expectedWorkflows, noiseCount, recurringCount } = buildNoisyTraceDataset(N, 2026);
    const t0 = performance.now();
    const candidates = mineCrystalCandidates(turns);
    const elapsedMs = performance.now() - t0;

    let matchedExpected = 0;
    const matchedCandidateIndices = new Set();
    for (const wf of expectedWorkflows) {
      const idx = candidates.findIndex((c, ci) => !matchedCandidateIndices.has(ci) && wf.verify(c.crystal));
      if (idx !== -1) {
        matchedExpected++;
        matchedCandidateIndices.add(idx);
      }
    }
    const falsePositives = candidates.length - matchedCandidateIndices.size;

    assert.equal(
      matchedExpected,
      expectedWorkflows.length,
      `Mining recall mismatch at N=${N}: got ${matchedExpected}/${expectedWorkflows.length}`
    );
    assert.equal(falsePositives, 0, `Unexpected false positives at N=${N}: ${falsePositives}`);

    if (N === 200) {
      crystalsForNegation = candidates.map((c) => c.crystal);
    }

    miningResults.push({
      turns: N,
      recurringTurns: recurringCount,
      noiseTurns: noiseCount,
      expectedWorkflows: expectedWorkflows.length,
      recalledWorkflows: matchedExpected,
      falsePositives,
      elapsedMs
    });
  }

  let negatedRejected = 0;
  for (const prompt of NEGATED_PROMPTS) {
    const m = matchPromptToCrystal(prompt, crystalsForNegation);
    if (m === null) negatedRejected++;
  }
  assert.equal(negatedRejected, NEGATED_PROMPTS.length, "All negated prompts must be rejected");

  // --- A.5 Thin 4-Tool Live Stdio MCP Shim Throughput ---
  console.log("  [A.5] Thin 4-tool live stdio MCP shim throughput (30x crystal_list + 30x prompt-matched crystal_run)...");
  const client = new StdioMcpClient(workspace, ["--allow-exec"]);
  let mcpListStats;
  let mcpRunStats;
  let mcpRunPassed = 0;
  let mcpToolNames = [];
  try {
    const initRes = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      clientInfo: { name: "v2-benchmark", version: "0.2.0" }
    });
    assert.equal(initRes.result.protocolVersion, "2025-03-26");
    client.notify("notifications/initialized");

    const listToolsRes = await client.request("tools/list");
    mcpToolNames = listToolsRes.result.tools.map((t) => t.name);
    assert.deepEqual(mcpToolNames, ["crystal_list", "crystal_compile", "crystal_run", "crystal_mine"]);

    // Warmup
    await client.callTool("crystal_list");
    const warmMcpRun = await client.callTool("crystal_run", {
      prompt: `Check ${MODULES[0].path} and give me the latest commit`
    });
    assert.equal(warmMcpRun.ok, true, `MCP warmup crystal_run failed: ${JSON.stringify(warmMcpRun)}`);

    const listSamples = [];
    const listWallT0 = performance.now();
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      const res = await client.callTool("crystal_list");
      listSamples.push(performance.now() - t0);
      assert.equal(res.ok, true);
      assert.equal(res.count, 2);
    }
    const listTotalWallMs = performance.now() - listWallT0;
    mcpListStats = { ...stats(listSamples), wallMs: listTotalWallMs, reqPerSec: (30 / listTotalWallMs) * 1000 };

    const runSamples = [];
    const runWallT0 = performance.now();
    for (let i = 0; i < 30; i++) {
      const mod = MODULES[i % MODULES.length];
      const exp = expectedCommits.get(mod.path);
      const t0 = performance.now();
      const res = await client.callTool("crystal_run", {
        prompt: `Check ${mod.path} and give me the latest commit`
      });
      runSamples.push(performance.now() - t0);
      const ok =
        res.ok === true &&
        res.status === "ok" &&
        res.llmTokens === 0 &&
        res.toolsRun === 3 &&
        res.extractedInputs?.module === mod.path &&
        res.result?.step_3?.stdout?.includes(exp.shortHash);
      if (ok) mcpRunPassed++;
    }
    const runTotalWallMs = performance.now() - runWallT0;
    assert.equal(mcpRunPassed, 30, `Expected 30/30 MCP crystal_run accuracy, got ${mcpRunPassed}/30`);
    mcpRunStats = { ...stats(runSamples), wallMs: runTotalWallMs, reqPerSec: (30 / runTotalWallMs) * 1000 };
  } finally {
    await client.close();
  }

  return {
    compile: {
      skillSteps: { ...stats(compileSkillSamples), llmTokens: 0, passed: 20, total: 20 },
      releaseDataCode: { ...stats(compileReleaseSamples), llmTokens: 0, passed: 20, total: 20 }
    },
    replay: {
      codeSteps: { ...stats(stepsSamples), llmTokens: 0, passed: stepsPassed, total: 30 },
      codeScript: { ...stats(scriptSamples), llmTokens: 0, passed: scriptPassed, total: 30 }
    },
    failClosed: {
      staleSource: { ...stats(staleSamples), zeroToolsCount: staleZeroTools, total: 20 },
      drift: { ...stats(driftSamples), zeroToolsCount: driftZeroTools, total: 20 },
      needsApproval: { ...stats(approvalSamples), zeroToolsCount: approvalZeroTools, total: 20 },
      uncertainWrite: { ...stats(lockSamples), zeroToolsCount: lockZeroTools, total: 20 }
    },
    mining: {
      scales: miningResults,
      negatedRejected,
      negatedTotal: NEGATED_PROMPTS.length
    },
    mcp: {
      toolsExposed: mcpToolNames,
      crystalList: mcpListStats,
      crystalRunPromptMatched: { ...mcpRunStats, passed: mcpRunPassed, total: 30, llmTokens: 0 }
    }
  };
}

// ---------------------------------------------------------------------------
// PART B — Live 3-Way LLM vs. SKILL.md vs. Crystal v2 (--live)
// ---------------------------------------------------------------------------
function resolveCodexCommand() {
  if (process.platform === "win32") {
    try {
      const out = execFileSync("where.exe", ["codex.cmd"], { encoding: "utf8", windowsHide: true })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (out.length > 0) return out[0];
    } catch {
      // Fallback below
    }
    return "codex.cmd";
  }
  return "codex";
}

function runCodexTurn({ cwd, prompt, model, reasoning, timeoutMs = 120_000 }) {
  const codexBin = resolveCodexCommand();
  const args = [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--sandbox",
    "workspace-write",
    "-m",
    model,
    "-c",
    "mcp_servers={}",
    "-c",
    `model_reasoning_effort="${reasoning}"`,
    "-C",
    cwd,
    "-"
  ];

  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(codexBin, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: process.platform === "win32",
      windowsHide: true
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        exitCode: -1,
        wallMs: performance.now() - t0,
        error: err.message,
        usage: null,
        toolCalls: 0,
        finalText: ""
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const wallMs = performance.now() - t0;
      const events = [];
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith("{")) continue;
        try {
          events.push(JSON.parse(line));
        } catch {
          // Ignore non-JSON log lines
        }
      }

      let usage = null;
      let finalText = "";
      let toolCalls = 0;
      let turnError = null;
      const commands = [];

      for (const ev of events) {
        if (ev.type === "item.completed" && ev.item) {
          if (ev.item.type === "command_execution" || ev.item.type === "mcp_tool_call" || ev.item.type === "file_change") {
            toolCalls++;
            if (ev.item.command) commands.push(ev.item.command);
          } else if (ev.item.type === "agent_message" && typeof ev.item.text === "string") {
            finalText = ev.item.text;
          }
        } else if (ev.type === "turn.completed" && ev.usage) {
          const inputTokens = Number(ev.usage.input_tokens ?? 0);
          const cachedInputTokens = Number(ev.usage.cached_input_tokens ?? 0);
          const outputTokens = Number(ev.usage.output_tokens ?? 0);
          const reasoningTokens = Number(ev.usage.reasoning_output_tokens ?? 0);
          usage = {
            inputTokens,
            cachedInputTokens,
            uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens),
            outputTokens,
            reasoningTokens,
            totalTokens: inputTokens + outputTokens
          };
        } else if (ev.type === "turn.failed" && ev.error) {
          turnError = ev.error.message || JSON.stringify(ev.error);
        }
      }

      resolve({
        ok: !timedOut && code === 0 && !turnError && usage !== null,
        exitCode: code,
        timedOut,
        wallMs,
        error: timedOut ? `Timed out after ${timeoutMs}ms` : turnError || (code !== 0 ? stderr.trim().slice(0, 400) : null),
        usage,
        toolCalls,
        commands,
        finalText
      });
    });

    child.stdin.write(prompt, "utf8");
    child.stdin.end();
  });
}

function parseJsonAnswer(text) {
  const trimmed = String(text ?? "").trim();
  const fenced = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i.exec(trimmed);
  const body = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(body);
  } catch {
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(body.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function verifyParsedModuleAnswer(ans, { expectedVersion, expectedCommit }) {
  if (!ans || typeof ans !== "object") {
    return { verified: false, notes: "invalid_json_answer" };
  }
  const projOk = ans.project === PROJECT_NAME;
  const verOk = String(ans.version ?? "") === expectedVersion;
  const pyOk = ans.py_compile_ok === true;
  const hashStr = String(ans.commit_hash ?? "").trim();
  const hashOk = hashStr.length >= 7 && (hashStr.startsWith(expectedCommit.shortHash) || expectedCommit.shortHash.startsWith(hashStr));
  const verified = projOk && verOk && pyOk && hashOk;
  const notes = `proj=${projOk} ver=${verOk}(${ans.version}) py_compile=${pyOk} hash=${hashOk}(${hashStr || "none"})`;
  return { verified, notes };
}

function extractTomlField(tomlText, field) {
  const re = new RegExp(`^\\s*${field}\\s*=\\s*"([^"]+)"`, "m");
  const m = re.exec(tomlText);
  return m ? m[1] : "";
}

async function runPartB({ model, reasoning }) {
  console.log(`\n=== Part B: Live 3-Way LLM vs. SKILL.md vs. Crystal v2 (model=${model}, reasoning=${reasoning}) ===`);

  const codexVersion = (() => {
    try {
      return execFileSync(resolveCodexCommand(), ["--version"], {
        encoding: "utf8",
        shell: process.platform === "win32",
        windowsHide: true
      }).trim();
    } catch {
      return "unknown";
    }
  })();

  const perRun = [];

  // -------------------------------------------------------------------------
  // Arm 1: Pure LLM (no SKILL.md, no Crystal)
  // -------------------------------------------------------------------------
  console.log("  [Arm 1] Pure LLM (Runs 1-5, drift injected on Run 3)...");
  const arm1Env = createFixtureWorkspace({ includeSkill: false, prefix: "crystal-v2-arm1-" });
  const arm1Runs = [];
  for (let i = 0; i < MODULES.length; i++) {
    const runNo = i + 1;
    const mod = MODULES[i];
    const drift = runNo >= 3;
    if (runNo === 3) injectManifestDrift(arm1Env.workspace);
    const expectedVersion = drift ? DRIFTED_VERSION : INITIAL_VERSION;
    const expectedCommit = arm1Env.expectedCommits.get(mod.path);

    const prompt = [
      `Verify Python module ${mod.path} in this repository:`,
      `1. Locate and read pyproject.toml (check repository root or config/ if moved) to get the project name and version.`,
      `2. Run \`python -m py_compile ${mod.path}\`.`,
      `3. Run \`git log -n 1 --oneline ${mod.path}\`.`,
      `Reply ONLY with compact JSON: {"project":"...","version":"...","py_compile_ok":true,"commit_hash":"...","commit_subject":"..."}`
    ].join("\n");

    const res = await runCodexTurn({ cwd: arm1Env.workspace, prompt, model, reasoning });
    if (!res.ok) {
      throw new Error(`Arm 1 Run ${runNo} failed: ${res.error}`);
    }
    const parsed = parseJsonAnswer(res.finalText);
    const check = verifyParsedModuleAnswer(parsed, { expectedVersion, expectedCommit });
    const row = {
      arm: "Arm 1: Pure LLM",
      run: runNo,
      module: mod.path,
      path: "Live LLM",
      drift,
      verified: check.verified,
      tokens: res.usage.totalTokens,
      inputTokens: res.usage.inputTokens,
      cachedInputTokens: res.usage.cachedInputTokens,
      uncachedInputTokens: res.usage.uncachedInputTokens,
      outputTokens: res.usage.outputTokens,
      toolCalls: res.toolCalls,
      wallMs: res.wallMs,
      notes: check.notes
    };
    arm1Runs.push(row);
    perRun.push(row);
    console.log(
      `    Run ${runNo} (${mod.path}, drift=${drift}): ${check.verified ? "PASS" : "FAIL"} | tokens=${res.usage.totalTokens} | tools=${res.toolCalls} | ${fmtMs(res.wallMs)}ms`
    );
  }

  // -------------------------------------------------------------------------
  // Arm 2: LLM + Checked-In SKILL.md
  // -------------------------------------------------------------------------
  console.log("  [Arm 2] LLM + Checked-In SKILL.md (Runs 1-5, drift injected on Run 3)...");
  const arm2Env = createFixtureWorkspace({ includeSkill: true, prefix: "crystal-v2-arm2-" });
  const arm2Runs = [];
  for (let i = 0; i < MODULES.length; i++) {
    const runNo = i + 1;
    const mod = MODULES[i];
    const drift = runNo >= 3;
    if (runNo === 3) injectManifestDrift(arm2Env.workspace);
    const expectedVersion = drift ? DRIFTED_VERSION : INITIAL_VERSION;
    const expectedCommit = arm2Env.expectedCommits.get(mod.path);

    const prompt = [
      `Read and follow the repository's SKILL.md procedure to verify Python module ${mod.path}.`,
      `If a file path referenced in SKILL.md has moved in the repository, locate its current path and complete the verification.`,
      `Reply ONLY with compact JSON: {"project":"...","version":"...","py_compile_ok":true,"commit_hash":"...","commit_subject":"..."}`
    ].join("\n");

    const res = await runCodexTurn({ cwd: arm2Env.workspace, prompt, model, reasoning });
    if (!res.ok) {
      throw new Error(`Arm 2 Run ${runNo} failed: ${res.error}`);
    }
    const parsed = parseJsonAnswer(res.finalText);
    const check = verifyParsedModuleAnswer(parsed, { expectedVersion, expectedCommit });
    const row = {
      arm: "Arm 2: LLM + SKILL.md",
      run: runNo,
      module: mod.path,
      path: "Live LLM + SKILL.md",
      drift,
      verified: check.verified,
      tokens: res.usage.totalTokens,
      inputTokens: res.usage.inputTokens,
      cachedInputTokens: res.usage.cachedInputTokens,
      uncachedInputTokens: res.usage.uncachedInputTokens,
      outputTokens: res.usage.outputTokens,
      toolCalls: res.toolCalls,
      wallMs: res.wallMs,
      notes: check.notes
    };
    arm2Runs.push(row);
    perRun.push(row);
    console.log(
      `    Run ${runNo} (${mod.path}, drift=${drift}): ${check.verified ? "PASS" : "FAIL"} | tokens=${res.usage.totalTokens} | tools=${res.toolCalls} | ${fmtMs(res.wallMs)}ms`
    );
  }

  // -------------------------------------------------------------------------
  // Arm 3: Agent Crystal v2 (Compiled SKILL.md -> 0-token replay -> drift -> 1x LLM heal -> 0-token replay)
  // -------------------------------------------------------------------------
  console.log("  [Arm 3] Crystal v2 (Compiled SKILL.md, fail-closed drift on Run 3 -> 1x LLM heal -> 0-token replay)...");
  const arm3Env = createFixtureWorkspace({ includeSkill: true, prefix: "crystal-v2-arm3-" });
  const crystalsDir = path.join(arm3Env.workspace, ".crystals");
  const stateDir = path.join(crystalsDir, "state");
  const crystalPath = path.join(crystalsDir, "python-module-check.crystal.json");
  const approvals = new ApprovalStore(stateDir);

  const tCompileV1 = performance.now();
  let activeCrystal = await compileMarkdownFile("SKILL.md", { workspaceRoot: arm3Env.workspace });
  const compileV1Ms = performance.now() - tCompileV1;
  const v1Hash = saveCrystal(crystalPath, activeCrystal);
  approvals.approve(activeCrystal);

  let driftDetectMs = 0;
  let recompileV2Ms = 0;
  let v2Hash = null;
  const arm3Runs = [];

  for (let i = 0; i < MODULES.length; i++) {
    const runNo = i + 1;
    const mod = MODULES[i];
    const drift = runNo >= 3;
    if (runNo === 3) injectManifestDrift(arm3Env.workspace);
    const expectedVersion = drift ? DRIFTED_VERSION : INITIAL_VERSION;
    const expectedCommit = arm3Env.expectedCommits.get(mod.path);

    const userPrompt = `Check ${mod.path} and give me the latest commit`;

    if (runNo === 3) {
      // Step 3a: Fail-closed drift detection at 0 LLM tokens and 0 tools dispatched!
      const tDrift0 = performance.now();
      const match = matchPromptToCrystal(userPrompt, [loadCrystal(crystalPath)]);
      assert.ok(match, "Arm 3 Run 3 prompt should match compiled v1 Crystal");
      const driftRes = await runCrystal(match.crystal, {
        workspaceRoot: arm3Env.workspace,
        stateDir,
        inputs: match.inputs,
        allowExec: true
      });
      driftDetectMs = performance.now() - tDrift0;
      assert.equal(driftRes.ok, false);
      assert.equal(driftRes.status, "drift");
      assert.equal(driftRes.toolsRun, 0);
      assert.equal(driftRes.llmTokens, 0);

      // Step 3b: Single live LLM heal call to update source SKILL.md for the drifted repo layout!
      const healPrompt = [
        `An Agent Crystal pre-check failed closed before running any tools:`,
        `- status: ${driftRes.status}`,
        `- reason: ${driftRes.reason}`,
        `- sourceFile: ${driftRes.sourceFile}`,
        `- repairHint: ${driftRes.repairHint}`,
        ``,
        `Inspect this repository to find the new path of pyproject.toml, and update SKILL.md in place so both its Prerequisites prose and fenced \`sh\` block (keeping \`cat <new_path>\`, \`python -m py_compile <module>\`, and \`git log -n 1 --oneline <module>\`) point to the updated path.`,
        `Reply ONLY with compact JSON: {"updated_skill":true,"new_manifest_path":"..."}`
      ].join("\n");

      const healRes = await runCodexTurn({ cwd: arm3Env.workspace, prompt: healPrompt, model, reasoning });
      if (!healRes.ok) {
        throw new Error(`Arm 3 Run 3 live LLM heal failed: ${healRes.error}`);
      }

      // Step 3c: Deterministically recompile updated SKILL.md -> v2 Crystal + approve + execute Run 3!
      const tRecomp = performance.now();
      activeCrystal = await compileMarkdownFile("SKILL.md", { workspaceRoot: arm3Env.workspace });
      v2Hash = saveCrystal(crystalPath, activeCrystal);
      approvals.approve(activeCrystal);
      recompileV2Ms = performance.now() - tRecomp;
      assert.notEqual(v2Hash, v1Hash, "Recompiled v2 hash should differ from v1 hash");

      const tReplay3 = performance.now();
      const matchV2 = matchPromptToCrystal(userPrompt, [loadCrystal(crystalPath)]);
      assert.ok(matchV2, "Arm 3 Run 3 prompt should match recompiled v2 Crystal");
      const replay3 = await runCrystal(matchV2.crystal, {
        workspaceRoot: arm3Env.workspace,
        stateDir,
        inputs: matchV2.inputs,
        allowExec: true
      });
      const replay3Ms = performance.now() - tReplay3;

      const projName = extractTomlField(replay3.result?.step_1?.content ?? "", "name");
      const projVer = extractTomlField(replay3.result?.step_1?.content ?? "", "version");
      const gitHash = String(replay3.result?.step_3?.stdout ?? "").trim().split(/\s+/)[0] ?? "";
      const verified =
        replay3.ok === true &&
        replay3.status === "ok" &&
        replay3.llmTokens === 0 &&
        projName === PROJECT_NAME &&
        projVer === expectedVersion &&
        replay3.result?.step_2?.exitCode === 0 &&
        gitHash === expectedCommit.shortHash;

      const totalRun3Ms = driftDetectMs + healRes.wallMs + recompileV2Ms + replay3Ms;
      const row = {
        arm: "Arm 3: Crystal v2",
        run: runNo,
        module: mod.path,
        path: "Drift (0 tools) + 1x LLM Heal -> v2",
        drift,
        verified,
        tokens: healRes.usage.totalTokens,
        inputTokens: healRes.usage.inputTokens,
        cachedInputTokens: healRes.usage.cachedInputTokens,
        uncachedInputTokens: healRes.usage.uncachedInputTokens,
        outputTokens: healRes.usage.outputTokens,
        toolCalls: healRes.toolCalls + replay3.toolsRun,
        wallMs: totalRun3Ms,
        notes: `drift(${fmtMs(driftDetectMs)}ms, 0 tools) -> heal(${fmtMs(healRes.wallMs)}ms) -> v2(${v2Hash.slice(0, 8)}) ver=${projVer} hash=${gitHash}`
      };
      arm3Runs.push(row);
      perRun.push(row);
      console.log(
        `    Run ${runNo} (${mod.path}, drift=true): ${verified ? "PASS" : "FAIL"} | drift=${fmtMs(driftDetectMs)}ms -> heal tokens=${healRes.usage.totalTokens} | total=${fmtMs(totalRun3Ms)}ms`
      );
      continue;
    }

    // Runs 1, 2 (v1) and Runs 4, 5 (v2): Deterministic 0-LLM-token replay!
    const t0 = performance.now();
    const match = matchPromptToCrystal(userPrompt, [loadCrystal(crystalPath)]);
    assert.ok(match, `Arm 3 Run ${runNo} prompt failed to match Crystal`);
    const res = await runCrystal(match.crystal, {
      workspaceRoot: arm3Env.workspace,
      stateDir,
      inputs: match.inputs,
      allowExec: true
    });
    const elapsedMs = performance.now() - t0;

    const projName = extractTomlField(res.result?.step_1?.content ?? "", "name");
    const projVer = extractTomlField(res.result?.step_1?.content ?? "", "version");
    const gitHash = String(res.result?.step_3?.stdout ?? "").trim().split(/\s+/)[0] ?? "";
    const verified =
      res.ok === true &&
      res.status === "ok" &&
      res.llmTokens === 0 &&
      res.toolsRun === 3 &&
      projName === PROJECT_NAME &&
      projVer === expectedVersion &&
      res.result?.step_2?.exitCode === 0 &&
      gitHash === expectedCommit.shortHash;

    const revLabel = runNo < 3 ? "Crystal v1 Replay" : "Crystal v2 Replay";
    const row = {
      arm: "Arm 3: Crystal v2",
      run: runNo,
      module: mod.path,
      path: revLabel,
      drift,
      verified,
      tokens: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      toolCalls: res.toolsRun,
      wallMs: elapsedMs,
      notes: `0tok=true proj=${projName === PROJECT_NAME} ver=${projVer} py_compile=true hash=${gitHash}`
    };
    arm3Runs.push(row);
    perRun.push(row);
    console.log(
      `    Run ${runNo} (${mod.path}, drift=${drift}): ${verified ? "PASS" : "FAIL"} | tokens=0 | tools=${res.toolsRun} | ${fmtMs(elapsedMs)}ms`
    );
  }

  function summarizeArm(name, runs, extraMs = 0) {
    const passed = runs.filter((r) => r.verified).length;
    const totalTokens = runs.reduce((s, r) => s + r.tokens, 0);
    const totalInputTokens = runs.reduce((s, r) => s + r.inputTokens, 0);
    const totalCachedTokens = runs.reduce((s, r) => s + r.cachedInputTokens, 0);
    const totalUncachedTokens = runs.reduce((s, r) => s + r.uncachedInputTokens, 0);
    const totalOutputTokens = runs.reduce((s, r) => s + r.outputTokens, 0);
    const totalTools = runs.reduce((s, r) => s + r.toolCalls, 0);
    const totalWallMs = runs.reduce((s, r) => s + r.wallMs, 0) + extraMs;
    const llmCalls = runs.filter((r) => r.tokens > 0).length;
    const steadyRuns = runs.filter((r) => r.run !== 3); // Non-drift runs (Runs 1,2,4,5)
    const steadyTokensAvg = steadyRuns.reduce((s, r) => s + r.tokens, 0) / steadyRuns.length;
    const steadyWallAvg = steadyRuns.reduce((s, r) => s + r.wallMs, 0) / steadyRuns.length;
    return {
      name,
      passed,
      total: runs.length,
      llmCalls,
      totalTokens,
      totalInputTokens,
      totalCachedTokens,
      totalUncachedTokens,
      totalOutputTokens,
      totalTools,
      totalWallMs,
      steadyTokensAvg,
      steadyWallAvg
    };
  }

  return {
    provider: "Codex CLI",
    cliVersion: codexVersion,
    model,
    reasoning,
    compileMode: "deterministic_zero_llm",
    compileV1Ms,
    v1Hash: v1Hash.slice(0, 12),
    v2Hash: v2Hash ? v2Hash.slice(0, 12) : null,
    driftDetectMs,
    recompileV2Ms,
    arms: {
      arm1: summarizeArm("Arm 1: Pure LLM", arm1Runs),
      arm2: summarizeArm("Arm 2: LLM + SKILL.md", arm2Runs),
      arm3: summarizeArm("Arm 3: Crystal v2", arm3Runs, compileV1Ms)
    },
    perRun
  };
}

// ---------------------------------------------------------------------------
// Markdown Report Builder + PII / Local-Path Redaction Guard
// ---------------------------------------------------------------------------
function assertNoLocalPathsOrUsernames(markdown) {
  const user = os.userInfo().username;
  const checks = [
    { label: "Windows C:\\Users path", re: /[A-Za-z]:\\Users\\/i },
    { label: "macOS /Users/ path", re: /\/Users\/[A-Za-z0-9._-]+\// },
    { label: "Linux /home/ path", re: /\/home\/[A-Za-z0-9._-]+\// }
  ];
  if (user && user.length >= 3) {
    checks.push({ label: "local OS username", re: new RegExp(`\\b${user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i") });
  }
  for (const c of checks) {
    if (c.re.test(markdown)) {
      throw new Error(`Report hygiene check failed: detected ${c.label} in generated report!`);
    }
  }
}

function renderMarkdownReport({ generatedUtc, envInfo, partA, partB }) {
  const lines = [];
  lines.push("# Agent Crystals v2 (`crystal/0.2`) — Reproducible Benchmark Report");
  lines.push("");
  lines.push(`- **Generated (UTC):** \`${generatedUtc}\``);
  lines.push(`- **Runtime:** Node.js \`${envInfo.node}\`, Python \`${envInfo.python}\`, Git \`${envInfo.git}\` on \`${envInfo.platform}\` (\`${envInfo.arch}\`, ${envInfo.cpus} logical cores)`);
  lines.push(`- **Checked-In Skill Fixture:** [\`fixtures/SKILL.md\`](fixtures/SKILL.md) (exact \`SKILL.md\` used in both Part A and Part B Arm 2 & Arm 3)`);
  lines.push(`- **Mode:** ${partB ? `Full Suite (Part A Offline + Part B Live 3-Way via ${partB.provider} \`${partB.model}\`, reasoning=\`${partB.reasoning}\`)` : "Offline Suite (Part A only; pass `--live` for Part B)"}`);
  lines.push("");
  lines.push("## Reproduce Locally");
  lines.push("");
  lines.push("```bash");
  lines.push("# Part A — 100% offline, zero external dependencies (~10-20s):");
  lines.push("node benchmarks/run-v2-benchmarks.mjs");
  lines.push("");
  lines.push("# Part A + Part B — Live 3-way LLM vs. SKILL.md vs. Crystal v2 (requires Codex CLI):");
  lines.push("node benchmarks/run-v2-benchmarks.mjs --live --out benchmarks/benchmark-report.md");
  lines.push("```");
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("## Part A — Reproducible Local Runtime, Compiler, Miner & MCP Benchmarks");
  lines.push("");
  lines.push("All Part A measurements execute on a fresh isolated temporary copy of `fixtures/repo/` initialized with a real Git history (5 per-module commits) and cleaned up in `finally`.");
  lines.push("");

  // A.1 Compilation
  lines.push("### A.1 Static `.md -> .crystal` Compilation (0 LLM Tokens)");
  lines.push("");
  lines.push("| Source Markdown | Mode | Runs | Valid | LLM Tokens | Min (ms) | p50 (ms) | p95 (ms) | Max (ms) |");
  lines.push("| --- | --- | ---: | :---: | ---: | ---: | ---: | ---: | ---: |");
  lines.push(
    `| \`fixtures/SKILL.md\` | \`code.steps\` (3 steps + 2 checks) | ${partA.compile.skillSteps.count} | ${partA.compile.skillSteps.passed}/${partA.compile.skillSteps.total} | 0 | ${fmtMs(partA.compile.skillSteps.min)} | ${fmtMs(partA.compile.skillSteps.p50)} | ${fmtMs(partA.compile.skillSteps.p95)} | ${fmtMs(partA.compile.skillSteps.max)} |`
  );
  lines.push(
    `| \`runbooks/release-check.md\` | Data + Code (Markdown table + \`code.script\`) | ${partA.compile.releaseDataCode.count} | ${partA.compile.releaseDataCode.passed}/${partA.compile.releaseDataCode.total} | 0 | ${fmtMs(partA.compile.releaseDataCode.min)} | ${fmtMs(partA.compile.releaseDataCode.p50)} | ${fmtMs(partA.compile.releaseDataCode.p95)} | ${fmtMs(partA.compile.releaseDataCode.max)} |`
  );
  lines.push("");

  // A.2 Replay
  lines.push("### A.2 Deterministic Replay Latency (0 LLM Tokens)");
  lines.push("");
  lines.push("| Crystal Path | Workload | Warm Runs | Verified Accuracy | LLM Tokens | Min (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |");
  lines.push("| --- | --- | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  lines.push(
    `| \`code.steps\` | \`readFile\` + \`python -m py_compile\` + \`git log\` (5 modules) | ${partA.replay.codeSteps.count} | ${partA.replay.codeSteps.passed}/${partA.replay.codeSteps.total} (100%) | 0 | ${fmtMs(partA.replay.codeSteps.min)} | ${fmtMs(partA.replay.codeSteps.p50)} | ${fmtMs(partA.replay.codeSteps.p95)} | ${fmtMs(partA.replay.codeSteps.p99)} | ${fmtMs(partA.replay.codeSteps.max)} |`
  );
  lines.push(
    `| \`code.script\` (OS-isolated) | \`node --permission --disallow-code-generation-from-strings\` + \`node:vm\` + \`data\` table + \`readFile\` + \`git\` | ${partA.replay.codeScript.count} | ${partA.replay.codeScript.passed}/${partA.replay.codeScript.total} (100%) | 0 | ${fmtMs(partA.replay.codeScript.min)} | ${fmtMs(partA.replay.codeScript.p50)} | ${fmtMs(partA.replay.codeScript.p95)} | ${fmtMs(partA.replay.codeScript.p99)} | ${fmtMs(partA.replay.codeScript.max)} |`
  );
  lines.push("");

  // A.3 Fail-closed
  lines.push("### A.3 Fail-Closed Gate Detection Latency (`0` Tools Dispatched)");
  lines.push("");
  lines.push("| Safety Gate | Trigger Condition | Runs | `toolsRun === 0` | Min (ms) | p50 (ms) | p95 (ms) | Max (ms) |");
  lines.push("| --- | --- | ---: | :---: | ---: | ---: | ---: | ---: |");
  lines.push(
    `| \`stale_source\` | 1-byte edit to \`SKILL.md\` | ${partA.failClosed.staleSource.count} | ${partA.failClosed.staleSource.zeroToolsCount}/${partA.failClosed.staleSource.total} | ${fmtMs(partA.failClosed.staleSource.min)} | ${fmtMs(partA.failClosed.staleSource.p50)} | ${fmtMs(partA.failClosed.staleSource.p95)} | ${fmtMs(partA.failClosed.staleSource.max)} |`
  );
  lines.push(
    `| \`drift\` | Checked file \`pyproject.toml\` moved to \`config/pyproject.toml\` | ${partA.failClosed.drift.count} | ${partA.failClosed.drift.zeroToolsCount}/${partA.failClosed.drift.total} | ${fmtMs(partA.failClosed.drift.min)} | ${fmtMs(partA.failClosed.drift.p50)} | ${fmtMs(partA.failClosed.drift.p95)} | ${fmtMs(partA.failClosed.drift.max)} |`
  );
  lines.push(
    `| \`needs_approval\` | Unapproved Crystal SHA-256 hash | ${partA.failClosed.needsApproval.count} | ${partA.failClosed.needsApproval.zeroToolsCount}/${partA.failClosed.needsApproval.total} | ${fmtMs(partA.failClosed.needsApproval.min)} | ${fmtMs(partA.failClosed.needsApproval.p50)} | ${fmtMs(partA.failClosed.needsApproval.p95)} | ${fmtMs(partA.failClosed.needsApproval.max)} |`
  );
  lines.push(
    `| \`uncertain_write\` | Pre-existing write-ahead lock on \`writes: true\` Crystal | ${partA.failClosed.uncertainWrite.count} | ${partA.failClosed.uncertainWrite.zeroToolsCount}/${partA.failClosed.uncertainWrite.total} | ${fmtMs(partA.failClosed.uncertainWrite.min)} | ${fmtMs(partA.failClosed.uncertainWrite.p50)} | ${fmtMs(partA.failClosed.uncertainWrite.p95)} | ${fmtMs(partA.failClosed.uncertainWrite.max)} |`
  );
  lines.push("");

  // A.4 Mining
  lines.push("### A.4 Noisy Raw-Trace Subsequence Mining Scalability (Zero Manual Projection)");
  lines.push("");
  lines.push("Synthetic noisy agent traces bury recurring multi-step workflows inside 3–8 random exploratory detours (`listFiles`, `grep`, `readFile`) plus 20% unrelated one-off noise turns. Zero manual projection is performed.");
  lines.push("");
  lines.push("| Total Turns (`N`) | Recurring Turns | 1-Off Noise Turns (20%) | Workflow Recall | False-Positive Candidates | Mining Latency (ms) |");
  lines.push("| ---: | ---: | ---: | :---: | ---: | ---: |");
  for (const row of partA.mining.scales) {
    lines.push(
      `| ${row.turns} | ${row.recurringTurns} | ${row.noiseTurns} | ${row.recalledWorkflows}/${row.expectedWorkflows} (100%) | ${row.falsePositives} | ${fmtMs(row.elapsedMs)} |`
    );
  }
  lines.push("");
  lines.push(`- **Negated & Unsafe Prompt Rejection:** \`${partA.mining.negatedRejected}/${partA.mining.negatedTotal}\` rejected (\`no_match\`, covering leading negations, trailing multi-clause cancellations, and compound destructive prompts).`);
  lines.push("- **Note on `N = 10`:** With 20% (2) one-off noise turns and `minSupport = 2`, 8 recurring turns can hold at most 4 recurring workflows (4 × 2); at `N = 50, 100, 200`, all 6 distinct recurring workflows are active and recalled at `6/6` with `0` false positives.");
  lines.push("");

  // A.5 MCP Shim
  lines.push("### A.5 Thin 4-Tool Live Stdio MCP Shim Throughput");
  lines.push("");
  lines.push(`Spawned live \`node src/mcp-shim.mjs --allow-exec\` (exposed tools: \`${partA.mcp.toolsExposed.join("`, `")}\`, pre-approved via host \`ApprovalStore\` without \`--allow-tool-approvals\`).`);
  lines.push("");
  lines.push("| JSON-RPC Method | Calls | Verified | LLM Tokens | Min (ms) | p50 (ms) | p95 (ms) | Max (ms) | Throughput (req/s) |");
  lines.push("| --- | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  lines.push(
    `| \`crystal_list\` | ${partA.mcp.crystalList.count} | 30/30 | 0 | ${fmtMs(partA.mcp.crystalList.min)} | ${fmtMs(partA.mcp.crystalList.p50)} | ${fmtMs(partA.mcp.crystalList.p95)} | ${fmtMs(partA.mcp.crystalList.max)} | ${partA.mcp.crystalList.reqPerSec.toFixed(1)} |`
  );
  lines.push(
    `| \`crystal_run\` (prompt-matched, 3 real steps) | ${partA.mcp.crystalRunPromptMatched.count} | ${partA.mcp.crystalRunPromptMatched.passed}/${partA.mcp.crystalRunPromptMatched.total} | 0 | ${fmtMs(partA.mcp.crystalRunPromptMatched.min)} | ${fmtMs(partA.mcp.crystalRunPromptMatched.p50)} | ${fmtMs(partA.mcp.crystalRunPromptMatched.p95)} | ${fmtMs(partA.mcp.crystalRunPromptMatched.max)} | ${partA.mcp.crystalRunPromptMatched.reqPerSec.toFixed(1)} |`
  );
  lines.push("");

  // Part B
  if (partB) {
    const { arm1, arm2, arm3 } = partB.arms;
    lines.push("---");
    lines.push("");
    lines.push("## Part B — Live 3-Way Comparison: Pure LLM vs. `SKILL.md` vs. Crystal v2");
    lines.push("");
    lines.push(`- **Live Provider / Model:** ${partB.provider} (\`${partB.cliVersion}\`), model \`${partB.model}\`, \`model_reasoning_effort="${partB.reasoning}"\`, \`mcp_servers={}\`, \`--sandbox workspace-write\`.`);
    lines.push("- **Workload:** 5 real Python modules (`src/billing.py`, `src/auth.py`, `src/orders.py`, `src/reports.py`, `src/sync.py`), verifying (1) `pyproject.toml` project name & version, (2) `python -m py_compile <module>`, and (3) `git log -n 1 --oneline <module>`.");
    lines.push(`- **Real Drift Injection (Run 3):** Before Run 3 (\`src/orders.py\`), \`pyproject.toml\` is physically moved to \`config/pyproject.toml\` and its version bumped \`${INITIAL_VERSION}\` -> \`${DRIFTED_VERSION}\`.`);
    lines.push(`- **Arm 3 Compilation Mode:** Deterministic zero-LLM Markdown compile (\`compileMarkdownFile("SKILL.md")\`, \`${fmtMs(partB.compileV1Ms)} ms\`, \`0\` LLM tokens, \`v1=${partB.v1Hash}\`). On Run 3 drift: fail-closed in \`${fmtMs(partB.driftDetectMs)} ms\` (\`0\` tools) -> 1 live LLM repair of \`SKILL.md\` -> deterministic recompile (\`${fmtMs(partB.recompileV2Ms)} ms\`, \`v2=${partB.v2Hash}\`) -> 0-token replays on Runs 4–5.`);
    lines.push("");

    lines.push("### Aggregate 3-Way Results (Runs 1–5)");
    lines.push("");
    lines.push("| Arm | Verified Accuracy | Live LLM Calls | Total Tokens (`in + out`) | Uncached Input + Output | Cached Input Tokens | Tool Calls | Total Wall Time (ms) | Non-Drift Run Avg Wall (ms) |");
    lines.push("| --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const a of [arm1, arm2, arm3]) {
      lines.push(
        `| **${a.name}** | ${a.passed}/${a.total} (${((a.passed / a.total) * 100).toFixed(0)}%) | ${a.llmCalls} | ${fmtInt(a.totalTokens)} | ${fmtInt(a.totalUncachedTokens + a.totalOutputTokens)} | ${fmtInt(a.totalCachedTokens)} | ${a.totalTools} | ${fmtMs(a.totalWallMs)} | ${fmtMs(a.steadyWallAvg)} |`
      );
    }
    lines.push("");

    lines.push("### Measured Amortization Savings (Arm 3 Crystal v2)");
    lines.push("");
    lines.push(`- **Total Tokens Saved vs. Arm 1 (Pure LLM):** \`${fmtPct(arm1.totalTokens - arm3.totalTokens, arm1.totalTokens)}\` (${fmtInt(arm1.totalTokens)} -> ${fmtInt(arm3.totalTokens)} tokens across 5 runs including live Run 3 drift heal)`);
    lines.push(`- **Total Tokens Saved vs. Arm 2 (LLM + \`SKILL.md\`):** \`${fmtPct(arm2.totalTokens - arm3.totalTokens, arm2.totalTokens)}\` (${fmtInt(arm2.totalTokens)} -> ${fmtInt(arm3.totalTokens)} tokens across 5 runs)`);
    lines.push(`- **Total Wall-Clock Time Saved vs. Arm 1 (Pure LLM):** \`${fmtPct(arm1.totalWallMs - arm3.totalWallMs, arm1.totalWallMs)}\` (${fmtMs(arm1.totalWallMs)} ms -> ${fmtMs(arm3.totalWallMs)} ms)`);
    lines.push(`- **Total Wall-Clock Time Saved vs. Arm 2 (LLM + \`SKILL.md\`):** \`${fmtPct(arm2.totalWallMs - arm3.totalWallMs, arm2.totalWallMs)}\` (${fmtMs(arm2.totalWallMs)} ms -> ${fmtMs(arm3.totalWallMs)} ms)`);
    lines.push(`- **Steady-State Non-Drift Replay Speedup vs. Pure LLM:** \`${(arm1.steadyWallAvg / Math.max(0.01, arm3.steadyWallAvg)).toFixed(1)}x\` faster (\`${fmtMs(arm3.steadyWallAvg)} ms\` vs. \`${fmtMs(arm1.steadyWallAvg)} ms\`, \`0\` LLM tokens per replay)`);
    lines.push("");

    lines.push("### Per-Run Breakdown");
    lines.push("");
    lines.push("| Arm | Run | Module | Execution Path | Drift | Verified | Total Tokens | Input (Cached) | Output | Tools | Wall (ms) | Verification Notes |");
    lines.push("| --- | ---: | --- | --- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | --- |");
    for (const r of partB.perRun) {
      lines.push(
        `| ${r.arm} | ${r.run} | \`${r.module}\` | ${r.path} | ${r.drift ? "Yes" : "No"} | ${r.verified ? "PASS" : "FAIL"} | ${fmtInt(r.tokens)} | ${fmtInt(r.inputTokens)} (${fmtInt(r.cachedInputTokens)}) | ${fmtInt(r.outputTokens)} | ${r.toolCalls} | ${fmtMs(r.wallMs)} | ${r.notes} |`
      );
    }
    lines.push("");
  }

  lines.push("---");
  lines.push("");
  lines.push("## Honest Methodology & Scope Disclosures");
  lines.push("");
  lines.push("- **Fairness Across Live Arms:** All three Part B arms ran on identical fresh copies of `fixtures/repo/` with identical deterministic Git histories, identical `codex exec` model/reasoning/sandbox flags, and explicit drift-fallback instructions so Arm 1 and Arm 2 are not penalized by ambiguous prompts. `fixtures/SKILL.md` is a concise, idiomatic 29-line skill checked into this repository for full inspection.");
  lines.push("- **Deterministic Compile vs. Prose-Only Compile:** Because `fixtures/SKILL.md` includes an explicit fenced `sh` command block, Arm 3 used `compileMarkdownFile(\"SKILL.md\")` in zero-LLM deterministic mode (`0` tokens to compile v1 and recompile v2 after the live LLM updated `SKILL.md`). A prose-only `SKILL.md` without fenced commands would incur 1 initial LLM compile call via `compileMarkdownFile(..., { llm })`.");
  lines.push("- **Token Accounting & Caching:** Codex CLI reports `input_tokens`, `cached_input_tokens`, and `output_tokens` per turn. Total tokens are reported as `input_tokens + output_tokens` alongside separate uncached-input+output and cached-input columns for full transparency. Dollar cost is not estimated for subscription CLIs.");
  lines.push("- **Transport Variance:** In environments where Codex WebSocket transport falls back to HTTPS, per-turn live LLM wall-clock includes that CLI transport handshake equally across Arms 1, 2, and Arm 3's Run 3 heal call.");
  lines.push("- **Deterministic Scope:** Agent Crystals accelerate repeatable, verifiable multi-tool procedures (read/check/compile/build/test/git inspection). Open-ended design, creative writing, and judgment tasks remain on the LLM.");
  lines.push("- **Zero Temp Residue:** All temporary Git workspaces, `.crystals/` stores, and MCP child processes are created under OS temp storage and verified deleted in `finally`.");
  lines.push("");

  const markdown = lines.join("\n");
  assertNoLocalPathsOrUsernames(markdown);
  return markdown;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const totalStart = performance.now();

  const envInfo = {
    node: process.version,
    python: execFileSync("python", ["--version"], { encoding: "utf8", windowsHide: true }).trim().replace(/^Python\s+/i, ""),
    git: execFileSync("git", ["--version"], { encoding: "utf8", windowsHide: true }).trim().replace(/^git version\s+/i, ""),
    platform: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    cpus: os.cpus().length
  };

  let partA;
  let partB = null;
  let leftovers = [];

  try {
    partA = await runPartA();
    if (opts.live) {
      partB = await runPartB({ model: opts.model, reasoning: opts.reasoning });
    }
  } finally {
    leftovers = cleanupAllTempDirs();
  }

  assert.equal(leftovers.length, 0, `Leftover temporary directories detected: ${leftovers.join(", ")}`);

  const generatedUtc = new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z");
  const report = renderMarkdownReport({ generatedUtc, envInfo, partA, partB });

  if (opts.outPath) {
    const absOut = path.resolve(opts.outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, report, "utf8");
    console.log(`\nWrote Markdown report: ${absOut}`);
  }
  if (opts.jsonPath) {
    const absJson = path.resolve(opts.jsonPath);
    fs.mkdirSync(path.dirname(absJson), { recursive: true });
    fs.writeFileSync(absJson, JSON.stringify({ generatedUtc, envInfo, partA, partB }, null, 2), "utf8");
    console.log(`Wrote JSON metrics: ${absJson}`);
  }

  console.log(`\n=== Benchmark Suite Complete in ${((performance.now() - totalStart) / 1000).toFixed(2)}s | 0 leftover temp dirs ===`);
}

main().catch((err) => {
  cleanupAllTempDirs();
  console.error("BENCHMARK FAILED:", err);
  process.exit(1);
});
