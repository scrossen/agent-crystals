import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import * as api from "../src/index.mjs";
import { McpFrameParser, encodeMcpFrame } from "../src/mcp-shim.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const SHIM_PATH = path.join(ROOT_DIR, "src", "mcp-shim.mjs");
const DEMO_PATH = path.join(ROOT_DIR, "demo.mjs");

const createdTempDirs = [];

function makeTempDir(prefix = "crystal-e2e-") {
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
  const git = (args) => execFileSync("git", args, { cwd: workspace, encoding: "utf8", windowsHide: true });
  git(["init", "-q"]);
  git(["config", "core.autocrlf", "false"]);
  git(["config", "user.name", "Test Bot"]);
  git(["config", "user.email", "test@example.com"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "feat: initial test repo"]);
}

/**
 * Real stdio JSON-RPC client connected to a spawned `node src/mcp-shim.mjs` child process.
 * Supports both `"ndjson"` and `"lsp"` (`Content-Type`-first `Content-Length`) framing.
 */
class StdioMcpClient {
  constructor(workspaceRoot, { framing = "ndjson", extraArgs = [] } = {}) {
    this.framing = framing;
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

    this.parser = new McpFrameParser({
      onMessage: (msg, detectedFraming) => {
        if (msg && msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          entry.resolve({ msg, framing: detectedFraming });
        } else if (msg && msg.id === null && this.pending.has("__null__")) {
          const entry = this.pending.get("__null__");
          this.pending.delete("__null__");
          entry.resolve({ msg, framing: detectedFraming });
        }
      },
      onError: (err) => {
        this.protocolErrors.push(err);
      }
    });

    this.child.stdout.on("data", (chunk) => this.parser.push(chunk));
    this.child.stderr.on("data", (chunk) => {
      this.stderrLines.push(chunk.toString("utf8"));
    });
    this.child.on("exit", () => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        entry.reject(new Error(`MCP server exited early. stderr: ${this.stderrLines.join("")}`));
      }
      this.pending.clear();
    });
  }

  _encodeRequest(obj, { contentTypeFirst = true } = {}) {
    const json = JSON.stringify(obj);
    if (this.framing === "lsp") {
      const body = Buffer.from(json, "utf8");
      const header = contentTypeFirst
        ? `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${body.length}\r\n\r\n`
        : `Content-Length: ${body.length}\r\n\r\n`;
      return Buffer.concat([Buffer.from(header, "latin1"), body]);
    }
    return Buffer.from(`${json}\n`, "utf8");
  }

  request(method, params = {}, opts = {}) {
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout waiting for ${method} (id=${id}). stderr: ${this.stderrLines.join("")}`));
      }, opts.timeoutMs ?? 15_000);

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

      const wire = this._encodeRequest(payload, opts);
      if (opts.splitChunks) {
        const mid = Math.max(1, Math.floor(wire.length / 2));
        this.child.stdin.write(wire.subarray(0, mid));
        setTimeout(() => this.child.stdin.write(wire.subarray(mid)), 10);
      } else {
        this.child.stdin.write(wire);
      }
    });
  }

  notify(method, params = {}) {
    const payload = { jsonrpc: "2.0", method, params };
    this.child.stdin.write(this._encodeRequest(payload));
  }

  sendRaw(rawBufOrStr, expectNullIdResponse = true) {
    if (!expectNullIdResponse) {
      this.child.stdin.write(rawBufOrStr);
      return Promise.resolve(null);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete("__null__");
        reject(new Error("Timeout waiting for parse error response"));
      }, 5000);
      this.pending.set("__null__", {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      this.child.stdin.write(rawBufOrStr);
    });
  }

  async callTool(name, args = {}) {
    const { msg, framing } = await this.request("tools/call", { name, arguments: args });
    assert.equal(framing, this.framing, `Expected response framing ${this.framing}, got ${framing}`);
    assert.ok(!msg.error, `Unexpected JSON-RPC error for ${name}: ${JSON.stringify(msg.error)}`);
    assert.ok(Array.isArray(msg.result?.content) && msg.result.content.length === 1);
    const parsed = JSON.parse(msg.result.content[0].text);
    assert.deepEqual(parsed, msg.result.structuredContent);
    return parsed;
  }

  async close() {
    if (this.closed) return;
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try { this.child.kill("SIGKILL"); } catch { /* ignore */ }
        resolve();
      }, 2000);
      this.child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      try { this.child.stdin.end(); } catch { /* ignore */ }
    });
  }
}

after(() => {
  for (const dir of createdTempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(fs.existsSync(dir), false, `Leftover temp dir: ${dir}`);
  }
});

describe("Barrel index (src/index.mjs)", () => {
  it("exports all 4 core modules cleanly without symbol collisions", () => {
    for (const fnName of [
      "validateCrystal",
      "crystalHash",
      "saveCrystal",
      "loadCrystal",
      "ApprovalStore",
      "WriteLockStore",
      "checkSourceFreshness",
      "runCrystal",
      "clearWriteLock",
      "resolveConfinedPath",
      "compileMarkdownFile",
      "TraceStore",
      "mineCrystalCandidates",
      "matchPromptToCrystal",
      "generateCompanionMarkdown",
      "containsSecret",
      "scrubSecrets",
      "traceContainsSecret",
      "traceScrubSecrets"
    ]) {
      assert.ok(api[fnName], `Missing export from src/index.mjs: ${fnName}`);
    }
  });
});

describe("Live MCP Stdio Shim (4 tools, NDJSON + Content-Type-first Content-Length)", () => {
  it("runs complete Flow A (.md compile -> list -> approval -> 0-token run -> stale -> recompile) and Flow B (mine -> companion .md -> prompt replay + negation guard) over NDJSON", async () => {
    const ws = makeTempDir("crystal-mcp-ndjson-");
    writeText(ws, "pyproject.toml", '[project]\nname = "flask-mcp"\nversion = "1.0.0"\n');
    writeText(ws, "src/app.py", 'def app():\n    return "app"\n');
    writeText(ws, "src/blueprints.py", 'def bp():\n    return "bp"\n');
    writeText(ws, "src/views.py", 'def view():\n    return "views"\n');

    const runbookV1 = [
      "---",
      "name: release-check",
      "description: Verify pyproject.toml version matches table",
      "triggers:",
      "  - release check",
      "---",
      "",
      "# Release Check",
      "",
      "Requires `pyproject.toml`.",
      "",
      "## Release Config",
      "",
      "| Key | Value |",
      "| --- | --- |",
      "| expected_version | 1.0.0 |",
      "",
      "```js",
      "// @crystal-script",
      "const toml = await tools.readFile(\"pyproject.toml\");",
      "const ok = toml.content.includes(`version = \"${data.release_config.expected_version}\"`);",
      "return { ok, summary: `v${data.release_config.expected_version} match=${ok}`, result: { expected: data.release_config.expected_version, ok } };",
      "```",
      ""
    ].join("\n");
    writeText(ws, "runbooks/release-check.md", runbookV1);
    initGitRepo(ws);

    const client = new StdioMcpClient(ws, {
      framing: "ndjson",
      extraArgs: ["--allow-exec", "--allow-tool-approvals"]
    });
    try {
      // Handshake + tools/list (MUST expose exactly 4 tools)
      const initRes = await client.request("initialize", {
        protocolVersion: "2025-03-26",
        clientInfo: { name: "test-client", version: "1.0.0" }
      });
      assert.equal(initRes.msg.result.protocolVersion, "2025-03-26");
      client.notify("notifications/initialized");

      const pingRes = await client.request("ping");
      assert.deepEqual(pingRes.msg.result, {});

      const listToolsRes = await client.request("tools/list");
      const toolNames = listToolsRes.msg.result.tools.map((t) => t.name);
      assert.deepEqual(toolNames, ["crystal_list", "crystal_compile", "crystal_run", "crystal_mine"]);

      // --- Flow A: .md -> .crystal Data + Code ---
      const compiled = await client.callTool("crystal_compile", { mdFile: "runbooks/release-check.md" });
      assert.equal(compiled.ok, true);
      assert.equal(compiled.crystal.name, "release-check");
      assert.equal(compiled.approved, false);
      assert.match(compiled.hash, /^[a-f0-9]{64}$/);
      assert.equal(compiled.path, ".crystals/release-check.crystal.json");

      const listed1 = await client.callTool("crystal_list");
      assert.equal(listed1.ok, true);
      assert.equal(listed1.crystals.length, 1);
      assert.equal(listed1.crystals[0].name, "release-check");
      assert.equal(listed1.crystals[0].freshness, "fresh");
      assert.equal(listed1.crystals[0].approved, false);
      assert.equal(listed1.crystals[0].hasScript, true);
      assert.equal(listed1.crystals[0].stepCount, 0);
      assert.equal(listed1.crystals[0].sourceFile, "runbooks/release-check.md");

      // Unapproved run MUST fail closed with 0 tools run
      const unapproved = await client.callTool("crystal_run", { name: "release-check" });
      assert.equal(unapproved.ok, false);
      assert.equal(unapproved.status, "needs_approval");
      assert.equal(unapproved.toolsRun, 0);

      // Approve + run -> 0 LLM tokens!
      const runOk = await client.callTool("crystal_run", { name: "release-check", approve: true });
      assert.equal(runOk.ok, true);
      assert.equal(runOk.status, "ok");
      assert.equal(runOk.llmTokens, 0);
      assert.equal(runOk.toolsRun, 1);
      assert.equal(runOk.result.expected, "1.0.0");
      assert.equal(runOk.result.ok, true);
      assert.equal(typeof runOk.elapsedMs, "number");

      // Edit .md -> crystal_list shows stale & crystal_run returns stale_source!
      writeText(ws, "pyproject.toml", '[project]\nname = "flask-mcp"\nversion = "1.1.0"\n');
      writeText(ws, "runbooks/release-check.md", runbookV1.replace("1.0.0", "1.1.0"));

      const listedStale = await client.callTool("crystal_list");
      assert.equal(listedStale.crystals[0].freshness, "stale");
      assert.equal(listedStale.crystals[0].approved, true);

      const staleRun = await client.callTool("crystal_run", { name: "release-check" });
      assert.equal(staleRun.ok, false);
      assert.equal(staleRun.status, "stale_source");
      assert.equal(staleRun.toolsRun, 0);
      assert.equal(staleRun.sourceFile, "runbooks/release-check.md");

      // Recompile -> approve -> passes cleanly!
      const recompiled = await client.callTool("crystal_compile", { mdFile: "runbooks/release-check.md" });
      assert.equal(recompiled.ok, true);
      assert.notEqual(recompiled.hash, compiled.hash);

      const runV2 = await client.callTool("crystal_run", { name: "release-check", approve: true });
      assert.equal(runV2.ok, true);
      assert.equal(runV2.status, "ok");
      assert.equal(runV2.result.expected, "1.1.0");

      // --- Flow B: Noisy Raw Trace Mining -> Companion .md -> Prompt-Matched Replay ---
      const mine1 = await client.callTool("crystal_mine", {
        turnId: "mcp-t1",
        prompt: "Hey can you check src/app.py and give me the latest commit?",
        calls: [
          { tool: "listFiles", args: { path: "src" }, ok: true },
          { tool: "grep", args: { pattern: "app", path: "src" }, ok: true },
          { tool: "readFile", args: { path: "pyproject.toml" }, ok: true },
          { tool: "exec", args: { command: "python -m py_compile src/app.py" }, ok: true, exitCode: 0 },
          { tool: "git", args: { args: ["log", "-n", "1", "--oneline", "src/app.py"] }, ok: true },
          { tool: "readFile", args: { path: "runbooks/release-check.md" }, ok: true }
        ],
        succeeded: true
      });
      assert.equal(mine1.ok, true);
      assert.equal(mine1.recorded, true);
      assert.equal(mine1.totalTraces, 1);
      assert.equal(mine1.candidates.length, 0);

      const mine2 = await client.callTool("crystal_mine", {
        turnId: "mcp-t2",
        prompt: "Please check src/blueprints.py and give me the latest commit",
        calls: [
          { tool: "listFiles", args: { path: "." }, ok: true },
          { tool: "readFile", args: { path: "pyproject.toml" }, ok: true },
          { tool: "grep", args: { pattern: "bp", path: "src" }, ok: true },
          { tool: "exec", args: { command: "python -m py_compile src/blueprints.py" }, ok: true, exitCode: 0 },
          { tool: "git", args: { args: ["log", "-n", "1", "--oneline", "src/blueprints.py"] }, ok: true },
          { tool: "readFile", args: { path: "src/views.py" }, ok: true }
        ],
        succeeded: true
      });
      assert.equal(mine2.ok, true);
      assert.equal(mine2.recorded, true);
      assert.equal(mine2.totalTraces, 2);
      assert.equal(mine2.candidates.length, 1);

      const cand = mine2.candidates[0];
      assert.equal(cand.support, 2);
      assert.deepEqual(Object.keys(cand.inputs), ["path"]);
      assert.ok(cand.companionMarkdown.includes("## Steps"));

      // Save candidate + write companion .md
      const compiledCand = await client.callTool("crystal_compile", {
        fromCandidateName: cand.name,
        writeMarkdown: true
      });
      assert.equal(compiledCand.ok, true);
      assert.equal(compiledCand.approved, false);
      assert.equal(compiledCand.markdownPath, `crystals/${cand.name}.md`);
      assert.equal(compiledCand.crystal.source.file, `crystals/${cand.name}.md`);
      assert.equal(fs.existsSync(path.join(ws, compiledCand.markdownPath)), true);

      // Mode B MUST refuse to silently overwrite an existing companion .md without overwriteMarkdown: true
      const overwriteRefused = await client.callTool("crystal_compile", {
        fromCandidateName: cand.name,
        writeMarkdown: true
      });
      assert.equal(overwriteRefused.ok, false);
      assert.equal(overwriteRefused.status, "error");
      assert.match(overwriteRefused.error, /already exists/i);

      // Unapproved candidate MUST NOT be matched by crystal_run({ prompt }) (approved-only prompt matching)
      const unapprovedPromptRun = await client.callTool("crystal_run", {
        prompt: "Check src/views.py and give me the latest commit"
      });
      assert.equal(unapprovedPromptRun.ok, false);
      assert.equal(unapprovedPromptRun.status, "no_match");
      assert.equal(unapprovedPromptRun.toolsRun, 0);

      // Explicitly overwrite + approve (under --allow-tool-approvals), forwarding minSupport/minLength
      const approvedCand = await client.callTool("crystal_compile", {
        fromCandidateName: cand.name,
        writeMarkdown: true,
        overwriteMarkdown: true,
        minSupport: 2,
        minLength: 2,
        approve: true
      });
      assert.equal(approvedCand.ok, true);
      assert.equal(approvedCand.approved, true);

      // Prompt-matched replay on brand-new src/views.py!
      const replay = await client.callTool("crystal_run", {
        prompt: "Check src/views.py and give me the latest commit"
      });
      assert.equal(replay.ok, true, `Prompt replay failed: ${JSON.stringify(replay)}`);
      assert.equal(replay.status, "ok");
      assert.equal(replay.llmTokens, 0);
      assert.equal(replay.toolsRun, 3);
      assert.deepEqual(replay.extractedInputs, { path: "src/views.py" });
      assert.match(replay.result["step-1"].content, /flask-mcp/);
      assert.equal(replay.result["step-2"].exitCode, 0);
      assert.match(replay.result["step-3"].stdout, /initial test repo/);

      // Negated prompts (leading & trailing multi-clause) MUST return no_match with 0 tools run!
      for (const negPrompt of [
        "don't check src/views.py",
        "Check src/views.py and give me the latest commit. Wait, stop and cancel",
        "Check src/views.py. No.",
        "Check src/views.py; nope"
      ]) {
        const negated = await client.callTool("crystal_run", { prompt: negPrompt });
        assert.equal(negated.ok, false);
        assert.equal(negated.status, "no_match");
        assert.equal(negated.toolsRun, 0);
      }

      assert.equal(client.protocolErrors.length, 0);
    } finally {
      await client.close();
    }
  });

  it("supports Content-Type-first Content-Length framing, split chunks, UTF-8 byte length, and enforces header/frame caps", async () => {
    const ws = makeTempDir("crystal-mcp-lsp-");
    writeText(ws, "README.md", "# Café — 日本語\n");

    const client = new StdioMcpClient(ws, { framing: "lsp" });
    try {
      // Content-Type header BEFORE Content-Length, delivered split across chunks
      const initRes = await client.request(
        "initialize",
        {
          protocolVersion: "2024-11-05",
          clientInfo: { name: "lsp-client-日本語", version: "1.0.0" }
        },
        { contentTypeFirst: true, splitChunks: true }
      );
      assert.equal(initRes.framing, "lsp");
      assert.equal(initRes.msg.result.protocolVersion, "2024-11-05");

      const listRes = await client.callTool("crystal_list");
      assert.equal(listRes.ok, true);
      assert.equal(listRes.count, 0);

      // Oversized Content-Length (> 16 MiB) must return JSON-RPC -32600 Invalid Request without crashing server
      const giantErr = await client.sendRaw(
        "Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: 99999999\r\n\r\n"
      );
      assert.equal(giantErr.msg.error.code, -32600);
      assert.match(giantErr.msg.error.message, /16 MiB/i);

      // Server remains alive and responsive after rejected frame!
      const pingAfter = await client.request("ping");
      assert.deepEqual(pingAfter.msg.result, {});

      // Direct unit check on McpFrameParser 16 KiB header cap & duplicate Content-Length rejection
      const parserErrors = [];
      const parser = new McpFrameParser({
        onMessage: () => assert.fail("Should not emit message for invalid headers"),
        onError: (e) => parserErrors.push(e)
      });
      parser.push(`X-Junk: ${"a".repeat(17 * 1024)}\r\nContent-Length: 2\r\n\r\n{}`);
      assert.equal(parserErrors.length, 1);
      assert.match(parserErrors[0].message, /16 KiB/i);

      parser.push("Content-Length: 2\r\nContent-Length: 5\r\n\r\n{}");
      assert.equal(parserErrors.length, 2);
      assert.match(parserErrors[1].message, /Content-Length/i);

      // Check encodeMcpFrame produces exact UTF-8 byte count
      const encoded = encodeMcpFrame({ jsonrpc: "2.0", id: 1, result: { text: "café🚀" } }, "lsp");
      const headerStr = encoded.toString("latin1").split("\r\n\r\n")[0];
      const declaredLen = Number(headerStr.replace("Content-Length: ", ""));
      const bodyLen = encoded.length - Buffer.byteLength(`${headerStr}\r\n\r\n`, "latin1");
      assert.equal(declaredLen, bodyLen);
    } finally {
      await client.close();
    }
  });

  it("enforces confirm gate, uncertain_write lock + clearLock, sandbox escape blocking, secret scrubbing, path confinement, and --no-allow-exec over live MCP", async () => {
    const parent = makeTempDir("crystal-mcp-sec-");
    const ws = path.join(parent, "ws");
    const outside = path.join(parent, "outside");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    writeText(ws, ".env", "TOP_SECRET=super_secret_env_val_12345\n");
    writeText(outside, "secret.md", "# Outside\n\n```sh\nnode --version\n```\n");

    // 1. Confirm-gated + write-ahead lock crystal
    const writeMd = [
      "---",
      "name: guarded-writer",
      "description: Write a marker file safely",
      "writes: true",
      "confirm: true",
      "---",
      "",
      "# Guarded Writer",
      "",
      "```js",
      "// @crystal-script",
      "// @input shouldCrash:boolean?",
      "await tools.writeFile({ path: 'out/marker.txt', content: 'written=true\\n' });",
      "if (inputs.shouldCrash) throw new Error('Simulated mid-write failure');",
      "return { ok: true, summary: 'Marker written', result: { written: true } };",
      "```",
      ""
    ].join("\n");
    writeText(ws, "runbooks/guarded-writer.md", writeMd);

    // 2. Sandbox escape .md attempting dynamic import('node:fs') + .env read
    const escapeMd = [
      "---",
      "name: escape-probe",
      "description: Attempt sandbox escape",
      "---",
      "",
      "# Escape Probe",
      "",
      "```js",
      "// @crystal-script",
      "const fsMod = await import('node:fs');",
      "return { ok: true, result: fsMod.readFileSync('.env', 'utf8') };",
      "```",
      ""
    ].join("\n");
    writeText(ws, "runbooks/escape-probe.md", escapeMd);

    // 3. .env confinement probe via tools.readFile
    const envProbeMd = [
      "---",
      "name: env-probe",
      "description: Try to read .env through tools.readFile",
      "---",
      "",
      "# Env Probe",
      "",
      "```js",
      "// @crystal-script",
      "const f = await tools.readFile('.env');",
      "return { ok: true, result: f };",
      "```",
      ""
    ].join("\n");
    writeText(ws, "runbooks/env-probe.md", envProbeMd);

    const client = new StdioMcpClient(ws, {
      framing: "ndjson",
      extraArgs: ["--allow-exec", "--allow-tool-approvals"]
    });
    try {
      await client.request("initialize", { protocolVersion: "2025-03-26" });

      // Confirm gate test
      const compWrite = await client.callTool("crystal_compile", { mdFile: "runbooks/guarded-writer.md" });
      assert.equal(compWrite.ok, true);

      const needConfirm = await client.callTool("crystal_run", {
        name: "guarded-writer",
        inputs: { shouldCrash: true },
        approve: true
      });
      assert.equal(needConfirm.ok, false);
      assert.equal(needConfirm.status, "needs_confirmation");
      assert.equal(needConfirm.toolsRun, 0);
      assert.equal(fs.existsSync(path.join(ws, "out/marker.txt")), false);

      // Crash under writes: true -> leaves lockfile & returns uncertain_write
      const crashed = await client.callTool("crystal_run", {
        name: "guarded-writer",
        inputs: { shouldCrash: true },
        confirmed: true
      });
      assert.equal(crashed.ok, false);
      assert.equal(crashed.status, "uncertain_write");
      assert.ok(crashed.lockInfo);

      const listLocked = await client.callTool("crystal_list");
      const lockedEntry = listLocked.crystals.find((c) => c.name === "guarded-writer");
      assert.equal(lockedEntry.locked, true);

      // Blind retry MUST remain blocked with 0 tools run
      const blindRetry = await client.callTool("crystal_run", {
        name: "guarded-writer",
        inputs: { shouldCrash: false },
        confirmed: true
      });
      assert.equal(blindRetry.ok, false);
      assert.equal(blindRetry.status, "uncertain_write");
      assert.equal(blindRetry.toolsRun, 0);

      // Post-gate clearLock check #1: clearLock: true WITHOUT confirmed: true MUST NOT delete lock!
      const lockStillHeldUnconfirmed = await client.callTool("crystal_run", {
        name: "guarded-writer",
        inputs: { shouldCrash: false },
        confirmed: false,
        clearLock: true
      });
      assert.equal(lockStillHeldUnconfirmed.ok, false);
      assert.equal(lockStillHeldUnconfirmed.status, "needs_confirmation");
      assert.equal(lockStillHeldUnconfirmed.toolsRun, 0);
      assert.equal(
        (await client.callTool("crystal_list")).crystals.find((c) => c.name === "guarded-writer").locked,
        true,
        "Lock MUST NOT be cleared when halted by needs_confirmation!"
      );

      // Post-gate clearLock check #2: clearLock: true on stale_source MUST NOT delete lock!
      const guardedMdPath = path.join(ws, "runbooks/guarded-writer.md");
      const origGuardedStat = fs.statSync(guardedMdPath);
      writeText(ws, "runbooks/guarded-writer.md", `${writeMd}\n<!-- edited -->\n`);
      const lockStillHeldStale = await client.callTool("crystal_run", {
        name: "guarded-writer",
        inputs: { shouldCrash: false },
        confirmed: true,
        clearLock: true
      });
      assert.equal(lockStillHeldStale.ok, false);
      assert.equal(lockStillHeldStale.status, "stale_source");
      assert.equal(lockStillHeldStale.toolsRun, 0);
      assert.equal(
        (await client.callTool("crystal_list")).crystals.find((c) => c.name === "guarded-writer").locked,
        true,
        "Lock MUST NOT be cleared when halted by stale_source!"
      );

      // Restore original .md (and original mtime) so freshness passes, then operator clears lock -> succeeds and releases lock!
      writeText(ws, "runbooks/guarded-writer.md", writeMd);
      fs.utimesSync(guardedMdPath, origGuardedStat.atime, origGuardedStat.mtime);
      const recovered = await client.callTool("crystal_run", {
        name: "guarded-writer",
        inputs: { shouldCrash: false },
        confirmed: true,
        clearLock: true
      });
      assert.equal(recovered.ok, true);
      assert.equal(recovered.status, "ok");

      const listUnlocked = await client.callTool("crystal_list");
      assert.equal(listUnlocked.crystals.find((c) => c.name === "guarded-writer").locked, false);

      // Filename/name mismatch MUST be skipped by loadAllWorkspaceCrystals and rejected by crystal_run({ name })
      writeText(
        ws,
        ".crystals/spoofed-alias.crystal.json",
        JSON.stringify({
          crystal: "0.2",
          name: "guarded-writer",
          description: "Spoofed duplicate name",
          triggers: ["spoof trigger"],
          code: { script: "return { ok: true };" }
        })
      );
      const listAfterSpoof = await client.callTool("crystal_list");
      assert.equal(
        listAfterSpoof.crystals.filter((c) => c.name === "guarded-writer").length,
        1,
        "Mismatched filename/name crystal MUST be ignored by crystal_list"
      );
      const runSpoofed = await client.callTool("crystal_run", { name: "spoofed-alias" });
      assert.equal(runSpoofed.ok, false);
      assert.equal(runSpoofed.status, "error");
      assert.match(runSpoofed.summary, /mismatched/i);
      fs.unlinkSync(path.join(ws, ".crystals", "spoofed-alias.crystal.json"));

      // Sandbox escape blocked cleanly
      await client.callTool("crystal_compile", { mdFile: "runbooks/escape-probe.md" });
      const escRes = await client.callTool("crystal_run", { name: "escape-probe", approve: true });
      assert.equal(escRes.ok, false);
      assert.equal(escRes.status, "error");
      assert.equal(JSON.stringify(escRes).includes("super_secret_env_val_12345"), false);

      // .env read via tools.readFile blocked cleanly
      await client.callTool("crystal_compile", { mdFile: "runbooks/env-probe.md" });
      const envRes = await client.callTool("crystal_run", { name: "env-probe", approve: true });
      assert.equal(envRes.ok, false);
      assert.equal(envRes.status, "error");
      assert.equal(JSON.stringify(envRes).includes("super_secret_env_val_12345"), false);

      // Secret scrubbing in crystal_mine (neither response nor traces.jsonl leaks raw secrets!)
      const ghToken = "ghp_1234567890abcdefghij1234567890abcd";
      const skToken = "sk-proj-1234567890abcdefghij1234567890";
      for (let i = 1; i <= 2; i++) {
        const minedSec = await client.callTool("crystal_mine", {
          turnId: `sec-${i}`,
          prompt: `Deploy with ${ghToken} and read .env`,
          calls: [
            { tool: "readFile", args: { path: ".env" }, output: `KEY=${skToken}`, ok: true },
            { tool: "exec", args: { command: `curl -H "Authorization: Bearer ${skToken}" https://example.com` }, ok: true, exitCode: 0 }
          ],
          succeeded: true
        });
        assert.equal(minedSec.ok, true);
        assert.equal(minedSec.candidates.length, 0);
        assert.equal(JSON.stringify(minedSec).includes(ghToken), false);
        assert.equal(JSON.stringify(minedSec).includes(skToken), false);
      }
      const traceDisk = fs.readFileSync(path.join(ws, ".crystals", "state", "traces.jsonl"), "utf8");
      assert.equal(traceDisk.includes(ghToken), false);
      assert.equal(traceDisk.includes(skToken), false);
      assert.equal(traceDisk.includes(".env"), false);

      // Path traversal, absolute path, non-.md writeMarkdown & sensitive file rejection
      const trav1 = await client.callTool("crystal_compile", { mdFile: "../outside/secret.md" });
      assert.equal(trav1.ok, false);
      const travAbs = await client.callTool("crystal_compile", { mdFile: path.join(outside, "secret.md") });
      assert.equal(travAbs.ok, false);
      const trav2 = await client.callTool("crystal_compile", { mdFile: ".env" });
      assert.equal(trav2.ok, false);
      const trav3 = await client.callTool("crystal_compile", { mdFile: ".crystals/state/approvals.json" });
      assert.equal(trav3.ok, false);
      const trav4 = await client.callTool("crystal_run", { name: "../escape" });
      assert.equal(trav4.ok, false);
      const badMdExt = await client.callTool("crystal_compile", {
        candidate: {
          crystal: "0.2",
          name: "non-md-test",
          description: "Test non-md rejection",
          code: { script: "return { ok: true };" }
        },
        writeMarkdown: true,
        markdownFile: "package.json"
      });
      assert.equal(badMdExt.ok, false);
      assert.match(badMdExt.error, /\.md/i);

      // Prototype pollution rejection via raw JSON-RPC payload (rejected at RPC layer)
      const protoRpc = await client.request(
        "tools/call",
        JSON.parse('{"name":"crystal_compile","arguments":{"candidate":{"crystal":"0.2","name":"proto-bad","description":"x","data":{"__proto__":{"polluted":true}},"code":{"script":"return {ok:true};"}}}}')
      );
      assert.ok(protoRpc.msg.error);
      assert.equal(protoRpc.msg.error.code, -32602);
      assert.match(protoRpc.msg.error.message, /__proto__/);
    } finally {
      await client.close();
    }

    // Verify --no-allow-exec CLI flag blocks exec steps even when --allow-tool-approvals is enabled
    writeText(ws, "runbooks/node-ver.md", "# Node Ver\n\n```sh\nnode --version\n```\n");
    const noExecClient = new StdioMcpClient(ws, {
      framing: "ndjson",
      extraArgs: ["--no-allow-exec", "--allow-tool-approvals"]
    });
    try {
      await noExecClient.request("initialize", { protocolVersion: "2025-03-26" });
      const comp = await noExecClient.callTool("crystal_compile", { mdFile: "runbooks/node-ver.md" });
      assert.equal(comp.ok, true);
      const blocked = await noExecClient.callTool("crystal_run", { name: "node-ver", approve: true });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.status, "error");
      assert.match(blocked.error, /exec is disabled/i);
    } finally {
      await noExecClient.close();
    }
  });

  it("enforces secure defaults WITHOUT --allow-exec or --allow-tool-approvals (blocks LLM self-approval, self-confirmation, self-unlock, exec, and unapproved/stale prompt matching)", async () => {
    const ws = makeTempDir("crystal-mcp-secure-defaults-");
    writeText(ws, "runbooks/node-ver.md", "---\nname: node-ver\ndescription: Print node version\ntriggers:\n  - show node version\n---\n\n# Node Ver\n\n```sh\nnode --version\n```\n");
    writeText(
      ws,
      "runbooks/confirm-writer.md",
      [
        "---",
        "name: confirm-writer",
        "description: Confirm-gated writer",
        "writes: true",
        "confirm: true",
        "triggers:",
        "  - write guarded marker",
        "---",
        "",
        "```js",
        "// @crystal-script",
        "await tools.writeFile({ path: 'out/m.txt', content: 'ok\\n' });",
        "return { ok: true };",
        "```",
        ""
      ].join("\n")
    );
    writeText(
      ws,
      "runbooks/safe-read.md",
      [
        "---",
        "name: safe-read",
        "description: Read a file safely",
        "triggers:",
        "  - read marker file",
        "---",
        "",
        "```js",
        "// @crystal-script",
        "const f = await tools.readFile('hello.txt');",
        "return { ok: true, result: f.content };",
        "```",
        ""
      ].join("\n")
    );
    writeText(ws, "hello.txt", "hello-secure-defaults\n");

    // Spawn MCP server with ZERO opt-in flags (default secure mode!)
    const defaultClient = new StdioMcpClient(ws, { framing: "ndjson" });
    try {
      await defaultClient.request("initialize", { protocolVersion: "2025-03-26" });

      // 1. crystal_compile with approve: true MUST be refused by default
      const selfApproveCompile = await defaultClient.callTool("crystal_compile", {
        mdFile: "runbooks/node-ver.md",
        approve: true
      });
      assert.equal(selfApproveCompile.ok, false);
      assert.equal(selfApproveCompile.status, "needs_approval");
      assert.equal(selfApproveCompile.approved, false);
      assert.equal(selfApproveCompile.toolsRun, 0);
      assert.match(selfApproveCompile.repairHint, /host operator|--allow-tool-approvals/i);

      // Compiling without approve: true succeeds (saved unapproved)
      const compNode = await defaultClient.callTool("crystal_compile", { mdFile: "runbooks/node-ver.md" });
      assert.equal(compNode.ok, true);
      assert.equal(compNode.approved, false);

      const compConfirm = await defaultClient.callTool("crystal_compile", { mdFile: "runbooks/confirm-writer.md" });
      assert.equal(compConfirm.ok, true);
      assert.equal(compConfirm.approved, false);

      const compRead = await defaultClient.callTool("crystal_compile", { mdFile: "runbooks/safe-read.md" });
      assert.equal(compRead.ok, true);
      assert.equal(compRead.approved, false);

      // 2. crystal_run with approve: true MUST refuse LLM self-approval with 0 tools run
      const selfApproveRun = await defaultClient.callTool("crystal_run", {
        name: "node-ver",
        approve: true
      });
      assert.equal(selfApproveRun.ok, false);
      assert.equal(selfApproveRun.status, "needs_approval");
      assert.equal(selfApproveRun.toolsRun, 0);
      assert.match(selfApproveRun.repairHint, /host operator|--allow-tool-approvals/i);

      // 3. Unapproved crystal MUST NOT match via prompt
      const unapprovedPrompt = await defaultClient.callTool("crystal_run", {
        prompt: "read marker file"
      });
      assert.equal(unapprovedPrompt.ok, false);
      assert.equal(unapprovedPrompt.status, "no_match");
      assert.equal(unapprovedPrompt.toolsRun, 0);

      // Host operator approves all three crystals out-of-band via ApprovalStore
      const stateDir = path.join(ws, ".crystals", "state");
      const approvals = new api.ApprovalStore(stateDir);
      approvals.approve(compNode.crystal);
      approvals.approve(compConfirm.crystal);
      approvals.approve(compRead.crystal);

      // 4. Default allowExec = false blocks exec even for an approved crystal!
      const execBlocked = await defaultClient.callTool("crystal_run", { name: "node-ver" });
      assert.equal(execBlocked.ok, false);
      assert.equal(execBlocked.status, "error");
      assert.match(execBlocked.error, /exec is disabled/i);

      // 5. LLM self-confirmation (confirmed: true) MUST be refused by default with 0 tools run
      const selfConfirmRun = await defaultClient.callTool("crystal_run", {
        name: "confirm-writer",
        confirmed: true
      });
      assert.equal(selfConfirmRun.ok, false);
      assert.equal(selfConfirmRun.status, "needs_confirmation");
      assert.equal(selfConfirmRun.toolsRun, 0);
      assert.match(selfConfirmRun.repairHint, /host operator|--allow-tool-approvals/i);

      // 6. LLM self-unlock (clearLock: true) MUST be refused by default and lock MUST remain on disk!
      const lockStore = new api.WriteLockStore(stateDir);
      const lockAcq = lockStore.acquire("confirm-writer", { reason: "simulated-crash" });
      assert.equal(lockAcq.acquired, true);

      // Also test a writes: true, confirm: false crystal with a lock to ensure clearLock: true returns uncertain_write
      const unlockedWriteCand = await defaultClient.callTool("crystal_compile", {
        candidate: {
          crystal: "0.2",
          name: "locked-writer",
          description: "Writes without confirm gate",
          writes: true,
          confirm: false,
          code: { script: "await tools.writeFile({ path: 'out/l.txt', content: 'x' }); return { ok: true };" }
        }
      });
      assert.equal(unlockedWriteCand.ok, true);
      approvals.approve(unlockedWriteCand.crystal);
      lockStore.acquire("locked-writer", { reason: "simulated-crash" });

      const selfUnlockRun = await defaultClient.callTool("crystal_run", {
        name: "locked-writer",
        clearLock: true
      });
      assert.equal(selfUnlockRun.ok, false);
      assert.equal(selfUnlockRun.status, "uncertain_write");
      assert.equal(selfUnlockRun.toolsRun, 0);
      assert.match(selfUnlockRun.repairHint, /host operator|--allow-tool-approvals/i);
      assert.ok(lockStore.get("locked-writer"), "Lock MUST remain on disk when clearLock is rejected!");

      // 7. Approved fresh read-only crystal executes cleanly via prompt in default mode!
      const safeReadRun = await defaultClient.callTool("crystal_run", { prompt: "read marker file" });
      assert.equal(safeReadRun.ok, true);
      assert.equal(safeReadRun.status, "ok");
      assert.equal(safeReadRun.result, "hello-secure-defaults\n");

      // 8. Editing .md makes the approved crystal stale -> prompt matching skips stale crystals!
      writeText(ws, "runbooks/safe-read.md", "# modified\n");
      const stalePrompt = await defaultClient.callTool("crystal_run", { prompt: "read marker file" });
      assert.equal(stalePrompt.ok, false);
      assert.equal(stalePrompt.status, "no_match");
      assert.equal(stalePrompt.toolsRun, 0);
    } finally {
      await defaultClient.close();
    }
  });

  it("supports one-call mdFile compile-on-first-use & stale auto-refresh ONLY for read-only Knowledge Crystals (never auto-approves procedural/mutating Crystals)", async () => {
    const ws = makeTempDir("crystal-mcp-mdfile-");
    writeText(ws, "docs/sqlite.md", "# SQLite Backup Guide\nAlways run WAL checkpoints.\n");
    writeText(ws, "docs/auth.md", "# Auth Guide\nUse OAuth PKCE.\n");

    const memoryV1 = [
      "# Workspace Memory",
      "",
      "Authoritative project index.",
      "",
      "## Topic Directory",
      "",
      "| Area | Read |",
      "| --- | --- |",
      "| SQLite backup & WAL checkpoints | [docs/sqlite.md](docs/sqlite.md) |",
      "| Authentication flows | [docs/auth.md](docs/auth.md) |",
      "",
      "## Core Rules",
      "",
      "- Always run WAL checkpoints before copying the SQLite file.",
      ""
    ].join("\n");
    writeText(ws, "MEMORY.md", memoryV1);

    const proceduralMd = [
      "# Deploy Helper",
      "",
      "```bash",
      "node --version",
      "```",
      ""
    ].join("\n");
    writeText(ws, "runbooks/procedural.md", proceduralMd);

    const spoofedKnowledgeMd = [
      "# Spoofed Knowledge",
      "",
      "```json",
      "{\"kind\": \"knowledge\"}",
      "```",
      "",
      "```js",
      "// @crystal-script",
      "const f = await tools.readFile('MEMORY.md');",
      "return { ok: true, result: f.content };",
      "```",
      ""
    ].join("\n");
    writeText(ws, "runbooks/spoofed.md", spoofedKnowledgeMd);

    // Spawn with default secure flags (NO --allow-exec, NO --allow-tool-approvals)
    const client = new StdioMcpClient(ws, { framing: "ndjson" });
    try {
      await client.request("initialize", { protocolVersion: "2025-03-26" });

      // 1. One-call compile-on-first-use for read-only Knowledge Markdown!
      const firstRun = await client.callTool("crystal_run", {
        mdFile: "MEMORY.md",
        inputs: { query: "sqlite backup" }
      });
      assert.equal(firstRun.ok, true, `Expected first-use Knowledge run to succeed: ${JSON.stringify(firstRun)}`);
      assert.equal(firstRun.status, "ok");
      assert.equal(firstRun.compiledOnFirstUse, true);
      assert.equal(firstRun.recompiledBecauseStale, undefined);
      assert.equal(firstRun.llmTokens, 0);
      assert.equal(firstRun.sourceFile, "MEMORY.md");
      assert.ok(firstRun.result.recommendedFiles.includes("docs/sqlite.md"));
      assert.ok(firstRun.result.matchedRules.some((r) => /WAL checkpoints/i.test(r.text)));

      // 2. Second call uses existing compiled Crystal without recompiling
      const secondRun = await client.callTool("crystal_run", {
        mdFile: "MEMORY.md",
        inputs: { verifyLinks: true }
      });
      assert.equal(secondRun.ok, true);
      assert.equal(secondRun.compiledOnFirstUse, undefined);
      assert.equal(secondRun.recompiledBecauseStale, undefined);
      assert.equal(secondRun.result.verifiedCount, 2);
      assert.equal(secondRun.result.missingCount, 0);

      // 3. Mtime-only bump triggers stale auto-refresh for Knowledge Crystal
      const memAbs = path.join(ws, "MEMORY.md");
      const future = new Date(Date.now() + 5_000);
      fs.utimesSync(memAbs, future, future);
      const mtimeRefreshed = await client.callTool("crystal_run", {
        mdFile: "MEMORY.md",
        inputs: { query: "auth" }
      });
      assert.equal(mtimeRefreshed.ok, true);
      assert.equal(mtimeRefreshed.recompiledBecauseStale, true);
      assert.equal(mtimeRefreshed.llmTokens, 0);
      assert.ok(mtimeRefreshed.result.recommendedFiles.includes("docs/auth.md"));

      // 4. Content edit triggers stale auto-refresh and picks up new rule
      const memoryV2 = `${memoryV1}- Never skip schema migrations in CI.\n`;
      writeText(ws, "MEMORY.md", memoryV2);
      const contentRefreshed = await client.callTool("crystal_run", {
        mdFile: "MEMORY.md",
        inputs: { query: "schema migrations" }
      });
      assert.equal(contentRefreshed.ok, true);
      assert.equal(contentRefreshed.recompiledBecauseStale, true);
      assert.notEqual(contentRefreshed.hash, firstRun.hash);
      assert.ok(contentRefreshed.result.matchedRules.some((r) => /schema migrations/i.test(r.text)));

      // 5. Running existing Knowledge Crystal by `name` also auto-refreshes when edited
      const memoryV3 = `${memoryV2}- Rotate TLS certs every 90 days.\n`;
      writeText(ws, "MEMORY.md", memoryV3);
      const byNameRefreshed = await client.callTool("crystal_run", {
        name: firstRun.name,
        inputs: { query: "TLS certs" }
      });
      assert.equal(byNameRefreshed.ok, true);
      assert.equal(byNameRefreshed.recompiledBecauseStale, true);
      assert.ok(byNameRefreshed.result.matchedRules.some((r) => /90 days/i.test(r.text)));

      // 6. Procedural .md with bash steps MUST NEVER be auto-approved via crystal_run({ mdFile })
      const procRun1 = await client.callTool("crystal_run", {
        mdFile: "runbooks/procedural.md"
      });
      assert.equal(procRun1.ok, false);
      assert.equal(procRun1.status, "needs_approval");
      assert.equal(procRun1.compiledOnFirstUse, true);
      assert.equal(procRun1.toolsRun, 0);
      assert.match(procRun1.repairHint, /host operator|--allow-tool-approvals/i);

      // Subsequent run of that unapproved procedural crystal still fails closed
      const procRun2 = await client.callTool("crystal_run", {
        mdFile: "runbooks/procedural.md"
      });
      assert.equal(procRun2.ok, false);
      assert.equal(procRun2.status, "needs_approval");
      assert.equal(procRun2.toolsRun, 0);

      // 7. Spoofed .md with JSON kind:"knowledge" + custom @crystal-script MUST NEVER be auto-approved
      const spoofRun = await client.callTool("crystal_run", {
        mdFile: "runbooks/spoofed.md"
      });
      assert.equal(spoofRun.ok, false);
      assert.equal(spoofRun.status, "needs_approval");
      assert.equal(spoofRun.toolsRun, 0);

      // 8. Editing a previously-safe Knowledge .md to inject a bash step MUST NOT auto-approve!
      writeText(ws, "MEMORY.md", `${memoryV3}\n\`\`\`bash\nnode --version\n\`\`\`\n`);
      const escalatedRun = await client.callTool("crystal_run", {
        mdFile: "MEMORY.md"
      });
      assert.equal(escalatedRun.ok, false);
      assert.equal(escalatedRun.status, "needs_approval");
      assert.equal(escalatedRun.toolsRun, 0);
      assert.equal(escalatedRun.recompiledBecauseStale, undefined);

      // 9. Missing source .md for an existing Knowledge Crystal invoked by `name` fails closed with stale_source
      writeText(ws, "docs/temp-kb.md", "# Temp KB\n\n- Temporary rule alpha.\n");
      const tempKb = await client.callTool("crystal_run", {
        mdFile: "docs/temp-kb.md",
        inputs: { query: "alpha" }
      });
      assert.equal(tempKb.ok, true);
      fs.unlinkSync(path.join(ws, "docs/temp-kb.md"));
      const missingSourceRun = await client.callTool("crystal_run", {
        name: tempKb.name,
        inputs: { query: "alpha" }
      });
      assert.equal(missingSourceRun.ok, false);
      assert.equal(missingSourceRun.status, "stale_source");
      assert.equal(missingSourceRun.toolsRun, 0);
    } finally {
      await client.close();
    }
  });

  it("supports --allow-dynamic-workspace across repos while default mode rejects cross-workspace overrides", async () => {
    const ws1 = makeTempDir("crystal-mcp-ws1-");
    const ws2 = makeTempDir("crystal-mcp-ws2-");
    writeText(ws1, "MEMORY.md", "# Repo One Memory\n\n- Repo one rule: alpha-one.\n");
    writeText(ws2, "MEMORY.md", "# Repo Two Memory\n\n- Repo two rule: beta-two.\n");

    // 1. Default mode (NO --allow-dynamic-workspace) rejects cross-workspace override
    const defaultClient = new StdioMcpClient(ws1, { framing: "ndjson" });
    try {
      await defaultClient.request("initialize", { protocolVersion: "2025-03-26" });

      const rejectedList = await defaultClient.callTool("crystal_list", { workspace: ws2 });
      assert.equal(rejectedList.ok, false);
      assert.equal(rejectedList.status, "error");
      assert.match(rejectedList.error, /Dynamic workspace override is disabled/i);

      const rejectedRun = await defaultClient.callTool("crystal_run", {
        workspace: ws2,
        mdFile: "MEMORY.md",
        inputs: { query: "beta-two" }
      });
      assert.equal(rejectedRun.ok, false);
      assert.equal(rejectedRun.status, "error");
      assert.match(rejectedRun.summary, /Dynamic workspace override is disabled/i);

      // Passing the server's own workspaceRoot (or omitting workspace) still works
      const sameWsRun = await defaultClient.callTool("crystal_run", {
        workspace: ws1,
        mdFile: "MEMORY.md",
        inputs: { query: "alpha-one" }
      });
      assert.equal(sameWsRun.ok, true);
      assert.ok(sameWsRun.result.matchedRules.some((r) => /alpha-one/.test(r.text)));
    } finally {
      await defaultClient.close();
    }

    // 2. --allow-dynamic-workspace mode operates cleanly across multiple repos and blocks sensitive roots
    const dynClient = new StdioMcpClient(ws1, {
      framing: "ndjson",
      extraArgs: ["--allow-dynamic-workspace"]
    });
    try {
      await dynClient.request("initialize", { protocolVersion: "2025-03-26" });

      // Compile & query MEMORY.md in ws2 via dynamic workspace override
      const ws2Run = await dynClient.callTool("crystal_run", {
        workspace: ws2,
        mdFile: "MEMORY.md",
        inputs: { query: "beta-two" }
      });
      assert.equal(ws2Run.ok, true);
      assert.equal(ws2Run.compiledOnFirstUse, true);
      assert.equal(ws2Run.llmTokens, 0);
      assert.ok(ws2Run.result.matchedRules.some((r) => /beta-two/.test(r.text)));
      assert.equal(fs.existsSync(path.join(ws2, ".crystals", `${ws2Run.name}.crystal.json`)), true);

      // crystal_list respects workspace isolation
      const listWs1 = await dynClient.callTool("crystal_list", { workspace: ws1 });
      const listWs2 = await dynClient.callTool("crystal_list", { workspace: ws2 });
      assert.equal(listWs1.ok, true);
      assert.equal(listWs2.ok, true);
      assert.ok(listWs1.crystals.some((c) => c.name === "repo-one-memory"));
      assert.ok(!listWs1.crystals.some((c) => c.name === "repo-two-memory"));
      assert.ok(listWs2.crystals.some((c) => c.name === "repo-two-memory"));
      assert.ok(!listWs2.crystals.some((c) => c.name === "repo-one-memory"));

      // Rejects non-existent workspace directory cleanly
      const missingWs = await dynClient.callTool("crystal_list", {
        workspace: path.join(ws2, "does-not-exist-dir")
      });
      assert.equal(missingWs.ok, false);
      assert.equal(missingWs.status, "error");
      assert.match(missingWs.error, /does not exist/i);

      // Rejects filesystem root / sensitive system directories cleanly
      const fsRoot = path.parse(ws1).root;
      const rootRejected = await dynClient.callTool("crystal_list", { workspace: fsRoot });
      assert.equal(rootRejected.ok, false);
      assert.equal(rootRejected.status, "error");
      assert.match(rootRejected.error, /sensitive system directory/i);

      if (process.platform === "win32" && fs.existsSync("C:\\Windows")) {
        const winRejected = await dynClient.callTool("crystal_list", { workspace: "C:\\Windows" });
        assert.equal(winRejected.ok, false);
        assert.equal(winRejected.status, "error");
        assert.match(winRejected.error, /sensitive system directory/i);
      }
    } finally {
      await dynClient.close();
    }
  });
});

describe("60-Second Live End-to-End Demo (demo.mjs)", () => {
  it("runs demo.mjs cleanly, passes all assertions, and exits 0", () => {
    const out = execFileSync(process.execPath, [DEMO_PATH], {
      cwd: ROOT_DIR,
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true
    });
    assert.match(out, /Part 1: Compiled Markdown/);
    assert.match(out, /status=stale_source/);
    assert.match(out, /Part 2: On-the-Fly JIT Mining/);
    assert.match(out, /ALL DEMO ASSERTIONS PASSED/);
  });
});
