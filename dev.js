#!/usr/bin/env -S bun
// Start AnyDB together with all auto-discovered control panels under ./panel/.

import {
  ARG_CTX,
  ARG_LANG,
  ARG_OPEN,
  ARG_PULL,
  MODE_DEV,
  argParse
} from './lib/arg.js'
import clusterBoot from './lib/cluster.js'
import { endpointPrint } from './lib/out.js'
import {
  panelBeforeUp,
  panelConsoleRowLi,
  panelDirLi,
  panelEnvSpecLi,
  panelLiLoad,
  panelReadyWait
} from './lib/panel.js'
import { COMPOSE_BASE, COMPOSE_PANEL } from './lib/path.js'
import { remember } from './lib/project.js'
import urlOpen from './lib/urlOpen.js'

const main = async () => {
  const arg_li = argParse(
      process.argv.slice(2),
      'dev.js',
      'Start AnyDB dev environment (AnyDB + auto-discovered ./panel/ consoles).',
      MODE_DEV
    ),
    ctx = arg_li[ARG_CTX],
    panel_li = await panelLiLoad(),
    env_map = await clusterBoot(
      'AnyDB Local Dev Environment',
      [COMPOSE_BASE, COMPOSE_PANEL],
      panelDirLi(panel_li),
      ctx,
      arg_li[ARG_PULL],
      arg_li[ARG_LANG],
      panelEnvSpecLi(panel_li),
      (resolved_map) => panelBeforeUp(panel_li, resolved_map)
    ),
    url_li = await panelReadyWait(ctx, panel_li, env_map)
  remember('anydb')
  endpointPrint(env_map, panelConsoleRowLi(panel_li, env_map))
  if (arg_li[ARG_OPEN]) {
    urlOpen(url_li)
  }
}

try {
  await main()
} catch (err) {
  console.error('\nerror: ' + (err?.message || err))
  process.exit(1)
}
