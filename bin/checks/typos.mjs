import { join } from 'node:path';

export default {
  name: 'typos',
  tier: 'fast',
  advisory: false,
  portable: true,
  detect: () => true,
  run: (repo, d, ctx) => {
    const subExcludes = (d.submodules || []).flatMap((p) => ['--exclude', p]);
    return ctx.run('typos', [
      '--config', join(ctx.policy, 'typos.toml'), ...subExcludes, ...ctx.repoExcludes(repo), '.',
    ], { cwd: repo });
  },
};
