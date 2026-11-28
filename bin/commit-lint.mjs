#!/usr/bin/env node
// Conventional-commit gate. Zero dependencies, well under 100 ms.
//
//   node commit-lint.mjs --file .git/COMMIT_EDITMSG     (commit-msg hook)
//   node commit-lint.mjs --subject "feat(x): add y"     (ad-hoc)
//   node commit-lint.mjs --range origin/main..HEAD      (CI / history audit)
//
// Exit 0 = acceptable, 1 = rejected with the reason and a corrected example.

import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const TYPES = [
  'feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test',
  'build', 'ci', 'chore', 'revert', 'deps', 'release',
];

const MAX_HEADER = 72;
const MAX_BODY_LINE = 100;

const GENERATED = [
  /^Merge (pull request|branch|remote-tracking branch|tag)\b/i,
  // GitHub's PR merge ref: git writes this, no author is behind it. Without
  // this, every pull request fails the commit check on a message no person wrote.
  /^Merge [0-9a-f]{7,40} into [0-9a-f]{7,40}$/i,
  /^Revert\b/,
  /^fixup! /,
  /^squash! /,
  /^amend! /,
  /^Initial commit$/,
  /^Apply (suggested changes|automatic formatting)/i,
];

const NARRATION = [
  [/\b(I|we|my|our)\s+(fixed|added|removed|changed|updated|made|refactored|implemented|created|wrote|improved|corrected|clarified|aligned)\b/i, 'first person narration; state the change in the imperative'],
  [/\bI (missed|realized|noticed|forgot|found)\b/i, 'first person narration'],
  [/\b(this|the) (commit|change|patch) (adds|fixes|updates|removes)\b/i, 'describe the behavior, not the commit itself'],
  [/\bvarious\b|\ba bunch of\b|\bsome stuff\b|\bmisc(ellaneous)? changes\b|\bminor changes\b|\bupdates? files?\b|\bwip\b/i, 'vague subject; name the behavior that changed'],
];

const PAST_TENSE = [/\b(fixed|added|removed|changed|updated|made|refactored|implemented|created|wrote|improved|corrected|clarified|aligned|bumped|moved|dropped)$/i, 'past tense; use the imperative (fix, not fixed)'];

function stripComments(text) {
  return text.split(/\r?\n/).filter((line) => !line.startsWith('#')).join('\n');
}

export function lintMessage(raw, options) {
  const allowGenerated = !options || options.allowGenerated !== false;
  const text = stripComments(raw).replace(/\s+$/, '');
  if (!text.trim()) return { ok: false, problems: ['empty commit message'] };

  const problems = [];
  const notes = [];
  const lines = text.split(/\r?\n/);
  const header = lines[0].trim();

  if (allowGenerated && GENERATED.some((re) => re.test(header))) {
    return { ok: true, generated: true, problems: [] };
  }

  const m = /^([a-z]+)(?:\(([^()\r\n]+)\))?(!)?: (.+)$/.exec(header);
  if (!m) {
    problems.push('header is not type(scope): subject, for example "fix(release): stop double build on cold cache"');
  } else {
    const type = m[1];
    const scope = m[2];
    const subject = m[4];
    if (!TYPES.includes(type)) problems.push('type ' + type + ' is not allowed; use one of: ' + TYPES.join(' '));
    if (scope && /[A-Z]/.test(scope)) problems.push('scope ' + scope + ' must be lowercase');
    if (scope && scope.length > 24) notes.push('scope ' + scope + ' is longer than 24 characters');
    if (/[.]$/.test(subject)) problems.push('subject must not end with a period');
    if (/^[A-Z]/.test(subject)) problems.push('subject must start lowercase unless it starts with a proper noun or code identifier');
    const isVersionSubject = /^v?\d+\.\d+\.\d+([-+][\w.]+)?$/.test(subject);
    const isReleaseCommit = type === 'release' || scope === 'release';
    if (subject.length < 8 && !(isVersionSubject && isReleaseCommit)) {
      problems.push('subject is too short to name the change');
    }
    const lastWord = subject.split(/\s+/).pop() || '';
    if (PAST_TENSE[0].test(lastWord)) problems.push(PAST_TENSE[1]);
  }

  // A squash merge appends " (#123)" to the pull request's title. That suffix is
  // machine-written, so it must not be what pushes an acceptable subject over the
  // limit — otherwise a merge lands a commit its own gate rejects.
  const measured = header.replace(/ \(#\d+\)$/, '');
  if (measured.length > MAX_HEADER) problems.push('header is ' + measured.length + ' characters; keep it under ' + MAX_HEADER);

  for (const entry of NARRATION) {
    if (entry[0].test(header)) problems.push(entry[1]);
  }

  if (lines.length > 1) {
    if (lines[1].trim() !== '') problems.push('leave one blank line between subject and body');
    lines.slice(1).forEach((line, i) => {
      const n = i + 2;
      const exempt = /^\s*[A-Za-z-]+:\s/.test(line) || /^\s*https?:\/\//.test(line) || /^\s*(Co-authored-by|Signed-off-by|Reviewed-by|Refs|Closes|Fixes):/i.test(line);
      if (line.length > MAX_BODY_LINE && !exempt) {
        notes.push('body line ' + n + ' is ' + line.length + ' characters; wrap at ' + MAX_BODY_LINE);
      }
      for (const entry of NARRATION) {
        if (entry[0].test(line)) problems.push('body line ' + n + ': ' + entry[1]);
      }
    });
  }

  return { ok: problems.length === 0, problems: [...new Set(problems)], notes: [...new Set(notes)] };
}

function lintRange(range) {
  // "-1" means "the last commit only", for a repo with no parent revision.
  const argv = range === '-1'
    ? ['log', '-1', '--pretty=format:%H%x1f%B%x1e']
    : ['log', range, '--pretty=format:%H%x1f%B%x1e'];
  let out = '';
  try {
    out = execFileSync('git', argv, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    return { total: 0, bad: [], noted: 0, error: (err.stderr || err.message || '').toString().split('\n')[0] };
  }
  const entries = out.split('\x1e').map((e) => e.trim()).filter(Boolean).map((e) => {
    const parts = e.split('\x1f');
    return { sha: parts.shift().slice(0, 8), message: parts.join('\x1f') };
  });
  const linted = entries.map((e) => ({ sha: e.sha, message: e.message, result: lintMessage(e.message) }));
  const bad = linted.filter((e) => !e.result.ok);
  const noted = linted.filter((e) => e.result.ok && e.result.notes && e.result.notes.length).length;
  return { total: entries.length, bad, noted };
}

function main(argv) {
  const flag = (name) => {
    const i = argv.indexOf(name);
    return i === -1 ? undefined : argv[i + 1];
  };

  if (argv.includes('--range')) {
    const result = lintRange(flag('--range'));
    const noted = result.noted.length;
    if (result.bad.length === 0) {
      console.log('commit-lint: ' + result.total + ' commit(s) clean' + (noted ? ' (' + noted + ' with advisory notes)' : ''));
      return 0;
    }
    console.log('commit-lint: ' + result.bad.length + ' of ' + result.total + ' commit(s) rejected');
    for (const e of result.bad) {
      console.log('');
      console.log('  ' + e.sha + '  ' + (e.message.split(/\r?\n/)[0] || ''));
      for (const p of e.result.problems) console.log('    - ' + p);
    }
    return 1;
  }

  let raw = '';
  if (argv.includes('--file')) raw = readFileSync(flag('--file'), 'utf8');
  else if (argv.includes('--subject')) raw = flag('--subject') || '';
  else if (argv.includes('--stdin')) { try { raw = readFileSync(0, 'utf8'); } catch { raw = ''; } }
  else {
    console.error('commit-lint: pass --file, --subject, --stdin or --range');
    return 2;
  }

  const result = lintMessage(raw);
  if (result.ok) return 0;

  const header = raw.split(/\r?\n/)[0];
  process.stderr.write('\ncommit message rejected\n\n  ' + header + '\n\n');
  for (const p of result.problems) process.stderr.write('  - ' + p + '\n');
  process.stderr.write('\nRewrite as: type(scope): imperative subject\n\n  feat(release): build once and publish from that artifact\n  fix(hooks): stop the gate from rejecting merge commits\n\nTypes: ' + TYPES.join(' ') + '\n\n');
  return 1;
}

const invokedDirectly = process.argv[1] && /commit-lint\.mjs$/.test(process.argv[1]);
if (invokedDirectly) process.exit(main(process.argv.slice(2)));
