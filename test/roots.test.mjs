#!/usr/bin/env node
// The discovery roots are a shared contract: checkup, rollout and the pre-push
// hook must all agree without a session setting anything. Every branch of the
// chain is covered here, including the last fallback that keeps an unconfigured
// machine working. node test/roots.test.mjs

import { mkdtempSync, mkdirSync, writeFileSync, cpSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveRoots, FALLBACK_ROOTS, CONFIG_NAME } from '../bin/roots.mjs';

const HERE = import.meta.dirname;
const FLEET = join(HERE, '..');
const CHECKUP = join(FLEET, 'bin', 'checkup.mjs');
const ROOTS_TOOL = join(FLEET, 'bin', 'roots.mjs');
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

function cleanEnv(overrides = {}) {
  const env = { ...process.env, ...overrides };
  delete env.NSTACK_ROOTS;
  delete env.NSTACK_FLEET_ROOTS;
  for (const [k, v] of Object.entries(overrides)) env[k] = v;
  return env;
}

function report(args, env) {
  const out = execFileSync('node', [CHECKUP, ...args, '--json', '--only', 'commit'], {
    cwd: FLEET, env: cleanEnv(env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out);
}

const root = mkdtempSync(join(tmpdir(), 'fleet-roots-test-'));
try {
  console.log('root resolution');

  const emptyDir = join(root, 'empty');
  mkdirSync(emptyDir, { recursive: true });

  check('explicit roots beat the environment and a local config', () => {
    const cfg = join(emptyDir, CONFIG_NAME);
    writeFileSync(cfg, JSON.stringify({ roots: ['/config/root'] }) + '\n', 'utf8');
    const got = resolveRoots({
      explicit: ['/explicit/one', '/explicit/two/'],
      env: { NSTACK_ROOTS: '/env/root' },
      fleetDir: emptyDir,
    });
    if (got.source !== 'explicit') throw new Error('source was ' + got.source);
    if (got.roots.join('|') !== '/explicit/one|/explicit/two') throw new Error(JSON.stringify(got.roots));
    rmSync(cfg, { force: true });
  });

  check('NSTACK_ROOTS splits on the path separator and beats a local config', () => {
    writeFileSync(join(emptyDir, CONFIG_NAME), JSON.stringify({ roots: ['/config/root'] }) + '\n', 'utf8');
    const got = resolveRoots({
      env: { NSTACK_ROOTS: ['/env/one', '/env/two'].join(delimiter) },
      fleetDir: emptyDir,
    });
    if (got.source !== 'env') throw new Error('source was ' + got.source);
    if (got.roots.join('|') !== '/env/one|/env/two') throw new Error(JSON.stringify(got.roots));
    rmSync(join(emptyDir, CONFIG_NAME), { force: true });
  });

  check('legacy NSTACK_FLEET_ROOTS still splits on a pipe', () => {
    const got = resolveRoots({ env: { NSTACK_FLEET_ROOTS: '/old/one|/old/two' }, fleetDir: emptyDir });
    if (got.source !== 'env-legacy') throw new Error('source was ' + got.source);
    if (got.roots.join('|') !== '/old/one|/old/two') throw new Error(JSON.stringify(got.roots));
  });

  check('a local config beats the fallback', () => {
    writeFileSync(join(emptyDir, CONFIG_NAME), JSON.stringify({ roots: ['/local/root'] }) + '\n', 'utf8');
    const got = resolveRoots({ env: {}, fleetDir: emptyDir });
    if (got.source !== 'config') throw new Error('source was ' + got.source);
    if (got.roots.join('|') !== '/local/root') throw new Error(JSON.stringify(got.roots));
    rmSync(join(emptyDir, CONFIG_NAME), { force: true });
  });

  check('an absent, empty or malformed local config falls through', () => {
    for (const body of [undefined, '{', JSON.stringify({ roots: [] })]) {
      const cfg = join(emptyDir, CONFIG_NAME);
      if (body === undefined) rmSync(cfg, { force: true });
      else writeFileSync(cfg, body, 'utf8');
      const got = resolveRoots({ env: {}, fleetDir: emptyDir });
      if (got.source !== 'fallback') throw new Error('source was ' + got.source + ' for ' + body);
      if (got.roots.join('|') !== FALLBACK_ROOTS.join('|')) throw new Error('fallback changed');
    }
    rmSync(join(emptyDir, CONFIG_NAME), { force: true });
  });

  check('the last fallback resolves with nothing set', () => {
    const got = resolveRoots({ env: {} });
    if (got.source !== 'fallback') throw new Error('source was ' + got.source);
    if (got.roots.length !== 4 || got.roots.join('|') !== FALLBACK_ROOTS.join('|')) {
      throw new Error('fallback roots changed: ' + JSON.stringify(got.roots));
    }
  });

  check('the CLI reports the same source as the module', () => {
    const out = execFileSync('node', [ROOTS_TOOL, '--json'], {
      env: cleanEnv({ NSTACK_ROOTS: '/cli/root' }), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const got = JSON.parse(out);
    if (got.source !== 'env' || got.roots.join('|') !== '/cli/root') throw new Error(out.trim());
  });

  // The installed fleet is a junction. A raw argv/import.meta.url compare
  // made the CLI print nothing there, which un-gated every managed push.
  let linked = null;
  try {
    linked = join(root, 'fleet-link');
    symlinkSync(FLEET, linked, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    linked = null;
  }
  if (linked) check('the CLI resolves its entry through the installed junction', () => {
    const out = execFileSync('node', [join(linked, 'bin', 'roots.mjs'), '--json'], {
      env: cleanEnv({ NSTACK_ROOTS: '/linked/root' }), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const got = JSON.parse(out);
    if (got.source !== 'env' || got.roots.join('|') !== '/linked/root') throw new Error(out.trim() || '(no output)');
  });

  console.log('checkup wiring');

  const discover = join(root, 'discover');
  mkdirSync(discover, { recursive: true });
  const repo = join(discover, 'wired-fixture');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# Fixture\n\nA clean paragraph.\n', 'utf8');
  execFileSync('git', ['-c', 'core.hooksPath=', 'init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['-c', 'core.hooksPath=', 'add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'core.hooksPath=',
    'commit', '-q', '-m', 'feat(test): add the roots fixture'], { cwd: repo });

  check('checkup --root discovers only the given root', () => {
    const got = report(['--root', discover]);
    if (got.rootsSource !== 'explicit') throw new Error('source was ' + got.rootsSource);
    if (got.repos !== 1 || got.report[0].repo !== 'wired-fixture') throw new Error(JSON.stringify(got.report.map((r) => r.repo)));
  });

  check('checkup reads NSTACK_ROOTS when no explicit root is given', () => {
    const got = report([], { NSTACK_ROOTS: discover });
    if (got.rootsSource !== 'env') throw new Error('source was ' + got.rootsSource);
    if (got.repos !== 1 || got.report[0].repo !== 'wired-fixture') throw new Error(JSON.stringify(got.report.map((r) => r.repo)));
  });

  check('checkup reads a local config from its own checkout', () => {
    const home = join(root, 'fleet-home');
    mkdirSync(home, { recursive: true });
    cpSync(join(FLEET, 'bin'), join(home, 'bin'), { recursive: true });
    cpSync(join(FLEET, 'policy'), join(home, 'policy'), { recursive: true });
    writeFileSync(join(home, CONFIG_NAME), JSON.stringify({ roots: [discover] }) + '\n', 'utf8');
    const out = execFileSync('node', [join(home, 'bin', 'checkup.mjs'), '--json', '--only', 'commit'], {
      cwd: home, env: cleanEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const got = JSON.parse(out);
    if (got.rootsSource !== 'config') throw new Error('source was ' + got.rootsSource);
    if (got.repos !== 1 || got.report[0].repo !== 'wired-fixture') throw new Error(JSON.stringify(got.report.map((r) => r.repo)));
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
