# nstack-fleet

One policy, every repository. `bin/checkup.mjs` loads every `bin/checks/*.mjs`
module, runs the ones whose detector matches the repository, and reports what a
human would otherwise re-read by hand. `release-audit` is a separate command,
not a checkup check.

## What runs

Default runs are fast-only. `--slow` adds `go vet ./...` and `cargo clippy
--all-targets --quiet -- -D warnings`; both are advisory text and never fail a
run. No check module is slow-tier.

**Commits and prose**

| Check | Command | Fails on |
| --- | --- | --- |
| `commit` | `bin/commit-lint.mjs --range <range>`, where range is `origin/main..HEAD` when ahead, else `HEAD~1..HEAD`, else `-1` | non-conventional, narrated, vague or over-long subject in that range |
| `typos` | `typos --config policy/typos.toml .` | misspellings; submodules and paths in `policy/excludes.json` are excluded |
| `markdown` | `markdownlint-cli2 --config policy/markdownlint-cli2.jsonc` | heading, fence, table and bare-URL violations in markdown |

**Code**

| Check | Command | Fails on |
| --- | --- | --- |
| `oxlint` | `oxlint -c policy/oxlint.json .` (JS/TS repos) | correctness and suspicious patterns; skipped by `--portable` |
| `types` | `tsgo --noEmit -p tsconfig.json` (TS repos) | type errors; skipped by `--portable` |
| `ruff` | `ruff check --config policy/ruff.toml .` (Python repos) | lint errors |
| `ruff-format` | `ruff format --config policy/ruff.toml --check .` (Python repos) | format drift only — advisory, skipped by `--portable` |
| `go` | `gofmt -l` on committed blobs, grouped by the shallowest tracked `go.mod` | unformatted committed `.go` files |
| `rust` | `cargo fmt --all --check` on committed blobs, grouped by tracked `Cargo.toml` | unformatted committed `.rs` files |
| `powershell` | one `pwsh` parse pass plus `Invoke-ScriptAnalyzer -Severity Error -Settings policy/PSScriptAnalyzerSettings.psd1` over tracked `.ps1`, `.psm1`, `.psd1` | parse errors and Error-severity analyzer findings |

**Workflows and repository bytes**

| Check | Command | Fails on |
| --- | --- | --- |
| `actionlint` | `actionlint <tracked workflow files>` | workflow syntax, expressions, unknown runner labels; shellcheck enabled, pinned to 0.11.0, no `-shellcheck=` |
| `zizmor` | `zizmor --config policy/zizmor.yml --offline .github/workflows` | injection, dangerous triggers, over-broad permissions |
| `secrets` | `gitleaks detect --no-git --source <repo> --config policy/gitleaks.toml --redact` | detected secrets; output is path, line and rule id only; skipped by `--portable` |
| `text` | committed blobs up to 2 MB through the same batched `git cat-file` reader `go`/`rust` use | UTF-16 BOM, UTF-8 BOM outside Visual Studio/MSBuild and PowerShell sources, NUL in the first 8000 bytes, mixed CR/LF/CRLF, mojibake, literal `\n`, `\r` or `\t` in markdown prose |
| `blob` | `git ls-tree -r -l HEAD`, LFS paths excluded | tracked blob over 20 MB; 2-20 MB is an advisory note |
| `ignore` | `git ls-files -i -c --exclude-standard` | tracked files the repository's own ignore rules would exclude |

`text` reads HEAD, not the worktree. Known binary extensions are skipped
outright; otherwise git's `i/-text` decides first, then a NUL in the first 8000
bytes, and both count as skips. A worktree shape git cannot produce —
`w/mixed`, or `w/none` on a non-empty file — adds one note per repo with up to
three examples and never a finding. Ordinary checkout conversions
(`i/lf -> w/crlf` under autocrlf, `i/lf -> w/lf` under `eol=lf`) are silent.

## Local use

```sh
node bin/checkup.mjs                         # every discovered repo
node bin/checkup.mjs <path> [<path> ...]     # named repos; paths are positional
node bin/checkup.mjs . --here                # current git work tree
node bin/checkup.mjs --staged                # pre-commit: staged, non-binary files
node bin/checkup.mjs --only typos,markdown   # restrict the checker set
node bin/checkup.mjs --slow                  # add go vet and cargo clippy
node bin/checkup.mjs --portable              # skip non-portable checks
node bin/checkup.mjs --json                  # machine-readable report
node bin/checkup.mjs --baseline              # record current failing check names
node bin/checkup.mjs --quiet                 # omit the per-repo table
```

`--clean` exits 1 when a run describes a dirty tree, `--fix` applies safe
autofixes first, `--changed` limits discovery to repos with uncommitted changes,
and `--new-only` prints each fresh fingerprint. Paths are positional arguments;
there is no `--paths` flag. The script has no `--help` handler: `--help` falls
through to a normal run.

## What a red run tells you

`--json` exits 1 only when `fresh` is above zero. Per check:

- `count` is the true finding count even when `out` is only a preview.
- `truncated` is true above 30 output lines; the preview ends with
  `... N more (run: <cmd>)`.
- `cmd` is the exact reproducing command, with an absolute executable and
  quoted arguments.
- `newFindings` are findings outside the baseline. `known` is the run total for
  findings whose check name is in `baseline.json`; `fresh` is the total of new
  ones. Only `fresh` affects the exit code.

Text mode labels a repo `FAIL` for fresh findings and `debt` for known ones
and prints the repro line for a truncated check. `node bin/checkup.mjs . --here
--json` produces this report for this repository.

## One version source

`policy/tools.json` holds every pin and, beside it, a `minimums` map: a
local tool below its minimum is `SKEW` even when it matches its pin, and its
line carries `min=<value>`. A minimum that cannot be ordered (`^1.2`, `1.2.x`,
a prerelease) is shown as `min=<value> (not orderable, ignored)` and adds
`reason: "minimum not orderable"` in `--json` (appended to a pin reason if
there is one); the state then follows the pin comparison alone, so a broken
entry in our own policy stays visible. `.github/workflows/checkup.yml` and
`.github/workflows/self.yml` export the pins as env vars for the install steps;
`bin/tools-doctor.mjs` reads the same file and prints `ok`, `SKEW` or `MISSING`
per tool. `node bin/tools-doctor.mjs` exits 0 even with drift; `--strict` is the
only flag that exits non-zero (1), and an unreadable policy exits 2.

Pins in the file: node 22, typos 1.52.2, actionlint 1.7.12, ruff 0.17.6,
zizmor 1.33.1, shellcheck 0.11.0; npm tools markdownlint-cli2 0.24.2, oxlint
1.95.0, biome 2.6.9, publint 0.3.25. On this machine
`node local=26.13.1 pinned=22 min=20 SKEW` — above its minimum, off its pin;
every other tool reports `ok`.

## Releases

`node bin/release-audit.mjs [repo] [--json] [--offline] [--base <ref>]`
compares the version in `package.json` or `Cargo.toml` with the other manifest,
`src-tauri/tauri.conf.json`, the root of `package-lock.json`, a `CHANGELOG.md`
entry, a `v<version>` tag at HEAD and the npm registry. Drift, a published
version and `publint --strict` output are errors (exit 1); a missing or stale
tag is a warning and a newer npm latest is info. `--offline` skips registry
calls.

It also flags tracked `.github/workflows/*` `uses:` refs that are not 40-char
SHAs, exempting reusable `nathwn12/<repo>/.github/workflows/...@main` calls,
and compares every pin with the same action under `--base` (default
`origin/main`). A changed pin is an error unless `git log <base>..HEAD` mentions
the action name, which records it as an intentional bump. `--json` emits
`repo`, `version`, `versionSource`, `ok` and `findings`.

## Repository discovery

Without paths or `--here`, one level below each discovery root is scanned for
directories containing `.git`. The first source that supplies a root wins:

1. an explicit `--root <path>` (repeatable) or a positional argv path;
2. `NSTACK_ROOTS`, joined by the platform path separator (`;` on Windows);
3. a gitignored `fleet.local.json` beside the policy, with a `roots` array;
4. a built-in fallback, so a fresh checkout still gates the installed machine.

`node bin/roots.mjs --json` prints the resolved roots and their source; the
pre-push hook reads the same resolver, one root per line. The legacy
`NSTACK_FLEET_ROOTS` override is still honoured when `NSTACK_ROOTS` is absent,
using `|` as its separator. Copy `fleet.local.example.json` to
`fleet.local.json` and edit the paths to pin a checkout to its own layout;
the local file is never committed.

`archive`, `node_modules`, `src` and `.git` are skipped.
Directories under a sibling `archive/` tree are named as `checkup: skipped
(archive): <path>` instead of being dropped. A repo with no `origin` remote is
keyed by its basename and named in the output as `no remote: keyed as <basename>`
plus a summary count. A key is taken first from the `origin` identity, then a
`.fleet.json` `name`, then the basename, so a renamed worktree keeps its
exclusions and baseline entry. `node bin/checkup.mjs --json` reports
`skippedArchives`, `noRemote`, `rootsSource` and each repo's `repoKeySource`.

Licensed under [MIT](LICENSE).
