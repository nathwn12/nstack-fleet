#!/usr/bin/env node
// Automated coverage for hooks/pre-push's managed-repository rule. The hook
// must gate only a managed tree: a repo we merely contribute to keeps its own
// history. Every case drives the real hook with sh inside a throwaway repo, so
// a regression fails here before it fails on a real push.
//
//   node test/pre-push.test.mjs

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { execFileSync } from 'node:child_process';

const HERE = import.meta.dirname;
const FLEET = join(HERE, '..');
const HOOK = join(FLEET, 'hooks', 'pre-push');
let failures = 0;
let passed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ok    ' + name);
  } catch (err) {
    failures += 1;
    console.log('  FAIL  ' + name + ' — ' + String(err.message).split('\n')[0]);
  }
}

// A missing shell or git is not a gate regression: print why and bow out.
function usable(cmd, args) {
  try { execFileSync(cmd, args, { stdio: 'pipe' }); return true; } catch { return false; }
}
const hasSh = usable('sh', ['-c', ':']);
const hasGit = usable('git', ['--version']);
if (!hasSh || !hasGit) {
  const missing = [!hasSh && 'sh', !hasGit && 'git'].filter(Boolean);
  console.log('pre-push: skipped — ' + missing.join(' and ') + ' unavailable');
  process.exit(0);
}

const env = {
  ...process.env,
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '',
};

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
}

function hook(cwd, overrides = {}) {
  const settings = { ...env, NSTACK_HOOKS: '1', ...overrides };
  try {
    const out = execFileSync('sh', [HOOK], {
      cwd, env: settings, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 8 * 1024 * 1024,
    });
    return { status: 0, out };
  } catch (err) {
    return { status: err.status, out: String(err.stdout || '') };
  }
}

function fixture(rootDir, name, files) {
  const dir = join(rootDir, name);
  mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) writeFileSync(join(dir, rel), body, 'utf8');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m',
    'feat(test): add the pre-push fixture');
  return dir;
}

// The hook normalises git's toplevel (\\ -> /, /X/ -> X:/); git reports C:/...
// here, so reuse that spelling for the roots override instead of guessing at
// MSYS paths. A single root is separator-agnostic: the hook splits on '|'.
function rootsOf(repo) {
  return git(repo, 'rev-parse', '--show-toplevel').trim().replace(/\\/g, '/').replace(/\/[^/]+$/, '');
}

const typo = 'sent' + 'ance'; // split so this test file passes its own typos check
const badProse = '# Fixture\n\nThis ' + typo + ' carries a misspelling.\n';
const goodProse = '# Fixture\n\nA clean paragraph with no findings.\n';

const root = mkdtempSync(join(tmpdir(), 'fleet-pre-push-test-'));
try {
  console.log('pre-push managed-repository rule');

  const home = join(root, 'fleet-home');
  mkdirSync(home, { recursive: true });
  cpSync(join(FLEET, 'bin'), join(home, 'bin'), { recursive: true });
  cpSync(join(FLEET, 'policy'), join(home, 'policy'), { recursive: true });
  // Empty debt map: a finding in a fixture is always fresh, never known.
  writeFileSync(join(home, 'baseline.json'), '{}\n', 'utf8');
  const baseline = join(root, 'managed-baseline.json');
  writeFileSync(baseline, '{}\n', 'utf8');
  const common = { NSTACK_FLEET_HOME: home, NSTACK_FLEET_BASELINE: baseline };

  const outside = fixture(root, 'outside-misspelled', { 'README.md': badProse });
  const outsideName = basename(outside);
  const unmanagedLine = 'fleet gate: not a managed repository (' + outsideName + '); push not gated';

  check('an out-of-root repo with an empty baseline is not gated', () => {
    const r = hook(outside, common);
    if (r.status !== 0) throw new Error('exit was ' + r.status + ', wanted 0');
    if (!r.out.includes(unmanagedLine)) throw new Error('missing exact message: ' + JSON.stringify(r.out));
    if (r.out.includes('checkup:')) throw new Error('the gate ran on an unmanaged repo');
  });

  check('naming that repo in the baseline turns the gate on', () => {
    writeFileSync(baseline, JSON.stringify({ [outsideName]: [] }, null, 2) + '\n', 'utf8');
    const r = hook(outside, common);
    writeFileSync(baseline, '{}\n', 'utf8');
    if (r.status !== 1) throw new Error('exit was ' + r.status + ', wanted 1');
    if (r.out.includes('push not gated')) throw new Error('gate claimed not gated: ' + r.out);
    if (!r.out.includes('checkup:')) throw new Error('the gate did not run: ' + r.out);
  });

  const rooted = fixture(join(root, 'roots'), 'managed-by-root', { 'README.md': badProse });
  const rootedEnv = { ...common, NSTACK_FLEET_ROOTS: rootsOf(rooted) };

  check('a repo under NSTACK_FLEET_ROOTS is gated', () => {
    const r = hook(rooted, rootedEnv);
    if (r.status !== 1) throw new Error('exit was ' + r.status + ', wanted 1');
    if (r.out.includes('push not gated')) throw new Error('gate claimed not gated: ' + r.out);
    if (!r.out.includes('checkup:')) throw new Error('the gate did not run: ' + r.out);
  });

  const marked = fixture(root, 'managed-by-marker', {
    '.fleet.json': JSON.stringify({ name: 'managed-by-marker' }) + '\n',
    'README.md': badProse,
  });

  check('a .fleet.json marker gates a repo outside the roots', () => {
    const r = hook(marked, common);
    if (r.status !== 1) throw new Error('exit was ' + r.status + ', wanted 1');
    if (r.out.includes('push not gated')) throw new Error('gate claimed not gated: ' + r.out);
    if (!r.out.includes('checkup:')) throw new Error('the gate did not run: ' + r.out);
  });

  const cleanRepo = fixture(join(root, 'roots'), 'clean-managed', { 'README.md': goodProse });

  check('a clean managed repo passes without a not-gated line', () => {
    const r = hook(cleanRepo, rootedEnv);
    if (r.status !== 0) throw new Error('exit was ' + r.status + ', wanted 0: ' + r.out.slice(-500));
    if (r.out.includes('push not gated')) throw new Error('gate claimed not gated: ' + r.out);
    if (!r.out.includes('checkup:')) throw new Error('the gate did not run: ' + r.out);
  });

  check('NSTACK_HOOKS=0 bypasses a managed repo that would fail', () => {
    const r = hook(rooted, { ...rootedEnv, NSTACK_HOOKS: '0' });
    if (r.status !== 0) throw new Error('exit was ' + r.status + ', wanted 0');
    if (r.out.includes('push not gated')) throw new Error('bypass printed a not-gated line: ' + r.out);
    if (r.out.includes('checkup:')) throw new Error('bypass still ran the gate: ' + r.out);
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
