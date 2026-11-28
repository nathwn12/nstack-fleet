// Rust gate: cargo fmt over COMMITTED blobs via one batched git process, so a
// CRLF working tree cannot invent findings. Clippy is slow-mode advisory only.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { mirrorBlobs } from './_git-blobs.mjs';

const MANIFEST = 'Cargo.toml';
const TMP_PREFIX = 'fleet-rust-check-' + process.pid + '-';

function isSlow(ctx) {
  const env = process.env.FLEET_SLOW;
  return Boolean(ctx && ctx.slow === true) || Boolean(env && env !== '' && env !== '0' && env !== 'false');
}
function note(res) { return String((res && res.out) || '').trim(); }
function skipped(res) { return Boolean(res && res.skipped) || /^skipped:/i.test(note(res)); }
function norm(p) { return String(p).replace(/\\/g, '/'); }
function isManifest(p) { const s = norm(p); return s === MANIFEST || s.endsWith('/' + MANIFEST); }
function isSource(p) { return norm(p).toLowerCase().endsWith('.rs'); }
function detectFn(d) {
  return Boolean(d && (d.rust || (Array.isArray(d.files) && d.files.some(isManifest))));
}
function trackedOf(d, ctx) {
  if (Array.isArray(ctx.tracked)) return ctx.tracked.map(norm);
  if (Array.isArray(d.files)) return d.files.map(norm);
  if (Array.isArray(d.tracked)) return d.tracked.map(norm);
  return [];
}
function manifestRoots(files) {
  const m = files.filter(isManifest);
  if (!m.length) return [];
  const depth = (p) => p.split('/').length - 1;
  const min = Math.min(...m.map(depth));
  return [...new Set(m.filter((p) => depth(p) === min).map((p) => p.slice(0, -(MANIFEST.length + 1))))];
}
function under(p, root) { return root === '' ? true : p === root || p.startsWith(root + '/'); }
function workspaceError(text) {
  return /workspace|--all|no packages|could not|current package/i.test(text);
}
function mapOut(text, cwd, root) {
  const t = norm(cwd).replace(/\/+$/, '');
  let s = norm(text || '');
  // rustfmt reports Windows extended paths: \\?\C:\... -> C:/...
  s = s.split('//?/').join('');
  s = s.split(t + '/').join(root ? root + '/' : '');
  s = s.split(t).join(root || '.');
  return s.trim();
}

export default {
  name: 'rust',
  tier: 'fast',
  advisory: false,
  portable: true,
  detect: detectFn,

  async run(repo, d, ctx) {
    if (!detectFn(d)) return { ok: true, out: 'skipped: rust not detected (no tracked Cargo.toml)' };
    const files = trackedOf(d, ctx);
    const roots = manifestRoots(files);
    const mirror = mirrorBlobs(repo, files, TMP_PREFIX);
    try {
      if (mirror.gitMissing) return { ok: true, out: 'skipped: git not on PATH' };
      let failed = false;
      let collected = '';
      for (const root of roots) {
        const cwd = root === '' ? mirror.dir : join(mirror.dir, ...root.split('/'));
        if (!mirror.written.some((p) => isSource(p) && under(p, root))) continue;
        let fmt = await ctx.run('cargo', ['fmt', '--all', '--check'], { cwd });
        if (skipped(fmt)) return { ok: true, out: note(fmt) || 'skipped: cargo not on PATH' };
        // A lone manifest without [workspace] can make --all fail to resolve.
        if (fmt.ok === false && workspaceError(note(fmt))) {
          const fb = await ctx.run('cargo', ['fmt', '--check'], { cwd });
          if (!skipped(fb)) fmt = fb;
        }
        if (fmt.ok === false) {
          failed = true;
          collected += (collected ? '\n' : '') + mapOut(note(fmt), cwd, root);
        }
      }

      const ok = !failed;
      let out = ok ? '' : 'cargo fmt check failed:\n' + collected;
      if (mirror.notes.length) out += (out ? '\n' : '') + mirror.notes.join('\n');

      // Clippy compiles every target: slow only, advisory text, never a failure.
      if (isSlow(ctx) && roots.length) {
        const cwd = roots[0] === '' ? repo : join(repo, ...roots[0].split('/'));
        const clippy = await ctx.run('cargo', ['clippy', '--all-targets', '--quiet', '--', '-D', 'warnings'], { cwd });
        const c = note(clippy);
        if (c && !skipped(clippy)) out += (out ? '\n' : '') + '(advisory) cargo clippy:\n' + c;
      }
      return { ok, out };
    } finally {
      rmSync(mirror.dir, { recursive: true, force: true });
    }
  },
};
