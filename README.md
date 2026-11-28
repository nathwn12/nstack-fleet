# nstack-fleet

One policy, every repository. The checkers that stop a human from re-reading
machine output: commit messages, docs, code, workflows, releases.

## What runs

| Checker | Scope | Fails on |
| --- | --- | --- |
| `commit-lint` | commit messages | non-conventional header, narration, vague subject, over-long header |
| `typos` | docs and code | misspellings, with code identifiers exempt |
| `markdownlint-cli2` | markdown | heading structure, fences, tables, bare urls |
| `oxlint` | JS/TS | correctness and suspicious patterns |
| `tsgo` | TS | type errors, at native speed |
| `ruff` | Python | lint and format drift |
| `actionlint` | workflows | syntax, expressions, unknown runner labels |
| `zizmor` | workflows | injection, dangerous triggers, over-broad permissions |
| `release-audit` | releases | version drift across manifest, lockfile, changelog, tag, registry |

## Local use

```sh
node bin/checkup.mjs                # every repo under the work roots
node bin/checkup.mjs --here         # the repo you are in
node bin/checkup.mjs --staged       # only what is staged, for a hook
node bin/checkup.mjs --baseline     # record today's findings as known debt
node bin/release-audit.mjs <repo>   # is this repo coherent to release?
```

## How the gate stays honest

`--baseline` records each existing finding by fingerprint, so installing a strict
checker on a repository with history does not block work. The gate then fails on
any finding that is not already known: every new defect is caught, and no old debt
blocks a commit.

## CI

Call the reusable workflow from any repository:

```yaml
jobs:
  checkup:
    uses: nathwn12/nstack-fleet/.github/workflows/checkup.yml@main
```
