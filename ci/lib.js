import { appendFileSync } from 'node:fs'
import { ROOT_DIR } from '../lib/path.js'

export const ghOutputAppend = (pairs) => {
  const text = Object.entries(pairs).map(([key, value]) => key + '=' + value + '\n').join('')
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text)
  else process.stdout.write(text)
}

export const run = async (cmd, { env } = {}) => {
  console.log('$ ' + cmd.join(' '))
  const child = Bun.spawn(cmd, {
    cwd: ROOT_DIR, env: { ...process.env, ...env }, stdout: 'inherit', stderr: 'inherit'
  })
  const code = await child.exited
  if (code !== 0) throw new Error(cmd[0] + ' failed with exit code ' + code)
}

export const capture = (cmd, { env } = {}) => {
  const child = Bun.spawnSync(cmd, { cwd: ROOT_DIR, env: { ...process.env, ...env } })
  return {
    code: child.exitCode,
    stdout: child.stdout.toString().trim(),
    stderr: child.stderr.toString().trim()
  }
}
