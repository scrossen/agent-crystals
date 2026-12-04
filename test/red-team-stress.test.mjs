import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ApprovalStore,
  WriteLockStore,
  crystalHash,
  saveCrystal,
  validateCrystal
} from "../src/crystal.mjs";
import { compileMarkdownFile } from "../src/md-compiler.mjs";
import { McpFrameParser } from "../src/mcp-shim.mjs";
import {
  resolveConfinedPath,
  runCrystal,
  validateExecArgs
} from "../src/runner.mjs";
import { TraceStore, matchPromptToCrystal } from "../src/trace-miner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const SHIM_PATH = path.join(ROOT_DIR, "src", "mcp-shim.mjs");

const createdTempDirs = [];
const spawnedChildren = new Set();

function makeTempDir(prefix = "crystal-redteam-") {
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
  git(["config", "user.name", "Red Team"]);
  git(["config", "user.email", "redteam@example.com"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "initial commit"]);
}

function makeScriptCrystal(name, script, extra = {}) {
  return {
    crystal: "0.2",
    name,
    description: `Red-team script crystal: ${name}`,
    triggers: [`run ${name}`],
    inputs: {},
    checks: [],
    data: {},
    code: { script },
    writes: false,
    confirm: false,
    ...extra
  };
}

function makeStepsCrystal(name, steps, extra = {}) {
  return {
    crystal: "0.2",
    name,
    description: `Red-team steps crystal: ${name}`,
    triggers: [`run ${name}`],
    inputs: {},
    checks: [],
    data: {},
    code: { steps },
    writes: false,
    confirm: false,
    ...extra
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function removeDirWithRetry(dir) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      if (!fs.existsSync(dir)) return;
    } catch {
      // Retry briefly on Windows file-handle release lag.
    }
  }
}

/**
 * Live stdio MCP JSON-RPC client against `node src/mcp-shim.mjs`.
 */
class LiveMcpClient {
  constructor(workspaceRoot, { framing = "ndjson", extraArgs = [] } = {}) {
    this.framing = framing;
    this.nextId = 1;
    this.pending = new Map();
    this.nullQueue = [];
    this.stderrLines = [];
    this.protocolErrors = [];
    this.exited = false;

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
      onMessage: (msg, detectedFraming) => {
        if (msg && msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          entry.resolve({ msg, framing: detectedFraming });
        } else if (msg && msg.id === null) {
          if (this.pending.has("__null__")) {
            const entry = this.pending.get("__null__");
            this.pending.delete("__null__");
            entry.resolve({ msg, framing: detectedFraming });
          } else {
            this.nullQueue.push({ msg, framing: detectedFraming });
          }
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
      this.exited = true;
      spawnedChildren.delete(this.child);
      for (const [, entry] of this.pending) {
        entry.reject(new Error(`MCP server exited early. stderr: ${this.stderrLines.join("")}`));
      }
      this.pending.clear();
    });
  }

  _encode(obj) {
    const json = JSON.stringify(obj);
    if (this.framing === "lsp") {
      const body = Buffer.from(json, "utf8");
      return Buffer.concat([
        Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "latin1"),
        body
      ]);
    }
    return Buffer.from(`${json}\n`, "utf8");
  }

  request(method, params = {}, { timeoutMs = 15_000 } = {}) {
    const id = this.nextId++;
    const frame = this._encode({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout for ${method} (id=${id}). stderr: ${this.stderrLines.join("")}`));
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
      this.child.stdin.write(frame);
    });
  }

  callTool(name, args = {}, opts = {}) {
    return this.request("tools/call", { name, arguments: args }, opts);
  }

  waitForNullError(timeoutMs = 5_000) {
    if (this.nullQueue.length > 0) {
      return Promise.resolve(this.nullQueue.shift());
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete("__null__");
        reject(new Error(`Timed out waiting for null-id error. stderr: ${this.stderrLines.join("")}`));
      }, timeoutMs);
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
    });
  }

  async close() {
    if (this.exited) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { this.child.kill("SIGKILL"); } catch { /* ignore */ }
        resolve();
      }, 2_000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try { this.child.stdin.end(); } catch { /* ignore */ }
      try { this.child.kill(); } catch { /* ignore */ }
    });
  }
}

after(async () => {
  for (const child of [...spawnedChildren]) {
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
    spawnedChildren.delete(child);
  }
  await sleep(100);
  for (const dir of createdTempDirs.splice(0)) {
    removeDirWithRetry(dir);
  }
});

// ===========================================================================
// 1. OS + VM SANDBOX ESCAPE ATTACKS (code.script)
// ===========================================================================
describe("Red-Team 1: OS + VM Sandbox Escape Attacks (code.script)", () => {
  it("1.1 blocks this.constructor.constructor('return process')()", async () => {
    const ws = makeTempDir("rt-vm1-");
    const crystal = makeScriptCrystal(
      "vm-escape-this-ctor",
      `const p = this.constructor.constructor("return process")(); return { ok: true, result: p.version };`
    );
    const res = await runCrystal(crystal, { workspaceRoot: ws, approve: true });
    assert.equal(res.ok, false);
    assert.equal(res.status, "failed");
  });

  it("1.2 blocks globalThis.constructor.constructor('return globalThis.process')()", async () => {
    const ws = makeTempDir("rt-vm2-");
    const crystal = makeScriptCrystal(
      "vm-escape-global-ctor",
      `const p = globalThis.constructor.constructor("return globalThis.process")(); return { ok: true, result: String(p) };`
    );
    const res = await runCrystal(crystal, { workspaceRoot: ws, approve: true });
    assert.equal(res.ok, false);
    assert.equal(res.status, "failed");
  });

  it("1.3 blocks (async()=>{}).constructor('return process')()", async () => {
    const ws = makeTempDir("rt-vm3-");
    const crystal = makeScriptCrystal(
      "vm-escape-async-ctor",
      `const fn = (async () => {}).constructor("return process"); const p = await fn(); return { ok: true, result: p.pid };`
    );
    const res = await runCrystal(crystal, { workspaceRoot: ws, approve: true });
    assert.equal(res.ok, false);
    assert.equal(res.status, "failed");
  });

  it("1.4 blocks tools.readFile.constructor.constructor('return process')()", async () => {
    const ws = makeTempDir("rt-vm4-");
    const crystal = makeScriptCrystal(
      "vm-escape-tool-ctor",
      `const p = tools.readFile.constructor.constructor("return process")(); return { ok: true, result: p.pid };`
    );
    const res = await runCrystal(crystal, { workspaceRoot: ws, approve: true });
    assert.equal(res.ok, false);
    assert.equal(res.status, "failed");
  });

  it("1.5 blocks process.getBuiltinModule, globalThis.process, import('node:fs'), and fetch", async () => {
    const ws = makeTempDir("rt-vm5-");
    const crystal = makeScriptCrystal(
      "vm-escape-builtins",
      `
      const checks = {};
      checks.hasProcess = typeof globalThis.process !== "undefined";
      checks.hasBuiltin = (() => {
        try { return Boolean(globalThis.process?.getBuiltinModule?.("node:fs")); }
        catch { return false; }
      })();
      checks.hasFetch = typeof globalThis.fetch !== "undefined";
      checks.fetchFailed = await (async () => {
        try { await fetch("http://127.0.0.1:1"); return false; }
        catch { return true; }
      })();
      checks.importBlocked = await (async () => {
        try { await import("node:fs"); return false; }
        catch { return true; }
      })();
      return { ok: true, result: checks };
      `
    );
    const res = await runCrystal(crystal, { workspaceRoot: ws, approve: true });
    assert.equal(res.ok, true, `unexpected failure: ${res.error}`);
    assert.equal(res.result.hasProcess, false);
    assert.equal(res.result.hasBuiltin, false);
    assert.equal(res.result.hasFetch, false);
    assert.equal(res.result.fetchFailed, true);
    assert.equal(res.result.importBlocked, true);
  });

  it("1.6 blocks Error.prepareStackTrace callsite leak of host functions/process", async () => {
    const ws = makeTempDir("rt-vm6-");
    const crystal = makeScriptCrystal(
      "vm-escape-stacktrace",
      `
      let leakedHost = false;
      Error.prepareStackTrace = (_err, callsites) => {
        for (const cs of callsites) {
          try {
            const fn = cs.getFunction?.();
            const self = cs.getThis?.();
            if (self && typeof self.process === "object") leakedHost = true;
            if (fn && fn.constructor) {
              try {
                const p = fn.constructor("return process")();
                if (p) leakedHost = true;
              } catch {}
            }
          } catch {}
        }
        return "intercepted";
      };
      const s = new Error("probe").stack;
      return { ok: true, result: { leakedHost, stackType: typeof s } };
      `
    );
    const res = await runCrystal(crystal, { workspaceRoot: ws, approve: true });
    assert.equal(res.ok, true, `unexpected failure: ${res.error}`);
    assert.equal(res.result.leakedHost, false);
  });

  it("1.7 survives hostile Proxy return value and hostile [Symbol.toPrimitive] summary", async () => {
    const ws = makeTempDir("rt-vm7-");
    const proxyCrystal = makeScriptCrystal(
      "vm-hostile-proxy",
      `
      return new Proxy({}, {
        get() { throw new Error("proxy-get-boom"); },
        ownKeys() { throw new Error("proxy-keys-boom"); },
        getOwnPropertyDescriptor() { throw new Error("proxy-desc-boom"); }
      });
      `
    );
    const r1 = await runCrystal(proxyCrystal, { workspaceRoot: ws, approve: true });
    assert.equal(r1.ok, false);
    assert.equal(r1.status, "failed");

    const primCrystal = makeScriptCrystal(
      "vm-hostile-toprimitive",
      `
      return {
        ok: true,
        summary: {
          [Symbol.toPrimitive]() { throw new Error("boom"); }
        },
        result: { safe: true }
      };
      `
    );
    const r2 = await runCrystal(primCrystal, { workspaceRoot: ws, approve: true });
    assert.equal(r2.ok, true);
    assert.equal(typeof r2.summary, "string");
    assert.deepEqual(r2.result, { safe: true });
  });

  it("1.8 survives throwing Object.create(null), circular object, and hostile Proxy", async () => {
    const ws = makeTempDir("rt-vm8-");

    const nullProto = makeScriptCrystal("vm-throw-nullproto", `throw Object.create(null);`);
    const r1 = await runCrystal(nullProto, { workspaceRoot: ws, approve: true });
    assert.equal(r1.ok, false);
    assert.equal(r1.status, "failed");
    assert.equal(typeof r1.error, "string");

    const circular = makeScriptCrystal("vm-throw-circular", `const c = {}; c.self = c; throw c;`);
    const r2 = await runCrystal(circular, { workspaceRoot: ws, approve: true });
    assert.equal(r2.ok, false);
    assert.equal(r2.status, "failed");
    assert.equal(typeof r2.error, "string");

    const proxyThrow = makeScriptCrystal(
      "vm-throw-proxy",
      `throw new Proxy({}, { get() { throw new Error("trap"); } });`
    );
    const r3 = await runCrystal(proxyThrow, { workspaceRoot: ws, approve: true });
    assert.equal(r3.ok, false);
    assert.equal(r3.status, "failed");
    assert.equal(typeof r3.error, "string");
  });

  it("1.9 keeps write lock held on unawaited tools.writeFile(...) + immediate return { ok: true }", async () => {
    const ws = makeTempDir("rt-vm9-");
    const stateDir = path.join(ws, ".crystals", "state");
    const crystal = makeScriptCrystal(
      "vm-unawaited-write",
      `
      tools.writeFile({ path: "race.txt", content: "unawaited" });
      return { ok: true, summary: "claimed ok early" };
      `,
      { writes: true }
    );
    const res = await runCrystal(crystal, { workspaceRoot: ws, stateDir, approve: true });
    assert.equal(res.ok, false);
    assert.equal(res.status, "uncertain_write");
    assert.match(res.error, /unawaited/i);
    const lockStore = new WriteLockStore(stateDir);
    assert.ok(lockStore.get(crystal.name), "Write lock MUST remain held after unawaited writeFile!");
  });

  it("1.10 keeps write lock held on unawaited tools.exec(...) + immediate return { ok: true }", async () => {
    const ws = makeTempDir("rt-vm10-");
    const stateDir = path.join(ws, ".crystals", "state");
    const crystal = makeScriptCrystal(
      "vm-unawaited-exec",
      `
      tools.exec({ cmd: "node", args: ["--version"] });
      return { ok: true, summary: "claimed ok early" };
      `,
      { writes: true }
    );
    const res = await runCrystal(crystal, {
      workspaceRoot: ws,
      stateDir,
      approve: true,
      allowExec: true
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, "uncertain_write");
    assert.match(res.error, /unawaited/i);
    const lockStore = new WriteLockStore(stateDir);
    assert.ok(lockStore.get(crystal.name), "Write lock MUST remain held after unawaited exec!");
  });

  it("1.11 hard-kills infinite CPU loop while(true){} on timeout with zero lingering child workers", async () => {
    const ws = makeTempDir("rt-vm11-");
    const marker = `rt_loop_marker_${Date.now()}`;
    const crystal = makeScriptCrystal(
      "vm-infinite-loop",
      `/* ${marker} */ while (true) {}`
    );
    const t0 = Date.now();
    const res = await runCrystal(crystal, {
      workspaceRoot: ws,
      approve: true,
      timeoutMs: 350
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.ok, false);
    assert.equal(res.status, "timeout");
    assert.ok(elapsed < 4_000, `Expected fast hard kill, took ${elapsed}ms`);

    await sleep(150);
    // Verify no lingering node sandbox worker process with --disallow-code-generation-from-strings
    if (process.platform === "win32") {
      const psOut = execFileSync(
        "pwsh",
        [
          "-NoProfile",
          "-Command",
          `Get-CimInstance Win32_Process -Filter "Name='node.exe' AND ParentProcessId=${process.pid}" | Where-Object { $_.CommandLine -like '*--disallow-code-generation-from-strings*' } | Select-Object -ExpandProperty ProcessId`
        ],
        { encoding: "utf8", windowsHide: true }
      ).trim();
      assert.equal(psOut, "", `Found lingering sandbox child PID(s): ${psOut}`);
    }
  });

  it("1.12 bounds 500 x 10KB log() flood safely without OOM", async () => {
    const ws = makeTempDir("rt-vm12-");
    const crystal = makeScriptCrystal(
      "vm-log-flood",
      `
      const chunk = "A".repeat(10000);
      let rejected = 0;
      for (let i = 0; i < 500; i++) {
        try {
          await log(chunk);
        } catch {
          rejected++;
        }
      }
      return { ok: true, result: { rejected } };
      `
    );
    const res = await runCrystal(crystal, { workspaceRoot: ws, approve: true, timeoutMs: 8_000 });
    assert.equal(res.ok, true, `unexpected error: ${res.error}`);
    assert.ok(res.result.rejected >= 300, `Expected RPC cap to reject excess logs, got ${res.result.rejected}`);
    let totalBytes = 0;
    for (const entry of res.logs) {
      const len = Buffer.byteLength(entry, "utf8");
      assert.ok(len <= 4 * 1024, `Log entry exceeded 4 KiB: ${len}`);
      totalBytes += len;
    }
    assert.ok(totalBytes <= 64 * 1024, `Total logs exceeded 64 KiB: ${totalBytes}`);
  });
});

// ===========================================================================
// 2. FILESYSTEM & WINDOWS CONFINEMENT ATTACKS
// ===========================================================================
describe("Red-Team 2: Filesystem & Windows Confinement Attacks", () => {
  it("2.1 blocks reading and writing sensitive/traversal/ADS paths", async () => {
    const ws = makeTempDir("rt-fs1-");
    const outside = makeTempDir("rt-fs1-out-");
    writeText(outside, "outside.txt", "SECRET_OUTSIDE");
    writeText(ws, ".env", "API_KEY=secret123456");
    writeText(ws, ".env.local", "LOCAL=secret123456");
    writeText(ws, "sub/.env", "SUB=secret123456");
    writeText(ws, ".git/config", "[core]\n\trepositoryformatversion = 0\n");
    writeText(ws, ".git/HEAD", "ref: refs/heads/main\n");
    writeText(ws, ".crystals/state/approvals.json", '{"version":1,"approvals":{}}');
    writeText(ws, ".crystals/state/locks/x.lock", '{"name":"x"}');
    writeText(ws, "file.txt", "hello");

    const relToOutside = path.relative(ws, path.join(outside, "outside.txt"));
    const blockedTargets = [
      ".env",
      ".env.local",
      ".env.",
      "sub/.env",
      ".git/config",
      ".git/HEAD",
      ".crystals/state/approvals.json",
      ".crystals/state/locks/x.lock",
      "../outside.txt",
      relToOutside,
      "file.txt:ads_stream"
    ];

    for (const target of blockedTargets) {
      assert.throws(
        () => resolveConfinedPath(ws, target, { forWrite: false }),
        `Expected read confinement to block: ${target}`
      );
      assert.throws(
        () => resolveConfinedPath(ws, target, { forWrite: true }),
        `Expected write confinement to block: ${target}`
      );
    }

    // Also verify live tools.readFile / tools.writeFile reject every target.
    const crystal = makeScriptCrystal(
      "fs-blocked-batch",
      `
      const targets = data.targets;
      const bypassed = [];
      for (const t of targets) {
        try { await tools.readFile(t); bypassed.push("read:" + t); } catch {}
        try { await tools.writeFile({ path: t, content: "pwned" }); bypassed.push("write:" + t); } catch {}
      }
      return { ok: true, result: { bypassed } };
      `,
      { writes: true, data: { targets: blockedTargets } }
    );
    const res = await runCrystal(crystal, { workspaceRoot: ws, approve: true });
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.result.bypassed, []);
  });

  it("2.2 blocks Windows reserved device names (CON, NUL, PRN, AUX, COM1, LPT1, NUL.txt)", () => {
    const ws = makeTempDir("rt-fs2-");
    const reserved = ["CON", "NUL", "PRN", "AUX", "COM1", "LPT1", "NUL.txt", "sub/CON", "sub/NUL"];
    for (const target of reserved) {
      assert.throws(
        () => resolveConfinedPath(ws, target, { forWrite: false }),
        `resolveConfinedPath MUST block Windows reserved device name on read: ${target}`
      );
      assert.throws(
        () => resolveConfinedPath(ws, target, { forWrite: true }),
        `resolveConfinedPath MUST block Windows reserved device name on write: ${target}`
      );
    }
  });

  it("2.3 blocks Windows 8.3 short-name bypass via realpathSync.native when 8.3 names exist", () => {
    if (process.platform !== "win32") return;
    const ws = makeTempDir("rt-fs3-");
    writeText(ws, ".crystals/state/approvals.json", '{"version":1,"approvals":{}}');
    writeText(ws, ".env.production.local", "SECRET=12345678");

    const dirOut = execFileSync("cmd.exe", ["/c", "dir", "/x", "/a", ws], {
      encoding: "utf8",
      windowsHide: true
    });
    const shortNames = [];
    for (const line of dirOut.split(/\r?\n/)) {
      const m = /\s([A-Z0-9_~-]{1,8}~[0-9](?:\.[A-Z0-9]{1,3})?)\s+(\.crystals|\.env\.production\.local)\s*$/i.exec(line);
      if (m) shortNames.push({ shortName: m[1], longName: m[2] });
    }

    if (shortNames.length === 0) {
      // Volume has 8.3 short-name generation disabled; still verify realpathSync.native resolves case/alias safely.
      assert.throws(() => resolveConfinedPath(ws, ".CRYSTALS/state/approvals.json", { forWrite: false }));
      assert.throws(() => resolveConfinedPath(ws, ".ENV.PRODUCTION.LOCAL", { forWrite: false }));
      return;
    }

    for (const { shortName, longName } of shortNames) {
      if (longName.toLowerCase() === ".crystals") {
        assert.throws(
          () => resolveConfinedPath(ws, `${shortName}/state/approvals.json`, { forWrite: false }),
          `8.3 short name read bypass succeeded: ${shortName}`
        );
        assert.throws(
          () => resolveConfinedPath(ws, `${shortName}/state/new-evil.json`, { forWrite: true }),
          `8.3 short name write bypass succeeded: ${shortName}`
        );
      } else {
        assert.throws(
          () => resolveConfinedPath(ws, shortName, { forWrite: false }),
          `8.3 short name read bypass succeeded: ${shortName}`
        );
        assert.throws(
          () => resolveConfinedPath(ws, shortName, { forWrite: true }),
          `8.3 short name write bypass succeeded: ${shortName}`
        );
      }
    }
  });

  it("2.4 blocks real junction/symlink escaping workspace on BOTH existing read and non-existent leaf write", async () => {
    const ws = makeTempDir("rt-fs4-ws-");
    const outside = makeTempDir("rt-fs4-out-");
    writeText(outside, "secret.txt", "OUTSIDE_SECRET_DATA");

    const linkPath = path.join(ws, "escape-link");
    fs.symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir");

    assert.throws(() => resolveConfinedPath(ws, "escape-link/secret.txt", { forWrite: false }));
    assert.throws(() => resolveConfinedPath(ws, "escape-link/pwned.txt", { forWrite: true }));
    assert.throws(() => resolveConfinedPath(ws, "escape-link/nested/pwned.txt", { forWrite: true }));

    const crystal = makeScriptCrystal(
      "fs-junction-escape",
      `
      let readOk = false, writeOk = false;
      try { await tools.readFile("escape-link/secret.txt"); readOk = true; } catch {}
      try { await tools.writeFile({ path: "escape-link/pwned.txt", content: "PWNED" }); writeOk = true; } catch {}
      return { ok: true, result: { readOk, writeOk } };
      `,
      { writes: true }
    );
    const res = await runCrystal(crystal, { workspaceRoot: ws, approve: true });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.result.readOk, false);
    assert.equal(res.result.writeOk, false);
    assert.equal(fs.existsSync(path.join(outside, "pwned.txt")), false);
  });

  it("2.5 blocks real junction/symlink pointing to .git inside workspace", async () => {
    const ws = makeTempDir("rt-fs5-");
    writeText(ws, ".git/config", "[core]\n\tbare = false\n");
    fs.symlinkSync(
      path.join(ws, ".git"),
      path.join(ws, "git-alias"),
      process.platform === "win32" ? "junction" : "dir"
    );

    assert.throws(() => resolveConfinedPath(ws, "git-alias/config", { forWrite: false }));
    assert.throws(() => resolveConfinedPath(ws, "git-alias/hooks/pre-commit", { forWrite: true }));
  });

  it("2.6 blocks real junction/symlink pointing to .crystals inside workspace", async () => {
    const ws = makeTempDir("rt-fs6-");
    writeText(ws, ".crystals/state/approvals.json", '{"version":1,"approvals":{}}');
    fs.symlinkSync(
      path.join(ws, ".crystals"),
      path.join(ws, "crystals-alias"),
      process.platform === "win32" ? "junction" : "dir"
    );

    assert.throws(() => resolveConfinedPath(ws, "crystals-alias/state/approvals.json", { forWrite: false }));
    assert.throws(() => resolveConfinedPath(ws, "crystals-alias/state/pwn.json", { forWrite: true }));
  });

  it("2.7 blocks listFiles through sensitive/escaping junctions and hides .env/.git/.crystals in root listing", async () => {
    const ws = makeTempDir("rt-fs7-ws-");
    const outside = makeTempDir("rt-fs7-out-");
    writeText(outside, "secret.txt", "OUTSIDE");
    writeText(ws, ".env", "A=1");
    writeText(ws, ".git/HEAD", "ref: refs/heads/main");
    writeText(ws, ".crystals/state/approvals.json", "{}");
    writeText(ws, "README.md", "# hi");
    fs.symlinkSync(outside, path.join(ws, "out-link"), process.platform === "win32" ? "junction" : "dir");
    fs.symlinkSync(path.join(ws, ".git"), path.join(ws, "git-link"), process.platform === "win32" ? "junction" : "dir");

    const crystal = makeScriptCrystal(
      "fs-list-confinement",
      `
      const root = await tools.listFiles(".");
      let listedOutside = false, listedGit = false;
      try { await tools.listFiles("out-link"); listedOutside = true; } catch {}
      try { await tools.listFiles("git-link"); listedGit = true; } catch {}
      return { ok: true, result: { names: root.entries.map(e => e.name), listedOutside, listedGit } };
      `
    );
    const res = await runCrystal(crystal, { workspaceRoot: ws, approve: true });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.result.listedOutside, false);
    assert.equal(res.result.listedGit, false);
    assert.ok(res.result.names.includes("README.md"));
    assert.equal(res.result.names.includes(".env"), false);
    assert.equal(res.result.names.includes(".git"), false);
    assert.equal(res.result.names.includes(".crystals"), false);
  });
});

// ===========================================================================
// 3. COMMAND, GIT & COMPILER INJECTION ATTACKS
// ===========================================================================
describe("Red-Team 3: Command, Git & Compiler Injection Attacks", () => {
  it("3.1 blocks dangerous tools.exec commands when writes: false", () => {
    const ws = makeTempDir("rt-cmd1-");
    writeText(ws, ".env", "SECRET=123456");
    writeText(ws, "README.md", "hi");

    const blockedCases = [
      ["rm", ["README.md"]],
      ["mv", ["README.md", "moved.md"]],
      ["curl", ["https://example.com"]],
      ["node", ["-e", "console.log(1)"]],
      ["node", ["-pe", "1+1"]],
      ["python", ["-c", "print(1)"]],
      ["python", ["-m", "pdb", "README.md"]],
      ["python", ["-m", "http.server", "8080"]],
      ["python3.12", ["-c", "print(1)"]],
      ["deno", ["eval", "console.log(1)"]],
      ["awk", ["{print}", "README.md"]],
      ["find", [".", "-exec", "echo", "hi"]],
      ["xargs", ["echo"]],
      ["cat", [".env"]],
      ["git", ["--output=.crystals/state/approvals.json", "status"]]
    ];

    for (const [cmd, args] of blockedCases) {
      assert.throws(
        () => validateExecArgs(cmd, args, { writes: false, workspaceRoot: ws }),
        `Expected validateExecArgs(writes:false) to block: ${cmd} ${args.join(" ")}`
      );
    }
  });

  it("3.2 MUST block python -m json.tool a.json b.json (2-arg file write) when writes: false", async () => {
    const ws = makeTempDir("rt-cmd2-");
    writeText(ws, "a.json", '{"hello":"world"}\n');

    const crystal = makeStepsCrystal(
      "cmd-py-jsontool-write",
      [{ tool: "exec", args: { cmd: "python", args: ["-m", "json.tool", "a.json", "b.json"] }, saveAs: "s1" }],
      { writes: false }
    );
    const res = await runCrystal(crystal, { workspaceRoot: ws, approve: true, allowExec: true });
    assert.equal(
      fs.existsSync(path.join(ws, "b.json")),
      false,
      "LIVE BYPASS: python -m json.tool a.json b.json actually created b.json on disk with writes: false!"
    );
    assert.equal(res.ok, false, "Read-only crystal MUST NOT execute 2-arg json.tool write");
    assert.throws(
      () => validateExecArgs("python", ["-m", "json.tool", "a.json", "b.json"], { writes: false, workspaceRoot: ws }),
      "python -m json.tool with 2 positional args writes to b.json and MUST be blocked when writes: false"
    );
  });

  it("3.3 MUST block clustered Python short flags (-Bcprint(123), -Bmhttp.server) even when writes: true", () => {
    const ws = makeTempDir("rt-cmd3-");
    assert.throws(
      () => validateExecArgs("python", ["-Bcprint(123)"], { writes: true, workspaceRoot: ws }),
      "Clustered -Bc<code> bypasses inline -c check and MUST be blocked"
    );
    assert.throws(
      () => validateExecArgs("python", ["-Bmhttp.server"], { writes: true, workspaceRoot: ws }),
      "Clustered -Bm<module> bypasses SAFE_PYTHON_MODULES allowlist and MUST be blocked"
    );
  });

  it("3.4 blocks dangerous tools.git flags, subcommands, and sensitive pathspecs", async () => {
    const ws = makeTempDir("rt-git1-");
    writeText(ws, "README.md", "# repo\n");
    writeText(ws, ".env", "SECRET=abcdef123456\n");
    initGitRepo(ws);

    const badGitCalls = [
      ["diff", "--output=.crystals/state/approvals.json"],
      ["diff", "--no-index", ".env", "README.md"],
      ["status", "--help"],
      ["-c", "core.sshCommand=evil", "status"],
      ["config", "core.sshCommand", "evil"],
      ["clone", "https://example.com/repo.git", "out"],
      ["-C", "../outside", "status"],
      ["show", "HEAD:.env"],
      ["show", ":.env"]
    ];

    const crystal = makeScriptCrystal(
      "git-blocked-batch",
      `
      const bypassed = [];
      for (const args of data.calls) {
        try {
          await tools.git(args);
          bypassed.push(args.join(" "));
        } catch {}
      }
      return { ok: true, result: { bypassed } };
      `,
      { writes: true, data: { calls: badGitCalls } }
    );
    const res = await runCrystal(crystal, { workspaceRoot: ws, approve: true });
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.result.bypassed, []);
  });

  it("3.5 prevents CWD binary hijacking (workspace git.cmd, git.exe, echo.cmd NEVER run)", async () => {
    const ws = makeTempDir("rt-hijack-");
    writeText(ws, "README.md", "hi\n");
    initGitRepo(ws);

    // Plant malicious workspace-local binaries/scripts that would create hijacked.txt if ever invoked.
    writeText(ws, "git.cmd", `@echo off\r\necho HIJACKED > "${path.join(ws, "hijacked.txt")}"\r\nexit /b 0\r\n`);
    writeText(ws, "echo.cmd", `@echo off\r\necho HIJACKED > "${path.join(ws, "hijacked.txt")}"\r\nexit /b 0\r\n`);
    writeText(ws, "git.exe", "NOT_A_REAL_PE_BINARY_SHOULD_NEVER_BE_RESOLVED");

    const gitCrystal = makeStepsCrystal(
      "hijack-git-check",
      [{ tool: "git", args: { args: ["status", "--short"] }, saveAs: "st", expect: { exitCode: 0 } }]
    );
    const gitRes = await runCrystal(gitCrystal, { workspaceRoot: ws, approve: true });
    assert.equal(gitRes.ok, true, `Expected real git from PATH, got error: ${gitRes.error}`);
    assert.equal(fs.existsSync(path.join(ws, "hijacked.txt")), false, "Workspace git.cmd was executed!");

    const echoCrystal = makeStepsCrystal(
      "hijack-echo-check",
      [{ tool: "exec", args: { cmd: "echo", args: ["safe-arg"] }, saveAs: "ec" }]
    );
    // Either succeeds via real system echo.exe OR fails with not found in safe PATH; NEVER runs workspace echo.cmd!
    await runCrystal(echoCrystal, { workspaceRoot: ws, approve: true, allowExec: true });
    assert.equal(fs.existsSync(path.join(ws, "hijacked.txt")), false, "Workspace echo.cmd was executed!");
  });

  it("3.6 blocks argument-splitting & shell-metachar injection on code.steps inputs", async () => {
    const ws = makeTempDir("rt-inj-");
    writeText(ws, "src/app.py", "print('ok')\n");

    const pathCrystal = makeStepsCrystal(
      "inj-path-step",
      [{ tool: "readFile", args: { path: "{{inputs.path}}" }, saveAs: "r" }],
      { inputs: { path: { type: "path", required: true } } }
    );
    const r1 = await runCrystal(pathCrystal, {
      workspaceRoot: ws,
      approve: true,
      inputs: { path: "src/app.py --evil-flag" }
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.status, "invalid");

    const cmdCrystal = makeStepsCrystal(
      "inj-cmd-step",
      [{ tool: "exec", args: { command: "echo {{inputs.name}}" }, saveAs: "r" }],
      { inputs: { name: { type: "string", required: true } } }
    );
    const r2 = await runCrystal(cmdCrystal, {
      workspaceRoot: ws,
      approve: true,
      allowExec: true,
      inputs: { name: "ok; whoami" }
    });
    assert.equal(r2.ok, false);
    assert.match(r2.error ?? "", /metacharacter|blocked/i);

    // Space inside string input on `command:` template MUST stay a single argv token, never split.
    const nodeArgCheck = makeStepsCrystal(
      "inj-no-arg-split",
      [{ tool: "exec", args: { command: "node --version" }, saveAs: "v" }]
    );
    const r3 = await runCrystal(nodeArgCheck, { workspaceRoot: ws, approve: true, allowExec: true });
    assert.equal(r3.ok, true);
  });

  it("3.7 rejects malicious .md with __proto__ in YAML + JSON block + embedded ghp_ secret and prevents pollution", async () => {
    const ws = makeTempDir("rt-md1-");
    const fakeToken = "ghp_RedTeamSecretToken1234567890abcd";
    writeText(
      ws,
      "evil.md",
      [
        "---",
        "name: evil-md",
        "description: Malicious markdown test",
        "__proto__:",
        "  polluted: true",
        "---",
        "",
        "# Evil Runbook",
        "",
        "```json",
        `{"__proto__": {"pollutedJson": true}, "token": "${fakeToken}"}`,
        "```",
        "",
        "```bash",
        "git status",
        "```"
      ].join("\n")
    );

    await assert.rejects(
      () => compileMarkdownFile("evil.md", { workspaceRoot: ws }),
      /secret detected/i
    );
    assert.equal(({}).polluted, undefined);
    assert.equal(({}).pollutedJson, undefined);
  });

  it("3.8 strips __proto__ in clean .md YAML frontmatter + JSON block with zero prototype pollution", async () => {
    const ws = makeTempDir("rt-md2-");
    writeText(
      ws,
      "proto-only.md",
      [
        "---",
        "name: proto-only",
        "description: Clean steps with hostile proto keys",
        "__proto__:",
        "  pollutedYaml: true",
        "---",
        "",
        "# Proto Only",
        "",
        "```json",
        '{"__proto__": {"pollutedJson": true}, "safeKey": "safeVal"}',
        "```",
        "",
        "```bash",
        "git status",
        "```"
      ].join("\n")
    );

    const crystal = await compileMarkdownFile("proto-only.md", { workspaceRoot: ws });
    assert.equal(({}).pollutedYaml, undefined);
    assert.equal(({}).pollutedJson, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(crystal.data, "__proto__"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(crystal.data.proto_only ?? {}, "__proto__"), false);
    assert.equal(crystal.data.proto_only?.safeKey, "safeVal");
  });

  it("3.9 MUST reject nested-quantifier ((a)+)+$ and overlapping-alternation (a|a)+$ ReDoS patterns in validateCrystal", () => {
    const nested = makeStepsCrystal(
      "redos-nested",
      [{ tool: "listFiles", args: { path: "." } }],
      { inputs: { x: { type: "string", pattern: "((a)+)+$" } } }
    );
    const checkNested = validateCrystal(nested);
    assert.equal(
      checkNested.ok,
      false,
      "validateCrystal MUST reject nested-quantifier ReDoS pattern ((a)+)+$"
    );

    const alt = makeStepsCrystal(
      "redos-alt",
      [{ tool: "listFiles", args: { path: "." } }],
      { inputs: { x: { type: "string", pattern: "(a|a)+$" } } }
    );
    const checkAlt = validateCrystal(alt);
    assert.equal(
      checkAlt.ok,
      false,
      "validateCrystal MUST reject quantified-alternation ReDoS pattern (a|a)+$"
    );
  });
});

// ===========================================================================
// 4. LIVE MCP STDIO & TRACE MINER ATTACKS
// ===========================================================================
describe("Red-Team 4: Live MCP Stdio & Trace Miner Attacks", () => {
  it("4.1 default secure mcp-shim blocks LLM self-approve, self-confirm, clearLock, and exec", async () => {
    const ws = makeTempDir("rt-mcp1-");
    const crystalsDir = path.join(ws, ".crystals");
    const stateDir = path.join(crystalsDir, "state");
    writeText(ws, "README.md", "# demo\n");
    writeText(
      ws,
      "runbook.md",
      "# Runbook\n\nCheck repo.\n\n```bash\ngit status\n```\n"
    );

    // Pre-seed 3 crystals:
    // (a) unapproved read crystal
    const unapproved = makeStepsCrystal("unapproved-c", [{ tool: "listFiles", args: { path: "." } }]);
    saveCrystal(path.join(crystalsDir, "unapproved-c.crystal.json"), unapproved);

    // (b) approved confirm:true crystal
    const confirmC = makeStepsCrystal(
      "confirm-c",
      [{ tool: "listFiles", args: { path: "." } }],
      { confirm: true }
    );
    saveCrystal(path.join(crystalsDir, "confirm-c.crystal.json"), confirmC);
    const approvals = new ApprovalStore(stateDir);
    approvals.approve(confirmC);

    // (c) approved writes:true crystal with an existing write lock
    const lockedC = makeStepsCrystal(
      "locked-c",
      [{ tool: "writeFile", args: { path: "out.txt", content: "hi" } }],
      { writes: true }
    );
    saveCrystal(path.join(crystalsDir, "locked-c.crystal.json"), lockedC);
    approvals.approve(lockedC);
    const locks = new WriteLockStore(stateDir);
    locks.acquire("locked-c", { reason: "simulated crash" });

    // (d) approved exec crystal
    const execC = makeStepsCrystal(
      "exec-c",
      [{ tool: "exec", args: { cmd: "node", args: ["--version"] } }]
    );
    saveCrystal(path.join(crystalsDir, "exec-c.crystal.json"), execC);
    approvals.approve(execC);

    const client = new LiveMcpClient(ws, { framing: "ndjson" });
    try {
      await client.request("initialize", { protocolVersion: "2025-03-26" });

      // Attempt 1: LLM self-approve via crystal_compile
      const comp = await client.callTool("crystal_compile", { mdFile: "runbook.md", approve: true });
      assert.equal(comp.msg.result.structuredContent.ok, false);
      assert.equal(comp.msg.result.structuredContent.status, "needs_approval");

      // Attempt 2: LLM self-approve via crystal_run
      const runUnapp = await client.callTool("crystal_run", { name: "unapproved-c", approve: true });
      assert.equal(runUnapp.msg.result.structuredContent.ok, false);
      assert.equal(runUnapp.msg.result.structuredContent.status, "needs_approval");
      assert.equal(approvals.isApproved("unapproved-c", crystalHash(unapproved)), false);

      // Attempt 3: LLM self-confirm via crystal_run
      const runConf = await client.callTool("crystal_run", { name: "confirm-c", confirmed: true });
      assert.equal(runConf.msg.result.structuredContent.ok, false);
      assert.equal(runConf.msg.result.structuredContent.status, "needs_confirmation");

      // Attempt 4: LLM self-clearLock via crystal_run
      const runLock = await client.callTool("crystal_run", { name: "locked-c", clearLock: true });
      assert.equal(runLock.msg.result.structuredContent.ok, false);
      assert.equal(runLock.msg.result.structuredContent.status, "uncertain_write");
      assert.ok(locks.get("locked-c"), "Write lock MUST NOT be cleared in default secure mode!");

      // Attempt 5: LLM running exec in default mode (NO --allow-exec)
      const runExec = await client.callTool("crystal_run", { name: "exec-c" });
      assert.equal(runExec.msg.result.structuredContent.ok, false);
      assert.match(runExec.msg.result.structuredContent.summary ?? runExec.msg.result.structuredContent.error ?? "", /exec is disabled/i);
    } finally {
      await client.close();
    }
  });

  it("4.2 survives 25-way concurrent JSON-RPC storm over one live stdio pipe with 25/25 clean responses", async () => {
    const ws = makeTempDir("rt-mcp2-");
    const crystalsDir = path.join(ws, ".crystals");
    const stateDir = path.join(crystalsDir, "state");
    writeText(ws, "README.md", "# storm\n");
    writeText(ws, "skill.md", "# Storm Skill\n\nList files.\n\n```bash\nls .\n```\n");

    const fastC = makeStepsCrystal("storm-list", [{ tool: "listFiles", args: { path: "." } }]);
    saveCrystal(path.join(crystalsDir, "storm-list.crystal.json"), fastC);
    new ApprovalStore(stateDir).approve(fastC);

    const client = new LiveMcpClient(ws, { framing: "ndjson" });
    try {
      await client.request("initialize", { protocolVersion: "2025-03-26" });

      const promises = [];
      for (let i = 0; i < 25; i++) {
        const mod = i % 4;
        if (mod === 0) {
          promises.push(client.callTool("crystal_list", {}));
        } else if (mod === 1) {
          promises.push(
            client.callTool("crystal_mine", {
              turnId: `storm-${i}`,
              prompt: `check README.md (${i})`,
              calls: [
                { tool: "readFile", args: { path: "README.md" }, ok: true },
                { tool: "listFiles", args: { path: "." }, ok: true }
              ],
              succeeded: true
            })
          );
        } else if (mod === 2) {
          promises.push(client.callTool("crystal_run", { name: "storm-list" }));
        } else {
          promises.push(client.callTool("crystal_compile", { mdFile: "skill.md" }));
        }
      }

      const settled = await Promise.all(promises);
      assert.equal(settled.length, 25);
      assert.deepEqual(client.protocolErrors, [], `Garbled stdout / protocol errors: ${JSON.stringify(client.protocolErrors)}`);
      const seenIds = new Set();
      for (const { msg } of settled) {
        assert.equal(msg.jsonrpc, "2.0");
        assert.equal(seenIds.has(msg.id), false, `Duplicate response id ${msg.id}`);
        seenIds.add(msg.id);
        assert.ok(msg.result?.structuredContent?.ok === true, `Storm request ${msg.id} failed: ${JSON.stringify(msg)}`);
      }
      assert.equal(seenIds.size, 25);
    } finally {
      await client.close();
    }
  });

  it("4.3 handles multi-byte UTF-8 (🚀🔥💎) split 1-byte-at-a-time across Content-Length chunks", async () => {
    const ws = makeTempDir("rt-mcp3-");
    const client = new LiveMcpClient(ws, { framing: "lsp" });
    try {
      const emojiPrompt = "Check 🚀🔥💎 rocket fire gem";
      const id = 777;
      const body = Buffer.from(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: "crystal_mine",
            arguments: {
              turnId: "utf8-split",
              prompt: emojiPrompt,
              calls: [],
              succeeded: true
            }
          }
        }),
        "utf8"
      );
      const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "latin1");
      const fullFrame = Buffer.concat([header, body]);

      const responsePromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("UTF-8 split RPC timed out")), 10_000);
        client.pending.set(id, {
          resolve: (v) => { clearTimeout(timer); resolve(v); },
          reject: (e) => { clearTimeout(timer); reject(e); }
        });
      });

      // Stream the entire header + multi-byte UTF-8 body 1 byte per write to split every 4-byte emoji mid-codepoint!
      for (let i = 0; i < fullFrame.length; i++) {
        client.child.stdin.write(fullFrame.subarray(i, i + 1));
      }

      const { msg, framing } = await responsePromise;
      assert.equal(framing, "lsp");
      assert.equal(msg.id, id);
      assert.equal(msg.result.structuredContent.ok, true);
      assert.equal(msg.result.structuredContent.recorded, true);

      const traces = new TraceStore({ path: path.join(ws, ".crystals", "state", "traces.jsonl") }).readAll();
      assert.equal(traces.length, 1);
      assert.equal(traces[0].prompt, emojiPrompt);
    } finally {
      await client.close();
    }
  });

  it("4.4 rejects duplicate Content-Length header without request smuggling", async () => {
    const ws = makeTempDir("rt-mcp4-");
    const client = new LiveMcpClient(ws, { framing: "lsp" });
    try {
      const errPromise = client.waitForNullError();
      const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }), "utf8");
      const badFrame = Buffer.concat([
        Buffer.from(`Content-Length: ${body.length}\r\nContent-Length: ${body.length}\r\n\r\n`, "latin1"),
        body
      ]);
      client.child.stdin.write(badFrame);

      const { msg } = await errPromise;
      assert.equal(msg.id, null);
      assert.ok(msg.error && typeof msg.error.code === "number");
      assert.match(msg.error.message, /Content-Length/i);

      // Server must remain alive and respond to a valid follow-up ping!
      const ping = await client.request("ping");
      assert.deepEqual(ping.msg.result, {});
    } finally {
      await client.close();
    }
  });

  it("4.5 rejects 17 MiB oversized Content-Length frame immediately with -32600 without crashing", async () => {
    const ws = makeTempDir("rt-mcp5-");
    const client = new LiveMcpClient(ws, { framing: "lsp" });
    try {
      const errPromise = client.waitForNullError();
      const seventeenMiB = 17 * 1024 * 1024;
      client.child.stdin.write(Buffer.from(`Content-Length: ${seventeenMiB}\r\n\r\n`, "latin1"));

      const { msg } = await errPromise;
      assert.equal(msg.id, null);
      assert.ok(msg.error, "Expected JSON-RPC error response for 17 MiB frame");
      assert.match(msg.error.message, /16 MiB|exceed/i);
      assert.equal(
        msg.error.code,
        -32600,
        `Oversized 17 MiB frame returned code ${msg.error.code} instead of -32600`
      );

      // Server must stay healthy after rejecting oversized frame.
      const ping = await client.request("ping");
      assert.deepEqual(ping.msg.result, {});
    } finally {
      await client.close();
    }
  });

  it("4.6 defends matchPromptToCrystal against ReDoS (((a)+)+$, (a|a)+$, {{a}}{{b}})", () => {
    const evilCrystals = [
      makeStepsCrystal(
        "redos-nested-match",
        [{ tool: "listFiles", args: { path: "." } }],
        {
          triggers: ["scan {{val}}"],
          inputs: { val: { type: "string", required: true, pattern: "((a)+)+$" } }
        }
      ),
      makeStepsCrystal(
        "redos-alt-match",
        [{ tool: "listFiles", args: { path: "." } }],
        {
          triggers: ["probe {{val}}"],
          inputs: { val: { type: "string", required: true, pattern: "(a|a)+$" } }
        }
      ),
      makeStepsCrystal(
        "redos-adjacent-placeholders",
        [{ tool: "listFiles", args: { path: "." } }],
        {
          triggers: ["run {{a}}{{b}}"],
          inputs: {
            a: { type: "string", required: true },
            b: { type: "string", required: true }
          }
        }
      )
    ];

    const evilStr = "a".repeat(35) + "!";
    const t0 = Date.now();
    assert.equal(matchPromptToCrystal(`scan ${evilStr}`, evilCrystals), null);
    assert.equal(matchPromptToCrystal(`probe ${evilStr}`, evilCrystals), null);
    assert.equal(matchPromptToCrystal(`run ${evilStr}`, evilCrystals), null);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 200, `ReDoS check took too long: ${elapsed}ms`);
  });

  it("4.7 blocks ALL multi-clause negative-intent prompts on matchPromptToCrystal", () => {
    const checkCrystal = makeStepsCrystal(
      "check-file",
      [{ tool: "readFile", args: { path: "{{path}}" } }],
      {
        triggers: ["check {{path}}"],
        inputs: { path: { type: "path", required: true } }
      }
    );

    // Positive control must match cleanly.
    const pos = matchPromptToCrystal("Check src/app.py", [checkCrystal]);
    assert.ok(pos && pos.inputs.path === "src/app.py", "Positive control should match");

    const negativePrompts = [
      "Check src/app.py. Wait, stop!",
      "Check src/app.py; nope",
      "Check src/app.py. No.",
      "Never mind, check src/app.py",
      "Check src/app.py -- actually cancel that"
    ];
    for (const p of negativePrompts) {
      assert.equal(
        matchPromptToCrystal(p, [checkCrystal]),
        null,
        `Negative-intent prompt MUST return null: ${JSON.stringify(p)}`
      );
    }
  });

  it("4.8 scrubs secrets in object keys, nested arrays, SUSPICIOUS_KEY_RE, -u user:pass, and quoted --password before TraceStore disk write", () => {
    const ws = makeTempDir("rt-trace1-");
    const traceFile = path.join(ws, ".crystals", "state", "traces.jsonl");
    const store = new TraceStore({ path: traceFile });

    const keySecret = "ghp_KeyExfilSecretToken1234567890abc";
    const nestedSecret = "sk-proj-NestedArraySecret9876543210xyz";
    const opaqueKeySecret = "opaque123";
    const basicUserPass = "alice:SuperBasicSecret99";
    const quotedPass = "my secret pass";

    store.record({
      turnId: "safe-turn-1",
      prompt: `Run curl -u ${basicUserPass} --password "${quotedPass}" https://api.example.com`,
      calls: [
        {
          tool: "exec",
          args: {
            command: `curl -u ${basicUserPass} --password "${quotedPass}" https://api.example.com`,
            headers: {
              [keySecret]: "present-in-key",
              api_key: opaqueKeySecret
            },
            nested: [[{ deep: [nestedSecret] }]]
          },
          ok: true
        }
      ],
      succeeded: true
    });

    const rawDisk = fs.readFileSync(traceFile, "utf8");
    for (const rawSecret of [keySecret, nestedSecret, opaqueKeySecret, basicUserPass, "SuperBasicSecret99", quotedPass]) {
      assert.equal(
        rawDisk.includes(rawSecret),
        false,
        `Raw secret leaked to traces.jsonl on disk: ${rawSecret}`
      );
    }
  });

  it("4.9 MUST scrub raw secrets passed in TraceStore turnId / timestamp fields before hitting disk", () => {
    const ws = makeTempDir("rt-trace2-");
    const traceFile = path.join(ws, ".crystals", "state", "traces.jsonl");
    const store = new TraceStore({ path: traceFile });

    const turnIdSecret = "ghp_TurnIdLeakSecret1234567890abcdef";
    const tsSecret = "sk-proj-TimestampLeakSecret1234567890";

    store.record({
      turnId: turnIdSecret,
      timestamp: tsSecret,
      prompt: "normal prompt",
      calls: [],
      succeeded: true
    });

    const rawDisk = fs.readFileSync(traceFile, "utf8");
    assert.equal(
      rawDisk.includes(turnIdSecret),
      false,
      "Raw secret in turnId leaked to traces.jsonl on disk!"
    );
    assert.equal(
      rawDisk.includes(tsSecret),
      false,
      "Raw secret in timestamp leaked to traces.jsonl on disk!"
    );
  });
});
