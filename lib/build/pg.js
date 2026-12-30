// Unified PostgreSQL + anydb_pgext build pipeline.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cmdRun } from '../cmd.js'
import { dockerCmd } from '../docker.js'
import { ROOT_DIR } from '../path.js'
import { ensureBuilder } from './builder.js'
import {
  cachePaths,
  createWorkMount,
  ensureCacheDirs,
  platformToArch
} from './cache.js'

export const buildPg = async ({
  sourceDir,
  pgVersion = '19',
  platform,
  ctx = '',
  rebuildBuilder = false,
  tags = [],
  revision = 'unknown',
  metadataFile = '',
  outputArgs = ['--load'],
  ghaCache = false,
  runnerTemp
}) => {
  const arch = platformToArch(platform)
  const builder = await ensureBuilder({
    ctx,
    kind: 'pg',
    dockerfile: join(ROOT_DIR, 'pg/Dockerfile.builder'),
    runScript: join(ROOT_DIR, 'pg/builder-run.sh'),
    platform,
    arch,
    buildArgs: { PG_VERSION: pgVersion },
    rebuild: rebuildBuilder,
    ghaCacheScope: ghaCache ? 'pg-builder-' + pgVersion + '-' + arch : ''
  })

  const paths = cachePaths('pg', arch)
  ensureCacheDirs(paths, 'pg')
  const work = createWorkMount('pg', arch, runnerTemp)
  const outDir = mkdtempSync(join(tmpdir(), 'anydb-pg-out-'))

  try {
    const runCmd = [
      ...dockerCmd(ctx),
      'run',
      '--rm',
      '--platform',
      platform,
      '-e',
      'PG_VERSION=' + pgVersion,
      '-v',
      sourceDir + ':/src-anydb:ro',
      '-v',
      paths.target + ':/cache/target',
      '-v',
      paths.cargo + ':/cache/cargo',
      '-v',
      work.arg,
      '-v',
      outDir + ':/out',
      builder
    ]
    await cmdRun(runCmd, ROOT_DIR, 'pg builder run')

    const packCmd = [
      ...dockerCmd(ctx),
      'buildx',
      'build',
      '--platform',
      platform,
      '-f',
      join(ROOT_DIR, 'pg/Dockerfile.runtime'),
      '--build-arg',
      'PG_VERSION=' + pgVersion,
      '--build-context',
      'ext=' + outDir,
      '--label',
      'org.opencontainers.image.revision=' + revision
    ]
    for (const tag of tags) packCmd.push('-t', tag)
    if (metadataFile) packCmd.push('--metadata-file', metadataFile)
    packCmd.push(...outputArgs, ROOT_DIR)
    await cmdRun(packCmd, ROOT_DIR, 'buildx runtime pg')
  } finally {
    work.cleanup()
    rmSync(outDir, { recursive: true, force: true })
  }
}
