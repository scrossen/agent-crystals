#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ApprovalStore,
  TraceStore,
  compileMarkdownFile,
  generateCompanionMarkdown,
  loadCrystal,
  matchPromptToCrystal,
  mineCrystalCandidates,
  runCrystal,
  saveCrystal
} from "./src/index.mjs";

function writeFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

async function main() {
  const startTotal = Date.now();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "agent-crystals-v2-demo-"));
  const crystalsDir = path.join(workspace, ".crystals");
  const stateDir = path.join(crystalsDir, "state");

  console.log("=== Agent Crystals v2 Live End-to-End Demo ===");
  console.log(`Workspace: ${workspace}\n`);

  try {
    // -----------------------------------------------------------------------
    // Setup real workspace + real Git repository
    // -----------------------------------------------------------------------
    writeFile(
      workspace,
      "pyproject.toml",
      ['[project]', 'name = "acme-flask-demo"', 'version = "2.4.0"', 'requires-python = ">=3.10"', ""].join("\n")
    );
    writeFile(
      workspace,
      "src/app.py",
      ['def create_app():', '    return {"name": "acme-flask-demo", "status": "ready"}', ""].join("\n")
    );
    writeFile(
      workspace,
      "src/blueprints.py",
      ['def register_blueprints(app):', '    return ["health", "billing"]', ""].join("\n")
    );
    writeFile(
      workspace,
      "src/views.py",
      ['def health_view():', '    return {"ok": True, "service": "views"}', ""].join("\n")
    );

    const releaseRunbookV1 = [
      "---",
      "name: release-check",
      "description: Verify pyproject.toml version against the release table",
      "triggers:",
      "  - release check",
      "---",
      "",
      "# Release Check",
      "",
      "Requires `pyproject.toml` and `src` in the repository.",
      "",
      "## Release Targets",
      "",
      "| Key | Value |",
      "| --- | --- |",
      "| project | acme-flask-demo |",
      "| expected_version | 2.4.0 |",
      "| entrypoint | src/app.py |",
      "",
      "```js",
      "// @crystal-script",
      "const toml = await tools.readFile(\"pyproject.toml\");",
      "const entry = await tools.readFile(data.release_targets.entrypoint);",
      "const hasVersion = toml.content.includes(`version = \"${data.release_targets.expected_version}\"`);",
      "const hasProject = toml.content.includes(`name = \"${data.release_targets.project}\"`);",
      "await log(`Checked ${data.release_targets.project} v${data.release_targets.expected_version}`);",
      "return {",
      "  ok: hasVersion && hasProject,",
      "  summary: `Release check ${hasVersion && hasProject ? 'PASSED' : 'FAILED'} for ${data.release_targets.project} v${data.release_targets.expected_version}`,",
      "  result: {",
      "    project: data.release_targets.project,",
      "    expectedVersion: data.release_targets.expected_version,",
      "    versionMatched: hasVersion,",
      "    entrypointLines: entry.content.trim().split(/\\r?\\n/).length",
      "  }",
      "};",
      "```",
      ""
    ].join("\n");

    writeFile(workspace, "runbooks/release-check.md", releaseRunbookV1);

    git(workspace, ["init", "-q"]);
    git(workspace, ["config", "core.autocrlf", "false"]);
    git(workspace, ["config", "user.name", "Crystal Demo"]);
    git(workspace, ["config", "user.email", "demo@example.com"]);
    git(workspace, ["add", "."]);
    git(workspace, ["commit", "-q", "-m", "feat: initialize flask demo repository"]);

    // -----------------------------------------------------------------------
    // PART 1: Compiled Markdown (.md -> .crystal Data + Code) + Stale Detection
    // -----------------------------------------------------------------------
    console.log("--- Part 1: Compiled Markdown (.md -> .crystal Data + Code) ---");

    const compiledV1 = await compileMarkdownFile("runbooks/release-check.md", { workspaceRoot: workspace });
    assert.equal(compiledV1.name, "release-check");
    assert.equal(compiledV1.data.release_targets.expected_version, "2.4.0");
    assert.equal(compiledV1.source.file, "runbooks/release-check.md");

    const releaseCrystalPath = path.join(crystalsDir, "release-check.crystal.json");
    saveCrystal(releaseCrystalPath, compiledV1);

    const approvals = new ApprovalStore(stateDir);
    approvals.approve(compiledV1);

    const t1 = Date.now();
    const runV1 = await runCrystal(loadCrystal(releaseCrystalPath), {
      workspaceRoot: workspace,
      stateDir
    });
    const msV1 = Date.now() - t1;
    assert.equal(runV1.ok, true, `Part 1 v1 failed: ${JSON.stringify(runV1)}`);
    assert.equal(runV1.status, "ok");
    assert.equal(runV1.llmTokens, 0);
    assert.equal(runV1.toolsRun, 2);
    assert.equal(runV1.result.versionMatched, true);
    assert.equal(runV1.result.expectedVersion, "2.4.0");
    console.log(`  [OK] v1 executed in ${msV1}ms | llmTokens=${runV1.llmTokens} | toolsRun=${runV1.toolsRun} | ${runV1.summary}`);

    // Physically edit runbooks/release-check.md and pyproject.toml -> must catch stale_source with 0 tools run!
    writeFile(
      workspace,
      "pyproject.toml",
      ['[project]', 'name = "acme-flask-demo"', 'version = "2.5.0"', 'requires-python = ">=3.10"', ""].join("\n")
    );
    writeFile(
      workspace,
      "runbooks/release-check.md",
      releaseRunbookV1.replace("| expected_version | 2.4.0 |", "| expected_version | 2.5.0 |")
    );

    const staleRes = await runCrystal(loadCrystal(releaseCrystalPath), {
      workspaceRoot: workspace,
      stateDir
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.status, "stale_source");
    assert.equal(staleRes.toolsRun, 0);
    assert.equal(staleRes.sourceFile, "runbooks/release-check.md");
    console.log(`  [OK] Edited .md caught immediately -> status=${staleRes.status} | toolsRun=${staleRes.toolsRun}`);

    // Recompile + re-approve + run cleanly!
    const compiledV2 = await compileMarkdownFile("runbooks/release-check.md", { workspaceRoot: workspace });
    assert.equal(compiledV2.data.release_targets.expected_version, "2.5.0");
    saveCrystal(releaseCrystalPath, compiledV2);

    const t2 = Date.now();
    const runV2 = await runCrystal(loadCrystal(releaseCrystalPath), {
      workspaceRoot: workspace,
      stateDir,
      approve: true
    });
    const msV2 = Date.now() - t2;
    assert.equal(runV2.ok, true, `Part 1 v2 failed: ${JSON.stringify(runV2)}`);
    assert.equal(runV2.status, "ok");
    assert.equal(runV2.llmTokens, 0);
    assert.equal(runV2.result.expectedVersion, "2.5.0");
    assert.equal(runV2.result.versionMatched, true);
    console.log(`  [OK] Recompiled v2 executed in ${msV2}ms | llmTokens=${runV2.llmTokens} | ${runV2.summary}\n`);

    // -----------------------------------------------------------------------
    // PART 2: On-the-Fly JIT Mining From Messy Raw Traces -> Companion .md -> Prompt Replay
    // -----------------------------------------------------------------------
    console.log("--- Part 2: On-the-Fly JIT Mining From Noisy Raw Traces -> Prompt Replay ---");

    const traceStore = new TraceStore({ rootDir: workspace });
    assert.equal(traceStore.filePath, path.join(stateDir, "traces.jsonl"));

    // Turn 1: 7 calls (4 noisy exploratory calls wrapped around the 3 core steps)
    traceStore.record({
      turnId: "demo-turn-1",
      prompt: "Hey can you check src/app.py and give me the latest commit?",
      calls: [
        { tool: "listFiles", args: { path: "." }, ok: true },
        { tool: "grep", args: { pattern: "create_app", path: "src" }, ok: true },
        { tool: "readFile", args: { path: "pyproject.toml" }, ok: true },
        { tool: "exec", args: { command: "python -m py_compile src/app.py" }, ok: true, exitCode: 0 },
        { tool: "git", args: { args: ["log", "-n", "1", "--oneline", "src/app.py"] }, ok: true },
        { tool: "listFiles", args: { path: "runbooks" }, ok: true },
        { tool: "readFile", args: { path: "runbooks/release-check.md" }, ok: true }
      ],
      succeeded: true
    });

    // Turn 2: 6 different noisy calls wrapped around the same 3 core steps (9 total calls)
    traceStore.record({
      turnId: "demo-turn-2",
      prompt: "Please check src/blueprints.py and give me the latest commit",
      calls: [
        { tool: "listFiles", args: { path: "src" }, ok: true },
        { tool: "grep", args: { pattern: "register_blueprints", path: "src" }, ok: true },
        { tool: "readFile", args: { path: "pyproject.toml" }, ok: true },
        { tool: "readFile", args: { path: "src/app.py" }, ok: true },
        { tool: "exec", args: { command: "python -m py_compile src/blueprints.py" }, ok: true, exitCode: 0 },
        { tool: "grep", args: { pattern: "health", path: "src" }, ok: true },
        { tool: "git", args: { args: ["log", "-n", "1", "--oneline", "src/blueprints.py"] }, ok: true },
        { tool: "listFiles", args: { path: "src" }, ok: true },
        { tool: "readFile", args: { path: "src/views.py" }, ok: true }
      ],
      succeeded: true
    });

    const candidates = mineCrystalCandidates(traceStore.readAll());
    assert.equal(candidates.length, 1, `Expected 1 mined candidate, got ${candidates.length}`);
    const mined = candidates[0];
    assert.equal(mined.support, 2);
    assert.equal(mined.crystal.code.steps.length, 3);
    assert.deepEqual(Object.keys(mined.crystal.inputs), ["path"]);
    assert.ok(
      mined.crystal.triggers.includes("check {{path}} and give me the latest commit"),
      `Unexpected mined triggers: ${JSON.stringify(mined.crystal.triggers)}`
    );
    console.log(
      `  [OK] Mined "${mined.crystal.name}" (support=${mined.support}, steps=${mined.crystal.code.steps.length}, inputs=[${Object.keys(mined.crystal.inputs).join(", ")}])`
    );
    console.log(`       Triggers: ${JSON.stringify(mined.crystal.triggers)}`);

    // Write companion .md and link source SHA-256 -> save .crystal.json -> approve
    const companionMdRel = `crystals/${mined.crystal.name}.md`;
    const companionMdText = generateCompanionMarkdown(mined.crystal);
    const companionMdAbs = writeFile(workspace, companionMdRel, companionMdText);
    const companionSha = crypto.createHash("sha256").update(fs.readFileSync(companionMdAbs)).digest("hex");
    mined.crystal.source = { file: companionMdRel, sha256: companionSha };

    const minedCrystalPath = path.join(crystalsDir, `${mined.crystal.name}.crystal.json`);
    saveCrystal(minedCrystalPath, mined.crystal);
    approvals.approve(mined.crystal);
    console.log(`  [OK] Saved ${path.relative(workspace, minedCrystalPath)} + companion ${companionMdRel}`);

    // Turn 3: Brand-new prompt -> automatic match + input extraction + live disk execution!
    const turn3Prompt = "Check src/views.py and give me the latest commit";
    const loadedMined = loadCrystal(minedCrystalPath);
    const match = matchPromptToCrystal(turn3Prompt, [loadedMined]);
    assert.ok(match, "Expected Turn 3 prompt to match mined Crystal");
    assert.deepEqual(match.inputs, { path: "src/views.py" });

    const t3 = Date.now();
    const runMined = await runCrystal(match.crystal, {
      workspaceRoot: workspace,
      stateDir,
      inputs: match.inputs,
      allowExec: true
    });
    const msMined = Date.now() - t3;
    assert.equal(runMined.ok, true, `Part 2 replay failed: ${JSON.stringify(runMined)}`);
    assert.equal(runMined.status, "ok");
    assert.equal(runMined.llmTokens, 0);
    assert.equal(runMined.toolsRun, 3);
    assert.match(runMined.result["step-1"].content, /acme-flask-demo/);
    assert.equal(runMined.result["step-2"].exitCode, 0);
    assert.equal(runMined.result["step-3"].exitCode, 0);
    assert.match(runMined.result["step-3"].stdout, /initialize flask demo repository/);

    // Verify negative intent (both leading and trailing multi-clause cancellation) is strictly rejected
    const negated = matchPromptToCrystal("Don't check src/views.py and give me the latest commit", [loadedMined]);
    assert.equal(negated, null);
    const negatedTrailing = matchPromptToCrystal(
      "Check src/views.py and give me the latest commit. Wait, stop and cancel",
      [loadedMined]
    );
    assert.equal(negatedTrailing, null);

    console.log(
      `  [OK] Turn 3 matched "${turn3Prompt}" -> inputs=${JSON.stringify(match.inputs)}`
    );
    console.log(
      `  [OK] Executed 3 real steps on disk in ${msMined}ms | llmTokens=${runMined.llmTokens} | git: ${runMined.result["step-3"].stdout.trim()}`
    );
    console.log(`  [OK] Negated prompt safely rejected (no_match)\n`);

    console.log(`=== ALL DEMO ASSERTIONS PASSED in ${Date.now() - startTotal}ms (0 LLM tokens used!) ===`);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    assert.equal(fs.existsSync(workspace), false, `Temp workspace not cleaned up: ${workspace}`);
  }
}

main().catch((err) => {
  console.error("DEMO FAILED:", err);
  process.exit(1);
});
