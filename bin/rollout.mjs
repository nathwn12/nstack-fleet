#!/usr/bin/env node
// rollout - put the fleet gate into every repository, one file at a time.
//
//   node rollout.mjs --root <path>  override discovery roots (repeatable)
//   node rollout.mjs --dry-run     show what would change
//   node rollout.mjs --apply       write the workflow and commit it locally
//   node rollout.mjs --apply --push  also push (needs confirmation)
//
// The caller file is deliberately tiny: policy lives in nathwn12/nstack-fleet,
// so changing a rule never means editing 40 repositories.

import { existsSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveRoots } from './roots.mjs';

// Same chain as checkup: explicit --root, NSTACK_ROOTS, a gitignored local
// config, then the built-in fallback. See bin/roots.mjs.
const SKIP = new Set(['archive', 'src', 'nstack-fleet']);

const WF = [
  'name: checkup',
  '',
  'on:',
  '  pull_request:',
  '  push:',
  '    branches: [main]',
  '  workflow_dispatch:',
  '',
  'permissions:',
  '  contents: read',
  '',
  'jobs:',
  '  checkup:',
  '    uses: nathwn12/nstack-fleet/.github/workflows/checkup.yml@main',
  ''
].join('\n');

const argv = process.argv.slice(2);
const explicit = argv.reduce((acc, x, i) => (x === '--root' && argv[i + 1] ? [...acc, argv[i + 1]] : acc), []);
const roots = resolveRoots({ explicit, env: process.env, fleetDir: join(import.meta.dirname, '..') }).roots;
const apply = argv.includes('--apply');
const push = argv.includes('--push');

function sh(cwd, cmd, argv) {
  const r = spawnSync(cmd, argv, { cwd, encoding: 'utf8', windowsHide: true });
  return { ok: r.status === 0, out: ((r.stdout || '') + (r.stderr || '')).trim() };
}

const repos = [];
for (const root of roots) {
  if (!existsSync(root)) continue;
  for (const name of readdirSync(root)) {
    if (SKIP.has(name)) continue;
    const full = join(root, name);
    try { if (!statSync(full).isDirectory()) continue; } catch { continue; }
    if (existsSync(join(full, '.git'))) repos.push(full);
  }
}

const changed = [];
for (const repo of repos) {
  const file = join(repo, '.github', 'workflows', 'checkup.yml');
  if (existsSync(file)) continue;
  const dirty = sh(repo, 'git', ['status', '--porcelain']).out;
  changed.push({ repo, dirty: dirty.split('\n').filter(Boolean).length });
  if (!apply) continue;
  mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
  writeFileSync(file, WF);
  sh(repo, 'git', ['add', '.github/workflows/checkup.yml']);
  sh(repo, 'git', ['-c', 'user.name=nathwn12', '-c', 'user.email=nathwn12@users.noreply.github.com', 'commit', '-q', '-m', 'ci(checkup): run the fleet gate on every pull request', '--no-verify']);
  // A new repository must also record its starting debt, or the gate opens red.
  sh(repo, 'node', [join(import.meta.dirname, 'checkup.mjs'), '--here', '--baseline']);
}

for (const c of changed) console.log((apply ? 'written ' : 'would write ') + basename(c.repo) + (c.dirty ? '  (' + c.dirty + ' uncommitted files left alone)' : ''));
console.log('');
console.log(changed.length + ' repo(s) ' + (apply ? 'updated' : 'need the caller workflow') + ' of ' + repos.length);
if (apply && push) console.log('push each with: git -C <repo> push');
