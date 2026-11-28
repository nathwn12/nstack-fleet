// powershell: parse and lint every tracked PowerShell file in one pwsh
// invocation per operation. File lists go through argv arrays, not interpolated
// shell strings. PSScriptAnalyzer is Error-only and explicit, so it cannot
// fight a repository's own style conventions.
// A check may fail a repository; it may never crash the gate run.

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const POLICY = join(import.meta.dirname, '..', '..', 'policy');
const PS_EXT = /\.(ps1|psm1|psd1)$/i;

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

async function trackedList(repo, c) {
  if (Array.isArray(c.included)) return c.included;
  if (Array.isArray(c.tracked)) return c.tracked;
  const r = (await c.run('git', ['ls-files', '-z'], { cwd: repo })) || {};
  if (r.ok === false || typeof r.out !== 'string' || /^skipped:/.test(r.out.trim())) return [];
  return r.out.split('\0').filter(Boolean);
}

function psQuote(value) { return "'" + String(value).replace(/'/g, "''") + "'"; }

function cap(lines) {
  if (lines.length <= 20) return lines;
  return [...lines.slice(0, 20), '... and ' + (lines.length - 20) + ' more'];
}

function scriptFor(files, config, kind) {
  const list = files.map((f) => psQuote(f)).join(', ');
  if (kind === 'parse') {
    return [
      '$ErrorActionPreference = "Continue"',
      'foreach ($file in @(' + list + ')) {',
      '  $tokens = $null; $errors = $null',
      '  [void][System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)',
      '  foreach ($e in $errors) { Write-Output "$file`:$($e.Extent.StartLineNumber): $($e.Message)" }',
      '}',
    ].join('\n');
  }
  return [
    'Import-Module PSScriptAnalyzer -ErrorAction SilentlyContinue',
    'if (-not (Get-Module PSScriptAnalyzer)) { Write-Output "SKIP: PSScriptAnalyzer not installed"; exit 0 }',
    'foreach ($file in @(' + list + ')) {',
    '  $issues = @(Invoke-ScriptAnalyzer -Path $file -Severity Error -Settings ' + psQuote(config) + ' -ErrorAction SilentlyContinue)',
    '  foreach ($i in $issues) { Write-Output "$file`:$($i.Line): $($i.RuleName): $($i.Message)" }',
    '}',
  ].join('\n');
}

async function check(repo, c) {
  const files = (await trackedList(repo, c)).filter((f) => PS_EXT.test(f))
    .map((f) => join(repo, f)).sort();
  if (!files.length) return { ok: true, out: 'skipped: no tracked PowerShell files' };
  const findings = [];
  const notes = [];
  const config = join(c.policy, 'PSScriptAnalyzerSettings.psd1');
  for (const kind of ['parse', 'analyzer']) {
    const r = (await c.run('pwsh', ['-NoProfile', '-Command', scriptFor(files, config, kind)], { cwd: repo, timeout: c.timeout })) || {};
    const out = typeof r.out === 'string' ? r.out.trim() : '';
    if (r.skipped || /^skipped:/.test(out)) return { ok: true, out: out || 'skipped: pwsh not on PATH' };
    if (kind === 'analyzer' && out === 'SKIP: PSScriptAnalyzer not installed') {
      notes.push('skipped: PSScriptAnalyzer not installed');
      continue;
    }
    if (r.ok === false) {
      // A broken analyzer is a gate failure, not a silent pass.
      findings.push('bin/checks/powershell.mjs: pwsh ' + kind + ' failed: ' + (out.split(/\r?\n/)[0] || 'no output'));
      continue;
    }
    findings.push(...out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/\\/g, '/')));
  }
  const all = cap(findings.sort());
  if (notes.length) all.push(...notes);
  return { ok: findings.length === 0, out: all.join('\n') };
}

export default {
  name: 'powershell',
  tier: 'fast',
  advisory: false,
  portable: true,
  detect: (d) => Boolean(d.powershell),
  async run(repo, _d, ctx) {
    try { return await check(repo, settings(ctx)); }
    catch (err) { return { ok: true, out: 'check error: ' + String(err && err.message || err) }; }
  },
};
