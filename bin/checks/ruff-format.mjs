import { join } from 'node:path';

export default {
  name: 'ruff-format',
  tier: 'fast',
  advisory: true,
  portable: false,
  detect: (d) => d.python,
  run: (repo, d, ctx) => ctx.run('ruff', [
    'format', '--config', join(ctx.policy, 'ruff.toml'), '--check', '.',
  ], { cwd: repo }),
};
