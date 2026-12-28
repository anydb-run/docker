#!/usr/bin/env bun
import { ghOutputAppend } from './lib.js'
import { pgRelease } from './pgRelease.js'
import { sourcePlan } from './source.js'

const load = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new Error(url + ' HTTP ' + response.status)
  return response.text()
}
const { revision } = sourcePlan('pg')
const [releases, manifest] = await Promise.all([
  load('https://www.postgresql.org/versions.json'),
  load('https://raw.githubusercontent.com/anydb-run/anydb/' + revision + '/plugin/pgext/Cargo.toml')
])
const { features } = Bun.TOML.parse(manifest)
const version = pgRelease(JSON.parse(releases), Object.keys(features))
if (!version.startsWith('19.')) throw new Error('This pgext build requires PostgreSQL 19')
console.log('Compatible PostgreSQL ' + version)
ghOutputAppend({ version })
