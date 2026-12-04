#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const pluginSrcDir = path.dirname(__filename);
const repoRoot = path.resolve(pluginSrcDir, "..", "..");
const mcpShimPath = path.join(repoRoot, "src", "mcp-shim.mjs");

if (!fs.existsSync(mcpShimPath)) {
  console.error(`Error: expected MCP shim at ${mcpShimPath}`);
  process.exit(1);
}

const targetArg = process.argv.find((a) => a.startsWith("--target="));
const targetDir = targetArg
  ? path.resolve(targetArg.slice("--target=".length))
  : path.join(os.homedir(), ".gemini", "config", "plugins", "agent-crystals");

fs.mkdirSync(path.join(targetDir, "rules"), { recursive: true });
fs.mkdirSync(path.join(targetDir, "skills", "agent-crystals"), { recursive: true });

fs.copyFileSync(path.join(pluginSrcDir, "plugin.json"), path.join(targetDir, "plugin.json"));
fs.copyFileSync(path.join(pluginSrcDir, "rules", "AGENTS.md"), path.join(targetDir, "rules", "AGENTS.md"));
fs.copyFileSync(
  path.join(pluginSrcDir, "skills", "agent-crystals", "SKILL.md"),
  path.join(targetDir, "skills", "agent-crystals", "SKILL.md")
);

const mcpConfig = {
  mcpServers: {
    "agent-crystals": {
      command: "node",
      args: [mcpShimPath, "--allow-dynamic-workspace"]
    }
  }
};
fs.writeFileSync(path.join(targetDir, "mcp_config.json"), `${JSON.stringify(mcpConfig, null, 2)}\n`, "utf8");

console.log(`Installed Agent Crystals Antigravity plugin to:\n  ${targetDir}`);
console.log(`MCP server configured at:\n  node ${mcpShimPath} --allow-dynamic-workspace`);
console.log("Start a new Antigravity conversation (or reload plugins) to activate.");
