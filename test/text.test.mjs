#!/usr/bin/env node
// Standalone tests for bin/checks/text.mjs. All fixtures are built in a temp
// directory; no test writes into the fleet repo.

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
function ctx(dir, tracked) { return { tracked, run: () => ({ ok: true, out: '' }) }; }
function initRepo(dir) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'fixture');
}
async function verdict(dir, rel) { return mod.run(dir, {}, ctx(dir, [rel])); }
function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'core.hooksPath=', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
}

const root = mkdtempSync(join(tmpdir(), 'fleet-text-'));
try {
  console.log('text');

  writeFileSync(join(root, 'clean.txt'), 'hello\nworld\n', 'utf8');
  await check('a clean file passes', async () => {
    const r = await verdict(root, 'clean.txt');
    if (!r.ok) throw new Error('clean file failed: ' + r.out);
  });

  writeFileSync(join(root, 'bom.txt'), Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('hello\n', 'utf8')]));
  await check('a UTF-8 BOM fails in a text file', async () => {
    const r = await verdict(root, 'bom.txt');
    if (r.ok || !/UTF-8 BOM/.test(r.out)) throw new Error('missed BOM: ' + r.out);
  });

  writeFileSync(join(root, 'bom.ps1'), Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('Write-Output "hi"\n', 'utf8')]));
  await check('a UTF-8 BOM passes in a PowerShell file', async () => {
    const r = await verdict(root, 'bom.ps1');
    if (!r.ok) throw new Error('PowerShell BOM failed: ' + r.out);
  });

  writeFileSync(join(root, 'utf16.txt'), Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from('h\0i\0', 'latin1')]));
  await check('a UTF-16 BOM fails in any tracked file', async () => {
    const r = await verdict(root, 'utf16.txt');
    if (r.ok || !/UTF-16 BOM/.test(r.out)) throw new Error('missed UTF-16 BOM: ' + r.out);
  });

  writeFileSync(join(root, 'mixed.txt'), 'a\r\nb\nc\n', 'utf8');
  await check('mixed line endings fail', async () => {
    const r = await verdict(root, 'mixed.txt');
    if (r.ok || !/mixed line endings/.test(r.out)) throw new Error('missed mixed EOL: ' + r.out);
  });

  writeFileSync(join(root, 'crlf.txt'), 'a\r\nb\r\n', 'utf8');
  await check('uniform CRLF passes', async () => {
    const r = await verdict(root, 'crlf.txt');
    if (!r.ok) throw new Error('uniform CRLF failed: ' + r.out);
  });

  writeFileSync(join(root, 'mojibake.txt'), Buffer.from([0x63, 0x61, 0x66, 0xC3, 0x83, 0xC2, 0xA9, 0x0A]));
  await check('mojibake fails', async () => {
    const r = await verdict(root, 'mojibake.txt');
    if (r.ok || !/mojibake/.test(r.out)) throw new Error('missed mojibake: ' + r.out);
  });

  const lateNul = Buffer.from('a'.repeat(20000), 'ascii');
  lateNul[12000] = 0;
  writeFileSync(join(root, 'nul.txt'), lateNul);
  await check('a NUL byte after byte 8000 in a text file fails', async () => {
    const r = await verdict(root, 'nul.txt');
    if (r.ok || !/NUL byte in text file at byte 12000/.test(r.out)) throw new Error('missed NUL: ' + r.out);
  });

  writeFileSync(join(root, 'literal.md'), 'Use the \\n separator here.\n', 'utf8');
  await check('a literal escape in prose fails', async () => {
    const r = await verdict(root, 'literal.md');
    if (r.ok || !/literal escape/.test(r.out)) throw new Error('missed literal escape: ' + r.out);
  });

  writeFileSync(join(root, 'code.md'), 'Text here.\n\n```js\nconst s = "\\n";\n```\n', 'utf8');
  await check('an escape inside a fenced code block passes', async () => {
    const r = await verdict(root, 'code.md');
    if (!r.ok) throw new Error('code span was read as prose: ' + r.out);
  });

  writeFileSync(join(root, 'binary.png'), Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x00, 0x01]));
  await check('a binary extension is skipped, even with a NUL byte', async () => {
    const r = await verdict(root, 'binary.png');
    if (!r.ok) throw new Error('binary was scanned: ' + r.out);
  });

  // ctx.tracked is not there yet in the registry: the module must ask git
  // itself and still return a verdict, never a TypeError.
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', 'clean.txt', 'bom.ps1');
  git(root, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'fixture');
  await check('an empty ctx still finds tracked files and passes cleanly', async () => {
    const r = await mod.run(root, {}, {});
    if (!r.ok) throw new Error('empty ctx failed: ' + r.out);
  });

  const fallback = join(root, 'fallback');
  mkdirSync(fallback);
  writeFileSync(join(fallback, 'bad.txt'), Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('bad\n', 'utf8')]));
  git(fallback, 'init', '-q', '-b', 'main');
  git(fallback, 'add', 'bad.txt');
  git(fallback, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'fixture');
  await check('with no ctx.run the built-in git fallback still finds a real finding', async () => {
    const r = await mod.run(fallback, {}, {});
    if (r.ok || !/UTF-8 BOM/.test(r.out)) throw new Error('fallback missed the BOM: ' + JSON.stringify(r));
  });

  await check('a broken ctx.run returns a check error instead of throwing', async () => {
    const r = await mod.run(root, {}, { run: () => { throw new Error('boom'); } });
    if (!r.ok || !/^check error: boom/.test(r.out)) throw new Error('bad error boundary: ' + JSON.stringify(r));
  });

  // The estate commits LF blobs but checks out CRLF. One CRLF line inside an
  // otherwise LF working tree is corruption; a uniformly CRLF tree is legitimate.
  const eolRepo = join(root, 'eolrepo');
  mkdirSync(eolRepo);
  writeFileSync(join(eolRepo, 'lines.txt'), 'alpha\nbeta\ngamma\n', 'utf8');
  git(eolRepo, 'init', '-q', '-b', 'main');
  git(eolRepo, 'add', 'lines.txt');
  git(eolRepo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'fixture');
  writeFileSync(join(eolRepo, 'lines.txt'), 'alpha\r\nbeta\ngamma\n', 'utf8');
  await check('one CRLF line over an LF blob fails', async () => {
    const r = await mod.run(eolRepo, {}, {});
    if (r.ok || !/mixed line endings/.test(r.out)) throw new Error('mixed working tree passed: ' + JSON.stringify(r));
  });
  writeFileSync(join(eolRepo, 'lines.txt'), 'alpha\r\nbeta\r\ngamma\r\n', 'utf8');
  await check('uniform CRLF over an LF blob passes', async () => {
    const r = await mod.run(eolRepo, {}, {});
    if (!r.ok) throw new Error('autocrlf-shaped tree failed: ' + r.out);
  });

  const many = [];
  for (let i = 1; i <= 210; i += 1) {
    many.push('line ' + i + ([12, 88, 140].includes(i) ? '\r\n' : '\n'));
  }
  writeFileSync(join(root, 'long-mixed.txt'), many.join(''), 'utf8');
  await check('a 210-line LF file with three CRLF lines reports counts and locations', async () => {
    const r = await mod.run(root, {}, ctx(root, ['long-mixed.txt']));
    if (r.ok) throw new Error('mixed file passed: ' + r.out);
    if (!/3 CRLF, 207 LF/.test(r.out) || !/first at lines 12, 88, 140/.test(r.out)) throw new Error('bad verdict: ' + r.out);
  });

  const capped = [];
  for (let i = 1; i <= 20; i += 1) capped.push('x' + (i <= 7 ? '\r\n' : '\n'));
  writeFileSync(join(root, 'capped-mixed.txt'), capped.join(''), 'utf8');
  await check('the reported line list is capped at five with +N more', async () => {
    const r = await mod.run(root, {}, ctx(root, ['capped-mixed.txt']));
    if (r.ok || !/\+2 more/.test(r.out)) throw new Error('bad cap: ' + r.out);
  });

  // potflix's go-append-delta fixture shape: NUL at byte 9 plus mixed EOL and
  // mojibake inside. Both the git -text signal and the fallback must skip it.
  const payload = Buffer.concat([
    Buffer.from([0x50, 0x46, 0x4C, 0x58, 0x01, 0x00, 0x02, 0x00, 0x00]),
    Buffer.from([0x63, 0x61, 0x66, 0xC3, 0x83, 0xC2, 0xA9, 0x0D, 0x0A, 0x78, 0x0A]),
  ]);
  const attrRepo = join(root, 'binary-attr');
  mkdirSync(attrRepo);
  writeFileSync(join(attrRepo, '.gitattributes'), '*.pflx -text\n', 'utf8');
  writeFileSync(join(attrRepo, 'sample.pflx'), payload);
  initRepo(attrRepo);
  await check('a -text fixture is skipped by the authoritative git binary signal', async () => {
    const r = await mod.run(attrRepo, {}, {});
    if (!r.ok || !/skipped 1 binary file/.test(r.out)) throw new Error('binary fixture was read: ' + JSON.stringify(r));
  });

  const noAttrRepo = join(root, 'binary-noattr');
  mkdirSync(noAttrRepo);
  writeFileSync(join(noAttrRepo, 'sample.pflx'), payload);
  initRepo(noAttrRepo);
  await check('a NUL-bearing fixture with no attribute is skipped too', async () => {
    const r = await mod.run(noAttrRepo, {}, {});
    if (!r.ok || !/skipped 1 binary file/.test(r.out)) throw new Error('binary fixture was read: ' + JSON.stringify(r));
  });

  await check('the NUL-in-first-8000 heuristic also skips without git metadata', async () => {
    const r = await mod.run(noAttrRepo, {}, ctx(noAttrRepo, ['sample.pflx']));
    if (!r.ok || !/skipped 1 binary file/.test(r.out)) throw new Error('heuristic failed: ' + JSON.stringify(r));
  });

  for (const [name, ext] of [['sln-bom', 'sln'], ['csproj-bom', 'csproj'], ['cs-bom', 'cs'], ['app-config-bom', 'config'], ['settings-bom', 'settings'], ['app-manifest-bom', 'manifest']]) {
    writeFileSync(join(root, name + '.' + ext), Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('content\n', 'utf8')]));
  }
  await check('Visual Studio/MSBuild files may carry a UTF-8 BOM', async () => {
    for (const [name, ext] of [['sln-bom', 'sln'], ['csproj-bom', 'csproj'], ['cs-bom', 'cs'], ['app-config-bom', 'config'], ['settings-bom', 'settings'], ['app-manifest-bom', 'manifest']]) {
      const r = await verdict(root, name + '.' + ext);
      if (!r.ok) throw new Error(ext + ' BOM failed: ' + r.out);
    }
  });

  writeFileSync(join(root, 'bom-free.cs'), 'namespace Sample;\n', 'utf8');
  await check('a BOM-free C# source still passes', async () => {
    const r = await verdict(root, 'bom-free.cs');
    if (!r.ok) throw new Error('BOM-free C# failed: ' + r.out);
  });

  for (const [name, ext] of [['json-bom', 'json'], ['ts-bom', 'ts']]) {
    writeFileSync(join(root, name + '.' + ext), Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('{}\n', 'utf8')]));
  }
  await check('a UTF-8 BOM in JSON and TypeScript still fails', async () => {
    for (const [name, ext] of [['json-bom', 'json'], ['ts-bom', 'ts']]) {
      const r = await verdict(root, name + '.' + ext);
      if (r.ok || !/UTF-8 BOM/.test(r.out)) throw new Error(ext + ' BOM missed: ' + r.out);
    }
  });

  await check('ctx.included overrides ctx.tracked', async () => {
    const r = await mod.run(root, {}, { tracked: ['bom.txt'], included: ['clean.txt'] });
    if (!r.ok) throw new Error('included was ignored: ' + r.out);
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
