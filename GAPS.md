# Gaps

Weak points found by using this gate, in the order they cost something. Every
entry names the run that exposed it. Add an entry the moment a real run
disagrees with the gate; delete it when a check proves the gap is closed.

## 1. The gate had no tests of its own

Every defect so far — the `basename('.')` baseline key, the sparse-checkout that
dropped `baseline.json`, the actionlint/shellcheck divergence — was found by
production going red, not by a test. Nothing asserted that `checkup` reported
what it claimed on a known input.

**Exposed by:** each of those three red runs.
**Status:** closed. `node test/run.mjs` runs 22 cases: five commit-lint cases,
seven checkup cases, and every `test/*.test.mjs` file it discovers (ten files
today, including a 100-finding fixture). `.github/workflows/self.yml` runs the
suite, runs the gate on this repository, and has a `workflow_dispatch`-only
caller smoke that invokes the published `checkup.yml@main`. The two workflow
defects below were found by dispatching that path: `npm ci --prefix .github/ci`
pointed at the caller instead of the `.fleet` checkout, and
`taiki-e/install-action` does not interpolate `${VAR}` in `tool:` (it failed
with "semver operators are not supported"). Both are fixed in `checkup.yml`;
the dispatch smoke is what exercises the published path.

## 2. The baseline answers a different question than CI asks

A baseline is recorded from whatever tree is checked out, while CI checks the
commit range on the pull request. A repo can record a clean baseline and still
open red on a pull request that carries older history.

**Exposed by:** puppet #66, red on `commit` for the synthetic `Merge <sha> into
<sha>` ref, while the same commit passed locally.
**Status:** still open, narrower. `bin/checks/commit.mjs` now derives
`origin/main..HEAD` when the branch is ahead (else `HEAD~1..HEAD`, else
`-1`), so a local run and CI with `fetch-depth: 0` lint the same range when
their refs agree. What remains: `--baseline` records check names only, and a
clean tip records no `commit` entry at all, so a PR whose
`origin/main..HEAD` contains an older bad commit can still fail. CI runs
`node .fleet/bin/checkup.mjs . --json --portable`, never `--baseline`.

## 3. A baseline records check names, not findings

`baseline.json` says "this repo already fails `typos`", never how many or
which. Fixing three of four findings looks identical to fixing none.

**Exposed by:** the 380-finding sweep, which could count known failures but
could not point at one.
**Status:** open. `--baseline` writes an array of check names per repo key.
`known = knownChecks.has(name)` makes every finding of a known check
non-fresh whatever its count, so the run cannot fail on a change in that count.
A fingerprint function exists in `bin/checkup.mjs` but is used only for fresh
checks and the JSON `known` tally, never in `baseline.json`. Above 60
findings it collapses to one `name:count:N` entry.
**Cost, measured:** on 2026-11-28 the `known` count for gladius fell 14 to 5
and was attributed to version pinning; commit `dacfca1` had cleared the
markdown, actionlint and zizmor findings in that window. Because the baseline
stores names and a large check stores one count fingerprint, a check with one
known finding and a repository-wide count is indistinguishable from 80 known
findings.

## 4. Tool versions drifted between the runner and the machine

CI installed whatever was newest; the workstation had pinned versions. A runner
image update could invent a finding nobody's code caused.

**Exposed by:** the actionlint/shellcheck divergence (`hand`), where Linux
found shellcheck issues Windows could not see.
**Status:** closed. `policy/tools.json` is the one pin source: both
`.github/workflows/checkup.yml` and `.github/workflows/self.yml` export its
values as env vars, and `bin/tools-doctor.mjs` reads the same file to print
`ok`/`SKEW`/`MISSING` per tool, exiting 1 under `--strict`. `actionlint` no
longer passes `-shellcheck=`; shellcheck is pinned to 0.11.0 in both workflows.
**Live skew:** `node bin/tools-doctor.mjs` reports `node local=26.13.1
pinned=22 SKEW`; every other tool is `ok`, so `--strict` exits 1 on this
machine today.

## 5. Enforcement depends on the hosting plan

Private repositories on GitHub Free cannot require a status check ("Upgrade to
GitHub Pro"). There the local hook is the only gate, and a push straight to
`main` from a machine without hooks is unguarded.

**Exposed by:** `oc-bridge`, where branch protection was refused outright.
**Status:** structural. Recording it here so no run reports those repos as
gated.

## 6. Per-repo exclusions key off the directory name

A worktree, clone or clean-room copy under a different name used to lose its
exclusions, so the same tree passed in place and failed in a copy.

**Exposed by:** verifying oc-collections' lint commit in a worktree named
`wt-oc-lint` — typos failed on fixture data the real repo excludes, and passed
once the same tree was checked out at a path ending in `oc-collections`.
**Status:** closed. `resolveKey()` in `bin/checkup.mjs` builds candidates from
the `origin` identity (`git remote get-url origin`), then a `.fleet.json`
`name` marker, then the basename, and takes the first candidate already in
`policy/excludes.json` or `baseline.json`. `--json` reports `repoKeySource`
as `identity`, `marker` or `basename`; a repo with no remote is named in the
output as `no remote: keyed as <basename>`.

## 7. A conflict-resolving rebase silently reverts what main added

Replaying an old lint commit onto a moved `main` with `-X theirs` keeps the
replaying side on every conflicting hunk. Dependency bumps merged in the
meantime lose silently: a pinned SHA looks as valid whether it is the new or the
old one.

**Exposed by:** puppet `81ccf0c`, where three `uses:` pins in
`.github/workflows/docs-report.yml` reverted to their pre-dependabot commits.
Found by comparing every `uses:` line across the rebase base and the tip.
**Status:** closed. `bin/release-audit.mjs` reads tracked
`.github/workflows/*`, flags any `uses:` ref that is not a 40-char SHA
(reusable `nathwn12/<repo>/.github/workflows/...@main` calls exempt), then
compares each pin with the same action under `--base` (default
`origin/main`). A pin that differs is an `error` unless
`git log <base>..HEAD` contains the action name, which records an intentional
bump as a `note`; otherwise the error names the file, action and both short
refs.

## 8. Truncated output hid the finding count

`zizmor` reported 80 findings on a workflow tree while the gate surfaced one
line, so a worker reading `--json` could not see how much was behind the
preview.

**Exposed by:** comparing a red `checkup --json` report with the tool's own
output on 2026-11-29.
**Status:** fixed. Every failing check now reports `count` (the true number of
finding lines), `truncated` (more than 30 output lines) and `cmd` (the exact
command with an absolute executable and quoted arguments). The preview ends
with `... N more (run: <cmd>)`, and text mode prints the repro line for a
truncated check. `test/checkup-report.test.mjs` builds a 100-finding fixture
and asserts `count === 100`, `truncated === true`, the exact marker and an
absolute `cmd`.

## 9. The installed path is a junction into the working tree

`~/.config/opencode/fleet` is a junction to
`Q:/PROJECTS/PERSONAL/private/nstack-fleet`, so every session on the machine
runs the same mutable checkout: a half-applied refactor breaks the gate for all
of them at once, including sessions that did not ask for the change.

**Exposed by:** three sessions hit a broken gate on 2026-11-29 while a refactor
was mid-apply.
**Status:** structural. No code change removes a shared writable path. The
mitigation is to pin the installed checkout to a sha and move it only as one
atomic step. `Get-Item ~/.config/opencode/fleet | Select LinkType,Target`
prints the current target.

## 10. A new check crashed the whole run on a missing ctx field

One check read a field the registry had not yet added to `ctx`; the thrown
TypeError aborted the entire fleet run, so unrelated repositories never got a
verdict.

**Exposed by:** adding a check during the 2026-11-29 refactor while the registry
was still changing.
**Status:** fixed. Checks return `{ok, out}`; the byte-level modules
(`blob`, `ignore`, `powershell`, `secrets`, `text`) coerce a missing
`ctx` to a built-in process runner and wrap `check()` in a catch that returns
`{ok: true, out: 'check error: ...'}` with the reason visible. `text` and
`powershell` fall back to `git ls-files -z` when `ctx.tracked` is absent.

## 11. Every run pays a fixed launch tax per tool

One launch of each checker costs the same whether the repo has one file or two
hundred, so a single-repo gate spends about a second before it reads code.

**Exposed by:** timing single-repo and whole-fleet runs on this machine.
**Evidence, measured over three runs here:** `markdownlint-cli2` 268-397 ms,
`gitleaks` 250-272 ms, other tools 14-69 ms, `node` 31-39 ms; one launch of
each sums to 0.9-1.1 s. `--only commit` on a 201-file repo is 1.1-1.3 s wall
for a 232 ms check, and the same on a one-file repo. A whole-fleet run over 31
repos is ~35 s, observed 32-65 s. The spread is unexplained.
**Status:** open. The single-repo figures do not move with file count or check
count.
**What would close it:** skip tools by input set (little gain on a repo with a
README) or keep a checker process alive across repos (an architecture change).
Neither is justified today: the line is a minutes-long gate, and 35 s is not
that. If the spread recurs, measure it before naming a cause.
