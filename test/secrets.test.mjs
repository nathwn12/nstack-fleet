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
const FAKE = 'ghp_' + ['aB3dEf7h', 'IjKlMnOp', 'QrStUvWx', 'Yz012345', '6789'].join('');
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

  const BG_VALUE = ['O43z0', 'dpjhgX', '20SCx4', 'KAo'].join('');
  const LASTFM_KEY = ['04d76f', 'aaac8726', 'e60988e1', '4c105d42', '1a'].join('');
  const LASTFM_SECRET = ['a5d2a3', '6fdf6481', '9290f698', '2481eaff', 'a2'].join('');
  const publicBody = 'export const bg = "' + BG_VALUE + '";\n'
    + 'export const key = "' + LASTFM_KEY + '";\n'
    + 'export const secret = "' + LASTFM_SECRET + '";\n';
  const pubAllowed = fixture(root, 'public-allowed', { 'src/plugins/scrobbler/index.ts': publicBody });
  const pubOther = fixture(root, 'public-other', { 'src/other/index.ts': publicBody });
  const RANDOM_HEX = ['9c4f1a7b', '2e8d3f60', 'a5c7b9d1', 'e3f8a2c6', 'b4d0e5f9'].join('');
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

  const B64 = Array.from({ length: 64 }, (_, i) => String.fromCharCode(
    i < 26 ? 65 + i : i < 52 ? 97 + i - 26 : i < 62 ? 48 + i - 52 : (i === 62 ? 43 : 47),
  )).join('');
  const EXT_KEY = Array.from({ length: 88 }, (_, i) => B64[(i * 17 + 3) % 64]).join('');
  const manifestAllowed = fixture(root, 'manifest-allowed', { 'manifest.json': '{\n  "key": "' + EXT_KEY + '"\n}\n' });
  const manifestToken = fixture(root, 'manifest-token', { 'manifest.json': '{\n  "token": "' + FAKE + '"\n}\n' });
  const manifestField = fixture(root, 'manifest-field', { 'manifest.json': '{\n  "apiKey": "' + RANDOM_HEX + '"\n}\n' });
  const manifestPath = fixture(root, 'manifest-path', { 'src/config.ts': 'const key = "' + EXT_KEY + '";\n' });

  await check('a Chromium manifest key field is allowlisted', async () => {
    const r = await mod.run(manifestAllowed, {}, ctx(['manifest.json']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (!r.ok) throw new Error('manifest key failed: ' + r.out);
  });

  await check('a ghp_ token in manifest.json still fails', async () => {
    const r = await mod.run(manifestToken, {}, ctx(['manifest.json']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (r.ok || !/manifest\.json:2 github-pat/.test(r.out)) throw new Error('manifest token missed: ' + JSON.stringify(r));
  });

  await check('a different field in manifest.json still fails', async () => {
    const r = await mod.run(manifestField, {}, ctx(['manifest.json']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (r.ok || !/manifest\.json:2 generic-api-key/.test(r.out)) throw new Error('other manifest field missed: ' + JSON.stringify(r));
  });

  await check('the same base64 value outside manifest.json still fails', async () => {
    const r = await mod.run(manifestPath, {}, ctx(['src/config.ts']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (r.ok || !/src\/config\.ts:1 generic-api-key/.test(r.out)) throw new Error('non-manifest key missed: ' + JSON.stringify(r));
  });

  const YT_KEY = ['AIzaSy', 'C9XL3Zj', 'WddXya6X', '74dJoCTL', '-WEYFDNX', '30'].join('');
  const OTHER_YT = 'AIzaSy' + Array.from({ length: 33 }, (_, i) => String.fromCharCode(i % 2 ? 97 + (i * 7) % 26 : 65 + (i * 11) % 26)).join('');
  const ytAllowed = fixture(root, 'yt-allowed', { 'backend.py': 'YT_KEY = "' + YT_KEY + '"\n' });
  const ytOther = fixture(root, 'yt-other', { 'backend.py': 'YT_KEY = "' + OTHER_YT + '"\n' });
  const SYNTHETIC = ['abcdef12', '34567890'].join('');
  const synthAllowed = fixture(root, 'synthetic-allowed', { 'src/npm-readme.test.mjs': "const secret = check({ md: 'api_key: " + SYNTHETIC + "' });\n" });
  const synthRandom = fixture(root, 'synthetic-random', { 'src/npm-readme.test.mjs': "const secret = check({ md: 'api_key: " + RANDOM_HEX + "' });\n" });
  const synthPath = fixture(root, 'synthetic-path', { 'src/config.js': "const secret = check({ md: 'api_key: " + SYNTHETIC + "' });\n" });

  await check('the published YT_KEY value is allowlisted', async () => {
    const r = await mod.run(ytAllowed, {}, ctx(['backend.py']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (!r.ok) throw new Error('YT_KEY failed: ' + r.out);
  });

  await check('a different AIzaSy value in backend.py still fails', async () => {
    const r = await mod.run(ytOther, {}, ctx(['backend.py']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (r.ok) throw new Error('different AIza key passed: ' + r.out);
  });

  await check('a synthetic value in a test path is allowlisted', async () => {
    const r = await mod.run(synthAllowed, {}, ctx(['src/npm-readme.test.mjs']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (!r.ok) throw new Error('synthetic fixture failed: ' + r.out);
  });

  await check('a high-entropy hex in the same test file still fails', async () => {
    const r = await mod.run(synthRandom, {}, ctx(['src/npm-readme.test.mjs']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (r.ok) throw new Error('random hex in test passed: ' + r.out);
  });

  await check('the synthetic value outside a test path still fails', async () => {
    const r = await mod.run(synthPath, {}, ctx(['src/config.js']));
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (r.ok) throw new Error('synthetic value outside tests passed: ' + r.out);
  });

  await check('ctx.included overrides ctx.tracked', async () => {
    const r = await mod.run(withSecret, {}, { tracked: ['src/app.py'], included: ['tests/fixtures/key.txt'] });
    if (/skipped:/.test(r.out)) { console.log('  skip  gitleaks not on PATH'); return; }
    if (!r.ok) throw new Error('included was ignored: ' + r.out);
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
