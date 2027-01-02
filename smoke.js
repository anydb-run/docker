#!/usr/bin/env bun
import { strict as assert } from 'node:assert'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { capture, run } from './ci/lib.js'

const service_li = Bun.argv.slice(2)
if (!service_li.length) service_li.push('pg', 'anydb')
if (service_li.some((service) => !['pg', 'anydb'].includes(service)))
  throw new Error('Usage: ./smoke.js [pg] [anydb]')

// Use only disposable volumes, ports and credentials, even when run from a live deployment.
const dir = mkdtempSync(join(tmpdir(), 'anydb-')),
  env = {
    POSTGRES_PASSWORD: crypto.randomUUID(),
    ANYDB_INIT_USER: 'anydb',
    ANYDB_INIT_PASSWORD: crypto.randomUUID(),
    DEV_ANYDB_DATA: dir,
    STORAGE_USER: process.getuid() + ':' + process.getgid(),
    PG_PORT: '0',
    DEV_PG_PORT: '0',
    DEV_ANYDB_PORT: '0',
    DEV_ANYDB_VALKEY_PORT: '0',
    DEV_ANYDB_S3_PORT: '0',
    DEV_ANYDB_ADMIN_PORT: '0'
  },
  base = ['docker', 'compose', '-p', 'smoke-' + crypto.randomUUID(), '-f', service_li.includes('anydb') ? 'anydb.dev/compose.yaml' : 'pg/compose.yaml'],
  compose = (...arg) => run([...base, ...arg], { env }),
  up = () => compose('up', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '150', ...service_li),
  request = (port, path) => {
    const { stdout, stderr, code } = capture([...base, 'port', 'anydb', port], { env })
    assert.equal(code, 0, stderr)
    return fetch('http://' + stdout + path, { signal: AbortSignal.timeout(5000) })
  },
  checkEndpoints = async () => {
    const health = await request('9187', '/healthz')
    assert.equal(health.status, 200)
    const s3 = await request('9000', '/')
    assert.equal(s3.status, 403)
    assert.match(await s3.text(), /<Code>AccessDenied<\/Code>/)
  },
  query = (sql) => {
    const { stdout, stderr, code } = capture([
      ...base, 'exec', '-T', 'pg', 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1',
      '-U', 'postgres', '-d', 'anydb', '-c', sql
    ], { env })
    assert.equal(code, 0, stderr)
    return stdout
  },
  anyQuery = (sql) => {
    const { stdout, stderr, code } = capture([
      ...base, 'exec', '-T', '-e', 'PGPASSWORD', 'anydb', '/usr/local/bin/anydb',
      '--host', '127.0.0.1', '--port', '5432', '--no-tls', '--user', 'anydb',
      '--database', 'anydb', '--format', 'csv', 'shell', '-c', sql
    ], { env: { ...env, PGPASSWORD: env.ANYDB_INIT_PASSWORD } })
    assert.equal(code, 0, stderr)
    return stdout
  },
  pg = service_li.includes('pg'),
  anydb = service_li.includes('anydb'),
  objectDir = join(dir, 'obj-core-0')

try {
  await up()
  if (pg) {
    const version = query('SHOW server_version').split(' ')[0]
    if (process.env.PG_EXPECTED) assert.equal(version, process.env.PG_EXPECTED)
    console.log('PostgreSQL ' + version)
    assert.equal(query("SELECT count(*) FROM pg_extension WHERE extname='anydb_pgext'"), '1')
    query('CREATE DATABASE pgext_install TEMPLATE template0')
    await compose('exec', '-T', 'pg', 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres',
      '-d', 'pgext_install', '-c', 'CREATE EXTENSION anydb_pgext', '-c', "SELECT '255'::u8")
    query(
      "CREATE TABLE check_pg AS SELECT '255'::u8 AS n, '[1,2]'::vector AS v, " +
        "'\\x00112233445566778899aabbccddeeff'::hash16 AS h16, " +
        "'\\x000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'::hash32 AS h32"
    )
    assert.equal(query("SELECT pg_column_size(h16) || ',' || pg_column_size(h32) FROM check_pg"), '16,32')
    assert.equal(query("SELECT ('00112233-4455-6677-8899-aabbccddeeff'::uuid)::hash16::uuid::text"), '00112233-4455-6677-8899-aabbccddeeff')
    assert.equal(query("SELECT octet_length(h16) || ',' || octet_length(h32) FROM check_pg"), '16,32')
    query('CREATE INDEX check_pg_h16_idx ON check_pg (h16)')
    query('CREATE INDEX check_pg_h32_idx ON check_pg USING hash (h32)')
    assert.equal(query("SELECT min(h16)::text || '|' || max(h32)::text FROM check_pg"),
      '\\x00112233445566778899aabbccddeeff|\\x000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f')
  }
  if (anydb) {
    await checkEndpoints()
    anyQuery('CREATE TABLE check_obj (id int PRIMARY KEY)')
    anyQuery('INSERT INTO check_obj VALUES (42)')
    assert.ok(readdirSync(join(objectDir, 'segments')).length)
  }
  await compose('down')
  await up()
  if (pg) {
    assert.equal(
      query('SELECT n,v,h16,h32 FROM check_pg'),
      '255|[1,2]|\\x00112233445566778899aabbccddeeff|\\x000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'
    )
  }
  if (anydb) {
    await checkEndpoints()
    assert.equal(anyQuery('SELECT id FROM check_obj').split('\n').at(-1), '42')
  }
} catch (error) {
  // Never echo database logs containing connection details in CI.
  await compose('ps')
  throw error
} finally {
  await compose('down', '-v')
  rmSync(dir, { recursive: true, force: true })
}
