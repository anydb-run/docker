#!/usr/bin/env bun
import { capture, run } from './lib.js'

import { ROOT_DIR } from '../lib/path.js'

const day = new Date().toISOString().slice(0, 10)
await Bun.write(ROOT_DIR + '/.date', day + '\n')
if (Bun.argv[2] === '--push') {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REF !== 'refs/heads/main')
    throw new Error('Only the main branch workflow may push .date')
  await run(['git', 'add', '--', '.date'])
  const { code } = capture(['git', 'diff', '--cached', '--quiet', '--', '.date'])
  if (code === 0) process.exit(0)
  if (code !== 1) throw new Error('Cannot check .date')
  await run([
    'git', '-c', 'user.name=github-actions[bot]',
    '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit', '-m', 'ci: update weekly date ' + day, '--', '.date'
  ])
  await run(['git', 'push', 'origin', 'HEAD:main'])
}
