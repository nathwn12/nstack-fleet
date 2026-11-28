// text: byte-level hygiene over committed text blobs, never the worktree.
// The mojibake table, prose mask and literal-escape rule are ported from the
// harness's scripts/text-guard.mjs so this gate finds the same corruption the
// owner otherwise fixes by hand. CRLF-only files are fine: only mixing fails.
// A check may fail a repository; it may never crash the gate run.

import { statSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { mirrorBlobs } from './_git-blobs.mjs';

const MAX_BYTES = 2 * 1024 * 1024;
const POLICY = join(import.meta.dirname, '..', '..', 'policy');
const BINARY = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'ico', 'webp', 'pdf', 'zip', 'gz',
  'exe', 'dll', 'node', 'wasm', 'woff', 'woff2', 'ttf', 'otf',
  'mp3', 'wav', 'ogg', 'mp4', 'webm', 'pdb',
]);
// Visual Studio/MSBuild write a BOM in these file families by design; older
// csc needs it for non-ASCII, and stripping it is undone on the next save.
const BOM_OK = new Set([
  'sln', 'csproj', 'props', 'targets', 'vcxproj', 'resx', 'cs',
  'config', 'settings', 'manifest',
  'ps1', 'psm1', 'psd1',
]);
// Ordered so a shorter match never splits a longer one (text-guard.mjs).
const MOJIBAKE = [
  { pattern: /\u00E2\u20AC\u2122/g, label: '\\u00E2\\u20AC\\u2122' },
  { pattern: /\u00E2\u20AC\u0153/g, label: '\\u00E2\\u20AC\\u0153' },
  { pattern: /\u00E2\u20AC\u009D/g, label: '\\u00E2\\u20AC\\u009D' },
  { pattern: /\u00E2\u20AC\u0022/g, label: '\\u00E2\\u20AC\\u0022' },
  { pattern: /\u00E2\u20AC\u201D/g, label: '\\u00E2\\u20AC\\u201D' },
  { pattern: /\u00E2\u20AC\u201C/g, label: '\\u00E2\\u20AC\\u201C' },
  { pattern: /\u00E2\u20AC\u2026/g, label: '\\u00E2\\u20AC\\u2026' },
  { pattern: /\u00C3\u00A9/g, label: '\\u00C3\\u00A9' },
  { pattern: /\u00C3\u00A8/g, label: '\\u00C3\\u00A8' },
  { pattern: /\u00C3\u00E2/g, label: '\\u00C3\\u00E2' },
  { pattern: /\u00C3\u00A4/g, label: '\\u00C3\\u00A4' },
  { pattern: /\u00C3\u00B6/g, label: '\\u00C3\\u00B6' },
  { pattern: /\u00C3\u00BC/g, label: '\\u00C3\\u00BC' },
  { pattern: /\u00C3\u00B1/g, label: '\\u00C3\\u00B1' },
  { pattern: /\u00C2[ \u00A0]+(?=[^\p{L}\p{N}\s])/gu, label: '\\u00C2 before punctuation' },
];
const PRAGMA_FILE = /text-guard:ignore-file\b/;
const PRAGMA_INLINE = /text-guard:ignore(?!-file)\b/;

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
  };
}

// The registry supplies ctx.tracked; before it does, ask git once. A failed
// listing is an empty repo view, never a thrown TypeError.
async function trackedList(repo, c) {
  if (Array.isArray(c.included)) return c.included;
  if (Array.isArray(c.tracked)) return c.tracked;
  const r = (await c.run('git', ['ls-files', '-z'], { cwd: repo })) || {};
  if (r.ok === false || typeof r.out !== 'string' || /^skipped:/.test(r.out.trim())) return [];
  return r.out.split('\0').filter(Boolean);
}

function ext(file) {
  const i = file.lastIndexOf('.');
  return i < 0 ? '' : file.slice(i + 1).toLowerCase();
}

function startsOf(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10 && i + 1 < text.length) starts.push(i + 1);
  }
  return starts;
}

function locate(starts, index) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

// Fenced code blocks, inline code spans and non-markdown files are not prose.
function proseMask(text) {
  const skip = new Uint8Array(text.length);
  let fence = null;
  let offset = 0;
  for (const line of text.split('\n')) {
    const marker = /^\s*(\u0060{3,}|~{3,})/.exec(line);
    if (marker) {
      const ch = marker[1][0];
      if (fence === null) fence = ch;
      else if (ch === fence) fence = null;
      skip.fill(1, offset, offset + line.length);
    } else if (fence !== null) {
      skip.fill(1, offset, offset + line.length);
    } else {
      let open = -1;
      for (let i = 0; i < line.length; i += 1) {
        if (line[i] === '\u0060') {
          if (open < 0) open = i;
          else { skip.fill(1, offset + open, offset + i + 1); open = -1; }
        }
      }
      if (open >= 0) skip.fill(1, offset + open, offset + line.length);
    }
    offset += line.length + 1;
  }
  return skip;
}

function show(value) {
  let out = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    out += (cp < 0x20 || cp >= 0x7F) ? ('\\u' + cp.toString(16).padStart(4, '0')) : ch;
  }
  return out;
}

function inspect(rel, buf) {
  if (buf.length >= 2 && ((buf[0] === 0xFF && buf[1] === 0xFE) || (buf[0] === 0xFE && buf[1] === 0xFF))) {
    return [{ line: 1, reason: 'UTF-16 BOM' }];
  }
  const e = ext(rel);
  const text = buf.toString('utf8');
  const starts = startsOf(text);
  const lines = text.split('\n');
  const found = [];
  const add = (index, reason) => found.push({ line: locate(starts, index), reason });

  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF && !BOM_OK.has(e)) {
    add(0, 'UTF-8 BOM (only Visual Studio/MSBuild and PowerShell sources may carry one)');
  }
  const nul = buf.indexOf(0, Math.min(8000, buf.length));
  if (nul >= 0) add(nul, 'NUL byte in text file at byte ' + nul);

  // Any mixture fails: git stores a stray CRLF verbatim, so a percentage
  // threshold would let exactly the corruption this check exists for through.
  let crlfCount = 0;
  let lfCount = 0;
  let crCount = 0;
  const crlfLines = [];
  const lfLines = [];
  const crLines = [];
  for (let i = 0, line = 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\r' && text[i + 1] === '\n') {
      crlfCount += 1;
      crlfLines.push(line);
      i += 1;
      line += 1;
    } else if (ch === '\n') {
      lfCount += 1;
      lfLines.push(line);
      line += 1;
    } else if (ch === '\r') {
      crCount += 1;
      crLines.push(line);
    }
  }
  if ((crlfCount && (lfCount || crCount)) || (lfCount && crCount)) {
    const minority = crlfCount <= lfCount + crCount
      ? crlfLines
      : [...lfLines, ...crLines].sort((a, b) => a - b);
    const shown = minority.slice(0, 5).join(', ');
    const more = minority.length > 5 ? ', +' + (minority.length - 5) + ' more' : '';
    const counts = crlfCount + ' CRLF, ' + lfCount + ' LF' + (crCount ? ', ' + crCount + ' CR' : '');
    add(0, 'mixed line endings (' + counts + '; first at lines ' + shown + more + ')');
  }

  for (const entry of MOJIBAKE) {
    entry.pattern.lastIndex = 0;
    let match;
    while ((match = entry.pattern.exec(text)) !== null) {
      add(match.index, 'mojibake sequence ' + show(match[0]) + ' (' + entry.label + ')');
      if (match[0].length === 0) entry.pattern.lastIndex += 1;
    }
  }

  // text-guard's literal escape rule applies to prose only, and only when the
  // file has real newlines; JSON/YAML backslashes are data, not corruption.
  if (e === 'md' && text.includes('\n')) {
    const skip = proseMask(text);
    const literal = /\\[nrt](?![A-Za-z0-9])/g;
    let match;
    while ((match = literal.exec(text)) !== null) {
      if (!skip[match.index]) add(match.index, 'literal escape ' + show(match[0]) + ' in prose');
    }
  }

  if (lines.some((line) => PRAGMA_FILE.test(line))) return [];
  return found.filter((f) => {
    const here = lines[f.line - 1] ?? '';
    const next = lines[f.line] ?? '';
    return !PRAGMA_INLINE.test(here) && !PRAGMA_INLINE.test(next);
  });
}

function cap(lines) {
  if (lines.length <= 20) return lines;
  return [...lines.slice(0, 20), '... and ' + (lines.length - 20) + ' more'];
}


// One git call per repo, reused for the binary signal and the narrow
// worktree-shape note (only shapes git could never check out). i/-text or w/-text means git already decided
// the file is binary, before any heuristic of ours.
async function eolMap(repo, c) {
  const map = new Map();
  const r = (await c.run('git', ['ls-files', '--eol'], { cwd: repo })) || {};
  if (r.ok === false || typeof r.out !== 'string' || /^skipped:/.test(r.out.trim())) return map;
  for (const line of r.out.split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const meta = line.slice(0, tab).trim().split(/\s+/);
    if (meta.length < 2) continue;
    map.set(line.slice(tab + 1).trim(), { index: meta[0], work: meta[1], attrs: meta.slice(2).join(' ') });
  }
  return map;
}

async function check(repo, c) {
  const eols = await eolMap(repo, c);
  const paths = await trackedList(repo, c);
  // One shared reader: text judges exactly the committed bytes go/rust judge,
  // so a dirty worktree cannot create a finding nobody can commit away.
  const mirror = mirrorBlobs(repo, paths, 'fleet-text-');
  try {
    if (mirror.gitMissing) return { ok: true, out: 'skipped: git not on PATH' };
    const findings = [];
    const divergent = [];
    let skippedBig = 0;
    let skippedBinary = 0;
    for (const rel of mirror.written.sort()) {
      const e = ext(rel);
      if (BINARY.has(e)) continue;
      const abs = join(mirror.dir, rel);
      let size;
      try { size = statSync(abs).size; } catch { continue; }
      if (size > MAX_BYTES) { skippedBig += 1; continue; }
      let buf;
      try { buf = readFileSync(abs); } catch { continue; }
      // Binary filter: git's authoritative i/-text from the one eol call,
      // then the NUL-in-first-8000 heuristic. A UTF-16 BOM is mis-encoded
      // text and stays a finding; a later NUL in text is corruption.
      const gitBinary = eols.get(rel);
      if (gitBinary && gitBinary.index === '-text') { skippedBinary += 1; continue; }
      const utf16 = buf.length >= 2 && ((buf[0] === 0xFF && buf[1] === 0xFE) || (buf[0] === 0xFE && buf[1] === 0xFF));
      if (!utf16 && buf.subarray(0, Math.min(8000, buf.length)).includes(0)) { skippedBinary += 1; continue; }
      for (const f of inspect(rel, buf)) findings.push(rel + ': line ' + f.line + ': ' + f.reason);
      // Only a shape git cannot produce is worth reporting: i/lf -> w/crlf
      // is a normal autocrlf checkout and i/lf -> w/lf a normal eol=lf one.
      const work = gitBinary && gitBinary.work;
      let workShape = '';
      if (work === 'w/mixed') workShape = 'w/mixed';
      else if (work === 'w/none') {
        try { if (statSync(join(repo, rel)).size > 0) workShape = 'w/none'; } catch { }
      }
      if (workShape && !divergent.some((d) => d.startsWith(rel + ': '))) {
        let crlf = 0;
        let lf = 0;
        try {
          const workText = readFileSync(join(repo, rel), 'utf8');
          crlf = (workText.match(/\r\n/g) || []).length;
          lf = (workText.replace(/\r\n/g, '').match(/\n/g) || []).length;
        } catch { }
        divergent.push(rel + ': ' + workShape + ' (' + crlf + ' CRLF, ' + lf + ' LF)');
      }
    }
    const ok = findings.length === 0;
    const out = cap([...findings].sort());
    if (skippedBig) out.push('note: skipped ' + skippedBig + ' tracked text file(s) over 2 MB');
    if (skippedBinary) out.push('note: skipped ' + skippedBinary + ' binary ' + (skippedBinary === 1 ? 'file' : 'files'));
    if (divergent.length) {
      out.push('note: worktree differs from HEAD in ' + divergent.length + ' files (e.g. ' + divergent.slice(0, 3).join('; ') + '); the committed bytes are clean');
    }
    for (const note of mirror.notes.slice(0, 5)) out.push(note);
    return { ok, out: out.join('\n') };
  } finally {
    rmSync(mirror.dir, { recursive: true, force: true });
  }
}

export default {
  name: 'text',
  tier: 'fast',
  advisory: false,
  portable: true,
  detect: () => true,
  async run(repo, _d, ctx) {
    try { return await check(repo, settings(ctx)); }
    catch (err) { return { ok: true, out: 'check error: ' + String(err && err.message || err) }; }
  },
};
