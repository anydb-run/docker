import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROOT_DIR } from './path.js'

test('project selection, cache validation and failure isolation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-'))
  const file = (name) => join(dir, name)
  const cache = file('.pre')
  const invoke = (action, args = [], exit = 0) =>
    Bun.spawnSync([process.execPath, file(action + '.js'), ...args], {
      cwd: tmpdir(),
      env: { PATH: dir + ':/usr/bin:/bin', RESULT: String(exit) }
    })
  try {
    for (const path of ['up.js', 'down.js', 'lib', 'pg', 'anydb.dev', 'anydb'])
      cpSync(join(ROOT_DIR, path), file(path), { recursive: true })
    writeFileSync(file('docker'), '#!/bin/sh\npwd\necho "$@"\nexit "$RESULT"\n', { mode: 0o755 })
    const missing = invoke('up')
    expect(missing.exitCode).not.toBe(0)
    expect(missing.stderr.toString()).toContain('pg、anydb、anydb.dev')
    for (const invalid of ['../pg', '/tmp', 'pg\nanydb', 'pg\0', 'stale', 'pg ', '']) {
      writeFileSync(cache, invalid)
      expect(invoke('up').exitCode).not.toBe(0)
    }
    const ok = invoke('up', ['anydb.dev'])
    expect(ok.exitCode).toBe(0)
    expect(ok.stdout.toString()).toContain('/anydb.dev\n')
    expect(ok.stdout.toString()).toContain('compose.yaml up -d --wait --wait-timeout 150')
    const envText = readFileSync(file('.env'), 'utf8')
    expect(envText).toContain('ANYDB_INIT_USER=anydb\n')
    expect(envText).toMatch(/ANYDB_INIT_PASSWORD=[0-9a-f-]{36}\n/)
    expect(envText).toMatch(/ANYDB_POSTGRESQL_PASSWORD=[0-9a-f-]{36}\n/)
    expect(envText).toMatch(/POSTGRES_PASSWORD=[0-9a-f-]{36}\n/)
    expect(invoke('up').exitCode).toBe(0)
    expect(invoke('up', ['../pg']).exitCode).not.toBe(0)
    expect(invoke('up', ['pg'], 1).exitCode).not.toBe(0)
    expect(readFileSync(cache, 'utf8')).toBe('anydb.dev\n')
    expect(invoke('down', ['pg']).exitCode).toBe(0)
    expect(readFileSync(cache, 'utf8')).toBe('anydb.dev\n')
    expect(invoke('up', ['pg']).exitCode).toBe(0)
    expect(invoke('down').stdout.toString()).toContain('/pg\n')
    rmSync(cache)
    symlinkSync('pg/compose.yaml', cache)
    expect(invoke('up').exitCode).not.toBe(0)
    rmSync(file('anydb'), { recursive: true })
    symlinkSync('pg', file('anydb'))
    expect(invoke('up', ['anydb']).exitCode).not.toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dev builds use tracked working files and clean up even if Docker fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'build-'))
  try {
    const docker = join(dir, 'docker'),
      source = join(dir, 'anydb')
    mkdirSync(docker)
    for (const path of ['up.js', 'lib', 'anydb.dev'])
      cpSync(join(ROOT_DIR, path), join(docker, path), { recursive: true })
    for (const cwd of [source, join(source, 'worker/workerd')]) {
      mkdirSync(cwd, { recursive: true })
      execFileSync('git', ['init', '-q'], { cwd })
      writeFileSync(join(cwd, 'Cargo.toml'), 'old')
      writeFileSync(join(cwd, '.env'), 'ignored')
      writeFileSync(join(cwd, 'removed'), 'old')
      execFileSync('git', ['add', '-f', 'Cargo.toml', '.env', 'removed'], { cwd })
      rmSync(join(cwd, 'removed'))
      writeFileSync(join(cwd, 'Cargo.toml'), 'new')
      writeFileSync(join(cwd, 'untracked'), 'ignored')
    }
    mkdirSync(join(dir, 'bin'))
    writeFileSync(
      join(dir, 'bin/docker'),
      `#!/bin/sh
set -e
for src in "$ANYDB_SOURCE" "$WORKERD_SOURCE"; do
  test "$(cat "$src/Cargo.toml")" = new
  test ! -e "$src/.env"
  test ! -e "$src/untracked"
  test ! -e "$src/removed"
done
echo "$ANYDB_SOURCE" > ../snapshot
exit 1
`,
      { mode: 0o755 }
    )
    const result = Bun.spawnSync([process.execPath, 'up.js', 'anydb.dev', '--build'], {
      cwd: docker,
      env: { PATH: join(dir, 'bin') + ':' + process.env.PATH }
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout.toString()).toContain('--build')
    const snapshot = readFileSync(join(docker, 'snapshot'), 'utf8').trim()
    expect(existsSync(snapshot)).toBe(false)
    expect(existsSync(join(docker, '.pre'))).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('envEnsure, panelComposeWrite, anydb/compose.yaml, and smoke.js align with ANYDB_INIT_* and drop --mariadb-enabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'init-env-'))
  try {
    for (const path of ['lib', 'panel', 'anydb', 'smoke.js']) {
      cpSync(join(ROOT_DIR, path), join(dir, path), { recursive: true })
    }
    mkdirSync(join(dir, 'data'), { recursive: true })
    const script = `
      import { readFileSync } from 'node:fs'
      import { envEnsure, envRead } from './lib/env.js'
      import { panelComposeWrite, panelLiLoad } from './lib/panel.js'
      import { COMPOSE_PANEL, ENV_PATH } from './lib/path.js'

      const map1 = await envEnsure()
      const initPass = map1.get('ANYDB_INIT_PASSWORD')
      if (map1.get('ANYDB_INIT_USER') !== 'anydb') throw new Error('missing ANYDB_INIT_USER')
      if (!initPass) throw new Error('missing ANYDB_INIT_PASSWORD')
      if (map1.get('ANYDB_POSTGRESQL_PASSWORD') !== initPass) {
        throw new Error('ANYDB_POSTGRESQL_PASSWORD mismatch')
      }
      const envText = readFileSync(ENV_PATH, 'utf8')
      if (!envText.includes('ANYDB_INIT_USER=anydb')) throw new Error('missing user in .env')
      if (!envText.includes('ANYDB_INIT_PASSWORD=' + initPass)) throw new Error('missing pass in .env')

      const map2 = await envEnsure()
      if (map2.get('ANYDB_INIT_PASSWORD') !== initPass) throw new Error('password rotated unexpectedly')
      if (envRead().get('ANYDB_INIT_PASSWORD') !== initPass) throw new Error('envRead mismatch')

      const panelLi = await panelLiLoad()
      await panelComposeWrite(panelLi, map2)
      const panelYaml = readFileSync(COMPOSE_PANEL, 'utf8')
      if (panelYaml.includes('--mariadb-enabled')) {
        throw new Error('obsolete --mariadb-enabled flag still present')
      }
      if (!panelYaml.includes('--valkey-enabled=true')) {
        throw new Error('missing --valkey-enabled=true')
      }
    `
    const res = Bun.spawnSync([process.execPath, '-e', script], { cwd: dir })
    expect(res.exitCode).toBe(0)

    const composeYaml = readFileSync(join(ROOT_DIR, 'anydb', 'compose.yaml'), 'utf8')
    expect(composeYaml).toContain('ANYDB_INIT_USER: ${ANYDB_INIT_USER:-anydb}')
    expect(composeYaml).toContain(
      'ANYDB_INIT_PASSWORD: ${ANYDB_INIT_PASSWORD:?set ANYDB_INIT_PASSWORD}'
    )
    expect(composeYaml).not.toContain('ANYDB_POSTGRESQL_PASSWORD')

    const smokeText = readFileSync(join(ROOT_DIR, 'smoke.js'), 'utf8')
    expect(smokeText).toContain("ANYDB_INIT_USER: 'anydb'")
    expect(smokeText).toContain('ANYDB_INIT_PASSWORD:')
    expect(smokeText).toContain('PGPASSWORD: env.ANYDB_INIT_PASSWORD')
    expect(smokeText).not.toContain('ANYDB_POSTGRESQL_PASSWORD')

    const envExample = readFileSync(join(ROOT_DIR, '.env.example'), 'utf8')
    expect(envExample).toContain('ANYDB_INIT_USER=anydb')
    expect(envExample).toContain('ANYDB_INIT_PASSWORD=secret')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('envEnsure preserves legacy ANYDB_POSTGRESQL_PASSWORD and ANYDB_PASSWORD without rotating on upgrade', () => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-env-'))
  try {
    cpSync(join(ROOT_DIR, 'lib'), join(dir, 'lib'), { recursive: true })
    const script = `
      import { readFileSync, writeFileSync } from 'node:fs'
      import { envEnsure } from './lib/env.js'
      import { ENV_PATH } from './lib/path.js'

      writeFileSync(ENV_PATH, 'ANYDB_POSTGRESQL_PASSWORD=legacy-pw-123\\n', 'utf8')
      const upgraded = await envEnsure()
      if (upgraded.get('ANYDB_INIT_USER') !== 'anydb') {
        throw new Error('expected ANYDB_INIT_USER=anydb')
      }
      if (upgraded.get('ANYDB_INIT_PASSWORD') !== 'legacy-pw-123') {
        throw new Error('expected legacy ANYDB_POSTGRESQL_PASSWORD to be preserved as ANYDB_INIT_PASSWORD')
      }
      if (upgraded.get('ANYDB_POSTGRESQL_PASSWORD') !== 'legacy-pw-123') {
        throw new Error('expected ANYDB_POSTGRESQL_PASSWORD to stay legacy-pw-123')
      }
      const upgradedText = readFileSync(ENV_PATH, 'utf8')
      if (!upgradedText.includes('ANYDB_INIT_PASSWORD=legacy-pw-123')) {
        throw new Error('expected upgraded .env to persist ANYDB_INIT_PASSWORD=legacy-pw-123')
      }

      writeFileSync(ENV_PATH, 'ANYDB_PASSWORD=older-pw-456\\n', 'utf8')
      const fromAncient = await envEnsure()
      if (
        fromAncient.get('ANYDB_INIT_PASSWORD') !== 'older-pw-456' ||
        fromAncient.get('ANYDB_POSTGRESQL_PASSWORD') !== 'older-pw-456'
      ) {
        throw new Error('expected ANYDB_PASSWORD fallback without rotation')
      }
      const ancientText = readFileSync(ENV_PATH, 'utf8')
      if (ancientText.includes('ANYDB_PASSWORD=')) {
        throw new Error('expected legacy ANYDB_PASSWORD key to be cleaned up after migration')
      }
    `
    const res = Bun.spawnSync([process.execPath, '-e', script], { cwd: dir })
    expect(res.exitCode).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
