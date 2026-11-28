export default {
  name: 'types',
  tier: 'fast',
  advisory: false,
  portable: false,
  detect: (d) => d.ts,
  run: (repo, d, ctx) => ctx.run('tsgo', [
    '--noEmit', '-p', 'tsconfig.json',
  ], { cwd: repo, timeout: 300000 }),
};
