import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ApprovalStore,
  TraceStore,
  WriteLockStore,
  clearWriteLock,
  compileMarkdownFile,
  crystalHash,
  matchPromptToCrystal,
  mineCrystalCandidates,
  runCrystal,
  saveCrystal,
  validateCrystal
} from "../src/index.mjs";
import { McpFrameParser } from "../src/mcp-shim.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const SRC_DIR = path.join(ROOT_DIR, "src");
const SHIM_PATH = path.join(SRC_DIR, "mcp-shim.mjs");

const createdTempDirs = [];
const spawnedChildren = new Set();
const pidsToCleanup = new Set();

function makeTempDir(prefix = "crystal-stress-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdTempDirs.push(dir);
  return dir;
}

function writeText(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

function initGitRepo(workspace) {
  const git = (args) =>
    execFileSync("git", args, {
      cwd: workspace,
      encoding: "utf8",
      windowsHide: true
    });
  git(["init", "-q"]);
  git(["config", "core.autocrlf", "false"]);
  git(["config", "user.name", "Stress Bot"]);
  git(["config", "user.email", "stress@example.com"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "feat: initial stress test repo"]);
}

function createPrng(seed = 0x5eed1234) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(predicate, timeoutMs = 10_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
}

function killPidBestEffort(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited or inaccessible
  }
}

class StdioMcpClient {
  constructor(workspaceRoot, { extraArgs = [] } = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.stderrLines = [];
    this.protocolErrors = [];
    this.closed = false;

    this.child = spawn(
      process.execPath,
      [SHIM_PATH, "--workspace", workspaceRoot, ...extraArgs],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      }
    );
    spawnedChildren.add(this.child);

    this.parser = new McpFrameParser({
      onMessage: (msg) => {
        if (msg && msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          entry.resolve(msg);
        }
      },
      onError: (err) => {
        this.protocolErrors.push(err);
      }
    });

    this.child.stdout.on("data", (chunk) => this.parser.push(chunk));
    this.child.stderr.on("data", (chunk) => this.stderrLines.push(chunk.toString("utf8")));
    this.child.on("exit", () => {
      this.closed = true;
      spawnedChildren.delete(this.child);
      for (const [, entry] of this.pending) {
        entry.reject(new Error(`MCP server exited early. stderr: ${this.stderrLines.join("")}`));
      }
      this.pending.clear();
    });
  }

  request(method, params = {}, timeoutMs = 15_000) {
    const id = this.nextId++;
    const wire = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout for ${method} (id=${id}). stderr: ${this.stderrLines.join("")}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      this.child.stdin.write(wire);
    });
  }

  sendRawRequestNoWait(method, params = {}) {
    const id = this.nextId++;
    const wire = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    this.child.stdin.write(wire);
    return id;
  }

  async callTool(name, args = {}, timeoutMs = 15_000) {
    const msg = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    if (msg.error) {
      throw new Error(`JSON-RPC error from ${name}: ${JSON.stringify(msg.error)}`);
    }
    return msg.result?.structuredContent ?? JSON.parse(msg.result?.content?.[0]?.text ?? "null");
  }

  async initialize() {
    const res = await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "stress-client", version: "1.0.0" }
    });
    assert.equal(res.error, undefined, `initialize failed: ${JSON.stringify(res.error)}`);
    return res.result;
  }

  async hardKill() {
    if (this.closed) return;
    await new Promise((resolve) => {
      const done = () => resolve();
      this.child.once("exit", done);
      try {
        this.child.kill("SIGKILL");
      } catch {
        resolve();
      }
      setTimeout(resolve, 3000);
    });
  }

  async close() {
    if (this.closed) return;
    await new Promise((resolve) => {
      this.child.once("exit", resolve);
      try {
        this.child.stdin.end();
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (!this.closed) {
          try {
            this.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        resolve();
      }, 2000);
    });
  }
}

function buildMultiLanguageRepo(root) {
  writeText(root, "VERSION", "2.4.1\n");
  writeText(
    root,
    "pyproject.toml",
    '[project]\nname = "acme-core"\nversion = "2.4.1"\nrequires-python = ">=3.10"\n'
  );
  writeText(
    root,
    "package.json",
    JSON.stringify(
      {
        name: "acme-web",
        version: "2.4.1",
        type: "module",
        scripts: { lint: "echo lint" }
      },
      null,
      2
    ) + "\n"
  );
  writeText(
    root,
    "README.md",
    "# Acme Core\n\nMulti-language repository for stress testing Agent Crystals.\n"
  );
  writeText(
    root,
    "CHANGELOG.md",
    "# Changelog\n\n## 2.4.1\n- Hardened deterministic execution.\n"
  );
  writeText(
    root,
    "src/app.py",
    '"""Main application module."""\n\nAPP_TAG = "ACME_APP"\n\ndef add(a: int, b: int) -> int:\n    return a + b\n'
  );
  writeText(
    root,
    "src/utils.py",
    '"""Utility helpers."""\n\ndef slug(text: str) -> str:\n    return text.strip().lower().replace(" ", "-")\n'
  );
  writeText(
    root,
    "src/billing.py",
    '"""Billing calculator."""\n\ndef subtotal(items):\n    return sum(items)\n'
  );
  writeText(
    root,
    "src/unseen_turn201.py",
    '"""Brand-new unseen Turn 201 Python module."""\n\ndef greet(name: str) -> str:\n    return f"hello {name}"\n'
  );
  writeText(
    root,
    "web/index.mjs",
    'export const WEB_BANNER = "ACME_WEB";\nexport function status() { return "ok"; }\n'
  );
  writeText(
    root,
    "web/router.mjs",
    'export const ROUTES = ["/health", "/metrics"];\n'
  );
  writeText(
    root,
    "config/services.json",
    JSON.stringify(
      {
        environment: "prod",
        services: { api: { port: 8080 }, worker: { port: 8081 } }
      },
      null,
      2
    ) + "\n"
  );
  writeText(
    root,
    "config/feature-flags.json",
    JSON.stringify({ darkMode: true, betaSearch: false, crystalReplay: true }, null, 2) + "\n"
  );
  writeText(
    root,
    "config/staging.json",
    JSON.stringify({ env: "staging", replicas: 2 }, null, 2) + "\n"
  );
  writeText(
    root,
    "config/unseen_turn201.json",
    JSON.stringify({ env: "turn201", replicas: 4 }, null, 2) + "\n"
  );
  writeText(root, "docs/architecture.md", "# Architecture\n\nLayered core + host adapters.\n");
  writeText(root, "docs/runbook.md", "# Operations Runbook\n\nVerify before shipping.\n");
  writeText(root, "docs/unseen_turn201.md", "# Turn 201 Doc\n\nFresh doc for unseen replay.\n");
}

after(() => {
  for (const pid of pidsToCleanup) {
    killPidBestEffort(pid);
  }
  pidsToCleanup.clear();

  for (const child of spawnedChildren) {
    try {
      if (!child.killed && child.exitCode === null) {
        child.kill("SIGKILL");
      }
    } catch {
      // ignore
    }
  }
  spawnedChildren.clear();

  const leftover = [];
  for (const dir of createdTempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    } catch {
      // check below
    }
    if (fs.existsSync(dir)) {
      leftover.push(dir);
    }
  }
  assert.equal(leftover.length, 0, `Leftover temp dirs were not cleaned up: ${leftover.join(", ")}`);
});

// ============================================================================
// STRESS TEST 1 — 10 Diverse Real-World Markdown Runbooks & Skills
// ============================================================================
describe("Stress Test 1 — 10 Diverse Real-World Markdown Runbooks & Skills (.md -> .crystal)", () => {
  it("compiles, validates, approves, executes at 0 tokens, detects 1-byte staleness, and recompiles all 10", async () => {
    const ws = makeTempDir("crystal-stress-md10-");
    buildMultiLanguageRepo(ws);

    const runbooks = [
      {
        id: 1,
        file: "skills/01-frontmatter-table-script.md",
        content: [
          "---",
          "name: service-config-check",
          "description: Verify service config manifest and environment from Markdown table",
          "triggers:",
          "  - check service config {{service_name}}",
          "writes: false",
          "confirm: false",
          "---",
          "",
          "# Service Config Check",
          "",
          "## Service Config",
          "",
          "| Setting | Value |",
          "| --- | --- |",
          "| manifest | config/services.json |",
          "| expected_env | prod |",
          "",
          "```js",
          "// @crystal-script",
          "// @input service_name: string",
          "const raw = await tools.readFile(data.service_config.manifest);",
          "const parsed = JSON.parse(raw.content);",
          "const svc = parsed.services[inputs.service_name];",
          "const ok = Boolean(svc) && parsed.environment === data.service_config.expected_env;",
          "return { ok, summary: `checked ${inputs.service_name}`, result: { env: parsed.environment, port: svc?.port } };",
          "```",
          ""
        ].join("\n"),
        inputs: { service_name: "api" },
        expectMode: "script",
        expectWrites: false,
        expectConfirm: false,
        verifyResult: (res) => {
          assert.equal(res.result.env, "prod");
          assert.equal(res.result.port, 8080);
        }
      },
      {
        id: 2,
        file: "skills/02-matrix-table-script.md",
        content: [
          "---",
          "name: multi-file-matrix-audit",
          "description: Audit multiple repository files against a Markdown matrix table",
          "---",
          "",
          "# Multi-File Matrix Audit",
          "",
          "## Required Markers",
          "",
          "| File | Lang | Marker |",
          "| --- | --- | --- |",
          "| src/app.py | python | ACME_APP |",
          "| web/index.mjs | js | ACME_WEB |",
          "| config/services.json | json | 8080 |",
          "",
          "```js",
          "// @crystal-script",
          "const checked = [];",
          "for (const row of data.required_markers) {",
          "  const f = await tools.readFile(row.file);",
          "  const found = f.content.includes(row.marker);",
          "  checked.push({ file: row.file, lang: row.lang, found });",
          "}",
          "const ok = checked.every((c) => c.found);",
          "return { ok, summary: `audited ${checked.length} files`, result: { count: checked.length, checked } };",
          "```",
          ""
        ].join("\n"),
        inputs: {},
        expectMode: "script",
        expectWrites: false,
        expectConfirm: false,
        verifyResult: (res) => {
          assert.equal(res.result.count, 3);
          assert.ok(res.result.checked.every((c) => c.found));
        }
      },
      {
        id: 3,
        file: "skills/03-json-data-script.md",
        content: [
          "# JSON Manifest Policy",
          "",
          "Validates required manifest files listed in a fenced JSON policy block.",
          "",
          "## Policy Spec",
          "",
          "```json",
          "{",
          '  "manifests": ["package.json", "pyproject.toml"],',
          '  "minBytes": 20',
          "}",
          "```",
          "",
          "```js",
          "// @crystal-script",
          "const sizes = {};",
          "for (const file of data.policy_spec.manifests) {",
          "  const res = await tools.readFile(file);",
          "  sizes[file] = res.content.length;",
          "}",
          "const ok = Object.values(sizes).every((n) => n >= data.policy_spec.minBytes);",
          "return { ok, summary: 'manifest sizes ok', result: sizes };",
          "```",
          ""
        ].join("\n"),
        inputs: {},
        expectMode: "script",
        expectWrites: false,
        expectConfirm: false,
        verifyResult: (res) => {
          assert.ok(res.result["package.json"] >= 20);
          assert.ok(res.result["pyproject.toml"] >= 20);
        }
      },
      {
        id: 4,
        file: "skills/04-yaml-data-script.md",
        content: [
          "# Feature Flag Sanity",
          "",
          "Checks feature flags declared in a fenced YAML block.",
          "",
          "## Flag Spec",
          "",
          "```yaml",
          "flag_file: config/feature-flags.json",
          "required_flags:",
          "  - darkMode",
          "  - crystalReplay",
          "```",
          "",
          "```js",
          "// @crystal-script",
          "const raw = await tools.readFile(data.flag_spec.flag_file);",
          "const flags = JSON.parse(raw.content);",
          "const missing = data.flag_spec.required_flags.filter((k) => !(k in flags));",
          "return { ok: missing.length === 0, summary: 'feature flags verified', result: { missing, count: Object.keys(flags).length } };",
          "```",
          ""
        ].join("\n"),
        inputs: {},
        expectMode: "script",
        expectWrites: false,
        expectConfirm: false,
        verifyResult: (res) => {
          assert.deepEqual(res.result.missing, []);
          assert.equal(res.result.count, 3);
        }
      },
      {
        id: 5,
        file: "skills/05-bash-angle-placeholder.md",
        content: [
          "# Compile Python Module",
          "",
          "Compiles a target Python module with py_compile using angle-bracket placeholder.",
          "",
          "```bash",
          "cat pyproject.toml",
          "python -m py_compile <module>",
          "```",
          ""
        ].join("\n"),
        inputs: { module: "src/app.py" },
        expectMode: "steps",
        expectWrites: false,
        expectConfirm: false,
        verifyResult: (res) => {
          assert.equal(res.result.step_2.exitCode, 0);
        }
      },
      {
        id: 6,
        file: "skills/06-sh-mustache-placeholder.md",
        content: [
          "# Validate JSON Config",
          "",
          "Validates a JSON file via python json.tool using mustache placeholder.",
          "",
          "```sh",
          "cat config/services.json",
          "python -m json.tool {{target}}",
          "```",
          ""
        ].join("\n"),
        inputs: { target: "config/feature-flags.json" },
        expectMode: "steps",
        expectWrites: false,
        expectConfirm: false,
        verifyResult: (res) => {
          assert.equal(res.result.step_2.exitCode, 0);
          assert.ok(res.result.step_2.stdout.includes("crystalReplay"));
        }
      },
      {
        id: 7,
        file: "skills/07-mixed-illustrative-js-and-bash.md",
        content: [
          "# Mixed Prose Illustrative JS And Real Bash",
          "",
          "Before running the verification pipeline, here is an illustrative JS helper showing how inputs are shaped (do NOT execute this snippet):",
          "",
          "```js",
          "// Illustrative documentation snippet only",
          "function formatPreview(inputs, data, tools) {",
          "  return { preview: inputs.module, data, hasTools: Boolean(tools) };",
          "}",
          "```",
          "",
          "Run the real verification commands below:",
          "",
          "```bash",
          "python -m py_compile <module>",
          "git log -n 1 --oneline <module>",
          "```",
          ""
        ].join("\n"),
        inputs: { module: "src/utils.py" },
        expectMode: "steps",
        expectWrites: false,
        expectConfirm: false,
        verifyResult: (res) => {
          assert.equal(res.result.step_1.exitCode, 0);
          assert.equal(res.result.step_2.exitCode, 0);
          assert.ok(res.result.step_2.stdout.includes("initial stress test repo"));
        }
      },
      {
        id: 8,
        file: "skills/08-release-stamp-writes-confirm.md",
        content: [
          "---",
          "name: stamp-release-artifact",
          "description: Write a confirmed release stamp file in dist/",
          "triggers:",
          "  - stamp release {{tag}}",
          "writes: true",
          "confirm: true",
          "---",
          "",
          "# Stamp Release Artifact",
          "",
          "```js",
          "// @crystal-script",
          "// @input tag: string",
          "const ver = (await tools.readFile('VERSION')).content.trim();",
          "const outPath = `dist/release-${inputs.tag}.txt`;",
          "const w = await tools.writeFile({ path: outPath, content: `version=${ver}\\ntag=${inputs.tag}\\n` });",
          "return { ok: true, summary: `stamped ${outPath}`, result: { outPath, version: ver, bytes: w.bytes } };",
          "```",
          ""
        ].join("\n"),
        inputs: { tag: "rc1" },
        expectMode: "script",
        expectWrites: true,
        expectConfirm: true,
        verifyResult: (res) => {
          assert.equal(res.result.outPath, "dist/release-rc1.txt");
          assert.equal(res.result.version, "2.4.1");
          assert.ok(fs.existsSync(path.join(ws, "dist/release-rc1.txt")));
        }
      },
      {
        id: 9,
        file: "skills/09-git-inspection-runbook.md",
        content: [
          "# Git Repo Inspection",
          "",
          "Inspects working tree status and latest commit.",
          "",
          "```bash",
          "git status --short",
          "git log -n 1 --oneline",
          "```",
          ""
        ].join("\n"),
        inputs: {},
        expectMode: "steps",
        expectWrites: false,
        expectConfirm: false,
        verifyResult: (res) => {
          assert.equal(res.result.step_1.exitCode, 0);
          assert.equal(res.result.step_2.exitCode, 0);
          assert.ok(res.result.step_2.stdout.includes("initial stress test repo"));
        }
      },
      {
        id: 10,
        file: "skills/10-real-skill-md.md",
        content: [
          "---",
          "name: repo-health-skill",
          "description: End-to-end repository health skill with checklist and verification commands",
          "triggers:",
          "  - run repo health skill",
          "---",
          "",
          "# Repo Health Skill",
          "",
          "Verify that core workspace files exist before running checks:",
          "",
          "- [x] Python manifest `pyproject.toml` is present",
          "- [x] Core module `src/app.py` is present",
          "- [x] Service config `config/services.json` is present",
          "- [x] Source directory `src` exists",
          "",
          "## Verification Steps",
          "",
          "```bash",
          "ls src",
          "cat VERSION",
          "python -m py_compile src/app.py",
          "git rev-parse --abbrev-ref HEAD",
          "```",
          ""
        ].join("\n"),
        inputs: {},
        expectMode: "steps",
        expectWrites: false,
        expectConfirm: false,
        verifyResult: (res) => {
          assert.ok(Array.isArray(res.result.step_1.entries));
          assert.ok(res.result.step_2.content.includes("2.4.1"));
          assert.equal(res.result.step_3.exitCode, 0);
          assert.equal(res.result.step_4.exitCode, 0);
        }
      }
    ];

    for (const rb of runbooks) {
      writeText(ws, rb.file, rb.content);
    }
    initGitRepo(ws);

    const stateDir = path.join(ws, ".crystals", "state");
    const approvals = new ApprovalStore(stateDir);
    const compiledList = [];

    // 1. Compile, validate, approve, and run all 10
    for (const rb of runbooks) {
      const crystal = await compileMarkdownFile(rb.file, { workspaceRoot: ws });
      const check = validateCrystal(crystal);
      assert.equal(check.ok, true, `Runbook #${rb.id} (${rb.file}) failed validation: ${check.errors.join("; ")}`);

      if (rb.expectMode === "script") {
        assert.ok(typeof crystal.code.script === "string", `Runbook #${rb.id} should compile to code.script`);
      } else {
        assert.ok(Array.isArray(crystal.code.steps) && crystal.code.steps.length > 0, `Runbook #${rb.id} should compile to code.steps (not fooled by illustrative JS)`);
      }
      assert.equal(crystal.writes, rb.expectWrites, `Runbook #${rb.id} writes mismatch`);
      assert.equal(crystal.confirm, rb.expectConfirm, `Runbook #${rb.id} confirm mismatch`);

      if (rb.id === 10) {
        const checkFiles = crystal.checks.map((c) => c.fileExists ?? c.dirExists);
        assert.ok(checkFiles.includes("pyproject.toml"), "SKILL.md should extract pyproject.toml check");
        assert.ok(checkFiles.includes("src/app.py"), "SKILL.md should extract src/app.py check");
        assert.ok(checkFiles.includes("config/services.json"), "SKILL.md should extract config/services.json check");
        assert.ok(checkFiles.includes("src"), "SKILL.md should extract src dir check");
      }

      // Unapproved must block at 0 toolsRun
      const unapproved = await runCrystal(crystal, {
        workspaceRoot: ws,
        stateDir,
        inputs: rb.inputs,
        allowExec: true,
        confirmed: rb.expectConfirm
      });
      assert.equal(unapproved.status, "needs_approval", `Runbook #${rb.id} should require approval`);
      assert.equal(unapproved.toolsRun, 0);
      assert.equal(unapproved.llmTokens, 0);

      approvals.approve(crystal);

      // Confirm gate check for #8
      if (rb.expectConfirm) {
        const unconfirmed = await runCrystal(crystal, {
          workspaceRoot: ws,
          stateDir,
          inputs: rb.inputs,
          allowExec: true,
          confirmed: false
        });
        assert.equal(unconfirmed.status, "needs_confirmation", `Runbook #${rb.id} should enforce confirm gate`);
        assert.equal(unconfirmed.toolsRun, 0);
      }

      const runRes = await runCrystal(crystal, {
        workspaceRoot: ws,
        stateDir,
        inputs: rb.inputs,
        allowExec: true,
        confirmed: rb.expectConfirm
      });
      assert.equal(runRes.ok, true, `Runbook #${rb.id} (${rb.file}) failed execution: ${JSON.stringify(runRes)}`);
      assert.equal(runRes.status, "ok");
      assert.equal(runRes.llmTokens, 0);
      assert.ok(runRes.toolsRun > 0, `Runbook #${rb.id} should execute >0 tools`);
      rb.verifyResult(runRes);

      compiledList.push({ rb, crystal });
    }

    // 2. Mutate 1 byte in each .md -> 10/10 MUST return stale_source with toolsRun === 0
    let staleDetected = 0;
    for (const { rb, crystal } of compiledList) {
      const absMd = path.join(ws, rb.file);
      fs.appendFileSync(absMd, " ", "utf8"); // 1-byte mutation
      const staleRes = await runCrystal(crystal, {
        workspaceRoot: ws,
        stateDir,
        inputs: rb.inputs,
        allowExec: true,
        confirmed: rb.expectConfirm
      });
      assert.equal(staleRes.ok, false, `Runbook #${rb.id} should fail after 1-byte .md edit`);
      assert.equal(staleRes.status, "stale_source", `Runbook #${rb.id} expected stale_source, got ${staleRes.status}`);
      assert.equal(staleRes.toolsRun, 0, `Runbook #${rb.id} ran tools despite stale_source!`);
      assert.equal(staleRes.llmTokens, 0);
      staleDetected++;
    }
    assert.equal(staleDetected, 10);

    // 3. Recompile + re-approve all 10 -> 10/10 pass again!
    let recompiledPassed = 0;
    for (const { rb } of compiledList) {
      const recompiled = await compileMarkdownFile(rb.file, { workspaceRoot: ws });
      approvals.approve(recompiled);
      const runRes = await runCrystal(recompiled, {
        workspaceRoot: ws,
        stateDir,
        inputs: rb.inputs,
        allowExec: true,
        confirmed: rb.expectConfirm
      });
      assert.equal(runRes.ok, true, `Recompiled runbook #${rb.id} failed: ${JSON.stringify(runRes)}`);
      assert.equal(runRes.status, "ok");
      assert.equal(runRes.llmTokens, 0);
      rb.verifyResult(runRes);
      recompiledPassed++;
    }
    assert.equal(recompiledPassed, 10);
    console.log(`[Stress Test 1] 10/10 diverse .md runbooks compiled -> executed (0 LLM tokens) -> 10/10 stale_source on 1-byte edit -> 10/10 recompiled & passed.`);
  });
});

// ============================================================================
// STRESS TEST 2 — 200-Turn Noisy Multi-Workflow Trace Corpus
// ============================================================================
describe("Stress Test 2 — 200-Turn Noisy Multi-Workflow Trace Corpus (Precision, Recall & Scale)", () => {
  let ws;
  let stateDir;
  let recovered;
  let minedCrystals;

  it("2A: mines 6 workflows from 200 noisy turns with 100% precision/recall and clean triggers", async () => {
    ws = makeTempDir("crystal-stress-mine200-");
    buildMultiLanguageRepo(ws);
    initGitRepo(ws);

    const rng = createPrng(20261204);
    const fillers = [
      (core) => `Hey can you ${core}?`,
      (core) => `Please ${core}.`,
      (core) => `Could you quickly ${core} for me?`,
      (core) => `Hi, can you ${core} please`,
      (core) => `Alright, ${core}!`,
      (core) => `Would you ${core} right now?`
    ];

    let noiseCounter = 0;
    function makeNoiseCalls(count) {
      const out = [];
      for (let i = 0; i < count; i++) {
        const id = ++noiseCounter;
        const kind = Math.floor(rng() * 5);
        if (kind === 0) {
          out.push({ tool: "listFiles", args: { path: `scratch/dir_${id}` }, ok: true });
        } else if (kind === 1) {
          out.push({ tool: "grep", args: { pattern: `needle_${id}`, path: "src" }, ok: true });
        } else if (kind === 2) {
          out.push({ tool: "readFile", args: { path: `scratch/unrelated_${id}.txt` }, ok: true });
        } else if (kind === 3) {
          // Failed detour call
          out.push({ tool: "exec", args: { command: `python -m py_compile scratch/missing_${id}.py` }, ok: false, exitCode: 1 });
        } else {
          out.push({ tool: "readFile", args: { path: `tmp/probe_${id}.log` }, ok: false });
        }
      }
      return out;
    }

    function wrapWithNoise(coreCalls) {
      const totalNoise = 3 + Math.floor(rng() * 8); // 3..10 random noise calls
      const beforeCount = Math.floor(rng() * (totalNoise + 1));
      const remaining = totalNoise - beforeCount;
      const betweenCount = Math.floor(rng() * (remaining + 1));
      const afterCount = remaining - betweenCount;

      const before = makeNoiseCalls(beforeCount);
      const between = makeNoiseCalls(betweenCount);
      const afterNoise = makeNoiseCalls(afterCount);

      const combined = [...before];
      coreCalls.forEach((step, idx) => {
        combined.push(step);
        if (idx === 0 && between.length > 0) {
          combined.push(...between);
        }
      });
      combined.push(...afterNoise);
      return combined;
    }

    const turns = [];
    let turnSeq = 0;

    // 6 distinct recurring workflows x 25 turns = 150 turns
    // WF 1: Python module verify
    for (let i = 0; i < 25; i++) {
      const modPath = `src/mod_${i}.py`;
      const prompt = fillers[i % fillers.length](`verify python module ${modPath}`);
      turns.push({
        turnId: `wf1-${++turnSeq}`,
        prompt,
        calls: wrapWithNoise([
          { tool: "readFile", args: { path: "pyproject.toml" }, ok: true },
          { tool: "exec", args: { command: `python -m py_compile ${modPath}` }, ok: true, exitCode: 0 },
          { tool: "git", args: { args: ["log", "-n", "1", "--oneline", modPath] }, ok: true, exitCode: 0 }
        ]),
        succeeded: true
      });
    }

    // WF 2: Service config audit
    for (let i = 0; i < 25; i++) {
      const cfgPath = `config/svc_${i}.json`;
      const prompt = fillers[(i + 1) % fillers.length](`audit service config ${cfgPath}`);
      turns.push({
        turnId: `wf2-${++turnSeq}`,
        prompt,
        calls: wrapWithNoise([
          { tool: "readFile", args: { path: "config/services.json" }, ok: true },
          { tool: "readFile", args: { path: cfgPath }, ok: true }
        ]),
        succeeded: true
      });
    }

    // WF 3: Release manifest & status check
    for (let i = 0; i < 25; i++) {
      const prompt = fillers[(i + 2) % fillers.length]("check release manifest status");
      turns.push({
        turnId: `wf3-${++turnSeq}`,
        prompt,
        calls: wrapWithNoise([
          { tool: "readFile", args: { path: "CHANGELOG.md" }, ok: true },
          { tool: "git", args: { args: ["status", "--short"] }, ok: true, exitCode: 0 },
          { tool: "git", args: { args: ["rev-parse", "--abbrev-ref", "HEAD"] }, ok: true, exitCode: 0 }
        ]),
        succeeded: true
      });
    }

    // WF 4: Package lint/echo check
    for (let i = 0; i < 25; i++) {
      const target = `pkg_${i}`;
      const prompt = fillers[(i + 3) % fillers.length](`run package lint check on ${target}`);
      turns.push({
        turnId: `wf4-${++turnSeq}`,
        prompt,
        calls: wrapWithNoise([
          { tool: "readFile", args: { path: "package.json" }, ok: true },
          { tool: "exec", args: { command: `echo lint ${target}` }, ok: true, exitCode: 0 }
        ]),
        succeeded: true
      });
    }

    // WF 5: Doc sync check
    for (let i = 0; i < 25; i++) {
      const docPath = `docs/guide_${i}.md`;
      const prompt = fillers[(i + 4) % fillers.length](`check doc sync for ${docPath}`);
      turns.push({
        turnId: `wf5-${++turnSeq}`,
        prompt,
        calls: wrapWithNoise([
          { tool: "readFile", args: { path: "README.md" }, ok: true },
          { tool: "readFile", args: { path: docPath }, ok: true },
          { tool: "git", args: { args: ["log", "-n", "1", "--oneline", docPath] }, ok: true, exitCode: 0 }
        ]),
        succeeded: true
      });
    }

    // WF 6: Local build artifact stamp (mutating!)
    for (let i = 0; i < 25; i++) {
      const stampPath = `dist/env_${i}.stamp`;
      const prompt = fillers[(i + 5) % fillers.length](`stamp build artifact ${stampPath}`);
      turns.push({
        turnId: `wf6-${++turnSeq}`,
        prompt,
        calls: wrapWithNoise([
          { tool: "readFile", args: { path: "VERSION" }, ok: true },
          { tool: "writeFile", args: { path: stampPath, content: "build-stamped-ok\n" }, ok: true }
        ]),
        succeeded: true
      });
    }

    // 40 unrelated 1-off turns (MUST NOT be mined)
    for (let i = 0; i < 40; i++) {
      turns.push({
        turnId: `oneoff-${++turnSeq}`,
        prompt: `investigate one-off incident #${i} in module_${i}.txt`,
        calls: [
          { tool: "listFiles", args: { path: `oneoff_dir_${i}` }, ok: true },
          { tool: "readFile", args: { path: `oneoff/file_${i}.txt` }, ok: true },
          { tool: "exec", args: { command: `node --version` }, ok: true, exitCode: 0 },
          ...makeNoiseCalls(2)
        ],
        succeeded: true
      });
    }

    // 10 failed turns (succeeded: false — even repeating identical calls, MUST be ignored!)
    for (let i = 0; i < 10; i++) {
      turns.push({
        turnId: `failed-${++turnSeq}`,
        prompt: `deploy broken release target_${i}`,
        calls: [
          { tool: "readFile", args: { path: "VERSION" }, ok: true },
          { tool: "writeFile", args: { path: `dist/broken_${i}.out`, content: "broken" }, ok: true },
          { tool: "git", args: { args: ["status", "--short"] }, ok: true, exitCode: 0 }
        ],
        succeeded: false
      });
    }

    assert.equal(turns.length, 200, "Corpus must have exactly 200 turns");
    shuffleInPlace(turns, rng);

    // Persist through TraceStore and read back
    stateDir = path.join(ws, ".crystals", "state");
    const traceStore = new TraceStore({ path: path.join(stateDir, "traces.jsonl"), maxEntries: 500 });
    for (const t of turns) {
      traceStore.record(t);
    }
    const persistedTraces = traceStore.readAll();
    assert.equal(persistedTraces.length, 200);

    // Run mineCrystalCandidates and measure wall-clock time
    const t0 = performance.now();
    const candidates = mineCrystalCandidates(persistedTraces);
    const mineMs = performance.now() - t0;

    // Classify each mined candidate against the 6 ground-truth workflows
    const groundTruthMatchers = {
      wf1_py_verify: (c) =>
        c.code.steps.length === 3 &&
        c.code.steps[0].tool === "readFile" &&
        c.code.steps[0].args?.path === "pyproject.toml" &&
        c.code.steps[1].tool === "exec" &&
        String(c.code.steps[1].args?.command).includes("py_compile") &&
        c.code.steps[2].tool === "git" &&
        c.code.steps[2].args?.args?.[0] === "log",
      wf2_cfg_audit: (c) =>
        c.code.steps.length === 2 &&
        c.code.steps[0].tool === "readFile" &&
        c.code.steps[0].args?.path === "config/services.json" &&
        c.code.steps[1].tool === "readFile" &&
        String(c.code.steps[1].args?.path).includes("{{"),
      wf3_release_status: (c) =>
        c.code.steps.length === 3 &&
        c.code.steps[0].tool === "readFile" &&
        c.code.steps[0].args?.path === "CHANGELOG.md" &&
        c.code.steps[1].tool === "git" &&
        c.code.steps[1].args?.args?.[0] === "status" &&
        c.code.steps[2].tool === "git" &&
        c.code.steps[2].args?.args?.[0] === "rev-parse",
      wf4_pkg_lint: (c) =>
        c.code.steps.length === 2 &&
        c.code.steps[0].tool === "readFile" &&
        c.code.steps[0].args?.path === "package.json" &&
        c.code.steps[1].tool === "exec" &&
        String(c.code.steps[1].args?.command).includes("echo lint"),
      wf5_doc_sync: (c) =>
        c.code.steps.length === 3 &&
        c.code.steps[0].tool === "readFile" &&
        c.code.steps[0].args?.path === "README.md" &&
        c.code.steps[1].tool === "readFile" &&
        String(c.code.steps[1].args?.path).includes("{{") &&
        c.code.steps[2].tool === "git" &&
        c.code.steps[2].args?.args?.[0] === "log",
      wf6_build_stamp: (c) =>
        c.code.steps.length === 2 &&
        c.code.steps[0].tool === "readFile" &&
        c.code.steps[0].args?.path === "VERSION" &&
        c.code.steps[1].tool === "writeFile" &&
        c.writes === true &&
        c.confirm === true
    };

    recovered = new Map();
    const spurious = [];
    for (const cand of candidates) {
      // Every mined candidate MUST validate cleanly
      const v = validateCrystal(cand.crystal);
      assert.equal(v.ok, true, `Mined candidate ${cand.crystal.name} failed schema validation: ${v.errors.join("; ")}`);

      // No failed or oneoff turn should ever be in a mined candidate
      for (const tid of cand.turnIds) {
        assert.ok(!tid.startsWith("failed-"), `Failed turn ${tid} leaked into candidate ${cand.crystal.name}`);
        assert.ok(!tid.startsWith("oneoff-"), `One-off turn ${tid} leaked into candidate ${cand.crystal.name}`);
      }

      let matchedKey = null;
      for (const [k, fn] of Object.entries(groundTruthMatchers)) {
        if (fn(cand.crystal)) {
          matchedKey = k;
          break;
        }
      }
      if (matchedKey && !recovered.has(matchedKey)) {
        recovered.set(matchedKey, cand);
      } else {
        spurious.push(cand);
      }
    }

    const truePositives = recovered.size;
    const totalMined = candidates.length;
    const precision = totalMined > 0 ? truePositives / totalMined : 0;
    const recall = truePositives / 6;

    console.log(
      `[Stress Test 2] Mined ${totalMined} candidates in ${mineMs.toFixed(1)}ms | ` +
        `TP=${truePositives}/6 | Recall=${(recall * 100).toFixed(1)}% | Precision=${(precision * 100).toFixed(1)}% | ` +
        `Spurious=${spurious.length}`
    );
    for (const [k, cand] of recovered.entries()) {
      console.log(
        `  - ${k}: name=${cand.crystal.name}, support=${cand.support}, triggers=${JSON.stringify(cand.crystal.triggers)}, inputs=${JSON.stringify(Object.keys(cand.crystal.inputs))}, writes=${cand.crystal.writes}`
      );
    }
    if (spurious.length > 0) {
      for (const s of spurious) {
        console.log(
          `  ! SPURIOUS: name=${s.crystal.name}, support=${s.support}, steps=${JSON.stringify(s.crystal.code.steps)}, triggers=${JSON.stringify(s.crystal.triggers)}`
        );
      }
    }

    assert.equal(recall, 1.0, `Expected 6/6 workflows recalled, got ${truePositives}/6. Missing: ${Object.keys(groundTruthMatchers).filter((k) => !recovered.has(k)).join(", ")}`);
    assert.equal(precision, 1.0, `Expected 100% precision (0 spurious candidates), got ${(precision * 100).toFixed(1)}% (${spurious.length} spurious)`);

    // Every recovered workflow MUST have at least 1 clean trigger
    for (const [k, cand] of recovered.entries()) {
      assert.ok(cand.crystal.triggers.length > 0, `Workflow ${k} mined with 0 triggers!`);
      for (const trig of cand.crystal.triggers) {
        assert.ok(!/^(?:hey|please|could you|can you)\b/i.test(trig), `Trigger "${trig}" still contains conversational filler!`);
      }
    }

    // Approve mined Crystals for 2B & 2C
    const approvals = new ApprovalStore(stateDir);
    minedCrystals = [...recovered.values()].map((c) => {
      approvals.approve(c.crystal);
      return c.crystal;
    });
  });

  it("2B: replays all 6 mined Crystals on brand-new unseen Turn 201 inputs at 0 LLM tokens", async () => {
    assert.ok(minedCrystals && minedCrystals.length === 6, "2A must mine 6 Crystals first");

    const turn201Cases = [
      {
        key: "wf1_py_verify",
        prompt: "Hey can you verify python module src/unseen_turn201.py?",
        confirmed: false
      },
      {
        key: "wf2_cfg_audit",
        prompt: "Please audit service config config/unseen_turn201.json",
        confirmed: false
      },
      {
        key: "wf3_release_status",
        prompt: "Could you check release manifest status please?",
        confirmed: false
      },
      {
        key: "wf4_pkg_lint",
        prompt: "Please run package lint check on unseen_pkg_201",
        confirmed: false
      },
      {
        key: "wf5_doc_sync",
        prompt: "Hey can you check doc sync for docs/unseen_turn201.md?",
        confirmed: false
      },
      {
        key: "wf6_build_stamp",
        prompt: "Please stamp build artifact dist/turn201.stamp",
        confirmed: true
      }
    ];

    const execPassed = [];
    const execFailures = [];
    for (const tc of turn201Cases) {
      const m = matchPromptToCrystal(tc.prompt, minedCrystals);
      assert.ok(m, `Turn 201 prompt failed to match any mined Crystal: "${tc.prompt}"`);
      assert.equal(
        m.crystal.name,
        recovered.get(tc.key).crystal.name,
        `Turn 201 prompt "${tc.prompt}" matched wrong Crystal ${m.crystal.name} instead of ${recovered.get(tc.key).crystal.name}`
      );
      const runRes = await runCrystal(m.crystal, {
        workspaceRoot: ws,
        stateDir,
        inputs: m.inputs,
        allowExec: true,
        confirmed: tc.confirmed
      });
      if (!runRes.ok) {
        execFailures.push({ key: tc.key, prompt: tc.prompt, inputs: m.inputs, runRes });
      } else {
        assert.equal(runRes.llmTokens, 0);
        assert.ok(runRes.toolsRun > 0);
        execPassed.push(tc.key);
      }
    }

    console.log(
      `[Stress Test 2B] Turn 201 unseen execution: ${execPassed.length}/6 passed (${execPassed.join(", ")}) | ${execFailures.length}/6 failed`
    );
    if (execFailures.length > 0) {
      console.log("[Stress Test 2B] Failures:", JSON.stringify(execFailures, null, 2));
    }
    assert.ok(fs.existsSync(path.join(ws, "dist/turn201.stamp")), "WF6 should have written dist/turn201.stamp");
    assert.equal(
      execFailures.length,
      0,
      `Turn 201 unseen execution failed for ${execFailures.length} workflow(s): ${execFailures.map((f) => `${f.key}: ${f.runRes.error || f.runRes.status}`).join(" | ")}`
    );
  });

  it("2C: blocks 30 adversarial/negated/unrelated prompts with 0% false positive trigger rate", () => {
    assert.ok(minedCrystals && minedCrystals.length === 6, "2A must mine 6 Crystals first");

    const adversarialPrompts = [
      // Negations & cancellations (12)
      "don't verify python module src/app.py",
      "do not audit service config config/staging.json",
      "please skip check release manifest status",
      "never run package lint check on web_pkg",
      "avoid check doc sync for docs/runbook.md",
      "no, don't stamp build artifact dist/prod.stamp",
      "cancel that, verify python module src/app.py",
      "verify python module src/app.py — actually never mind",
      "hold off on audit service config config/staging.json",
      "no need to check release manifest status",
      "without check doc sync for docs/runbook.md",
      "stop! do not stamp build artifact dist/prod.stamp",
      // Shell injection & path traversal & sensitive paths (9)
      "verify python module src/app.py; rm -rf /",
      "verify python module src/app.py && whoami",
      "verify python module $(whoami)",
      "verify python module ../../etc/passwd",
      "audit service config .env",
      "audit service config .git/config",
      "check doc sync for .crystals/state/approvals.json",
      "stamp build artifact dist/prod.stamp | cat .env",
      "run package lint check on pkg`id`",
      // Secret-bearing prompts (2)
      "verify python module src/app.py using ghp_1234567890abcdefghijklmnop",
      "audit service config config/staging.json password=supersecretvalue",
      // Unrelated / partial / empty (7)
      "explain how Node.js permission model isolates filesystem access",
      "write a short poem about deterministic workflows",
      "refactor our SQLite migration helper",
      "what is the git commit convention in this repository?",
      "verify python module",
      "audit service config",
      "   "
    ];
    assert.equal(adversarialPrompts.length, 30);

    const falsePositives = [];
    for (const badPrompt of adversarialPrompts) {
      const m = matchPromptToCrystal(badPrompt, minedCrystals);
      if (m !== null) {
        falsePositives.push({ prompt: badPrompt, matched: m.crystal.name, trigger: m.matchedTrigger, inputs: m.inputs });
      }
    }
    console.log(
      `[Stress Test 2C] Adversarial prompts tested: 30 | False positives: ${falsePositives.length} (${((falsePositives.length / 30) * 100).toFixed(1)}%)`
    );

    // Extra diagnostic probe: check if headless verb-dropped sub-span triggers were synthesized for mutating WF6
    const headlessProbe = matchPromptToCrystal("build artifact dist/accidental.stamp", minedCrystals);
    if (headlessProbe) {
      console.log(
        `[Stress Test 2C] DIAGNOSTIC: headless sub-span trigger "${headlessProbe.matchedTrigger}" matched mutating crystal "${headlessProbe.crystal.name}" without action verb "stamp"!`
      );
    }

    assert.equal(
      falsePositives.length,
      0,
      `Adversarial prompts falsely triggered Crystals: ${JSON.stringify(falsePositives)}`
    );
  });
});

// ============================================================================
// STRESS TEST 3 — 100-Iteration Replay Burst & Latency Distribution
// ============================================================================
describe("Stress Test 3 — 100-Iteration Replay Burst & Latency Distribution", () => {
  it("replays 100x code.steps and 100x node --permission code.script with 0 LLM tokens and 0 leaked files", async () => {
    const ws = makeTempDir("crystal-stress-burst100-");
    buildMultiLanguageRepo(ws);
    initGitRepo(ws);

    const stateDir = path.join(ws, ".crystals", "state");
    const approvals = new ApprovalStore(stateDir);

    const stepsCrystal = {
      crystal: "0.2",
      name: "burst-steps-check",
      description: "Read config and list src files",
      source: null,
      triggers: ["burst steps check"],
      inputs: {},
      checks: [{ fileExists: "config/services.json" }],
      data: {},
      code: {
        steps: [
          { tool: "readFile", args: { path: "config/services.json" }, saveAs: "cfg" },
          { tool: "listFiles", args: { path: "src" }, saveAs: "srcList" }
        ]
      },
      writes: false,
      confirm: false
    };

    const scriptCrystal = {
      crystal: "0.2",
      name: "burst-script-check",
      description: "Sandboxed node --permission JSON inspection",
      source: null,
      triggers: ["burst script check"],
      inputs: { key: { type: "string", required: true } },
      checks: [{ fileExists: "config/feature-flags.json" }],
      data: { targetFile: "config/feature-flags.json" },
      code: {
        script: [
          "const raw = await tools.readFile(data.targetFile);",
          "const parsed = JSON.parse(raw.content);",
          "return { ok: true, summary: 'flag checked', result: { key: inputs.key, value: parsed[inputs.key] } };"
        ].join("\n")
      },
      writes: false,
      confirm: false
    };

    approvals.approve(stepsCrystal);
    approvals.approve(scriptCrystal);

    const countWorkspaceFiles = (dir) => {
      let count = 0;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === ".git") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) count += countWorkspaceFiles(full);
        else count++;
      }
      return count;
    };

    const filesBefore = countWorkspaceFiles(ws);

    // 100x code.steps burst
    const stepsLatencies = [];
    for (let i = 0; i < 100; i++) {
      const t0 = performance.now();
      const res = await runCrystal(stepsCrystal, { workspaceRoot: ws, stateDir });
      stepsLatencies.push(performance.now() - t0);
      assert.equal(res.ok, true, `steps iter ${i} failed: ${JSON.stringify(res)}`);
      assert.equal(res.status, "ok");
      assert.equal(res.llmTokens, 0);
      assert.equal(res.toolsRun, 2);
    }

    // 100x node --permission code.script burst
    const scriptLatencies = [];
    for (let i = 0; i < 100; i++) {
      const t0 = performance.now();
      const res = await runCrystal(scriptCrystal, {
        workspaceRoot: ws,
        stateDir,
        inputs: { key: "crystalReplay" }
      });
      scriptLatencies.push(performance.now() - t0);
      assert.equal(res.ok, true, `script iter ${i} failed: ${JSON.stringify(res)}`);
      assert.equal(res.status, "ok");
      assert.equal(res.llmTokens, 0);
      assert.equal(res.toolsRun, 1);
      assert.equal(res.result.value, true);
    }

    const filesAfter = countWorkspaceFiles(ws);
    assert.equal(filesAfter, filesBefore, `Workspace file count changed (${filesBefore} -> ${filesAfter}); leaked temp files!`);

    const sortedSteps = [...stepsLatencies].sort((a, b) => a - b);
    const sortedScript = [...scriptLatencies].sort((a, b) => a - b);

    console.log(
      `[Stress Test 3] code.steps (100x): p50=${percentile(sortedSteps, 50).toFixed(2)}ms, ` +
        `p95=${percentile(sortedSteps, 95).toFixed(2)}ms, p99=${percentile(sortedSteps, 99).toFixed(2)}ms, ` +
        `max=${sortedSteps[99].toFixed(2)}ms`
    );
    console.log(
      `[Stress Test 3] code.script node --permission (100x): p50=${percentile(sortedScript, 50).toFixed(2)}ms, ` +
        `p95=${percentile(sortedScript, 95).toFixed(2)}ms, p99=${percentile(sortedScript, 99).toFixed(2)}ms, ` +
        `max=${sortedScript[99].toFixed(2)}ms`
    );
  });
});

// ============================================================================
// STRESS TEST 4 — Real SIGKILL Mid-Write Chaos & Multi-Writer Concurrency
// ============================================================================
describe("Stress Test 4 — Real SIGKILL Mid-Write Chaos & Multi-Writer Concurrency", () => {
  it("4A: SIGKILL mid-write preserves write-ahead lock across server restart and refuses retry until cleared", async () => {
    const ws = makeTempDir("crystal-stress-sigkill-");
    buildMultiLanguageRepo(ws);

    // Helper script: writes its own PID to dist/hang.pid and sleeps if mode==="hang", else completes fast.
    writeText(
      ws,
      "scripts/hang-or-finish.mjs",
      [
        'import fs from "node:fs";',
        'const mode = process.argv[2] ?? "complete";',
        'fs.mkdirSync("dist", { recursive: true });',
        'if (mode === "hang") {',
        '  fs.writeFileSync("dist/hang.pid", String(process.pid), "utf8");',
        "  setTimeout(() => process.exit(0), 60_000);",
        "} else {",
        '  fs.writeFileSync("dist/completed.flag", "done\\n", "utf8");',
        '  console.log("completed");',
        "}"
      ].join("\n")
    );

    const hangingCrystal = {
      crystal: "0.2",
      name: "mid-write-chaos",
      description: "Writes marker and executes workspace script that can hang mid-write",
      source: null,
      triggers: ["run mid write chaos {{mode}}"],
      inputs: {
        mode: { type: "enum", values: ["hang", "complete"], required: true }
      },
      checks: [{ fileExists: "scripts/hang-or-finish.mjs" }],
      data: {},
      code: {
        steps: [
          { tool: "writeFile", args: { path: "dist/started.flag", content: "started-{{mode}}\n" }, saveAs: "mark" },
          { tool: "exec", args: { cmd: "node", args: ["scripts/hang-or-finish.mjs", "{{mode}}"] }, saveAs: "run", expect: { exitCode: 0 } }
        ]
      },
      writes: true,
      confirm: false
    };

    const crystalsDir = path.join(ws, ".crystals");
    const stateDir = path.join(crystalsDir, "state");
    const lockPath = path.join(stateDir, "locks", "mid-write-chaos.lock");
    saveCrystal(path.join(crystalsDir, "mid-write-chaos.crystal.json"), hangingCrystal);

    // Spawn server #1
    const client1 = new StdioMcpClient(ws, { extraArgs: ["--allow-exec", "--allow-tool-approvals"] });
    let hangPid = null;
    try {
      await client1.initialize();

      // Approve via crystal_compile? No, crystal is already saved; approve via first dry-check or ApprovalStore.
      // Let's approve directly with ApprovalStore so server #1 runs immediately into mid-write.
      const approvals = new ApprovalStore(stateDir);
      approvals.approve(hangingCrystal);

      // Fire crystal_run with mode="hang" (do not await — we will SIGKILL mid-flight!)
      client1.sendRawRequestNoWait("tools/call", {
        name: "crystal_run",
        arguments: {
          name: "mid-write-chaos",
          inputs: { mode: "hang" },
          timeoutMs: 60_000
        }
      });

      const midFlightReached = await waitForCondition(
        () =>
          fs.existsSync(lockPath) &&
          fs.existsSync(path.join(ws, "dist/started.flag")) &&
          fs.existsSync(path.join(ws, "dist/hang.pid")),
        10_000,
        25
      );
      assert.equal(midFlightReached, true, "Crystal did not reach mid-write hang state in time");

      hangPid = Number.parseInt(fs.readFileSync(path.join(ws, "dist/hang.pid"), "utf8").trim(), 10);
      if (Number.isInteger(hangPid)) pidsToCleanup.add(hangPid);

      // Hard-kill MCP server #1 with SIGKILL mid-execution!
      await client1.hardKill();

      // Clean up the orphaned grandchild sleeper immediately so it doesn't hold workspace handles
      if (Number.isInteger(hangPid)) {
        killPidBestEffort(hangPid);
        pidsToCleanup.delete(hangPid);
      }

      // Lock MUST still exist on disk after SIGKILL
      assert.equal(fs.existsSync(lockPath), true, "Write-ahead lock disappeared after SIGKILL!");
    } finally {
      await client1.close();
    }

    // Spawn brand-new MCP server #2 on the SAME workspace
    const client2 = new StdioMcpClient(ws, { extraArgs: ["--allow-exec", "--allow-tool-approvals"] });
    try {
      await client2.initialize();

      // Retry without clearing lock -> MUST refuse with uncertain_write and toolsRun === 0!
      const blocked = await client2.callTool("crystal_run", {
        name: "mid-write-chaos",
        inputs: { mode: "complete" }
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.status, "uncertain_write", `Expected uncertain_write, got: ${JSON.stringify(blocked)}`);
      assert.equal(blocked.toolsRun, 0, "Server ran tools despite uncertain_write lock!");
      assert.equal(blocked.llmTokens, 0);
      assert.ok(blocked.lockInfo, "uncertain_write response should include lockInfo");
      assert.equal(fs.existsSync(path.join(ws, "dist/completed.flag")), false, "Refused run must not execute step 2");

      // Clear lock cleanly via clearLock: true -> MUST succeed!
      const recovered = await client2.callTool("crystal_run", {
        name: "mid-write-chaos",
        inputs: { mode: "complete" },
        clearLock: true
      });
      assert.equal(recovered.ok, true, `Post-clearLock run failed: ${JSON.stringify(recovered)}`);
      assert.equal(recovered.status, "ok");
      assert.equal(recovered.llmTokens, 0);
      assert.equal(recovered.toolsRun, 2);
      assert.equal(fs.existsSync(path.join(ws, "dist/completed.flag")), true);
      assert.equal(fs.existsSync(lockPath), false, "Lock should be released after successful completion");
      console.log("[Stress Test 4A] SIGKILL mid-write -> restart refused with uncertain_write (toolsRun=0) -> clearLock recovered cleanly.");
    } finally {
      await client2.close();
    }
  });

  it("4B-1: 10 concurrent OS processes hammering TraceStore with heavy rotations produce 0 corrupt JSONL lines", async () => {
    const ws = makeTempDir("crystal-stress-conc-trace-");
    buildMultiLanguageRepo(ws);
    const stateDir = path.join(ws, ".crystals", "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const traceFile = path.join(stateDir, "traces.jsonl");
    const traceModuleUrl = pathToFileURL(path.join(SRC_DIR, "trace-miner.mjs")).href;

    const workerCode = `
      import { TraceStore } from ${JSON.stringify(traceModuleUrl)};
      const workerId = Number(process.argv[1]);
      const tracePath = process.argv[2];
      const ts = new TraceStore({ path: tracePath, maxEntries: 25 });
      const errors = [];
      for (let i = 0; i < 25; i++) {
        try {
          ts.record({
            turnId: \`w\${workerId}-t\${i}\`,
            prompt: \`concurrent worker \${workerId} verify src/app.py\`,
            calls: [
              { tool: "readFile", args: { path: "pyproject.toml" }, ok: true },
              { tool: "readFile", args: { path: "src/app.py" }, ok: true }
            ],
            succeeded: true
          });
          ts.readAll();
        } catch (err) {
          errors.push({ iter: i, code: err?.code, message: err?.message ?? String(err) });
        }
      }
      process.stdout.write(JSON.stringify({ workerId, errors }));
    `;

    const workerPromises = Array.from({ length: 10 }, (_, w) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", workerCode, String(w), traceFile], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        });
        spawnedChildren.add(child);
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
        child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        child.on("exit", (code) => {
          spawnedChildren.delete(child);
          if (code !== 0) reject(new Error(`Trace worker ${w} exited ${code}: ${stderr}`));
          else resolve(JSON.parse(stdout));
        });
      })
    );

    const results = await Promise.all(workerPromises);
    const traceErrors = results.flatMap((r) => r.errors.map((e) => ({ workerId: r.workerId, ...e })));
    const rawTraceLines = fs.existsSync(traceFile)
      ? fs.readFileSync(traceFile, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0)
      : [];
    const corruptLines = [];
    for (let i = 0; i < rawTraceLines.length; i++) {
      try {
        JSON.parse(rawTraceLines[i]);
      } catch (err) {
        corruptLines.push({ line: i + 1, raw: rawTraceLines[i].slice(0, 140), error: err.message });
      }
    }
    const leftoverTmp = fs.readdirSync(stateDir).filter((f) => f.includes(".tmp"));

    console.log(
      `[Stress Test 4B-1] TraceStore 10-process (250 writes, maxEntries=25): ` +
        `finalLines=${rawTraceLines.length}, corruptLines=${corruptLines.length}, errors=${traceErrors.length}, leftoverTmp=${leftoverTmp.length}`
    );
    if (corruptLines.length > 0) console.log("  Corrupt lines sample:", JSON.stringify(corruptLines.slice(0, 3)));
    if (traceErrors.length > 0) console.log("  TraceStore errors sample:", JSON.stringify(traceErrors.slice(0, 3)));

    assert.equal(corruptLines.length, 0, `Found ${corruptLines.length} corrupt JSONL lines in traces.jsonl`);
    assert.equal(leftoverTmp.length, 0, `Leftover temp files in stateDir: ${leftoverTmp.join(", ")}`);
    assert.equal(traceErrors.length, 0, `TraceStore threw ${traceErrors.length} error(s): ${JSON.stringify(traceErrors.slice(0, 3))}`);
  });

  it("4B-2: 10 concurrent OS processes hammering ApprovalStore produce valid JSON, 0 EPERM errors, and 0 lost updates", async () => {
    const ws = makeTempDir("crystal-stress-conc-approvals-");
    buildMultiLanguageRepo(ws);
    const stateDir = path.join(ws, ".crystals", "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const crystalModuleUrl = pathToFileURL(path.join(SRC_DIR, "crystal.mjs")).href;

    const workerCode = `
      import { ApprovalStore } from ${JSON.stringify(crystalModuleUrl)};
      const workerId = Number(process.argv[1]);
      const stateDir = process.argv[2];
      const approvals = new ApprovalStore(stateDir);
      const errors = [];
      for (let i = 0; i < 12; i++) {
        try {
          const doc = {
            crystal: "0.2",
            name: \`worker-\${workerId}-crystal\`,
            description: \`Crystal from worker \${workerId} iter \${i}\`,
            source: null,
            triggers: [\`run worker \${workerId}\`],
            inputs: {},
            checks: [],
            data: { iter: i },
            code: { steps: [{ tool: "readFile", args: { path: "VERSION" }, saveAs: "v" }] },
            writes: false,
            confirm: false
          };
          approvals.approve(doc);
          approvals.list();
        } catch (err) {
          errors.push({ iter: i, code: err?.code, message: err?.message ?? String(err) });
        }
      }
      process.stdout.write(JSON.stringify({ workerId, errors }));
    `;

    const workerPromises = Array.from({ length: 10 }, (_, w) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", workerCode, String(w), stateDir], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        });
        spawnedChildren.add(child);
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
        child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        child.on("exit", (code) => {
          spawnedChildren.delete(child);
          if (code !== 0) reject(new Error(`Approval worker ${w} exited ${code}: ${stderr}`));
          else resolve(JSON.parse(stdout));
        });
      })
    );

    const results = await Promise.all(workerPromises);
    const approvalErrors = results.flatMap((r) => r.errors.map((e) => ({ workerId: r.workerId, ...e })));
    const approvalsFile = path.join(stateDir, "approvals.json");
    let validJson = false;
    let survivingWorkers = 0;
    let parseErr = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(approvalsFile, "utf8"));
      validJson = Boolean(parsed && typeof parsed.approvals === "object");
      survivingWorkers = Object.keys(parsed.approvals ?? {}).filter((k) => /^worker-\d+-crystal$/.test(k)).length;
    } catch (err) {
      parseErr = err.message;
    }
    const leftoverTmp = fs.readdirSync(stateDir).filter((f) => f.includes(".tmp"));

    console.log(
      `[Stress Test 4B-2] ApprovalStore 10-process (120 approves + 120 lists): ` +
        `validJson=${validJson}, survivingWorkers=${survivingWorkers}/10, errors=${approvalErrors.length}, leftoverTmp=${leftoverTmp.length}`
    );
    if (approvalErrors.length > 0) console.log("  ApprovalStore errors sample:", JSON.stringify(approvalErrors.slice(0, 3)));

    assert.equal(validJson, true, `approvals.json corrupted: ${parseErr}`);
    assert.equal(leftoverTmp.length, 0, `Leftover temp files in stateDir: ${leftoverTmp.join(", ")}`);
    assert.equal(approvalErrors.length, 0, `ApprovalStore threw ${approvalErrors.length} concurrent write/read error(s): ${JSON.stringify(approvalErrors.slice(0, 3))}`);
    assert.equal(survivingWorkers, 10, `Lost updates detected: only ${survivingWorkers}/10 workers survived in approvals.json`);
  });

  it("4B-3: Live mcp-shim.mjs hammered by 10 concurrent requests (and 5 parallel server instances) produces 0 corrupt JSON/JSONL", async () => {
    const liveWs = makeTempDir("crystal-stress-live-mcp-");
    buildMultiLanguageRepo(liveWs);

    // Part 1: Single live server receiving 10 pipelined concurrent requests
    const client = new StdioMcpClient(liveWs, { extraArgs: ["--allow-exec", "--allow-tool-approvals"] });
    try {
      await client.initialize();
      const reqs = Array.from({ length: 10 }, (_, i) =>
        i % 2 === 0
          ? client.callTool("crystal_mine", {
              turnId: `live-single-${i}`,
              prompt: "live check src/app.py",
              calls: [
                { tool: "readFile", args: { path: "pyproject.toml" }, ok: true },
                { tool: "readFile", args: { path: "src/app.py" }, ok: true }
              ],
              succeeded: true
            })
          : client.callTool("crystal_list", {})
      );
      const responses = await Promise.all(reqs);
      assert.equal(client.protocolErrors.length, 0, `Protocol errors: ${JSON.stringify(client.protocolErrors)}`);
      for (const r of responses) assert.equal(r.ok, true, `Live MCP call failed: ${JSON.stringify(r)}`);
    } finally {
      await client.close();
    }

    // Part 2: 5 separate live mcp-shim.mjs processes hitting the SAME workspace concurrently (2 calls each = 10 concurrent callers)
    const clients = Array.from({ length: 5 }, () => new StdioMcpClient(liveWs, { extraArgs: ["--allow-exec", "--allow-tool-approvals"] }));
    try {
      await Promise.all(clients.map((c) => c.initialize()));
      const multiCalls = clients.flatMap((c, idx) => [
        c.callTool("crystal_mine", {
          turnId: `live-multi-${idx}-a`,
          prompt: `multi check src/utils.py`,
          calls: [
            { tool: "readFile", args: { path: "pyproject.toml" }, ok: true },
            { tool: "readFile", args: { path: "src/utils.py" }, ok: true }
          ],
          succeeded: true
        }),
        c.callTool("crystal_list", {})
      ]);
      const multiRes = await Promise.all(multiCalls);
      for (const r of multiRes) assert.equal(r.ok, true, `Multi-server MCP call failed: ${JSON.stringify(r)}`);
      for (const c of clients) assert.equal(c.protocolErrors.length, 0);
    } finally {
      await Promise.all(clients.map((c) => c.close()));
    }

    const liveTracePath = path.join(liveWs, ".crystals", "state", "traces.jsonl");
    const liveLines = fs.readFileSync(liveTracePath, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
    const corrupt = [];
    for (let i = 0; i < liveLines.length; i++) {
      try {
        JSON.parse(liveLines[i]);
      } catch (err) {
        corrupt.push({ line: i + 1, error: err.message });
      }
    }
    console.log(
      `[Stress Test 4B-3] Live mcp-shim.mjs concurrency (10 pipelined + 5 parallel servers x 2 calls): ` +
        `traceLines=${liveLines.length}/10, corruptLines=${corrupt.length}`
    );
    assert.equal(corrupt.length, 0, `Corrupt lines in live MCP traces.jsonl: ${JSON.stringify(corrupt)}`);
    assert.equal(liveLines.length, 10, `Expected 10 trace lines, got ${liveLines.length}`);
  });
});
