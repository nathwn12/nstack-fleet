#!/usr/bin/env node
// Compare the workstation toolchain to policy/tools.json - the one pin source
// checkup.yml reads. Diagnosis only: no installs, no network, no edits.
//
//   node bin/tools-doctor.mjs [--strict] [--json]
//
// Default exit is 0 even with drift: a workstation may deliberately lag.
// --strict turns any SKEW or MISSING into exit 1; --json emits a machine-readable
// report. A `minimums` map in the policy flags a tool that runs but is too old
// to trust: below-minimum is SKEW even when the tool matches its pin.
// TOOLS_DOCTOR_POLICY / TOOLS_DOCTOR_NPM_BIN override the two paths so the test
// can point this script at a fixture without copying it.

import { readFileSync } from 'node:fs';
import { join, dirname, delimiter } from 'node:path';
import { execFileSync } from 'node:child_process';

const strict = process.argv.includes('--strict');
const asJson = process.argv.includes('--json');

const REPO = join(import.meta.dirname, '..');
const POLICY = process.env.TOOLS_DOCTOR_POLICY || join(REPO, 'policy', 'tools.json');
const NPM_BIN = process.env.TOOLS_DOCTOR_NPM_BIN || join(REPO, '.github', 'ci', 'node_modules', '.bin');

// A few tools do not print a bare version. Keep the quirks in one table so the
// comparison below stays dumb: every parser captures a numeric version only.
const PARSERS = {
  node: /^v?(\d+(?:\.\d+)*)/,                        // v22.14.0
  typos: /typos(?:-cli)?\s+v?(\d+(?:\.\d+)*)/i,     // typos-cli 1.52.2
  actionlint: /v?(\d+(?:\.\d+)*)/,                   // v1.7.12, then a build banner
  shellcheck: /version:\s*(\d+(?:\.\d+)*)/i,         // multi-line banner
  'markdownlint-cli2': /markdownlint-cli2\s+v?(\d+(?:\.\d+)*)/i, // NOT the markdownlint runtime version later on the line
  oxlint: /version:\s*(\d+(?:\.\d+)*)/i,             // Version: 1.95.0
  biome: /version:\s*(\d+(?:\.\d+)*)/i,              // Version: 2.6.9
  publint: /publint,\s*v?(\d+(?:\.\d+)*)/i,          // publint, 0.3.25
};
const DEFAULT_PARSER = /v?(\d+(?:\.\d+)*)/;

// Node is pinned by major (policy says "22"), everything else by full version.
function matches(local, pinned) {
  const parts = pinned.split('.');
  if (parts.length === 1) return local.split('.')[0] === parts[0];
  return local === pinned;
}

// Split a numeric version into integer segments. Any non-integer segment (a
// prerelease tag, a range, ...) means we cannot order two versions confidently,
// so return null and let the caller fall back to the pin comparison alone.
function segments(value) {
  const nums = [];
  for (const part of String(value).split('.')) {
    if (!/^\d+$/.test(part)) return null;
    nums.push(Number(part));
  }
  return nums;
}

// -1 / 0 / 1, or null when either side is not confidently orderable. Missing
// segments count as zero, so "20" and "20.0.0" compare equal.
function compareVersions(a, b) {
  const left = segments(a);
  const right = segments(b);
  if (!left || !right) return null;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const x = left[i] ?? 0;
    const y = right[i] ?? 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

function versionOf(name, binDir) {
  if (!/^[A-Za-z0-9@._-]+$/.test(name)) return null;
  const env = { ...process.env };
  if (binDir) env.PATH = binDir + delimiter + (env.PATH || '');
  try {
    // Windows needs a shell to resolve the .cmd shims npm installs in .bin.
    const out = execFileSync(name, [name === 'actionlint' ? '-version' : '--version'], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 20000,
      shell: process.platform === 'win32',
    });
    const match = String(out).match(PARSERS[name] || DEFAULT_PARSER);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function measure(name, pinnedValue, binDir, minimums) {
  const pinned = String(pinnedValue);
  const hasMinimum = Object.prototype.hasOwnProperty.call(minimums, name);
  const minimum = hasMinimum ? String(minimums[name]) : null;
  const local = versionOf(name, binDir);
  const result = { name, local, pinned };
  if (hasMinimum) result.minimum = minimum;
  if (local === null) {
    result.state = 'MISSING';
    return result;
  }
  // Only a confident ordering counts as below-minimum. On an unorderable
  // version the tool stays ok/SKEW on the pin comparison alone.
  const belowMinimum = minimum !== null && compareVersions(local, minimum) === -1;
  result.state = belowMinimum || !matches(local, pinned) ? 'SKEW' : 'ok';
  if (result.state === 'SKEW') result.reason = belowMinimum ? 'below minimum' : 'differs from pin';
  // A non-orderable value in the policy is a config typo, not a real-world
  // prerelease: say so even though the floor cannot be applied. Only the
  // minimum is checked here, so an unorderable local/pinned version keeps the
  // old silent fallback.
  if (hasMinimum && segments(minimum) === null) {
    result.reason = result.reason ? result.reason + ', minimum not orderable' : 'minimum not orderable';
  }
  return result;
}

let policy;
try {
  policy = JSON.parse(readFileSync(POLICY, 'utf8'));
} catch (err) {
  process.stderr.write('tools-doctor: cannot read ' + POLICY + ': ' + err.message + '\n');
  process.exit(2);
}

const minimums = policy.minimums && typeof policy.minimums === 'object' ? policy.minimums : {};
const tools = [];
for (const name of ['node', 'typos', 'actionlint', 'ruff', 'zizmor', 'shellcheck']) {
  if (Object.prototype.hasOwnProperty.call(policy, name)) tools.push(measure(name, policy[name], null, minimums));
}
for (const [name, pinned] of Object.entries(policy.npm || {})) {
  tools.push(measure(name, pinned, NPM_BIN, minimums));
}

const skew = tools.filter((tool) => tool.state !== 'ok').length;
if (asJson) {
  console.log(JSON.stringify({ tools, skew }));
} else {
  for (const tool of tools) {
    const min = tool.minimum === undefined
      ? ''
      : ' min=' + tool.minimum + (tool.reason && tool.reason.includes('minimum not orderable') ? ' (not orderable, ignored)' : '');
    console.log(tool.name + ' local=' + (tool.local ?? '-') + ' pinned=' + tool.pinned + min + ' ' + tool.state);
  }
}
process.exit(strict && skew > 0 ? 1 : 0);
