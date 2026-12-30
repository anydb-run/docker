#!/usr/bin/env bun
// Sync image README.md files to Docker Hub repository Overview and short description.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT_DIR } from '../lib/path.js'

const MAX_BYTES = 25000

export const SHORT_DESC = {
  anydb:
    'Multi-protocol distributed database (PostgreSQL, S3, embedded Workers) on Debian glibc distroless',
  pg: 'PostgreSQL 19 with pre-installed anydb_pgext (unsigned ints, vector, hash16, hash32)'
}

export const readReadmePayload = (image, rootDir = ROOT_DIR) => {
  const description = SHORT_DESC[image]
  if (!description) throw new Error('Unknown image for Docker Hub README: ' + image)
  const file = join(rootDir, image, 'README.md')
  const full_description = readFileSync(file, 'utf8')
  const bytes = Buffer.byteLength(full_description, 'utf8')
  if (bytes > MAX_BYTES) {
    throw new Error(
      file + ' is ' + bytes + ' UTF-8 bytes, exceeding Docker Hub limit (' + MAX_BYTES + ')'
    )
  }
  return { file, bytes, payload: { description, full_description } }
}

const fetchAuthHeader = async (username, token, fetchImpl) => {
  const tokenRes = await fetchImpl('https://hub.docker.com/v2/auth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: username, secret: token })
  })
  if (tokenRes.ok) {
    const data = await tokenRes.json().catch(() => ({}))
    if (data?.access_token) return 'Bearer ' + data.access_token
  }

  const loginRes = await fetchImpl('https://hub.docker.com/v2/users/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: token })
  })
  if (loginRes.ok) {
    const data = await loginRes.json().catch(() => ({}))
    if (data?.token) return 'JWT ' + data.token
  }

  throw new Error(
    'Docker Hub auth failed (/v2/auth/token HTTP ' +
      tokenRes.status +
      '; /v2/users/login HTTP ' +
      loginRes.status +
      ')'
  )
}

export const syncDockerHubReadme = async ({
  namespace,
  image,
  username,
  token,
  rootDir = ROOT_DIR,
  fetchImpl = fetch
}) => {
  if (!username || !token) {
    throw new Error('Docker Hub Overview sync requires DOCKERHUB_USERNAME and DOCKERHUB_TOKEN')
  }
  const { file, bytes, payload } = readReadmePayload(image, rootDir)
  const auth = await fetchAuthHeader(username, token, fetchImpl)
  const url = 'https://hub.docker.com/v2/repositories/' + namespace + '/' + image + '/'
  const res = await fetchImpl(url, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: auth
    },
    body: JSON.stringify(payload)
  })
  if (!res.ok) {
    const err = await res.text().catch(() => '')
    throw new Error(
      'Docker Hub Overview sync failed for ' +
        namespace +
        '/' +
        image +
        ' (HTTP ' +
        res.status +
        '): ' +
        err
    )
  }
  console.log(
    'Synced Docker Hub Overview: https://hub.docker.com/r/' +
      namespace +
      '/' +
      image +
      ' (' +
      bytes +
      ' bytes from ' +
      file +
      ')'
  )
}

if (import.meta.main) {
  const image = Bun.argv[2]
  const namespace = process.env.DOCKERHUB_NAMESPACE || 'anydb'
  const username = process.env.DOCKERHUB_USERNAME || ''
  const token = process.env.DOCKERHUB_TOKEN || ''
  await syncDockerHubReadme({ namespace, image, username, token })
}
