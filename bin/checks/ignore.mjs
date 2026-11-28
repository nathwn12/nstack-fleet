// ignore: tracked files that the repository's own ignore rules would leave
// out. Those are committed build output or secrets, not source.
// A check may fail a repository; it may never crash the gate run.

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const POLICY = join(import.meta.dirname, '..', '..', 'policy');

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

async function check(repo, c) {
  const r = (await c.run('git', ['ls-files', '-i', '-c', '--exclude-standard'], { cwd: repo, timeout: c.timeout })) || {};
  const out = typeof r.out === 'string' ? r.out : '';
  if (r.skipped || /^skipped:/.test(out.trim())) return { ok: true, out: out.trim() || 'skipped: git not on PATH' };
  if (r.ok === false) return { ok: false, out: 'git ls-files: ' + (out.split(/\r?\n/)[0] || 'failed') };
  const allowed = Array.isArray(c.tracked) ? new Set(c.tracked) : null;
  const hits = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).sort();
  const scoped = allowed ? hits.filter((f) => allowed.has(f)) : hits;
  if (!scoped.length) return { ok: true, out: '' };
  return { ok: false, out: cap(scoped.map((f) => f + ': tracked but ignored by .gitignore')).join('\n') };
}

export default {
  name: 'ignore',
  tier: 'fast',
  advisory: false,
  portable: true,
  detect: () => true,
  async run(repo, _d, ctx) {
    try { return await check(repo, settings(ctx)); }
    catch (err) { return { ok: true, out: 'check error: ' + String(err && err.message || err) }; }
  },
};
