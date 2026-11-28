#!/usr/bin/env node
// Regression test for literal $NAME values in workflow env: mappings.
// Fixtures are throwaway git repos; git calls disable the global hook path.
//
//   node test/actionlint-env.test.mjs

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const HERE = import.meta.dirname;
const FLEET = join(HERE, '..');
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

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
}

const root = mkdtempSync(join(tmpdir(), 'fleet-actionlint-env-'));
try {
  const repo = join(root, 'env-fixture');
  mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  const workflow = (name, extra) => {
    writeFileSync(join(repo, '.github', 'workflows', name + '.yml'),
      'name: ' + name + '\non: push\n' + extra
      + 'jobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n', 'utf8');
  };

  workflow('flow', 'env: { BASE_REF: $BASE_REF }\n');
  workflow('expression', 'env:\n  BASE_REF: \x24{{ github.base_ref }}\n');
  workflow('runinline', '');
  writeFileSync(join(repo, '.github', 'workflows', 'runinline.yml'),
    'name: runinline\non: push\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "$BASE_REF"\n', 'utf8');
  writeFileSync(join(repo, '.github', 'workflows', 'runblock.yml'),
    'name: runblock\non: push\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          KEY: $VALUE\n          echo "$VALUE"\n', 'utf8');
  writeFileSync(join(repo, '.github', 'workflows', 'template.yml'),
    'name: template\non: push\nenv:\n  A: prefix-$NAME\n  B: $NAME-suffix\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n', 'utf8');
  writeFileSync(join(repo, '.github', 'workflows', 'stepenv.yml'),
    'name: stepenv\non: push\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - name: probe\n        env:\n          TOKEN: $SECRET\n        run: echo ok\n', 'utf8');
  git(repo, 'add', '-A');

  let stdout = '';
  try {
    stdout = execFileSync('node', [join(FLEET, 'bin', 'checkup.mjs'), repo, '--json', '--only', 'actionlint'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024,
    });
  } catch (err) {
    stdout = String(err.stdout || '');
  }
  const report = JSON.parse(stdout);
  const a = report.report[0].checks.find((c) => c.name === 'actionlint');
  if (!a) throw new Error('no actionlint check in report');
  const out = String(a.out || '');
  const findings = out.split(/\r?\n/).filter((l) => /env value \$/.test(l));

  check('a flow-style bare $NAME in env: fails with file:line', () => {
    if (!findings.some((l) => /^\.github\/workflows\/flow\.yml:\d+: env value \$BASE_REF is a literal/.test(l))) {
      throw new Error('missing flow finding: ' + JSON.stringify(findings));
    }
  });

  check('a step-level bare $NAME in env: fails with file:line', () => {
    if (!findings.some((l) => /^\.github\/workflows\/stepenv\.yml:\d+: env value \$SECRET is a literal/.test(l))) {
      throw new Error('missing step finding: ' + JSON.stringify(findings));
    }
  });

  check('expressions, run blocks and template strings stay silent', () => {
    if (findings.length !== 2) throw new Error('false positives: ' + JSON.stringify(findings));
  });

  check('the findings are counted in the JSON payload', () => {
    if (a.count < 2) throw new Error('count was ' + a.count);
    if (!a.cmd.includes('actionlint')) throw new Error('cmd was ' + a.cmd);
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
