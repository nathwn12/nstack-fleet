#!/usr/bin/env node
// Standalone tests for bin/checks/secrets.mjs. The token below is a fake with
// the shape of a GitHub PAT; it is never printed to stdout.

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import mod from '../bin/checks/secrets.mjs';

let passed = 0;
let failures = 0;
async function check(name, fn) {
  try { await fn(); passed += 1; console.log('  ok    ' + name); }
  catch (err) { failures += 1; console.log('  FAIL  ' + name + '\n        ' + String(err.message).split('\n').slice(0, 3).join('\n        ')); }
}
function ctx(tracked) {
  return { tracked, run: (cmd, args, opts) => {
    const res = spawnSync(cmd, args, { cwd: opts?.cwd, encoding: 'utf8', windowsHide: true, timeout: opts?.timeout });
    if (res.error && res.error.code === 'ENOENT') return { ok: true, out: 'skipped: ' + cmd + ' not on PATH' };
    if (res.error) return { ok: false, out: String(res.error.message) };
    return { ok: res.status === 0, out: (res.stdout || '') + (res.stderr || '') };
  } };
}
function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'core.hooksPath=', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return String(r.stdout || '');
}
function commit(dir) {
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'fixture');
}
const FAKE = 'ghp_' + 'aB3dEf7hIjKlMnOpQrStUvWxYz0123456789';
const fixture = (root, name, files) => {
  const dir = join(root, name);
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body, 'utf8');
  }
  return dir;
};

const root = mkdtempSync(join(tmpdir(), 'fleet-secrets-'));
try {
  console.log('secrets');

  const withSecret = fixture(root, 'with-secret', { 'src/app.py': "token = '" + FAKE + "'\n" });
  const allowed = fixture(root, 'allowed', { 'tests/fixtures/key.txt': FAKE + '\n' });
  const marker = fixture(root, 'marker', { 'src/fixture.js': 'let secret = "fixture-secret-4821";\n' });

  const hasGitleaks = spawnSync('gitleaks', ['version'], { encoding: 'utf8' }).status === 0;
  if (!hasGitleaks) console.log('  skip  gitleaks not on PATH (real scans skipped; skip-note path still tested)');

  const real = await mod.run(withSecret, {}, ctx(['src/app.py']));
  await check('a fake token in source fails with path, line and rule only', async () => {
    if (/skipped:/.test(real.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (real.ok) throw new Error('fake token passed: ' + real.out);
    if (!/src\/app\.py:1 github-pat/.test(real.out)) throw new Error('bad finding format: ' + real.out);
    if (real.out.includes(FAKE)) throw new Error('the secret was printed');
  });

  await check('the same token under tests/fixtures is allowlisted', async () => {
    const r = await mod.run(allowed, {}, ctx(['tests/fixtures/key.txt']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (!r.ok) throw new Error('allowlisted fixture failed: ' + r.out);
  });

  await check('a fixture- prefixed fake value is allowlisted', async () => {
    const r = await mod.run(marker, {}, ctx(['src/fixture.js']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (!r.ok) throw new Error('fixture marker failed: ' + r.out);
  });

  await check('a missing gitleaks returns the skip note', async () => {
    const r = await mod.run(withSecret, {}, { tracked: [], run: async () => ({ ok: true, out: 'skipped: gitleaks not on PATH' }) });
    if (!r.ok || !/skipped: gitleaks not on PATH/.test(r.out)) throw new Error('bad skip: ' + JSON.stringify(r));
  });

  await check('no ctx.run still runs gitleaks through the built-in spawn', async () => {
    const r = await mod.run(allowed, {}, { tracked: ['tests/fixtures/key.txt'] });
    if (!r.ok) throw new Error('empty ctx failed: ' + r.out);
    if (/skipped:/.test(r.out)) console.log('  skip  gitleaks not on PATH');
  });

  await check('with no ctx.run the fallback still finds a real finding', async () => {
    const r = await mod.run(withSecret, {}, { tracked: ['src/app.py'] });
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (r.ok || !/src\/app\.py:1 github-pat/.test(r.out)) throw new Error('fallback missed the token: ' + JSON.stringify(r));
  });

  await check('a broken ctx.run returns a check error instead of throwing', async () => {
    const r = await mod.run(withSecret, {}, { run: () => { throw new Error('boom'); } });
    if (!r.ok || !/^check error: boom/.test(r.out)) throw new Error('bad error boundary: ' + JSON.stringify(r));
  });

  const scoped = join(root, 'scoped');
  mkdirSync(join(scoped, '.cache', 'checks'), { recursive: true });
  writeFileSync(join(scoped, 'README.md'), '# Fixture\n', 'utf8');
  writeFileSync(join(scoped, '.cache', 'checks', 'x.json'), FAKE + '\n', 'utf8');
  git(scoped, 'init', '-q', '-b', 'main');
  git(scoped, 'add', 'README.md');
  commit(scoped);
  await check('an untracked cache file with a token is not scanned and no file is left behind', async () => {
    const before = git(scoped, 'status', '--porcelain');
    const r = await mod.run(scoped, {}, {});
    const after = git(scoped, 'status', '--porcelain');
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (!r.ok) throw new Error('untracked file was read: ' + r.out);
    if (before !== after) throw new Error('the run changed the repo: ' + JSON.stringify({ before, after }));
    if (existsSync(join(scoped, 'report.json'))) throw new Error('report written inside the repo');
  });

  writeFileSync(join(scoped, 'tracked-leak.py'), "token = '" + FAKE + "'\n", 'utf8');
  git(scoped, 'add', 'tracked-leak.py');
  commit(scoped);
  await check('the same token in a tracked file still fails', async () => {
    const r = await mod.run(scoped, {}, {});
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (r.ok || !/tracked-leak\.py:1 github-pat/.test(r.out)) throw new Error('tracked token missed: ' + JSON.stringify(r));
  });

  const BG_VALUE = 'O43z0dpjhgX20SCx4KAo';
  const LASTFM_KEY = '04d76faaac8726e60988e14c105d421a';
  const LASTFM_SECRET = 'a5d2a36fdf64819290f6982481eaffa2';
  const publicBody = 'export const bg = "' + BG_VALUE + '";\n'
    + 'export const key = "' + LASTFM_KEY + '";\n'
    + 'export const secret = "' + LASTFM_SECRET + '";\n';
  const pubAllowed = fixture(root, 'public-allowed', { 'src/plugins/scrobbler/index.ts': publicBody });
  const pubOther = fixture(root, 'public-other', { 'src/other/index.ts': publicBody });
  const RANDOM_HEX = '9c4f1a7b2e8d3f60a5c7b9d1e3f8a2c6b4d0e5f9';
  const pubRandom = fixture(root, 'public-random', { 'src/plugins/scrobbler/random.ts': 'export const apiKey = "' + RANDOM_HEX + '";\n' });
  const pubLeak = fixture(root, 'public-leak', { 'src/plugins/scrobbler/leak.ts': "token = '" + FAKE + "'\n" });

  await check('three public constants at the scoped path are allowlisted', async () => {
    const r = await mod.run(pubAllowed, {}, ctx(['src/plugins/scrobbler/index.ts']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (!r.ok) throw new Error('public constants failed: ' + r.out);
  });

  await check('the same constants at an unscoped path still fail', async () => {
    const r = await mod.run(pubOther, {}, ctx(['src/other/index.ts']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (r.ok) throw new Error('unscoped public constants passed: ' + r.out);
  });

  await check('a random 40-hex string at the scoped path still fails', async () => {
    const r = await mod.run(pubRandom, {}, ctx(['src/plugins/scrobbler/random.ts']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (r.ok) throw new Error('random hex passed: ' + r.out);
  });

  await check('a ghp_ token at the scoped path still fails', async () => {
    const r = await mod.run(pubLeak, {}, ctx(['src/plugins/scrobbler/leak.ts']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (r.ok || !/src\/plugins\/scrobbler\/leak\.ts:1 github-pat/.test(r.out)) throw new Error('ghp token missed: ' + JSON.stringify(r));
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
