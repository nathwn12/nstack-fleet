// blob: size gate over git's object view of HEAD, so working-tree build output
// cannot masquerade as a tracked blob. LFS pointer files stay out of the count.
// A check may fail a repository; it may never crash the gate run.

import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const POLICY = join(import.meta.dirname, '..', '..', 'policy');
const HARD = 20 * 1024 * 1024;
const NOTE = 2 * 1024 * 1024;

function builtInRun(cmd, args, opts) {
  const o = opts || {};
  try {
    const r = spawnSync(cmd, args, { cwd: o.cwd, encoding: 'utf8', windowsHide: true, timeout: o.timeout || 120000 });
    if (r.error && r.error.code === 'ENOENT') return { ok: true, out: 'skipped: ' + cmd + ' not on PATH' };
    if (r.error) return { ok: false, out: String(r.error.message) };
    return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
  } catch (err) {
    return { ok: false, out: String(err && err.message || err) };
  }
}

function settings(ctx) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  return {
    run: typeof c.run === 'function' ? c.run.bind(c) : builtInRun,
    tracked: c.tracked,
    slow: Boolean(c.slow),
    policy: c.policy || POLICY,
    timeout: c.slow ? 300000 : 120000,
  };
}

function cap(lines) {
  if (lines.length <= 20) return lines;
  return [...lines.slice(0, 20), '... and ' + (lines.length - 20) + ' more'];
}

function mb(bytes) { return (bytes / 1024 / 1024).toFixed(1) + ' MB'; }

function extension(file) {
  const base = file.slice(file.lastIndexOf('/') + 1);
  const i = base.lastIndexOf('.');
  return i < 0 ? '(none)' : base.slice(i).toLowerCase();
}

// A path in .gitattributes with filter=lfs is a pointer in git, not a blob.
function lfsPatterns(repo) {
  const file = join(repo, '.gitattributes');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split(/\r?\n/)
    .map((line) => line.split(/\s+/))
    .filter((parts) => parts.length > 1 && parts.slice(1).some((a) => a === 'filter=lfs'))
    .map((parts) => parts[0]);
}

function escapeRe(s) {
  let out = '';
  for (const ch of s) out += /[A-Za-z0-9]/.test(ch) ? ch : '\\' + ch;
  return out;
}

function isLfsPath(file, patterns) {
  return patterns.some((pattern) => {
    const p = pattern.replace(/^\//, '');
    const f = file.replace(/^\//, '');
    if (!p.includes('*') && !p.includes('?')) return f === p || f.endsWith('/' + p);
    const re = new RegExp('^' + escapeRe(p).replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$');
    return re.test(f);
  });
}

async function check(repo, c) {
  const r = (await c.run('git', ['ls-tree', '-r', '-l', 'HEAD'], { cwd: repo, timeout: c.timeout })) || {};
  const out = typeof r.out === 'string' ? r.out : '';
  if (r.skipped || /^skipped:/.test(out.trim())) return { ok: true, out: out.trim() || 'skipped: git not on PATH' };
  if (r.ok === false) return { ok: false, out: 'git ls-tree: ' + (out.split(/\r?\n/)[0] || 'failed') };
  const allowed = Array.isArray(c.tracked) ? new Set(c.tracked) : null;
  const lfs = lfsPatterns(repo);
  const rows = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^\S+\s+\S+\s+\S+\s+(\d+)\t(.*)$/.exec(line);
    if (!m) continue;
    const size = Number(m[1]);
    const file = m[2];
    if (size < NOTE) continue;
    if (allowed && !allowed.has(file)) continue;
    if (isLfsPath(file, lfs)) continue;
    rows.push({ file, size });
  }
  rows.sort((a, b) => b.size - a.size);
  const hard = rows.filter((row) => row.size > HARD)
    .map((row) => row.file + ': ' + mb(row.size) + ' tracked blob (over 20 MB)');
  const notes = rows.filter((row) => row.size <= HARD)
    .map((row) => row.file + ': ' + mb(row.size) + ' ' + extension(row.file) + ' blob (2-20 MB)');
  if (notes.length) notes.unshift('note: ' + notes.length + ' tracked blob(s) between 2 and 20 MB; largest offenders:');
  return { ok: hard.length === 0, out: cap(hard.sort()).concat(notes.slice(0, 6)).join('\n') };
}

export default {
  name: 'blob',
  tier: 'fast',
  advisory: false,
  portable: true,
  detect: () => true,
  async run(repo, _d, ctx) {
    try { return await check(repo, settings(ctx)); }
    catch (err) { return { ok: true, out: 'check error: ' + String(err && err.message || err) }; }
  },
};
