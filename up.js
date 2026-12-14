#!/usr/bin/env -S bun
// Start the minimal AnyDB cluster (PD + TiKV + AnyDB).

import { ARG_CTX, ARG_PULL, MODE_UP, argParse } from './lib/arg.js'
import clusterBoot from './lib/cluster.js'
import { endpointPrint } from './lib/out.js'
import { COMPOSE_BASE } from './lib/path.js'

const main = async () => {
  const arg_li = argParse(
      process.argv.slice(2),
      'up.js',
      'Start the minimal AnyDB cluster (PD + TiKV + AnyDB).',
      MODE_UP
    ),
    env_map = await clusterBoot(
      'AnyDB Minimal Cluster',
      [COMPOSE_BASE],
      ['storage-v9-pre2/pd', 'storage-v9-pre2/tikv'],
      arg_li[ARG_CTX],
      arg_li[ARG_PULL]
    )
  endpointPrint(env_map)
}

try {
  await main()
} catch (err) {
  console.error('\nerror: ' + (err?.message || err))
  process.exit(1)
}
