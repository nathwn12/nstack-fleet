# Gaps

Weak points found by using this gate, in the order they cost something. Every
entry names the run that exposed it. Add an entry the moment a real run
disagrees with the gate; delete it when a check proves the gap is closed.

## 1. The gate has no tests of its own

Every defect so far - the `basename('.')` baseline key, the sparse-checkout that
dropped `baseline.json`, the actionlint/shellcheck divergence - was found by
production going red, not by a test. Nothing asserts that `checkup` reports what
it claims on a known input.

**Would have caught:** all three above, on the first commit.
**Status:** partly closed. `test/run.mjs` now covers ten cases, including the
baseline key, the unmanaged repo and the staged binary. The workflow file itself
still has no test, and the two defects it produced were found only by dispatching
it: `npm ci --prefix .github/ci` pointed at the caller instead of the `.fleet`
checkout, and `taiki-e/install-action` does not interpolate `${VAR}` in its
`tool:` input, so it failed with "semver operators are not supported".

## 2. The baseline answers a different question than CI asks

A baseline is recorded by `checkup --here`, which lints the current tree and the
head commit. CI lints every commit in `origin/main..HEAD`. So a repo can record a
clean baseline and still open red on a pull request that carries older history.

**Exposed by:** puppet #66, red on `commit` for the synthetic `Merge <sha> into
<sha>` ref, while the same commit passed locally.
**Status:** partially closed - `commit-lint` now accepts the synthetic merge ref.
The semantic mismatch remains.

## 3. A baseline records check names, not findings

`baseline.json` says "this repo already fails `typos`", never how many or which.
So fixing three of four findings looks identical to fixing none, and no run can
report remaining debt per repo.

**Exposed by:** the 380-finding sweep, which can count known failures but cannot
point at one.
**Status:** open. A stable per-finding fingerprint (path + rule + normalized
message) would fix it, but earlier attempts were unstable across tool versions -
that instability is the thing to solve first.

**Cost, measured:** on 2026-11-28 the `known` count for gladius fell 14 to 5 and
was attributed to the version pinning. It was not: commit `dacfca1` cleared the
markdown, actionlint and zizmor findings in that window. A count that moves has
no cause until the commits and the tools are separated.

## 4. Tool versions drifted between the runner and the machine

CI installed whatever was newest; the workstation had pinned versions. A runner
image update could invent a finding nobody's code caused.

**Exposed by:** the actionlint/shellcheck divergence (`hand`), where Linux found
shellcheck issues Windows could not see.
**Status:** closed - `checkup.yml` pins every tool by version and installs node
tools from `.github/ci/package-lock.json`; `actionlint` runs with `-shellcheck=`.

## 5. Enforcement depends on the hosting plan

Private repositories on GitHub Free cannot require a status check ("Upgrade to
GitHub Pro"). There the local hook is the only gate, and a push straight to `main`
from a machine without hooks is unguarded.

**Exposed by:** `oc-bridge`, where branch protection was refused outright.
**Status:** structural. Recording it here so no run reports those repos as gated.

## 6. Per-repo exclusions key off the directory name

`policy/excludes.json` is keyed by repository name, and the key is the last path
segment. A worktree, clone or clean-room copy under a different name silently
loses its exclusions, so the same tree passes in place and fails in a copy.

**Exposed by:** verifying oc-collections' lint commit in a worktree named
`wt-oc-lint` — typos failed on fixture data the real repo excludes, and passed
once the same tree was checked out at a path ending in `oc-collections`.
**Status:** open. Reading the remote URL or a marker file would survive a rename.

## 7. A conflict-resolving rebase silently reverts what main added

Replaying an old lint commit onto a moved `main` with `-X theirs` keeps the
replaying side on every conflicting hunk. Dependency bumps merged in the
meantime lose silently, and nothing downstream notices: a pinned SHA looks
exactly as valid whether it is the new version or the old one.

**Exposed by:** puppet `81ccf0c`, where three `uses:` pins in
`.github/workflows/docs-report.yml` reverted to their pre-dependabot commits.
Found by comparing every `uses:` line across the rebase base and the tip.
**Status:** open. The cheap detector is that line-by-line `uses:` comparison;
it belongs in the release check rather than in someone's attention.
