export default {
  name: 'actionlint',
  tier: 'fast',
  advisory: false,
  portable: true,
  detect: (d) => d.workflows.length > 0,
  // shellcheck used to be disabled here: a runner's preinstalled shellcheck
  // diverged from the workstation and invented findings nobody's code caused
  // (GAPS #4, the hand divergence). CI now pins shellcheck 0.11.0 from
  // policy/tools.json and the workstation runs the same 0.11.0, so the flag is
  // safe to drop. If that pin ever goes away, put '-shellcheck=' back.
  run: (repo, d, ctx) => ctx.run('actionlint', d.workflows, { cwd: repo }),
};
