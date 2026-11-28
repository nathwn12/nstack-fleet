#!/usr/bin/env node
// Standalone tests for bin/checks/blob.mjs. The oversized fixture is a
// zero-filled sparse-style file made with ftruncate; no 20 MB blob is authored.

import { mkdtempSync, mkdirSync, writeFileSync, truncateSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import mod from '../bin/checks/blob.mjs';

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
function initRepo(dir) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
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

const root = mkdtempSync(join(tmpdir(), 'fleet-blob-'));
try {
  console.log('blob');

  const clean = join(root, 'clean');
  mkdirSync(clean);
  writeFileSync(join(clean, 'README.md'), '# Fixture\n', 'utf8');
  initRepo(clean);
  await check('a repo with no large blobs passes', async () => {
    const r = await mod.run(clean, {}, ctx());
    if (!r.ok) throw new Error('clean repo failed: ' + r.out);
  });

  const medium = join(root, 'medium');
  mkdirSync(medium);
  writeFileSync(join(medium, 'README.md'), '# Fixture\n', 'utf8');
  const m3 = join(medium, 'payload.bin');
  writeFileSync(m3, '');
  truncateSync(m3, 3 * 1024 * 1024);
  initRepo(medium);
  await check('a 3 MB blob is a note, not a failure', async () => {
    const r = await mod.run(medium, {}, ctx());
    if (!r.ok) throw new Error('3 MB blob failed the gate: ' + r.out);
    if (!/\.bin blob \(2-20 MB\)/.test(r.out)) throw new Error('no extension in the note: ' + r.out);
  });

  const huge = join(root, 'huge');
  mkdirSync(huge);
  writeFileSync(join(huge, 'README.md'), '# Fixture\n', 'utf8');
  const m21 = join(huge, 'oversized.dat');
  writeFileSync(m21, '');
  truncateSync(m21, 21 * 1024 * 1024);
  initRepo(huge);
  await check('a blob over 20 MB fails', async () => {
    const r = await mod.run(huge, {}, ctx());
    if (r.ok) throw new Error('21 MB blob passed: ' + r.out);
    if (!/oversized\.dat: 21\.0 MB tracked blob \(over 20 MB\)/.test(r.out)) throw new Error('bad finding: ' + r.out);
  });

  const lfs = join(root, 'lfs');
  mkdirSync(lfs);
  writeFileSync(join(lfs, '.gitattributes'), '*.dat filter=lfs diff=lfs merge=lfs -text\n', 'utf8');
  const m4 = join(lfs, 'remote.dat');
  writeFileSync(m4, '');
  truncateSync(m4, 4 * 1024 * 1024);
  initRepo(lfs);
  await check('an LFS pointer path is not counted as a blob', async () => {
    const r = await mod.run(lfs, {}, ctx());
    if (!r.ok || /remote\.dat/.test(r.out)) throw new Error('LFS path was counted: ' + r.out);
  });

  await check('an empty ctx uses the built-in git spawn and passes cleanly', async () => {
    const r = await mod.run(clean, {}, {});
    if (!r.ok) throw new Error('empty ctx failed: ' + r.out);
  });

  await check('with no ctx.run the fallback still finds the 21 MB blob', async () => {
    const r = await mod.run(huge, {}, {});
    if (r.ok || !/over 20 MB/.test(r.out)) throw new Error('fallback missed the blob: ' + JSON.stringify(r));
  });

  await check('a broken ctx.run returns a check error instead of throwing', async () => {
    const r = await mod.run(clean, {}, { run: () => { throw new Error('boom'); } });
    if (!r.ok || !/^check error: boom/.test(r.out)) throw new Error('bad error boundary: ' + JSON.stringify(r));
  });

  await check('an excluded path with a 25 MB blob still fails: blob reads full tracked', async () => {
    const r = await mod.run(huge, {}, { tracked: ['oversized.dat'], included: ['README.md'] });
    if (r.ok || !/oversized\.dat/.test(r.out)) throw new Error('excluded blob was hidden: ' + JSON.stringify(r));
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
