#!/usr/bin/env bun
import { capture, ghOutputAppend, run } from './lib.js'
import { sourcePlan } from './source.js'
import { releaseNeeded, tagDigest } from './pgRelease.js'

const { IMAGE, PG_VERSION, DOCKERHUB_NAMESPACE, EXPORT_ONLY, RUNNER_TEMP } = process.env,
  platform = Bun.argv[2],
  pg = IMAGE === 'pg',
  repo = DOCKERHUB_NAMESPACE + '/' + IMAGE,
  latest = repo + ':latest',
  tag = repo + ':' + PG_VERSION,
  tool_li = ['docker', 'buildx', 'imagetools'],
  digest = (image) => {
    const { code, stdout, stderr } = capture([...tool_li, 'inspect', image, '--format', '{{json .Manifest}}'])
    return tagDigest(code, stdout, stderr)
  },
  byDigest = (value) => {
    if (!/^sha256:[a-f0-9]{64}$/.test(value)) throw new Error('Missing image digest')
    return repo + '@' + value
  }

if (process.env.GITHUB_ACTIONS !== 'true' || !/^[a-z0-9][a-z0-9_-]+$/.test(DOCKERHUB_NAMESPACE || ''))
  throw new Error('Docker Hub publishing requires Actions and a namespace')
if (!pg && IMAGE !== 'anydb') throw new Error('Invalid image name')
if (pg && !/^[1-9]\d*\.\d+$/.test(PG_VERSION)) throw new Error('Invalid PostgreSQL version')

if (platform === 'check') {
  if (!pg) throw new Error('Expected a PostgreSQL version')
  const published = !releaseNeeded(digest(tag), digest(latest))
  if (published) console.log(tag + ' and latest already cover both platforms')
  ghOutputAppend({ published })
} else if (platform === 'merge') {
  const { AMD64, ARM64 } = process.env
  await run([...tool_li, 'create', '-t', latest, ...(pg ? ['-t', tag] : []),
    byDigest(AMD64), byDigest(ARM64)])
  const published = digest(latest)
  if (!published || (pg && digest(tag) !== published))
    throw new Error('Multi-platform tag verification failed')
} else {
  if (!['linux/amd64', 'linux/arm64'].includes(platform)) throw new Error('Invalid platform')
  const { revision, args } = sourcePlan(IMAGE)
  const arch = platform.split('/')[1]
  const meta = RUNNER_TEMP + '/image.json'
  const local = 'anydb-build/' + IMAGE + ':' + arch
  const build = ['docker', 'buildx', 'build', '--platform', platform, ...args,
    '--build-arg', (pg ? 'PG_VERSION=' + PG_VERSION : 'REVISION=' + revision),
    '--label', 'org.opencontainers.image.revision=' + revision]
  const exporting = EXPORT_ONLY === 'true'
  const output = exporting ? ['--load', '-t', local] : ['--metadata-file', meta, '--output',
    'type=image,name=' + repo + ',push-by-digest=true,name-canonical=true,push=true']
  await run([...build, ...output, '.'])
  const id = exporting ? null : (await Bun.file(meta).json())['containerimage.digest']
  const image = exporting ? local : byDigest(id)
  if (!exporting) await run(['docker', 'pull', '--platform', platform, image])
  await run(['./smoke.js', IMAGE], {
    env: pg ? { PG_IMAGE: image, PG_EXPECTED: PG_VERSION } : { ANYDB_IMAGE: image }
  })
  if (exporting) {
    await run(['docker', 'save', '-o', RUNNER_TEMP + '/image.tar', image])
  } else ghOutputAppend({ [arch]: id })
}
