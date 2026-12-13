#!/usr/bin/env -S bun
// Run offscreen direct-source probes for all auto-discovered control panels.

import { ARG_CTX, ARG_ONLY, MODE_TEST, argParse } from './lib/arg.js'
import { dockerCheck } from './lib/docker.js'
import { envEnsure } from './lib/env.js'
import { panelEnvSpecLi, panelLiLoad, panelProbeAll } from './lib/panel.js'

const main = async () => {
  const arg_li = argParse(
      process.argv.slice(2),
      'test.js',
      'Run direct-source offscreen compatibility probes for all panels.',
      MODE_TEST
    ),
    ctx = arg_li[ARG_CTX],
    only = arg_li[ARG_ONLY],
    panel_li = await panelLiLoad(),
    env_map = await envEnsure(panelEnvSpecLi(panel_li))
  dockerCheck(ctx)
  const ok = await panelProbeAll(ctx, panel_li, env_map, only)
  if (!ok) {
    process.exit(1)
  }
}

try {
  await main()
} catch (err) {
  console.error('\nerror: ' + (err?.message || err))
  process.exit(1)
}
