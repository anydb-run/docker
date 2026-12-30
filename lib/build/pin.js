// Pin compose.yaml upstream commit SHAs to local HEAD or explicit commits.

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CMD_CODE, CMD_OUT, cmdCapture } from '../cmd.js'
import { ROOT_DIR } from '../path.js'

export const gitResolve = (dir, ref = 'HEAD') => {
  const res = cmdCapture(['git', 'rev-parse', ref + '^{commit}'], dir)
  if (res[CMD_CODE] !== 0) {
    throw new Error('Failed to resolve git ref ' + ref + ' in ' + dir)
  }
  const sha = res[CMD_OUT].trim()
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error('Invalid git commit SHA for ' + ref + ' in ' + dir + ': ' + sha)
  }
  return sha
}

export const gitHead = (dir) => gitResolve(dir, 'HEAD')

export const gitDirty = (dir) => {
  const res = cmdCapture(['git', 'status', '--porcelain'], dir)
  return res[CMD_CODE] === 0 && res[CMD_OUT].trim().length > 0
}

export const pinComposeText = (text, { anydbSha, workerdSha }) => {
  let next = text.replace(
    /(https:\/\/github\.com\/anydb-run\/anydb\.git#)[0-9a-f]{40}/g,
    '$1' + anydbSha
  )
  if (workerdSha) {
    next = next.replace(
      /(https:\/\/github\.com\/anydb-run\/anydb-workerd\.git#)[0-9a-f]{40}(?::[^\s}]+)?/g,
      '$1' + workerdSha
    )
  }
  return next
}

export const pinCompose = (
  kind,
  { anydbDir, workerdDir, anydbSha = '', workerdSha = '', composeDir = ROOT_DIR }
) => {
  const file = join(composeDir, kind, 'compose.yaml')
  const pinnedAnydb = anydbSha || gitHead(anydbDir)
  const pinnedWorkerd = kind === 'anydb' ? workerdSha || gitHead(workerdDir) : ''

  if (!anydbSha && gitDirty(anydbDir)) {
    console.warn(
      'Warning: ' +
        anydbDir +
        ' has uncommitted changes; compose.yaml pins HEAD (' +
        pinnedAnydb.slice(0, 12) +
        ')'
    )
  }
  if (kind === 'anydb' && !workerdSha && gitDirty(workerdDir)) {
    console.warn(
      'Warning: ' +
        workerdDir +
        ' has uncommitted changes; compose.yaml pins HEAD (' +
        pinnedWorkerd.slice(0, 12) +
        ')'
    )
  }

  const prev = readFileSync(file, 'utf8')
  const next = pinComposeText(prev, { anydbSha: pinnedAnydb, workerdSha: pinnedWorkerd })
  if (next !== prev) {
    writeFileSync(file, next)
    console.log(
      'Pinned ' +
        kind +
        '/compose.yaml to ' +
        pinnedAnydb.slice(0, 12) +
        (pinnedWorkerd ? ' (workerd ' + pinnedWorkerd.slice(0, 12) + ')' : '')
    )
  }
  return { anydbSha: pinnedAnydb, workerdSha: pinnedWorkerd, changed: next !== prev }
}
