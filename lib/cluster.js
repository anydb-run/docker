// Shared cluster boot pipeline for up.js and dev.js.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { CMD_CODE, CMD_ERR, CMD_OUT, cmdCapture } from './cmd.js'
import { composeCmd, composeUp, dirEnsure, dockerCheck } from './docker.js'
import { envEnsure } from './env.js'
import { bannerPrint } from './out.js'
import { DATA_DIR } from './path.js'

const TIKV_DIR = 'tikv',
  RESOURCE_GROUP_LI = ['anydb_external', 'anydb_internal'],
  RESOURCE_GROUP_URL = 'http://127.0.0.1:2379/resource-manager/api/v1/config/group',
  resourceGroupBody = (name) =>
    JSON.stringify({
      name,
      mode: 1,
      r_u_settings: { r_u: { settings: { fill_rate: 1000000, burst_limit: -1 } } },
      priority: 0
    }),
  resourceGroupEnsure = async (ctx, file_li) => {
    const base_li = composeCmd(ctx, file_li)
    for (const name of RESOURCE_GROUP_LI) {
      const probe_li = [
        ...base_li,
        'exec',
        '-T',
        'pd',
        '/usr/bin/curl',
        '-fsS',
        '--max-time',
        '2',
        RESOURCE_GROUP_URL + '/' + name
      ]
      let ready = cmdCapture(probe_li)[CMD_CODE] === 0
      for (let attempt = 0; !ready && attempt < 50; attempt += 1) {
        const create = cmdCapture([
          ...base_li,
          'exec',
          '-T',
          'pd',
          '/usr/bin/curl',
          '-fsS',
          '--max-time',
          '5',
          '-X',
          'POST',
          '-H',
          'Content-Type: application/json',
          '--data',
          resourceGroupBody(name),
          RESOURCE_GROUP_URL
        ])
        if (create[CMD_CODE] === 0) {
          ready = true
          break
        }
        await Bun.sleep(100)
        ready = cmdCapture(probe_li)[CMD_CODE] === 0
      }
      if (!ready) {
        throw new Error(`PD resource group startup timed out: ${name}`)
      }
    }
  }

export default async (
  title,
  file_li,
  dir_li,
  ctx,
  is_pull,
  lang_override = '',
  extra_spec_li = [],
  beforeUp = null
) => {
  dockerCheck(ctx)
  // Even an empty db directory selects the classic engine.
  const classic = join(DATA_DIR, TIKV_DIR, 'db')
  if (existsSync(classic)) {
    throw new Error(`Classic TiKV directory found at ${classic}. Use a fresh PD and TiKV data pair.`)
  }
  const env_map = await envEnsure(extra_spec_li, lang_override)
  // Match Unix bind mount ownership unless the user specified a different ID.
  if (process.getuid && !env_map.get('STORAGE_USER')) {
    process.env.STORAGE_USER ||= `${process.getuid()}:${process.getgid()}`
  }
  await dirEnsure(['pd', TIKV_DIR, ...dir_li])
  if (beforeUp) {
    await beforeUp(env_map)
  }
  bannerPrint(title, env_map, ctx)
  await composeUp(ctx, file_li, is_pull, ['pd', TIKV_DIR])
  await resourceGroupEnsure(ctx, file_li)
  await composeUp(ctx, file_li, false)
  // Check the effective engine on the Docker host as well.
  const probe = cmdCapture([
    ...composeCmd(ctx, file_li),
    'exec', '-T', 'tikv', 'curl', '-fsS', '--max-time', '3',
    'http://127.0.0.1:20180/engine_type'
  ])
  if (probe[CMD_CODE] !== 0) {
    throw new Error(probe[CMD_ERR].trim() || 'TiKV engine check failed')
  }
  const engine = probe[CMD_OUT].trim()
  if (engine !== 'partitioned-raft-kv') {
    throw new Error(`TiKV uses ${engine}, expected partitioned-raft-kv. Check the data directory.`)
  }
  return env_map
}
