#!/usr/bin/env node
// release-audit - answers 'is this repo coherent to release?' in one command.
//
//   node release-audit.mjs [repo] [--json] [--offline] [--base <ref>]
//
// Checks every place a version lives plus the registry the artifact ships to.
// Exit 1 on drift, naming the file and the two values that disagree.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const baseFlagIndex = args.indexOf('--base');
const baseEquals = args.find((x) => x.startsWith('--base='));
const baseRef = baseFlagIndex >= 0 ? args[baseFlagIndex + 1] : (baseEquals ? baseEquals.slice('--base='.length) : 'origin/main');
const positional = args.filter((x, i) => !x.startsWith('--') && !(baseFlagIndex >= 0 && i === baseFlagIndex + 1));
const repo = positional[0] || process.cwd();
const json = args.includes('--json');
const offline = args.includes('--offline');

const findings = [];
const add = (level, check, message) => findings.push({ level, check, message });

function sh(cmd, argv) {
  try {
    return execFileSync(cmd, argv, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return '';
  }
}

function readJson(file) {
  try { return JSON.parse(readFileSync(join(repo, file), 'utf8')); } catch { return null; }
}

const pkg = readJson('package.json');
const cargo = existsSync(join(repo, 'Cargo.toml')) ? readFileSync(join(repo, 'Cargo.toml'), 'utf8') : null;

let version = null;
let versionSource = null;
if (pkg && pkg.version) { version = pkg.version; versionSource = 'package.json'; }
const cargoVersion = cargo ? (/^version\s*=\s*"([^"]+)"/m.exec(cargo) || [])[1] : null;
if (!version && cargoVersion) { version = cargoVersion; versionSource = 'Cargo.toml'; }

if (!version) {
  add('skip', 'version', 'no package.json or Cargo.toml version; nothing to audit');
} else {
  if (pkg && pkg.version && cargoVersion && pkg.version !== cargoVersion) {
    add('error', 'version', 'package.json ' + pkg.version + ' != Cargo.toml ' + cargoVersion);
  }

  const tauri = readJson('src-tauri/tauri.conf.json');
  if (tauri && tauri.version && tauri.version !== version) {
    add('error', 'version', 'tauri.conf.json ' + tauri.version + ' != ' + versionSource + ' ' + version);
  }

  const lockPath = existsSync(join(repo, 'package-lock.json')) ? 'package-lock.json' : null;
  const lock = lockPath ? readJson(lockPath) : null;
  if (lock && pkg && pkg.name) {
    const entry = (lock.packages || {})[''] || {};
    if (entry.version && entry.version !== pkg.version) {
      add('error', 'lock', 'package-lock.json root ' + entry.version + ' != package.json ' + pkg.version + '; run npm install --package-lock-only');
    }
  }

  const cl = existsSync(join(repo, 'CHANGELOG.md')) ? readFileSync(join(repo, 'CHANGELOG.md'), 'utf8') : null;
  if (cl && !cl.includes(version)) {
    add('error', 'changelog', 'CHANGELOG.md has no entry for ' + version + '; the release notes will be wrong');
  }

  const tags = sh('git', ['tag', '--list', 'v' + version, version]);
  const head = sh('git', ['rev-parse', '--short', 'HEAD']);
  if (head && !tags) {
    add('warn', 'tag', 'no v' + version + ' tag yet');
  }
  if (tags && head) {
    const tagName = tags.split('\n')[0];
    const at = sh('git', ['rev-list', '-n1', '--abbrev-commit', tagName]);
    if (at && at !== head) add('warn', 'tag', tagName + ' points at ' + at + ', HEAD is ' + head);
  }

  if (pkg && pkg.name && pkg.private !== true && !offline) {
    try {
      const out = execFileSync('npm', ['view', pkg.name, 'versions', '--json'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 25000 });
      const parsed = JSON.parse(out);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      if (list.includes(pkg.version)) {
        add('error', 'registry', pkg.name + '@' + pkg.version + ' is already published; bump before releasing');
      }
      const latest = execFileSync('npm', ['view', pkg.name, 'version'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 25000 }).trim();
      if (latest && latest !== pkg.version) {
        add('info', 'registry', pkg.name + ' latest on npm is ' + latest + ', this repo is at ' + pkg.version);
      }
    } catch {
      add('skip', 'registry', 'npm view failed for ' + pkg.name + '; use --offline to silence');
    }
  }
}

if (pkg && !pkg.private) {
  try {
    execFileSync('publint', ['--strict'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
  } catch (err) {
    const out = ((err.stdout || '') + (err.stderr || '')).toString().trim();
    if (out) add('error', 'publint', out.split('\n').filter(Boolean).slice(0, 3).join(' | '));
  }
}

// GAPS #7: a conflict-resolving rebase can put an old dependency pin back
// without anybody noticing, because an old SHA looks as valid as a new one.
// Read the current workflow files for SHA discipline, then compare each pin
// with the same action in the base ref. Commit messages mentioning the action
// mark a deliberate bump, so those are notes rather than errors.
const WORKFLOW_DIR = '.github/workflows/';
const workflowFiles = sh('git', ['ls-files', '-z', '--', WORKFLOW_DIR]).split('\0').filter(Boolean);
const shortRef = (ref) => (/^[0-9a-f]{40}$/i.test(ref) ? ref.slice(0, 7) : ref);

const reusableWorkflow = (action, ref) =>
  ref === 'main' && /^nathwn12\/[^/\s]+\/.github\/workflows\/.+$/.test(action);

function usesLines(text) {
  const found = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const m = /^\s*-?\s*uses:\s*(.+?)\s*$/.exec(raw);
    if (!m) return;
    let value = m[1].split(/\s+#/)[0].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!value || value.includes('$' + '{{') || value.startsWith('./') || value.startsWith('docker://')) return;
    const at = value.lastIndexOf('@');
    if (at < 1) return;
    const action = value.slice(0, at);
    const ref = value.slice(at + 1);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_.-]+)+$/.test(action)) return;
    if (!/^[^\s@]+$/.test(ref)) return;
    found.push({ action, ref, line: i + 1, value });
  });
  return found;
}

// One git process for all objects at a ref: 10 workflows stay well under a second.
function readBlobs(ref, paths) {
  const out = new Map();
  if (!paths.length) return out;
  let buf;
  try {
    buf = execFileSync('git', ['cat-file', '--batch'], {
      cwd: repo,
      input: paths.map((p) => ref + ':' + p).join('\n') + '\n',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {
    return out;
  }
  let pos = 0;
  let i = 0;
  while (pos < buf.length && i < paths.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    // --batch answers in input order and reports the resolved blob id, so the
    // path must come from the request, not from the header.
    const path = paths[i++];
    const bits = buf.subarray(pos, nl).toString('utf8').split(' ');
    pos = nl + 1;
    if (bits[1] === 'missing') { out.set(path, null); continue; }
    const size = Number(bits[2]);
    if (!Number.isFinite(size)) break;
    out.set(path, buf.subarray(pos, pos + size).toString('utf8'));
    pos += size + 1;
  }
  return out;
}

const present = workflowFiles.filter((f) => existsSync(join(repo, f)));
for (const file of present) {
  let text;
  try { text = readFileSync(join(repo, file), 'utf8'); } catch { continue; }
  for (const u of usesLines(text)) {
    if (reusableWorkflow(u.action, u.ref) || /^[0-9a-f]{40}$/i.test(u.ref)) continue;
    add('error', 'pins', file + ':' + u.line + ' uses ' + u.value + ' is not SHA-pinned');
  }
}

const baseSha = sh('git', ['rev-parse', '--verify', '--quiet', baseRef + '^{commit}']);
if (!baseSha) {
  add('note', 'pins', 'no base ref; pin comparison skipped');
} else {
  const baseTexts = readBlobs(baseSha, present);
  const headTexts = readBlobs('HEAD', present);
  const log = sh('git', ['log', '--format=%B', baseSha + '..HEAD']).toLowerCase();
  for (const file of present) {
    const baseText = baseTexts.get(file);
    const headText = headTexts.get(file);
    if (!baseText || !headText) continue; // new here or gone here: not a revert
    const pins = (text) => {
      const map = new Map();
      for (const u of usesLines(text)) if (!map.has(u.action)) map.set(u.action, u.ref);
      return map;
    };
    const basePins = pins(baseText);
    for (const [action, headRef] of pins(headText)) {
      if (!basePins.has(action)) continue; // moved in or added: not a revert
      const basePin = basePins.get(action);
      if (basePin === headRef) continue;
      if (log.includes(action.toLowerCase())) {
        add('note', 'pins', 'intentional: ' + action);
      } else {
        add('error', 'pins', 'pin differs from base: ' + file + ' uses ' + action + ' base=' + shortRef(basePin) + ' head=' + shortRef(headRef));
      }
    }
  }
}

const errors = findings.filter((f) => f.level === 'error');
if (json) {
  console.log(JSON.stringify({ repo, version, versionSource, ok: errors.length === 0, findings }, null, 2));
} else {
  console.log('release-audit: ' + repo);
  console.log('  version ' + (version || '(none)') + ' from ' + (versionSource || '(none)'));
  for (const f of findings) console.log('  ' + f.level.padEnd(5) + ' ' + f.check.padEnd(10) + ' ' + f.message);
  console.log('');
  console.log(errors.length === 0 ? 'release-audit: coherent' : 'release-audit: ' + errors.length + ' blocking problem(s)');
}
process.exit(errors.length ? 1 : 0);
