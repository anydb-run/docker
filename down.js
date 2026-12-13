#!/usr/bin/env -S bun
// Stop AnyDB cluster containers and optionally wipe local ./data storage.

import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { ARG_CLEAN, ARG_CTX, MODE_DOWN, argParse } from './lib/arg.js'
import { composeDown, dockerCheck } from './lib/docker.js'
import { COMPOSE_BASE, COMPOSE_PANEL, DATA_DIR } from './lib/path.js'

const main = async () => {
  const arg_li = argParse(
      process.argv.slice(2),
      'down.js',
      'Stop AnyDB cluster containers (minimal and panel overlay).',
      MODE_DOWN
    ),
    ctx = arg_li[ARG_CTX],
    file_li = [COMPOSE_BASE]
  dockerCheck(ctx)
  if (existsSync(COMPOSE_PANEL)) {
    file_li.push(COMPOSE_PANEL)
  }
  await composeDown(ctx, file_li)
  if (arg_li[ARG_CLEAN]) {
    await rm(DATA_DIR, { recursive: true, force: true })
    console.log('Removed persisted data under ./data')
  } else {
    console.log('Stopped AnyDB cluster (persisted data under ./data is kept)')
  }
}

try {
  await main()
} catch (err) {
  console.error('\nerror: ' + (err?.message || err))
  process.exit(1)
}
