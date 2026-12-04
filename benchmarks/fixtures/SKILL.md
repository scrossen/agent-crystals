---
name: python-module-check
description: Verify project metadata in pyproject.toml, compile-check a Python module, and fetch its latest Git commit.
triggers:
  - check {{module}} and give me the latest commit
  - verify python module {{module}}
---

# Python Module Check

Use this skill to verify a Python module in this repository.

## Prerequisites

Requires `pyproject.toml` and the `src` directory at the repository root.

## Steps

Given a target Python module path `<module>` (for example, `src/billing.py`):

1. Read `pyproject.toml` to confirm the project `name` and `version`.
2. Syntax-check `<module>` with `python -m py_compile`.
3. Fetch the latest Git commit touching `<module>`.

```sh
cat pyproject.toml
python -m py_compile <module>
git log -n 1 --oneline <module>
```

## Output

Report the project name, project version, compile check status (`pass` or `fail`), and the latest Git commit hash and subject for `<module>`.
