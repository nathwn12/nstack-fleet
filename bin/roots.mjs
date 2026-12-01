#!/usr/bin/env node

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FALLBACK_ROOTS = [
  'Q:/PROJECTS/GAMING/public',
  'Q:/PROJECTS/GAMING/private',
  'Q:/PROJECTS/PERSONAL/public',
  'Q:/PROJECTS/PERSONAL/private',
];
export const CONFIG_NAME = 'fleet.local.json';

const clean = (list) => [...new Set(list
  .map((v) => String(v).trim())
  .filter(Boolean)
  .map((v) => v.replace(/[\\/]+$/, '')))];

export function resolveRoots({ explicit = [], env = process.env, fleetDir } = {}) {
  const given = clean(explicit);
  if (given.length) return { roots: given, source: 'explicit' };

  const modern = env.NSTACK_ROOTS;
  const legacy = env.NSTACK_FLEET_ROOTS;
  if (modern && modern.trim()) {
    return { roots: clean(modern.split(delimiter)), source: 'env' };
  }
  if (legacy && legacy.trim()) {
    return { roots: clean(legacy.split('|')), source: 'env-legacy' };
  }

  if (fleetDir) {
    try {
      const local = JSON.parse(readFileSync(join(fleetDir, CONFIG_NAME), 'utf8'));
      const roots = clean(Array.isArray(local.roots) ? local.roots : []);
      if (roots.length) return { roots, source: 'config' };
    } catch {
    }
  }

  return { roots: [...FALLBACK_ROOTS], source: 'fallback' };
}

// CLI mode: the POSIX pre-push hook cannot parse JSON, so it reads one root
// per line. Compare real paths: the installed fleet is a junction, and Node
// resolves it for import.meta.url but not for argv[1]. A raw string compare
// silently produced no roots and un-gated every managed push.
const samePath = (a, b) => String(a).replace(/\\/g, '/') === String(b).replace(/\\/g, '/');
const entry = process.argv[1] && existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : null;
if (entry && samePath(realpathSync(fileURLToPath(import.meta.url)), entry)) {
  const argv = process.argv.slice(2);
  const explicit = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root' && argv[i + 1]) explicit.push(argv[++i]);
  }
  const fleetDir = process.env.NSTACK_FLEET_HOME || join(import.meta.dirname, '..');
  const result = resolveRoots({ explicit, env: process.env, fleetDir });
  console.log(argv.includes('--json') ? JSON.stringify(result) : result.roots.join('\n'));
}
