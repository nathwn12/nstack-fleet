#!/usr/bin/env node
// Standalone tests for bin/checks/rust.mjs. Fixtures only; no compiling.
//   node test/rust.test.mjs

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const rust = (await import('../bin/checks/rust.mjs')).default;
const TMP_PREFIX = 'fleet-rust-check-' + process.pid + '-';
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

function makeCtx({ path, slow = false, tools = {} } = {}) {
  const ctx = { slow };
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

const root = mkdtempSync(join(tmpdir(), 'fleet-rust-tests-'));
const emptyPath = mkdtempSync(join(tmpdir(), 'fleet-rust-nopath-'));
const manifest = '[package]\nname = "fleet-fixture"\nversion = "0.1.0"\nedition = "2021"\n';
const badRs = 'fn  main( ) { println!("hi"); }\n';
const goodRs = 'fn main() {\n    println!("hi");\n}\n';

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
  return { rust: files.some((f) => f === 'Cargo.toml' || f.endsWith('/Cargo.toml')), files };
}

try {
  console.log('rust check');

  await check('contract fields and manifest detect from tracked files', () => {
    if (rust.name !== 'rust' || rust.tier !== 'fast' || rust.advisory !== false || rust.portable !== true) throw new Error('bad metadata');
    if (!rust.detect({ files: ['rust/Cargo.toml'] })) throw new Error('nested Cargo.toml not detected');
    if (rust.detect({ files: ['README.md'] })) throw new Error('detected without a manifest');
  });

  const bad = makeRepo('bad', { 'Cargo.toml': manifest, 'src/main.rs': badRs });
  const good = makeRepo('good', { 'Cargo.toml': manifest, 'src/main.rs': goodRs });

  await check('differing formatting in the blob fails', async () => {
    const res = await rust.run(bad, facts(bad), makeCtx());
    if (res.ok !== false) throw new Error('expected failure, got ' + JSON.stringify(res));
  });

  await check('formatted blob passes', async () => {
    const res = await rust.run(good, facts(good), makeCtx());
    if (res.ok !== true) throw new Error('expected pass, got ' + JSON.stringify(res));
  });

  const crlf = makeRepo('crlf', { 'Cargo.toml': manifest, 'src/main.rs': goodRs }, ['src/main.rs']);
  await check('LF blob with CRLF working tree passes; no litter, status unchanged', async () => {
    if (git(crlf, 'cat-file', 'blob', 'HEAD:src/main.rs').includes('\r')) throw new Error('blob is not LF');
    if (!readFileSync(join(crlf, 'src/main.rs'), 'utf8').includes('\r\n')) throw new Error('working tree is not CRLF');
    const before = tmpSnapshot();
    const status = git(crlf, 'status', '--porcelain');
    const res = await rust.run(crlf, facts(crlf), makeCtx());
    if (res.ok !== true) throw new Error('CRLF working tree invented a finding: ' + JSON.stringify(res));
    if (tmpSnapshot() !== before) throw new Error('temp directory left behind');
    if (git(crlf, 'status', '--porcelain') !== status) throw new Error('repo status changed');
  });

  const sub = makeRepo('sub', { 'rust/Cargo.toml': manifest, 'rust/src/main.rs': badRs });
  await check('Cargo.toml in rust/ is detected and drift keeps the subdir path', async () => {
    const d = facts(sub);
    if (!rust.detect(d)) throw new Error('subdir manifest not detected');
    const res = await rust.run(sub, d, makeCtx());
    if (res.ok !== false || !res.out.includes('rust/src/main.rs')) throw new Error('subdir path missing: ' + JSON.stringify(res));
  });

  // Windows cannot create a newline filename; supply it as a tracked path.
  await check('a newline path is skipped with a note, not mis-parsed', async () => {
    const d = { rust: true, files: ['Cargo.toml', 'src/main.rs', 'src/bad\nname.rs'] };
    const res = await rust.run(good, d, makeCtx());
    if (res.ok !== true) throw new Error('skipped path failed the gate: ' + JSON.stringify(res));
    if (!/newline/.test(res.out)) throw new Error('note missing: ' + res.out);
  });

  await check('no manifest returns the skip path', async () => {
    const res = await rust.run(bad, { files: ['README.md'] }, makeCtx());
    if (res.ok !== true || !/skipped:/.test(res.out)) throw new Error('expected skip, got ' + JSON.stringify(res));
  });

  await check('cargo missing returns ok with a skipped note', async () => {
    const res = await rust.run(bad, facts(bad), makeCtx({ path: emptyPath }));
    if (res.ok !== true || !/skipped:.*cargo/.test(res.out)) throw new Error('bad skip: ' + JSON.stringify(res));
  });

  await check('--all workspace error falls back to plain --check', async () => {
    const seen = [];
    const ctx = makeCtx({ tools: { cargo: (args) => {
      seen.push(args.join(' '));
      if (args.includes('--all')) return { ok: false, out: 'error: --all requires a workspace' };
      return { ok: true, out: '' };
    } } });
    const res = await rust.run(good, facts(good), ctx);
    if (res.ok !== true || !seen.some((s) => s === 'fmt --check')) throw new Error('fallback failed: ' + JSON.stringify(res) + ' ' + seen.join(' | '));
  });

  await check('slow clippy is advisory and never fails', async () => {
    const ctx = makeCtx({ slow: true, tools: { cargo: (args) => (args[0] === 'clippy' ? { ok: false, out: 'warning: lint fired' } : { ok: true, out: '' }) } });
    const res = await rust.run(good, facts(good), ctx);
    if (res.ok !== true || !/advisory/.test(res.out)) throw new Error('clippy blocked: ' + JSON.stringify(res));
  });
  const wsFiles = {
    'Cargo.toml': '[package]\nname = "root"\nversion = "0.1.0"\nedition = "2021"\n\n[workspace]\nmembers = ["crate"]\n',
    'crate/Cargo.toml': manifest,
    'src/lib.rs': 'pub fn root() {}\n',
    'crate/src/lib.rs': 'pub fn hi() {}\n',
    'fixtures/repo-layout/ecosystem/Cargo.toml': manifest,
    'fixtures/repo-layout/ecosystem/rust-toolchain.toml': '[toolchain]\n',
  };
  const ws = makeRepo('workspace-fixture', wsFiles);
  await check('fixture manifests and toolchains are reported but not run', async () => {
    const ctx = makeCtx();
    const realRun = ctx.run;
    let fmtCalls = 0;
    ctx.run = (cmd, args, opts) => {
      if (cmd === 'cargo' && args[0] === 'fmt') fmtCalls += 1;
      return realRun(cmd, args, opts);
    };
    const res = await rust.run(ws, facts(ws), ctx);
    if (res.ok !== true) throw new Error('fixture caused a verdict: ' + JSON.stringify(res));
    if (!res.out.includes('fixtures/repo-layout/ecosystem/Cargo.toml') || !/segment fixtures/.test(res.out)) {
      throw new Error('skipped manifest not named: ' + res.out);
    }
    if (fmtCalls !== 1) throw new Error('formatter invoked ' + fmtCalls + ' times');
  });

  const wsBad = makeRepo('workspace-fixture-bad', { ...wsFiles, 'crate/src/lib.rs': badRs });
  await check('real drift fails while the fixture stays a note', async () => {
    const res = await rust.run(wsBad, facts(wsBad), makeCtx());
    if (res.ok !== false) throw new Error('drift passed: ' + JSON.stringify(res));
    const diffs = res.out.split(/\r?\n/).filter((l) => l.startsWith('Diff in '));
    if (!diffs.some((l) => l.includes('crate/src/lib.rs'))) throw new Error('drift file missing: ' + res.out);
    if (diffs.some((l) => l.includes('fixtures/'))) throw new Error('fixture reported as drift: ' + res.out);
  });

  const vendored = makeRepo('vendored', {
    'Cargo.toml': '[package]\nname = "root"\nversion = "0.1.0"\nedition = "2021"\n\n[workspace]\n',
    'src/main.rs': goodRs,
    'vendor/foo/Cargo.toml': manifest,
    'vendor/foo/src/lib.rs': badRs,
    'third_party/bar/Cargo.toml': manifest,
    'third_party/bar/src/lib.rs': badRs,
  });
  await check('vendor and third_party manifests are never run', async () => {
    const res = await rust.run(vendored, facts(vendored), makeCtx());
    if (res.ok !== true) throw new Error('vendored drift failed the repo: ' + JSON.stringify(res));
    if (!res.out.includes('vendor/foo/Cargo.toml') || !res.out.includes('third_party/bar/Cargo.toml')) {
      throw new Error('skipped manifests not named: ' + res.out);
    }
    if (/Diff in/.test(res.out)) throw new Error('vendored file was formatted: ' + res.out);
  });

  await check('a cargo tool error is a note, not a verdict', async () => {
    const ctx = makeCtx({ tools: { cargo: () => ({ ok: false, out: "error: could not parse override file: 'rust-toolchain.toml': missing toolchain properties" }) } });
    const res = await rust.run(good, facts(good), ctx);
    if (res.ok !== true || !/^check error: error: could not parse/.test(res.out)) throw new Error('tool error blocked: ' + JSON.stringify(res));
  });

} finally {
  rmSync(root, { recursive: true, force: true });
  rmSync(emptyPath, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
