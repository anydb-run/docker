import { expect, test } from 'bun:test'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readReadmePayload, syncDockerHubReadme } from '../../ci/dockerHubReadme.js'
import { parseSourcePlan } from '../../ci/source.js'
import { cachePaths, platformToArch } from './cache.js'
import { cleanupAfterBuild } from './cleanup.js'
import { parseBuildArgs } from './cli.js'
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
  const calls = []
  const warnings = []
  const oldId = 'sha256:' + '1'.repeat(64)
  const danglingId = 'sha256:' + '2'.repeat(64)
  const newId = 'sha256:' + '3'.repeat(64)
  const origWarn = console.warn

  const exec = (cmd) => {
    const joined = cmd.join(' ')
    calls.push(joined)
    if (cmd[1] === 'ps' && joined.includes('project=anydb-pg')) {
      return [0, 'cid-local\n', '']
    }
    if (cmd[1] === 'ps' && joined.includes('ancestor=' + oldId)) {
      return [0, 'anydb-srv-dev-pg-1\n', '']
    }
    if (cmd[1] === 'inspect') {
      return [0, 'cid-local\t' + oldId + '\tanydb/pg:latest\t/anydb-pg-pg-1\n', '']
    }
    if (cmd[1] === 'rm') return [0, '', '']
    if (cmd[1] === 'images') {
      return [0, danglingId + '\t<none>\n' + newId + '\tlatest\n', '']
    }
    if (cmd[1] === 'rmi' && cmd[2] === oldId) {
      return [1, '', 'image is being used by running container ext']
    }
    if (cmd[1] === 'rmi' && cmd[2] === danglingId) {
      return [0, '', '']
    }
    return [0, '', '']
  }

  try {
    console.warn = (...args) => warnings.push(args.join(' '))
    cleanupAfterBuild({
      repo: 'anydb/pg',
      previousId: oldId,
      currentId: newId,
      composeProjects: ['anydb-pg'],
      exec
    })
    expect(calls.some((c) => c === 'docker rm -f cid-local')).toBe(true)
    expect(calls.some((c) => c.includes(' -v'))).toBe(false)
    expect(calls.some((c) => c === 'docker rmi ' + danglingId)).toBe(true)
    expect(calls.some((c) => c === 'docker rmi ' + newId)).toBe(false)
    expect(warnings.some((w) => w.includes('anydb-srv-dev-pg-1'))).toBe(true)
  } finally {
    console.warn = origWarn
  }
})

test('dockerHubReadme reads repo READMEs and falls back to users/login', async () => {
  for (const image of ['anydb', 'pg']) {
    const { bytes, payload } = readReadmePayload(image)
    expect(bytes).toBeGreaterThan(200)
    expect(bytes).toBeLessThanOrEqual(25000)
    expect(payload.description.length).toBeGreaterThan(20)
    expect(payload.full_description).not.toContain('**')
  }

  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body })
    if (url.endsWith('/v2/auth/token')) return new Response('', { status: 401 })
    if (url.endsWith('/v2/users/login')) {
      return new Response(JSON.stringify({ token: 'jwt-123' }), { status: 200 })
    }
    return new Response('{}', { status: 200 })
  }
  await syncDockerHubReadme({
    namespace: 'anydb',
    image: 'pg',
    username: 'bot',
    token: 'secret',
    fetchImpl
  })
  expect(calls.length).toBe(3)
  expect(calls[2].url).toBe('https://hub.docker.com/v2/repositories/anydb/pg/')
  expect(calls[2].method).toBe('PATCH')
  expect(calls[2].headers.Authorization).toBe('JWT jwt-123')
  const patched = JSON.parse(calls[2].body)
  expect(patched.full_description).toContain('POSTGRES_PASSWORD')
})

test('parseBuildArgs supports --anydb-ref and --workerd-ref', () => {
  const opts = parseBuildArgs(
    ['--anydb-ref', 'b802a4bcf', '--workerd-ref=e4de16dde', '--no-smoke'],
    true
  )
  expect(opts.anydbRef).toBe('b802a4bcf')
  expect(opts.workerdRef).toBe('e4de16dde')
  expect(opts.smoke).toBe(false)
  expect(opts.targets).toEqual(['pg', 'anydb'])
})
