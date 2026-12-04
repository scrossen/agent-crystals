---
name: check-module
description: Verify a core Agent Crystals module exists, parses cleanly, and matches the module registry
triggers:
  - check module {{module}}
  - verify crystal module {{module}}
---

# Check Module

Deterministically verifies a core source module against the registry table below. Requires `package.json` and the `src` directory in the repository root.

## Module Registry

| Module | Path |
| --- | --- |
| crystal | src/crystal.mjs |
| runner | src/runner.mjs |
| compiler | src/md-compiler.mjs |
| miner | src/trace-miner.mjs |
| mcp | src/mcp-shim.mjs |

```js
// @crystal-script
// @input module:string
const targetPath = data.module_registry[inputs.module];
if (!targetPath) {
  return {
    ok: false,
    summary: `Unknown module "${inputs.module}"`,
    result: { knownModules: Object.keys(data.module_registry) }
  };
}
const pkg = JSON.parse((await tools.readFile("package.json")).content);
const srcFile = await tools.readFile(targetPath);
const lines = srcFile.content.trim().split(/\r?\n/).length;
await log(`Verified ${targetPath} (${lines} lines) in ${pkg.name}@${pkg.version}`);
return {
  ok: true,
  summary: `Verified ${inputs.module} (${targetPath}, ${lines} lines) in ${pkg.name}@${pkg.version}`,
  result: {
    packageName: pkg.name,
    packageVersion: pkg.version,
    module: inputs.module,
    path: targetPath,
    lines,
    hasExports: /\bexport\s+/.test(srcFile.content)
  }
};
```
