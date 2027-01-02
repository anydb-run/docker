// Offline unit tests for docker/chaos/run.js (P05 + UL1_05).

import { afterEach, describe, expect, test } from 'bun:test'
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { isIPv4, createServer } from 'node:net'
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
  createChaosWorkspace,
  createContainerProbeClient,
  deriveChaosSubnet,
  parseArgs,
  pgQuery,
  profileArgsForOptions,
  runChaos
} from './run.js'

const TEMP_CLEANUP_LI = []
const makeTestAk2 = (tenantId = 1n, credId = 5n) => {
  const payload = Buffer.alloc(17)
  payload[0] = 2
  payload.writeBigUInt64BE(tenantId, 1)
  payload.writeBigUInt64BE(credId, 9)
  const tag = createHash('sha256').update('anydb-s3-ak2-v1').update(payload).digest().subarray(0, 7)
  return 'AK2' + Buffer.concat([payload, tag]).toString('hex').toUpperCase()
}
const TEST_AK2_KEY = makeTestAk2(1n, 5n)

afterEach(() => {
  while (TEMP_CLEANUP_LI.length > 0) {
    const dir = TEMP_CLEANUP_LI.pop()
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }
})

const createMockRig = ({
  corruptReadOnce = false,
  failCommandMatch = null,
  captureConfSnapshot = false,
  logsOutput = '',
  fenceStateOverride = null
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
    if (cmd[0] === 'docker' && cmd[1] === 'compose' && cmd.includes('stop')) {
      const stopIdx = cmd.indexOf('stop')
      for (const svc of cmd.slice(stopIdx + 1)) {
        bootIds.set(svc, (bootIds.get(svc) ?? 1) + 1)
      }
      currentGen += 1
    }
    if (cmd[0] === 'docker' && cmd[1] === 'compose' && cmd.includes('logs')) {
      return { code: 0, stdout: logsOutput, stderr: '' }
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
        return { bootId: bootIds.get(node) ?? 1 }
      },
      async write({ op, key, value, expected, hasExpected, generation, seq }) {
        if (generation < currentGen) {
          return { ok: false, fenced: true, reason: 'fenced_stale_generation' }
        }
        const kHex = keyToHex(key)
        const existing = kv.get(kHex) ?? null
        if (op === 'cas' && hasExpected && !bytesEqual(existing, expected ?? null)) {
          return { ok: false, reason: 'cas_mismatch' }
        }
        if (op === 'delete') kv.delete(kHex)
        else kv.set(kHex, toBytes(value))
        watermark = Math.max(watermark + 1, seq)
        return { ok: true, generation, commitWatermark: watermark, ackPosition: watermark }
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
      async readFenceState() {
        if (fenceStateOverride) {
          return fenceStateOverride({ gen: currentGen, watermark })
        }
        return { id: 'active', gen: currentGen, watermark }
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
    expect(parseArgs(['--nodes', '4']).nodes).toBe(4)
    expect(parseArgs(['--no-faults']).noFaults).toBe(true)
    expect(parseArgs(['--baseline-rounds', '12']).baselineRounds).toBe(12)
    expect(() => parseArgs(['--nodes', '2'])).toThrow(/--nodes must be 3, 4, or 5/)
    expect(() => parseArgs(['--nodes', '6'])).toThrow(/--nodes must be 3, 4, or 5/)
    expect(() => parseArgs(['--baseline-rounds', '0'])).toThrow(
      /--baseline-rounds must be a positive/
    )
    expect(() => parseArgs(['--rounds', '0'])).toThrow(/--rounds must be a positive/)
    expect(() => parseArgs(['--nodes'])).toThrow(/missing value/)
    expect(() => parseArgs(['--seed', ''])).toThrow(/--seed must be a non-negative/)
    expect(() => parseArgs(['--seed', '   '])).toThrow(/--seed must be a non-negative/)
    expect(() => parseArgs(['--seed', '1.5'])).toThrow(/--seed must be a non-negative/)
    expect(() => parseArgs(['--s3-port', '   '])).toThrow(/--s3-port must be 1..65535/)
    expect(() => parseArgs(['--bogus'])).toThrow(/unknown argument/)
    expect(() => parseArgs(['--project', '../bad'])).toThrow(/invalid --project/)
  })

  test('computes compose profiles for 3/4/5 nodes and ha-compact', () => {
    expect(profileArgsForOptions({ nodes: 3, haCompact: false })).toEqual([])
    expect(profileArgsForOptions({ nodes: 4, haCompact: false })).toEqual(['--profile', 'five'])
    expect(profileArgsForOptions({ nodes: 5, haCompact: false })).toEqual(['--profile', 'five'])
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
    let capturedServiceIps = null
    const wrappedFactory = (ctx) => {
      const { serviceIps, subnet } = ctx.workspace
      capturedServiceIps = serviceIps
      expect(isIPv4(serviceIps['anydb-1'])).toBe(true)
      expect(isIPv4(serviceIps['anydb-2'])).toBe(true)
      expect(isIPv4(serviceIps['anydb-3'])).toBe(true)
      expect(isIPv4(serviceIps['compact-1'])).toBe(true)
      expect(subnet).toMatch(/^10\.(24\d|25[0-4])\.\d{1,3}\.0\/24$/)

      expect(existsSync(join(ctx.workspace.confDir, 'node1', 'node.nt'))).toBe(true)
      expect(existsSync(join(ctx.workspace.confDir, 'node3', 'pg.nt'))).toBe(true)
      expect(existsSync(join(ctx.workspace.confDir, 'node1', 's3.nt'))).toBe(true)
      expect(existsSync(join(ctx.workspace.confDir, 'node3', 's3.nt'))).toBe(true)
      expect(existsSync(join(ctx.workspace.confDir, 'compact1', 's3.nt'))).toBe(false)
      expect(existsSync(join(ctx.workspace.confDir, 'compact1', 'compact.nt'))).toBe(true)
      const node1Nt = readFileSync(join(ctx.workspace.confDir, 'node1', 'node.nt'), 'utf8')
      const node1S3Nt = readFileSync(join(ctx.workspace.confDir, 'node1', 's3.nt'), 'utf8')
      const node1ObjNt = readFileSync(join(ctx.workspace.confDir, 'node1', 'obj.nt'), 'utf8')
      const compact1Nt = readFileSync(join(ctx.workspace.confDir, 'compact1', 'node.nt'), 'utf8')

      const ip1 = serviceIps['anydb-1']
      const ip2 = serviceIps['anydb-2']
      const ip3 = serviceIps['anydb-3']
      const compact1Ip = serviceIps['compact-1']

      expect(node1Nt).toContain('admin_uds: /var/lib/anydb/admin.sock')
      expect(node1Nt).toContain(`peer_listen: ${ip1}:9000`)
      expect(node1Nt).toContain(`- ${ip1}:9000`)
      expect(node1Nt).toContain(`- ${ip2}:9000`)
      expect(node1Nt).toContain(`- ${ip3}:9000`)
      expect(node1Nt).toContain(`- ${ip1}:9001`)
      expect(node1Nt).toContain(`- 1@${ip1}:9002`)
      expect(node1Nt).toContain(`- 2@${ip2}:9002`)
      expect(node1Nt).toContain(`- 3@${ip3}:9002`)
      expect(node1Nt).not.toMatch(/anydb-\d+:/)

      expect(node1S3Nt).toContain('enabled: true')
      expect(node1S3Nt).toContain('plain_listen: 0.0.0.0:9010')

      expect(node1ObjNt).toContain('enabled: true')
      expect(node1ObjNt).toContain('nvme_li:')
      expect(node1ObjNt).toContain('path: /var/lib/anydb/nvme-0')
      expect(node1ObjNt).not.toContain('obj_peer_li:')
      expect(node1ObjNt).not.toContain('pool_li:')
      expect(node1ObjNt).not.toMatch(/anydb-\d+:/)

      expect(compact1Nt).toContain(`peer_listen: ${compact1Ip}:9000`)
      expect(compact1Nt).toContain(`- ${ip1}:9001`)
      expect(compact1Nt).not.toContain(`- ${ip1}:9000`)
      expect(compact1Nt).not.toMatch(/anydb-\d+:/)

      expect(existsSync(ctx.workspace.overridePath)).toBe(true)
      const override = readFileSync(ctx.workspace.overridePath, 'utf8')
      expect(override).toContain('anydb-1:')
      expect(override).toContain(`ipv4_address: ${ip1}`)
      expect(override).toContain('anydb-3:')
      expect(override).toContain(`ipv4_address: ${ip3}`)
      expect(override).toContain(`ipv4_address: ${compact1Ip}`)
      expect(override).toContain(`subnet: ${subnet}`)
      expect(override).toContain('ANYDB_INIT_USER: "anydb"')
      expect(override).toContain('ANYDB_INIT_PASSWORD: "${CHAOS_PG_PASSWORD:-chaos-test-pw}"')
      expect(override).not.toContain('ANYDB_POSTGRESQL_PASSWORD:')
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
    expect(
      cmds.some((c) =>
        c.includes(
          `docker network connect --ip ${capturedServiceIps['anydb-2']} anydb_chaos_3n_chaos-net`
        )
      )
    ).toBe(true)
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

  test('parses --scenario if275 and --worker-cores/--shards without changing default parseArgs([])', () => {
    expect(Object.keys(parseArgs([]))).toEqual([
      'nodes',
      'rounds',
      'haCompact',
      'keepOnFail',
      'help',
      'seed',
      'project'
    ])
    expect(parseArgs(['--scenario', 'if275', '--worker-cores', '2', '--shards=16'])).toEqual({
      nodes: 3,
      rounds: 100,
      haCompact: false,
      keepOnFail: false,
      help: false,
      seed: null,
      project: null,
      scenario: 'if275',
      workerCores: 2,
      shards: 16
    })
    expect(
      parseArgs(['--s3-dsn', 's3://AK1:SK1@127.0.0.1:9000', '--s3-port=9010', '--s3-bucket', 'b1'])
    ).toEqual({
      nodes: 3,
      rounds: 100,
      haCompact: false,
      keepOnFail: false,
      help: false,
      seed: null,
      project: null,
      s3Dsn: 's3://AK1:SK1@127.0.0.1:9000',
      s3Port: 9010,
      s3Bucket: 'b1'
    })
    expect(() => parseArgs(['--s3-port', '0'])).toThrow(/--s3-port must be 1..65535/)
    expect(() => parseArgs(['--scenario', 'invalid'])).toThrow(
      /--scenario must be default or if275/
    )
    expect(() => parseArgs(['--worker-cores', '0'])).toThrow(/--worker-cores must be a positive/)
    expect(() => parseArgs(['--shards', '0'])).toThrow(/--shards must be a positive/)
  })

  test('derives deterministic private /24 subnets per project and isolates workspace configs', () => {
    const netA = deriveChaosSubnet('anydb_chaos_alpha')
    const netA2 = deriveChaosSubnet('anydb_chaos_alpha')
    const netB = deriveChaosSubnet('anydb_chaos_beta')
    expect(netA).toEqual(netA2)
    expect(netA.subnet).not.toEqual(netB.subnet)
    expect(isIPv4(netA.gateway)).toBe(true)
    expect(netA.subnet).toMatch(/^10\.(24\d|25[0-4])\.\d{1,3}\.0\/24$/)

    const ws = createChaosWorkspace({
      nodes: 5,
      haCompact: true,
      project: 'anydb_chaos_ws_5n'
    })
    try {
      expect(ws.s3Port).toBe(9010)
      expect(Object.keys(ws.serviceIps)).toEqual([
        'anydb-1',
        'anydb-2',
        'anydb-3',
        'anydb-4',
        'anydb-5',
        'compact-1',
        'compact-2'
      ])
      expect(new Set(Object.values(ws.serviceIps)).size).toBe(7)
      for (const ip of Object.values(ws.serviceIps)) {
        expect(isIPv4(ip)).toBe(true)
      }
      for (let idx = 1; idx <= 5; idx += 1) {
        const s3Nt = readFileSync(join(ws.confDir, `node${idx}`, 's3.nt'), 'utf8')
        expect(s3Nt).toContain('enabled: true')
        expect(s3Nt).toContain('plain_listen: 0.0.0.0:9010')
        const objNt = readFileSync(join(ws.confDir, `node${idx}`, 'obj.nt'), 'utf8')
        expect(objNt).not.toContain('pool_li')
        expect(objNt).not.toMatch(/anydb-\d+:/)
      }
      const composeYaml = readFileSync(COMPOSE_PATH, 'utf8')
      expect(composeYaml).toContain("'127.0.0.1::9010'")
      const compact2Nt = readFileSync(join(ws.confDir, 'compact2', 'node.nt'), 'utf8')
      expect(compact2Nt).toContain(`peer_listen: ${ws.serviceIps['compact-2']}:9000`)
      expect(compact2Nt).not.toMatch(/anydb-\d+:/)
      const defaultOverride = readFileSync(ws.overridePath, 'utf8')
      expect(defaultOverride).not.toContain('ports:')
    } finally {
      if (existsSync(ws.tempDir)) rmSync(ws.tempDir, { recursive: true, force: true })
    }

    const customWs = createChaosWorkspace({
      nodes: 3,
      project: 'anydb_chaos_ws_9020',
      s3Port: 9020
    })
    try {
      expect(customWs.s3Port).toBe(9020)
      for (let idx = 1; idx <= 3; idx += 1) {
        const s3Nt = readFileSync(join(customWs.confDir, `node${idx}`, 's3.nt'), 'utf8')
        expect(s3Nt).toContain('plain_listen: 0.0.0.0:9020')
      }
      const customOverride = readFileSync(customWs.overridePath, 'utf8')
      expect(customOverride).toContain("      - '127.0.0.1::9020'")
    } finally {
      if (existsSync(customWs.tempDir)) rmSync(customWs.tempDir, { recursive: true, force: true })
    }

    for (const badPort of [0, 65536, '9010', 9010.5]) {
      expect(() => createChaosWorkspace({ s3Port: badPort })).toThrow(/s3Port must be 1..65535/)
    }
  })

  test('if275 scenario configures 2 worker cores, 16 shards, 3 witnesses, and retained-volume restart', async () => {
    const ws = createChaosWorkspace({
      nodes: 3,
      project: 'anydb_chaos_ws_if275',
      workerCoreCnt: 2,
      shardCount: 16
    })
    try {
      const node1Nt = readFileSync(join(ws.confDir, 'node1', 'node.nt'), 'utf8')
      const node1ObjNt = readFileSync(join(ws.confDir, 'node1', 'obj.nt'), 'utf8')
      expect(node1Nt).toContain('worker_core_cnt: 2')
      expect(node1Nt).toContain('shard_count: 16')
      expect(node1Nt).toContain(`- 1@${ws.serviceIps['anydb-1']}:9002`)
      expect(node1Nt).toContain(`- 2@${ws.serviceIps['anydb-2']}:9002`)
      expect(node1Nt).toContain(`- 3@${ws.serviceIps['anydb-3']}:9002`)
      expect(node1ObjNt).not.toContain('pool_li')
    } finally {
      if (existsSync(ws.tempDir)) rmSync(ws.tempDir, { recursive: true, force: true })
    }

    const rig = createMockRig({ logsOutput: 'all shards healthy' })
    const res = await runChaos(
      { nodes: 3, rounds: 10, scenario: 'if275', seed: 275, project: 'anydb_chaos_if275' },
      { exec: rig.exec, clientFactory: rig.clientFactory }
    )

    expect(res.ok).toBe(true)
    expect(res.scenario).toBe('if275')
    expect(res.workerCoreCnt).toBe(2)
    expect(res.shardCount).toBe(16)
    expect(res.executedFaults.map((f) => f.kind)).toContain('cluster_restart')

    const cmds = rig.calls.map((c) => c.cmd.join(' '))
    expect(cmds.some((c) => c.includes('stop anydb-1 anydb-2 anydb-3'))).toBe(true)
    expect(cmds.some((c) => c.includes('up -d --wait anydb-1 anydb-2 anydb-3'))).toBe(true)
    expect(cmds.some((c) => c.includes('logs --no-color anydb-1 anydb-2 anydb-3'))).toBe(true)
    expect(cmds[cmds.length - 1]).toContain('down -v --remove-orphans')
    expect(existsSync(rig.getTempDir())).toBe(false)
  })

  test('if275 scenario fails loudly on unconfirmed read ceiling log signature and still cleans up', async () => {
    const rig = createMockRig({
      logsOutput: 'shard 15 read protection failed: unconfirmed read ceiling'
    })
    await expect(
      runChaos(
        { nodes: 3, rounds: 6, scenario: 'if275', seed: 276, project: 'anydb_chaos_if275_fail' },
        { exec: rig.exec, clientFactory: rig.clientFactory }
      )
    ).rejects.toThrow(/unconfirmed read ceiling/)

    const cmds = rig.calls.map((c) => c.cmd.join(' '))
    expect(cmds[cmds.length - 1]).toContain('down -v --remove-orphans')
    expect(existsSync(rig.getTempDir())).toBe(false)
  })

  test('container probe client queries real /livez, /healthz, PG fencing, S3 SigV4, witness status, and boot info', async () => {
    const execCalls = []
    const fetchCalls = []
    const sqlLog = []
    const s3Objects = new Map()
    const s3Buckets = new Set()
    let liveAttempts = 0
    let healthAttempts = 0
    let compactCheckAttempts = 0
    let inspectBootCount = 0
    let witnessCallCount = 0

    const mockExec = async (cmd) => {
      execCalls.push(cmd.join(' '))
      if (cmd[0] === 'docker' && cmd[1] === 'compose' && cmd.includes('port')) {
        const svc = cmd[cmd.length - 2]
        const port = cmd[cmd.length - 1]
        if (svc.startsWith('compact-')) {
          throw new Error(`unexpected port lookup for compactor ${svc}:${port}`)
        }
        const offset = Number(svc.split('-')[1] ?? 1)
        const portNum = Number(port)
        const mapped =
          portNum === 9187 ? 39180 + offset : portNum === 9010 ? 39010 + offset : 35430 + offset
        return { code: 0, stdout: `127.0.0.1:${mapped}`, stderr: '' }
      }
      if (cmd[0] === 'docker' && cmd[1] === 'compose' && cmd.includes('ps')) {
        if (cmd.includes('--status')) {
          return { code: 0, stdout: 'cid-compact-1', stderr: '' }
        }
        const svc = cmd[cmd.length - 1]
        return { code: 0, stdout: `cid-${svc}`, stderr: '' }
      }
      if (
        cmd[0] === 'docker' &&
        cmd[1] === 'compose' &&
        cmd.includes('exec') &&
        cmd.includes('--check')
      ) {
        compactCheckAttempts += 1
        return compactCheckAttempts === 1
          ? { code: 1, stdout: '', stderr: 'warming' }
          : { code: 0, stdout: 'ok', stderr: '' }
      }
      if (cmd[0] === 'docker' && cmd[1] === 'inspect') {
        inspectBootCount += 1
        // 1st and 2nd calls share the same StartedAt (no restart); 3rd call advances.
        const iso = inspectBootCount <= 2 ? '2026-12-31T20:00:00.000Z' : '2026-12-31T20:00:05.000Z'
        return { code: 0, stdout: iso, stderr: '' }
      }
      throw new Error(`unexpected command in container probe test: ${cmd.join(' ')}`)
    }

    const mockFetch = async (url, init = {}) => {
      fetchCalls.push({ url, method: init.method ?? 'GET', headers: init.headers ?? {} })
      if (url.endsWith('/livez')) {
        liveAttempts += 1
        return liveAttempts === 1
          ? new Response('starting\n', { status: 503 })
          : new Response('ok\n', { status: 200 })
      }
      if (url.endsWith('/healthz')) {
        healthAttempts += 1
        return healthAttempts === 1
          ? new Response('draining\n', { status: 503 })
          : new Response('ok\n', { status: 200 })
      }
      if (url.endsWith('/api/v1/witness/status')) {
        const auth = init.headers?.authorization ?? ''
        if (auth !== 'Bearer adb1.1.7.secret') {
          return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), { status: 401 })
        }
        witnessCallCount += 1
        return new Response(
          JSON.stringify({
            self_id: 1,
            local_addr: '10.240.1.11:9002',
            local_addr_li: ['10.240.1.11:9002', '10.240.1.11:9012'],
            member_li: witnessCallCount === 1 ? [1, 2, 3] : [1, 2],
            comm_peer_li: [1, 2, 3],
            term: witnessCallCount === 1 ? 2 : 3,
            member_epoch: witnessCallCount === 1 ? 1 : 2,
            fenced: false,
            committed_slot: witnessCallCount === 1 ? 14 : 18
          }),
          { status: 200 }
        )
      }
      const parsed = new URL(url)
      if (parsed.port.startsWith('3901')) {
        const anydbHdrs = { 'x-amz-request-id': 'req-0001-0000000000000001' }
        if (init.method === 'HEAD' && parsed.pathname === '/') {
          return new Response('', { status: 200, headers: anydbHdrs })
        }
        expect(init.headers?.authorization ?? '').toMatch(/^AWS4-HMAC-SHA256 /)
        const segs = parsed.pathname.split('/').filter(Boolean)
        if (segs.length === 1 && init.method === 'PUT') {
          s3Buckets.add(segs[0])
          return new Response('', { status: 200, headers: anydbHdrs })
        }
        if (segs.length === 2 && init.method === 'PUT') {
          expect(s3Buckets.has(segs[0])).toBe(true)
          const raw =
            init.body instanceof Uint8Array
              ? new Uint8Array(init.body)
              : new Uint8Array(Buffer.from(init.body ?? ''))
          s3Objects.set(`${segs[0]}/${segs[1]}`, raw)
          return new Response('', { status: 200, headers: anydbHdrs })
        }
        if (segs.length === 2 && init.method === 'GET') {
          const hit = s3Objects.get(`${segs[0]}/${segs[1]}`)
          if (!hit) {
            return new Response('<Error><Code>NoSuchKey</Code></Error>', {
              status: 404,
              headers: anydbHdrs
            })
          }
          return new Response(hit, { status: 200, headers: anydbHdrs })
        }
      }
      return new Response('not found', { status: 404 })
    }

    const kvRows = new Map()
    const fenceRow = { gen: 1, watermark: 0 }
    const mockPgQuery = async ({ host, port, user, database, password, sql }) => {
      sqlLog.push({ host, port, user, database, password, sql })
      expect(sql).not.toContain('chaos_obj_')
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { columns: [], rows: [], tag: sql }
      }
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS')) {
        return { columns: [], rows: [], tag: 'CREATE TABLE' }
      }
      if (sql.includes('INSERT INTO chaos_fence_') && sql.includes('DO NOTHING')) {
        return { columns: [], rows: [], tag: 'INSERT 0 0' }
      }
      if (sql.includes('INSERT INTO chaos_fence_') && sql.includes('DO UPDATE SET gen')) {
        const m = /VALUES \('active', (\d+), 0\)/.exec(sql)
        const nextGen = Number(m[1])
        if (fenceRow.gen < nextGen) fenceRow.gen = nextGen
        return { columns: [], rows: [], tag: 'INSERT 0 1' }
      }
      if (sql.includes('SELECT gen FROM chaos_fence_')) {
        return { columns: ['gen'], rows: [[String(fenceRow.gen)]], tag: 'SELECT 1' }
      }
      if (sql.includes('SELECT gen, watermark FROM chaos_fence_')) {
        return {
          columns: ['gen', 'watermark'],
          rows: [[String(fenceRow.gen), String(fenceRow.watermark)]],
          tag: 'SELECT 1'
        }
      }
      if (sql.includes('UPDATE chaos_fence_') && sql.includes('SET watermark =')) {
        const m = /SET watermark = (\d+)/.exec(sql)
        fenceRow.watermark = Number(m[1])
        return { columns: ['watermark'], rows: [[String(fenceRow.watermark)]], tag: 'UPDATE 1' }
      }
      if (sql.startsWith('SELECT anydb.token_new(')) {
        // Verify EngineId::SYS (bit 6 = 64) and CAP_CLUSTER_ADMIN (bit 62) are requested.
        const m = /token_new\('chaos',\s*(\d+)::bigint,\s*(\d+)::bigint\)/.exec(sql)
        expect(m).not.toBeNull()
        const engineMask = BigInt(m[1])
        const capMask = BigInt(m[2])
        expect((engineMask & (1n << 6n)) !== 0n).toBe(true)
        expect((capMask & (1n << 62n)) !== 0n).toBe(true)
        return {
          columns: ['token_new'],
          rows: [
            [
              JSON.stringify({
                ok: true,
                credential_id: 1,
                tenant_id: 1,
                principal_id: 1,
                label: 'chaos',
                engine_mask: 65,
                cap_mask: '4611686018427387904',
                token: 'adb1.1.7.secret'
              })
            ]
          ],
          tag: 'SELECT 1'
        }
      }
      if (sql.startsWith('SELECT anydb.s3_key_new(')) {
        const m = /s3_key_new\(1::bigint,\s*'([^']*)'\)::text/.exec(sql)
        expect(m).not.toBeNull()
        return {
          columns: ['s3_key_new'],
          rows: [
            [
              JSON.stringify({
                ok: true,
                access_key: TEST_AK2_KEY,
                credential_id: 5,
                tenant_id: 1,
                principal_id: 1,
                created_ms: 1700000000000
              })
            ]
          ],
          tag: 'SELECT 1'
        }
      }
      if (sql.includes('INSERT INTO chaos_ledger_')) {
        const m = /VALUES \('([^']*)', '([^']*)', (\d+)\)/.exec(sql)
        const [, k, v, gen] = m
        const g = Number(gen)
        if (sql.includes('DO NOTHING RETURNING k')) {
          if (kvRows.has(k)) return { columns: ['k'], rows: [], tag: 'INSERT 0 0' }
          kvRows.set(k, { v, gen: g })
          return { columns: ['k'], rows: [[k]], tag: 'INSERT 0 1' }
        }
        if (sql.includes('DO UPDATE') && sql.includes('.gen <= EXCLUDED.gen')) {
          const cur = kvRows.get(k)
          if (cur && cur.gen > g) return { columns: ['k'], rows: [], tag: 'INSERT 0 0' }
          kvRows.set(k, { v, gen: g })
          return { columns: ['k'], rows: [[k]], tag: 'INSERT 0 1' }
        }
        kvRows.set(k, { v, gen: g })
        return { columns: [], rows: [], tag: 'INSERT 0 1' }
      }
      if (sql.includes('UPDATE chaos_ledger_')) {
        const m = /SET v = '([^']*)', gen = (\d+) WHERE k = '([^']*)' AND v = '([^']*)'/.exec(sql)
        const [, v, gen, k, expected] = m
        const cur = kvRows.get(k)
        if (!cur || cur.v !== expected) return { columns: ['k'], rows: [], tag: 'UPDATE 0' }
        kvRows.set(k, { v, gen: Number(gen) })
        return { columns: ['k'], rows: [[k]], tag: 'UPDATE 1' }
      }
      if (sql.includes('DELETE FROM chaos_ledger_')) {
        const m = /WHERE k = '([^']*)'(?:\s+AND gen <= (\d+))?/.exec(sql)
        const cur = kvRows.get(m[1])
        if (cur && m[2] !== undefined && cur.gen > Number(m[2])) {
          return {
            columns: sql.includes('RETURNING k') ? ['k'] : [],
            rows: [],
            tag: 'DELETE 0'
          }
        }
        const existed = kvRows.delete(m[1])
        return {
          columns: sql.includes('RETURNING k') ? ['k'] : [],
          rows: existed && sql.includes('RETURNING k') ? [[m[1]]] : [],
          tag: existed ? 'DELETE 1' : 'DELETE 0'
        }
      }
      if (sql.includes('SELECT gen FROM chaos_ledger_')) {
        const m = /WHERE k = '([^']*)'/.exec(sql)
        const cur = kvRows.get(m[1])
        return {
          columns: ['gen'],
          rows: cur ? [[String(cur.gen)]] : [],
          tag: cur ? 'SELECT 1' : 'SELECT 0'
        }
      }
      if (sql.includes('SELECT v FROM chaos_ledger_')) {
        const m = /WHERE k = '([^']*)'/.exec(sql)
        const cur = kvRows.get(m[1])
        return { columns: ['v'], rows: cur ? [[cur.v]] : [], tag: 'SELECT' }
      }
      if (sql.includes('SELECT k, v FROM chaos_ledger_')) {
        const m = /WHERE k LIKE '([^']*)%'/.exec(sql)
        const rows = [...kvRows.entries()]
          .filter(([k]) => k.startsWith(m[1]))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, entry]) => [k, entry.v])
        return { columns: ['k', 'v'], rows, tag: 'SELECT' }
      }
      throw new Error(`unhandled SQL in mock: ${sql}`)
    }

    // Without S3 endpoint/DSN/port, putObject & readObject must fail closed.
    const noS3Client = createContainerProbeClient({
      exec: mockExec,
      composeBase: ['docker', 'compose', '-p', 'p_probe'],
      env: { CHAOS_PG_PASSWORD: 'pw-probe' },
      compactorNames: ['compact-1'],
      keyspacePrefix: 'iso-probe',
      pgPassword: 'pw-probe',
      fetchImpl: mockFetch,
      sleepImpl: async () => {},
      pgQueryImpl: mockPgQuery
    })
    await expect(
      noS3Client.putObject({ node: 'anydb-1', id: 'obj-0', payload: Buffer.from('x') })
    ).rejects.toThrow(/missing S3 endpoint\/DSN/)
    await expect(noS3Client.readObject({ node: 'anydb-1', id: 'obj-0' })).rejects.toThrow(
      /missing S3 endpoint\/DSN/
    )

    const client = createContainerProbeClient({
      exec: mockExec,
      composeBase: ['docker', 'compose', '-p', 'p_probe'],
      env: { CHAOS_PG_PASSWORD: 'pw-probe' },
      compactorNames: ['compact-1'],
      keyspacePrefix: 'iso-probe',
      pgPassword: 'pw-probe',
      s3Port: 9010,
      fetchImpl: mockFetch,
      sleepImpl: async () => {},
      pgQueryImpl: mockPgQuery,
      readyTimeoutMs: 5_000,
      pollIntervalMs: 50
    })

    await client.waitReady(['anydb-1', 'compact-1'])
    expect(liveAttempts).toBe(3)
    expect(healthAttempts).toBe(2)
    expect(compactCheckAttempts).toBe(2)
    expect(execCalls.some((c) => c.includes('port compact-1'))).toBe(false)
    expect(execCalls.some((c) => c.includes('ps --status running -q compact-1'))).toBe(true)
    expect(
      execCalls.some((c) =>
        c.includes('exec -T compact-1 /usr/local/bin/anydb-compactd --conf-dir /etc/anydb --check')
      )
    ).toBe(true)

    const k1 = new Uint8Array([0x70, 0x00, 0x01])
    const putAck = await client.write({
      node: 'anydb-1',
      op: 'put',
      key: k1,
      value: Buffer.from('v1'),
      generation: 1,
      seq: 1
    })
    expect(putAck.ok).toBe(true)
    expect((await client.pointRead({ node: 'anydb-2', key: k1 })).value).toEqual(
      new Uint8Array(Buffer.from('v1'))
    )
    const casMiss = await client.write({
      node: 'anydb-2',
      op: 'cas',
      key: k1,
      value: Buffer.from('v2'),
      expected: Buffer.from('wrong'),
      hasExpected: true,
      generation: 1,
      seq: 2
    })
    expect(casMiss.ok).toBe(false)
    expect(casMiss.reason).toBe('cas_mismatch')

    const scan = await client.prefixScan({ node: 'anydb-1', prefix: new Uint8Array([0x70]) })
    expect(scan).toHaveLength(1)
    expect(scan[0].key).toEqual(k1)

    await client.advanceGeneration(2, { node: 'anydb-1' })
    expect(fenceRow.gen).toBe(2)
    const fenced = await client.write({
      node: 'anydb-1',
      op: 'put',
      key: k1,
      value: Buffer.from('stale'),
      generation: 1,
      seq: 3
    })
    expect(fenced).toEqual({
      ok: false,
      fenced: true,
      reason: 'fenced_stale_generation',
      serverGeneration: 2
    })

    const putObj = await client.putObject({
      node: 'anydb-1',
      id: 'obj-1',
      payload: Buffer.from('hello-obj')
    })
    const gotObj = await client.readObject({ node: 'anydb-2', id: 'obj-1' })
    expect(gotObj.sha256).toBe(putObj.sha256)
    expect(gotObj.size).toBe(9)

    const samples1 = await client.sampleConsensus({ nodes: ['anydb-1'], step: 1, generation: 2 })
    expect(samples1).toEqual([
      {
        nodeId: 'anydb-1',
        selfId: 1,
        localAddr: '10.240.1.11:9002',
        localAddrLi: ['10.240.1.11:9002', '10.240.1.11:9012'],
        step: 1,
        term: 2,
        memberEpoch: 1,
        commitWatermark: 14,
        quorumCommitted: true,
        fenced: false,
        members: ['1', '2', '3'],
        commPeers: ['1', '2', '3']
      }
    ])
    // Membership change on server advances term and memberEpoch from WitnessStatus directly.
    const samples2 = await client.sampleConsensus({ nodes: ['anydb-1'], step: 2, generation: 2 })
    expect(samples2[0].localAddr).toBe('10.240.1.11:9002')
    expect(samples2[0].localAddrLi).toEqual(['10.240.1.11:9002', '10.240.1.11:9012'])
    expect(samples2[0].term).toBe(3)
    expect(samples2[0].memberEpoch).toBe(2)
    expect(samples2[0].members).toEqual(['1', '2'])
    expect(samples2[0].commitWatermark).toBe(18)

    expect(
      fetchCalls.some(
        (c) =>
          c.url.endsWith('/api/v1/witness/status') &&
          c.headers.authorization === 'Bearer adb1.1.7.secret'
      )
    ).toBe(true)
    expect(
      fetchCalls.some(
        (c) =>
          c.method === 'PUT' &&
          c.url.includes('/obj-1') &&
          String(c.headers.authorization ?? '').includes(`Credential=${TEST_AK2_KEY}/`)
      )
    ).toBe(true)
    expect(sqlLog.filter((q) => q.sql.startsWith('SELECT anydb.s3_key_new('))).toHaveLength(1)

    const boot1 = await client.nodeBootInfo({ node: 'anydb-1' })
    const bootSame = await client.nodeBootInfo({ node: 'anydb-1' })
    const boot3 = await client.nodeBootInfo({ node: 'anydb-1' })
    expect(boot1.catchupMs).toBeUndefined()
    expect(bootSame.bootId).toBe(boot1.bootId)
    expect(boot3.bootId).toBeGreaterThan(boot1.bootId)
    expect(sqlLog.every((q) => q.user === 'anydb@root' && q.database === 'postgres')).toBe(true)
  })

  test('pgQuery via compat wire pgConnect executes SCRAM-SHA-256 auth and Simple Query against loopback PG v3 server', async () => {
    const password = 'scram-test-password'
    const salt = Buffer.from('anydb-salt')
    const iterations = 4096
    const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256')
    const clientKey = createHmac('sha256', salted).update('Client Key').digest()
    const storedKey = createHash('sha256').update(clientKey).digest()
    const serverKey = createHmac('sha256', salted).update('Server Key').digest()
    const serverNonceSuffix = 'SrvNonceXYZ'

    const encodeBe = (typeChar, payload) => {
      const out = Buffer.allocUnsafe(5 + payload.length)
      out[0] = typeChar.charCodeAt(0)
      out.writeInt32BE(4 + payload.length, 1)
      payload.copy(out, 5)
      return out
    }
    const encodeAuthInt = (kind) => {
      const buf = Buffer.allocUnsafe(4)
      buf.writeInt32BE(kind, 0)
      return encodeBe('R', buf)
    }

    let terminated = false
    let resolveTerminated
    const terminatedPromise = new Promise((resolve) => {
      resolveTerminated = resolve
    })
    const server = createServer((sock) => {
      let buf = Buffer.alloc(0)
      let gotStartup = false
      let clientFirstBare = ''
      let serverFirst = ''

      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        while (buf.length > 0) {
          if (!gotStartup) {
            if (buf.length < 4) return
            const len = buf.readInt32BE(0)
            if (buf.length < len) return
            buf = buf.subarray(len)
            gotStartup = true
            const sasl = Buffer.concat([
              Buffer.from([0, 0, 0, 10]),
              Buffer.from('SCRAM-SHA-256\0\0', 'utf8')
            ])
            sock.write(encodeBe('R', sasl))
            continue
          }
          if (buf.length < 5) return
          const typeChar = String.fromCharCode(buf[0])
          const len = buf.readInt32BE(1)
          if (buf.length < 1 + len) return
          const payload = buf.subarray(5, 1 + len)
          buf = buf.subarray(1 + len)

          if (typeChar === 'p') {
            if (!serverFirst) {
              const nul = payload.indexOf(0)
              const msgLen = payload.readInt32BE(nul + 1)
              const clientFirst = payload.subarray(nul + 5, nul + 5 + msgLen).toString('utf8')
              clientFirstBare = clientFirst.slice(3)
              const cNonce = clientFirstBare.split('r=')[1]
              serverFirst = `r=${cNonce}${serverNonceSuffix},s=${salt.toString('base64')},i=${iterations}`
              sock.write(
                encodeBe(
                  'R',
                  Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from(serverFirst, 'utf8')])
                )
              )
            } else {
              const clientFinal = payload.toString('utf8')
              const [cPart, rPart, pPart] = clientFinal.split(',')
              const authMsg = `${clientFirstBare},${serverFirst},${cPart},${rPart}`
              const clientSig = createHmac('sha256', storedKey).update(authMsg).digest()
              const proof = Buffer.from(pPart.slice(2), 'base64')
              const recoveredClientKey = Buffer.allocUnsafe(proof.length)
              for (let i = 0; i < proof.length; i += 1) {
                recoveredClientKey[i] = proof[i] ^ clientSig[i]
              }
              const checkStored = createHash('sha256').update(recoveredClientKey).digest()
              expect(checkStored.equals(storedKey)).toBe(true)
              const serverSig = createHmac('sha256', serverKey).update(authMsg).digest('base64')
              sock.write(
                encodeBe(
                  'R',
                  Buffer.concat([Buffer.from([0, 0, 0, 12]), Buffer.from(`v=${serverSig}`, 'utf8')])
                )
              )
              sock.write(encodeAuthInt(0))
              sock.write(encodeBe('Z', Buffer.from('I', 'utf8')))
            }
          } else if (typeChar === 'Q') {
            const sql = payload.subarray(0, payload.length - 1).toString('utf8')
            expect(sql).toBe('SELECT 42 AS answer')
            const colName = Buffer.from('answer\0', 'utf8')
            const colMeta = Buffer.alloc(18)
            const rowDesc = Buffer.concat([Buffer.from([0, 1]), colName, colMeta])
            sock.write(encodeBe('T', rowDesc))
            const val = Buffer.from('42', 'utf8')
            const dataRow = Buffer.allocUnsafe(2 + 4 + val.length)
            dataRow.writeInt16BE(1, 0)
            dataRow.writeInt32BE(val.length, 2)
            val.copy(dataRow, 6)
            sock.write(encodeBe('D', dataRow))
            sock.write(encodeBe('C', Buffer.from('SELECT 1\0', 'utf8')))
            sock.write(encodeBe('Z', Buffer.from('I', 'utf8')))
          } else if (typeChar === 'X') {
            terminated = true
            resolveTerminated()
            sock.end()
          }
        }
      })
    })

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      const res = await pgQuery({
        host: '127.0.0.1',
        port: addr.port,
        user: 'anydb',
        database: 'anydb',
        password,
        sql: 'SELECT 42 AS answer'
      })
      expect(res).toEqual({
        columns: ['answer'],
        rows: [['42']],
        tag: 'SELECT 1'
      })
      await terminatedPromise
      expect(terminated).toBe(true)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('container probe client executes real TCP PG fencing + Bun.serve HTTP admin/S3 roundtrips', async () => {
    const kvRows = new Map()
    const s3Buckets = new Set()
    const s3Objects = new Map()
    let serverGen = 1
    let serverWatermark = 0

    const encodeBe = (typeChar, payload) => {
      const out = Buffer.allocUnsafe(5 + payload.length)
      out[0] = typeChar.charCodeAt(0)
      out.writeInt32BE(4 + payload.length, 1)
      payload.copy(out, 5)
      return out
    }
    const encodeRows = (cols, rows, tag) => {
      const parts = [Buffer.alloc(2)]
      parts[0].writeInt16BE(cols.length, 0)
      for (const name of cols) {
        parts.push(Buffer.from(`${name}\0`, 'utf8'), Buffer.alloc(18))
      }
      const chunks = [encodeBe('T', Buffer.concat(parts))]
      for (const row of rows) {
        const rowParts = [Buffer.alloc(2)]
        rowParts[0].writeInt16BE(row.length, 0)
        for (const val of row) {
          const buf = Buffer.from(String(val), 'utf8')
          const lenBuf = Buffer.allocUnsafe(4)
          lenBuf.writeInt32BE(buf.length, 0)
          rowParts.push(lenBuf, buf)
        }
        chunks.push(encodeBe('D', Buffer.concat(rowParts)))
      }
      chunks.push(encodeBe('C', Buffer.from(`${tag}\0`, 'utf8')))
      chunks.push(encodeBe('Z', Buffer.from('I', 'utf8')))
      return Buffer.concat(chunks)
    }

    const pgServer = createServer((sock) => {
      let buf = Buffer.alloc(0)
      let gotStartup = false
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        while (buf.length > 0) {
          if (!gotStartup) {
            if (buf.length < 4) return
            const len = buf.readInt32BE(0)
            if (buf.length < len) return
            buf = buf.subarray(len)
            gotStartup = true
            sock.write(encodeBe('R', Buffer.from([0, 0, 0, 0])))
            sock.write(encodeBe('Z', Buffer.from('I', 'utf8')))
            continue
          }
          if (buf.length < 5) return
          const typeChar = String.fromCharCode(buf[0])
          const len = buf.readInt32BE(1)
          if (buf.length < 1 + len) return
          const payload = buf.subarray(5, 1 + len)
          buf = buf.subarray(1 + len)

          if (typeChar === 'Q') {
            const sql = payload.subarray(0, payload.length - 1).toString('utf8')
            if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
              sock.write(
                Buffer.concat([
                  encodeBe('C', Buffer.from(`${sql}\0`, 'utf8')),
                  encodeBe('Z', Buffer.from('I', 'utf8'))
                ])
              )
            } else if (sql.startsWith('CREATE TABLE IF NOT EXISTS')) {
              sock.write(
                Buffer.concat([
                  encodeBe('C', Buffer.from('CREATE TABLE\0', 'utf8')),
                  encodeBe('Z', Buffer.from('I', 'utf8'))
                ])
              )
            } else if (sql.includes('INSERT INTO chaos_fence_') && sql.includes('DO NOTHING')) {
              sock.write(
                Buffer.concat([
                  encodeBe('C', Buffer.from('INSERT 0 0\0', 'utf8')),
                  encodeBe('Z', Buffer.from('I', 'utf8'))
                ])
              )
            } else if (
              sql.includes('INSERT INTO chaos_fence_') &&
              sql.includes('DO UPDATE SET gen')
            ) {
              const m = /VALUES \('active', (\d+), 0\)/.exec(sql)
              serverGen = Math.max(serverGen, Number(m[1]))
              sock.write(
                Buffer.concat([
                  encodeBe('C', Buffer.from('INSERT 0 1\0', 'utf8')),
                  encodeBe('Z', Buffer.from('I', 'utf8'))
                ])
              )
            } else if (sql.includes('SELECT gen FROM chaos_fence_')) {
              sock.write(encodeRows(['gen'], [[String(serverGen)]], 'SELECT 1'))
            } else if (sql.includes('SELECT gen, watermark FROM chaos_fence_')) {
              sock.write(
                encodeRows(
                  ['gen', 'watermark'],
                  [[String(serverGen), String(serverWatermark)]],
                  'SELECT 1'
                )
              )
            } else if (sql.includes('UPDATE chaos_fence_')) {
              const m = /SET watermark = (\d+)/.exec(sql)
              serverWatermark = Number(m[1])
              sock.write(encodeRows(['watermark'], [[String(serverWatermark)]], 'UPDATE 1'))
            } else if (sql.includes('INSERT INTO chaos_ledger_')) {
              const m = /VALUES \('([^']*)', '([^']*)', (\d+)\)/.exec(sql)
              const [, k, v, genStr] = m
              const g = Number(genStr)
              if (sql.includes('DO UPDATE') && sql.includes('.gen <= EXCLUDED.gen')) {
                const cur = kvRows.get(k)
                if (cur && cur.gen > g) {
                  sock.write(encodeRows(['k'], [], 'INSERT 0 0'))
                  continue
                }
                kvRows.set(k, { v, gen: g })
                sock.write(encodeRows(['k'], [[k]], 'INSERT 0 1'))
                continue
              }
              kvRows.set(k, { v, gen: g })
              sock.write(
                Buffer.concat([
                  encodeBe('C', Buffer.from('INSERT 0 1\0', 'utf8')),
                  encodeBe('Z', Buffer.from('I', 'utf8'))
                ])
              )
            } else if (sql.includes('DELETE FROM chaos_ledger_')) {
              const m = /WHERE k = '([^']*)'(?:\s+AND gen <= (\d+))?/.exec(sql)
              const cur = kvRows.get(m[1])
              if (cur && m[2] !== undefined && cur.gen > Number(m[2])) {
                sock.write(
                  sql.includes('RETURNING k')
                    ? encodeRows(['k'], [], 'DELETE 0')
                    : Buffer.concat([
                        encodeBe('C', Buffer.from('DELETE 0\0', 'utf8')),
                        encodeBe('Z', Buffer.from('I', 'utf8'))
                      ])
                )
              } else {
                const existed = kvRows.delete(m[1])
                if (sql.includes('RETURNING k')) {
                  sock.write(
                    encodeRows(['k'], existed ? [[m[1]]] : [], existed ? 'DELETE 1' : 'DELETE 0')
                  )
                } else {
                  sock.write(
                    Buffer.concat([
                      encodeBe('C', Buffer.from(`${existed ? 'DELETE 1' : 'DELETE 0'}\0`, 'utf8')),
                      encodeBe('Z', Buffer.from('I', 'utf8'))
                    ])
                  )
                }
              }
            } else if (sql.includes('SELECT gen FROM chaos_ledger_')) {
              const m = /WHERE k = '([^']*)'/.exec(sql)
              const cur = kvRows.get(m[1])
              sock.write(
                encodeRows(['gen'], cur ? [[String(cur.gen)]] : [], cur ? 'SELECT 1' : 'SELECT 0')
              )
            } else if (sql.includes('SELECT v FROM chaos_ledger_')) {
              const m = /WHERE k = '([^']*)'/.exec(sql)
              const hit = kvRows.get(m[1])
              sock.write(encodeRows(['v'], hit ? [[hit.v]] : [], hit ? 'SELECT 1' : 'SELECT 0'))
            } else {
              sock.write(
                Buffer.concat([
                  encodeBe('C', Buffer.from('SELECT 0\0', 'utf8')),
                  encodeBe('Z', Buffer.from('I', 'utf8'))
                ])
              )
            }
          } else if (typeChar === 'X') {
            sock.end()
          }
        }
      })
    })
    await new Promise((resolve) => pgServer.listen(0, '127.0.0.1', resolve))
    const pgAddr = pgServer.address()

    const httpServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/livez' || url.pathname === '/healthz') {
          return new Response('ok\n', { status: 200 })
        }
        if (url.pathname === '/api/v1/witness/status') {
          if (req.headers.get('authorization') !== 'Bearer adb1.real.test') {
            return new Response('{"ok":false}', { status: 401 })
          }
          return Response.json({
            self_id: 1,
            local_addr: '127.0.0.1:9002',
            local_addr_li: ['127.0.0.1:9002'],
            member_li: [1, 2, 3],
            comm_peer_li: [1, 2, 3],
            term: 5,
            member_epoch: 7,
            fenced: false,
            committed_slot: 42
          })
        }
        const anydbHdrs = { 'x-amz-request-id': 'req-0001-0000000000000001' }
        if (req.method === 'HEAD' && url.pathname === '/') {
          return new Response('', { status: 200, headers: anydbHdrs })
        }
        const segs = url.pathname.split('/').filter(Boolean)
        if (segs.length === 1 && req.method === 'PUT') {
          s3Buckets.add(segs[0])
          return new Response('', { status: 200, headers: anydbHdrs })
        }
        if (segs.length === 2 && req.method === 'PUT') {
          if (!s3Buckets.has(segs[0])) return new Response('no bucket', { status: 404 })
          s3Objects.set(`${segs[0]}/${segs[1]}`, new Uint8Array(await req.arrayBuffer()))
          return new Response('', { status: 200, headers: anydbHdrs })
        }
        if (segs.length === 2 && req.method === 'GET') {
          const hit = s3Objects.get(`${segs[0]}/${segs[1]}`)
          if (!hit) return new Response('missing', { status: 404, headers: anydbHdrs })
          return new Response(hit, { status: 200, headers: anydbHdrs })
        }
        return new Response('not found', { status: 404 })
      }
    })

    let client = null
    try {
      client = createContainerProbeClient({
        exec: async (cmd) => {
          if (cmd.includes('port')) {
            const port = cmd[cmd.length - 1]
            return {
              code: 0,
              stdout: `127.0.0.1:${port === '5432' ? pgAddr.port : httpServer.port}`,
              stderr: ''
            }
          }
          if (cmd.includes('ps')) {
            return { code: 0, stdout: 'cid-real-1', stderr: '' }
          }
          if (cmd.includes('inspect')) {
            return { code: 0, stdout: '2026-12-31T21:00:00.000Z', stderr: '' }
          }
          throw new Error(`unexpected exec: ${cmd.join(' ')}`)
        },
        composeBase: ['docker', 'compose', '-p', 'real_probe'],
        env: {},
        adminToken: 'adb1.real.test',
        s3Dsn: `s3://${TEST_AK2_KEY}:secret@127.0.0.1:${httpServer.port}`,
        keyspacePrefix: 'realwire'
      })

      await client.waitReady(['anydb-1'])
      const ack = await client.write({
        node: 'anydb-1',
        op: 'put',
        key: Buffer.from('k-wire'),
        value: Buffer.from('v-wire'),
        generation: 1,
        seq: 1
      })
      expect(ack).toEqual({ ok: true, generation: 1, commitWatermark: 1, ackPosition: 1 })
      expect(
        (await client.pointRead({ node: 'anydb-1', key: Buffer.from('k-wire') })).value
      ).toEqual(new Uint8Array(Buffer.from('v-wire')))

      await client.advanceGeneration(3, { node: 'anydb-1' })
      const fenced = await client.write({
        node: 'anydb-1',
        op: 'put',
        key: Buffer.from('k-wire'),
        value: Buffer.from('stale'),
        generation: 2,
        seq: 2
      })
      expect(fenced).toEqual({
        ok: false,
        fenced: true,
        reason: 'fenced_stale_generation',
        serverGeneration: 3
      })

      const putObj = await client.putObject({
        node: 'anydb-1',
        id: 'obj-wire',
        payload: Buffer.from('real-s3-payload')
      })
      const readObj = await client.readObject({ node: 'anydb-1', id: 'obj-wire' })
      expect(readObj.sha256).toBe(putObj.sha256)
      expect(readObj.size).toBe(15)

      const samples = await client.sampleConsensus({ nodes: ['anydb-1'], step: 1, generation: 3 })
      expect(samples[0].localAddr).toBe('127.0.0.1:9002')
      expect(samples[0].localAddrLi).toEqual(['127.0.0.1:9002'])
      expect(samples[0].term).toBe(5)
      expect(samples[0].memberEpoch).toBe(7)
      expect(samples[0].commitWatermark).toBe(42)

      const boot = await client.nodeBootInfo({ node: 'anydb-1' })
      expect(boot.bootId).toBe(Date.parse('2026-12-31T21:00:00.000Z'))
    } finally {
      await client?.close?.()
      httpServer.stop(true)
      await new Promise((resolve) => pgServer.close(resolve))
    }
  })

  test('container probe client fails closed across all 9 WitnessStatus fields and accepts null committed_slot', async () => {
    const validBase = {
      self_id: 1,
      local_addr: '127.0.0.1:9002',
      local_addr_li: ['127.0.0.1:9002'],
      member_li: [1, 2, 3],
      comm_peer_li: [1, 2, 3],
      fenced: false,
      committed_slot: 10,
      term: 2,
      member_epoch: 1
    }
    const cases = [
      {
        label: 'non-object array payload',
        status: [1, 2, 3],
        err: /invalid witness status/
      },
      {
        label: 'mismatched self_id',
        status: { ...validBase, self_id: 2 },
        err: /node mismatch on anydb-1/
      },
      {
        label: 'zero self_id',
        status: { ...validBase, self_id: 0 },
        err: /missing numeric self_id/
      },
      {
        label: 'missing local_addr',
        status: { ...validBase, local_addr: '   ' },
        err: /missing local_addr/
      },
      {
        label: 'empty local_addr_li',
        status: { ...validBase, local_addr_li: [] },
        err: /missing local_addr_li/
      },
      {
        label: 'blank element in local_addr_li',
        status: { ...validBase, local_addr_li: ['127.0.0.1:9002', ''] },
        err: /missing local_addr_li/
      },
      {
        label: 'empty member_li',
        status: { ...validBase, member_li: [] },
        err: /missing non-empty member_li/
      },
      {
        label: 'non-integer member_li',
        status: { ...validBase, member_li: [1, '2'] },
        err: /missing non-empty member_li/
      },
      {
        label: 'non-integer comm_peer_li',
        status: { ...validBase, comm_peer_li: [1, 0] },
        err: /missing comm_peer_li/
      },
      {
        label: 'missing boolean fenced',
        status: { ...validBase, fenced: 'false' },
        err: /missing boolean fenced/
      },
      {
        label: 'negative committed_slot',
        status: { ...validBase, committed_slot: -1 },
        err: /invalid committed_slot/
      },
      {
        label: 'missing term',
        status: {
          self_id: 1,
          local_addr: '127.0.0.1:9002',
          local_addr_li: ['127.0.0.1:9002'],
          member_li: [1, 2, 3],
          comm_peer_li: [1, 2, 3],
          member_epoch: 1,
          fenced: false,
          committed_slot: 10
        },
        err: /invalid term/
      },
      {
        label: 'non-integer term',
        status: {
          ...validBase,
          term: 1.5
        },
        err: /invalid term/
      },
      {
        label: 'missing member_epoch even with camelCase alias',
        status: {
          self_id: 1,
          local_addr: '127.0.0.1:9002',
          local_addr_li: ['127.0.0.1:9002'],
          member_li: [1, 2, 3],
          comm_peer_li: [1, 2, 3],
          term: 2,
          memberEpoch: 9,
          fenced: false,
          committed_slot: 10
        },
        err: /invalid member_epoch/
      },
      {
        label: 'negative member_epoch',
        status: {
          ...validBase,
          member_epoch: -1
        },
        err: /invalid member_epoch/
      }
    ]

    for (const tc of cases) {
      const client = createContainerProbeClient({
        exec: async () => ({ code: 0, stdout: '127.0.0.1:39181', stderr: '' }),
        composeBase: ['docker', 'compose', '-p', 'neg_probe'],
        env: {},
        adminToken: 'neg-bearer-token',
        fetchImpl: async () => new Response(JSON.stringify(tc.status), { status: 200 })
      })
      await expect(
        client.sampleConsensus({ nodes: ['anydb-1'], step: 1, generation: 2 })
      ).rejects.toThrow(tc.err)
    }

    const nullSlotClient = createContainerProbeClient({
      exec: async () => ({ code: 0, stdout: '127.0.0.1:39181', stderr: '' }),
      composeBase: ['docker', 'compose', '-p', 'null_slot_probe'],
      env: {},
      adminToken: 'valid-bearer-token',
      fetchImpl: async () =>
        new Response(JSON.stringify({ ...validBase, committed_slot: null }), { status: 200 })
    })
    const nullSlotSamples = await nullSlotClient.sampleConsensus({
      nodes: ['anydb-1'],
      step: 1,
      generation: 2
    })
    expect(nullSlotSamples[0].commitWatermark).toBe(0)
    expect(nullSlotSamples[0].quorumCommitted).toBe(false)
    expect(nullSlotSamples[0].localAddr).toBe('127.0.0.1:9002')
    expect(nullSlotSamples[0].localAddrLi).toEqual(['127.0.0.1:9002'])

    let leasedPayload = { ...validBase, owner_id: 1, owner_gen: 9 }
    const leaseClient = createContainerProbeClient({
      exec: async () => ({ code: 0, stdout: '127.0.0.1:39181', stderr: '' }),
      composeBase: ['docker', 'compose', '-p', 'lease_probe'],
      env: {},
      adminToken: 'valid-bearer-token',
      fetchImpl: async () => new Response(JSON.stringify(leasedPayload), { status: 200 })
    })
    const leasedSamples = await leaseClient.sampleConsensus({
      nodes: ['anydb-1'],
      step: 1,
      generation: 9
    })
    expect(leasedSamples[0].ownerId).toBe(1)
    expect(leasedSamples[0].ownerGen).toBe(9)

    leasedPayload = { ...validBase, owner_id: 1 }
    const partialSamples = await leaseClient.sampleConsensus({
      nodes: ['anydb-1'],
      step: 2,
      generation: 9
    })
    expect('ownerId' in partialSamples[0]).toBe(false)
    expect('ownerGen' in partialSamples[0]).toBe(false)
  })

  test('container probe client fails closed on S3 404 NoSuchBucket, invalid readFenceState/advanceGeneration, and drains response bodies', async () => {
    const cancelledUrls = []
    let s3Mode = 'no_such_bucket'
    const makeTrackedResponse = (url, bodyText, init) => {
      const resp = new Response(bodyText, init)
      if (resp.body) {
        const origCancel = resp.body.cancel.bind(resp.body)
        resp.body.cancel = async (...args) => {
          cancelledUrls.push(url)
          return origCancel(...args)
        }
      }
      return resp
    }

    let fenceRow = ['', '0']
    const strictClient = createContainerProbeClient({
      exec: async () => ({ code: 0, stdout: '127.0.0.1:39011', stderr: '' }),
      composeBase: ['docker', 'compose', '-p', 'strict_probe'],
      env: {},
      s3Port: 9010,
      adminToken: 'strict-bearer-token',
      pgQueryImpl: async ({ sql }) => {
        if (sql.includes('SELECT gen, watermark FROM chaos_fence_')) {
          return { columns: ['gen', 'watermark'], rows: [fenceRow], tag: 'SELECT 1' }
        }
        if (sql.startsWith('SELECT anydb.s3_key_new(')) {
          return {
            columns: ['s3_key_new'],
            rows: [
              [
                JSON.stringify({
                  ok: true,
                  access_key: TEST_AK2_KEY,
                  credential_id: 5,
                  tenant_id: 1,
                  principal_id: 1,
                  created_ms: 1700000000000
                })
              ]
            ],
            tag: 'SELECT 1'
          }
        }
        return { columns: [], rows: [], tag: 'OK' }
      },
      fetchImpl: async (url, init = {}) => {
        const parsed = new URL(url)
        if (parsed.pathname === '/livez' || parsed.pathname === '/healthz') {
          return makeTrackedResponse(parsed.pathname, 'ok\n', { status: 200 })
        }
        if (init.method === 'HEAD' && parsed.pathname === '/') {
          return makeTrackedResponse('HEAD /', '', {
            status: 200,
            headers: { 'x-amz-request-id': 'req-0001-0000000000000001' }
          })
        }
        if (init.method === 'PUT' && parsed.pathname.split('/').filter(Boolean).length === 1) {
          return makeTrackedResponse('PUT /bucket', '', {
            status: 200,
            headers: { 'x-amz-request-id': 'req-0001-0000000000000001' }
          })
        }
        if (init.method === 'PUT') {
          if (s3Mode === 'no_such_bucket') {
            return new Response('<Error><Code>NoSuchBucket</Code></Error>', { status: 404 })
          }
          return makeTrackedResponse('PUT /bucket/obj', '', { status: 200 })
        }
        if (init.method === 'GET') {
          if (s3Mode === 'no_such_bucket') {
            return new Response('<Error><Code>NoSuchBucket</Code></Error>', { status: 404 })
          }
          return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
        }
        return new Response('not found', { status: 404 })
      }
    })

    // Empty string / whitespace / non-numeric / non-primitive PG fence rows must fail closed instead of coercing to 0.
    await expect(strictClient.readFenceState({ node: 'anydb-1' })).rejects.toThrow(
      /invalid server fence state on anydb-1/
    )
    fenceRow = [false, []]
    await expect(strictClient.readFenceState({ node: 'anydb-1' })).rejects.toThrow(
      /invalid server fence state on anydb-1/
    )
    fenceRow = ['2', '   ']
    await expect(strictClient.readFenceState({ node: 'anydb-1' })).rejects.toThrow(
      /invalid server fence state on anydb-1/
    )
    await expect(strictClient.advanceGeneration(2, { node: 'anydb-1' })).rejects.toThrow(
      /invalid server fence state on anydb-1/
    )

    // S3 404 NoSuchBucket and 404 NoSuchKey must fail closed.
    await expect(strictClient.readObject({ node: 'anydb-1', id: 'obj-missing' })).rejects.toThrow(
      /HTTP 404 NoSuchBucket/
    )
    await expect(
      strictClient.putObject({ node: 'anydb-1', id: 'obj-missing', payload: Buffer.from('x') })
    ).rejects.toThrow(/NoSuchBucket/)

    s3Mode = 'ok_put_missing_key'
    await strictClient.putObject({ node: 'anydb-1', id: 'obj-ok', payload: Buffer.from('ok') })
    await expect(strictClient.readObject({ node: 'anydb-1', id: 'obj-404' })).rejects.toThrow(
      /HTTP 404/
    )

    await strictClient.waitReady(['anydb-1'])
    expect(cancelledUrls).toContain('HEAD /')
    expect(cancelledUrls).toContain('PUT /bucket')
    expect(cancelledUrls).toContain('PUT /bucket/obj')
    expect(cancelledUrls).toContain('/livez')
    expect(cancelledUrls).toContain('/healthz')
  })

  test('container probe client fails closed when server UPDATE RETURNING watermark omits row or returns whitespace', async () => {
    let returningRows = []
    const client = createContainerProbeClient({
      exec: async () => ({ code: 0, stdout: '127.0.0.1:35431', stderr: '' }),
      composeBase: ['docker', 'compose', '-p', 'wm_probe'],
      env: {},
      pgQueryImpl: async ({ sql }) => {
        if (sql.includes('SELECT gen, watermark FROM chaos_fence_')) {
          return { columns: ['gen', 'watermark'], rows: [['1', '0']], tag: 'SELECT 1' }
        }
        if (sql.includes('UPDATE chaos_fence_') && sql.includes('RETURNING watermark')) {
          return { columns: ['watermark'], rows: returningRows, tag: 'UPDATE 1' }
        }
        if (sql.includes('RETURNING k')) {
          return { columns: ['k'], rows: [['k']], tag: 'INSERT 0 1' }
        }
        return { columns: [], rows: [], tag: 'OK' }
      }
    })
    await expect(
      client.write({
        node: 'anydb-1',
        op: 'put',
        key: Buffer.from('k-wm'),
        value: Buffer.from('v-wm'),
        generation: 1,
        seq: 7
      })
    ).rejects.toThrow(/invalid server RETURNING watermark/)

    returningRows = [['   ']]
    await expect(
      client.write({
        node: 'anydb-1',
        op: 'put',
        key: Buffer.from('k-wm-ws'),
        value: Buffer.from('v-wm-ws'),
        generation: 1,
        seq: 8
      })
    ).rejects.toThrow(/invalid server RETURNING watermark/)
  })

  test('container probe client verifies S3 req-... header by default and allows explicit opt-out', async () => {
    const reqLog = []
    let mode = 'stray'
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        reqLog.push({ method: req.method, path: new URL(req.url).pathname })
        if (mode === 'rustfs') {
          return new Response('', {
            status: 403,
            headers: {
              server: 'RustFS',
              'x-amz-request-id': '00000000-0000-0000-0000-000000000001'
            }
          })
        }
        return new Response('', { status: 200 })
      }
    })

    try {
      const strictClient = createContainerProbeClient({
        exec: async () => ({ code: 0, stdout: `127.0.0.1:${server.port}`, stderr: '' }),
        composeBase: ['docker', 'compose', '-p', 's3_verify'],
        env: {},
        s3Port: 9010
      })

      await expect(
        strictClient.putObject({ node: 'anydb-1', id: 'obj-stray', payload: Buffer.from('x') })
      ).rejects.toThrow(/is not an AnyDB S3 gateway/)
      await expect(strictClient.readObject({ node: 'anydb-1', id: 'obj-stray' })).rejects.toThrow(
        /is not an AnyDB S3 gateway/
      )
      expect(reqLog).toEqual([
        { method: 'HEAD', path: '/' },
        { method: 'HEAD', path: '/' }
      ])

      mode = 'rustfs'
      await expect(
        strictClient.putObject({ node: 'anydb-1', id: 'obj-rustfs', payload: Buffer.from('x') })
      ).rejects.toThrow(/refusing reference RustFS endpoint/)

      reqLog.length = 0
      mode = 'stray'
      const optOutClient = createContainerProbeClient({
        exec: async () => ({ code: 0, stdout: `127.0.0.1:${server.port}`, stderr: '' }),
        composeBase: ['docker', 'compose', '-p', 's3_optout'],
        env: {},
        s3Port: 9010,
        s3AccessKey: TEST_AK2_KEY,
        s3SecretKey: 'optout-secret',
        verifyS3: false
      })
      await optOutClient.putObject({
        node: 'anydb-1',
        id: 'obj-optout',
        payload: Buffer.from('ok')
      })
      expect(reqLog.some((r) => r.method === 'HEAD')).toBe(false)
      expect(reqLog.some((r) => r.method === 'PUT')).toBe(true)

      reqLog.length = 0
      const optOutByFn = createContainerProbeClient({
        exec: async () => ({ code: 0, stdout: `127.0.0.1:${server.port}`, stderr: '' }),
        composeBase: ['docker', 'compose', '-p', 's3_optout_fn'],
        env: {},
        s3Port: 9010,
        s3AccessKey: TEST_AK2_KEY,
        s3SecretKey: 'optout-secret',
        verifyS3Endpoint: false
      })
      await optOutByFn.putObject({
        node: 'anydb-1',
        id: 'obj-optout-2',
        payload: Buffer.from('ok')
      })
      expect(reqLog.some((r) => r.method === 'HEAD')).toBe(false)
    } finally {
      server.stop(true)
    }
  })

  test('container probe client pools PG sessions, reconnects once pre-BEGIN, and never retries mid-txn', async () => {
    let connCount = 0
    let failMode = 'none'
    let serverGen = 1
    let serverWm = 0
    const kv = new Map()

    const client = createContainerProbeClient({
      exec: async () => ({ code: 0, stdout: '127.0.0.1:35431', stderr: '' }),
      composeBase: ['docker', 'compose', '-p', 'pool_probe'],
      env: {},
      pgConnectImpl: async () => {
        connCount += 1
        const cid = connCount
        return {
          async query(sql) {
            const trimmed = sql.trim()
            if (failMode === 'idle_first_packet' && cid === 1 && trimmed === 'BEGIN') {
              failMode = 'none'
              throw new Error('ECONNRESET on stale idle socket')
            }
            if (failMode === 'mid_txn_insert' && trimmed.startsWith('INSERT INTO chaos_ledger_')) {
              throw new Error('ECONNRESET mid-txn')
            }
            if (trimmed.includes('DO UPDATE SET gen')) {
              const m = /VALUES \('active', (\d+), 0\)/.exec(trimmed)
              if (m) serverGen = Math.max(serverGen, Number(m[1]))
              return { column_li: [], row_li: [], tag: 'INSERT 0 1' }
            }
            if (trimmed.startsWith('SELECT gen, watermark')) {
              return {
                column_li: ['gen', 'watermark'],
                row_li: [[String(serverGen), String(serverWm)]],
                tag: 'SELECT 1'
              }
            }
            if (trimmed.includes('INSERT INTO chaos_ledger_')) {
              const m = /VALUES \('([^']*)', '([^']*)', (\d+)\)/.exec(trimmed)
              if (m) kv.set(m[1], m[2])
              if (trimmed.includes('RETURNING k')) {
                return { column_li: ['k'], row_li: [[m?.[1] ?? 'k']], tag: 'INSERT 0 1' }
              }
              return { column_li: [], row_li: [], tag: 'INSERT 0 1' }
            }
            if (trimmed.includes('RETURNING watermark')) {
              const m = /SET watermark = (\d+)/.exec(trimmed)
              if (m) serverWm = Number(m[1])
              return { column_li: ['watermark'], row_li: [[String(serverWm)]], tag: 'UPDATE 1' }
            }
            if (trimmed.startsWith('SELECT v FROM chaos_ledger_')) {
              const m = /WHERE k = '([^']*)'/.exec(trimmed)
              const hit = m ? kv.get(m[1]) : undefined
              return {
                column_li: ['v'],
                row_li: hit ? [[hit]] : [],
                tag: hit ? 'SELECT 1' : 'SELECT 0'
              }
            }
            return { column_li: [], row_li: [], tag: 'OK' }
          },
          close() {}
        }
      }
    })

    try {
      await client.write({
        node: 'anydb-1',
        op: 'put',
        key: Buffer.from('k1'),
        value: Buffer.from('v1'),
        generation: 1,
        seq: 1
      })
      await client.pointRead({ node: 'anydb-1', key: Buffer.from('k1') })
      await client.advanceGeneration(2, { node: 'anydb-1' })
      const fence = await client.readFenceState({ node: 'anydb-1' })
      expect(fence).toEqual({ id: 'active', gen: 2, watermark: 1 })
      expect(connCount).toBe(1)

      // Idle socket #1 fails on BEGIN -> reconnects once to #2 and succeeds.
      failMode = 'idle_first_packet'
      const res = await client.write({
        node: 'anydb-1',
        op: 'put',
        key: Buffer.from('k2'),
        value: Buffer.from('v2'),
        generation: 2,
        seq: 2
      })
      expect(res).toEqual({ ok: true, generation: 2, commitWatermark: 2, ackPosition: 2 })
      expect(connCount).toBe(2)

      // Mid-transaction error after BEGIN must NOT retry.
      failMode = 'mid_txn_insert'
      await expect(
        client.write({
          node: 'anydb-1',
          op: 'put',
          key: Buffer.from('k3'),
          value: Buffer.from('v3'),
          generation: 2,
          seq: 3
        })
      ).rejects.toThrow('ECONNRESET mid-txn')
      expect(connCount).toBe(2)
    } finally {
      await client.close()
    }
  })

  test('runChaos verifies network_disconnect stale-gen probe and fails loudly when readFenceState lags', async () => {
    const passRig = createMockRig()
    const passSummary = await runChaos(
      { nodes: 3, rounds: 10, seed: 7, project: 'anydb_chaos_fence_ok' },
      { exec: passRig.exec, clientFactory: passRig.clientFactory }
    )
    expect(passSummary.serverFence.gen).toBeGreaterThanOrEqual(3)
    expect(passSummary.serverFence.watermark).toBeGreaterThanOrEqual(10)

    const lagGenRig = createMockRig({
      fenceStateOverride: ({ watermark }) => ({ id: 'active', gen: 1, watermark })
    })
    await expect(
      runChaos(
        { nodes: 3, rounds: 10, seed: 7, project: 'anydb_chaos_fence_lag_gen' },
        { exec: lagGenRig.exec, clientFactory: lagGenRig.clientFactory }
      )
    ).rejects.toThrow(/server fence generation 1 lagged/)
    expect(existsSync(lagGenRig.getTempDir())).toBe(false)

    const lagWmRig = createMockRig({
      fenceStateOverride: ({ gen }) => ({ id: 'active', gen, watermark: 0 })
    })
    await expect(
      runChaos(
        { nodes: 3, rounds: 10, seed: 7, project: 'anydb_chaos_fence_lag_wm' },
        { exec: lagWmRig.exec, clientFactory: lagWmRig.clientFactory }
      )
    ).rejects.toThrow(/server watermark 0 lagged/)
    expect(existsSync(lagWmRig.getTempDir())).toBe(false)
  })

  test('runs 4-node topology without starting anydb-5 and injects faults cleanly', async () => {
    const rig = createMockRig()
    let inspectedOverride = ''
    const wrappedFactory = (ctx) => {
      expect(ctx.workspace.serviceNames).toEqual(['anydb-1', 'anydb-2', 'anydb-3', 'anydb-4'])
      expect(existsSync(join(ctx.workspace.confDir, 'node4', 'node.nt'))).toBe(true)
      expect(existsSync(join(ctx.workspace.confDir, 'node5'))).toBe(false)
      inspectedOverride = readFileSync(ctx.workspace.overridePath, 'utf8')
      return rig.clientFactory(ctx)
    }

    const res = await runChaos(
      { nodes: 4, rounds: 10, seed: 44, project: 'anydb_chaos_4n' },
      { exec: rig.exec, clientFactory: wrappedFactory }
    )

    expect(res.ok).toBe(true)
    expect(res.nodes).toBe(4)
    expect(inspectedOverride).toContain('anydb-4:')
    expect(inspectedOverride).not.toContain('anydb-5:')
    expect(res.executedFaults.map((f) => f.kind)).toEqual([
      'pause',
      'kill',
      'network_disconnect',
      'compact_restart'
    ])

    const cmds = rig.calls.map((c) => c.cmd.join(' '))
    expect(cmds[0]).toContain(
      '--profile five up -d --wait anydb-1 anydb-2 anydb-3 anydb-4 compact-1'
    )
    expect(cmds[0]).not.toContain('anydb-5')
    expect(cmds.some((c) => c.includes('pause anydb-4'))).toBe(true)
    expect(cmds[cmds.length - 1]).toContain('down -v --remove-orphans')
    expect(existsSync(rig.getTempDir())).toBe(false)
  })

  test('supports --no-faults baseline mode and --baseline-rounds comparison group', async () => {
    const noFaultRig = createMockRig()
    const noFaultRes = await runChaos(
      { nodes: 3, rounds: 8, noFaults: true, seed: 21, project: 'anydb_chaos_nofault' },
      { exec: noFaultRig.exec, clientFactory: noFaultRig.clientFactory }
    )
    expect(noFaultRes.ok).toBe(true)
    expect(noFaultRes.noFaults).toBe(true)
    expect(noFaultRes.comparisonGroup).toBe('baseline')
    expect(noFaultRes.faultRounds).toBe(0)
    expect(noFaultRes.baselineRounds).toBe(8)
    expect(noFaultRes.executedFaults).toEqual([])
    expect(noFaultRes.baseline).not.toBeNull()
    expect(noFaultRes.baseline.rounds).toBe(8)
    expect(noFaultRes.baseline.faultsInjected).toBe(0)
    expect(noFaultRes.baseline.metrics.acked_ops).toBe(8)
    expect(noFaultRes.serverFence.gen).toBe(1)
    expect(noFaultRes.serverFence.watermark).toBe(8)
    const noFaultCmds = noFaultRig.calls.map((c) => c.cmd.join(' '))
    expect(noFaultCmds.some((c) => c.includes('kill') || c.includes('pause'))).toBe(false)

    const cmpRig = createMockRig()
    const cmpRes = await runChaos(
      {
        nodes: 3,
        rounds: 10,
        baselineRounds: 6,
        seed: 22,
        project: 'anydb_chaos_cmp'
      },
      { exec: cmpRig.exec, clientFactory: cmpRig.clientFactory }
    )
    expect(cmpRes.ok).toBe(true)
    expect(cmpRes.noFaults).toBe(false)
    expect(cmpRes.comparisonGroup).toBe('faults_with_baseline')
    expect(cmpRes.faultRounds).toBe(10)
    expect(cmpRes.baselineRounds).toBe(6)
    expect(cmpRes.executedFaults).toHaveLength(4)
    expect(cmpRes.baseline.rounds).toBe(6)
    expect(cmpRes.baseline.faultsInjected).toBe(0)
    expect(cmpRes.baseline.metrics.acked_ops).toBe(6)
    expect(cmpRes.baseline.comparison.throughputRatio).toBeGreaterThan(0)
    expect(cmpRes.baseline.comparison.p50Ratio).toBeGreaterThan(0)
    expect(cmpRes.serverFence.watermark).toBeGreaterThanOrEqual(16)
  })

  test('reports real monotonic non-constant latency percentiles and throughput', async () => {
    const rig = createMockRig()
    const delayedFactory = (ctx) => {
      const base = rig.clientFactory(ctx)
      let writeIdx = 0
      return {
        ...base,
        async write(args) {
          writeIdx += 1
          if (!args.expectFenced) {
            const delayMs = (writeIdx % 3) + 1
            await new Promise((resolve) => setTimeout(resolve, delayMs))
          }
          return base.write(args)
        }
      }
    }

    const res = await runChaos(
      { nodes: 3, rounds: 12, noFaults: true, seed: 31, project: 'anydb_chaos_latency' },
      { exec: rig.exec, clientFactory: delayedFactory }
    )

    const metrics = res.verification.metrics
    expect(metrics.acked_ops).toBe(12)
    expect(metrics.throughput_ops_sec).toBeGreaterThan(0)
    expect(metrics.latency_ns.count).toBe(12)
    expect(metrics.latency_ns.min).toBeGreaterThanOrEqual(800_000)
    expect(metrics.latency_ns.max).toBeGreaterThan(metrics.latency_ns.min)
    expect(metrics.latency_ns.p99).toBeGreaterThanOrEqual(metrics.latency_ns.p95)
    expect(metrics.latency_ns.p95).toBeGreaterThanOrEqual(metrics.latency_ns.p50)
    expect(metrics.latency_ns.p50).toBeGreaterThanOrEqual(metrics.latency_ns.min)
    expect(metrics.latency_ns.p50).not.toBe(50_000)
  })

  test('Dockerfile.chaos builds anydb_compact from app/Cargo.toml into /src/target', () => {
    const dockerfile = readFileSync(join(import.meta.dir, 'Dockerfile.chaos'), 'utf8')
    expect(dockerfile).toContain(
      '--manifest-path app/Cargo.toml --target-dir /src/target --locked -Z build-std=std,panic_abort --release -p anydb_compact'
    )
    expect(dockerfile).toContain(
      'cp /src/target/"$target"/release/anydb-compactd /out/anydb-compactd'
    )
    expect(dockerfile).not.toContain('compact/Cargo.toml')
    expect(dockerfile).not.toContain('/src/target/compact')
  })

  test('runChaos checks readFenceState across all healthy nodes and syncs higher server generation', async () => {
    const lagNode2Rig = createMockRig()
    const lagNode2Factory = (ctx) => {
      const base = lagNode2Rig.clientFactory(ctx)
      return {
        ...base,
        async readFenceState({ node }) {
          const st = await base.readFenceState({ node })
          return node === 'anydb-2' ? { ...st, gen: 1 } : st
        }
      }
    }
    await expect(
      runChaos(
        { nodes: 3, rounds: 10, seed: 7, project: 'anydb_chaos_lag_n2' },
        { exec: lagNode2Rig.exec, clientFactory: lagNode2Factory }
      )
    ).rejects.toThrow(/server fence generation 1 lagged behind generation \d+ on anydb-2/)

    const advRig = createMockRig()
    const seenGens = []
    const advFactory = (ctx) => {
      const base = advRig.clientFactory(ctx)
      let serverGen = 1
      return {
        ...base,
        async advanceGeneration(generation) {
          serverGen = Math.max(serverGen, generation + 5)
          return { generation: serverGen, watermark: 0 }
        },
        async write(args) {
          if (args.generation < serverGen) {
            return { ok: false, fenced: true, reason: 'fenced_stale_generation' }
          }
          if (!args.expectFenced) seenGens.push(args.generation)
          return base.write(args)
        },
        async readFenceState({ node }) {
          const st = await base.readFenceState({ node })
          return { ...st, gen: serverGen }
        }
      }
    }
    const res = await runChaos(
      { nodes: 3, rounds: 10, seed: 7, project: 'anydb_chaos_sync_gen' },
      { exec: advRig.exec, clientFactory: advFactory }
    )
    expect(res.ok).toBe(true)
    expect(Math.max(...seenGens)).toBeGreaterThanOrEqual(13)
  })

  test('container probe client enforces server ackPosition and row-level gen guard on put/delete', async () => {
    const kvRows = new Map()
    const fenceRow = { gen: 2, watermark: 14 }
    let invalidRowGenOverride = null
    const client = createContainerProbeClient({
      exec: async () => ({ code: 0, stdout: '127.0.0.1:35431', stderr: '' }),
      composeBase: ['docker', 'compose', '-p', 'row_guard_probe'],
      env: {},
      pgQueryImpl: async ({ sql }) => {
        const trimmed = sql.trim()
        if (trimmed === 'BEGIN' || trimmed === 'COMMIT' || trimmed === 'ROLLBACK') {
          return { columns: [], rows: [], tag: trimmed }
        }
        if (trimmed.startsWith('CREATE TABLE IF NOT EXISTS')) {
          return { columns: [], rows: [], tag: 'CREATE TABLE' }
        }
        if (trimmed.includes('INSERT INTO chaos_fence_') && trimmed.includes('DO NOTHING')) {
          return { columns: [], rows: [], tag: 'INSERT 0 0' }
        }
        if (trimmed.includes('SELECT gen, watermark FROM chaos_fence_')) {
          return {
            columns: ['gen', 'watermark'],
            rows: [[String(fenceRow.gen), String(fenceRow.watermark)]],
            tag: 'SELECT 1'
          }
        }
        if (trimmed.includes('UPDATE chaos_fence_') && trimmed.includes('RETURNING watermark')) {
          const m = /SET watermark = (\d+)/.exec(trimmed)
          fenceRow.watermark = Number(m[1])
          return { columns: ['watermark'], rows: [[String(fenceRow.watermark)]], tag: 'UPDATE 1' }
        }
        if (trimmed.includes('INSERT INTO chaos_ledger_')) {
          const m = /VALUES \('([^']*)', '([^']*)', (\d+)\)/.exec(trimmed)
          const [, k, v, genStr] = m
          const g = Number(genStr)
          const cur = kvRows.get(k)
          if (trimmed.includes('ON CONFLICT (k) DO NOTHING')) {
            if (cur) {
              return { columns: ['k'], rows: [], tag: 'INSERT 0 0' }
            }
            kvRows.set(k, { v, gen: g })
            return { columns: ['k'], rows: [[k]], tag: 'INSERT 0 1' }
          }
          if (cur && cur.gen > g) {
            return { columns: ['k'], rows: [], tag: 'INSERT 0 0' }
          }
          kvRows.set(k, { v, gen: g })
          return { columns: ['k'], rows: [[k]], tag: 'INSERT 0 1' }
        }
        if (trimmed.includes('UPDATE chaos_ledger_')) {
          const m =
            /SET v = '([^']*)',\s*gen = (\d+) WHERE k = '([^']*)' AND v = '([^']*)'(?:\s+AND gen <= (\d+))?/.exec(
              trimmed
            )
          const [, v, genStr, k, e, maxGenStr] = m
          const g = Number(genStr)
          const maxGen = maxGenStr !== undefined ? Number(maxGenStr) : null
          const cur = kvRows.get(k)
          if (!cur || cur.v !== e || (maxGen !== null && cur.gen > maxGen)) {
            return { columns: ['k'], rows: [], tag: 'UPDATE 0' }
          }
          kvRows.set(k, { v, gen: g })
          return { columns: ['k'], rows: [[k]], tag: 'UPDATE 1' }
        }
        if (trimmed.includes('DELETE FROM chaos_ledger_')) {
          const m = /WHERE k = '([^']*)'(?:\s+AND gen <= (\d+))?/.exec(trimmed)
          const cur = kvRows.get(m[1])
          if (cur && m[2] !== undefined && cur.gen > Number(m[2])) {
            return { columns: ['k'], rows: [], tag: 'DELETE 0' }
          }
          const existed = kvRows.delete(m[1])
          return {
            columns: ['k'],
            rows: existed ? [[m[1]]] : [],
            tag: existed ? 'DELETE 1' : 'DELETE 0'
          }
        }
        if (trimmed.includes('SELECT gen FROM chaos_ledger_')) {
          const m = /WHERE k = '([^']*)'/.exec(trimmed)
          if (invalidRowGenOverride !== null) {
            return { columns: ['gen'], rows: [[invalidRowGenOverride]], tag: 'SELECT 1' }
          }
          const cur = kvRows.get(m[1])
          return {
            columns: ['gen'],
            rows: cur ? [[String(cur.gen)]] : [],
            tag: cur ? 'SELECT 1' : 'SELECT 0'
          }
        }
        throw new Error(`unhandled SQL: ${trimmed}`)
      }
    })

    // Server watermark (14 -> 15) must be echoed in both commitWatermark and ackPosition,
    // even when client seq=1 is smaller.
    const ack = await client.write({
      node: 'anydb-1',
      op: 'put',
      key: Buffer.from('k-wm-ahead'),
      value: Buffer.from('v-ahead'),
      generation: 2,
      seq: 1
    })
    expect(ack).toEqual({ ok: true, generation: 2, commitWatermark: 15, ackPosition: 15 })
    expect(fenceRow.watermark).toBe(15)

    // Higher-gen row cannot be overwritten or deleted by an older generation.
    const guardHex = keyToHex(Buffer.from('k-row-guard'))
    const newerHex = keyToHex(Buffer.from('newer-val'))
    kvRows.set(guardHex, { v: newerHex, gen: 5 })

    const fencedPut = await client.write({
      node: 'anydb-1',
      op: 'put',
      key: Buffer.from('k-row-guard'),
      value: Buffer.from('stale-put'),
      generation: 2,
      seq: 16
    })
    expect(fencedPut).toEqual({ ok: false, fenced: true, reason: 'fenced_stale_generation' })
    expect(kvRows.get(guardHex)).toEqual({ v: newerHex, gen: 5 })
    expect(fenceRow.watermark).toBe(15)

    const fencedCas = await client.write({
      node: 'anydb-1',
      op: 'cas',
      key: Buffer.from('k-row-guard'),
      value: Buffer.from('stale-cas'),
      expected: Buffer.from('newer-val'),
      hasExpected: true,
      generation: 2,
      seq: 16
    })
    expect(fencedCas).toEqual({ ok: false, fenced: true, reason: 'fenced_stale_generation' })
    expect(kvRows.get(guardHex)).toEqual({ v: newerHex, gen: 5 })
    expect(fenceRow.watermark).toBe(15)

    const fencedCasAbsentExpected = await client.write({
      node: 'anydb-1',
      op: 'cas',
      key: Buffer.from('k-row-guard'),
      value: Buffer.from('stale-cas-absent'),
      expected: null,
      hasExpected: false,
      generation: 2,
      seq: 16
    })
    expect(fencedCasAbsentExpected).toEqual({
      ok: false,
      fenced: true,
      reason: 'fenced_stale_generation'
    })
    expect(kvRows.get(guardHex)).toEqual({ v: newerHex, gen: 5 })
    expect(fenceRow.watermark).toBe(15)

    kvRows.set(keyToHex(Buffer.from('k-same-gen')), {
      v: keyToHex(Buffer.from('existing')),
      gen: 2
    })
    const casMismatchAbsentExpected = await client.write({
      node: 'anydb-1',
      op: 'cas',
      key: Buffer.from('k-same-gen'),
      value: Buffer.from('should-not-insert'),
      expected: null,
      hasExpected: false,
      generation: 2,
      seq: 16
    })
    expect(casMismatchAbsentExpected).toEqual({ ok: false, fenced: false, reason: 'cas_mismatch' })

    const fencedDel = await client.write({
      node: 'anydb-1',
      op: 'delete',
      key: Buffer.from('k-row-guard'),
      generation: 2,
      seq: 17
    })
    expect(fencedDel).toEqual({ ok: false, fenced: true, reason: 'fenced_stale_generation' })
    expect(kvRows.get(guardHex)).toEqual({ v: newerHex, gen: 5 })
    expect(fenceRow.watermark).toBe(15)

    // Delete on an absent key advances watermark normally without false fencing.
    const absentDel = await client.write({
      node: 'anydb-1',
      op: 'delete',
      key: Buffer.from('k-absent'),
      generation: 2,
      seq: 18
    })
    expect(absentDel).toEqual({ ok: true, generation: 2, commitWatermark: 18, ackPosition: 18 })
    expect(fenceRow.watermark).toBe(18)

    // Invalid row gen returned during delete check must fail closed.
    invalidRowGenOverride = '   '
    await expect(
      client.write({
        node: 'anydb-1',
        op: 'delete',
        key: Buffer.from('k-row-guard'),
        generation: 2,
        seq: 19
      })
    ).rejects.toThrow(/invalid server row generation on anydb-1/)
    invalidRowGenOverride = null
  })

  test('runChaos fails closed when client.write omits server generation, commitWatermark, or ackPosition', async () => {
    for (const missingField of ['generation', 'commitWatermark', 'ackPosition']) {
      const rig = createMockRig()
      const factory = (ctx) => {
        const base = rig.clientFactory(ctx)
        return {
          ...base,
          async write(args) {
            const res = await base.write(args)
            if (res.ok) {
              const copy = { ...res }
              delete copy[missingField]
              return copy
            }
            return res
          }
        }
      }
      await expect(
        runChaos(
          {
            nodes: 3,
            rounds: 4,
            noFaults: true,
            seed: 41,
            project: `anydb_chaos_no_${missingField}`
          },
          { exec: rig.exec, clientFactory: factory }
        )
      ).rejects.toThrow(`client.write ack missing finite ${missingField}`)
      expect(existsSync(rig.getTempDir())).toBe(false)
    }
  })

  test('runWorkloadPhase only classifies isTransportError as ambiguous and rethrows PG/contract errors directly', async () => {
    const contractRig = createMockRig()
    const contractFactory = (ctx) => {
      const base = contractRig.clientFactory(ctx)
      return {
        ...base,
        async write() {
          throw new Error('pg error [42000] missing server fence row on anydb-1')
        }
      }
    }
    await expect(
      runChaos(
        {
          nodes: 3,
          rounds: 3,
          noFaults: true,
          seed: 43,
          project: 'anydb_chaos_contract_throw'
        },
        { exec: contractRig.exec, clientFactory: contractFactory }
      )
    ).rejects.toThrow('pg error [42000] missing server fence row on anydb-1')
    expect(existsSync(contractRig.getTempDir())).toBe(false)

    const transportRig = createMockRig()
    let injectedTransportErr = false
    const transportFactory = (ctx) => {
      const base = transportRig.clientFactory(ctx)
      return {
        ...base,
        async write(args) {
          if (!injectedTransportErr) {
            injectedTransportErr = true
            const err = new Error('socket closed mid-write')
            err.isTransportError = true
            throw err
          }
          return base.write(args)
        }
      }
    }
    const res = await runChaos(
      {
        nodes: 3,
        rounds: 4,
        noFaults: true,
        seed: 47,
        project: 'anydb_chaos_transport_ambiguous'
      },
      { exec: transportRig.exec, clientFactory: transportFactory }
    )
    expect(res.ok).toBe(true)
    expect(res.verification.metrics.ambiguous_ops).toBe(1)
    expect(existsSync(transportRig.getTempDir())).toBe(false)
  })

  test('container probe client rejects legacy AK1 keys and fails closed on invalid s3_key_new responses', async () => {
    const anydbHeaders = { 'x-amz-request-id': 'req-0001-0000000000000001' }
    const s3Fetch = async () => new Response('', { status: 200, headers: anydbHeaders })
    const ak1Key = 'AK000000000000000100000005AABBCCDD'

    const ak1ExplicitClient = createContainerProbeClient({
      exec: async () => ({ code: 0, stdout: '127.0.0.1:39011', stderr: '' }),
      composeBase: ['docker', 'compose', '-p', 'ak1_explicit'],
      env: {},
      s3Port: 9010,
      s3AccessKey: ak1Key,
      s3SecretKey: 'secret',
      fetchImpl: s3Fetch
    })
    await expect(
      ak1ExplicitClient.putObject({ node: 'anydb-1', id: 'obj-ak1', payload: Buffer.from('x') })
    ).rejects.toThrow(/legacy AK1 S3 access key is unsupported/)

    const ak1DsnClient = createContainerProbeClient({
      exec: async () => ({ code: 0, stdout: '127.0.0.1:39011', stderr: '' }),
      composeBase: ['docker', 'compose', '-p', 'ak1_dsn'],
      env: {},
      s3Dsn: `s3://${ak1Key}:secret@127.0.0.1:39011`,
      fetchImpl: s3Fetch
    })
    await expect(ak1DsnClient.readObject({ node: 'anydb-1', id: 'obj-ak1' })).rejects.toThrow(
      /legacy AK1 S3 access key is unsupported/
    )

    for (const [label, rows] of [
      ['empty response', []],
      ['invalid JSON', [['not-json']]],
      ['ok false', [[JSON.stringify({ ok: false, access_key: TEST_AK2_KEY })]]],
      ['AK1 from SQL', [[JSON.stringify({ ok: true, access_key: ak1Key })]]],
      ['malformed AK2', [[JSON.stringify({ ok: true, access_key: 'AK2' + 'SHORT' })]]]
    ]) {
      const badSqlClient = createContainerProbeClient({
        exec: async () => ({ code: 0, stdout: '127.0.0.1:39011', stderr: '' }),
        composeBase: ['docker', 'compose', '-p', `bad_sql_${label.replace(/\W+/g, '_')}`],
        env: {},
        s3Port: 9010,
        fetchImpl: s3Fetch,
        pgQueryImpl: async () => ({ columns: ['s3_key_new'], rows, tag: 'SELECT 1' })
      })
      await expect(
        badSqlClient.putObject({ node: 'anydb-1', id: 'obj-bad', payload: Buffer.from('x') })
      ).rejects.toThrow()
    }

    // Secret containing single quotes is safely escaped in SQL.
    let capturedSql = ''
    const quoteSecretClient = createContainerProbeClient({
      exec: async () => ({ code: 0, stdout: '127.0.0.1:39011', stderr: '' }),
      composeBase: ['docker', 'compose', '-p', 'quote_secret'],
      env: {},
      s3Port: 9010,
      s3SecretKey: "s3'secret",
      fetchImpl: s3Fetch,
      pgQueryImpl: async ({ sql }) => {
        capturedSql = sql
        return {
          columns: ['s3_key_new'],
          rows: [[JSON.stringify({ ok: true, access_key: TEST_AK2_KEY })]],
          tag: 'SELECT 1'
        }
      }
    })
    await quoteSecretClient.putObject({
      node: 'anydb-1',
      id: 'obj-quote',
      payload: Buffer.from('ok')
    })
    expect(capturedSql).toBe("SELECT anydb.s3_key_new(1::bigint, 's3''secret')::text")
  })

  test('container probe client marks pgConnect connection failures as isTransportError', async () => {
    const client = createContainerProbeClient({
      exec: async () => ({ code: 0, stdout: '127.0.0.1:35431', stderr: '' }),
      composeBase: ['docker', 'compose', '-p', 'connect_err_probe'],
      env: {},
      pgConnectImpl: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:35431')
      }
    })
    await expect(
      client.write({
        node: 'anydb-1',
        op: 'put',
        key: Buffer.from('k-conn-err'),
        value: Buffer.from('v'),
        generation: 1,
        seq: 1
      })
    ).rejects.toMatchObject({
      message: 'connect ECONNREFUSED 127.0.0.1:35431',
      isTransportError: true
    })
    await client.close()
  })
})
