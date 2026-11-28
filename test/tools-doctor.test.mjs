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
try {
  mkdirSync(join(root, 'policy'), { recursive: true });
  mkdirSync(join(root, 'stubs'), { recursive: true });
  writeFileSync(
    join(root, 'policy', 'tools.json'),
    JSON.stringify({ $comment: 'fixture', npm: { stubcli: '1.2.3' } }, null, 2),
    'utf8',
  );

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
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
