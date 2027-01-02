// Persistent .env secret generation and extensible env spec resolution.

import { existsSync, readFileSync } from 'node:fs'
import { chmod } from 'node:fs/promises'
import { ENV_PATH } from './path.js'

const randomSecret = () => crypto.randomUUID().replaceAll('-', ''),
  envParse = (text) => {
    const out_map = new Map()
    for (const raw of text.split('\n')) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const idx = line.indexOf('=')
      if (idx > 0) {
        out_map.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim())
      }
    }
    return out_map
  },
  CORE_SPEC_LI = [
    ['ANYDB_IMAGE', (old_map, key) => old_map.get(key) || 'anydb/anydb:latest'],
    ['ANYDB_PG_PORT', (old_map, key) => old_map.get(key) || '5432'],
    ['ANYDB_S3_PORT', (old_map, key) => old_map.get(key) || '9000'],
    ['ANYDB_MARIADB_PORT', (old_map, key) => old_map.get(key) || '3306'],
    ['ANYDB_VALKEY_PORT', (old_map, key) => old_map.get(key) || '6379'],
    ['ANYDB_ADMIN_PORT', (old_map, key) => old_map.get(key) || '9187'],
    ['ANYDB_INIT_USER', (old_map, key) => old_map.get(key) || 'anydb'],
    [
      'ANYDB_INIT_PASSWORD',
      (old_map, key) =>
        old_map.get(key) ||
        old_map.get('ANYDB_POSTGRESQL_PASSWORD') ||
        old_map.get('ANYDB_PASSWORD') ||
        randomSecret()
    ],
    [
      'ANYDB_POSTGRESQL_PASSWORD',
      (_old_map, _key, _lang, env_map) => env_map.get('ANYDB_INIT_PASSWORD')
    ],
    ['ANYDB_MARIADB_USER', (old_map, key) => old_map.get(key) || 'anydb'],
    ['ANYDB_MARIADB_PASSWORD', (old_map, key) => old_map.get(key) || randomSecret()],
    ['ANYDB_VALKEY_PASSWORD', (old_map, key) => old_map.get(key) || randomSecret()]
  ]

export const valOrDefault = (fallback) => (old_map, key) =>
    old_map.get(key) || fallback,
  valOrSecret = (old_map, key) => old_map.get(key) || randomSecret(),
  envRead = () =>
    existsSync(ENV_PATH) ? envParse(readFileSync(ENV_PATH, 'utf8')) : new Map(),
  envEnsure = async (extra_spec_li = [], lang_override = '') => {
    const old_map = envRead(),
      spec_li = [...CORE_SPEC_LI, ...extra_spec_li],
      known_set = new Set(spec_li.map(([key]) => key)),
      env_map = new Map(),
      line_li = ['# Auto-generated local AnyDB environment (keep mode 0600).']

    for (const [key, resolveFn] of spec_li) {
      const val = resolveFn(old_map, key, lang_override, env_map)
      env_map.set(key, val)
      line_li.push(key + '=' + val)
    }

    // Keep explicit storage ownership and any panels omitted by minimal up.js.
    for (const [key, val] of old_map) {
      if (!known_set.has(key) && key !== 'ANYDB_PASSWORD') {
        env_map.set(key, val)
        line_li.push(key + '=' + val)
      }
    }

    await Bun.write(ENV_PATH, line_li.join('\n') + '\n')
    await chmod(ENV_PATH, 0o600)
    return env_map
  }
