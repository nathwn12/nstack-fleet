#!/usr/bin/env node
// Standalone tests for bin/tools-doctor.mjs. Fixtures only: no network, no installs.
//   node test/tools-doctor.test.mjs

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const HERE = import.meta.dirname;
const DOCTOR = join(HERE, '..', 'bin', 'tools-doctor.mjs');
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

function doctor(root, args = []) {
  try {
    const out = execFileSync(process.execPath, [DOCTOR, ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        TOOLS_DOCTOR_POLICY: join(root, 'policy', 'tools.json'),
        TOOLS_DOCTOR_NPM_BIN: join(root, 'stubs'),
      },
    });
    return { status: 0, out };
  } catch (err) {
    return { status: err.status ?? 1, out: String(err.stdout || '') + String(err.stderr || '') };
  }
}

// A stub that prints a version and nothing else. On Windows the doctor runs
// through a shell so PATHEXT resolves the .cmd shim, just like an npm .bin dir.
function stub(root, version) {
  const file = process.platform === 'win32' ? join(root, 'stubs', 'stubcli.cmd') : join(root, 'stubs', 'stubcli');
  writeFileSync(
    file,
    process.platform === 'win32'
      ? '@echo stubcli ' + version + '\r\n'
      : '#!/bin/sh\necho "stubcli ' + version + '"\n',
    'utf8',
  );
  if (process.platform !== 'win32') chmodSync(file, 0o755);
  return file;
}

const root = mkdtempSync(join(tmpdir(), 'fleet-doctor-test-'));

// Rewrite the fixture policy per case. The default keeps the original shape
// (an empty minimums map), so the six baseline cases keep their exact lines.
function writePolicy({ npm = { stubcli: '1.2.3' }, minimums = {} } = {}) {
  writeFileSync(
    join(root, 'policy', 'tools.json'),
    JSON.stringify({ $comment: 'fixture', minimums, npm }, null, 2),
    'utf8',
  );
}

try {
  mkdirSync(join(root, 'policy'), { recursive: true });
  mkdirSync(join(root, 'stubs'), { recursive: true });
  writePolicy();

  console.log('tools-doctor');

  check('a matching stub reports ok and exits 0', () => {
    stub(root, '1.2.3');
    const r = doctor(root);
    if (r.status !== 0) throw new Error('exit ' + r.status + ': ' + r.out);
    if (!/^stubcli local=1\.2\.3 pinned=1\.2\.3 ok$/m.test(r.out)) throw new Error(r.out);
  });

  check('a different version reports SKEW but still exits 0', () => {
    stub(root, '9.9.9');
    const r = doctor(root);
    if (r.status !== 0) throw new Error('exit ' + r.status + ': ' + r.out);
    if (!/^stubcli local=9\.9\.9 pinned=1\.2\.3 SKEW$/m.test(r.out)) throw new Error(r.out);
  });

  check('--strict fails on skew', () => {
    const r = doctor(root, ['--strict']);
    if (r.status !== 1) throw new Error('expected exit 1, got ' + r.status + ': ' + r.out);
  });

  check('an absent tool reports MISSING', () => {
    rmSync(
      process.platform === 'win32' ? join(root, 'stubs', 'stubcli.cmd') : join(root, 'stubs', 'stubcli'),
      { force: true },
    );
    const r = doctor(root);
    if (r.status !== 0) throw new Error('exit ' + r.status + ': ' + r.out);
    if (!/^stubcli local=- pinned=1\.2\.3 MISSING$/m.test(r.out)) throw new Error(r.out);
  });

  check('--json has the documented shape', () => {
    const r = doctor(root, ['--json']);
    const report = JSON.parse(r.out);
    if (!Array.isArray(report.tools) || typeof report.skew !== 'number') throw new Error(r.out);
    const tool = report.tools.find((entry) => entry.name === 'stubcli');
    if (!tool) throw new Error('stubcli missing: ' + r.out);
    if (tool.local !== null || tool.pinned !== '1.2.3' || tool.state !== 'MISSING') {
      throw new Error(JSON.stringify(tool));
    }
    if (report.skew !== 1) throw new Error('skew was ' + report.skew);
  });

  check('--strict passes when every tool matches', () => {
    stub(root, '1.2.3');
    const r = doctor(root, ['--strict', '--json']);
    if (r.status !== 0) throw new Error('exit ' + r.status + ': ' + r.out);
    if (JSON.parse(r.out).skew !== 0) throw new Error('expected skew 0: ' + r.out);
  });

  check('a tool below its minimum is SKEW and names the minimum', () => {
    writePolicy({ minimums: { stubcli: '2.0.0' } });
    stub(root, '1.5.0');
    const r = doctor(root);
    if (r.status !== 0) throw new Error('exit ' + r.status + ': ' + r.out);
    if (!/^stubcli local=1\.5\.0 pinned=1\.2\.3 min=2\.0\.0 SKEW$/m.test(r.out)) throw new Error(r.out);
    const j = doctor(root, ['--json']);
    const tool = JSON.parse(j.out).tools.find((entry) => entry.name === 'stubcli');
    if (!tool || tool.state !== 'SKEW' || tool.reason !== 'below minimum' || tool.minimum !== '2.0.0') {
      throw new Error(j.out);
    }
  });

  check('a tool above its minimum but off its pin is plain SKEW', () => {
    writePolicy({ minimums: { stubcli: '1.0.0' } });
    stub(root, '9.9.9');
    const r = doctor(root);
    if (r.status !== 0) throw new Error('exit ' + r.status + ': ' + r.out);
    if (!/^stubcli local=9\.9\.9 pinned=1\.2\.3 min=1\.0\.0 SKEW$/m.test(r.out)) throw new Error(r.out);
    const j = doctor(root, ['--json']);
    const tool = JSON.parse(j.out).tools.find((entry) => entry.name === 'stubcli');
    if (!tool || tool.state !== 'SKEW' || tool.reason !== 'differs from pin') throw new Error(j.out);
  });

  check('a tool equal to its pin and above its minimum is ok', () => {
    writePolicy({ minimums: { stubcli: '1.0.0' } });
    stub(root, '1.2.3');
    const r = doctor(root);
    if (r.status !== 0) throw new Error('exit ' + r.status + ': ' + r.out);
    if (!/^stubcli local=1\.2\.3 pinned=1\.2\.3 min=1\.0\.0 ok$/m.test(r.out)) throw new Error(r.out);
    const j = doctor(root, ['--json']);
    const tool = JSON.parse(j.out).tools.find((entry) => entry.name === 'stubcli');
    if (!tool || tool.state !== 'ok') throw new Error(j.out);
  });

  check('--strict fails when a tool is below its minimum', () => {
    writePolicy({ minimums: { stubcli: '2.0.0' } });
    stub(root, '1.5.0');
    const r = doctor(root, ['--strict']);
    if (r.status !== 1) throw new Error('expected exit 1, got ' + r.status + ': ' + r.out);
    if (!/^stubcli local=1\.5\.0 pinned=1\.2\.3 min=2\.0\.0 SKEW$/m.test(r.out)) throw new Error(r.out);
  });

  check('a major-only minimum works: 18 is below, 23 is not', () => {
    writePolicy({ npm: { stubcli: '22' }, minimums: { stubcli: '20' } });
    stub(root, '18.0.0');
    let r = doctor(root, ['--json']);
    let tool = JSON.parse(r.out).tools.find((entry) => entry.name === 'stubcli');
    if (!tool || tool.state !== 'SKEW' || tool.reason !== 'below minimum' || tool.minimum !== '20') {
      throw new Error('18: ' + r.out);
    }
    stub(root, '23.0.0');
    r = doctor(root, ['--json']);
    tool = JSON.parse(r.out).tools.find((entry) => entry.name === 'stubcli');
    if (!tool || tool.state !== 'SKEW' || tool.reason !== 'differs from pin') {
      throw new Error('23: ' + r.out);
    }
  });

  check('a non-orderable minimum is reported but ignored for state', () => {
    writePolicy({ minimums: { stubcli: '^1.2' } });
    stub(root, '1.2.3');
    let r = doctor(root);
    if (r.status !== 0) throw new Error('exit ' + r.status + ': ' + r.out);
    if (!/^stubcli local=1\.2\.3 pinned=1\.2\.3 min=\^1\.2 \(not orderable, ignored\) ok$/m.test(r.out)) throw new Error(r.out);
    const j = doctor(root, ['--json']);
    const tool = JSON.parse(j.out).tools.find((entry) => entry.name === 'stubcli');
    if (!tool || tool.state !== 'ok' || tool.minimum !== '^1.2' || tool.reason !== 'minimum not orderable') {
      throw new Error(j.out);
    }
    // Exit still follows the pin comparison, not the broken minimum.
    r = doctor(root, ['--strict']);
    if (r.status !== 0) throw new Error('strict on pin match: ' + r.status + ': ' + r.out);
    stub(root, '9.9.9');
    r = doctor(root, ['--strict', '--json']);
    if (r.status !== 1) throw new Error('strict on pin mismatch: ' + r.status + ': ' + r.out);
    const skewTool = JSON.parse(r.out).tools.find((entry) => entry.name === 'stubcli');
    if (!skewTool || skewTool.state !== 'SKEW' || skewTool.reason !== 'differs from pin, minimum not orderable') {
      throw new Error(r.out);
    }
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
