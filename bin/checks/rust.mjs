// Rust gate: cargo fmt over COMMITTED blobs via one batched git process, so a
// CRLF working tree cannot invent findings. Tool errors are notes, not verdicts.
import { rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mirrorBlobs, ignoredPathReason, firstLine } from './_git-blobs.mjs';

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
function under(p, root) { return root === '' ? true : p === root || p.startsWith(root + '/'); }
function workspaceError(text) {
  return /--all.*workspace|workspace.*--all|no workspace|no packages|current package believes/i.test(text);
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
function rootOf(manifest) { return manifest.slice(0, -(MANIFEST.length + 1)); }
function depth(p) { return p.split('/').length - 1; }

// Fixture/vendor manifests are contract-test data, not buildable projects.
function discover(files) {
  const kept = [];
  const skippedNotes = [];
  for (const p of files.filter(isManifest)) {
    const reason = ignoredPathReason(p);
    if (reason) skippedNotes.push('note: skipped manifest ' + p + ' (' + reason + ')');
    else kept.push(p);
  }
  return { kept, skippedNotes };
}

// A real [workspace] owns its members: one formatter run, not one per manifest.
function chooseRoots(kept, dir) {
  if (!kept.length) return [];
  const workspaces = kept.filter((m) => {
    try { return /^\s*\[workspace\]/m.test(readFileSync(join(dir, ...m.split('/')), 'utf8')); }
    catch { return false; }
  });
  if (workspaces.length) {
    workspaces.sort((a, b) => depth(a) - depth(b));
    return [rootOf(workspaces[0])];
  }
  const min = Math.min(...kept.map(depth));
  return [...new Set(kept.filter((p) => depth(p) === min).map(rootOf))];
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
    const found = discover(files);
    const mirror = mirrorBlobs(repo, files, TMP_PREFIX);
    try {
      if (mirror.gitMissing) return { ok: true, out: 'skipped: git not on PATH' };
      const roots = chooseRoots(found.kept, mirror.dir);
      const notes = [...found.skippedNotes, ...mirror.notes];

      // A toolchain override outside the chosen root is another project's data.
      for (const t of mirror.written.filter((p) => p === 'rust-toolchain.toml' || p.endsWith('/rust-toolchain.toml'))) {
        const atRoot = roots.some((root) => (root === '' ? t === 'rust-toolchain.toml' : t === root + '/rust-toolchain.toml'));
        if (atRoot) continue;
        try { rmSync(join(mirror.dir, ...t.split('/')), { force: true }); } catch { /* already gone */ }
        notes.push('note: ignored rust-toolchain.toml outside workspace root: ' + t);
      }

      let drifted = false;
      let collected = '';
      const errors = [];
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
        const text = mapOut(note(fmt), cwd, root);
        if (fmt.ok === false && /\bDiff in\b/.test(text)) {
          drifted = true;
          collected += (collected ? '\n' : '') + text;
        } else if (fmt.ok === false) {
          errors.push('check error: ' + firstLine(text));
        }
      }

      let out = drifted ? 'cargo fmt check failed:\n' + collected : '';
      if (errors.length) out += (out ? '\n' : '') + errors.join('\n');
      if (notes.length) out += (out ? '\n' : '') + notes.join('\n');

      // Clippy compiles every target: slow only, advisory text, never a failure.
      if (isSlow(ctx) && roots.length) {
        const cwd = roots[0] === '' ? repo : join(repo, ...roots[0].split('/'));
        const clippy = await ctx.run('cargo', ['clippy', '--all-targets', '--quiet', '--', '-D', 'warnings'], { cwd });
        const c = note(clippy);
        if (c && !skipped(clippy)) out += (out ? '\n' : '') + '(advisory) cargo clippy:\n' + c;
      }
      return { ok: !drifted, out };
    } finally {
      rmSync(mirror.dir, { recursive: true, force: true });
    }
  },
};
