#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { ApprovalStore, crystalHash, loadCrystal, saveCrystal, validateCrystal } from "./crystal.mjs";
import { compileMarkdownFile } from "./md-compiler.mjs";
import { runCrystal } from "./runner.mjs";

function parseArgs(argv) {
  const positional = [];
  const flags = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

function usage() {
  console.log([
    "Agent Crystals v0.2 CLI",
    "",
    "Usage:",
    "  node src/cli.mjs compile <mdFile> [--workspace <dir>] [--name <slug>] [--approve]",
    "  node src/cli.mjs run <name> [--workspace <dir>] [--inputs '<json>'] [--query <text>] [--section <name>] [--verifyLinks] [--approve] [--allow-exec]",
    "  node src/cli.mjs list [--workspace <dir>]"
  ].join("\n"));
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  if (!cmd || cmd === "help" || flags.help) {
    usage();
    process.exit(0);
  }

  const workspaceRoot = path.resolve(typeof flags.workspace === "string" ? flags.workspace : process.cwd());
  const crystalsDir = path.join(workspaceRoot, ".crystals");
  const stateDir = path.join(crystalsDir, "state");
  const approvalStore = new ApprovalStore(stateDir);

  if (cmd === "compile") {
    const mdFile = positional[1];
    if (!mdFile) {
      console.error("Error: compile requires <mdFile>");
      process.exit(2);
    }
    const name = typeof flags.name === "string" ? flags.name : undefined;
    const t0 = performance.now();
    const crystal = await compileMarkdownFile(mdFile, { workspaceRoot, name });
    fs.mkdirSync(crystalsDir, { recursive: true });
    const outPath = path.join(crystalsDir, `${crystal.name}.crystal.json`);
    saveCrystal(outPath, crystal);
    if (flags.approve === true) {
      approvalStore.approve(crystal);
    }
    const elapsedMs = Number((performance.now() - t0).toFixed(2));
    console.log(JSON.stringify({
      ok: true,
      name: crystal.name,
      file: path.relative(workspaceRoot, outPath).replace(/\\/g, "/"),
      source: crystal.source,
      approved: approvalStore.isApproved(crystal.name, crystalHash(crystal)),
      kind: crystal.data?.kind ?? (crystal.code?.script ? "script" : "steps"),
      sections: Array.isArray(crystal.data?.sections) ? crystal.data.sections.length : 0,
      links: Array.isArray(crystal.data?.links) ? crystal.data.links.length : 0,
      checks: (crystal.checks ?? []).length,
      writes: crystal.writes,
      elapsedMs
    }, null, 2));
    return;
  }

  if (cmd === "list") {
    if (!fs.existsSync(crystalsDir)) {
      console.log(JSON.stringify({ ok: true, crystals: [] }, null, 2));
      return;
    }
    const items = [];
    for (const entry of fs.readdirSync(crystalsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".crystal.json")) continue;
      const full = path.join(crystalsDir, entry.name);
      try {
        const doc = loadCrystal(full);
        const v = validateCrystal(doc);
        items.push({
          name: doc.name,
          description: doc.description,
          source: doc.source?.file ?? null,
          approved: approvalStore.isApproved(doc.name, crystalHash(doc)),
          writes: doc.writes,
          valid: v.ok
        });
      } catch (err) {
        items.push({ file: entry.name, valid: false, error: err?.message ?? String(err) });
      }
    }
    console.log(JSON.stringify({ ok: true, count: items.length, crystals: items }, null, 2));
    return;
  }

  if (cmd === "run") {
    const name = positional[1];
    if (!name) {
      console.error("Error: run requires <name>");
      process.exit(2);
    }
    const crystalPath = path.join(crystalsDir, `${name}.crystal.json`);
    if (!fs.existsSync(crystalPath)) {
      console.error(`Error: crystal not found: ${crystalPath}`);
      process.exit(2);
    }
    const crystal = loadCrystal(crystalPath);
    if (flags.approve === true) {
      approvalStore.approve(crystal);
    }

    const inputs = {};
    if (typeof flags.query === "string" && flags.query.trim().length > 0) inputs.query = flags.query;
    if (typeof flags.section === "string" && flags.section.trim().length > 0) inputs.section = flags.section;
    if (flags.verifyLinks === true || flags.verifyLinks === "true") inputs.verifyLinks = true;
    if (typeof flags.inputs === "string") {
      Object.assign(inputs, JSON.parse(flags.inputs));
    }

    const res = await runCrystal(crystal, {
      workspaceRoot,
      stateDir,
      inputs,
      allowExec: flags["allow-exec"] === true,
      confirmed: flags.confirm === true
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }

  console.error(`Unknown command: ${cmd}`);
  usage();
  process.exit(2);
}

main().catch((err) => {
  console.error(err?.message ?? String(err));
  process.exit(1);
});
