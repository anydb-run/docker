#!/usr/bin/env bun
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { buildAnydb } from '../lib/build/anydb.js'
import { buildPg } from '../lib/build/pg.js'
import { syncDockerHubReadme } from './dockerHubReadme.js'
import { capture, ghOutputAppend, run } from './lib.js'
import { releaseNeeded, tagDigest } from './pgRelease.js'
import { sourcePlan } from './source.js'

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
  await syncDockerHubReadme({
    namespace: DOCKERHUB_NAMESPACE,
    image: IMAGE,
    username: process.env.DOCKERHUB_USERNAME || '',
    token: process.env.DOCKERHUB_TOKEN || ''
  })
} else {
  if (!['linux/amd64', 'linux/arm64'].includes(platform)) throw new Error('Invalid platform')
  const { revision, sourceUrl, workerdUrl, workerdRevision } = sourcePlan(IMAGE)
  const arch = platform.split('/')[1]
  const meta = RUNNER_TEMP + '/image.json'
  const local = 'anydb-build/' + IMAGE + ':' + arch
  const srcRoot = join(RUNNER_TEMP, 'src')
  const sourceDir = join(srcRoot, 'anydb')
  const workerdDir = join(srcRoot, 'workerd')
  await checkoutPinned(sourceDir, sourceUrl, revision)
  if (!pg) await checkoutPinned(workerdDir, workerdUrl, workerdRevision)

  const exporting = EXPORT_ONLY === 'true'
  const tags = exporting ? [local] : []
  const outputArgs = exporting
    ? ['--load']
    : ['--output', 'type=image,name=' + repo + ',push-by-digest=true,name-canonical=true,push=true']
  const common = {
    sourceDir,
    platform,
    tags,
    revision,
    metadataFile: exporting ? '' : meta,
    outputArgs,
    ghaCache: true,
    runnerTemp: RUNNER_TEMP
  }
  if (pg) {
    await buildPg({ ...common, pgVersion: PG_VERSION })
  } else {
    await buildAnydb({ ...common, workerdDir })
  }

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
