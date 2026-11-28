#!/usr/bin/env node
// Self-test for release-audit. Every fixture is a throwaway git repo, so a
// pin regression fails here before it fails in a release. See GAPS.md entry 7.
//
//   node test/release.test.mjs

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const HERE = import.meta.dirname;
const BIN = join(HERE, '..', 'bin', 'release-audit.mjs');
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
let failures = 0;
let passed = 0;

function check(name, fn) {
  try {
    const detail = fn();
    passed += 1;
    console.log('  ok    ' + name + (detail ? ' - ' + detail : ''));
  } catch (err) {
    failures += 1;
    console.log('  FAIL  ' + name + ' - ' + String(err.message).split('\n')[0]);
  }
}

// Git calls disable the machine-level hook path: this test is not a hook run.
function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
}

function workflow(uses) {
  return 'name: test\non: push\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ' + uses + '\n';
}

function commit(dir, message) {
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', message);
}

function fixture(root, name, baseUses, headUses, headMessage, opts = {}) {
  const dir = join(root, name);
  const wf = join(dir, '.github', 'workflows', 'checkup.yml');
  mkdirSync(join(wf, '..'), { recursive: true });
  writeFileSync(wf, workflow(baseUses), 'utf8');
  git(dir, 'init', '-q', '-b', 'main');
  commit(dir, 'chore: base');
  if (opts.origin !== false) git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  if (opts.tag) git(dir, 'tag', opts.tag);
  if (headUses !== null) {
    writeFileSync(wf, workflow(headUses), 'utf8');
    commit(dir, headMessage);
  }
  return dir;
}

function audit(dir, extraArgs = []) {
  try {
    return {
      status: 0,
      out: execFileSync('node', [BIN, dir, '--json', ...extraArgs], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    };
  } catch (err) {
    return { status: err.status, out: String(err.stdout || '') };
  }
}

function run(dir, extraArgs) {
  const r = audit(dir, extraArgs);
  return { status: r.status, findings: JSON.parse(r.out).findings };
}

const root = mkdtempSync(join(tmpdir(), 'fleet-release-test-'));
try {
  console.log('release-audit');

  check('a silent pin change is an error naming both shorts', () => {
    const dir = fixture(root, 'revert', 'actions/checkout@' + SHA_A, 'actions/checkout@' + SHA_B, 'chore: replay lint commit');
    const r = run(dir);
    if (r.status !== 1) throw new Error('exit ' + r.status + ', expected 1');
    const f = r.findings.find((x) => x.level === 'error' && x.message.includes('pin differs from base'));
    if (!f) throw new Error('no pin-diff error: ' + JSON.stringify(r.findings));
    for (const s of ['aaaaaaa', 'bbbbbbb']) if (!f.message.includes(s)) throw new Error('missing short ' + s + ': ' + f.message);
    return f.message;
  });

  check('a commit naming the action downgrades the change to a note', () => {
    const dir = fixture(root, 'bump', 'actions/checkout@' + SHA_A, 'actions/checkout@' + SHA_B, 'chore(deps): bump actions/checkout from old to new');
    const r = run(dir);
    if (r.status !== 0) throw new Error('exit ' + r.status + ', expected 0');
    if (!r.findings.some((x) => x.level === 'note' && x.message === 'intentional: actions/checkout')) {
      throw new Error('no intentional note: ' + JSON.stringify(r.findings));
    }
    if (r.findings.some((x) => x.level === 'error' && x.message.includes('pin differs'))) {
      throw new Error('pin change still reported as an error');
    }
  });

  check('an unchanged pin produces no pin finding', () => {
    const dir = fixture(root, 'unchanged', 'actions/checkout@' + SHA_A, null, '');
    const r = run(dir);
    if (r.status !== 0) throw new Error('exit ' + r.status + ', expected 0');
    if (r.findings.some((x) => x.check === 'pins')) throw new Error('unexpected finding: ' + JSON.stringify(r.findings));
  });

  check('a tag ref is an error naming the workflow line', () => {
    const dir = fixture(root, 'tagref', 'actions/checkout@' + SHA_A, 'actions/checkout@v4', 'chore: switch to v4');
    const r = run(dir);
    if (r.status !== 1) throw new Error('exit ' + r.status + ', expected 1');
    const f = r.findings.find((x) => x.level === 'error' && x.message.includes('not SHA-pinned'));
    if (!f) throw new Error('no SHA-pin error: ' + JSON.stringify(r.findings));
    if (!/\.github\/workflows\/checkup\.yml:\d+ uses/.test(f.message)) {
      throw new Error('no line number in: ' + f.message);
    }
    return f.message;
  });

  check('a same-owner reusable workflow on main is allowed', () => {
    const uses = 'nathwn12/nstack-fleet/.github/workflows/checkup.yml@main';
    const dir = fixture(root, 'reusable', uses, null, '');
    const r = run(dir);
    if (r.status !== 0) throw new Error('exit ' + r.status + ', expected 0');
    if (r.findings.some((x) => x.check === 'pins')) throw new Error('reusable workflow flagged: ' + JSON.stringify(r.findings));
  });

  check('no origin/main degrades to a note with exit 0', () => {
    const dir = fixture(root, 'nobase', 'actions/checkout@' + SHA_A, null, '', { origin: false });
    const r = run(dir);
    if (r.status !== 0) throw new Error('exit ' + r.status + ', expected 0');
    if (!r.findings.some((x) => x.level === 'note' && x.message === 'no base ref; pin comparison skipped')) {
      throw new Error('no base-ref note: ' + JSON.stringify(r.findings));
    }
  });

  check('--base names the comparison ref without becoming the repo', () => {
    const dir = fixture(root, 'override', 'actions/checkout@' + SHA_A, 'actions/checkout@' + SHA_B, 'chore: replay lint commit', { origin: false, tag: 'release-base' });
    const r = run(dir, ['--base', 'release-base']);
    if (r.status !== 1) throw new Error('exit ' + r.status + ', expected 1');
    if (!r.findings.some((x) => x.level === 'error' && x.message.includes('pin differs from base'))) {
      throw new Error('no pin diff against the named ref: ' + JSON.stringify(r.findings));
    }
  });

  check('an action moved to a new file is not a revert', () => {
    const dir = fixture(root, 'moved', 'actions/checkout@' + SHA_A, null, '');
    const other = join(dir, '.github', 'workflows', 'docs.yml');
    writeFileSync(join(dir, '.github', 'workflows', 'checkup.yml'), workflow('actions/setup-node@' + SHA_A), 'utf8');
    writeFileSync(other, workflow('actions/checkout@' + SHA_B), 'utf8');
    commit(dir, 'chore: move checkout to its own workflow');
    const r = run(dir);
    if (r.status !== 0) throw new Error('exit ' + r.status + ', expected 0');
    if (r.findings.some((x) => x.check === 'pins')) throw new Error('move reported as a revert: ' + JSON.stringify(r.findings));
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
