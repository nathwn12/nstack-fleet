import { join } from 'node:path';

async function commitRange(repo, ctx) {
  const up = await ctx.run('git', ['rev-parse', '--verify', '--quiet', 'origin/main'], { cwd: repo });
  if (up.ok) {
    const n = await ctx.run('git', ['rev-list', '--count', 'origin/main..HEAD'], { cwd: repo });
    if (Number(n.out || 0) > 0) return 'origin/main..HEAD';
  }
  const parent = await ctx.run('git', ['rev-parse', '--verify', '--quiet', 'HEAD~1'], { cwd: repo });
  return parent.ok ? 'HEAD~1..HEAD' : '-1';
}

export default {
  name: 'commit',
  tier: 'fast',
  advisory: false,
  portable: true,
  detect: () => true,
  run: async (repo, d, ctx) => ctx.run('node', [
    join(ctx.hooks, 'bin', 'commit-lint.mjs'), '--range', await commitRange(repo, ctx),
  ], { cwd: repo }),
};
