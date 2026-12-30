#!/usr/bin/env bun
import { capture, ghOutputAppend } from './lib.js'

const ANYDB_REPO_RE = /^(https:\/\/github\.com\/anydb-run\/anydb\.git)#([0-9a-f]{40})$/

export function parseSourcePlan(image, build) {
  if (image !== 'pg') throw new Error('Invalid image: ' + image)
  const { dockerfile, additional_contexts: contexts } = build
  const sourceMatch = ANYDB_REPO_RE.exec(contexts.source || '')
  if (!sourceMatch) {
    throw new Error('Release builds require pinned public upstream sources')
  }
  const [, sourceUrl, revision] = sourceMatch
  return {
    revision,
    sourceUrl,
    args: [
      '-f',
      dockerfile,
      ...Object.entries(contexts).flatMap(([name, url]) => [
        '--build-context',
        name + '=' + url
      ])
    ]
  }
}

// Use the same pinned source trees for Compose and all native runners.
export function sourcePlan(image = 'pg') {
  if (image !== 'pg') throw new Error('Invalid image: ' + image)
  const { code, stdout } = capture(
    ['docker', 'compose', '-f', 'pg/compose.yaml', 'config', '--format', 'json'],
    {
      env: {
        POSTGRES_PASSWORD: 'unused'
      }
    }
  )
  if (code !== 0) throw new Error('Invalid Compose build plan')
  return parseSourcePlan('pg', JSON.parse(stdout).services.pg.build)
}

if (import.meta.main) {
  const image = Bun.argv[2] || process.env.IMAGE || 'pg'
  const { revision } = sourcePlan(image)
  ghOutputAppend({
    anydb_sha: revision
  })
}
