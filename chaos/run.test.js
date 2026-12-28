// Offline unit tests for docker/chaos/run.js (P05 + UL1_05).

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  bytesEqual,
  compareBytes,
  hasBytePrefix,
  keyToHex,
  sha256Hex,
  toBytes
} from '../../compat/cluster/ledger.js'
import {
  COMPOSE_PATH,
  parseArgs,
  profileArgsForOptions,
  runChaos
} from './run.js'

const TEMP_CLEANUP_LI = []

afterEach(() => {
  while (TEMP_CLEANUP_LI.length > 0) {
    const dir = TEMP_CLEANUP_LI.pop()
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }
})

const createMockRig = ({
  corruptReadOnce = false,
  failCommandMatch = null,
  captureConfSnapshot = false
} = {}) => {
  const calls = []
  const kv = new Map()
  const objects = new Map()
  const bootIds = new Map()
  let currentGen = 1
  let watermark = 0
  let corrupted = false
  let capturedConfDir = null
  let capturedTempDir = null

  const exec = async (cmd, { env = {} } = {}) => {
    calls.push({ cmd: [...cmd], env: { ...env } })
    if (env.CHAOS_CONF_DIR && !capturedConfDir) {
      capturedConfDir = env.CHAOS_CONF_DIR
      capturedTempDir = join(env.CHAOS_CONF_DIR, '..')
      if (captureConfSnapshot) {
        TEMP_CLEANUP_LI.push(capturedTempDir)
      }
    }

    const cmdText = cmd.join(' ')
    if (failCommandMatch && cmdText.includes(failCommandMatch)) {
      throw new Error(`injected command failure: ${cmdText}`)
    }

    if (cmd[0] === 'docker' && cmd[1] === 'compose' && cmd.includes('ps') && cmd.includes('-q')) {
      const target = cmd[cmd.length - 1]
      return {
        code: 0,
        stdout: `${env.COMPOSE_PROJECT_NAME}-${target}-1`,
        stderr: ''
      }
    }
    if (cmd.includes('kill')) {
      const target = cmd[cmd.length - 1]
      bootIds.set(target, (bootIds.get(target) ?? 1) + 1)
      currentGen += 1
    }
    if (cmd[0] === 'docker' && cmd[1] === 'network' && cmd[2] === 'disconnect') {
      currentGen += 1
    }
    return { code: 0, stdout: '', stderr: '' }
  }

  const clientFactory = ({ workspace }) => {
    for (const svc of workspace.serviceNames) {
      if (!bootIds.has(svc)) bootIds.set(svc, 1)
    }

    return {
      async waitReady() {},
      async nodeBootInfo({ node }) {
        return { bootId: bootIds.get(node) ?? 1, catchupMs: 45 }
      },
      async write({ op, key, value, expected, hasExpected, generation, seq }) {
        if (generation < currentGen) {
          return { ok: false, fenced: true, reason: 'stale_generation' }
        }
        const kHex = keyToHex(key)
        const existing = kv.get(kHex) ?? null
        if (op === 'cas' && hasExpected && !bytesEqual(existing, expected ?? null)) {
          return { ok: false, reason: 'cas_mismatch' }
        }
        if (op === 'delete') kv.delete(kHex)
        else kv.set(kHex, toBytes(value))
        watermark = Math.max(watermark + 1, seq)
        return { ok: true, generation, commitWatermark: watermark, ackPosition: seq }
      },
      async pointRead({ key }) {
        const kHex = keyToHex(key)
        if (corruptReadOnce && !corrupted) {
          corrupted = true
          return { present: true, value: Buffer.from('corrupted-value') }
        }
        const hit = kv.get(kHex) ?? null
        return {
          present: hit !== null,
          value: hit ? new Uint8Array(hit) : null
        }
      },
      async prefixScan({ prefix }) {
        const pBytes = toBytes(prefix)
        const out = []
        for (const [kHex, vBytes] of kv.entries()) {
          const kBytes = Buffer.from(kHex, 'hex')
          if (hasBytePrefix(kBytes, pBytes)) {
            out.push({ key: kBytes, value: new Uint8Array(vBytes) })
          }
        }
        out.sort((a, b) => compareBytes(a.key, b.key))
        return out
      },
      async putObject({ node, id, payload }) {
        const sha = sha256Hex(payload)
        objects.set(id, { id, sha256: sha, size: payload.length, nodeId: node })
        return { id, nodeId: node, sha256: sha, size: payload.length }
      },
      async readObject({ node, id }) {
        const obj = objects.get(id)
        return { id, nodeId: node, sha256: obj.sha256, size: obj.size }
      },
      async sampleConsensus({ nodes, step, generation }) {
        const members = [...nodes].sort()
        return nodes.map((nodeId) => ({
          nodeId,
          step,
          term: generation,
          memberEpoch: 1,
          commitWatermark: watermark,
          quorumCommitted: true,
          ownerId: nodes[0],
          ownerGen: generation,
          members
        }))
      }
    }
  }

  return {
    exec,
    clientFactory,
    calls,
    getTempDir: () => capturedTempDir,
    getConfDir: () => capturedConfDir
  }
}

describe('docker/chaos/run.js', () => {
  test('parses defaults and explicit CLI options accurately', () => {
    expect(parseArgs([])).toEqual({
      nodes: 3,
      rounds: 100,
      haCompact: false,
      keepOnFail: false,
      help: false,
      seed: null,
      project: null
    })

    expect(
      parseArgs([
        '--nodes',
        '5',
        '--rounds=24',
        '--ha-compact',
        '--keep-on-fail',
        '--seed',
        '42',
        '--project=anydb_chaos_test'
      ])
    ).toEqual({
      nodes: 5,
      rounds: 24,
      haCompact: true,
      keepOnFail: true,
      help: false,
      seed: 42,
      project: 'anydb_chaos_test'
    })

    expect(parseArgs(['--help']).help).toBe(true)
    expect(() => parseArgs(['--nodes', '4'])).toThrow(/--nodes must be 3 or 5/)
    expect(() => parseArgs(['--rounds', '0'])).toThrow(/--rounds must be a positive/)
    expect(() => parseArgs(['--nodes'])).toThrow(/missing value/)
    expect(() => parseArgs(['--bogus'])).toThrow(/unknown argument/)
    expect(() => parseArgs(['--project', '../bad'])).toThrow(/invalid --project/)
  })

  test('computes compose profiles for 3/5 nodes and ha-compact', () => {
    expect(profileArgsForOptions({ nodes: 3, haCompact: false })).toEqual([])
    expect(profileArgsForOptions({ nodes: 5, haCompact: false })).toEqual([
      '--profile',
      'five'
    ])
    expect(profileArgsForOptions({ nodes: 5, haCompact: true })).toEqual([
      '--profile',
      'five',
      '--profile',
      'ha-compact'
    ])
  })

  test('runs 3-node chaos cycle with fault hooks and tears down on pass', async () => {
    const rig = createMockRig()
    let inspectedConf = false
    const wrappedFactory = (ctx) => {
      expect(existsSync(join(ctx.workspace.confDir, 'node1', 'node.nt'))).toBe(true)
      expect(existsSync(join(ctx.workspace.confDir, 'node3', 'pg.nt'))).toBe(true)
      expect(existsSync(join(ctx.workspace.confDir, 'compact1', 'compact.nt'))).toBe(true)
      expect(existsSync(ctx.workspace.overridePath)).toBe(true)
      const override = readFileSync(ctx.workspace.overridePath, 'utf8')
      expect(override).toContain('anydb-1:')
      expect(override).toContain('anydb-3:')
      expect(override).not.toContain('anydb-4:')
      inspectedConf = true
      return rig.clientFactory(ctx)
    }

    const res = await runChaos(
      { nodes: 3, rounds: 10, seed: 7, project: 'anydb_chaos_3n' },
      { exec: rig.exec, clientFactory: wrappedFactory }
    )

    expect(inspectedConf).toBe(true)
    expect(res.ok).toBe(true)
    expect(res.nodes).toBe(3)
    expect(res.executedFaults.map((f) => f.kind)).toEqual([
      'pause',
      'kill',
      'network_disconnect',
      'compact_restart'
    ])

    const cmds = rig.calls.map((c) => c.cmd.join(' '))
    expect(cmds[0]).toContain(`docker compose -p anydb_chaos_3n -f ${COMPOSE_PATH}`)
    expect(cmds[0]).toContain('up -d --wait')
    expect(cmds[0]).not.toContain('--profile five')
    expect(cmds.some((c) => c.includes('pause anydb-2'))).toBe(true)
    expect(cmds.some((c) => c.includes('unpause anydb-2'))).toBe(true)
    expect(cmds.some((c) => c.includes('kill -s SIGKILL anydb-3'))).toBe(true)
    expect(cmds.some((c) => c.includes('docker network disconnect anydb_chaos_3n_chaos-net'))).toBe(
      true
    )
    expect(cmds.some((c) => c.includes('restart compact-1'))).toBe(true)
    expect(cmds[cmds.length - 1]).toContain('down -v --remove-orphans')
    expect(existsSync(rig.getTempDir())).toBe(false)
  })

  test('runs 5-node --ha-compact with both profiles and targets compact-2', async () => {
    const rig = createMockRig()
    const res = await runChaos(
      { nodes: 5, rounds: 8, haCompact: true, seed: 99, project: 'anydb_chaos_5n' },
      { exec: rig.exec, clientFactory: rig.clientFactory }
    )

    expect(res.ok).toBe(true)
    expect(res.nodes).toBe(5)
    expect(res.haCompact).toBe(true)

    const cmds = rig.calls.map((c) => c.cmd.join(' '))
    expect(cmds[0]).toContain('--profile five --profile ha-compact up -d --wait')
    expect(cmds.some((c) => c.includes('pause anydb-4'))).toBe(true)
    expect(cmds.some((c) => c.includes('restart compact-2'))).toBe(true)
    expect(cmds[cmds.length - 1]).toContain(
      '--profile five --profile ha-compact down -v --remove-orphans'
    )
    expect(existsSync(rig.getTempDir())).toBe(false)
  })

  test('always cleans up compose stack and temp dir when verification fails', async () => {
    const rig = createMockRig({ corruptReadOnce: true })
    await expect(
      runChaos(
        { nodes: 3, rounds: 4, seed: 11, project: 'anydb_chaos_fail_clean' },
        { exec: rig.exec, clientFactory: rig.clientFactory }
      )
    ).rejects.toThrow(/cluster verification failed/)

    const cmds = rig.calls.map((c) => c.cmd.join(' '))
    expect(cmds[cmds.length - 1]).toContain('down -v --remove-orphans')
    expect(existsSync(rig.getTempDir())).toBe(false)
  })

  test('always cleans up when compose command fails midway', async () => {
    const rig = createMockRig({ failCommandMatch: 'kill -s SIGKILL' })
    await expect(
      runChaos(
        { nodes: 3, rounds: 4, seed: 13, project: 'anydb_chaos_cmd_fail' },
        { exec: rig.exec, clientFactory: rig.clientFactory }
      )
    ).rejects.toThrow(/injected command failure/)

    const cmds = rig.calls.map((c) => c.cmd.join(' '))
    expect(cmds[cmds.length - 1]).toContain('down -v --remove-orphans')
    expect(existsSync(rig.getTempDir())).toBe(false)
  })

  test('preserves compose stack and temp dir on failure when --keep-on-fail is set', async () => {
    const rig = createMockRig({ corruptReadOnce: true, captureConfSnapshot: true })
    await expect(
      runChaos(
        {
          nodes: 3,
          rounds: 4,
          keepOnFail: true,
          seed: 19,
          project: 'anydb_chaos_keep'
        },
        { exec: rig.exec, clientFactory: rig.clientFactory }
      )
    ).rejects.toThrow(/cluster verification failed/)

    const cmds = rig.calls.map((c) => c.cmd.join(' '))
    expect(cmds.some((c) => c.includes('down -v --remove-orphans'))).toBe(false)
    expect(existsSync(rig.getTempDir())).toBe(true)
  })
})
