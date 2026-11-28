// secrets: gitleaks over tracked content only. ctx.tracked is mirrored into
// a temp directory so an untracked .cache file - including an earlier report
// from this checker - can never be read or reported as a finding.
// The gitleaks JSON report lives in a separate os.tmpdir() directory.
// A check may fail a repository; it may never crash the gate run.

import { mkdtempSync, mkdirSync, copyFileSync, statSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname, relative } from 'node:path';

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
    included: c.included,
    tracked: c.tracked,
    slow: Boolean(c.slow),
    policy: c.policy || POLICY,
    timeout: c.slow ? 300000 : 120000,
  };
}

// The registry supplies ctx.tracked; until it does, ask git once. A failed
// listing is an empty repo view, never a thrown TypeError.
async function trackedList(repo, c) {
  if (Array.isArray(c.included)) return c.included;
  if (Array.isArray(c.tracked)) return c.tracked;
  const r = (await c.run('git', ['ls-files', '-z'], { cwd: repo })) || {};
  if (r.ok === false || typeof r.out !== 'string' || /^skipped:/.test(r.out.trim())) return [];
  return r.out.split('\0').filter(Boolean);
}

async function mirrorTracked(repo, c, mirror) {
  for (const raw of await trackedList(repo, c)) {
    const rel = String(raw).replace(/\\/g, '/');
    if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split('/').includes('..')) continue;
    const source = join(repo, rel);
    try { if (!statSync(source).isFile()) continue; } catch { continue; }
    const target = join(mirror, rel);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target); // byte-exact, including CRLF and BOM
  }
}

function cap(lines) {
  if (lines.length <= 20) return lines;
  return [...lines.slice(0, 20), '... and ' + (lines.length - 20) + ' more'];
}

async function check(repo, c) {
  const mirror = mkdtempSync(join(tmpdir(), 'fleet-secrets-src-'));
  const reportDir = mkdtempSync(join(tmpdir(), 'fleet-secrets-report-'));
  const report = join(reportDir, 'report.json');
  try {
    await mirrorTracked(repo, c, mirror);
    const r = (await c.run('gitleaks', [
      'detect', '--no-git', '--source', mirror,
      '--config', join(c.policy, 'gitleaks.toml'), '--redact', '--no-banner',
      '--exit-code', '0', '--report-format', 'json', '--report-path', report,
    ], { cwd: repo, timeout: c.timeout })) || {};
    const out = typeof r.out === 'string' ? r.out.trim() : '';
    if (r.skipped || /^skipped:/.test(out)) return { ok: true, out: out || 'skipped: gitleaks not on PATH' };
    if (r.ok === false) return { ok: false, out: 'gitleaks: ' + (out || 'failed').split(/\r?\n/).filter(Boolean).slice(-3).join(' | ') };
    let findings;
    try { findings = JSON.parse(readFileSync(report, 'utf8')); }
    catch (err) { return { ok: false, out: 'gitleaks: unreadable report (' + err.message + ')' }; }
    const lines = findings.map((f) => {
      const file = String(f.File || '').replace(/\\/g, '/');
      const rel = relative(mirror.replace(/\\/g, '/'), file).replace(/\\/g, '/');
      const path = rel.startsWith('..') ? file : rel;
      return path + ':' + (f.StartLine ?? 0) + ' ' + (f.RuleID || 'unknown-rule');
    }).sort();
    if (!lines.length) return { ok: true, out: '' };
    return { ok: false, out: cap(lines).join('\n') };
  } finally {
    rmSync(mirror, { recursive: true, force: true });
    rmSync(reportDir, { recursive: true, force: true });
  }
}

export default {
  name: 'secrets',
  tier: 'fast',
  advisory: false,
  portable: false, // the CI install step is a later seam
  detect: () => true,
  async run(repo, _d, ctx) {
    try { return await check(repo, settings(ctx)); }
    catch (err) { return { ok: true, out: 'check error: ' + String(err && err.message || err) }; }
  },
};
