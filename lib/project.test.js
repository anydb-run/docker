import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROOT_DIR } from './path.js'

test('project selection, cache validation and failure isolation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-'))
  const file = (name) => join(dir, name)
  const cache = file('.pre')
  const invoke = (action, args = [], exit = 0) => Bun.spawnSync([process.execPath, file(action + '.js'), ...args], {
    cwd: tmpdir(), env: { PATH: dir + ':/usr/bin:/bin', RESULT: String(exit) }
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
    const docker = join(dir, 'docker'), source = join(dir, 'anydb')
    mkdirSync(docker)
    for (const path of ['up.js', 'lib', 'anydb.dev'])
      cpSync(join(ROOT_DIR, path), join(docker, path), { recursive: true })
    for (const cwd of [source, join(source, 'worker/workerd/anydb/rs')]) {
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
    writeFileSync(join(dir, 'bin/docker'), `#!/bin/sh
set -e
for src in "$ANYDB_SOURCE" "$WORKERD_SOURCE"; do
  test "$(cat "$src/Cargo.toml")" = new
  test ! -e "$src/.env"
  test ! -e "$src/untracked"
  test ! -e "$src/removed"
done
echo "$ANYDB_SOURCE" > ../snapshot
exit 1
`, { mode: 0o755 })
    const result = Bun.spawnSync([process.execPath, 'up.js', 'anydb.dev', '--build'], {
      cwd: docker, env: { PATH: join(dir, 'bin') + ':' + process.env.PATH }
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
