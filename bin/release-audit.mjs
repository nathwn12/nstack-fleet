#!/usr/bin/env node
// release-audit - answers 'is this repo coherent to release?' in one command.
//
//   node release-audit.mjs [repo] [--json] [--offline]
//
// Checks every place a version lives plus the registry the artifact ships to.
// Exit 1 on drift, naming the file and the two values that disagree.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const positional = process.argv.slice(2).filter((x) => !x.startsWith('--'));
const repo = positional[0] || process.cwd();
const json = process.argv.includes('--json');
const offline = process.argv.includes('--offline');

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
