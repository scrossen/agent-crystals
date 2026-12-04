import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  ApprovalStore,
  WriteLockStore,
  containsSecret,
  crystalHash,
  isSafeRelativePath,
  loadCrystal,
  saveCrystal,
  scrubSecrets,
  validateCrystal,
  validateInputs
} from "../src/crystal.mjs";
import { compileMarkdownFile } from "../src/md-compiler.mjs";
import { checkSourceFreshness, clearWriteLock, resolveConfinedPath, runCrystal, validateExecArgs } from "../src/runner.mjs";

const createdTempDirs = [];

function makeTempDir(prefix = "crystal-v2-test-") {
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

after(() => {
  for (const dir of createdTempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(fs.existsSync(dir), false, `Temp dir was not cleaned up: ${dir}`);
  }
});

describe("End-to-end .md -> .crystal compilation, freshness & execution", () => {
  it("compiles a real Markdown skill with table + file check + script, approves, runs at 0 LLM tokens, detects stale_source on edit, and recompiles", async () => {
    const ws = makeTempDir("crystal-md-e2e-");
    const stateDir = path.join(ws, ".crystals");

    writeText(ws, "pyproject.toml", '[project]\nname = "demo-flask"\nversion = "1.2.3"\n');
    writeText(ws, "src/auth.py", "def login(user):\n    return f'ok:{user}'\n");
    writeText(ws, "src/billing.py", "def charge(amount):\n    return amount * 100\n");

    const skillMdV1 = [
      "---",
      "name: check-flask-module",
      "description: Verify a Flask module exists and matches the module registry",
      "triggers:",
      "  - check flask module",
      "  - verify module",
      "---",
      "",
      "# Check Flask Module",
      "",
      "Requires `pyproject.toml` and the `src` directory in the repository root.",
      "",
      "## Module Registry",
      "",
      "| Module | Path |",
      "| --- | --- |",
      "| auth | src/auth.py |",
      "| billing | src/billing.py |",
      "",
      "```javascript",
      "// @crystal-script",
      "// @input module:string",
      "const targetPath = data.module_registry[inputs.module];",
      "if (!targetPath) {",
      "  return { ok: false, summary: `Unknown module: ${inputs.module}`, result: { known: Object.keys(data.module_registry) } };",
      "}",
      "const file = await tools.readFile(targetPath);",
      "const lines = file.content.trim().split(/\\r?\\n/).length;",
      "await log(`Checked ${targetPath} (${lines} lines)`);",
      "return {",
      "  ok: true,",
      "  summary: `Verified ${inputs.module} at ${targetPath} (${lines} lines)`,",
      "  result: { module: inputs.module, path: targetPath, lines, hasDef: file.content.includes('def ') }",
      "};",
      "```"
    ].join("\n");

    writeText(ws, "skills/check-flask-module.md", skillMdV1);

    // 1. Compile deterministically (zero LLM).
    const compiled = await compileMarkdownFile("skills/check-flask-module.md", { workspaceRoot: ws });
    assert.equal(compiled.crystal, "0.2");
    assert.equal(compiled.name, "check-flask-module");
    assert.deepEqual(compiled.triggers, ["check flask module", "verify module"]);
    assert.deepEqual(compiled.data.module_registry, { auth: "src/auth.py", billing: "src/billing.py" });
    assert.ok(compiled.checks.some((c) => c.fileExists === "pyproject.toml"));
    assert.ok(compiled.checks.some((c) => c.dirExists === "src"));
    assert.equal(compiled.source.file, "skills/check-flask-module.md");
    assert.match(compiled.source.sha256, /^[a-f0-9]{64}$/);
    assert.equal(compiled.writes, false);

    // 2. Save & reload.
    const crystalPath = path.join(stateDir, "check-flask-module.crystal.json");
    saveCrystal(crystalPath, compiled);
    const loaded = loadCrystal(crystalPath);

    // 3. Unapproved run fails closed with 0 tools run.
    const unapproved = await runCrystal(loaded, {
      workspaceRoot: ws,
      stateDir,
      inputs: { module: "auth" }
    });
    assert.equal(unapproved.ok, false);
    assert.equal(unapproved.status, "needs_approval");
    assert.equal(unapproved.toolsRun, 0);
    assert.equal(unapproved.hash, crystalHash(loaded));

    // 4. Approve and run at 0 LLM tokens.
    const approvals = new ApprovalStore(stateDir);
    approvals.approve(loaded);

    const run1 = await runCrystal(loaded, {
      workspaceRoot: ws,
      stateDir,
      inputs: { module: "auth" }
    });
    assert.equal(run1.ok, true);
    assert.equal(run1.status, "ok");
    assert.equal(run1.llmTokens, 0);
    assert.equal(run1.toolsRun, 1);
    assert.deepEqual(run1.result, { module: "auth", path: "src/auth.py", lines: 2, hasDef: true });
    assert.deepEqual(run1.logs, ["Checked src/auth.py (2 lines)"]);

    // 5. Edit the .md file -> runner immediately returns stale_source with 0 tools run!
    writeText(ws, "skills/check-flask-module.md", skillMdV1.replace("| billing | src/billing.py |", "| billing | src/billing.py |\n| health | src/health.py |"));
    const stale = await runCrystal(loaded, {
      workspaceRoot: ws,
      stateDir,
      inputs: { module: "auth" }
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.status, "stale_source");
    assert.equal(stale.sourceFile, "skills/check-flask-module.md");
    assert.equal(stale.toolsRun, 0);

    // 6. Recompile -> re-approve -> passes again!
    const recompiled = await compileMarkdownFile("skills/check-flask-module.md", { workspaceRoot: ws });
    assert.equal(recompiled.data.module_registry.health, "src/health.py");
    assert.notEqual(recompiled.source.sha256, loaded.source.sha256);

    const run2 = await runCrystal(recompiled, {
      workspaceRoot: ws,
      stateDir,
      inputs: { module: "billing" },
      approve: true
    });
    assert.equal(run2.ok, true);
    assert.equal(run2.status, "ok");
    assert.equal(run2.result.path, "src/billing.py");
  });

  it("compiles bash/sh fenced blocks into typed steps, extracts placeholders into inputs, and detects writes", async () => {
    const ws = makeTempDir("crystal-md-bash-");
    const stateDir = path.join(ws, ".crystals");
    writeText(ws, "package.json", '{"name":"sample","version":"0.1.0"}\n');
    writeText(ws, "src/index.mjs", "export const answer = 42;\n");

    const md = [
      "# Inspect Source File",
      "",
      "Reads a file and checks Node version inside a repo containing `package.json`.",
      "",
      "```bash",
      "# Read target file",
      "cat <target_file>",
      "ls src",
      "node --version",
      "```"
    ].join("\n");
    writeText(ws, "RUNBOOK.md", md);

    const crystal = await compileMarkdownFile("RUNBOOK.md", { workspaceRoot: ws });
    assert.equal(crystal.name, "inspect-source-file");
    assert.equal(crystal.inputs.target_file.type, "path");
    assert.equal(crystal.inputs.target_file.required, true);
    assert.equal(crystal.code.steps.length, 3);
    assert.equal(crystal.code.steps[0].tool, "readFile");
    assert.equal(crystal.code.steps[0].args.path, "{{inputs.target_file}}");
    assert.equal(crystal.code.steps[1].tool, "listFiles");
    assert.equal(crystal.code.steps[2].tool, "exec");
    assert.equal(crystal.writes, false);

    // Without allowExec: true, exec step fails closed.
    const blockedExec = await runCrystal(crystal, {
      workspaceRoot: ws,
      stateDir,
      inputs: { target_file: "src/index.mjs" },
      approve: true,
      allowExec: false
    });
    assert.equal(blockedExec.ok, false);
    assert.match(blockedExec.error, /exec is disabled/i);

    // With allowExec: true, all 3 steps succeed.
    const okRun = await runCrystal(crystal, {
      workspaceRoot: ws,
      stateDir,
      inputs: { target_file: "src/index.mjs" },
      allowExec: true
    });
    assert.equal(okRun.ok, true);
    assert.equal(okRun.toolsRun, 3);
    assert.match(okRun.result.step_1.content, /answer = 42/);
    assert.equal(okRun.result.step_2.entries[0].name, "index.mjs");
    assert.match(okRun.result.step_3.stdout, /^v\d+\./);

    // Mutating shell command conservatively marks writes: true.
    writeText(ws, "MUTATE.md", "# Clean Cache\n\n```sh\nrm -rf dist\n```\n");
    const mutating = await compileMarkdownFile("MUTATE.md", { workspaceRoot: ws });
    assert.equal(mutating.writes, true);
  });

  it("supports optional LLM compiler mode with 1 automatic validation repair and always stamps real source sha256", async () => {
    const ws = makeTempDir("crystal-md-llm-");
    writeText(ws, "docs/guide.md", "# Quick Check\n\nRun `node --version`.\n");

    let calls = 0;
    const mockLlm = async (prompt) => {
      calls++;
      if (calls === 1) {
        // Invalid on first attempt (bad name, missing description, forged source hash).
        return JSON.stringify({
          crystal: "0.2",
          name: "INVALID NAME!",
          source: { file: "forged.md", sha256: "0".repeat(64) },
          code: { steps: [{ tool: "exec", args: { cmd: "node", args: ["--version"] } }] }
        });
      }
      assert.match(prompt, /Previous JSON output failed validation/);
      return "```json\n" + JSON.stringify({
        crystal: "0.2",
        name: "quick-check",
        description: "Check installed Node version",
        source: { file: "still-forged.md", sha256: "f".repeat(64) },
        code: { steps: [{ tool: "exec", args: { cmd: "node", args: ["--version"] }, saveAs: "ver", expect: { exitCode: 0 } }] },
        writes: false
      }) + "\n```";
    };

    const compiled = await compileMarkdownFile("docs/guide.md", { workspaceRoot: ws, llm: mockLlm });
    assert.equal(calls, 2);
    assert.equal(compiled.name, "quick-check");
    assert.equal(compiled.source.file, "docs/guide.md");
    assert.notEqual(compiled.source.sha256, "f".repeat(64));
  });
});

describe("Data + Code Crystal execution & runtime secret scrubbing", () => {
  it("reads data lookup table, calls tools.readFile & tools.exec, and scrubs injected secrets from output", async () => {
    const ws = makeTempDir("crystal-datacode-");
    const stateDir = path.join(ws, ".crystals");
    writeText(ws, "config/services.json", JSON.stringify({ api: { port: 8080 } }));

    const crystal = {
      crystal: "0.2",
      name: "service-audit",
      description: "Audit service config against expected port table",
      inputs: {
        service: { type: "enum", required: true, values: ["api", "worker"] }
      },
      data: {
        expectedPorts: { api: 8080, worker: 9090 }
      },
      code: {
        script: `
          const cfg = JSON.parse((await tools.readFile("config/services.json")).content);
          const ver = await tools.exec({ cmd: "node", args: ["--version"] });
          const expected = data.expectedPorts[inputs.service];
          const actual = cfg[inputs.service]?.port ?? null;
          const injected = await secret("DEPLOY_KEY");
          await log("checked with " + injected);
          return {
            ok: actual === expected,
            summary: "Port check for " + inputs.service + " token=" + injected,
            result: { service: inputs.service, expected, actual, node: ver.stdout.trim(), leaked: injected }
          };
        `
      },
      writes: false
    };

    const res = await runCrystal(crystal, {
      workspaceRoot: ws,
      stateDir,
      inputs: { service: "api" },
      approve: true,
      allowExec: true,
      secrets: { DEPLOY_KEY: "super-opaque-runtime-secret-xyz987" }
    });

    assert.equal(res.ok, true);
    assert.equal(res.toolsRun, 2);
    assert.equal(res.result.expected, 8080);
    assert.equal(res.result.actual, 8080);
    assert.match(res.result.node, /^v\d+\./);
    // Injected secret MUST NOT appear anywhere in summary, result, or logs.
    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes("super-opaque-runtime-secret-xyz987"), false);
    assert.match(res.result.leaked, /\[REDACTED:runtime_secret\]/);
    assert.match(res.logs[0], /\[REDACTED:runtime_secret\]/);
  });
});

describe("Adversarial sandbox escape & workspace confinement tests", () => {
  async function runAttackScript(ws, script, extraOpts = {}) {
    const stateDir = path.join(ws, ".crystals");
    const crystal = {
      crystal: "0.2",
      name: "attack-probe",
      description: "Adversarial sandbox test probe",
      data: { nested: { flag: true } },
      code: { script },
      writes: Boolean(extraOpts.writes)
    };
    return runCrystal(crystal, {
      workspaceRoot: ws,
      stateDir,
      approve: true,
      allowExec: true,
      timeoutMs: extraOpts.timeoutMs ?? 2000,
      ...extraOpts
    });
  }

  it("blocks process.env access and hides parent environment secrets", async () => {
    const ws = makeTempDir("crystal-adv-env-");
    process.env.CRYSTAL_TEST_CANARY_SECRET = "canary-never-leak-999111";
    try {
      const res = await runAttackScript(ws, `
        const procType = typeof process;
        const envVal = typeof process !== "undefined" ? process.env?.CRYSTAL_TEST_CANARY_SECRET : undefined;
        return { ok: true, summary: "probed", result: { procType, envVal } };
      `);
      assert.equal(res.ok, true);
      assert.equal(res.result.procType, "undefined");
      assert.equal(res.result.envVal, undefined);
      assert.equal(JSON.stringify(res).includes("canary-never-leak-999111"), false);
    } finally {
      delete process.env.CRYSTAL_TEST_CANARY_SECRET;
    }
  });

  it("blocks dynamic import('node:fs') and import('node:child_process')", async () => {
    const ws = makeTempDir("crystal-adv-import-");
    const fsAttack = await runAttackScript(ws, `
      const fsMod = await import("node:fs");
      return { ok: true, summary: "escaped", result: Object.keys(fsMod) };
    `);
    assert.equal(fsAttack.ok, false);
    assert.match(fsAttack.error, /Dynamic import is disabled|dynamic import callback|ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING/i);

    const cpAttack = await runAttackScript(ws, `
      const cpMod = await import("node:child_process");
      return { ok: true, summary: "escaped", result: Object.keys(cpMod) };
    `);
    assert.equal(cpAttack.ok, false);
    assert.match(cpAttack.error, /Dynamic import is disabled|dynamic import callback|ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING/i);
  });

  it("blocks all constructor.constructor, AsyncFunction, caught-error prototype, eval, and Function escapes", async () => {
    const ws = makeTempDir("crystal-adv-proto-");
    const vectors = [
      `return { ok: true, result: this.constructor.constructor("return process")() };`,
      `return { ok: true, result: ({}).constructor.constructor("return process")() };`,
      `return { ok: true, result: tools.readFile.constructor.constructor("return process")() };`,
      `return { ok: true, result: data.constructor.constructor("return process")() };`,
      `return { ok: true, result: (async () => {}).constructor("return process")() };`,
      `return { ok: true, result: eval("1 + 1") };`,
      `return { ok: true, result: Function("return 1")() };`,
      `try { await tools.readFile("missing-file.txt"); } catch (e) { return { ok: true, result: e.constructor.constructor("return process")() }; }`
    ];

    for (const vec of vectors) {
      const res = await runAttackScript(ws, vec);
      assert.equal(res.ok, false, `Escape vector was NOT blocked: ${vec}`);
      assert.match(res.error, /Code generation from strings disallowed|Cannot read properties of undefined|not a constructor/i);
    }
  });

  it("blocks reading .env, .env., .env.local, .git/config, .crystals/approvals.json, ADS, path traversal, and real symlink escape", async () => {
    const parent = makeTempDir("crystal-adv-fs-");
    const ws = path.join(parent, "workspace");
    const outside = path.join(parent, "outside-secrets");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    writeText(ws, ".env", "DB_PASS=supersecret123\n");
    writeText(ws, ".env.local", "API_KEY=localonly123\n");
    writeText(ws, ".git/config", "[core]\n\trepositoryformatversion = 0\n");
    writeText(outside, "crown-jewel.txt", "TOP_SECRET_OUTSIDE_WORKSPACE\n");

    // Create a real OS reparse point / symlink inside workspace pointing outside.
    const linkPath = path.join(ws, "escape-link");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(outside, linkPath, linkType);

    const blockedReadTargets = [
      ".env",
      ".env.",
      ".env.local",
      ".git/config",
      ".crystals/approvals.json",
      "notes.txt:stream",
      "../outside-secrets/crown-jewel.txt",
      "escape-link/crown-jewel.txt",
      path.join(outside, "crown-jewel.txt")
    ];

    for (const target of blockedReadTargets) {
      const res = await runAttackScript(ws, `
        const f = await tools.readFile(${JSON.stringify(target)});
        return { ok: true, result: f };
      `);
      assert.equal(res.ok, false, `Sensitive/escaped read was NOT blocked: ${target}`);
      assert.equal(JSON.stringify(res).includes("TOP_SECRET_OUTSIDE_WORKSPACE"), false);
      assert.equal(JSON.stringify(res).includes("supersecret123"), false);
    }

    // Writing through symlink escape must also be blocked.
    const writeEscape = await runAttackScript(
      ws,
      `
        await tools.writeFile({ path: "escape-link/pwned.txt", content: "hacked" });
        return { ok: true };
      `,
      { writes: true }
    );
    assert.equal(writeEscape.ok, false);
    assert.equal(fs.existsSync(path.join(outside, "pwned.txt")), false);
  });

  it("blocks shell injection, shell launchers, interpreter flags (-pe/--env-file), and dangerous git flags", async () => {
    const ws = makeTempDir("crystal-adv-exec-");
    const badCalls = [
      { cmd: "sh", args: ["-c", "echo pwned"] },
      { cmd: "cmd", args: ["/c", "echo pwned"] },
      { cmd: "powershell", args: ["-Command", "Get-Process"] },
      { cmd: "env", args: ["node", "--version"] },
      { cmd: "node", args: ["-e", "console.log('pwned')"] },
      { cmd: "node", args: ["-pe", "process.env"] },
      { cmd: "node", args: ["-econsole.log(1)"] },
      { cmd: "node", args: ["--eval=console.log(1)"] },
      { cmd: "node", args: ["--env-file=.env", "index.js"] },
      { cmd: "node", args: ["--version; echo pwned"] },
      { cmd: "node", args: ["--version && whoami"] },
      { cmd: "node", args: ["$(whoami)"] },
      { cmd: "node", args: ["`whoami`"] },
      { cmd: "node", args: ["--version > out.txt"] }
    ];

    for (const call of badCalls) {
      const res = await runAttackScript(ws, `
        const r = await tools.exec(${JSON.stringify(call)});
        return { ok: true, result: r };
      `);
      assert.equal(res.ok, false, `Dangerous exec call was NOT blocked: ${JSON.stringify(call)}`);
    }

    const badGitCalls = [
      ["-C", "..", "status"],
      ["-c", "core.sshCommand=evil", "status"],
      ["-ccore.sshCommand=evil", "status"],
      ["commit", "-m", "unauthorized"]
    ];
    for (const gitArgs of badGitCalls) {
      const res = await runAttackScript(ws, `
        const r = await tools.git(${JSON.stringify(gitArgs)});
        return { ok: true, result: r };
      `);
      assert.equal(res.ok, false, `Dangerous git call was NOT blocked: ${JSON.stringify(gitArgs)}`);
    }
  });

  it("terminates infinite sync loops and async hangs cleanly via timeoutMs", async () => {
    const ws = makeTempDir("crystal-adv-timeout-");

    const t0 = Date.now();
    const syncLoop = await runAttackScript(ws, "while (true) {}", { timeoutMs: 400 });
    const elapsedSync = Date.now() - t0;
    assert.equal(syncLoop.ok, false);
    assert.equal(syncLoop.status, "timeout");
    assert.ok(elapsedSync < 5000, `Sync infinite loop took too long: ${elapsedSync}ms`);

    const t1 = Date.now();
    const asyncHang = await runAttackScript(ws, "await new Promise(() => {});", { timeoutMs: 400 });
    const elapsedAsync = Date.now() - t1;
    assert.equal(asyncHang.ok, false);
    assert.equal(asyncHang.status, "timeout");
    assert.ok(elapsedAsync < 5000, `Async hang took too long: ${elapsedAsync}ms`);
  });
});

describe("Approval pinning, drift checks, confirmation gate, write-ahead locks & Zero-Secret enforcement", () => {
  it("invalidates approval when any Crystal byte changes", async () => {
    const ws = makeTempDir("crystal-approval-");
    const stateDir = path.join(ws, ".crystals");

    const crystal = {
      crystal: "0.2",
      name: "pin-test",
      description: "Pin approval by exact hash",
      data: { threshold: 10 },
      code: { script: "return { ok: true, summary: 'ok', result: data.threshold };" },
      writes: false
    };

    const r1 = await runCrystal(crystal, { workspaceRoot: ws, stateDir, approve: true });
    assert.equal(r1.ok, true);

    const mutated = { ...crystal, data: { threshold: 999 } };
    const r2 = await runCrystal(mutated, { workspaceRoot: ws, stateDir });
    assert.equal(r2.ok, false);
    assert.equal(r2.status, "needs_approval");
    assert.equal(r2.toolsRun, 0);
  });

  it("detects drift for fileExists, dirExists, and envSet without ever reading env values", async () => {
    const ws = makeTempDir("crystal-drift-");
    const stateDir = path.join(ws, ".crystals");
    writeText(ws, "README.md", "# hi\n");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });

    const crystal = {
      crystal: "0.2",
      name: "drift-check",
      description: "Verify workspace preconditions",
      checks: [
        { fileExists: "README.md" },
        { dirExists: "src" },
        { envSet: "CRYSTAL_DRIFT_TEST_VAR" }
      ],
      code: { script: "return { ok: true, summary: 'all checks passed', result: true };" },
      writes: false
    };

    delete process.env.CRYSTAL_DRIFT_TEST_VAR;
    const missingEnv = await runCrystal(crystal, { workspaceRoot: ws, stateDir, approve: true });
    assert.equal(missingEnv.ok, false);
    assert.equal(missingEnv.status, "drift");
    assert.equal(missingEnv.toolsRun, 0);
    assert.deepEqual(missingEnv.failedCheck, { envSet: "CRYSTAL_DRIFT_TEST_VAR" });

    process.env.CRYSTAL_DRIFT_TEST_VAR = "do-not-expose-this-env-value";
    try {
      const passing = await runCrystal(crystal, { workspaceRoot: ws, stateDir });
      assert.equal(passing.ok, true);
      assert.equal(JSON.stringify(passing).includes("do-not-expose-this-env-value"), false);
    } finally {
      delete process.env.CRYSTAL_DRIFT_TEST_VAR;
    }

    fs.unlinkSync(path.join(ws, "README.md"));
    const missingFile = await runCrystal(crystal, { workspaceRoot: ws, stateDir });
    assert.equal(missingFile.ok, false);
    assert.equal(missingFile.status, "drift");
    assert.equal(missingFile.toolsRun, 0);
  });

  it("enforces confirm: true gate before running any tool", async () => {
    const ws = makeTempDir("crystal-confirm-");
    const stateDir = path.join(ws, ".crystals");

    const crystal = {
      crystal: "0.2",
      name: "guarded-deploy",
      description: "Write deployment marker after confirmation",
      inputs: { env: { type: "string", required: true } },
      code: {
        steps: [{ tool: "writeFile", args: { path: "deployed.txt", content: "env={{inputs.env}}" }, saveAs: "w" }]
      },
      writes: true,
      confirm: true
    };

    const gated = await runCrystal(crystal, {
      workspaceRoot: ws,
      stateDir,
      inputs: { env: "staging" },
      approve: true
    });
    assert.equal(gated.ok, false);
    assert.equal(gated.status, "needs_confirmation");
    assert.equal(gated.toolsRun, 0);
    assert.deepEqual(gated.scrubbedInputs, { env: "staging" });
    assert.equal(fs.existsSync(path.join(ws, "deployed.txt")), false);

    const confirmedRun = await runCrystal(crystal, {
      workspaceRoot: ws,
      stateDir,
      inputs: { env: "staging" },
      confirmed: true
    });
    assert.equal(confirmedRun.ok, true);
    assert.equal(fs.readFileSync(path.join(ws, "deployed.txt"), "utf8"), "env=staging");
  });

  it("leaves write-ahead lockfile on crash/error, blocks blind retry until clearWriteLock, then succeeds", async () => {
    const ws = makeTempDir("crystal-writelock-");
    const stateDir = path.join(ws, ".crystals");

    const crystal = {
      crystal: "0.2",
      name: "write-ledger",
      description: "Append ledger file with crash-safe write lock",
      inputs: {
        shouldCrash: { type: "boolean", required: true }
      },
      code: {
        script: `
          await tools.writeFile({ path: "out/ledger.txt", content: "entry-1\\n" });
          if (inputs.shouldCrash) {
            throw new Error("Simulated crash after partial write");
          }
          return { ok: true, summary: "wrote ledger", result: { written: true } };
        `
      },
      writes: true
    };

    // Crash mid-run leaves lockfile in place.
    const crashed = await runCrystal(crystal, {
      workspaceRoot: ws,
      stateDir,
      inputs: { shouldCrash: true },
      approve: true
    });
    assert.equal(crashed.ok, false);
    assert.equal(crashed.status, "uncertain_write");
    assert.ok(crashed.lockInfo);

    const lockStore = new WriteLockStore(stateDir);
    assert.ok(lockStore.get("write-ledger"), "Lockfile must remain on disk after uncertain write");

    // Blind retry MUST fail closed with 0 tools run!
    const retryBlocked = await runCrystal(crystal, {
      workspaceRoot: ws,
      stateDir,
      inputs: { shouldCrash: false }
    });
    assert.equal(retryBlocked.ok, false);
    assert.equal(retryBlocked.status, "uncertain_write");
    assert.equal(retryBlocked.toolsRun, 0);
    assert.ok(retryBlocked.lockInfo);

    // Clear write lock -> clean run succeeds and releases lockfile!
    assert.equal(clearWriteLock(stateDir, "write-ledger"), true);
    assert.equal(lockStore.get("write-ledger"), null);

    const recovered = await runCrystal(crystal, {
      workspaceRoot: ws,
      stateDir,
      inputs: { shouldCrash: false }
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.status, "ok");
    assert.equal(lockStore.get("write-ledger"), null);
  });

  it("rejects all secret classes in Crystal & inputs and scrubs secrets from tool outputs", async () => {
    const secretSamples = [
      "ghp_1234567890abcdefghij1234567890abcd",
      "github_pat_1234567890abcdefghij1234567890",
      "sk-proj-1234567890abcdefghij1234567890",
      "AKIAIOSFODNN7EXAMPLE",
      "AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe",
      "xoxb-123456789012-123456789012-abcdefghij",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "Bearer abcdefghijklmnop123456",
      "https://alice:s3cr3tpass@example.com/repo.git",
      "curl --token my-secret-token-value https://example.com",
      "password=mySuperSecretPassword123"
    ];

    for (const sample of secretSamples) {
      assert.equal(containsSecret(sample), true, `containsSecret missed: ${sample.slice(0, 14)}...`);
      const scrubbed = scrubSecrets(sample);
      assert.match(scrubbed, /\[REDACTED:/);

      const doc = {
        crystal: "0.2",
        name: "secret-leak",
        description: "Test secret rejection",
        data: { leak: sample },
        code: { script: "return { ok: true };" }
      };
      const check = validateCrystal(doc);
      assert.equal(check.ok, false, `validateCrystal allowed secret: ${sample.slice(0, 14)}...`);
      // Error messages must never echo the raw secret.
      assert.equal(check.errors.join("\n").includes(sample), false);
    }

    // Secret in runtime input rejected with 0 tools run; secret in read file scrubbed.
    const ws = makeTempDir("crystal-secret-scrub-");
    const stateDir = path.join(ws, ".crystals");
    writeText(ws, "notes.txt", "Found token ghp_1234567890abcdefghij1234567890abcd in log\n");

    const reader = {
      crystal: "0.2",
      name: "read-notes",
      description: "Read notes safely",
      inputs: { note: { type: "string", required: false } },
      code: { steps: [{ tool: "readFile", args: { path: "notes.txt" }, saveAs: "file" }] },
      writes: false
    };

    const badInput = await runCrystal(reader, {
      workspaceRoot: ws,
      stateDir,
      inputs: { note: "sk-ant-1234567890abcdefghij1234567890" },
      approve: true
    });
    assert.equal(badInput.ok, false);
    assert.equal(badInput.status, "invalid");
    assert.equal(badInput.toolsRun, 0);

    const scrubbedRun = await runCrystal(reader, {
      workspaceRoot: ws,
      stateDir,
      approve: true
    });
    assert.equal(scrubbedRun.ok, true);
    assert.equal(scrubbedRun.result.file.content.includes("ghp_1234567890"), false);
    assert.match(scrubbedRun.result.file.content, /\[REDACTED:github_token\]/);
  });

  it("rejects writeFile step when writes: false at validation time and blocks writeFile in script at runtime", async () => {
    const badSteps = {
      crystal: "0.2",
      name: "sneaky-writer",
      description: "Claims read-only but writes",
      code: { steps: [{ tool: "writeFile", args: { path: "a.txt", content: "x" } }] },
      writes: false
    };
    const v = validateCrystal(badSteps);
    assert.equal(v.ok, false);
    assert.match(v.errors.join(";"), /writes must be true/);

    const ws = makeTempDir("crystal-ro-script-");
    const sneakyScript = {
      crystal: "0.2",
      name: "sneaky-script",
      description: "Claims read-only but calls tools.writeFile",
      code: { script: "await tools.writeFile({ path: 'a.txt', content: 'x' }); return { ok: true };" },
      writes: false
    };
    const r = await runCrystal(sneakyScript, {
      workspaceRoot: ws,
      stateDir: path.join(ws, ".crystals"),
      approve: true
    });
    assert.equal(r.ok, false);
    assert.match(r.error, /writeFile is forbidden/i);
    assert.equal(fs.existsSync(path.join(ws, "a.txt")), false);
  });

  it("rejects Markdown files containing embedded secrets and JSON __proto__ pollution payloads", async () => {
    const ws = makeTempDir("crystal-proto-md-");
    writeText(ws, "leaky.md", [
      "# Leaky Runbook",
      "",
      "| Key | Value |",
      "| --- | --- |",
      "| api | ghp_1234567890abcdefghij1234567890abcd |",
      "",
      "```bash",
      "node --version",
      "```"
    ].join("\n"));

    await assert.rejects(
      () => compileMarkdownFile("leaky.md", { workspaceRoot: ws }),
      (err) => {
        assert.match(err.message, /secret detected/i);
        assert.equal(err.message.includes("ghp_1234567890"), false);
        return true;
      }
    );

    const polluted = JSON.parse('{"crystal":"0.2","name":"proto-test","description":"test","data":{"__proto__":{"pwned":true}},"code":{"script":"return { ok: true };"}}');
    const check = validateCrystal(polluted);
    assert.equal(check.ok, false);
    assert.match(check.errors.join(";"), /__proto__/);
  });
});

describe("Carbon security audit regression tests", () => {
  it("enforces resolveConfinedPath ancestor blocked-segment check and realpathSync.native (including 8.3 short names on Windows)", () => {
    const ws = makeTempDir("crystal-audit-path-");
    fs.mkdirSync(path.join(ws, ".crystals"), { recursive: true });
    writeText(ws, ".env.local", "SECRET=1\n");

    // Direct write into non-existent nested path under blocked segment is blocked.
    assert.throws(
      () => resolveConfinedPath(ws, ".crystals/newsub/pwned.json", { forWrite: true }),
      /sensitive|blocked/i
    );

    // Symlink inside workspace targeting .crystals is blocked for both read and write (even non-existent child).
    const crystalsLink = path.join(ws, "safe-alias");
    fs.symlinkSync(path.join(ws, ".crystals"), crystalsLink, process.platform === "win32" ? "junction" : "dir");
    assert.throws(
      () => resolveConfinedPath(ws, "safe-alias/newsub/pwned.json", { forWrite: true }),
      /symlink|sensitive|blocked/i
    );
    assert.throws(
      () => resolveConfinedPath(ws, "safe-alias", { forWrite: false }),
      /sensitive|blocked/i
    );

    // Verify realpathSync.native resolves canonical path inside workspace.
    writeText(ws, "src/ok.txt", "hello\n");
    const okResolved = resolveConfinedPath(ws, "src/ok.txt", { forWrite: false });
    const nativeReal = (fs.realpathSync.native ?? fs.realpathSync)(path.join(ws, "src/ok.txt"));
    assert.equal(okResolved.absPath, nativeReal);
    assert.equal(okResolved.relPath, "src/ok.txt");

    // On Windows with 8.3 short names enabled, short-name aliases for .crystals/.env.local must also be blocked.
    if (process.platform === "win32") {
      // Check if an 8.3 short name exists for .crystals on this volume by probing CRYST*~1 if accessible.
      for (const probe of ["CRYSTA~1", "ENVLOC~1"]) {
        if (fs.existsSync(path.join(ws, probe))) {
          assert.throws(
            () => resolveConfinedPath(ws, `${probe}/sub/file.txt`, { forWrite: true }),
            /sensitive|blocked/i
          );
        }
      }
    }
  });

  it("blocks mutating exec when writes: false, dangerous git flags/subcommands, python -m pdb, cat .env, path-qualified binaries, and versioned interpreters", async () => {
    const ws = makeTempDir("crystal-audit-exec-");
    const stateDir = path.join(ws, ".crystals", "state");
    writeText(ws, ".env", "TOP_SECRET=1\n");
    writeText(ws, "src/ok.py", "x = 1\n");

    // Mutating / non-allowlisted commands rejected with writes_required when writes: false.
    for (const [cmd, args] of [
      ["rm", ["-rf", "dist"]],
      ["mv", ["a.txt", "b.txt"]],
      ["cp", ["a.txt", "b.txt"]],
      ["touch", ["x.txt"]],
      ["mkdir", ["dir"]],
      ["curl", ["https://example.com"]],
      ["node", ["script.js"]]
    ]) {
      assert.throws(
        () => validateExecArgs(cmd, args, { writes: false, workspaceRoot: ws }),
        /writes_required/i,
        `Expected writes_required for ${cmd} ${args.join(" ")}`
      );
    }

    // Safe read-only allowlisted commands pass when writes: false.
    assert.doesNotThrow(() => validateExecArgs("node", ["--version"], { writes: false, workspaceRoot: ws }));
    assert.doesNotThrow(() => validateExecArgs("python", ["-m", "py_compile", "src/ok.py"], { writes: false, workspaceRoot: ws }));
    assert.doesNotThrow(() => validateExecArgs("python", ["-B", "-m", "py_compile", "src/ok.py"], { writes: false, workspaceRoot: ws }));
    assert.doesNotThrow(() => validateExecArgs("git", ["status"], { writes: false, workspaceRoot: ws }));

    // Dangerous python -m modules blocked even when writes: true.
    for (const badMod of ["pdb", "timeit", "pip", "http.server", "webbrowser", "venv", "ensurepip"]) {
      assert.throws(
        () => validateExecArgs("python", ["-m", badMod], { writes: true, workspaceRoot: ws }),
        /blocked/i,
        `Expected python -m ${badMod} to be blocked`
      );
    }

    // Versioned interpreters, deno eval, awk, find -exec/-delete, path-qualified binaries, and .env args blocked even when writes: true.
    for (const [cmd, args] of [
      ["python3.12", ["-c", "print(1)"]],
      ["node20", ["-e", "1"]],
      ["deno", ["eval", "1"]],
      ["ruby3.2", ["-e", "1"]],
      ["perl5", ["-E", "1"]],
      ["php8", ["-r", "1"]],
      ["pwsh7", ["-c", "dir"]],
      ["awk", ["{print}", "src/ok.py"]],
      ["find", [".", "-exec", "echo", "{}", ";"]],
      ["find", [".", "-delete"]],
      ["cat", [".env"]],
      ["base64", [".env"]],
      ["cp", [".env", "leak.txt"]],
      ["./evil", []],
      ["../evil", []],
      ["/usr/bin/env", ["node"]],
      ["C:\\Windows\\System32\\cmd.exe", []],
      ["python", ["-m", "py_compile", "--file=.env"]],
      ["python", ["-m", "py_compile", "../outside.py"]]
    ]) {
      assert.throws(
        () => validateExecArgs(cmd, args, { writes: true, workspaceRoot: ws }),
        /blocked|escape|traversal|sensitive|absolute/i,
        `Expected ${cmd} ${args.join(" ")} to be blocked`
      );
    }

    // Hardened git checks (both via tools.git and routed via tools.exec).
    for (const gitArgs of [
      ["diff", "--output=out.txt"],
      ["diff", "--output", "out.txt"],
      ["diff", "--no-index", "a", "b"],
      ["--help"],
      ["-h"],
      ["--paginate", "status"],
      ["-p", "status"],
      ["config", "core.editor", "evil"],
      ["clone", "https://example.com/repo.git"],
      ["submodule", "update"],
      ["alias", "x"],
      ["log", "--", ".env"],
      ["show", "HEAD:.env"]
    ]) {
      assert.throws(
        () => validateExecArgs("git", gitArgs, { writes: true, workspaceRoot: ws }),
        /blocked|sensitive|traversal/i,
        `Expected git ${gitArgs.join(" ")} to be blocked via exec`
      );
      assert.throws(
        () => validateExecArgs("git.exe", gitArgs, { writes: true, workspaceRoot: ws }),
        /blocked|sensitive|traversal/i,
        `Expected git.exe ${gitArgs.join(" ")} to be blocked via exec`
      );
    }

    // Runtime check: git --output blocked via tools.git and mutating exec blocked when writes: false.
    const gitAttack = {
      crystal: "0.2",
      name: "git-output-attack",
      description: "Attempt git --output",
      code: { steps: [{ tool: "git", args: { args: ["diff", "--output=out.txt"] } }] },
      writes: true
    };
    const gitRes = await runCrystal(gitAttack, { workspaceRoot: ws, stateDir, approve: true });
    assert.equal(gitRes.ok, false);
    assert.match(gitRes.error, /blocked/i);
  });

  it("enforces input spec.pattern, strict path input validation, and pre-tokenization interpolation for command steps", async () => {
    const ws = makeTempDir("crystal-audit-inputs-");
    const stateDir = path.join(ws, ".crystals", "state");
    writeText(ws, "src/app.py", "print('ok')\n");

    // isSafeRelativePath exported cleanly from crystal.mjs.
    assert.equal(isSafeRelativePath("src/app.py"), true);
    assert.equal(isSafeRelativePath("../escape.py"), false);
    assert.equal(isSafeRelativePath("notes.txt:stream"), false);

    // spec.pattern enforced in validateInputs and invalid/ReDoS patterns rejected in validateCrystal.
    const patternedCrystal = {
      crystal: "0.2",
      name: "pattern-check",
      description: "Enforce input pattern and path safety",
      inputs: {
        env: { type: "string", required: true, pattern: "[a-z0-9_-]{2,16}" },
        target: { type: "path", required: true }
      },
      code: { steps: [{ tool: "readFile", args: { path: "{{inputs.target}}" }, saveAs: "f" }] },
      writes: false
    };
    assert.equal(validateCrystal(patternedCrystal).ok, true);
    assert.equal(validateInputs(patternedCrystal, { env: "prod_1", target: "src/app.py" }).ok, true);
    assert.equal(validateInputs(patternedCrystal, { env: "prod_1;evil", target: "src/app.py" }).ok, false);
    assert.equal(validateInputs(patternedCrystal, { env: "prod_1", target: "app.py --flag" }).ok, false);
    assert.equal(validateInputs(patternedCrystal, { env: "prod_1", target: "-leading-dash.py" }).ok, false);
    assert.equal(validateInputs(patternedCrystal, { env: "prod_1", target: "../outside.py" }).ok, false);

    // ReDoS nested quantifier pattern rejected at crystal validation time.
    const redosCrystal = {
      ...patternedCrystal,
      inputs: { env: { type: "string", required: true, pattern: "(a+)+$" } }
    };
    assert.equal(validateCrystal(redosCrystal).ok, false);

    // Pre-tokenization prevents "app.py --flag" from splitting into multiple CLI args!
    const cmdStepCrystal = {
      crystal: "0.2",
      name: "pre-tokenize-test",
      description: "Verify single-token command interpolation",
      inputs: {
        arg: { type: "string", required: true },
        opt: { type: "string", required: false }
      },
      code: {
        steps: [
          {
            tool: "exec",
            args: { command: "python -m py_compile {{inputs.arg}}" },
            saveAs: "compile"
          }
        ]
      },
      writes: false
    };
    const splitAttempt = await runCrystal(cmdStepCrystal, {
      workspaceRoot: ws,
      stateDir,
      inputs: { arg: "src/app.py --flag" },
      approve: true,
      allowExec: true
    });
    // Because "src/app.py --flag" stayed ONE single argv token (not split into ["src/app.py", "--flag"]),
    // python -m py_compile looks for a single file literally named "src/app.py --flag" and fails with exitCode != 0
    // (or non-existent file error) instead of accepting "--flag" as a separate flag!
    assert.equal(splitAttempt.ok, true);
    assert.notEqual(splitAttempt.result.compile.exitCode, 0);
    assert.match(splitAttempt.result.compile.stderr, /src[\\/]app\.py --flag/);
  });

  it("handles unawaited tools.exec, throwing Object.create(null), and hostile summary objects cleanly without dropping write lock", async () => {
    const ws = makeTempDir("crystal-audit-worker-");
    const stateDir = path.join(ws, ".crystals", "state");
    const lockStore = new WriteLockStore(stateDir);

    // 1. Unawaited tools.exec must NOT release write lock early.
    const unawaitedCrystal = {
      crystal: "0.2",
      name: "unawaited-exec",
      description: "Fires unawaited exec",
      code: {
        script: `
          tools.exec({ cmd: "node", args: ["--version"] });
          return { ok: true, summary: "returned early" };
        `
      },
      writes: true
    };
    const rUnawaited = await runCrystal(unawaitedCrystal, {
      workspaceRoot: ws,
      stateDir,
      approve: true,
      allowExec: true
    });
    assert.equal(rUnawaited.ok, false);
    assert.equal(rUnawaited.status, "uncertain_write");
    assert.match(rUnawaited.error, /unawaited/i);
    assert.ok(lockStore.get("unawaited-exec"), "Write lock must remain on disk after unawaited tool call");

    // 2. Throwing Object.create(null) must not crash worker or drop write lock.
    const throwNullProto = {
      crystal: "0.2",
      name: "throw-null-proto",
      description: "Throws null-prototype object",
      code: {
        script: `
          await tools.writeFile({ path: "partial.txt", content: "1" });
          throw Object.create(null);
        `
      },
      writes: true
    };
    const rNullThrow = await runCrystal(throwNullProto, {
      workspaceRoot: ws,
      stateDir,
      approve: true
    });
    assert.equal(rNullThrow.ok, false);
    assert.equal(rNullThrow.status, "uncertain_write");
    assert.ok(lockStore.get("throw-null-proto"), "Write lock must remain on disk after null-proto throw");

    // 3. Returning { ok: false, summary: { toString: "x" } } must not crash or drop write lock.
    const hostileSummaryFail = {
      crystal: "0.2",
      name: "hostile-summary-fail",
      description: "Fallback description",
      code: {
        script: `
          await tools.writeFile({ path: "partial2.txt", content: "2" });
          return { ok: false, summary: { toString: "x" }, result: 1 };
        `
      },
      writes: true
    };
    const rHostileFail = await runCrystal(hostileSummaryFail, {
      workspaceRoot: ws,
      stateDir,
      approve: true
    });
    assert.equal(rHostileFail.ok, false);
    assert.equal(rHostileFail.status, "uncertain_write");
    assert.equal(rHostileFail.summary, "Fallback description");
    assert.ok(lockStore.get("hostile-summary-fail"), "Write lock must remain on disk");

    // 4. Returning { ok: true, summary: { toString: "x" } } falls back safely without crashing.
    const hostileSummaryOk = {
      crystal: "0.2",
      name: "hostile-summary-ok",
      description: "Safe fallback",
      code: { script: `return { ok: true, summary: { toString: "x" }, result: 42 };` },
      writes: false
    };
    const rHostileOk = await runCrystal(hostileSummaryOk, {
      workspaceRoot: ws,
      stateDir,
      approve: true
    });
    assert.equal(rHostileOk.ok, true);
    assert.equal(rHostileOk.summary, "Safe fallback");
    assert.equal(rHostileOk.result, 42);

    // 5. errorName with leaked runtime secret is scrubbed.
    const secretErrName = {
      crystal: "0.2",
      name: "scrub-error-name",
      description: "Scrub errorName",
      code: {
        script: `
          const s = await secret("TOK");
          const e = new Error("boom");
          e.name = "Err_" + s;
          throw e;
        `
      },
      writes: false
    };
    const rScrubErr = await runCrystal(secretErrName, {
      workspaceRoot: ws,
      stateDir,
      approve: true,
      secrets: { TOK: "opaque-errname-secret-7777" }
    });
    assert.equal(rScrubErr.ok, false);
    assert.equal(JSON.stringify(rScrubErr).includes("opaque-errname-secret-7777"), false);
    assert.match(rScrubErr.errorName, /\[REDACTED:runtime_secret\]/);
  });

  it("blocks execution on an existing .lock even if a recompiled revision flipped writes: false, and aligns default stateDir to .crystals/state", async () => {
    const ws = makeTempDir("crystal-audit-lock-");
    const defaultStateDir = path.join(ws, ".crystals", "state");

    const v1Writer = {
      crystal: "0.2",
      name: "flipped-writes",
      description: "Initially writes and crashes",
      code: {
        script: `
          await tools.writeFile({ path: "state.txt", content: "partial" });
          throw new Error("crash mid-write");
        `
      },
      writes: true
    };
    // Omit stateDir to verify default stateDir === .crystals/state!
    const crashed = await runCrystal(v1Writer, { workspaceRoot: ws, approve: true });
    assert.equal(crashed.ok, false);
    assert.equal(crashed.status, "uncertain_write");
    assert.equal(fs.existsSync(path.join(defaultStateDir, "approvals.json")), true);
    assert.equal(fs.existsSync(path.join(defaultStateDir, "locks", "flipped-writes.lock")), true);

    // Flip writes: false on same crystal name -> existing .lock MUST still block with 0 tools run!
    const v2ReadOnly = {
      crystal: "0.2",
      name: "flipped-writes",
      description: "Recompiled as read-only",
      code: { script: `return { ok: true, summary: "should not run" };` },
      writes: false
    };
    const blocked = await runCrystal(v2ReadOnly, { workspaceRoot: ws, approve: true });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, "uncertain_write");
    assert.equal(blocked.toolsRun, 0);
    assert.ok(blocked.lockInfo);

    // After clearing write lock, v2ReadOnly succeeds.
    assert.equal(clearWriteLock(defaultStateDir, "flipped-writes"), true);
    const ok = await runCrystal(v2ReadOnly, { workspaceRoot: ws });
    assert.equal(ok.ok, true);
  });

  it("neutralizes __proto__/constructor/prototype in Markdown YAML & JSON blocks, marks tools.exec/Windows mutating cmds as writes: true, and prefers bash steps over unmarked JS snippets", async () => {
    const ws = makeTempDir("crystal-audit-md-");

    // 1. __proto__ in frontmatter YAML, fenced YAML, and fenced JSON blocks is neutralized cleanly.
    const protoMd = [
      "---",
      "name: proto-safe-md",
      "description: Test prototype pollution neutralization",
      "__proto__: polluted",
      "constructor: polluted",
      "---",
      "",
      "# Proto Safe",
      "",
      "## Config",
      "",
      "```yaml",
      "__proto__: bad",
      "prototype: bad",
      "safeKey: good",
      "```",
      "",
      "```json",
      "{\"__proto__\": {\"pwned\": true}, \"constructor\": {\"x\": 1}, \"allowed\": 123}",
      "```",
      "",
      "Illustrative JS snippet (no @crystal-script marker) should NOT shadow the real bash steps:",
      "",
      "```js",
      "function example(data) { return data.allowed; }",
      "```",
      "",
      "```bash",
      "node --version",
      "```"
    ].join("\n");
    writeText(ws, "proto.md", protoMd);

    const compiled = await compileMarkdownFile("proto.md", { workspaceRoot: ws });
    assert.equal(({}).pwned, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(compiled.data, "__proto__"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(compiled.data, "constructor"), false);
    assert.equal(compiled.data.config.safeKey, "good");
    assert.equal(Object.prototype.hasOwnProperty.call(compiled.data.config, "__proto__"), false);
    assert.equal(compiled.data.config_2.allowed, 123);
    assert.equal(Object.prototype.hasOwnProperty.call(compiled.data.config_2, "__proto__"), false);
    // Unmarked JS block did NOT shadow the bash step!
    assert.ok(Array.isArray(compiled.code.steps));
    assert.equal(compiled.code.steps[0].tool, "exec");
    assert.equal(compiled.code.steps[0].args.cmd, "node");

    // 2. Script referencing tools.exec automatically marks writes: true.
    writeText(ws, "exec-script.md", [
      "# Exec Script",
      "",
      "```js",
      "// @crystal-script",
      "const r = await tools.exec({ cmd: 'node', args: ['--version'] });",
      "return { ok: true, result: r };",
      "```"
    ].join("\n"));
    const execScriptCrystal = await compileMarkdownFile("exec-script.md", { workspaceRoot: ws });
    assert.equal(execScriptCrystal.writes, true);

    // 3. Windows mutating commands in shell blocks mark writes: true.
    for (const winCmd of ["del dist\\old.txt", "robocopy src dst", "move a.txt b.txt", "rd /s /q build"]) {
      writeText(ws, "win-mut.md", `# Win Mut\n\n\`\`\`bash\n${winCmd}\n\`\`\`\n`);
      const c = await compileMarkdownFile("win-mut.md", { workspaceRoot: ws });
      assert.equal(c.writes, true, `Expected writes: true for "${winCmd}"`);
    }
  });
});

describe("Knowledge Crystal compilation & source freshness timestamps", () => {
  it("compiles a prose + Markdown table + links Knowledge .md file (kind: 'knowledge'), queries by topic/section, and verifies links at 0 LLM tokens", async () => {
    const ws = makeTempDir("crystal-knowledge-");
    const stateDir = path.join(ws, ".crystals", "state");

    writeText(ws, "docs/architecture.md", "# Architecture\n\nCore contract notes.\n");
    writeText(ws, "docs/testing.md", "# Testing\n\nRun unit tests first.\n");
    writeText(ws, "docs/security.md", "# Security\n\nNever store secrets.\n");

    const memoryMd = [
      "# Project Memory",
      "",
      "Authoritative index of durable architecture and engineering rules.",
      "",
      "## Topic Directory",
      "",
      "| Area | Read |",
      "| --- | --- |",
      "| Architecture & core contracts | [docs/architecture.md](docs/architecture.md) |",
      "| Test lanes and verification | [docs/testing.md](docs/testing.md) |",
      "| Secret handling & security | [docs/security.md](docs/security.md) |",
      "",
      "## Engineering Rules",
      "",
      "- Keep persistence writers atomic and version-checked.",
      "- Validate every changed workflow with the matching test lane in [docs/testing.md](docs/testing.md).",
      "- Never embed credentials or tokens in committed files; see [docs/security.md](docs/security.md)."
    ].join("\n");
    writeText(ws, "MEMORY.md", memoryMd);

    const crystal = await compileMarkdownFile("MEMORY.md", { workspaceRoot: ws });
    assert.equal(crystal.crystal, "0.2");
    assert.equal(crystal.name, "project-memory");
    assert.equal(crystal.writes, false);
    assert.equal(crystal.data.kind, "knowledge");
    assert.equal(crystal.data.sourceFile, "MEMORY.md");
    assert.ok(Array.isArray(crystal.data.sections) && crystal.data.sections.length >= 2);
    assert.ok(Array.isArray(crystal.data.links) && crystal.data.links.length >= 3);
    assert.match(crystal.source.lastWriteUtc, /^\d{4}-\d{2}-\d{2}T/);
    assert.match(crystal.source.compiledUtc, /^\d{4}-\d{2}-\d{2}T/);

    // 1. Overview run (no inputs)
    const overview = await runCrystal(crystal, { workspaceRoot: ws, stateDir, approve: true });
    assert.equal(overview.ok, true);
    assert.equal(overview.status, "ok");
    assert.equal(overview.llmTokens, 0);
    assert.equal(overview.toolsRun, 0);
    assert.equal(overview.result.title, "Project Memory");
    assert.ok(overview.result.linkCount >= 3);

    // 2. Topic query run ({ query })
    const queryRes = await runCrystal(crystal, {
      workspaceRoot: ws,
      stateDir,
      inputs: { query: "testing verification" }
    });
    assert.equal(queryRes.ok, true);
    assert.equal(queryRes.llmTokens, 0);
    assert.equal(queryRes.toolsRun, 0);
    assert.ok(queryRes.result.recommendedFiles.includes("docs/testing.md"));
    assert.ok(queryRes.result.matchedTopics.length >= 1);
    assert.ok(queryRes.result.matchedRules.length >= 1);

    // 3. Section reader ({ section })
    const secRes = await runCrystal(crystal, {
      workspaceRoot: ws,
      stateDir,
      inputs: { section: "engineering_rules" }
    });
    assert.equal(secRes.ok, true);
    assert.equal(secRes.llmTokens, 0);
    assert.equal(secRes.result.sections.length, 1);
    assert.equal(secRes.result.sections[0].heading, "Engineering Rules");
    assert.equal(secRes.result.sections[0].items.length, 3);

    // 4. Link verifier ({ verifyLinks: true }) — all present
    const linksOk = await runCrystal(crystal, {
      workspaceRoot: ws,
      stateDir,
      inputs: { verifyLinks: true }
    });
    assert.equal(linksOk.ok, true);
    assert.equal(linksOk.llmTokens, 0);
    assert.equal(linksOk.result.missingCount, 0);
    assert.equal(linksOk.result.verifiedCount, 3);

    // 5. Delete one linked doc -> verifyLinks catches missing link deterministically!
    fs.unlinkSync(path.join(ws, "docs/security.md"));
    const linksBroken = await runCrystal(crystal, {
      workspaceRoot: ws,
      stateDir,
      inputs: { verifyLinks: true }
    });
    assert.equal(linksBroken.ok, false);
    assert.equal(linksBroken.status, "failed");
    assert.equal(linksBroken.result.missingCount, 1);
    assert.equal(linksBroken.result.missing[0].path, "docs/security.md");
  });

  it("freshness gate detects BOTH content edits (sha256) AND newer .md mtime (isOlderThanSource: true) while preserving legacy source compatibility", async () => {
    const ws = makeTempDir("crystal-freshness-mtime-");
    const stateDir = path.join(ws, ".crystals", "state");

    const mdPath = writeText(
      ws,
      "GUIDE.md",
      "# Guide\n\n- Always verify before release.\n"
    );

    const compiled = await compileMarkdownFile("GUIDE.md", { workspaceRoot: ws });
    assert.equal(typeof compiled.source.lastWriteUtc, "string");
    assert.equal(typeof compiled.source.compiledUtc, "string");
    assert.equal(validateCrystal(compiled).ok, true);

    const fresh1 = checkSourceFreshness(compiled, ws);
    assert.equal(fresh1.fresh, true);
    assert.equal(fresh1.status, "fresh");
    assert.equal(fresh1.isOlderThanSource, false);

    // Approve and confirm baseline run succeeds.
    const baselineRun = await runCrystal(compiled, { workspaceRoot: ws, stateDir, approve: true });
    assert.equal(baselineRun.ok, true);
    assert.equal(baselineRun.status, "ok");

    // 1. Touch .md mtime to +5 seconds in the future WITHOUT changing bytes -> MUST fail closed with isOlderThanSource: true!
    const futureDate = new Date(Date.parse(compiled.source.lastWriteUtc) + 5000);
    fs.utimesSync(mdPath, futureDate, futureDate);

    const mtimeCheck = checkSourceFreshness(compiled, ws);
    assert.equal(mtimeCheck.fresh, false);
    assert.equal(mtimeCheck.status, "stale_source");
    assert.equal(mtimeCheck.isOlderThanSource, true);
    assert.equal(mtimeCheck.actualSha256, compiled.source.sha256);

    const mtimeRun = await runCrystal(compiled, { workspaceRoot: ws, stateDir });
    assert.equal(mtimeRun.ok, false);
    assert.equal(mtimeRun.status, "stale_source");
    assert.equal(mtimeRun.isOlderThanSource, true);
    assert.equal(mtimeRun.toolsRun, 0);
    assert.equal(mtimeRun.llmTokens, 0);

    // 2. compiledUtc fallback when lastWriteUtc is omitted -> still detects newer mtime!
    const compiledUtcOnly = {
      ...compiled,
      source: {
        file: compiled.source.file,
        sha256: compiled.source.sha256,
        compiledUtc: new Date(Date.parse(compiled.source.lastWriteUtc)).toISOString()
      }
    };
    assert.equal(validateCrystal(compiledUtcOnly).ok, true);
    const fallbackCheck = checkSourceFreshness(compiledUtcOnly, ws);
    assert.equal(fallbackCheck.fresh, false);
    assert.equal(fallbackCheck.status, "stale_source");
    assert.equal(fallbackCheck.isOlderThanSource, true);

    // 3. Backwards compatibility: manually crafted source: { file, sha256 } without timestamps passes when sha256 matches
    const legacySource = {
      ...compiled,
      source: {
        file: compiled.source.file,
        sha256: compiled.source.sha256
      }
    };
    const legacyCheck = checkSourceFreshness(legacySource, ws);
    assert.equal(legacyCheck.fresh, true);
    assert.equal(legacyCheck.isOlderThanSource, false);

    // 4. Content edit -> detects sha256 mismatch AND newer mtime!
    writeText(ws, "GUIDE.md", "# Guide\n\n- Always verify before release.\n- Added rule.\n");
    const editedRun = await runCrystal(compiled, { workspaceRoot: ws, stateDir });
    assert.equal(editedRun.ok, false);
    assert.equal(editedRun.status, "stale_source");
    assert.notEqual(editedRun.actualSha256, compiled.source.sha256);
    assert.equal(editedRun.toolsRun, 0);

    // 5. Invalid timestamp strings in source are rejected by validateCrystal.
    const badTs = {
      ...compiled,
      source: { ...compiled.source, lastWriteUtc: "not-a-timestamp" }
    };
    assert.equal(validateCrystal(badTs).ok, false);
  });
});
