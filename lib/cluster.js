// Shared node boot pipeline for up.js and dev.js.

import { composeUp, dirEnsure, dockerCheck } from './docker.js'
import { envEnsure } from './env.js'
import { bannerPrint } from './out.js'

const ANYDB_DATA_DIR = 'anydb'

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
  const env_map = await envEnsure(extra_spec_li, lang_override)
  // Match Unix bind mount ownership unless the user specified a different ID.
  if (process.getuid && !env_map.get('STORAGE_USER')) {
    process.env.STORAGE_USER ||= `${process.getuid()}:${process.getgid()}`
  }
  await dirEnsure([ANYDB_DATA_DIR, ...dir_li])
  if (beforeUp) {
    await beforeUp(env_map)
  }
  bannerPrint(title, env_map, ctx)
  await composeUp(ctx, file_li, is_pull)
  return env_map
}
