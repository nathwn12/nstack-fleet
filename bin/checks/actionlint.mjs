import { readFileSync } from 'node:fs';
import { relative } from 'node:path';

// A bare $NAME in an env: mapping is a literal string: GitHub does not
// interpolate YAML values. The author almost always meant a github context
// expression or a shell expansion inside run:. actionlint does not catch it.
// Line-based parsing with run-block tracking is enough here: YAML scalar
// folding and quoted multi-line strings remain out of scope (see below).
const ENV_KEY = /^(\s*)(?:-\s+)?env:\s*(.*)$/;
const FLOW_ENV = /env:\s*\{([^}]*)\}/;
const ENTRY = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(\$[A-Za-z_][A-Za-z0-9_]*)\s*$/;
const RUN_BLOCK = /^(\s*)run:\s*[|>][-+]?\s*(?:#.*)?$/;
const RUN_INLINE = /^(\s*)run:\s*/;

function literalEnvLines(text) {
  const hits = [];
  let envIndent = -1;
  let runIndent = -1;
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = /^\s*/.exec(line)[0].length;
    // A YAML block scalar ends at the first non-blank line whose indentation
    // is not deeper than the 'run:' key itself. Anything before that is shell
    // text, so a line shaped like 'KEY: $VALUE' there must stay silent.
    if (runIndent >= 0) {
      if (indent > runIndent) continue;
      runIndent = -1;
    }
    if (envIndent >= 0 && indent <= envIndent) envIndent = -1;

    if (RUN_BLOCK.test(line)) {
      runIndent = /^\s*/.exec(line)[0].length;
      envIndent = -1;
      continue;
    }
    if (RUN_INLINE.test(line)) {
      envIndent = -1;
      continue;
    }
    const env = ENV_KEY.exec(line);
    if (env) {
      // Flow style: env: { BASE_REF: $BASE_REF }
      const flow = FLOW_ENV.exec(line);
      if (flow) {
        for (const part of flow[1].split(',')) {
          const m = ENTRY.exec(part);
          if (m) hits.push({ line: i + 1, name: m[2] });
        }
      }
      envIndent = env[1].length;
      continue;
    }
    if (envIndent >= 0 && indent > envIndent) {
      const m = ENTRY.exec(line);
      if (m) hits.push({ line: i + 1, name: m[2] });
    }
  }
  return hits;
}

function findLiterals(repo, d) {
  const files = Array.isArray(d.workflows) && d.workflows.length
    ? d.workflows
    : (Array.isArray(d.tracked) ? d.tracked : []).filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(f)).map((f) => join(repo, f));
  const lines = [];
  for (const file of files) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    const rel = relative(repo, file).replace(/\\/g, '/');
    for (const hit of literalEnvLines(text)) {
      lines.push(rel + ':' + hit.line + ': env value ' + hit.name
        + ' is a literal; use ${{ github.base_ref }} or a shell ${' + hit.name.slice(1) + '}');
    }
  }
  return lines;
}

export default {
  name: 'actionlint',
  tier: 'fast',
  advisory: false,
  portable: true,
  detect: (d) => d.workflows.length > 0,
  // shellcheck used to be disabled here: a runner's preinstalled shellcheck
  // diverged from the workstation and invented findings nobody's code caused
  // (GAPS #4, the hand divergence). CI now pins shellcheck 0.11.0 from
  // policy/tools.json and the workstation runs the same 0.11.0, so the flag is
  // safe to drop. If that pin ever goes away, put '-shellcheck=' back.
  // Residual risk: folded YAML, quoted multi-line scalars and anchors/aliases
  // are not interpreted, so an env: value hidden in one of those can be missed.
  run: async (repo, d, ctx) => {
    const r = await ctx.run('actionlint', d.workflows, { cwd: repo });
    const literals = findLiterals(repo, d);
    if (!literals.length) return r;
    return Object.assign({}, r, {
      ok: false,
      out: [r.out || '', ...literals].filter(Boolean).join('\n'),
    });
  },
};
