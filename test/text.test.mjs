#!/usr/bin/env node
// Standalone tests for bin/checks/text.mjs. Every fixture is a real git repo:
// text judges committed blobs, so a bare temp directory cannot test it.

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import mod from '../bin/checks/text.mjs';

let passed = 0;
let failures = 0;
async function check(name, fn) {
  try { await fn(); passed += 1; console.log('  ok    ' + name); }
  catch (err) { failures += 1; console.log('  FAIL  ' + name + '\n        ' + String(err.message).split('\n').slice(0, 3).join('\n        ')); }
}
function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'core.hooksPath=', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return String(r.stdout || '');
}
function ctx(dir, tracked) { return { tracked, run: () => ({ ok: true, out: '' }) }; }
async function verdict(dir, rel) { return mod.run(dir, {}, ctx(dir, [rel])); }

const root = mkdtempSync(join(tmpdir(), 'fleet-text-'));
function repo(name, files) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body);
  }
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, '-c', 'core.autocrlf=false', 'add', '-A');
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'fixture');
  return dir;
}

try {
  console.log('text');

  const clean = repo('clean', { 'clean.txt': 'hello\nworld\n' });
  await check('a clean committed file passes', async () => {
    const r = await verdict(clean, 'clean.txt');
    if (!r.ok) throw new Error('clean file failed: ' + r.out);
  });

  const bom = repo('bom', { 'bom.txt': Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('hello\n', 'utf8')]) });
  await check('a UTF-8 BOM in a committed text file fails', async () => {
    const r = await verdict(bom, 'bom.txt');
    if (r.ok || !/UTF-8 BOM/.test(r.out)) throw new Error('missed BOM: ' + r.out);
  });

  const psBom = repo('ps-bom', { 'bom.ps1': Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('Write-Output "hi"\n', 'utf8')]) });
  await check('a UTF-8 BOM passes in a PowerShell file', async () => {
    const r = await verdict(psBom, 'bom.ps1');
    if (!r.ok) throw new Error('PowerShell BOM failed: ' + r.out);
  });

  const utf16 = repo('utf16', { 'utf16.txt': Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from('h\0i\0', 'latin1')]) });
  await check('a UTF-16 BOM fails in any committed text file', async () => {
    const r = await verdict(utf16, 'utf16.txt');
    if (r.ok || !/UTF-16 BOM/.test(r.out)) throw new Error('missed UTF-16 BOM: ' + r.out);
  });

  const mixed = repo('mixed', { 'mixed.txt': 'alpha\r\nbeta\ngamma\n' });
  await check('a committed mixed-ending blob fails with counts and lines', async () => {
    const r = await verdict(mixed, 'mixed.txt');
    if (r.ok || !/1 CRLF, 2 LF/.test(r.out) || !/line 1/.test(r.out)) throw new Error('missed mixed EOL: ' + r.out);
  });

  const crlf = repo('crlf', { 'crlf.txt': 'alpha\r\nbeta\r\n' });
  await check('uniform CRLF in a committed blob passes', async () => {
    const r = await verdict(crlf, 'crlf.txt');
    if (!r.ok) throw new Error('uniform CRLF failed: ' + r.out);
  });

  const mojibake = repo('mojibake', { 'mojibake.txt': Buffer.from([0x63, 0x61, 0x66, 0xC3, 0x83, 0xC2, 0xA9, 0x0A]) });
  await check('mojibake in a committed blob fails', async () => {
    const r = await verdict(mojibake, 'mojibake.txt');
    if (r.ok || !/mojibake/.test(r.out)) throw new Error('missed mojibake: ' + r.out);
  });

  const lateNul = Buffer.from('a'.repeat(20000), 'ascii');
  lateNul[12000] = 0;
  const nul = repo('late-nul', { 'late-nul.txt': lateNul });
  await check('a NUL after byte 8000 in a committed text blob fails', async () => {
    const r = await verdict(nul, 'late-nul.txt');
    if (r.ok || !/NUL byte in text file at byte 12000/.test(r.out)) throw new Error('missed NUL: ' + r.out);
  });

  const prose = repo('prose', {
    'literal.md': 'Use the \\n separator here.\n',
    'code.md': 'Text here.\n\n\`\`\`js\nconst s = "\\n";\n\`\`\`\n',
  });
  await check('a literal escape in committed prose fails', async () => {
    const r = await verdict(prose, 'literal.md');
    if (r.ok || !/literal escape/.test(r.out)) throw new Error('missed literal escape: ' + r.out);
  });
  await check('an escape inside a fenced code block passes', async () => {
    const r = await verdict(prose, 'code.md');
    if (!r.ok) throw new Error('code span was read as prose: ' + r.out);
  });

  const binaryExt = repo('binary-ext', { 'shot.png': Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x00, 0x01]) });
  await check('a binary extension is skipped, even with a NUL byte', async () => {
    const r = await verdict(binaryExt, 'shot.png');
    if (!r.ok) throw new Error('binary was scanned: ' + r.out);
  });

  await check('an empty ctx finds committed files and passes cleanly', async () => {
    const r = await mod.run(clean, {}, {});
    if (!r.ok) throw new Error('empty ctx failed: ' + r.out);
  });
  await check('with no ctx.run a real committed finding still fails', async () => {
    const r = await mod.run(bom, {}, {});
    if (r.ok || !/UTF-8 BOM/.test(r.out)) throw new Error('missing ctx.run hid the finding: ' + JSON.stringify(r));
  });
  await check('a broken ctx.run returns a check error instead of throwing', async () => {
    const r = await mod.run(bom, {}, { run: () => { throw new Error('boom'); } });
    if (!r.ok || !/^check error: boom/.test(r.out)) throw new Error('bad error boundary: ' + JSON.stringify(r));
  });

  // Checkout conversion is silent: git can legitimately turn i/lf into
  // w/crlf (core.autocrlf) or leave it w/lf (eol=lf attribute).
  const autocrlf = repo('autocrlf', { 'lines.txt': 'alpha\nbeta\ngamma\n' });
  writeFileSync(join(autocrlf, 'lines.txt'), 'alpha\r\nbeta\r\ngamma\r\n', 'utf8');
  await check('an all-CRLF worktree over an LF blob produces no note', async () => {
    const r = await mod.run(autocrlf, {}, {});
    if (!r.ok || /worktree differs/.test(r.out)) throw new Error('checkout conversion was reported: ' + r.out);
  });

  const eolLf = repo('eol-lf', { 'lines.txt': 'alpha\nbeta\ngamma\n' });
  writeFileSync(join(eolLf, 'lines.txt'), 'alpha\nbeta\nchanged\n', 'utf8');
  await check('an all-LF worktree over an LF blob produces no note', async () => {
    const r = await mod.run(eolLf, {}, {});
    if (!r.ok || /worktree differs/.test(r.out)) throw new Error('LF worktree was reported: ' + r.out);
  });
  // The nathwn12-brand shape: LF blob, mixed worktree created by a tool.
  const drift = repo('drift', { 'lines.txt': 'alpha\nbeta\ngamma\n' });
  writeFileSync(join(drift, 'lines.txt'), 'alpha\r\nbeta\ngamma\n', 'utf8');
  await check('a mixed worktree over an LF blob is only a note', async () => {
    const r = await mod.run(drift, {}, {});
    if (!r.ok) throw new Error('worktree drift failed the gate: ' + r.out);
    if (!/worktree differs from HEAD in 1 files/.test(r.out) || !/lines\.txt: w\/mixed \(1 CRLF, 2 LF\)/.test(r.out)) throw new Error('bad note: ' + r.out);
  });

  // Staged change: the index and worktree differ from HEAD; the verdict is
  // still the committed bytes, never the staging-area or worktree content.
  const staged = repo('staged', { 'config.json': '{"ok": true}\n' });
  writeFileSync(join(staged, 'config.json'), Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('{"staged": true}\n', 'utf8')]));
  git(staged, 'add', 'config.json');
  writeFileSync(join(staged, 'config.json'), '{"worktree": true}\r\n{"second": true}\n', 'utf8');
  await check('a staged/index-and-worktree change is judged from the committed blob', async () => {
    const r = await mod.run(staged, {}, {});
    if (!r.ok) throw new Error('staged fixture failed: ' + r.out);
    if (!/config\.json: w\/mixed/.test(r.out)) throw new Error('no divergence note: ' + r.out);
  });

  const many = [];
  for (let i = 1; i <= 210; i += 1) many.push('line ' + i + ([12, 88, 140].includes(i) ? '\r\n' : '\n'));
  const longMixed = repo('long-mixed', { 'long-mixed.txt': many.join('') });
  await check('a 210-line committed LF file with three CRLF lines reports counts and lines', async () => {
    const r = await verdict(longMixed, 'long-mixed.txt');
    if (r.ok || !/3 CRLF, 207 LF/.test(r.out) || !/first at lines 12, 88, 140/.test(r.out)) throw new Error('bad verdict: ' + r.out);
  });

  const capped = [];
  for (let i = 1; i <= 20; i += 1) capped.push('x' + (i <= 7 ? '\r\n' : '\n'));
  const capRepo = repo('cap', { 'cap.txt': capped.join('') });
  await check('the reported line list is capped at five with +N more', async () => {
    const r = await verdict(capRepo, 'cap.txt');
    if (r.ok || !/\+2 more/.test(r.out)) throw new Error('bad cap: ' + r.out);
  });

  const payload = Buffer.concat([
    Buffer.from([0x50, 0x46, 0x4C, 0x58, 0x01, 0x00, 0x02, 0x00, 0x00]),
    Buffer.from([0x63, 0x61, 0x66, 0xC3, 0x83, 0xC2, 0xA9, 0x0D, 0x0A, 0x78, 0x0A]),
  ]);
  const attrRepo = repo('binary-attr', { '.gitattributes': '*.pflx -text\n', 'sample.pflx': payload });
  await check('a -text fixture is skipped by the authoritative git binary signal', async () => {
    const r = await mod.run(attrRepo, {}, {});
    if (!r.ok || !/skipped 1 binary file/.test(r.out)) throw new Error('binary fixture was read: ' + JSON.stringify(r));
  });
  const noAttrRepo = repo('binary-noattr', { 'sample.pflx': payload });
  await check('a NUL-bearing fixture with no attribute is skipped too', async () => {
    const r = await mod.run(noAttrRepo, {}, {});
    if (!r.ok || !/skipped 1 binary file/.test(r.out)) throw new Error('binary fixture was read: ' + JSON.stringify(r));
  });
  await check('the NUL-in-first-8000 heuristic skips without git metadata', async () => {
    const r = await mod.run(noAttrRepo, {}, ctx(noAttrRepo, ['sample.pflx']));
    if (!r.ok || !/skipped 1 binary file/.test(r.out)) throw new Error('heuristic failed: ' + JSON.stringify(r));
  });

  const family = repo('bom-family', Object.fromEntries(
    [['sln', 'sln'], ['csproj', 'csproj'], ['cs', 'cs'], ['config', 'config'], ['settings', 'settings'], ['manifest', 'manifest']]
      .map(([name, ext]) => [name + '.' + ext, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('content\n', 'utf8')])]),
  ));
  await check('Visual Studio/MSBuild files may carry a UTF-8 BOM', async () => {
    for (const name of ['sln.sln', 'csproj.csproj', 'cs.cs', 'config.config', 'settings.settings', 'manifest.manifest']) {
      const r = await verdict(family, name);
      if (!r.ok) throw new Error(name + ' BOM failed: ' + r.out);
    }
  });
  await check('a BOM-free C# source still passes', async () => {
    const free = repo('cs-free', { 'free.cs': 'namespace Sample;\n' });
    const r = await verdict(free, 'free.cs');
    if (!r.ok) throw new Error('BOM-free C# failed: ' + r.out);
  });
  const forbidden = repo('bom-forbidden', Object.fromEntries(
    [['bom.json', '{}\n'], ['bom.ts', 'export const x = 1;\n']]
      .map(([name, body]) => [name, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(body, 'utf8')])]),
  ));
  await check('a UTF-8 BOM in JSON and TypeScript still fails', async () => {
    for (const name of ['bom.json', 'bom.ts']) {
      const r = await verdict(forbidden, name);
      if (r.ok || !/UTF-8 BOM/.test(r.out)) throw new Error(name + ' BOM missed: ' + r.out);
    }
  });
  await check('ctx.included overrides ctx.tracked', async () => {
    const r = await mod.run(bom, {}, { tracked: ['bom.txt'], included: ['clean.txt'] });
    if (!r.ok) throw new Error('included was ignored: ' + r.out);
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
