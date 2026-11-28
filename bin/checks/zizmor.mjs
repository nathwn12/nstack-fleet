import { join } from 'node:path';

export default {
  name: 'zizmor',
  tier: 'fast',
  advisory: false,
  portable: true,
  detect: (d) => d.workflows.length > 0,
  run: (repo, d, ctx) => ctx.run('zizmor', [
    '--config', join(ctx.policy, 'zizmor.yml'), '--offline', '.github/workflows',
  ], { cwd: repo, timeout: 60000 }),
};
