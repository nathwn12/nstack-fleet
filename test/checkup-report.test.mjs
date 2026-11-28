#!/usr/bin/env node
// Report-honesty tests for the gate itself: a truncated preview must say how
// much was hidden and how to reproduce it, and a key with no repo must be
// named. Every fixture is throwaway and every git call disables global hooks.
//
//   node test/checkup-report.test.mjs

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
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

const env = {
  ...process.env,
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '',
};

function node(args, cwd) {
  return execFileSync('node', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env, maxBuffer: 8 * 1024 * 1024 });
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
}

function repo(root, name, remote) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  if (remote) git(dir, 'remote', 'add', 'origin', remote);
  return dir;
}

function gateJson(dir, ...args) {
  try {
    return JSON.parse(node([join(FLEET, 'bin', 'checkup.mjs'), dir, '--json', ...args], FLEET));
  } catch (err) {
    return JSON.parse(String(err.stdout || ''));
  }
}

function mirrorJson(bin, cwd, dir, ...args) {
  try {
    return JSON.parse(node([bin, dir, '--json', ...args], cwd));
  } catch (err) {
    return JSON.parse(String(err.stdout || ''));
  }
}

function gateText(dir, ...args) {
  try {
    return node([join(FLEET, 'bin', 'checkup.mjs'), dir, ...args], FLEET);
  } catch (err) {
    return String(err.stdout || '');
  }
}

const root = mkdtempSync(join(tmpdir(), 'fleet-report-test-'));
try {
  console.log('checkup report');

  const loud = repo(root, 'hundred-findings');
  let body = '';
  // Split the misspelling so this test file does not fail the gate's own typos check.
  const typo = 'sent' + 'ance';
  for (let i = 1; i <= 100; i += 1) body += 'This ' + typo + ' number ' + i + ' is wrong.\n';
  writeFileSync(join(loud, 'README.md'), body, 'utf8');
  git(loud, 'add', '-A');

  check('100 findings are counted and the preview is marked truncated', () => {
    const j = gateJson(loud, '--only', 'typos');
    const t = j.report[0].checks.find((c) => c.name === 'typos');
    if (!t) throw new Error('no typos check in report');
    if (t.count !== 100) throw new Error('count was ' + t.count + ', expected 100');
    if (t.truncated !== true) throw new Error('truncated was ' + t.truncated);
    if (!t.out.includes('... ' + (100 - 30) + ' more (run: ')) throw new Error('missing exact truncation marker: ' + t.out.slice(-200));
    if (!t.cmd || !t.cmd.includes('--config') || !t.cmd.includes('typos.toml')) throw new Error('cmd cannot reproduce: ' + t.cmd);
    if (!/^'?[A-Za-z]:[\\/]|^'\//.test(t.cmd)) throw new Error('cmd executable is not absolute: ' + t.cmd);
  });

  check('a repo without origin is keyed by basename and named as a note', () => {
    const j = gateJson(loud, '--only', 'typos');
    const r = j.report[0];
    if (r.noRemote !== true) throw new Error('noRemote was ' + r.noRemote);
    if (r.repoKey !== basename(loud)) throw new Error('repoKey was ' + r.repoKey);
    const out = gateText(loud, '--only', 'typos');
    if (!out.includes('no remote: keyed as ' + basename(loud))) throw new Error('no per-repo note: ' + out.slice(0, 400));
    if (!out.includes('1 repo keyed without a remote')) throw new Error('no summary note: ' + out.slice(-400));
  });

  check('a remote identity keys a renamed clone to its real repository', () => {
    const copy = repo(root, 'wt-hand-lint', 'git@github.com:nathwn12/hand.git');
    writeFileSync(join(copy, 'README.md'), '# Fixture\n\nClean prose.\n', 'utf8');
    git(copy, 'add', '-A');
    const j = gateJson(copy, '--only', 'typos');
    if (j.report[0].repoKey !== 'hand') throw new Error('repoKey was ' + j.report[0].repoKey);
    if (j.report[0].repoKeySource !== 'identity') throw new Error('source was ' + j.report[0].repoKeySource);
  });

  check('--help exits quickly, lists every flag and never scans a repo', () => {
    const bad = repo(root, 'help-must-not-scan');
    // Split the typo so this test file does not fail the gate's own typos check.
    writeFileSync(join(bad, 'README.md'), 'This ' + 'sent' + 'ance' + ' is wrong.\n', 'utf8');
    git(bad, 'add', '-A');
    const started = performance.now();
    const out = node([join(FLEET, 'bin', 'checkup.mjs'), '--help'], bad);
    if (performance.now() - started > 1000) throw new Error('help took longer than a second');
    for (const flag of [
      '--here', '--staged', '--slow', '--portable', '--only', '--json',
      '--baseline', '--quiet', '--fix', '--clean', '--changed', '--new-only',
      '--help', '-h', 'FLEET_SLOW',
    ]) {
      if (!out.includes(flag)) throw new Error('help omits ' + flag);
    }
    if (/^checkup:/m.test(out)) throw new Error('help printed a run line');
    if (out.includes('help-must-not-scan')) throw new Error('help scanned the fixture repo');
  });

  check('the fleet stamp names the sha, dirty state and detached HEAD', () => {
    const mirror = join(root, 'gate-stamp');
    mkdirSync(mirror, { recursive: true });
    cpSync(join(FLEET, 'bin'), join(mirror, 'bin'), { recursive: true });
    cpSync(join(FLEET, 'policy'), join(mirror, 'policy'), { recursive: true });
    cpSync(join(FLEET, 'baseline.json'), join(mirror, 'baseline.json'));
    git(mirror, 'init', '-q', '-b', 'main');
    git(mirror, 'add', '-A');
    git(mirror, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'chore: fixture gate');
    const sha = git(mirror, 'rev-parse', '--short', 'HEAD').trim();
    const clean = mirrorJson(join(mirror, 'bin', 'checkup.mjs'), mirror, loud, '--only', 'typos');
    if (clean.fleetSha !== sha) throw new Error('clean stamp was ' + clean.fleetSha + ', expected ' + sha);
    if (clean.checks !== 1 || clean.repos !== 1) throw new Error('payload lost checks/repos');
    const baselinePath = join(mirror, 'baseline.json');
    const original = readFileSync(baselinePath, 'utf8');
    writeFileSync(baselinePath, original + '\n', 'utf8');
    const dirty = mirrorJson(join(mirror, 'bin', 'checkup.mjs'), mirror, loud, '--only', 'typos');
    if (dirty.fleetSha !== sha + '-dirty') throw new Error('dirty stamp was ' + dirty.fleetSha);
    writeFileSync(baselinePath, original, 'utf8');
    git(mirror, 'checkout', '-q', '--detach', 'HEAD');
    const detached = mirrorJson(join(mirror, 'bin', 'checkup.mjs'), mirror, loud, '--only', 'typos');
    if (detached.fleetSha !== sha) throw new Error('detached stamp was ' + detached.fleetSha);
  });

  check('a baseline key with no repo is reported stale from a copied gate', () => {
    const mirror = join(root, 'gate-mirror');
    mkdirSync(mirror, { recursive: true });
    cpSync(join(FLEET, 'bin'), join(mirror, 'bin'), { recursive: true });
    cpSync(join(FLEET, 'policy'), join(mirror, 'policy'), { recursive: true });
    const baseline = JSON.parse(readFileSync(join(FLEET, 'baseline.json'), 'utf8'));
    baseline['zzz-stale-sentinel'] = [];
    writeFileSync(join(mirror, 'baseline.json'), JSON.stringify(baseline, null, 2) + '\n', 'utf8');
    const out = node([join(mirror, 'bin', 'checkup.mjs'), '--only', 'commit', '--json'], mirror);
    const j = JSON.parse(out);
    if (!j.staleKeys.includes('zzz-stale-sentinel')) throw new Error('stale key missing: ' + JSON.stringify(j.staleKeys));
    const text = node([join(mirror, 'bin', 'checkup.mjs'), '--only', 'commit'], mirror);
    if (!text.includes('zzz-stale-sentinel: stale baseline, no repository')) throw new Error('no stale summary line: ' + text.slice(-600));
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
