#!/usr/bin/env -S bun
// Stop AnyDB cluster containers and optionally wipe local ./data storage.

import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { ARG_CLEAN, ARG_CTX, MODE_DOWN, argParse } from './lib/arg.js'
import { CMD_CODE, CMD_ERR, cmdCapture } from './lib/cmd.js'
import { composeDown, dockerCheck, dockerCmd } from './lib/docker.js'
import { COMPOSE_BASE, COMPOSE_PANEL, DATA_DIR, ROOT_DIR } from './lib/path.js'

const HELPER_IMAGE_LI = [
  'phpmyadmin:latest',
  'dpage/pgadmin4:latest',
  'dbgate/dbgate:latest'
]

// Panel containers write root-owned state under ./data, so a host-side remove
// can fail with EACCES; fall back to a root helper container and then sudo.
const dataRemove = async (ctx) => {
  try {
    await rm(DATA_DIR, { recursive: true, force: true })
    return
  } catch (err) {
    if (err?.code !== 'EACCES' && err?.code !== 'EPERM') {
      throw err
    }
  }
  for (const image of HELPER_IMAGE_LI) {
    const res = cmdCapture([
      ...dockerCmd(ctx),
      'run',
      '--rm',
      '--user',
      '0:0',
      '--entrypoint',
      '/bin/rm',
      '-v',
      ROOT_DIR + ':/work',
      image,
      '-rf',
      '/work/data'
    ])
    if (res[CMD_CODE] === 0) {
      return
    }
  }
  if (Bun.which('sudo')) {
    const res = cmdCapture(['sudo', '-n', 'rm', '-rf', DATA_DIR])
    if (res[CMD_CODE] === 0) {
      return
    }
    throw new Error(
      'failed to remove ./data: ' + (res[CMD_ERR].trim() || 'permission denied')
    )
  }
  throw new Error('failed to remove ./data: permission denied')
}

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
    await dataRemove(ctx)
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
