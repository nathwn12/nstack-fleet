import { join } from 'node:path';

export default {
  name: 'ruff',
  tier: 'fast',
  advisory: false,
  portable: true,
  detect: (d) => d.python,
  run: (repo, d, ctx) => ctx.run('ruff', [
    'check', '--config', join(ctx.policy, 'ruff.toml'), '.',
  ], { cwd: repo }),
};
