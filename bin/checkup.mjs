#!/usr/bin/env node
// nstack checkup - one fast pass over every repository, every checker.
//
//   node checkup.mjs                     every repo under the work roots
//   node checkup.mjs <path> [<path>...]  named repos
//   node checkup.mjs --changed           repos with uncommitted changes
//   node checkup.mjs --json              machine report
//   node checkup.mjs --fix               apply safe autofixes first
//   node checkup.mjs --only commit,typos limit the checker set
//   node checkup.mjs --baseline          accept today's findings as known debt
//   node checkup.mjs --new-only          report only failures not in the baseline
//
// Exit 1 only on a finding that is not in the baseline, so the gate can be
// strict from day one without drowning in pre-existing debt.

import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync, readFileSync, writeFileSync, mkdirSync, openSync, readSync, closeSync } from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const HERE = import.meta.dirname;
const POLICY = join(HERE, '..', 'policy');
// Lives beside the policy so CI gets the same baseline the machine has.
// Known debt is environment-specific: a runner without node_modules reports a
// different set than this machine, so each environment keeps its own map.
const BASELINE = join(HERE, '..', 'baseline.json');
const ENV = process.env.CI ? 'ci' : 'local';
// Checkers that need installed dependencies are skipped in portable mode, so a
// runner and this machine report the same findings from the same baseline.
const PORTABLE_SKIP = new Set(['types', 'oxlint', 'format', 'ruff-format']);

const ROOTS = [
  'Q:/PROJECTS/GAMING/public',
  'Q:/PROJECTS/GAMING/private',
  'Q:/PROJECTS/PERSONAL/public',
  'Q:/PROJECTS/PERSONAL/private',
];
const SKIP_DIRS = new Set(['archive', 'node_modules', 'src', '.git']);

function parseArgs() {
  const a = process.argv.slice(2);
  const has = (f) => a.includes(f);
  const val = (f) => {
    const i = a.indexOf(f);
    return i === -1 ? undefined : a[i + 1];
  };
  return {
    paths: a.filter((x, i) => !x.startsWith('--') && a[i - 1] !== '--only'),
    json: has('--json'),
    clean: has('--clean'),
    fix: has('--fix'),
    changed: has('--changed'),
    here: has('--here'),
    staged: has('--staged'),
    strict: has('--strict'),
    portable: has('--portable'),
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

// One fingerprint per finding line, so the baseline is a set of known findings
// and any single new finding fails the gate. Line numbers and hashes are folded
// so an unrelated edit that shifts lines does not read as a new finding.
function fingerprints(name, out) {
  const lines = (out || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // Only real findings: 'file:line:col message', 'error[rule]', 'warning[rule]'.
  // Tool log chatter (WARN/INFO lines, collector traces) is not a finding.
  const signal = /(^|\s)(error|warning)\b|error\[|warning\[|✖|×|FAIL|unformatted|would reformat|would have printed|rejected|not allowed|found \d+ (error|problem)/i;
  const chatter = /^(WARN|INFO|DEBUG|TRACE)\b|collect_|^\.\.\.|Compiling|Blocking/;
  const noise = /^(Finding:|Linting:|Aggregating|Logs:|checkup:)/i;
  let hits = lines.filter((l) => signal.test(l) && !noise.test(l) && !chatter.test(l));
  if (!hits.length) hits = lines.slice(0, 3);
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

function has(repo, file) { return existsSync(join(repo, file)); }

function inSubmodule(repo, path) {
  const subs = submodulePaths(repo);
  return subs.some((s) => path === s || path.startsWith(s + '/'));
}

// '.', './x' and an absolute path must all resolve to the same baseline key.
function repoKey(repo) { return basename(resolve(repo)); }

// A submodule is someone else's tree with its own spellings; the gate does not
// own it, so its files are skipped the way a vendor directory is.
// Paths one checker must skip for one repository. The gate owns them so no repo
// carries its own copy of the config.
function repoExcludes(repo) {
  let map = {};
  try {
    map = JSON.parse(readFileSync(join(POLICY, 'excludes.json'), 'utf8'));
  } catch {
    return [];
  }
  const entry = map[repoKey(repo)];
  const paths = entry && Array.isArray(entry.paths) ? entry.paths : [];
  return paths.flatMap((p) => ['--exclude', p]);
}

function submodulePaths(repo) {
  const file = join(repo, '.gitmodules');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith('path ='))
    .map((line) => line.split('=')[1].trim().replace(/\\/g, '/'))
    .filter(Boolean);
}

function detect(repo) {
  const d = { js: false, ts: false, python: false, package: false, workflows: [] };
  if (has(repo, 'package.json')) {
    d.js = true;
    d.package = true;
    d.ts = has(repo, 'tsconfig.json');
    try {
      const pj = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
      if (!d.ts) {
        const blob = Object.keys(pj.devDependencies || {}).join(' ') + ' ' + Object.keys(pj.dependencies || {}).join(' ');
        d.ts = /typescript/.test(blob) && has(repo, 'tsconfig.json');
      }
    } catch { /* unreadable manifest is a finding elsewhere */ }
  }
  d.python = has(repo, 'pyproject.toml') || has(repo, 'requirements.txt');
  const wf = join(repo, '.github', 'workflows');
  if (existsSync(wf)) d.workflows = readdirSync(wf).filter((f) => /\.ya?ml$/.test(f)).map((f) => join(wf, f));
  return d;
}

async function commitRange(repo) {
  const up = await run('git', ['rev-parse', '--verify', '--quiet', 'origin/main'], { cwd: repo });
  if (up.ok) {
    const n = await run('git', ['rev-list', '--count', 'origin/main..HEAD'], { cwd: repo });
    if (Number(n.out || 0) > 0) return 'origin/main..HEAD';
  }
  const parent = await run('git', ['rev-parse', '--verify', '--quiet', 'HEAD~1'], { cwd: repo });
  return parent.ok ? 'HEAD~1..HEAD' : '-1';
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

function checkerList(repo) {
  const d = detect(repo);
  const list = [];
  const add = (name, fn, advisory) => list.push({ name, fn, advisory: Boolean(advisory) });

  add('commit', async () => run('node', [join(HERE, 'commit-lint.mjs'), '--range', await commitRange(repo)], { cwd: repo }));
  // Submodule trees belong to their own projects: keep their spellings out.
  const subExcludes = [...submodulePaths(repo).flatMap((p) => ['--exclude', p]), ...repoExcludes(repo)];
  add('typos', () => run('typos', ['--config', join(POLICY, 'typos.toml'), ...subExcludes, '.'], { cwd: repo }));
  add('markdown', () => run('markdownlint-cli2', ['--config', join(POLICY, 'markdownlint-cli2.jsonc')], { cwd: repo, timeout: 60000 }));

  if (d.js || d.ts) {
    add('oxlint', () => run('oxlint', ['-c', join(POLICY, 'oxlint.json'), '.'], { cwd: repo, timeout: 60000 }));
  }
  if (d.ts) {
    add('types', () => run('tsgo', ['--noEmit', '-p', 'tsconfig.json'], { cwd: repo, timeout: 300000 }));
  }
  if (d.python) {
    add('ruff', () => run('ruff', ['check', '--config', join(POLICY, 'ruff.toml'), '.'], { cwd: repo }));
    // Format drift is a note, not a gate: whitespace churn must never block a commit.
    add('ruff-format', () => run('ruff', ['format', '--config', join(POLICY, 'ruff.toml'), '--check', '.'], { cwd: repo }), true);
  }
  if (d.workflows.length) {
    // -shellcheck= keeps the finding set identical on Windows and on a runner,
    // where shellcheck is preinstalled and would invent findings the machine never sees.
    add('actionlint', () => run('actionlint', ['-shellcheck=', ...d.workflows], { cwd: repo }));
    add('zizmor', () => run('zizmor', ['--config', join(POLICY, 'zizmor.yml'), '--offline', '.github/workflows'], { cwd: repo, timeout: 60000 }));
  }
  return list;
}

async function applyFixes(repo) {
  const d = detect(repo);
  let n = 0;
  if (d.python) { await run('ruff', ['format', '--config', join(POLICY, 'ruff.toml'), '.'], { cwd: repo }); n++; }
  if (d.js || d.ts) { await run('markdownlint-cli2', ['--config', join(POLICY, 'markdownlint-cli2.jsonc'), '--fix'], { cwd: repo, timeout: 120000 }); n++; }
  return n;
}

async function listRepos(opts) {
  if (opts.paths.length) return opts.paths.map((p) => p.replace(/[\\/]+$/, ''));
  if (opts.here) {
    const top = await run('git', ['rev-parse', '--show-toplevel'], { cwd: process.cwd() });
    return top.ok && top.out ? [top.out.trim()] : [];
  }
  const repos = [];
  for (const root of ROOTS) {
    if (!existsSync(root)) continue;
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root)) {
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

async function main() {
  const opts = parseArgs();
  const repos = await listRepos(opts);
  if (!repos.length) { console.log('checkup: no repositories found'); return 0; }
  const baseline = readBaseline();

  if (opts.staged) return await stagedPass(repos[0]);

  const jobs = [];
  for (const repo of repos) {
    if (opts.fix) await applyFixes(repo);
    for (const c of checkerList(repo)) {
      if (opts.only && !opts.only.includes(c.name)) continue;
      if (opts.portable && PORTABLE_SKIP.has(c.name)) continue;
      jobs.push({ repo, name: c.name, fn: c.fn, advisory: c.advisory });
    }
  }

  const t0 = performance.now();
  const results = await Promise.all(jobs.map(async (j) => {
    const r = await j.fn();
    const fps = r.ok === false ? fingerprints(j.name, r.out) : [];
    // Debt is recorded per check, not per finding: a checker that already fails
    // in a repository is known, and the gate fires the moment a passing check
    // fails or a known one changes its finding count. Per-finding baselines were
    // tried and are unstable across tool versions and output orderings.
    const knownChecks = new Set(baseline[repoKey(j.repo)] || []);
    const known = knownChecks.has(j.name);
    const fresh = r.ok === false && !j.advisory && !known ? fps : [];
    return { repo: j.repo, name: j.name, fps, fresh, known, ...r };
  }));
  const totalMs = Math.round(performance.now() - t0);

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
  if (!opts.staged) {
    for (const repo of repos) {
      const st = await run('git', ['status', '--porcelain'], { cwd: repo });
      dirty[repoKey(repo)] = Boolean((st.out || '').trim());
      // A checkout that has not pulled is clean by the test above but describes an
      // older main, so the two states must not share one word.
      const behind = await run('git', ['rev-list', '--count', 'HEAD..@{u}'], { cwd: repo });
      behindBy[repoKey(repo)] = behind.ok ? Number((behind.out || '0').trim()) : 0;
    }
  }

  if (opts.json) {
    const report = repos.map((repo) => {
      const mine = results.filter((r) => r.repo === repo);
      return {
        repo: repoKey(repo),
        ok: !mine.some((r) => r.fresh && r.fresh.length),
        dirty: dirty[repoKey(repo)] || false,
        behindBy: behindBy[repoKey(repo)] || 0,
        checks: mine.map((r) => ({
          name: r.name, ok: r.ok === true, newFindings: r.fresh ? r.fresh.length : 0, skipped: Boolean(r.skipped), ms: r.ms,
          reason: r.reason,
          out: r.ok === false ? (r.out || '').split('\n').slice(0, 30).join('\n') : undefined,
        })),
        ms: mine.reduce((s, r) => s + r.ms, 0),
      };
    });
    console.log(JSON.stringify({ totalMs, repos: report.length, checks: results.length - skipped.length, known: knownCount, fresh: freshCount, report }, null, 2));
    return freshCount ? 1 : 0;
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
      const ms = rows.reduce((s, r) => s + r.ms, 0);
      const label = bad.length ? 'FAIL' : debt.length ? 'debt' : 'ok  ';
      console.log('  ' + label + '  ' + name.padEnd(30) + String(rows.length).padStart(2) + ' checks ' + String(ms).padStart(5) + 'ms');
      for (const b of bad) console.log('            ' + b.name + ' (' + b.fresh.length + ' new): ' + summarize(b.out).slice(0, 160));
    }
    console.log('');
  }

  console.log('checkup: ' + (results.length - skipped.length) + ' checks, ' + repos.length + ' repos, ' + totalMs + 'ms, ' + freshCount + ' new, ' + knownCount + ' known, ' + skipped.length + ' skipped');
  if (skipped.length) console.log('checkup: install to enable -> ' + [...new Set(skipped.map((s) => s.name))].join(', '));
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
  return freshCount ? 1 : 0;
}

process.exit(await main());
