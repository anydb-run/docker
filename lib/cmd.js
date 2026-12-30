// Subprocess execution and HTTP readiness polling helpers.

import { ROOT_DIR } from './path.js'

export const CMD_CODE = 0,
  CMD_OUT = 1,
  CMD_ERR = 2,
  cmdCapture = (cmd_li, cwd = ROOT_DIR) => {
    const proc = Bun.spawnSync(cmd_li, {
      cwd,
      env: process.env,
      stdout: 'pipe',
      stderr: 'pipe'
    })
    return [
      proc.exitCode,
      proc.stdout.toString('utf8'),
      proc.stderr.toString('utf8')
    ]
  },
  cmdRun = async (cmd_li, cwd = ROOT_DIR, label = cmd_li[0], env = process.env) => {
    console.log('$ ' + cmd_li.join(' '))
    const proc = Bun.spawn(cmd_li, {
      cwd,
      // Include runtime overrides set after Bun started.
      env,
      stdout: 'inherit',
      stderr: 'inherit',
      stdin: 'inherit'
    })
    const code = await proc.exited
    if (code !== 0) {
      throw new Error(label + ' failed with exit code ' + code)
    }
  },
  httpWait = async (url, timeout_sec = 120, label = url) => {
    for (let idx = 0; idx < timeout_sec; ++idx) {
      try {
        const res = await fetch(url)
        if (res.ok) return
      } catch {
        // Container service is still warming up.
      }
      await Bun.sleep(1000)
    }
    throw new Error(label + ' did not respond HTTP 200 within ' + timeout_sec + 's')
  }
