// Pin compose.yaml upstream commit SHAs to local HEAD checkouts.

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CMD_CODE, CMD_OUT, cmdCapture } from '../cmd.js'
import { ROOT_DIR } from '../path.js'

export const gitHead = (dir) => {
  const res = cmdCapture(['git', 'rev-parse', 'HEAD'], dir)
  if (res[CMD_CODE] !== 0) {
    throw new Error('Failed to read git HEAD from ' + dir)
  }
  const sha = res[CMD_OUT].trim()
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error('Invalid git HEAD SHA in ' + dir + ': ' + sha)
  }
  return sha
}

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
  { anydbDir, workerdDir, composeDir = ROOT_DIR }
) => {
  const file = join(composeDir, kind, 'compose.yaml')
  const anydbSha = gitHead(anydbDir)
  const workerdSha = kind === 'anydb' ? gitHead(workerdDir) : ''

  if (gitDirty(anydbDir)) {
    console.warn(
      'Warning: ' +
        anydbDir +
        ' has uncommitted changes; compose.yaml pins HEAD (' +
        anydbSha.slice(0, 12) +
        ')'
    )
  }
  if (kind === 'anydb' && gitDirty(workerdDir)) {
    console.warn(
      'Warning: ' +
        workerdDir +
        ' has uncommitted changes; compose.yaml pins HEAD (' +
        workerdSha.slice(0, 12) +
        ')'
    )
  }

  const prev = readFileSync(file, 'utf8')
  const next = pinComposeText(prev, { anydbSha, workerdSha })
  if (next !== prev) {
    writeFileSync(file, next)
    console.log('Pinned ' + kind + '/compose.yaml to ' + anydbSha.slice(0, 12) +
      (workerdSha ? ' (workerd ' + workerdSha.slice(0, 12) + ')' : ''))
  }
  return { anydbSha, workerdSha, changed: next !== prev }
}
