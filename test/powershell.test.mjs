#!/usr/bin/env node
// Standalone tests for bin/checks/powershell.mjs.

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';
import mod from '../bin/checks/powershell.mjs';

let passed = 0;
let failures = 0;
async function check(name, fn) {
  try { await fn(); passed += 1; console.log('  ok    ' + name); }
  catch (err) { failures += 1; console.log('  FAIL  ' + name + '\n        ' + String(err.message).split('\n').slice(0, 3).join('\n        ')); }
}
function hasBinary(cmd, pathEnv) {
  const names = process.platform === 'win32' ? [cmd + '.exe', cmd + '.cmd', cmd] : [cmd];
  return pathEnv.split(delimiter).some((dir) => dir && names.some((n) => existsSync(join(dir, n))));
}
function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'core.hooksPath=', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
}
function repoWith(dir, name, body) {
  mkdirSync(dir);
  writeFileSync(join(dir, name), body, 'utf8');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', name);
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'fixture');
  return dir;
}
function makeCtx(tracked, pathEnv) {
  return { tracked, run: (cmd, args, opts) => {
    if (pathEnv !== undefined && !hasBinary(cmd, pathEnv)) return { ok: true, out: 'skipped: ' + cmd + ' not on PATH' };
    const res = spawnSync(cmd, args, { cwd: opts?.cwd, env: pathEnv !== undefined ? { ...process.env, PATH: pathEnv } : process.env, encoding: 'utf8', windowsHide: true, timeout: opts?.timeout });
    if (res.error && res.error.code === 'ENOENT') return { ok: true, out: 'skipped: ' + cmd + ' not on PATH' };
    if (res.error) return { ok: false, out: String(res.error.message) };
    return { ok: res.status === 0, out: (res.stdout || '') + (res.stderr || '') };
  } };
}

const root = mkdtempSync(join(tmpdir(), 'fleet-powershell-'));
try {
  console.log('powershell');
  writeFileSync(join(root, 'bad.ps1'), 'function Invoke-Broken {\n  Write-Output "never"\n', 'utf8');
  writeFileSync(join(root, 'good.ps1'), 'function Invoke-Good {\n  param([string]$Value)\n  return $Value\n}\n', 'utf8');

  const bad = await mod.run(root, { powershell: true }, makeCtx(['bad.ps1']));
  await check('an unclosed brace fails with a path and a parse message', async () => {
    if (/skipped:/.test(bad.out)) { console.log('  skip  pwsh not on PATH'); return; }
    if (bad.ok) throw new Error('broken script passed: ' + bad.out);
    if (!/bad\.ps1:\d+:/.test(bad.out)) throw new Error('bad finding format: ' + bad.out);
  });

  const good = await mod.run(root, { powershell: true }, makeCtx(['good.ps1']));
  await check('a valid script passes parse and analyzer', async () => {
    if (/skipped:/.test(good.out)) { console.log('  skip  pwsh not on PATH'); return; }
    if (!good.ok) throw new Error('valid script failed: ' + good.out);
  });

  await check('pwsh stubbed out of PATH returns the skip note', async () => {
    const empty = join(root, 'empty-path');
    mkdirSync(empty);
    const r = await mod.run(root, { powershell: true }, makeCtx(['bad.ps1'], empty));
    if (!r.ok || !/skipped: pwsh not on PATH/.test(r.out)) throw new Error('bad skip: ' + JSON.stringify(r));
  });

  await check('detect follows the powershell flag', () => {
    if (mod.detect({ powershell: false }) !== false || mod.detect({ powershell: true }) !== true) throw new Error('detect is wrong');
  });

  const validRepo = repoWith(join(root, 'validrepo'), 'good.ps1', 'function Invoke-Good {\n  return 1\n}\n');
  await check('an empty ctx finds tracked scripts via git and passes', async () => {
    const r = await mod.run(validRepo, { powershell: true }, {});
    if (!r.ok) throw new Error('empty ctx failed: ' + r.out);
    if (/skipped:/.test(r.out)) console.log('  skip  pwsh not on PATH');
  });

  const invalidRepo = repoWith(join(root, 'invalidrepo'), 'bad.ps1', 'function Invoke-Broken {\n  Write-Output "never"\n');
  await check('with no ctx.run the fallback still parses and fails a broken script', async () => {
    const r = await mod.run(invalidRepo, { powershell: true }, {});
    if (/skipped:/.test(r.out)) { console.log('  skip  pwsh not on PATH'); return; }
    if (r.ok || !/bad\.ps1:\d+:/.test(r.out)) throw new Error('fallback missed the parse error: ' + JSON.stringify(r));
  });

  await check('a broken ctx.run returns a check error instead of throwing', async () => {
    const r = await mod.run(root, { powershell: true }, { tracked: ['bad.ps1'], run: () => { throw new Error('boom'); } });
    if (!r.ok || !/^check error: boom/.test(r.out)) throw new Error('bad error boundary: ' + JSON.stringify(r));
  });

  await check('ctx.included overrides ctx.tracked', async () => {
    const r = await mod.run(root, { powershell: true }, { tracked: ['bad.ps1'], included: ['good.ps1'] });
    if (!r.ok) throw new Error('included was ignored: ' + r.out);
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
