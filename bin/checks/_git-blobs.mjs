// Shared plumbing: mirror committed blobs into one temp directory with a
// single git cat-file --batch process. Never text mode, never in the repo.
import childProcess from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

function norm(p) { return String(p).replace(/\\/g, '/'); }

// Modes come from one ls-files call, so symlinks and submodules can be skipped
// before their object names enter the batch stream.
function modesOf(repo) {
  const r = childProcess.spawnSync('git', ['ls-files', '-s', '-z'], {
    cwd: repo, encoding: null, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  if (r.error) return { map: new Map(), gitMissing: r.error.code === 'ENOENT' };
  if (r.status !== 0) return { map: new Map(), gitMissing: false };
  const map = new Map();
  for (const entry of (r.stdout || Buffer.alloc(0)).toString('utf8').split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab === -1) continue;
    const head = entry.slice(0, tab).trim().split(/\s+/);
    if (head.length >= 3) map.set(entry.slice(tab + 1), head[0]);
  }
  return { map, gitMissing: false };
}

// Returns { dir, written, notes, gitMissing }. Caller removes dir in finally.
export function mirrorBlobs(repo, paths, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const notes = [];
  try {
    const names = [];
    for (const raw of paths) {
      const p = norm(raw);
      // A newline would split the batch stream; a leading dash is ambiguous.
      if (p.includes('\n') || p.includes('\r')) { notes.push('note: skipped path with newline: ' + JSON.stringify(p)); continue; }
      if (p.startsWith('-')) { notes.push('note: skipped path with leading dash: ' + p); continue; }
      names.push(p);
    }
    const modes = modesOf(repo);
    if (modes.gitMissing) return { dir, written: [], notes, gitMissing: true };
    const objects = [];
    for (const p of names) {
      const mode = modes.map.get(p);
      if (mode === '120000') { notes.push('note: skipped symlink: ' + p); continue; }
      if (mode === '160000') { notes.push('note: skipped submodule: ' + p); continue; }
      objects.push(p);
    }
    if (!objects.length) return { dir, written: [], notes, gitMissing: false };

    const input = Buffer.from(objects.map((p) => 'HEAD:' + p + '\n').join(''), 'utf8');
    const batch = childProcess.spawnSync('git', ['cat-file', '--batch'], {
      cwd: repo, input, encoding: null, maxBuffer: 256 * 1024 * 1024, windowsHide: true,
    });
    if (batch.error) {
      if (batch.error.code === 'ENOENT') return { dir, written: [], notes, gitMissing: true };
      throw batch.error;
    }
    if (batch.status !== 0) throw new Error('git cat-file --batch failed: ' + String(batch.stderr || ''));

    const out = batch.stdout || Buffer.alloc(0);
    const written = [];
    let pos = 0;
    for (let i = 0; i < objects.length; i++) {
      const nl = out.indexOf(0x0a, pos);
      if (nl < 0) { notes.push('note: truncated batch header for ' + objects[i]); break; }
      const header = out.toString('utf8', pos, nl);
      pos = nl + 1;
      const parts = header.split(' ');
      if (parts[parts.length - 1] === 'missing') { notes.push('note: missing blob ' + objects[i]); continue; }
      const type = parts[1];
      const size = Number(parts[2]);
      if (!Number.isSafeInteger(size) || size < 0) { notes.push('note: bad batch size for ' + objects[i]); break; }
      // Content is length-delimited: newlines, NUL and CRLF inside are data.
      const content = out.subarray(pos, pos + size);
      pos += size;
      if (out[pos] === 0x0a) pos += 1;
      if (type !== 'blob') { notes.push('note: skipped non-blob ' + objects[i] + ' (' + type + ')'); continue; }
      const dest = join(dir, ...objects[i].split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content);
      written.push(objects[i]);
    }
    return { dir, written, notes, gitMissing: false };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

// Manifest discovery: segment match, never substring. A real directory named
// my-fixtures-src must stay in scope; a fixture tree must not.
const IGNORED_SEGMENTS = new Set(['fixtures', 'testdata', 'vendor', 'third_party', 'node_modules']);

export function ignoredPathReason(path) {
  const parts = norm(path).split('/');
  for (let i = 0; i < parts.length; i++) {
    if (IGNORED_SEGMENTS.has(parts[i])) return 'segment ' + parts[i];
    if (parts[i] === 'tests' && parts[i + 1] === 'fixtures') return 'segment tests/fixtures';
  }
  return '';
}

export function firstLine(text) {
  const lines = String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return lines[0] || 'unknown error';
}
