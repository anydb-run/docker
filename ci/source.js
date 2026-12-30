#!/usr/bin/env bun
import { capture, ghOutputAppend } from './lib.js'

const ANYDB_REPO_RE = /^(https:\/\/github\.com\/anydb-run\/anydb\.git)#([0-9a-f]{40})$/
const WORKERD_REPO_RE = /^(https:\/\/github\.com\/anydb-run\/anydb-workerd\.git)#([0-9a-f]{40})$/

export function parseSourcePlan(image, build) {
  const { dockerfile, additional_contexts: contexts } = build
  const sourceMatch = ANYDB_REPO_RE.exec(contexts.source || '')
  if (!sourceMatch) {
    throw new Error('Release builds require pinned public upstream sources')
  }
  const [, sourceUrl, revision] = sourceMatch
  let workerdUrl = ''
  let workerdRevision = ''
  if (image === 'anydb') {
    const workerdMatch = WORKERD_REPO_RE.exec(contexts.workerd || '')
    if (!workerdMatch) {
      throw new Error('Release builds require pinned public upstream sources')
    }
    ;[, workerdUrl, workerdRevision] = workerdMatch
  }
  return {
    revision,
    sourceUrl,
    workerdUrl,
    workerdRevision,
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
export function sourcePlan(image) {
  if (!['pg', 'anydb'].includes(image)) throw new Error('Invalid image')
  const { code, stdout } = capture(
    ['docker', 'compose', '-f', image + '/compose.yaml', 'config', '--format', 'json'],
    {
      env: {
        POSTGRES_PASSWORD: 'unused',
        ANYDB_POSTGRESQL_PASSWORD: 'unused'
      }
    }
  )
  if (code !== 0) throw new Error('Invalid Compose build plan')
  return parseSourcePlan(image, JSON.parse(stdout).services[image].build)
}

if (import.meta.main) {
  const image = Bun.argv[2] || process.env.IMAGE
  const { revision, workerdRevision } = sourcePlan(image)
  ghOutputAppend({
    anydb_sha: revision,
    workerd_sha: workerdRevision
  })
}
