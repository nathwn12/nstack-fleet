#!/usr/bin/env node
// Standalone tests for bin/checks/go.mjs. Fixtures only; no real repo needed.
//   node test/go.test.mjs

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cp = require('node:child_process');
const go = (await import('../bin/checks/go.mjs')).default;
const TMP_PREFIX = 'fleet-go-check-' + process.pid + '-';
let failures = 0;
let passed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ok    ' + name);
  } catch (err) {
    failures += 1;
    console.log('  FAIL  ' + name);
    console.log('        ' + String(err.message).split('\n').slice(0, 4).join('\n        '));
  }
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function makeCtx({ tracked, path, slow = false, tools = {} } = {}) {
  const ctx = { slow };
  if (tracked !== undefined) ctx.tracked = tracked;
  ctx.run = async (cmd, args, opts = {}) => {
    if (Object.prototype.hasOwnProperty.call(tools, cmd)) return tools[cmd](args, opts);
    try {
      const out = execFileSync(cmd, args, {
        cwd: opts.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env: path ? { ...process.env, PATH: path } : process.env, windowsHide: true,
      });
      return { ok: true, out: String(out).trim() };
    } catch (err) {
      if (err.code === 'ENOENT') return { ok: true, out: 'skipped: ' + cmd + ' not on PATH' };
      const text = String(err.stdout || '') + String(err.stderr || '') || String(err.message);
      return { ok: false, out: text.trim() };
    }
  };
  return ctx;
}

function tmpSnapshot() {
  return readdirSync(tmpdir()).filter((n) => n.startsWith(TMP_PREFIX)).sort().join('|');
}

const root = mkdtempSync(join(tmpdir(), 'fleet-go-tests-'));
const emptyPath = mkdtempSync(join(tmpdir(), 'fleet-go-nopath-'));

// Blobs are LF; crlf files are then overwritten in the working tree only.
function makeRepo(name, files, crlf = []) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, ...rel.split('/'));
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body, 'utf8');
  }
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, '-c', 'core.autocrlf=false', 'add', '-A');
  git(dir, '-c', 'core.autocrlf=false', '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'fixture');
  for (const rel of crlf) {
    const full = join(dir, ...rel.split('/'));
    writeFileSync(full, readFileSync(full, 'utf8').replace(/\n/g, '\r\n'), 'utf8');
  }
  return dir;
}

function facts(dir) {
  const files = git(dir, 'ls-files').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/\\/g, '/'));
  return { go: files.some((f) => f === 'go.mod' || f.endsWith('/go.mod')), files };
}

try {
  console.log('go check');

  await check('contract fields and manifest detect from tracked files', () => {
    if (go.name !== 'go' || go.tier !== 'fast' || go.advisory !== false || go.portable !== true) throw new Error('bad metadata');
    if (!go.detect({ files: ['sub/go.mod'] })) throw new Error('nested go.mod not detected');
    if (go.detect({ files: ['README.md'] })) throw new Error('detected without a manifest');
  });

  const mod = 'module fixture\n\ngo 1.22\n';
  const bad = makeRepo('bad', { 'go.mod': mod, 'bad.go': 'package main\nfunc  main( ) {}\n' });
  const good = makeRepo('good', { 'go.mod': mod, 'good.go': 'package main\n\nfunc main() {}\n' });

  await check('an unformatted blob fails and names the file', async () => {
    const res = await go.run(bad, facts(bad), makeCtx());
    if (res.ok !== false || !res.out.includes('bad.go')) throw new Error('expected named failure, got ' + JSON.stringify(res));
  });

  await check('a formatted blob passes', async () => {
    const res = await go.run(good, facts(good), makeCtx());
    if (res.ok !== true) throw new Error('expected pass, got ' + JSON.stringify(res));
  });

  const crlf = makeRepo('crlf', { 'go.mod': mod, 'good.go': 'package main\n\nfunc main() {}\n' }, ['good.go']);
  await check('LF blob with CRLF working tree passes; no litter, status unchanged', async () => {
    if (git(crlf, 'cat-file', 'blob', 'HEAD:good.go').includes('\r')) throw new Error('blob is not LF');
    if (!readFileSync(join(crlf, 'good.go'), 'utf8').includes('\r\n')) throw new Error('working tree is not CRLF');
    const before = tmpSnapshot();
    const status = git(crlf, 'status', '--porcelain');
    const res = await go.run(crlf, facts(crlf), makeCtx());
    if (res.ok !== true) throw new Error('CRLF working tree invented a finding: ' + JSON.stringify(res));
    if (tmpSnapshot() !== before) throw new Error('temp directory left behind');
    if (git(crlf, 'status', '--porcelain') !== status) throw new Error('repo status changed');
  });

  const crlfBad = makeRepo('crlf-bad', { 'go.mod': mod, 'bad.go': 'package main\nfunc  main( ) {}\n' }, ['bad.go']);
  await check('a genuinely bad blob still fails through a CRLF working tree', async () => {
    const res = await go.run(crlfBad, facts(crlfBad), makeCtx());
    if (res.ok !== false || !res.out.includes('bad.go')) throw new Error('bad blob passed: ' + JSON.stringify(res));
  });

  const shallow = makeRepo('shallow', {
    'go.mod': mod,
    'sub/go.mod': mod,
    'sub/inner.go': 'package main\nfunc  inner( ) {}\n',
  });
  await check('the shallowest manifest wins over a nested one', async () => {
    const res = await go.run(shallow, facts(shallow), makeCtx());
    if (res.ok !== false || !res.out.includes('sub/inner.go')) throw new Error('shallowest root missed drift: ' + JSON.stringify(res));
  });

  const siblings = makeRepo('siblings', {
    'a/go.mod': mod,
    'a/bad.go': 'package main\nfunc  a( ) {}\n',
    'b/go.mod': mod,
    'b/bad.go': 'package main\nfunc  b( ) {}\n',
  });
  await check('sibling manifests each run and merge findings', async () => {
    const res = await go.run(siblings, facts(siblings), makeCtx());
    if (res.ok !== false) throw new Error('expected failure, got ' + JSON.stringify(res));
    if (!res.out.includes('a/bad.go') || !res.out.includes('b/bad.go')) throw new Error('not merged: ' + res.out);
  });

  await check('50 blobs use one cat-file --batch invocation', async () => {
    const files = { 'go.mod': mod };
    for (let i = 0; i < 50; i++) files['f' + String(i).padStart(2, '0') + '.go'] = 'package main\n\nfunc f' + i + '() {}\n';
    const dir = makeRepo('many', files);
    const realSpawn = cp.spawnSync;
    const batches = [];
    cp.spawnSync = function (cmd, args, opts) {
      if (cmd === 'git' && args.includes('cat-file')) batches.push(String((opts && opts.input) || ''));
      return realSpawn.apply(this, arguments);
    };
    try {
      const res = await go.run(dir, facts(dir), makeCtx());
      if (res.ok !== true) throw new Error('run failed: ' + JSON.stringify(res));
      if (batches.length !== 1) throw new Error('cat-file spawned ' + batches.length + ' times');
      const lines = batches[0].split('\n').filter(Boolean);
      if (lines.length !== 50 || !lines.every((l) => l.startsWith('HEAD:f'))) throw new Error('batch carried ' + lines.length + ' names');
    } finally {
      cp.spawnSync = realSpawn;
    }
  });

  // Windows cannot create a newline filename, so feed it as a tracked path.
  // The helper must reject it before it can corrupt the batch stream.
  await check('newline and leading-dash paths are skipped with notes', async () => {
    const d = { go: true, files: ['go.mod', 'good.go', 'bad\nname.go', '-dash.go'] };
    const res = await go.run(good, d, makeCtx());
    if (res.ok !== true) throw new Error('skipped paths failed the gate: ' + JSON.stringify(res));
    if (!/newline/.test(res.out) || !/leading dash/.test(res.out)) throw new Error('notes missing: ' + res.out);
  });

  await check('no manifest returns the skip path', async () => {
    const res = await go.run(bad, { files: ['README.md'] }, makeCtx());
    if (res.ok !== true || !/skipped:/.test(res.out)) throw new Error('expected skip, got ' + JSON.stringify(res));
  });

  await check('gofmt missing returns ok with a skipped note', async () => {
    const res = await go.run(bad, facts(bad), makeCtx({ path: emptyPath }));
    if (res.ok !== true || !/skipped:.*gofmt/.test(res.out)) throw new Error('bad skip: ' + JSON.stringify(res));
  });

  await check('slow go vet is advisory and never fails', async () => {
    const ctx = makeCtx({ slow: true, tools: { go: () => ({ ok: false, out: 'vet: something is wrong' }) } });
    const res = await go.run(good, facts(good), ctx);
    if (res.ok !== true || !/advisory/.test(res.out)) throw new Error('vet blocked: ' + JSON.stringify(res));
  });
  const fixtureGo = makeRepo('fixture-go', {
    'go.mod': mod,
    'good.go': 'package main\n\nfunc main() {}\n',
    'fixtures/x/go.mod': mod,
    'fixtures/x/bad.go': 'package main\nfunc  bad( ) {}\n',
  });
  await check('a fixture go.mod is skipped and named', async () => {
    const res = await go.run(fixtureGo, facts(fixtureGo), makeCtx());
    if (res.ok !== true) throw new Error('fixture failed the repo: ' + JSON.stringify(res));
    if (!res.out.includes('fixtures/x/go.mod') || !/segment fixtures/.test(res.out)) throw new Error('skip note missing: ' + res.out);
  });

  await check('gofmt drift fails but a gofmt tool error is only a note', async () => {
    const drift = await go.run(bad, facts(bad), makeCtx({ tools: { gofmt: () => ({ ok: true, out: 'bad.go' }) } }));
    if (drift.ok !== false || !drift.out.includes('bad.go')) throw new Error('drift missed: ' + JSON.stringify(drift));
    const err = await go.run(bad, facts(bad), makeCtx({ tools: { gofmt: () => ({ ok: false, out: 'bad.go:3:1: expected declaration, found x' }) } }));
    if (err.ok !== true || !/^check error:/.test(err.out)) throw new Error('tool error blocked: ' + JSON.stringify(err));
  });

} finally {
  rmSync(root, { recursive: true, force: true });
  rmSync(emptyPath, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
