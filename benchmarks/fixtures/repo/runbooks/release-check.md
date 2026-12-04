---
name: release-check
description: Verify pyproject.toml metadata and latest Git commit against the release targets table.
triggers:
  - run release check
  - verify release targets
---

# Release Check

Verify repository metadata in `pyproject.toml` and inspect the latest Git commit for the configured entrypoint inside `src`.

## Release Targets

| Key | Value |
| --- | --- |
| project | acme-commerce-core |
| expected_version | 3.2.0 |
| entrypoint | src/billing.py |

```js
// @crystal-script
const toml = await tools.readFile("pyproject.toml");
const entry = await tools.readFile(data.release_targets.entrypoint);
const gitLog = await tools.git(["log", "-n", "1", "--oneline", data.release_targets.entrypoint]);
const hasProject = toml.content.includes(`name = "${data.release_targets.project}"`);
const hasVersion = toml.content.includes(`version = "${data.release_targets.expected_version}"`);
const commitLine = gitLog.stdout.trim();
const commitHash = commitLine.split(/\s+/)[0] || "";
const ok = hasProject && hasVersion && gitLog.exitCode === 0 && commitHash.length >= 7;
return {
  ok,
  summary: `Release check ${ok ? "PASSED" : "FAILED"} for ${data.release_targets.project} v${data.release_targets.expected_version}`,
  result: {
    project: data.release_targets.project,
    expectedVersion: data.release_targets.expected_version,
    projectMatched: hasProject,
    versionMatched: hasVersion,
    entrypoint: data.release_targets.entrypoint,
    entrypointLines: entry.content.trim().split(/\r?\n/).length,
    commitHash,
    commitLine
  }
};
```
