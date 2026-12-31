import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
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

test('parseSourcePlan validates pinned anydb source URL for pg and rejects anydb', () => {
  const a = 'a'.repeat(40)
  const pgPlan = parseSourcePlan('pg', {
    dockerfile: 'pg/Dockerfile',
    additional_contexts: {
      source: 'https://github.com/anydb-run/anydb.git#' + a
    }
  })
  expect(pgPlan.revision).toBe(a)
  expect(pgPlan.sourceUrl).toBe('https://github.com/anydb-run/anydb.git')

  expect(() =>
    parseSourcePlan('anydb', {
      dockerfile: 'anydb/Dockerfile',
      additional_contexts: {
        source: 'https://github.com/anydb-run/anydb.git#' + a
      }
    })
  ).toThrow()

  expect(() =>
    parseSourcePlan('pg', {
      dockerfile: 'pg/Dockerfile',
      additional_contexts: {
        source: 'https://github.com/anydb-run/anydb.git#main'
      }
    })
  ).toThrow()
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

test('dockerHubReadme reads pg README and falls back to users/login', async () => {
  const { bytes, payload } = readReadmePayload('pg')
  expect(bytes).toBeGreaterThan(200)
  expect(bytes).toBeLessThanOrEqual(25000)
  expect(payload.description.length).toBeGreaterThan(20)
  expect(payload.full_description).not.toContain('**')
  expect(() => readReadmePayload('anydb')).toThrow()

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

test('parseBuildArgs supports --anydb-ref and defaults targets to pg', () => {
  const opts = parseBuildArgs(['--anydb-ref', 'b802a4bcf', '--no-smoke'], true)
  expect(opts.anydbRef).toBe('b802a4bcf')
  expect(opts.smoke).toBe(false)
  expect(opts.targets).toEqual(['pg'])
  expect(() => parseBuildArgs(['anydb'], true)).toThrow()
})

test('pg Dockerfile and builder-run.sh generate minimal root Cargo.toml for spi/hash', () => {
  const dockerDir = resolve(import.meta.dir, '../..')
  const dockerfile = readFileSync(join(dockerDir, 'pg/Dockerfile'), 'utf8')
  const builderRun = readFileSync(join(dockerDir, 'pg/builder-run.sh'), 'utf8')

  const dfMatch = dockerfile.match(
    /RUN\s+(printf\s+'%s\\n'[\s\S]*?>\s*\/src\/Cargo\.toml)/
  )
  expect(dfMatch).not.toBeNull()

  const brMatch = builderRun.match(
    /(tmp_manifest="\$\(mktemp\)"[\s\S]*?if\s+!\s+cmp\s+-s[\s\S]*?\nfi)/
  )
  expect(brMatch).not.toBeNull()

  const tmp = mkdtempSync(join(tmpdir(), 'anydb-pg-manifest-'))
  try {
    const dfOut = join(tmp, 'Dockerfile.Cargo.toml')
    const brOut = join(tmp, 'builder-run.Cargo.toml')

    const dfScript = dfMatch[1]
      .replace(/\\\r?\n/g, ' ')
      .replace('/src/Cargo.toml', dfOut)
    const dfRes = Bun.spawnSync(['sh', '-c', dfScript])
    expect(dfRes.exitCode).toBe(0)

    const brScript = 'set -euo pipefail\n' + brMatch[1].replaceAll('/work/src/Cargo.toml', brOut)
    const brRes = Bun.spawnSync(['bash', '-c', brScript])
    expect(brRes.exitCode).toBe(0)

    const dfText = readFileSync(dfOut, 'utf8')
    const brText = readFileSync(brOut, 'utf8')
    expect(dfText).toBe(brText)

    // Re-running builder-run.sh snippet with unchanged manifest must preserve mtime.
    const mtimeBefore = statSync(brOut).mtimeMs
    const brRes2 = Bun.spawnSync(['bash', '-c', brScript])
    expect(brRes2.exitCode).toBe(0)
    expect(statSync(brOut).mtimeMs).toBe(mtimeBefore)

    const rootManifest = Bun.TOML.parse(dfText)
    expect(rootManifest.workspace?.resolver).toBe('2')
    expect(rootManifest.workspace?.members).toEqual(['spi/hash'])
    expect(rootManifest.workspace?.exclude).toEqual(['alg', 'plugin', 'type'])
    expect(rootManifest['cargo-features']).toBeUndefined()
    expect(rootManifest.profile).toBeUndefined()
    expect(rootManifest.workspace?.dependencies).toBeUndefined()

    const dfCopies = [...dockerfile.matchAll(/^COPY --from=source\s+(\S+)\s+\S+$/gm)].map(
      (m) => m[1]
    )
    const brSyncs = [
      ...builderRun.matchAll(/^rsync\s+-a(?:\s+--delete\s+--exclude='target')?\s+\/src-anydb\/(\S+?)\/?\s+\/work\/src\//gm)
    ].map((m) => m[1])
    expect(dfCopies).toEqual(brSyncs)
    expect(dfCopies).toContain('spi/hash')

    const anydbDir = resolve(dockerDir, '../anydb')
    if (existsSync(join(anydbDir, 'Cargo.toml'))) {
      const anydbRoot = Bun.TOML.parse(readFileSync(join(anydbDir, 'Cargo.toml'), 'utf8'))
      expect(rootManifest.workspace?.lints).toEqual(anydbRoot.workspace?.lints)

      const spiHash = Bun.TOML.parse(readFileSync(join(anydbDir, 'spi/hash/Cargo.toml'), 'utf8'))
      expect(spiHash.lints?.workspace).toBe(true)
      expect(rootManifest.workspace?.members).toContain('spi/hash')

      // Walk local path dependencies from plugin/pgext and verify every workspace = true
      // resolves to a copied (or generated root) workspace manifest within the copied set.
      const copiedSet = new Set(dfCopies)
      const findWorkspaceManifest = (relCrateDir) => {
        let cur = relCrateDir
        while (true) {
          const candidate = cur ? cur + '/Cargo.toml' : 'Cargo.toml'
          if (cur === '' && rootManifest.workspace) return rootManifest
          if (cur !== relCrateDir && copiedSet.has(candidate)) {
            const parsed = Bun.TOML.parse(readFileSync(join(anydbDir, candidate), 'utf8'))
            if (parsed.workspace) return parsed
          }
          if (!cur) return null
          const parent = dirname(cur)
          cur = parent === '.' ? '' : parent
        }
      }

      const pgextPath = 'plugin/pgext'
      const pgextManifest = Bun.TOML.parse(
        readFileSync(join(anydbDir, pgextPath, 'Cargo.toml'), 'utf8')
      )
      expect(pgextManifest.workspace?.members).toEqual([])

      const visited = new Set([pgextPath])
      const queue = [pgextPath]
      while (queue.length > 0) {
        const relDir = queue.shift()
        expect(copiedSet.has(relDir)).toBe(true)
        const manifest = Bun.TOML.parse(readFileSync(join(anydbDir, relDir, 'Cargo.toml'), 'utf8'))
        const usesWorkspace =
          manifest.lints?.workspace === true ||
          Object.values(manifest.package || {}).some((v) => v?.workspace === true) ||
          Object.values(manifest.dependencies || {}).some((v) => v?.workspace === true)
        if (usesWorkspace) {
          const ws = findWorkspaceManifest(relDir)
          expect(ws).not.toBeNull()
          if (manifest.lints?.workspace === true) {
            expect(ws.workspace?.lints).toBeDefined()
          }
        }
        for (const dep of Object.values(manifest.dependencies || {})) {
          if (dep && typeof dep === 'object' && typeof dep.path === 'string') {
            const depRel = resolve('/', relDir, dep.path).slice(1)
            if (!visited.has(depRel)) {
              visited.add(depRel)
              queue.push(depRel)
            }
          }
        }
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
