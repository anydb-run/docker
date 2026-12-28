import { chownSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cmdRun } from './cmd.js'
import { dockerCmd } from './docker.js'
import { ROOT_DIR, ENV_PATH } from './path.js'

const cache = join(ROOT_DIR, '.pre'),
  projects = ['pg', 'anydb', 'anydb.dev'].filter((name) => {
    const dir = join(ROOT_DIR, name)
    return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
      lstatSync(join(dir, 'compose.yaml'), { throwIfNoEntry: false })?.isFile()
  }),
  previous = () => {
    const stat = lstatSync(cache, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size > 32) return ''
    return readFileSync(cache, 'utf8').replace(/\r?\n$/, '')
  },
  remember = (name) => {
    const tmp = cache + '.' + crypto.randomUUID()
    writeFileSync(tmp, name + '\n', { flag: 'wx', mode: 0o600 })
    try {
      renameSync(tmp, cache)
    } catch (error) {
      unlinkSync(tmp)
      throw error
    }
  }

export { remember }

export async function project(action, args) {
  const options = [], values = []
  let ctx = ''
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--context' && args[i + 1]) ctx = args[++i]
    else if (arg.startsWith('--context=')) ctx = arg.slice(10)
    else if (action === 'up' && arg === '--pull') options.push('--pull', 'always')
    else if (action === 'down' && ['--clean', '-v'].includes(arg)) options.push('--volumes')
    else if (arg === '-h' || arg === '--help') {
      console.log('./' + action + '.js [' + projects.join('|') + '] [--context name] ' +
        (action === 'up' ? '[--pull]' : '[--clean]'))
      return
    } else values.push(arg)
  }
  const name = values[0] ?? previous()
  if (values.length > 1 || !projects.includes(name))
    throw new Error('必须提供有效的部署目录名，可选目录有 ' + projects.join('、'))

  const dir = join(ROOT_DIR, name)
  if (!lstatSync(ENV_PATH, { throwIfNoEntry: false }) && action === 'up') {
    writeFileSync(ENV_PATH,
      'ANYDB_POSTGRESQL_PASSWORD=' + crypto.randomUUID() + '\nPOSTGRES_PASSWORD=' + crypto.randomUUID() + '\n',
      { flag: 'wx', mode: 0o600 })
  }
  if (action === 'up' && name !== 'pg') {
    const data = join(ROOT_DIR, 'data', name)
    const created = mkdirSync(data, { recursive: true })
    if (created && !process.getuid() && !process.env.STORAGE_USER) chownSync(data, 65532, 65532)
    if (process.getuid()) process.env.STORAGE_USER ||= process.getuid() + ':' + process.getgid()
  }
  const cmd = [...dockerCmd(ctx), 'compose']
  if (lstatSync(ENV_PATH, { throwIfNoEntry: false })) cmd.push('--env-file', ENV_PATH)
  cmd.push('-f', 'compose.yaml')
  if (name === 'anydb' && action === 'down') options.push('--remove-orphans')
  cmd.push(action)
  if (action === 'up') cmd.push('-d')
  await cmdRun([...cmd, ...options], dir)
  if (action === 'up') remember(name)
}
