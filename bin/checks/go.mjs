// Go gate: gofmt over COMMITTED blobs via one batched git process. Tool errors
// are notes, not verdicts; go vet is slow-mode advisory only.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { mirrorBlobs, ignoredPathReason, firstLine } from './_git-blobs.mjs';

const MANIFEST = 'go.mod';
const TMP_PREFIX = 'fleet-go-check-' + process.pid + '-';

function isSlow(ctx) {
  const env = process.env.FLEET_SLOW;
  return Boolean(ctx && ctx.slow === true) || Boolean(env && env !== '' && env !== '0' && env !== 'false');
}
function note(res) { return String((res && res.out) || '').trim(); }
function skipped(res) { return Boolean(res && res.skipped) || /^skipped:/i.test(note(res)); }
function norm(p) { return String(p).replace(/\\/g, '/'); }
function isManifest(p) { const s = norm(p); return s === MANIFEST || s.endsWith('/' + MANIFEST); }
function isSource(p) { return norm(p).toLowerCase().endsWith('.go'); }
function detectFn(d) {
  return Boolean(d && (d.go || (Array.isArray(d.files) && d.files.some(isManifest))));
}
function trackedOf(d, ctx) {
  if (Array.isArray(ctx.tracked)) return ctx.tracked.map(norm);
  if (Array.isArray(d.files)) return d.files.map(norm);
  if (Array.isArray(d.tracked)) return d.tracked.map(norm);
  return [];
}
function under(p, root) { return root === '' ? true : p === root || p.startsWith(root + '/'); }
function rootOf(manifest) { return manifest.slice(0, -(MANIFEST.length + 1)); }
function depth(p) { return p.split('/').length - 1; }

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

export default {
  name: 'go',
  tier: 'fast',
  advisory: false,
  portable: true,
  detect: detectFn,

  async run(repo, d, ctx) {
    if (!detectFn(d)) return { ok: true, out: 'skipped: go not detected (no tracked go.mod)' };
    const files = trackedOf(d, ctx);
    const found = discover(files);
    const min = found.kept.length ? Math.min(...found.kept.map(depth)) : 0;
    const roots = [...new Set(found.kept.filter((p) => depth(p) === min).map(rootOf))];
    const sources = files.filter((p) => isSource(p) && !ignoredPathReason(p));
    const mirror = mirrorBlobs(repo, sources, TMP_PREFIX);
    try {
      if (mirror.gitMissing) return { ok: true, out: 'skipped: git not on PATH' };
      const listed = [];
      const errors = [];
      for (const root of roots) {
        const group = mirror.written.filter((p) => under(p, root));
        if (!group.length) continue;
        const cwd = root === '' ? mirror.dir : join(mirror.dir, ...root.split('/'));
        const rel = group.map((p) => (root === '' ? p : p.slice(root.length + 1)));
        const fmt = await ctx.run('gofmt', ['-l', ...rel], { cwd });
        if (skipped(fmt)) return { ok: true, out: note(fmt) || 'skipped: gofmt not on PATH' };
        const lines = note(fmt).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        // gofmt -l prints only clean relative paths. Anything else is a tool error.
        const paths = lines.filter((l) => rel.includes(l));
        if (paths.length) {
          for (const r of paths) listed.push(root === '' ? r : root + '/' + r);
        } else if (lines.length || fmt.ok === false) {
          errors.push('check error: ' + firstLine(lines.join('\n')));
        }
      }

      const unique = [...new Set(listed)];
      let out = unique.length ? 'unformatted go files:\n' + unique.join('\n') : '';
      if (errors.length) out += (out ? '\n' : '') + errors.join('\n');
      if (found.skippedNotes.length) out += (out ? '\n' : '') + found.skippedNotes.join('\n');
      if (mirror.notes.length) out += (out ? '\n' : '') + mirror.notes.join('\n');

      // Vet compiles the module: slow only, advisory text, never a failure.
      if (isSlow(ctx) && roots.length) {
        const cwd = roots[0] === '' ? repo : join(repo, ...roots[0].split('/'));
        const vet = await ctx.run('go', ['vet', './...'], { cwd });
        const v = note(vet);
        if (v && !skipped(vet)) out += (out ? '\n' : '') + '(advisory) go vet:\n' + v;
      }
      return { ok: unique.length === 0, out };
    } finally {
      rmSync(mirror.dir, { recursive: true, force: true });
    }
  },
};
