import { capture } from './lib.js'

// Use the same pinned source trees for Compose and all native runners.
export function sourcePlan(image) {
  if (!['pg', 'anydb'].includes(image)) throw new Error('Invalid image')
  const { code, stdout } = capture(['docker', 'compose', '-f', image + '/compose.yaml',
    'config', '--format', 'json'], { env: {
    POSTGRES_PASSWORD: 'unused', ANYDB_POSTGRESQL_PASSWORD: 'unused'
  } })
  if (code !== 0) throw new Error('Invalid Compose build plan')
  const { dockerfile, additional_contexts: contexts } = JSON.parse(stdout).services[image].build
  const revision = /^https:\/\/github\.com\/anydb-run\/anydb\.git#([0-9a-f]{40})$/.exec(contexts.source)?.[1]
  if (!revision || (image === 'anydb' && !/^https:\/\/github\.com\/anydb-run\/anydb-workerd\.git#[0-9a-f]{40}:anydb\/rs$/.test(contexts.workerd)))
    throw new Error('Release builds require pinned public upstream sources')
  return { revision, args: ['-f', dockerfile, ...Object.entries(contexts)
    .flatMap(([name, url]) => ['--build-context', name + '=' + url])] }
}
