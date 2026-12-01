#!/usr/bin/env node

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const HERE = import.meta.dirname;
const FLEET = join(HERE, '..');
const HOOK = join(FLEET, 'hooks', 'commit-msg');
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

function usable(cmd, args) {
  try { execFileSync(cmd, args, { stdio: 'pipe' }); return true; } catch { return false; }
}
const hasSh = usable('sh', ['-c', ':']);
const hasGit = usable('git', ['--version']);
if (!hasSh || !hasGit) {
  const missing = [!hasSh && 'sh', !hasGit && 'git'].filter(Boolean);
  console.log('commit-msg: skipped — ' + missing.join(' and ') + ' unavailable');
  process.exit(0);
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
}

const root = mkdtempSync(join(tmpdir(), 'fleet-commit-msg-test-'));
try {
  // Hooks run with NSTACK_HOOKS unset, so the hook resolves its gate at the
  // default HOME path. Copy bin there so a feature-branch commit still lints.
  const home = join(root, 'home');
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  cpSync(join(FLEET, 'bin'), join(home, '.config', 'opencode', 'fleet', 'bin'), { recursive: true });
  const baseEnv = { ...process.env };
  delete baseEnv.NSTACK_HOOKS;
  delete baseEnv.NSTACK_FLEET_HOME;
  const env = {
    ...baseEnv,
    HOME: home,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '',
  };

  function hook(cwd, message, overrides = {}) {
    const file = join(cwd, 'COMMIT_MSG');
    writeFileSync(file, message + '\n', 'utf8');
    try {
      const out = execFileSync('sh', [HOOK, file], {
        cwd, env: { ...env, ...overrides }, encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024,
      });
      return { status: 0, out };
    } catch (err) {
      return { status: err.status, out: String(err.stdout || '') + String(err.stderr || '') };
    }
  }

  function repo(name, branch) {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', branch);
    writeFileSync(join(dir, 'README.md'), '# Fixture\n\nA clean paragraph.\n', 'utf8');
    git(dir, 'add', '-A');
    git(dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m',
      'feat(test): add the commit-msg fixture');
    return dir;
  }

  console.log('commit-msg direct-commit rule');

  for (const branch of ['main', 'master']) {
    check('refuses a direct commit on ' + branch, () => {
      const r = hook(repo('on-' + branch, branch), 'feat(test): add a thing');
      if (r.status !== 1) throw new Error('exit was ' + r.status + ', wanted 1: ' + r.out);
      if (r.out.split(/\r?\n/).filter(Boolean).length !== 1) throw new Error('wanted one line, got: ' + JSON.stringify(r.out));
      if (!r.out.includes('git checkout -b')) throw new Error('missing branch-first hint: ' + JSON.stringify(r.out));
    });
  }

  check('a message on a feature branch still goes through the gate', () => {
    const r = hook(repo('on-feature', 'chore/no-main-commit'), 'feat(test): add a thing');
    if (r.status !== 0) throw new Error('exit was ' + r.status + ', wanted 0: ' + r.out);
  });

  check('a bad message on a feature branch still fails lint', () => {
    const r = hook(repo('bad-message', 'chore/no-main-commit'), 'fixed stuff');
    if (r.status !== 1) throw new Error('exit was ' + r.status + ', wanted 1');
  });

  check('NSTACK_HOOKS=0 still switches hooks off on main', () => {
    const r = hook(repo('bypassed', 'main'), 'feat(test): add a thing', { NSTACK_HOOKS: '0' });
    if (r.status !== 0) throw new Error('exit was ' + r.status + ', wanted 0: ' + r.out);
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
