// Shared host/CI cache path layout and native Linux workspace mounting.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const PLATFORM_ARCH = {
  'linux/amd64': 'amd64',
  'linux/arm64': 'arm64'
}

export const nativePlatform = () => {
  if (process.arch === 'x64') return 'linux/amd64'
  if (process.arch === 'arm64') return 'linux/arm64'
  throw new Error('Unsupported host arch: ' + process.arch)
}

export const platformToArch = (platform) => {
  const arch = PLATFORM_ARCH[platform]
  if (!arch) throw new Error('Unsupported platform: ' + platform)
  return arch
}

export const cachePaths = (kind, arch, env = process.env) => {
  const base = env.ANYDB_DOCKER_CACHE || join(homedir(), '.cache', 'anydb-docker')
  const targetRoot = env.CARGO_TARGET_DIR || join(base, 'target')
  const targetName =
    kind === 'pg' ? 'docker-pg-linux-' + arch : 'docker-linux-' + arch
  return {
    base,
    cargo: join(base, 'cargo'),
    target: join(targetRoot, targetName),
    bazelDisk: join(base, 'bazel', 'disk-' + arch),
    bazelRepo: join(base, 'bazel', 'repo')
  }
}

export const ensureCacheDirs = (paths, kind) => {
  const dirs = [paths.cargo, paths.target]
  if (kind === 'anydb') dirs.push(paths.bazelDisk, paths.bazelRepo)
  for (const dir of dirs) mkdirSync(dir, { recursive: true })
}

export const createWorkMount = (kind, arch, runnerTemp = process.env.RUNNER_TEMP) => {
  if (process.env.GITHUB_ACTIONS === 'true') {
    const dir = mkdtempSync(join(runnerTemp || tmpdir(), 'anydb-work-' + kind + '-'))
    return {
      arg: dir + ':/work',
      cleanup: () => rmSync(dir, { recursive: true, force: true })
    }
  }
  return {
    arg: 'anydb-builder-work-' + kind + '-' + arch + ':/work',
    cleanup: () => {}
  }
}
