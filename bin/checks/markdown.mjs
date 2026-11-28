import { join } from 'node:path';

export default {
  name: 'markdown',
  tier: 'fast',
  advisory: false,
  portable: true,
  detect: () => true,
  run: (repo, d, ctx) => ctx.run('markdownlint-cli2', [
    '--config', join(ctx.policy, 'markdownlint-cli2.jsonc'),
  ], { cwd: repo, timeout: 60000 }),
};
