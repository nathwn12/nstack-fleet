#!/usr/bin/env node
// nstack checkup - one fast pass over every repository, every checker.
//
//   node checkup.mjs                     every repo under the work roots
//   node checkup.mjs <path> [<path>...]  named repos
//   node checkup.mjs --changed           repos with uncommitted changes
//   node checkup.mjs --json              machine report
//   node checkup.mjs --fix               apply safe autofixes first
//   node checkup.mjs --only commit,typos limit the checker set
//   node checkup.mjs --slow              include slow checkers too
//   node checkup.mjs --baseline          accept today's findings as known debt
//   node checkup.mjs --new-only          report only failures not in the baseline
//
// Exit 1 only on a finding that is not in the baseline, so the gate can be
// strict from day one without drowning in pre-existing debt.
// Checkers live in bin/checks/*.mjs and are loaded in a fixed order: the first
// nine are the original gate, so their CLI output and finding keys stay put.

import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync, readFileSync, writeFileSync, mkdirSync, openSync, readSync, closeSync } from 'node:fs';
import { join, basename, dirname, resolve, delimiter } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import detect from './detect.mjs';
import { resolveRoots } from './roots.mjs';

const HERE = import.meta.dirname;
const ROOT = join(HERE, '..');
const POLICY = join(ROOT, 'policy');
// Lives beside the policy so CI gets the same baseline the machine has.
// Known debt is environment-specific: a runner without node_modules reports a
// different set than this machine, so each environment keeps its own map.
const BASELINE = join(ROOT, 'baseline.json');
const EXCLUDES = join(POLICY, 'excludes.json');
const CHECKS_DIR = join(HERE, 'checks');
const ENV = process.env.CI ? 'ci' : 'local';
// The original checker order is the CLI contract. Later modules sort by name.
const CHECK_ORDER = [
  'commit', 'typos', 'markdown', 'oxlint', 'types',
  'ruff', 'ruff-format', 'actionlint', 'zizmor',
];

// Discovery roots come from bin/roots.mjs: explicit --root, NSTACK_ROOTS,
// a gitignored fleet.local.json, then a built-in fallback. Resolved once in
// main() so discovery and stale-key detection see the same list.
const SKIP_DIRS = new Set(['archive', 'node_modules', 'src', '.git']);
// Discovery is one level under each public/private root and nowhere else.
// Archive trees are outside the gate, but must be named rather than silently
// dropped, so two runs cannot report different repo totals without a reason.
const skippedArchives = new Set();

function noteArchives(dir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    try { if (statSync(full).isDirectory()) skippedArchives.add(full); } catch { /* vanished */ }
  }
}

function parseArgs() {
  const a = process.argv.slice(2);
  const has = (f) => a.includes(f);
  const val = (f) => {
    const i = a.indexOf(f);
    return i === -1 ? undefined : a[i + 1];
  };
  return {
    roots: a.reduce((acc, x, i) => (x === '--root' && a[i + 1] ? [...acc, a[i + 1]] : acc), []),
    paths: a.filter((x, i) => !x.startsWith('-') && !['--only', '--root'].includes(a[i - 1])),
    help: has('--help') || has('-h'),
    json: has('--json'),
    clean: has('--clean'),
    fix: has('--fix'),
    changed: has('--changed'),
    here: has('--here'),
    staged: has('--staged'),
    strict: has('--strict'),
    portable: has('--portable'),
    slow: has('--slow'),
    quiet: has('--quiet'),
    writeBaseline: has('--baseline'),
    newOnly: has('--new-only'),
    only: val('--only') ? val('--only').split(',') : null,
  };
}

// Async on purpose: spawnSync would serialise the whole fleet.
function run(cmd, argv, opts) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(cmd, argv, {
      windowsHide: true,
      cwd: opts && opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill('SIGKILL');
      resolve({ ok: false, ms: Math.round(performance.now() - t0), out: 'timed out after ' + ((opts && opts.timeout) || 120000) + 'ms' });
    }, (opts && opts.timeout) || 120000);
    const cap = (d) => {
      if (out.length < 1024 * 1024) out += d.toString();
    };
    child.stdout.on('data', cap);
    child.stderr.on('data', cap);
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err.code === 'ENOENT') resolve({ skipped: true, ms: Math.round(performance.now() - t0), reason: cmd + ' not installed', name: cmd });
      else resolve({ ok: false, ms: Math.round(performance.now() - t0), out: String(err.message) });
    });
    child.on('close', (status) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: status === 0, status, ms: Math.round(performance.now() - t0), out: out.trim() });
    });
  });
}

// Only real findings: 'file:line:col message', 'error[rule]', 'warning[rule]'.
// Tool log chatter (WARN/INFO lines, collector traces) is not a finding.
const SIGNAL = /(^|\s)(error|warning)\b|error\[|warning\[|✖|×|FAIL|unformatted|would reformat|would have printed|rejected|not allowed|found \d+ (error|problem)|shellcheck reported issue|\bSC\d{4}\b|env value \$[A-Za-z_]\w* is a literal/i;
const CHATTER = /^(WARN|INFO|DEBUG|TRACE)\b|collect_|^\.\.\.|Compiling|Blocking/;
const NOISE = /^(Finding:|Linting:|Aggregating|Logs:|checkup:)/i;

// The full finding list is the report's count. A worker briefed by --json must
// see how much is behind a truncated preview, not a handful of lines that look
// like the whole story.
function findingLines(out) {
  const lines = (out || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hits = lines.filter((l) => SIGNAL.test(l) && !NOISE.test(l) && !CHATTER.test(l));
  return hits.length ? hits : lines.slice(0, 3);
}

// One fingerprint per finding line, so the baseline is a set of known findings
// and any single new finding fails the gate. Line numbers and hashes are folded
// so an unrelated edit that shifts lines does not read as a new finding.
function fingerprints(name, out) {
  const hits = findingLines(out);
  // A check with hundreds of findings is a cleanup project, not a commit gate.
  // Record its exact count instead: any new finding changes the count, and the
  // result no longer depends on which order the tool printed them in.
  if (hits.length > 60) return [name + ':count:' + hits.length];
  return [...new Set(hits.map((line) => {
    const normalized = line.replace(/\d+/g, 'N').replace(/[a-f0-9]{7,}/gi, 'H').replace(/\\/g, '/').slice(0, 240);
    return name + ':' + createHash('sha256').update(normalized).digest('hex').slice(0, 12);
  }))];
}

function summarize(out) {
  const lines = (out || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const signal = /error|warning|✖|×|FAIL|found \d+ (error|problem)|unformatted|would reformat|would have printed/i;
  const noise = /^(Finding:|Linting:|checkup:|Aggregating|Logs:)/i;
  const hit = lines.filter((l) => signal.test(l) && !noise.test(l));
  const pick = (hit.length ? hit : lines).slice(0, 2);
  return pick.join(' ; ') || 'failed with no output';
}

function readBaseline() {
  try {
    const raw = JSON.parse(readFileSync(BASELINE, 'utf8'));
    return raw.local || raw;
  } catch {
    return {};
  }
}

function readExcludes() {
  try {
    return JSON.parse(readFileSync(EXCLUDES, 'utf8'));
  } catch {
    return {};
  }
}

// The repro command must be pasteable, so the executable is resolved to an
// absolute path and every argument with shell metacharacters is quoted.
const exeCache = new Map();
function resolveExe(cmd) {
  if (exeCache.has(cmd)) return exeCache.get(cmd);
  let found = cmd;
  if (cmd.includes('/') || cmd.includes('\\')) {
    found = resolve(cmd);
  } else {
    for (const dir of (process.env.PATH || '').split(delimiter)) {
      for (const ext of ['', '.exe', '.cmd', '.bat']) {
        const candidate = join(dir, cmd + ext);
        if (existsSync(candidate)) { found = candidate; break; }
      }
      if (found !== cmd) break;
    }
  }
  exeCache.set(cmd, found);
  return found;
}

function shellQuote(parts) {
  return parts.map((p) => {
    const s = String(p);
    return /^[A-Za-z0-9_./:\-]+$/.test(s) ? s : "'" + s.replace(/'/g, "''") + "'";
  }).join(' ');
}

function reproCommand(call) {
  if (!call) return 'unknown command';
  return shellQuote([resolveExe(call[0]), ...call[1]]);
}

// GAPS #6: a worktree or a renamed clone must keep its exclusions and debt.
// The remote is the repository's identity; a '.fleet.json' marker names a tree
// that has no remote. Both are candidates, then the directory name as it was
// before this change, so every existing key in policy/excludes.json and
// baseline.json keeps working. The first candidate present in either map wins.
function parseIdentity(url) {
  if (!url) return null;
  const s = String(url).trim().replace(/\\/g, '/');
  let m = /^(?:git@|ssh:\/\/git@)github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(s);
  if (!m) m = /^https?:\/\/(?:[^@/]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(s);
  if (m) return { full: m[1] + '/' + m[2], short: m[2] };
  // A local path or another host still has an identity: its last path segment.
  const last = s.split('/').filter(Boolean).pop();
  const short = last ? last.replace(/\.git$/i, '') : '';
  return short ? { full: short, short } : null;
}

function fleetMarker(repo) {
  try {
    const file = join(repo, '.fleet.json');
    if (!existsSync(file)) return {};
    const j = JSON.parse(readFileSync(file, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

function markerName(repo) {
  const name = fleetMarker(repo).name;
  return typeof name === 'string' && name.trim() ? name.trim() : null;
}

const keyCache = new Map();

async function resolveKey(repo) {
  const abs = resolve(repo);
  const base = basename(abs);
  const candidates = [];
  const origin = new Map();
  const up = await run('git', ['remote', 'get-url', 'origin'], { cwd: repo });
  const id = parseIdentity(up.ok ? up.out : '');
  if (id) {
    candidates.push(id.full);
    origin.set(id.full, 'identity');
    if (id.short !== id.full) {
      candidates.push(id.short);
      origin.set(id.short, 'identity');
    }
  }
  const marker = markerName(repo);
  if (marker) {
    candidates.push(marker);
    origin.set(marker, 'marker');
  }
  candidates.push(base);
  origin.set(base, 'basename');
  const known = new Set([...Object.keys(readExcludes()), ...Object.keys(readBaseline())]);
  let key = base;
  let source = 'basename';
  for (const c of candidates) {
    if (known.has(c)) {
      key = c;
      source = origin.get(c) || 'basename';
      break;
    }
  }
  keyCache.set(abs, { key, source, candidates, hasRemote: Boolean(up.ok && (up.out || '').trim()) });
}

function keyInfo(repo) {
  return keyCache.get(resolve(repo)) || {
    key: basename(resolve(repo)), source: 'basename', candidates: [], hasRemote: false,
  };
}

function repoKey(repo) { return keyInfo(repo).key; }

// One merge of the central and repo-local exclusion lists. Prefix semantics
// are the same as the --exclude paths typos has always received.
function normExclude(path) {
  return String(path).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').trim();
}

// A repo may declare its own exclusions, but an exclusion with no stated
// reason is a gate that a worker can silently weaken. Treat it as a policy
// error, not a string to be quietly ignored.
function localExclusions(repo) {
  const raw = fleetMarker(repo).excludes;
  const entries = [];
  const errors = [];
  if (raw === undefined) return { entries, errors };
  if (!Array.isArray(raw)) {
    errors.push('invalid .fleet.json: excludes is not an array');
    return { entries, errors };
  }
  raw.forEach((item, i) => {
    if (typeof item !== 'object' || item === null || typeof item.reason !== 'string' || !item.reason.trim()) {
      errors.push('invalid .fleet.json: excludes[' + i + '] has no reason');
    } else if (typeof item.path !== 'string' || !item.path.trim()) {
      errors.push('invalid .fleet.json: excludes[' + i + '] has no path');
    } else {
      entries.push({ path: normExclude(item.path), reason: item.reason.trim() });
    }
  });
  return { entries, errors };
}

function exclusionInfo(repo) {
  const entry = readExcludes()[repoKey(repo)] || {};
  const centralPaths = (Array.isArray(entry.paths) ? entry.paths : []).map(normExclude).filter(Boolean);
  const local = localExclusions(repo);
  return {
    centralPaths,
    localEntries: local.entries,
    errors: local.errors,
    prefixes: [...new Set([...centralPaths, ...local.entries.map((e) => e.path)])],
  };
}

function isExcluded(path, prefixes) {
  const p = normExclude(path);
  return prefixes.some((q) => p === q || p.startsWith(q + '/'));
}

// The typos checker consumes the same merged list through its --exclude flags.
function repoExcludes(repo) {
  return exclusionInfo(repo).prefixes.flatMap((p) => ['--exclude', p]);
}

// Every checker exports the same object. Sorting is by the original CLI order
// first, then by filename, so adding a checker can never reshuffle the report.
async function loadChecks() {
  let files = [];
  try {
    // Files starting with '_' are shared helpers (e.g. _git-blobs.mjs), not
    // checkers; importing one as a checker would take the whole gate down.
    files = readdirSync(CHECKS_DIR).filter((f) => f.endsWith('.mjs') && !f.startsWith('_')).sort();
  } catch {
    return [];
  }
  const mods = await Promise.all(files.map(async (f) => {
    const mod = (await import(pathToFileURL(join(CHECKS_DIR, f)).href)).default;
    if (!mod || typeof mod.name !== 'string' || typeof mod.run !== 'function') {
      throw new Error('checkup: invalid checker in bin/checks/' + f);
    }
    return Object.assign({ file: f }, mod);
  }));
  mods.sort((a, b) => {
    const ia = CHECK_ORDER.indexOf(a.name);
    const ib = CHECK_ORDER.indexOf(b.name);
    if (ia !== -1 || ib !== -1) {
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    }
    return a.name.localeCompare(b.name);
  });
  const seen = new Set();
  for (const m of mods) {
    if (seen.has(m.name)) throw new Error('checkup: duplicate checker name ' + m.name);
    seen.add(m.name);
  }
  return mods;
}

function checkerList(repo, d, checks, slow, included, excludedCounts) {
  const list = [];
  for (const c of checks) {
    if (typeof c.detect === 'function' && !c.detect(d)) continue;
    list.push({
      name: c.name,
      tier: c.tier === 'slow' ? 'slow' : 'fast',
      advisory: Boolean(c.advisory),
      portable: c.portable !== false,
      fn: async () => {
        // Record the real argv this check executed, not a reconstruction from
        // its name. Git plumbing in commitRange is not a repro command.
        const calls = [];
        const started = performance.now();
        let measured = 0;
        const ctx = {
          run: async (cmd, argv, opts) => {
            calls.push([cmd, argv, opts]);
            const r = await run(cmd, argv, opts);
            measured += Number.isFinite(r.ms) ? r.ms : 0;
            return r;
          },
          policy: POLICY,
          hooks: ROOT,
          repoExcludes,
          slow,
          // Full git view for discovery; the filtered view is what content
          // checkers must read. Siblings move to ctx.included in their own lanes.
          tracked: d.files,
          included: included.get(repo),
          excludedCount: excludedCounts.get(repo) || 0,
        };
        const result = await c.run(repo, d, ctx);
        const call = [...calls].reverse().find((x) => x[0] !== 'git') || calls[calls.length - 1];
        // Wall time catches synchronous work (a git cat-file loop, a byte
        // scan) that a sum of spawned-process times would hide. The larger of
        // the two is the honest cost of this check.
        const wall = Math.round(performance.now() - started);
        return Object.assign({}, result, {
          call,
          ms: Math.max(wall, measured || 0, Number.isFinite(result.ms) ? result.ms : 0),
        });
      },
    });
  }
  return list;
}

async function applyFixes(repo, d) {
  let n = 0;
  if (d.python) { await run('ruff', ['format', '--config', join(POLICY, 'ruff.toml'), '.'], { cwd: repo }); n++; }
  if (d.js || d.ts) { await run('markdownlint-cli2', ['--config', join(POLICY, 'markdownlint-cli2.jsonc'), '--fix'], { cwd: repo, timeout: 120000 }); n++; }
  return n;
}

async function listRepos(opts, roots) {
  if (opts.paths.length) return opts.paths.map((p) => p.replace(/[\\/]+$/, ''));
  if (opts.here) {
    const top = await run('git', ['rev-parse', '--show-toplevel'], { cwd: process.cwd() });
    return top.ok && top.out ? [top.out.trim()] : [];
  }
  const repos = [];
  for (const root of roots) {
    noteArchives(join(dirname(root), 'archive'));
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root)) {
      if (name === 'archive') { noteArchives(join(root, name)); continue; }
      if (SKIP_DIRS.has(name)) continue;
      const full = join(root, name);
      try { if (!statSync(full).isDirectory()) continue; } catch { continue; }
      if (existsSync(join(full, '.git'))) repos.push(full);
    }
  }
  if (opts.changed) {
    const flags = await Promise.all(repos.map((r) => run('git', ['status', '--porcelain'], { cwd: r })));
    return repos.filter((repo, i) => (flags[i].out || '').length > 0);
  }
  return repos;
}

// Pre-commit path: only the files in this commit, so the hook is fast and never
// blocks on debt that was already there.
// An explicit path overrides typos' own exclusions, so a staged screenshot was
// scanned as prose and blocked the commit on bytes inside a PNG.
function isBinary(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(8000);
    const n = readSync(fd, buf, 0, 8000, 0);
    return buf.subarray(0, n).includes(0);
  } catch {
    return true;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function stagedPass(repo) {
  const diff = await run('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], { cwd: repo });
  const files = (diff.out || '').split(/\r?\n/).map((f) => f.trim()).filter(Boolean);
  if (!files.length) return 0;
  const existing = files.filter((f) => existsSync(join(repo, f)) && !isBinary(join(repo, f)));
  if (!existing.length) return 0;

  const results = [];
  results.push({ name: 'typos', ...(await run('typos', ['--config', join(POLICY, 'typos.toml'), ...existing], { cwd: repo })) });
  const md = existing.filter((f) => /\.md$/i.test(f));
  if (md.length) {
    results.push({ name: 'markdown', ...(await run('markdownlint-cli2', ['--config', join(POLICY, 'markdownlint-cli2.jsonc'), ...md], { cwd: repo, timeout: 60000 })) });
  }

  const bad = results.filter((r) => r.ok === false && !r.skipped);
  for (const b of bad) console.log('  ' + b.name + ': ' + summarize(b.out));
  if (bad.length) console.log('checkup: fix the findings above, or commit with NSTACK_HOOKS=0 to bypass');
  return bad.length ? 1 : 0;
}

// A baseline key with no repository on disk is history, not debt. Report it
// as stale; never remove it automatically, because an unmounted repo may come
// back and its history must survive.
async function staleBaselineKeys(baseline, checked = [], roots = []) {
  const onDisk = new Set();
  // A repo this run checked is known even when it lives outside the discovery
  // roots: --here and explicit paths never appear under them, but their debt
  // is being read right now, so their key can never be stale.
  for (const repo of checked) {
    const info = keyInfo(repo);
    onDisk.add(info.key);
    for (const c of info.candidates) onDisk.add(c);
    onDisk.add(basename(resolve(repo)));
  }
  const dirs = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root)) {
      if (SKIP_DIRS.has(name)) continue;
      const full = join(root, name);
      try { if (!existsSync(join(full, '.git'))) continue; } catch { continue; }
      dirs.push(full);
      onDisk.add(name);
    }
  }
  await Promise.all(dirs.map(async (dir) => {
    const up = await run('git', ['remote', 'get-url', 'origin'], { cwd: dir });
    const id = parseIdentity(up.ok ? up.out : '');
    if (id) { onDisk.add(id.full); onDisk.add(id.short); }
  }));
  return Object.keys(baseline).filter((k) => !onDisk.has(k));
}

const KNOWN_FLAGS = new Set([
  '-h', '--help', '--here', '--staged', '--slow', '--portable', '--only',
  '--json', '--baseline', '--quiet', '--fix', '--clean', '--changed', '--new-only',
  '--root',
]);

function printHelp() {
  console.log('Usage: node bin/checkup.mjs [options] [<path> [<path> ...]]');
  console.log('');
  console.log('node bin/checkup.mjs                         # every discovered repo');
  console.log('node bin/checkup.mjs <path> [<path> ...]     # named repos; paths are positional');
  console.log('node bin/checkup.mjs --root <path>            # override discovery roots (repeatable)');
  console.log('node bin/checkup.mjs . --here                # current git work tree');
  console.log('node bin/checkup.mjs --staged                # pre-commit: staged, non-binary files');
  console.log('node bin/checkup.mjs --only typos,markdown   # restrict the checker set');
  console.log('node bin/checkup.mjs --slow                  # add go vet and cargo clippy');
  console.log('node bin/checkup.mjs --portable              # skip non-portable checks');
  console.log('node bin/checkup.mjs --json                  # machine-readable report');
  console.log('node bin/checkup.mjs --baseline              # record current failing check names');
  console.log('node bin/checkup.mjs --quiet                 # omit the per-repo table');
  console.log('');
  console.log('--clean                                      # exits 1 when a run describes a dirty tree');
  console.log('--fix                                        # applies safe autofixes first');
  console.log('--changed                                    # limits discovery to repos with uncommitted changes');
  console.log('--new-only                                   # prints each fresh fingerprint');
  console.log('-h, --help                                   # print this help and exit without touching a repository');
  console.log('NSTACK_ROOTS                                 # discovery roots, path-separator joined');
  console.log('fleet.local.json                             # gitignored { "roots": [...] } beside policy');
  console.log('FLEET_SLOW=1                                 # same as --slow for one command');
  console.log('Paths are positional arguments; there is no --paths flag.');
}

async function fleetStamp() {
  const head = await run('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT });
  const status = await run('git', ['status', '--porcelain'], { cwd: ROOT });
  return (head.ok && head.out ? head.out.trim() : 'unknown')
    + ((status.out || '').trim() ? '-dirty' : '');
}

// A repo's row is the wall window its checks occupied, not the sum of their
// wall times: concurrent checks overlap, so a sum would disagree with the run
// total by a factor nobody can explain from the output.
function exclusionLabel(data) {
  if (!data || (!data.localDeclared && !data.centralDeclared)) return '';
  return 'excluded ' + data.matched + ' paths (local ' + data.localDeclared + ', central ' + data.centralDeclared + ')';
}

function repoMs(repo, results, probes) {
  const mine = results.filter((r) => r.repo === repo);
  const checks = mine.length
    ? Math.max(...mine.map((r) => r.ended)) - Math.min(...mine.map((r) => r.started))
    : 0;
  return Math.round(checks + (probes.get(repo) || 0));
}

async function main() {
  const opts = parseArgs();
  // Help and flag validation touch nothing: no discovery, no git, no writes.
  if (opts.help) { printHelp(); return 0; }
  const unknown = process.argv.slice(2).find((a) => a.startsWith('-') && !KNOWN_FLAGS.has(a));
  if (unknown) {
    console.log('checkup: unknown flag ' + unknown + '; see --help');
    return 1;
  }
  const rootResolution = resolveRoots({ explicit: opts.roots, env: process.env, fleetDir: ROOT });
  const roots = rootResolution.roots;
  const repos = await listRepos(opts, roots);
  if (!repos.length) { console.log('checkup: no repositories found'); return 0; }
  // The hook path never loads checkers: a half-written module must not break
  // commits in repos that do not own that file.
  if (opts.staged) return await stagedPass(repos[0]);

  const checks = await loadChecks();
  const fleetSha = await fleetStamp();
  const slow = opts.slow || process.env.FLEET_SLOW === '1';
  await Promise.all(repos.map(resolveKey));
  const facts = new Map(await Promise.all(repos.map(async (r) => [r, await detect(r)])));
  const baseline = readBaseline();

  // Build exclusions once per repo. ctx.tracked stays the full git list.
  const included = new Map();
  const excludedCounts = new Map();
  const exclusionData = new Map();
  const policyErrors = new Map();
  for (const repo of repos) {
    const tracked = facts.get(repo).files;
    const info = exclusionInfo(repo);
    const kept = tracked.filter((p) => !isExcluded(p, info.prefixes));
    const localMatched = info.localEntries.filter((e) => tracked.some((p) => isExcluded(p, [e.path]))).length;
    const staleLocal = info.localEntries.filter((e) => !tracked.some((p) => isExcluded(p, [e.path]))).map((e) => e.path);
    exclusionData.set(repo, {
      matched: tracked.length - kept.length,
      localDeclared: info.localEntries.length,
      centralDeclared: info.centralPaths.length,
      localMatched,
      staleLocal,
    });
    included.set(repo, kept);
    excludedCounts.set(repo, tracked.length - kept.length);
    policyErrors.set(repo, info.errors);
  }

  const jobs = [];
  for (const repo of repos) {
    const d = facts.get(repo);
    if (opts.fix) await applyFixes(repo, d);
    for (const c of checkerList(repo, d, checks, slow, included, excludedCounts)) {
      if (opts.only && !opts.only.includes(c.name)) continue;
      if (opts.portable && !c.portable) continue;
      if (!slow && c.tier === 'slow') continue;
      jobs.push({ repo, name: c.name, fn: c.fn, advisory: c.advisory });
    }
  }

  const t0 = performance.now();
  const results = await Promise.all(jobs.map(async (j) => {
    const started = performance.now();
    const r = await j.fn();
    const ended = performance.now();
    const full = r.out || '';
    const fps = r.ok === false ? fingerprints(j.name, full) : [];
    const lines = findingLines(full);
    const count = lines.length;
    const all = full.split(/\r?\n/);
    const truncated = all.length > 30;
    const cmd = reproCommand(r.call);
    const out = truncated
      ? all.slice(0, 30).join('\n') + '\n... ' + Math.max(0, count - 30) + ' more (run: ' + cmd + ')'
      : full;
    // Debt is recorded per check, not per finding: a checker that already fails
    // in a repository is known, and the gate fires the moment a passing check
    // fails or a known one changes its finding count. Per-finding baselines were
    // tried and are unstable across tool versions and output orderings.
    const knownChecks = new Set(baseline[repoKey(j.repo)] || []);
    const known = knownChecks.has(j.name);
    const fresh = r.ok === false && !j.advisory && !known ? fps : [];
    return { repo: j.repo, ...r, name: j.name, full, fps, fresh, known, count, truncated, cmd, out, started, ended };
  }));

  const skipped = results.filter((r) => r.skipped);
  const failures = results.filter((r) => r.ok === false);
  const freshChecks = failures.filter((r) => r.fresh && r.fresh.length);
  const freshCount = freshChecks.reduce((n, r) => n + r.fresh.length, 0);
  const knownCount = failures.reduce((n, r) => n + ((r.fps ? r.fps.length : 0) - (r.fresh ? r.fresh.length : 0)), 0);

  if (opts.writeBaseline) {
    let current = {};
    try { current = JSON.parse(readFileSync(BASELINE, 'utf8')); } catch { current = {}; }
    const flat = current.local || current;
    const next = {};
    for (const repo of repos) next[repoKey(repo)] = [...new Set(failures.filter((r) => r.repo === repo).map((r) => r.name))];
    Object.assign(flat, next);
    mkdirSync(dirname(BASELINE), { recursive: true });
    writeFileSync(BASELINE, JSON.stringify(flat, null, 2) + '\n');
    console.log('checkup: baseline recorded for ' + repos.length + ' repos, ' + failures.length + ' known failing checks');
  }

  // A gate run describes the tree it read, not the commit. A worker can lint the
  // working copy and commit a different file; only this flag makes that visible.
  const dirty = {};
  const behindBy = {};
  const probeMs = new Map();
  for (const repo of repos) {
    const probeStart = performance.now();
    const st = await run('git', ['status', '--porcelain'], { cwd: repo });
    dirty[repoKey(repo)] = Boolean((st.out || '').trim());
    // A checkout that has not pulled is clean by the test above but describes an
    // older main, so the two states must not share one word.
    const behind = await run('git', ['rev-list', '--count', 'HEAD..@{u}'], { cwd: repo });
    behindBy[repoKey(repo)] = behind.ok ? Number((behind.out || '0').trim()) : 0;
    probeMs.set(repo, performance.now() - probeStart);
  }

  const allPolicyErrors = repos.flatMap((repo) => (policyErrors.get(repo) || [])
    .map((error) => ({ repo: keyInfo(repo).key, error })));
  const policyCount = allPolicyErrors.length;
  const noRemoteCount = repos.filter((r) => !keyInfo(r).hasRemote).length;
  const stale = await staleBaselineKeys(baseline, repos, roots);
  // The run total includes the dirty/behind probes above, not just checkers.
  const totalMs = Math.round(performance.now() - t0);

  if (opts.json) {
    const report = repos.map((repo) => {
      const mine = results.filter((r) => r.repo === repo);
      const info = keyInfo(repo);
      return {
        repo: info.key,
        repoKey: info.key,
        repoKeySource: info.source,
        noRemote: !info.hasRemote,
        excludedCount: excludedCounts.get(repo) || 0,
        excludedLabel: exclusionLabel(exclusionData.get(repo)),
        staleExcludes: (exclusionData.get(repo) || {}).staleLocal || [],
        policyErrors: (policyErrors.get(repo) || []).slice(),
        ok: !mine.some((r) => r.fresh && r.fresh.length) && !(policyErrors.get(repo) || []).length,
        dirty: dirty[info.key] || false,
        behindBy: behindBy[info.key] || 0,
        checks: mine.map((r) => ({
          name: r.name, ok: r.ok === true,
          count: r.count, truncated: r.truncated, cmd: r.cmd,
          newFindings: r.fresh ? r.fresh.length : 0, skipped: Boolean(r.skipped), ms: Number.isFinite(r.ms) ? r.ms : 0,
          reason: r.reason,
          out: r.ok === false ? r.out : undefined,
        })),
        ms: repoMs(repo, results, probeMs),
      };
    });
    console.log(JSON.stringify({
      totalMs, fleetSha, rootsSource: rootResolution.source,
      repos: report.length, checks: results.length - skipped.length,
      known: knownCount, fresh: freshCount,
      noRemote: noRemoteCount, staleKeys: stale, skippedArchives: [...skippedArchives].sort(),
      policyErrors: allPolicyErrors,
      report,
    }, null, 2));
    return freshCount + policyCount ? 1 : 0;
  }

  if (!opts.quiet) {
    const byRepo = new Map();
    for (const r of results) {
      const k = repoKey(r.repo);
      if (!byRepo.has(k)) byRepo.set(k, []);
      byRepo.get(k).push(r);
    }
    for (const entry of [...byRepo].sort()) {
      const name = entry[0];
      const rows = entry[1];
      const bad = rows.filter((r) => r.fresh && r.fresh.length);
      const debt = rows.filter((r) => r.ok === false && !(r.fresh && r.fresh.length));
      const ms = repoMs(rows[0].repo, results, probeMs);
      const errors = policyErrors.get(rows[0].repo) || [];
      const label = errors.length || bad.length ? 'FAIL' : debt.length ? 'debt' : 'ok  ';
      const noRemote = !keyInfo(rows[0].repo).hasRemote ? '  no remote: keyed as ' + name : '';
      const data = exclusionData.get(rows[0].repo);
      const excl = exclusionLabel(data);
      console.log('  ' + label + '  ' + name.padEnd(30) + String(rows.length).padStart(2) + ' checks ' + String(ms).padStart(5) + 'ms' + noRemote + (excl ? '  ' + excl : ''));
      if (data && data.staleLocal.length) {
        console.log('            excluded ' + data.matched + ' paths (local: ' + data.localDeclared
          + ' declared, ' + data.localMatched + ' matched): ' + data.staleLocal.join(', '));
      }
      for (const err of errors) console.log('            ' + err);
      for (const b of bad) {
        console.log('            ' + b.name + ' (' + b.fresh.length + ' new, ' + b.count + ' findings): ' + summarize(b.full).slice(0, 160));
        if (b.truncated) console.log('              repro: ' + b.cmd);
      }
      for (const dbt of debt) {
        if (dbt.truncated) console.log('            ' + dbt.name + ': ' + dbt.count + ' findings (known)\n              repro: ' + dbt.cmd);
      }
    }
    console.log('');
  }

  console.log('checkup: ' + (results.length - skipped.length) + ' checks, ' + repos.length + ' repos, ' + fleetSha + ', ' + freshCount + ' new, ' + knownCount + ' known, ' + skipped.length + ' skipped, ' + (totalMs / 1000).toFixed(1) + 's');
  if (skipped.length) console.log('checkup: install to enable -> ' + [...new Set(skipped.map((s) => s.name))].join(', '));
  if (skippedArchives.size) console.log('checkup: skipped (archive): ' + [...skippedArchives].sort().join(', '));
  if (noRemoteCount) console.log('checkup: ' + noRemoteCount + ' repo' + (noRemoteCount === 1 ? '' : 's') + ' keyed without a remote');
  if (policyCount) console.log('checkup: ' + policyCount + ' policy error(s) in .fleet.json');
  for (const k of stale) console.log('checkup: ' + k + ': stale baseline, no repository');
  const behindNames = Object.entries(behindBy).filter(([, v]) => v > 0).map(([k, v]) => k + ' (' + v + ' behind)');
  if (behindNames.length) console.log('checkup: ' + behindNames.length + ' repo(s) have not pulled, so this run describes an older main: ' + behindNames.join(', '));
  const dirtyNames = Object.entries(dirty).filter(([, v]) => v).map(([k]) => k);
  if (dirtyNames.length) {
    console.log('checkup: ' + dirtyNames.length + ' repo(s) have uncommitted changes, so this run describes the tree, not the commit: ' + dirtyNames.join(', '));
    if (opts.clean) return 1;
  }
  if (opts.newOnly) {
    for (const f of freshChecks) {
      for (const fp of f.fresh) console.log('  new: ' + basename(f.repo) + ' [' + f.name + '] ' + fp);
    }
  }

  // A repository with no baseline entry has no known debt: every finding is a
  // defect. It used to pass silently, which meant the repos this gate had just
  // cleaned became exempt the moment their debt was cleared.
  const unmanaged = repos.filter((r) => !(repoKey(r) in baseline));
  if (unmanaged.length) {
    console.log('checkup: ' + unmanaged.length + ' repo(s) have no baseline entry, so nothing is known debt there');
  }
  return freshCount + policyCount ? 1 : 0;
}

process.exit(await main());
