import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseSourcePlan } from '../../ci/source.js'
import { cachePaths, platformToArch } from './cache.js'
import { cleanupAfterBuild } from './cleanup.js'
import { pinComposeText } from './pin.js'

test('cachePaths isolates cargo targets and honors env overrides', () => {
  const def = cachePaths('anydb', 'arm64', {})
  expect(def.base).toBe(join(homedir(), '.cache', 'anydb-docker'))
  expect(def.cargo).toBe(join(def.base, 'cargo'))
  expect(def.target).toBe(join(def.base, 'target', 'docker-linux-arm64'))
  expect(def.bazelDisk).toBe(join(def.base, 'bazel', 'disk-arm64'))
  expect(def.bazelRepo).toBe(join(def.base, 'bazel', 'repo'))

  const pg = cachePaths('pg', 'amd64', {
    ANYDB_DOCKER_CACHE: '/data/cache',
    CARGO_TARGET_DIR: '/fast/target'
  })
  expect(pg.base).toBe('/data/cache')
  expect(pg.cargo).toBe('/data/cache/cargo')
  expect(pg.target).toBe('/fast/target/docker-pg-linux-amd64')

  expect(platformToArch('linux/amd64')).toBe('amd64')
  expect(platformToArch('linux/arm64')).toBe('arm64')
  expect(() => platformToArch('linux/s390x')).toThrow()
})

test('pinComposeText updates SHAs and strips legacy workerd subpath', () => {
  const oldA = '1'.repeat(40)
  const oldW = '2'.repeat(40)
  const newA = 'a'.repeat(40)
  const newW = 'b'.repeat(40)
  const yaml = [
    'source: ${ANYDB_SOURCE:-https://github.com/anydb-run/anydb.git#' + oldA + '}',
    'workerd: ${WORKERD_SOURCE:-https://github.com/anydb-run/anydb-workerd.git#' + oldW + ':anydb/rs}'
  ].join('\n')
  const updated = pinComposeText(yaml, { anydbSha: newA, workerdSha: newW })
  expect(updated).toContain('anydb.git#' + newA + '}')
  expect(updated).toContain('anydb-workerd.git#' + newW + '}')
  expect(updated).not.toContain(':anydb/rs')
  expect(pinComposeText(updated, { anydbSha: newA, workerdSha: newW })).toBe(updated)
})

test('parseSourcePlan validates full workerd repo URL and pinned SHAs', () => {
  const a = 'a'.repeat(40)
  const w = 'b'.repeat(40)
  const anydbPlan = parseSourcePlan('anydb', {
    dockerfile: 'anydb/Dockerfile',
    additional_contexts: {
      source: 'https://github.com/anydb-run/anydb.git#' + a,
      workerd: 'https://github.com/anydb-run/anydb-workerd.git#' + w
    }
  })
  expect(anydbPlan.revision).toBe(a)
  expect(anydbPlan.workerdRevision).toBe(w)
  expect(anydbPlan.sourceUrl).toBe('https://github.com/anydb-run/anydb.git')
  expect(anydbPlan.workerdUrl).toBe('https://github.com/anydb-run/anydb-workerd.git')

  expect(() =>
    parseSourcePlan('anydb', {
      dockerfile: 'anydb/Dockerfile',
      additional_contexts: {
        source: 'https://github.com/anydb-run/anydb.git#' + a,
        workerd: 'https://github.com/anydb-run/anydb-workerd.git#' + w + ':anydb/rs'
      }
    })
  ).toThrow()

  const pgPlan = parseSourcePlan('pg', {
    dockerfile: 'pg/Dockerfile',
    additional_contexts: {
      source: 'https://github.com/anydb-run/anydb.git#' + a
    }
  })
  expect(pgPlan.revision).toBe(a)
  expect(pgPlan.workerdRevision).toBe('')
})

test('cleanupAfterBuild removes local containers without -v and warns on external image users', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cleanup-'))
  const logFile = join(dir, 'calls.log')
  const origPath = process.env.PATH
  const origWarn = console.warn
  const warnings = []
  const oldId = 'sha256:' + '1'.repeat(64)
  const danglingId = 'sha256:' + '2'.repeat(64)
  const newId = 'sha256:' + '3'.repeat(64)

  writeFileSync(
    join(dir, 'docker'),
    `#!/bin/sh
echo "$@" >> "${logFile}"
if [ "$1" = "ps" ] && echo "$*" | grep -q "project=anydb-pg"; then
  echo "cid-local"
  exit 0
fi
if [ "$1" = "ps" ] && echo "$*" | grep -q "ancestor=${oldId}"; then
  echo "anydb-srv-dev-pg-1"
  exit 0
fi
if [ "$1" = "inspect" ]; then
  echo "cid-local\t${oldId}\tanydb/pg:latest\t/anydb-pg-pg-1"
  exit 0
fi
if [ "$1" = "rm" ]; then
  exit 0
fi
if [ "$1" = "images" ]; then
  echo "${danglingId}\t<none>"
  echo "${newId}\tlatest"
  exit 0
fi
if [ "$1" = "rmi" ] && [ "$2" = "${oldId}" ]; then
  echo "image is being used by running container ext" >&2
  exit 1
fi
if [ "$1" = "rmi" ] && [ "$2" = "${danglingId}" ]; then
  exit 0
fi
exit 0
`,
    { mode: 0o755 }
  )

  try {
    process.env.PATH = dir + ':' + origPath
    console.warn = (...args) => warnings.push(args.join(' '))
    cleanupAfterBuild({
      repo: 'anydb/pg',
      previousId: oldId,
      currentId: newId,
      composeProjects: ['anydb-pg']
    })
    const calls = readFileSync(logFile, 'utf8')
    expect(calls).toContain('rm -f cid-local')
    expect(calls).not.toContain('rm -fv')
    expect(calls).not.toContain('rm -f -v')
    expect(calls).toContain('rmi ' + danglingId)
    expect(calls).not.toContain('rmi ' + newId)
    expect(warnings.some((w) => w.includes('anydb-srv-dev-pg-1'))).toBe(true)
  } finally {
    process.env.PATH = origPath
    console.warn = origWarn
    rmSync(dir, { recursive: true, force: true })
  }
})
