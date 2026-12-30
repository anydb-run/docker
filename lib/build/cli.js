// Shared CLI parsing and local build runner for build.{js,anydb.js,pg.js}.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CMD_CODE, CMD_ERR, cmdCapture, cmdRun } from '../cmd.js'
import { ROOT_DIR } from '../path.js'
import { buildAnydb } from './anydb.js'
import { nativePlatform } from './cache.js'
import { cleanupAfterBuild, imageIdOf } from './cleanup.js'
import { buildPg } from './pg.js'
import { gitResolve, pinCompose } from './pin.js'

const COMPOSE_PROJECTS = {
  anydb: ['anydb', 'anydb-pg-dev'],
  pg: ['anydb-pg', 'anydb-pg-dev']
}

const exportArchive = (repo, sha, prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const res = cmdCapture(
    ['sh', '-c', 'git -C "$1" archive "$2" | tar -x -C "$3"', '--', repo, sha, dir],
    ROOT_DIR
  )
  if (res[CMD_CODE] !== 0) {
    rmSync(dir, { recursive: true, force: true })
    throw new Error('Failed to export ' + repo + '@' + sha.slice(0, 12) + ': ' + res[CMD_ERR].trim())
  }
  return dir
}

export const parseBuildArgs = (argv, allowTargets = false) => {
  const opts = {
    smoke: true,
    clean: true,
    pin: true,
    rebuildBuilder: false,
    platform: process.env.DOCKER_PLATFORM || nativePlatform(),
    ctx: process.env.DOCKER_CONTEXT || '',
    pgVersion: process.env.PG_VERSION || '19',
    anydbRef: '',
    workerdRef: '',
    targets: [],
    help: false
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error('Missing value for ' + arg)
      return argv[++i]
    }
    if (arg === '-h' || arg === '--help') opts.help = true
    else if (arg === '--no-smoke') opts.smoke = false
    else if (arg === '--no-clean') opts.clean = false
    else if (arg === '--no-pin') opts.pin = false
    else if (arg === '--rebuild-builder') opts.rebuildBuilder = true
    else if (arg === '--platform') opts.platform = next()
    else if (arg.startsWith('--platform=')) opts.platform = arg.slice(11)
    else if (arg === '--context') opts.ctx = next()
    else if (arg.startsWith('--context=')) opts.ctx = arg.slice(10)
    else if (arg === '--pg-version') opts.pgVersion = next()
    else if (arg.startsWith('--pg-version=')) opts.pgVersion = arg.slice(13)
    else if (arg === '--anydb-ref') opts.anydbRef = next()
    else if (arg.startsWith('--anydb-ref=')) opts.anydbRef = arg.slice(12)
    else if (arg === '--workerd-ref') opts.workerdRef = next()
    else if (arg.startsWith('--workerd-ref=')) opts.workerdRef = arg.slice(14)
    else if (allowTargets && ['pg', 'anydb'].includes(arg)) opts.targets.push(arg)
    else throw new Error('Unknown argument: ' + arg)
  }
  if (allowTargets && !opts.targets.length) opts.targets = ['pg', 'anydb']
  return opts
}

export const printBuildHelp = (cmdName, allowTargets = false) => {
  const targetPart = allowTargets ? ' [pg] [anydb]' : ''
  console.log(
    'Usage: ' +
      cmdName +
      targetPart +
      ' [--no-smoke] [--no-clean] [--no-pin] [--rebuild-builder]' +
      ' [--platform <p>] [--context <name>] [--pg-version <ver>]' +
      ' [--anydb-ref <ref>] [--workerd-ref <ref>]'
  )
}

export const runLocalBuild = async (kind, opts) => {
  const repo = 'anydb/' + kind
  const tag = repo + ':latest'
  const anydbDir = join(ROOT_DIR, '../anydb')
  const workerdDir = join(anydbDir, 'worker/workerd')
  const anydbSha = opts.anydbRef ? gitResolve(anydbDir, opts.anydbRef) : ''
  const workerdSha =
    kind === 'anydb' && opts.workerdRef ? gitResolve(workerdDir, opts.workerdRef) : ''
  const revision = anydbSha || gitResolve(anydbDir, 'HEAD')
  const previousId = imageIdOf(opts.ctx, tag)
  const tempDirs = []

  try {
    const sourceDir = anydbSha ? exportArchive(anydbDir, anydbSha, 'anydb-src-') : anydbDir
    if (anydbSha) tempDirs.push(sourceDir)
    const targetWorkerdDir =
      kind === 'anydb' && workerdSha
        ? exportArchive(workerdDir, workerdSha, 'anydb-workerd-')
        : workerdDir
    if (kind === 'anydb' && workerdSha) tempDirs.push(targetWorkerdDir)

    if (kind === 'anydb') {
      await buildAnydb({
        sourceDir,
        workerdDir: targetWorkerdDir,
        platform: opts.platform,
        ctx: opts.ctx,
        rebuildBuilder: opts.rebuildBuilder,
        tags: [tag],
        revision
      })
    } else {
      await buildPg({
        sourceDir,
        pgVersion: opts.pgVersion,
        platform: opts.platform,
        ctx: opts.ctx,
        rebuildBuilder: opts.rebuildBuilder,
        tags: [tag],
        revision
      })
    }

    if (opts.smoke) {
      const env =
        kind === 'pg'
          ? { ...process.env, PG_IMAGE: tag, PG_EXPECTED: '' }
          : { ...process.env, ANYDB_IMAGE: tag }
      await cmdRun(
        [process.execPath, join(ROOT_DIR, 'smoke.js'), kind],
        ROOT_DIR,
        'smoke ' + kind,
        env
      )
    }

    const currentId = imageIdOf(opts.ctx, tag)
    if (opts.clean) {
      cleanupAfterBuild({
        ctx: opts.ctx,
        repo,
        previousId,
        currentId,
        composeProjects: COMPOSE_PROJECTS[kind]
      })
    }

    if (opts.pin) {
      pinCompose(kind, { anydbDir, workerdDir, anydbSha, workerdSha })
    }
  } finally {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
  }
}
