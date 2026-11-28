#!/usr/bin/env node
// Standalone tests for bin/checks/ignore.mjs.

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import mod from '../bin/checks/ignore.mjs';

let passed = 0;
let failures = 0;
async function check(name, fn) {
  try { await fn(); passed += 1; console.log('  ok    ' + name); }
  catch (err) { failures += 1; console.log('  FAIL  ' + name + '\n        ' + String(err.message).split('\n').slice(0, 3).join('\n        ')); }
}
function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'core.hooksPath=', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout;
}
function commit(dir) {
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'fixture');
}
function ctx() {
  return { run: (cmd, args, opts) => {
    const res = spawnSync(cmd, args, { cwd: opts?.cwd, encoding: 'utf8', windowsHide: true });
    if (res.error && res.error.code === 'ENOENT') return { ok: true, out: 'skipped: ' + cmd + ' not on PATH' };
    if (res.error) return { ok: false, out: String(res.error.message) };
    return { ok: res.status === 0, out: (res.stdout || '') + (res.stderr || '') };
  } };
}

const root = mkdtempSync(join(tmpdir(), 'fleet-ignore-'));
try {
  console.log('ignore');

  const clean = join(root, 'clean');
  mkdirSync(clean);
  writeFileSync(join(clean, 'README.md'), '# Fixture\n', 'utf8');
  writeFileSync(join(clean, '.gitignore'), 'dist/\n', 'utf8');
  git(clean, 'init', '-q', '-b', 'main');
  git(clean, 'add', '-A');
  commit(clean);
  await check('a repo with no tracked ignored files passes', async () => {
    const r = await mod.run(clean, {}, ctx());
    if (!r.ok) throw new Error('clean repo failed: ' + r.out);
  });

  const dirty = join(root, 'dirty');
  mkdirSync(join(dirty, 'dist'), { recursive: true });
  writeFileSync(join(dirty, 'README.md'), '# Fixture\n', 'utf8');
  writeFileSync(join(dirty, 'dist', 'bundle.js'), 'console.log(1);\n', 'utf8');
  git(dirty, 'init', '-q', '-b', 'main');
  git(dirty, 'add', '-A'); // add before .gitignore exists, so the file is tracked
  writeFileSync(join(dirty, '.gitignore'), 'dist/\n', 'utf8');
  git(dirty, 'add', '.gitignore');
  commit(dirty);
  await check('a committed dist/ file fails with its path and reason', async () => {
    const r = await mod.run(dirty, {}, ctx());
    if (r.ok) throw new Error('committed build output passed: ' + r.out);
    if (!/dist\/bundle\.js: tracked but ignored/.test(r.out)) throw new Error('bad finding: ' + r.out);
  });

  await check('an empty ctx uses the built-in git spawn and passes cleanly', async () => {
    const r = await mod.run(clean, {}, {});
    if (!r.ok) throw new Error('empty ctx failed: ' + r.out);
  });

  await check('with no ctx.run the fallback still finds the committed dist/ file', async () => {
    const r = await mod.run(dirty, {}, {});
    if (r.ok || !/dist\/bundle\.js/.test(r.out)) throw new Error('fallback missed the ignored file: ' + JSON.stringify(r));
  });

  await check('a broken ctx.run returns a check error instead of throwing', async () => {
    const r = await mod.run(clean, {}, { run: () => { throw new Error('boom'); } });
    if (!r.ok || !/^check error: boom/.test(r.out)) throw new Error('bad error boundary: ' + JSON.stringify(r));
  });

  await check('an excluded path with an ignored file still fails: ignore reads full tracked', async () => {
    const r = await mod.run(dirty, {}, { tracked: ['dist/bundle.js'], included: ['README.md'] });
    if (r.ok || !/dist\/bundle\.js/.test(r.out)) throw new Error('excluded ignored file was hidden: ' + JSON.stringify(r));
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
