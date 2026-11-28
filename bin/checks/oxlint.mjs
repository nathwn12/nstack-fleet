import { join } from 'node:path';

export default {
  name: 'oxlint',
  tier: 'fast',
  advisory: false,
  portable: false,
  detect: (d) => d.js || d.ts,
  run: (repo, d, ctx) => ctx.run('oxlint', [
    '-c', join(ctx.policy, 'oxlint.json'), '.',
  ], { cwd: repo, timeout: 60000 }),
};
