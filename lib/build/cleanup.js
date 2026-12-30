// Post-build cleanup of local compose containers (preserving volumes) and old images.

import { CMD_CODE, CMD_ERR, CMD_OUT, cmdCapture } from '../cmd.js'
import { dockerCmd } from '../docker.js'
import { ROOT_DIR } from '../path.js'

const runDocker = (exec, ctx, args) => exec([...dockerCmd(ctx), ...args], ROOT_DIR)

export const imageIdOf = (ctx, ref, exec = cmdCapture) => {
  const res = runDocker(exec, ctx, ['image', 'inspect', '--format', '{{.Id}}', ref])
  return res[CMD_CODE] === 0 ? res[CMD_OUT].trim() : ''
}

const matchesRepo = (imageRef, repo) =>
  imageRef === repo || imageRef.startsWith(repo + ':') || imageRef.startsWith(repo + '@')

export const cleanupAfterBuild = ({
  ctx = '',
  repo,
  previousId = '',
  currentId = '',
  composeProjects = [],
  exec = cmdCapture
}) => {
  const rmIds = []
  for (const project of composeProjects) {
    const listed = runDocker(exec, ctx, [
      'ps',
      '-a',
      '--filter',
      'label=com.docker.compose.project=' + project,
      '--format',
      '{{.ID}}'
    ])
    if (listed[CMD_CODE] !== 0) continue
    const ids = listed[CMD_OUT]
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (!ids.length) continue

    const inspected = runDocker(exec, ctx, [
      'inspect',
      '--format',
      '{{.Id}}\t{{.Image}}\t{{.Config.Image}}\t{{.Name}}',
      ...ids
    ])
    if (inspected[CMD_CODE] !== 0) continue
    for (const line of inspected[CMD_OUT].split(/\r?\n/)) {
      if (!line.trim()) continue
      const [cid, imageId, imageRef, name] = line.split('\t')
      if (
        (previousId && imageId === previousId) ||
        matchesRepo(imageRef, repo)
      ) {
        console.log('Removing local container ' + name.replace(/^\//, '') + ' (volumes preserved)')
        rmIds.push(cid)
      }
    }
  }

  if (rmIds.length) {
    // Never pass -v so bind-mounted data dirs and named volumes are preserved.
    const rmRes = runDocker(exec, ctx, ['rm', '-f', ...rmIds])
    if (rmRes[CMD_CODE] !== 0) {
      console.warn('Warning: failed to remove containers: ' + rmRes[CMD_ERR].trim())
    }
  }

  const oldIds = new Set()
  if (previousId && previousId !== currentId) oldIds.add(previousId)

  const dangling = runDocker(exec, ctx, [
    'images',
    '--no-trunc',
    '--format',
    '{{.ID}}\t{{.Tag}}',
    repo
  ])
  if (dangling[CMD_CODE] === 0) {
    for (const line of dangling[CMD_OUT].split(/\r?\n/)) {
      if (!line.trim()) continue
      const [id, tag] = line.split('\t')
      if (tag === '<none>' && id && id !== currentId) oldIds.add(id)
    }
  }

  for (const id of oldIds) {
    const rmi = runDocker(exec, ctx, ['rmi', id])
    if (rmi[CMD_CODE] === 0) {
      console.log('Removed old image ' + id.slice(0, 19))
      continue
    }
    if (rmi[CMD_ERR].includes('No such image')) continue
    const users = runDocker(exec, ctx, [
      'ps',
      '-a',
      '--filter',
      'ancestor=' + id,
      '--format',
      '{{.Names}}'
    ])
    const names = users[CMD_OUT]
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (names.length) {
      console.warn(
        'Skipped old image ' +
          id.slice(0, 19) +
          ' (still used by: ' +
          names.join(', ') +
          ')'
      )
    } else {
      console.warn(
        'Warning: could not remove old image ' +
          id.slice(0, 19) +
          ': ' +
          rmi[CMD_ERR].trim()
      )
    }
  }
}
