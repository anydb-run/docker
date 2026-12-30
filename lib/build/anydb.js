// Unified AnyDB (with integrated worker_workerd) build pipeline.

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

export const buildAnydb = async ({
  sourceDir,
  workerdDir,
  platform,
  ctx = '',
  rebuildBuilder = false,
  tags = [],
  revision = 'unknown',
  version = '0.1.0',
  metadataFile = '',
  outputArgs = ['--load'],
  ghaCache = false,
  runnerTemp
}) => {
  const arch = platformToArch(platform)
  const builder = await ensureBuilder({
    ctx,
    kind: 'anydb',
    dockerfile: join(ROOT_DIR, 'anydb/Dockerfile.builder'),
    runScript: join(ROOT_DIR, 'anydb/builder-run.sh'),
    platform,
    arch,
    rebuild: rebuildBuilder,
    ghaCacheScope: ghaCache ? 'anydb-builder-' + arch : ''
  })

  const paths = cachePaths('anydb', arch)
  ensureCacheDirs(paths, 'anydb')
  const work = createWorkMount('anydb', arch, runnerTemp)
  const outDir = mkdtempSync(join(tmpdir(), 'anydb-out-'))

  try {
    const runCmd = [
      ...dockerCmd(ctx),
      'run',
      '--rm',
      '--platform',
      platform,
      '-v',
      sourceDir + ':/src-anydb:ro',
      '-v',
      workerdDir + ':/src-workerd:ro',
      '-v',
      paths.target + ':/cache/target',
      '-v',
      paths.cargo + ':/cache/cargo',
      '-v',
      paths.bazelDisk + ':/cache/bazel/disk',
      '-v',
      paths.bazelRepo + ':/cache/bazel/repo',
      '-v',
      work.arg,
      '-v',
      outDir + ':/out'
    ]
    if (process.env.GITHUB_ACTIONS) {
      runCmd.push('-e', 'GITHUB_ACTIONS')
    }
    if (process.env.CARGO_PROFILE_RELEASE_LTO) {
      runCmd.push('-e', 'CARGO_PROFILE_RELEASE_LTO')
    }
    if (process.env.CARGO_PROFILE_RELEASE_CODEGEN_UNITS) {
      runCmd.push('-e', 'CARGO_PROFILE_RELEASE_CODEGEN_UNITS')
    }
    runCmd.push(builder)
    await cmdRun(runCmd, ROOT_DIR, 'anydb builder run')

    const packCmd = [
      ...dockerCmd(ctx),
      'buildx',
      'build',
      '--platform',
      platform,
      '-f',
      join(ROOT_DIR, 'anydb/Dockerfile.runtime'),
      '--build-context',
      'bin=' + outDir,
      '--build-context',
      'source=' + sourceDir,
      '--build-arg',
      'VERSION=' + version,
      '--build-arg',
      'REVISION=' + revision,
      '--label',
      'org.opencontainers.image.revision=' + revision
    ]
    for (const tag of tags) packCmd.push('-t', tag)
    if (metadataFile) packCmd.push('--metadata-file', metadataFile)
    packCmd.push(...outputArgs, ROOT_DIR)
    await cmdRun(packCmd, ROOT_DIR, 'buildx runtime anydb')
  } finally {
    work.cleanup()
    rmSync(outDir, { recursive: true, force: true })
  }
}
