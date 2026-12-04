## Summary

<!-- What does this change and why? -->

## Type of change

- [ ] Editorial / docs (no format or runtime behavior change)
- [ ] Bug fix or test improvement
- [ ] `crystal/0.2` file format, compiler, trace miner, MCP server, or runtime change
- [ ] Breaking `.crystal.json` format change (requires a `crystal` version bump)

## Checklist

- [ ] `npm test` (`node --test test/*.test.mjs`) passes locally
- [ ] `npm run demo` (`node demo.mjs`) passes locally
- [ ] No security invariant was weakened (content-hash approval, source freshness, Zero-Secret, sandbox confinement, write-ahead locks)
- [ ] All input validation regex patterns remain linear-time safe (no lookarounds, backreferences, or nested quantifiers)
- [ ] `CHANGELOG.md` updated when behavior or format changes
