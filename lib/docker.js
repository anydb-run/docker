// Generic Docker and Compose CLI wrappers without hardcoded contexts.

import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { CMD_CODE, CMD_ERR, cmdCapture, cmdRun } from './cmd.js'
import { DATA_DIR, ENV_PATH, ROOT_DIR } from './path.js'

export const dockerCmd = (ctx = '') =>
    ctx ? ['docker', '--context', ctx] : ['docker'],
  dockerCapture = (ctx, arg_li) =>
    cmdCapture([...dockerCmd(ctx), ...arg_li], ROOT_DIR),
  dockerCheck = (ctx = '') => {
    if (!Bun.which('docker')) {
      throw new Error('docker CLI not found in PATH')
    }
    const res = cmdCapture([...dockerCmd(ctx), 'info'])
    if (res[CMD_CODE] !== 0) {
      const detail = res[CMD_ERR].trim()
      throw new Error(
        detail
          ? 'Docker daemon is unreachable: ' + detail
          : 'Docker daemon is unreachable'
      )
    }
  },
  execCmd = (ctx, container, cmd_li, user = '') => {
    const base_li = [...dockerCmd(ctx), 'exec']
    if (user) {
      base_li.push('--user', user)
    }
    base_li.push(container, ...cmd_li)
    return base_li
  },
  execRun = async (ctx, container, cmd_li, label, user = '') => {
    await cmdRun(execCmd(ctx, container, cmd_li, user), ROOT_DIR, label)
  },
  execCapture = (ctx, container, cmd_li, user = '') =>
    cmdCapture(execCmd(ctx, container, cmd_li, user), ROOT_DIR),
  composeCmd = (ctx, file_li, env_path = ENV_PATH) => {
    const cmd_li = [...dockerCmd(ctx), 'compose', '--project-directory', ROOT_DIR]
    if (env_path && existsSync(env_path)) {
      cmd_li.push('--env-file', env_path)
    }
    for (const file of file_li) {
      cmd_li.push('-f', file)
    }
    return cmd_li
  },
  dirEnsure = async (name_li) => {
    await Promise.all(
      name_li.map((name) => mkdir(join(DATA_DIR, name), { recursive: true }))
    )
  },
  composeUp = async (ctx, file_li, is_pull, service_li = []) => {
    const base_li = composeCmd(ctx, file_li)
    if (is_pull) {
      await cmdRun([...base_li, 'pull'], ROOT_DIR, 'docker compose pull')
    }
    await cmdRun(
      [
        ...base_li,
        'up',
        '-d',
        '--wait',
        '--wait-timeout',
        '120',
        '--remove-orphans',
        ...service_li
      ],
      ROOT_DIR,
      'docker compose up'
    )
  },
  composeDown = async (ctx, file_li) => {
    await cmdRun(
      [...composeCmd(ctx, file_li), 'down', '--remove-orphans'],
      ROOT_DIR,
      'docker compose down'
    )
  }
