#!/usr/bin/env node
// Generated reports are gitignored; the markdown gate must discover files the
// way git does. The control fixture is the guard: "skip everything" would pass
// the first case too. node test/markdown-gitignore.test.mjs

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const HERE = import.meta.dirname;
const CHECKUP = join(HERE, '..', 'bin', 'checkup.mjs');
const POLICY = join(HERE, '..', 'policy', 'markdownlint-cli2.jsonc');
const VIOLATION = '# Title\n\nNo trailing newline';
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

// A finding exits 1; read stdout off the failure rather than letting
// execFileSync throw before the JSON report can be parsed.
function nodeReporting(args, options) {
  try {
    return node(args, options);
  } catch (err) {
    return String(err.stdout || '');
  }
}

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

function initRepo(dir, message, forced = []) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  if (forced.length) git(dir, 'add', '-f', ...forced);
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', message);
}

const root = mkdtempSync(join(tmpdir(), 'fleet-markdown-ignore-'));
try {
  // dist/ is already in the static ignores; .nstack/reports/ is not, so it
  // proves the gitignore option is load-bearing, not masked by the ignores list.
  const ignored = fixture(root, 'ignored', {
    '.gitignore': '# generated output\ndist/\n.nstack/reports/\n',
    'README.md': '# Fixture\n\nA clean paragraph.\n',
    'dist/notes.md': VIOLATION,
    '.nstack/reports/notes.md': VIOLATION,
  });
  initRepo(ignored, 'feat(test): add the ignored fixture', ['dist/notes.md', '.nstack/reports/notes.md']);

  const control = fixture(root, 'control', {
    'README.md': '# Fixture\n\nA clean paragraph.\n',
    'notes.md': VIOLATION,
  });
  initRepo(control, 'feat(test): add the control fixture');

  const markdownCheck = (repo) => {
    const out = nodeReporting([CHECKUP, repo, '--json', '--only', 'markdown']);
    const report = JSON.parse(out);
    return { out, report, result: report.report[0].checks.find((c) => c.name === 'markdown') };
  };

  check('tracked-but-ignored dist/notes.md is not linted by checkup', () => {
    const { result, report } = markdownCheck(ignored);
    if (!result || result.ok === false) throw new Error('markdown failed on an ignored dist file');
    if (report.fresh !== 0) throw new Error('expected 0 fresh findings, got ' + report.fresh);
  });

  check('tracked-but-ignored .nstack/reports/notes.md is not linted by checkup', () => {
    const { result, report } = markdownCheck(ignored);
    if (!result || result.ok === false) throw new Error('markdown failed on an ignored generated report');
    if (report.fresh !== 0) throw new Error('expected 0 fresh findings, got ' + report.fresh);
  });

  check('the same report fails without the gitignore option', () => {
    const raw = readFileSync(POLICY, 'utf8');
    const off = join(root, 'without-gitignore.jsonc');
    writeFileSync(off, raw.replace('"gitignore": true', '"gitignore": false'), 'utf8');
    let out = '';
    let failed = false;
    try {
      out = execFileSync('markdownlint-cli2', ['--config', off, '--show-found'], { cwd: ignored, encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      failed = true;
      out = String(err.stdout || '') + String(err.stderr || '');
    }
    if (!failed) throw new Error('report passed even with gitignore disabled');
    if (!/\.nstack\/reports\/notes\.md/.test(out) || !/MD047/.test(out)) {
      throw new Error('expected MD047 in .nstack/reports/notes.md, got: ' + out.split('\n').slice(0, 4).join(' | '));
    }
  });

  check('a tracked, non-ignored notes.md with the same violation still fails', () => {
    const { out, result, report } = markdownCheck(control);
    if (!result || result.ok !== false) throw new Error('markdown passed a tracked, non-ignored violation');
    if (!/notes\.md/.test(out) || !/MD047/.test(out)) {
      throw new Error('expected MD047 in notes.md, got: ' + out.split('\n').slice(0, 4).join(' | '));
    }
    if (report.fresh < 1) throw new Error('fresh was ' + report.fresh);
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
