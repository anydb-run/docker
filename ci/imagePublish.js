#!/usr/bin/env bun
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { buildPg } from '../lib/build/pg.js'
import { syncDockerHubReadme } from './dockerHubReadme.js'
import { capture, ghOutputAppend, run } from './lib.js'
import { releaseNeeded, tagDigest } from './pgRelease.js'
import { sourcePlan } from './source.js'

const { PG_VERSION, DOCKERHUB_NAMESPACE, EXPORT_ONLY, RUNNER_TEMP } = process.env,
  IMAGE = process.env.IMAGE || 'pg',
  platform = Bun.argv[2],
  repo = DOCKERHUB_NAMESPACE + '/pg',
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
  },
  checkoutPinned = async (dest, url, sha) => {
    rmSync(dest, { recursive: true, force: true })
    mkdirSync(dest, { recursive: true })
    await run(['git', 'init', '-q', dest])
    await run(['git', '-C', dest, 'remote', 'add', 'origin', url])
    await run(['git', '-C', dest, 'fetch', '--depth', '1', 'origin', sha])
    await run(['git', '-C', dest, 'checkout', '-q', 'FETCH_HEAD'])
  }

if (process.env.GITHUB_ACTIONS !== 'true' || !/^[a-z0-9][a-z0-9_-]+$/.test(DOCKERHUB_NAMESPACE || ''))
  throw new Error('Docker Hub publishing requires Actions and a namespace')
if (IMAGE !== 'pg') throw new Error('Invalid image name: ' + IMAGE)
if (!/^[1-9]\d*\.\d+$/.test(PG_VERSION)) throw new Error('Invalid PostgreSQL version')

if (platform === 'check') {
  const published = !releaseNeeded(digest(tag), digest(latest))
  if (published) console.log(tag + ' and latest already cover both platforms')
  ghOutputAppend({ published })
} else if (platform === 'merge') {
  const { AMD64, ARM64 } = process.env
  await run([...tool_li, 'create', '-t', latest, '-t', tag, byDigest(AMD64), byDigest(ARM64)])
  const published = digest(latest)
  if (!published || digest(tag) !== published)
    throw new Error('Multi-platform tag verification failed')
  await syncDockerHubReadme({
    namespace: DOCKERHUB_NAMESPACE,
    image: 'pg',
    username: process.env.DOCKERHUB_USERNAME || '',
    token: process.env.DOCKERHUB_TOKEN || ''
  })
} else {
  if (!['linux/amd64', 'linux/arm64'].includes(platform)) throw new Error('Invalid platform')
  const { revision, sourceUrl } = sourcePlan('pg')
  const arch = platform.split('/')[1]
  const meta = RUNNER_TEMP + '/image.json'
  const local = 'anydb-build/pg:' + arch
  const sourceDir = join(RUNNER_TEMP, 'src', 'anydb')
  await checkoutPinned(sourceDir, sourceUrl, revision)

  const exporting = EXPORT_ONLY === 'true'
  const tags = exporting ? [local] : []
  const outputArgs = exporting
    ? ['--load']
    : ['--output', 'type=image,name=' + repo + ',push-by-digest=true,name-canonical=true,push=true']
  await buildPg({
    sourceDir,
    pgVersion: PG_VERSION,
    platform,
    tags,
    revision,
    metadataFile: exporting ? '' : meta,
    outputArgs,
    ghaCache: true,
    runnerTemp: RUNNER_TEMP
  })

  const id = exporting ? null : (await Bun.file(meta).json())['containerimage.digest']
  const image = exporting ? local : byDigest(id)
  if (!exporting) await run(['docker', 'pull', '--platform', platform, image])
  await run(['./smoke.js', 'pg'], { env: { PG_IMAGE: image, PG_EXPECTED: PG_VERSION } })
  if (exporting) {
    await run(['docker', 'save', '-o', RUNNER_TEMP + '/image.tar', image])
  } else ghOutputAppend({ [arch]: id })
}
