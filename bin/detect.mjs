import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Facts a checker can use to decide whether it applies to a repo. Every file
// fact comes from git's index: an untracked scratch file must not change which
// checks run, and a file deleted from the working tree must not leave a check
// enabled just because it is still on disk.
function tracked(repo) {
  const r = spawnSync('git', ['ls-files', '-z'], {
    cwd: repo, encoding: 'utf8', windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error || r.status !== 0 || !r.stdout) return [];
  return r.stdout.split('\0').filter(Boolean).map((p) => p.replace(/\\/g, '/'));
}

// A submodule is someone else's tree with its own spellings; the gate does not
// own it, so its files are skipped the way a vendor directory is.
function submodulePaths(repo) {
  const file = join(repo, '.gitmodules');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith('path ='))
    .map((line) => line.split('=')[1].trim().replace(/\\/g, '/'))
    .filter(Boolean);
}

export default async function detect(repo) {
  const files = tracked(repo);
  const set = new Set(files);
  const d = {
    js: false,
    ts: false,
    python: false,
    package: false,
    go: false,
    rust: false,
    cpp: false,
    powershell: false,
    shell: false,
    workflows: [],
    submodules: submodulePaths(repo),
    files,
  };

  if (set.has('package.json')) {
    d.js = true;
    d.package = true;
    d.ts = set.has('tsconfig.json');
    try {
      const pj = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
      if (!d.ts) {
        const blob = Object.keys(pj.devDependencies || {}).join(' ') + ' ' + Object.keys(pj.dependencies || {}).join(' ');
        d.ts = /typescript/.test(blob) && set.has('tsconfig.json');
      }
    } catch { /* unreadable manifest is a finding elsewhere */ }
  }
  d.python = set.has('pyproject.toml') || set.has('requirements.txt');

  const wf = '.github/workflows/';
  d.workflows = files
    .filter((f) => f.startsWith(wf) && !f.slice(wf.length).includes('/') && /\.ya?ml$/i.test(f))
    .map((f) => join(repo, f));

  d.go = files.some((f) => /(^|\/)go\.mod$/i.test(f));
  d.rust = files.some((f) => /(^|\/)Cargo\.toml$/i.test(f));
  d.cpp = files.some((f) => /(^|\/)(CMakeLists\.txt|[^/]+\.vcxproj)$/i.test(f));
  d.powershell = files.some((f) => /\.(ps1|psm1|psd1)$/i.test(f));
  d.shell = files.some((f) => /\.sh$/i.test(f));
  return d;
}
