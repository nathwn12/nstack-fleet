#!/usr/bin/env node
// Self-test for the gate. Every fixture is built in a temp directory, so a
// regression fails here before it fails in a repository. See GAPS.md entry 1:
// until this file existed, every defect was found by production going red.
//
//   node test/run.mjs

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { execFileSync } from 'node:child_process';

const HERE = import.meta.dirname;
const BIN = join(HERE, '..', 'bin');
let failures = 0;
let passed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ok    ' + name);
  } catch (err) {
    failures += 1;
    console.log('  FAIL  ' + name);
    console.log('        ' + String(err.message).split('\n').slice(0, 4).join('\n        '));
  }
}

function node(args, options) {
  return execFileSync('node', args, { encoding: 'utf8', stdio: 'pipe', ...options });
}

// Every git call disables the global hooks: this test must not depend on, or
// trigger, the machine-level hook path it is testing.
function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
}

function fixture(root, name, files) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body, 'utf8');
  }
  return dir;
}

function initRepo(dir, message) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', message);
}

function commitLint(...args) {
  return node([join(BIN, 'commit-lint.mjs'), ...args]);
}

const root = mkdtempSync(join(tmpdir(), 'fleet-test-'));
try {
  console.log('commit-lint');

  check('accepts a conventional header', () => {
    commitLint('--subject', 'fix(release): stop the double build on a cold cache');
  });

  check('rejects first person narration', () => {
    let rejected = false;
    try {
      commitLint('--subject', 'fix(release): I fixed the double build');
    } catch (err) {
      rejected = true;
      if (err.status !== 1) throw new Error('expected exit 1, got ' + err.status);
    }
    if (!rejected) throw new Error('accepted a narrated subject');
  });

  check('rejects an over-long header', () => {
    let rejected = false;
    try {
      commitLint('--subject', 'fix(release): ' + 'x'.repeat(90));
    } catch (err) {
      rejected = true;
    }
    if (!rejected) throw new Error('accepted a 100 character header');
  });

  // The defect that blocked puppet #66: GitHub writes this ref itself.
  // A squash merge appends the PR number; that suffix must not fail the gate.
  check('accepts a squash-merged subject with its PR number', () => {
    commitLint('--subject', 'fix(ci): give the workflow the permissions it needs and nothing more (#19)');
  });

  check('accepts the synthetic PR merge ref', () => {
    commitLint('--subject', 'Merge 16af1d54c0ffee11 into 23d3c857ab12cd34');
  });

  console.log('checkup');

  const clean = fixture(root, 'clean', {
    'README.md': '# Fixture\n\nA clean paragraph with no findings.\n',
  });
  initRepo(clean, 'feat(test): add the clean fixture');

  const dirty = fixture(root, 'dirty', {
    'README.md': '# Fixture\n\nThis ' + 'sent' + 'ance' + ' carries a misspelling.\n',
  });
  initRepo(dirty, 'feat(test): add the dirty fixture');

  check('a clean fixture reports no new findings', () => {
    const out = node([join(BIN, 'checkup.mjs'), clean, '--json']);
    const report = JSON.parse(out);
    if (report.fresh !== 0) {
      const bad = report.report[0].checks.filter((c) => !c.ok).map((c) => c.name);
      throw new Error('expected 0 fresh, got ' + report.fresh + ' (' + bad.join(', ') + ')');
    }
  });

  check('a misspelling is a new finding and fails the run', () => {
    let failed = false;
    let out = '';
    try {
      out = node([join(BIN, 'checkup.mjs'), dirty, '--json']);
    } catch (err) {
      failed = true;
      out = String(err.stdout || '');
    }
    if (!failed) throw new Error('exit 0 on a repository with a misspelling');
    const report = JSON.parse(out);
    const typos = report.report[0].checks.find((c) => c.name === 'typos');
    if (!typos || typos.ok !== false) throw new Error('typos did not fail: ' + JSON.stringify(typos));
    if (report.fresh < 1) throw new Error('fresh was ' + report.fresh);
  });

  // A cleaned repo loses its baseline entry, so "absent" must mean zero known
  // debt, not "exempt". This used to return 0 and pass silently.
  check('a repository with no baseline entry still fails', () => {
    let failed = false;
    try {
      node([join(BIN, 'checkup.mjs'), dirty], { stdio: 'pipe' });
    } catch (err) {
      failed = true;
      if (err.status !== 1) throw new Error('expected exit 1, got ' + err.status);
    }
    if (!failed) throw new Error('exit 0 on a repo with no baseline entry and a misspelling');
  });

  // The pre-commit path used to hand a staged PNG to typos as an explicit path,
  // which overrides typos' own exclusions and blocked a real commit on bytes.
  check('a staged binary is not read as prose', () => {
    const shot = fixture(root, 'staged-binary', {
      'README.md': '# Fixture\n\nA clean paragraph.\n',
      'shot.png': Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(' PNGPAYLOAD ', 'utf8'), Buffer.alloc(8)]),
    });
    git(shot, 'init', '-q', '-b', 'main');
    git(shot, 'add', '-A');
    const out = node([join(BIN, 'checkup.mjs'), '--here', '--staged'], { cwd: shot });
    if (!/staged|ok|0/.test(out) && out.length) throw new Error('unexpected output: ' + out);
  });

  check('a staged misspelling still blocks', () => {
    const prose = fixture(root, 'staged-prose', {
      'README.md': '# Fixture\n\nThis ' + 'sent' + 'ance' + ' is wrong.\n',
    });
    git(prose, 'init', '-q', '-b', 'main');
    git(prose, 'add', '-A');
    let failed = false;
    try {
      node([join(BIN, 'checkup.mjs'), '--here', '--staged'], { cwd: prose, stdio: 'pipe' });
    } catch (err) {
      failed = true;
      if (err.status !== 1) throw new Error('expected exit 1, got ' + err.status);
    }
    if (!failed) throw new Error('staged misspelling passed the pre-commit gate');
  });

  // A gate run describes the tree it read. oc-templates shipped a committed file
  // that never passed its own audit while every local run said green.
  check('an uncommitted change fails the clean check', () => {
    const drift = fixture(root, 'drift', {
      'README.md': '# Fixture\n\nA clean paragraph.\n',
    });
    initRepo(drift, 'feat(test): add the drift fixture');
    writeFileSync(join(drift, 'README.md'), '# Fixture\n\nA paragraph edited but not committed.\n', 'utf8');
    let failed = false;
    try {
      node([join(BIN, 'checkup.mjs'), drift, '--clean'], { stdio: 'pipe' });
    } catch (err) {
      failed = true;
      if (err.status !== 1) throw new Error('expected exit 1, got ' + err.status);
    }
    if (!failed) throw new Error('uncommitted changes passed --clean');
  });

  // The defect that made three CI runs red: '.' resolved to a key of '.'.
  // A fixture with findings exits 1, so read stdout off the failure rather than
  // letting execFileSync throw before the report is parsed.
  const nodeReporting = (args, options) => {
    try {
      return node(args, options);
    } catch (err) {
      return String(err.stdout || '');
    }
  };

  check('the baseline key is the same from every path form', () => {
    const viaDot = JSON.parse(nodeReporting([join(BIN, 'checkup.mjs'), '.', '--json'], { cwd: dirty }));
    const viaAbsolute = JSON.parse(nodeReporting([join(BIN, 'checkup.mjs'), dirty, '--json']));
    const a = viaDot.report[0].repo;
    const b = viaAbsolute.report[0].repo;
    if (a !== b) throw new Error("'.' gave " + a + ', the absolute path gave ' + b);
    if (a !== basename(dirty)) throw new Error('key was ' + a + ', expected ' + basename(dirty));
  });

  // A new checker can add its own test file without editing this runner. Every
  // git call the child makes inherits a disabled hook path, so this suite never
  // depends on the machine-level hook it is testing.
  console.log('test files');
  const fleet = join(HERE, '..');
  const env = {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '',
  };
  const files = readdirSync(HERE).filter((f) => f.endsWith('.test.mjs')).sort();
  for (const file of files) {
    check(file, () => {
      node([join(HERE, file)], { cwd: fleet, env });
    });
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
