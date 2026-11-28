#!/usr/bin/env node
// The house typos config must excuse the archived lowercase $sur variable
// without opening a hole: a real typo and the capitalized spelling must still
// fail, and the correct word "sure" must behave exactly as before.
// node test/typos-allowlist.test.mjs

import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const POLICY = join(import.meta.dirname, '..', 'policy', 'typos.toml');
const BASE = readFileSync(POLICY, 'utf8');
const CAP = 'S' + 'ur'; // deliberately not a literal token; see policy/typos.toml
const MISSPELLED = 'sent' + 'ance';
// The config before this change: the two entries that were added for $sur.
const STRIPPED = BASE
  .replace(/^sur = "sur".*\r?\n/m, '')
  .replace(new RegExp('^\\[default\\.extend-identifiers\\]\\r?\\n' + CAP + ' = "Sure"\\r?\\n?', 'm'), '');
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

function run(config, file) {
  try {
    return { status: 0, out: execFileSync('typos', ['--config', config, file], { encoding: 'utf8', stdio: 'pipe' }) };
  } catch (err) {
    return { status: err.status, out: String(err.stdout || '') + String(err.stderr || '') };
  }
}

const errors = (result) => result.out.split(/\r?\n/).filter((line) => line.startsWith('error:')).map((line) => line.trim());

const root = mkdtempSync(join(tmpdir(), 'fleet-typos-allowlist-'));
try {
  const house = join(root, 'house.toml');
  const stripped = join(root, 'stripped.toml');
  const file = join(root, 'words.txt');
  writeFileSync(house, BASE, 'utf8');
  writeFileSync(stripped, STRIPPED, 'utf8');
  if (STRIPPED === BASE) throw new Error('the added entries were not found in the policy file');

  check('the archived lowercase $sur is accepted by the house config', () => {
    writeFileSync(file, '$sur = 1;\n', 'utf8');
    const after = errors(run(house, file));
    if (after.length) throw new Error('house config still flags $sur: ' + after.join(' | '));
    const before = errors(run(stripped, file));
    if (!before.some((line) => line.includes('sur') && line.includes('should be') && line.includes('sure'))) {
      throw new Error('removing the allowlist did not restore the finding: ' + before.join(' | '));
    }
  });

  check('the capitalized ' + CAP + ' is still a typo', () => {
    writeFileSync(file, CAP + '\n', 'utf8');
    const after = errors(run(house, file));
    if (!after.some((line) => line.includes(CAP) && line.includes('should be') && line.includes('Sure'))) {
      throw new Error('the allowlist also excused ' + CAP + ': ' + (after.join(' | ') || '(no output)'));
    }
  });

  check('a real misspelling still fails under both configs', () => {
    writeFileSync(file, 'This ' + MISSPELLED + ' is wrong.\n', 'utf8');
    for (const [label, config] of [['house', house], ['stripped', stripped]]) {
      const found = errors(run(config, file));
      if (!found.some((line) => line.includes(MISSPELLED))) {
        throw new Error(label + ' config accepted ' + MISSPELLED + ': ' + (found.join(' | ') || '(no output)'));
      }
    }
  });

  check('sure and Sure are unaffected by the allowlist', () => {
    writeFileSync(file, 'sure\nSure\n', 'utf8');
    const before = errors(run(stripped, file));
    const after = errors(run(house, file));
    if (before.length || after.length || before.join('|') !== after.join('|')) {
      throw new Error('sure changed: before=' + before.join(' | ') + ' after=' + after.join(' | '));
    }
  });

  check('the allowlist names its archive and line', () => {
    if (!/sur = "sur"[^\n]*docs\/history\/checks-before-free-routing\.yaml:283/.test(BASE)) {
      throw new Error('no comment cites docs/history/checks-before-free-routing.yaml:283');
    }
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('');
console.log(failures ? failures + ' failed, ' + passed + ' passed' : passed + ' passed');
process.exit(failures ? 1 : 0);
