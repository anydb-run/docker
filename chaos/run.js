#!/usr/bin/env bun
// Isolated multi-process container chaos runner for P05 (multi-node chaos)
// and UL1_05 (continuous write handoff & rejoin verification).

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  WriteLedger,
  keyToHex,
  namespaceCreate,
  scopedKey,
  sha256Hex
} from '../../compat/cluster/ledger.js'
import {
  createClusterTopology,
  renderNt
} from '../../compat/cluster/topology.js'
import { assertClusterRun } from '../../compat/cluster/verifier.js'

const CHAOS_DIR = dirname(fileURLToPath(import.meta.url))
export const COMPOSE_PATH = resolve(CHAOS_DIR, 'compose.yaml')
export const ALL_PROFILE_ARGS = ['--profile', 'five', '--profile', 'ha-compact']
const PROTECTED_PREFIX_LI = ['/etc/anydb', '/opt', '/var/lib/anydb', '/dev/anydb']
const PROJECT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const SCENARIO_SET = new Set(['default', 'if275'])
const IF275_CEILING_ERR_RE = /unconfirmed read ceiling|read protection failed/i
const KEY_POOL_SIZE = 16

export const usageText = () =>
  [
    'Usage: bun docker/chaos/run.js [options]',
    '',
    'Options:',
    '  --nodes <3|5>             Number of anydbd containers (default: 3)',
    '  --rounds <n>              Number of write/fault rounds (default: 100)',
    '  --scenario <name>         Scenario preset: default or if275 (default: default)',
    '  --worker-cores <n>        Override worker_core_cnt per node (if275 default: 2)',
    '  --shards <n>              Override consensus shard_count (if275 default: 16)',
    '  --ha-compact              Enable second compactor container compact-2',
    '  --keep-on-fail            Preserve compose stack and temp conf-dir on failure',
    '  --seed <n>                Deterministic PRNG seed',
    '  --project <name>          Explicit compose project name',
    '  -h, --help                Show this help message'
  ].join('\n')

const takeFlagValue = (argv, idx, flag) => {
  const cur = argv[idx]
  const eq = cur.indexOf('=')
  if (eq >= 0) return [cur.slice(eq + 1), idx]
  const next = argv[idx + 1]
  if (next === undefined || next.startsWith('-')) {
    throw new Error(`missing value for ${flag}`)
  }
  return [next, idx + 1]
}

// Parses CLI flags into validated chaos runner options.
export const parseArgs = (argv = process.argv.slice(2)) => {
  const opts = {
    nodes: 3,
    rounds: 100,
    haCompact: false,
    keepOnFail: false,
    help: false,
    seed: null,
    project: null
  }

  for (let idx = 0; idx < argv.length; idx += 1) {
    const arg = argv[idx]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--ha-compact') {
      opts.haCompact = true
    } else if (arg === '--keep-on-fail') {
      opts.keepOnFail = true
    } else if (arg === '--nodes' || arg.startsWith('--nodes=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--nodes')
      idx = nextIdx
      const parsed = Number(raw)
      if (!Number.isInteger(parsed) || (parsed !== 3 && parsed !== 5)) {
        throw new Error(`--nodes must be 3 or 5, got ${JSON.stringify(raw)}`)
      }
      opts.nodes = parsed
    } else if (arg === '--rounds' || arg.startsWith('--rounds=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--rounds')
      idx = nextIdx
      const parsed = Number(raw)
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--rounds must be a positive integer, got ${JSON.stringify(raw)}`)
      }
      opts.rounds = parsed
    } else if (arg === '--seed' || arg.startsWith('--seed=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--seed')
      idx = nextIdx
      const parsed = Number(raw)
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`--seed must be a non-negative integer, got ${JSON.stringify(raw)}`)
      }
      opts.seed = parsed >>> 0
    } else if (arg === '--scenario' || arg.startsWith('--scenario=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--scenario')
      idx = nextIdx
      if (!SCENARIO_SET.has(raw)) {
        throw new Error(`--scenario must be default or if275, got ${JSON.stringify(raw)}`)
      }
      opts.scenario = raw
    } else if (arg === '--worker-cores' || arg.startsWith('--worker-cores=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--worker-cores')
      idx = nextIdx
      const parsed = Number(raw)
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--worker-cores must be a positive integer, got ${JSON.stringify(raw)}`)
      }
      opts.workerCores = parsed
    } else if (arg === '--shards' || arg.startsWith('--shards=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--shards')
      idx = nextIdx
      const parsed = Number(raw)
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--shards must be a positive integer, got ${JSON.stringify(raw)}`)
      }
      opts.shards = parsed
    } else if (arg === '--project' || arg.startsWith('--project=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--project')
      idx = nextIdx
      if (!PROJECT_NAME_RE.test(raw)) {
        throw new Error(`invalid --project name: ${JSON.stringify(raw)}`)
      }
      opts.project = raw
    } else {
      throw new Error(`unknown argument: ${JSON.stringify(arg)}`)
    }
  }

  return opts
}

// Returns compose --profile flags required for the requested topology.
export const profileArgsForOptions = ({ nodes, haCompact }) => {
  const args = []
  if (nodes === 5) args.push('--profile', 'five')
  if (haCompact) args.push('--profile', 'ha-compact')
  return args
}

const mulberry32 = (seed) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const assertSafeHostDir = (dirPath) => {
  const abs = resolve(dirPath)
  for (const prefix of PROTECTED_PREFIX_LI) {
    if (abs === prefix || abs.startsWith(`${prefix}/`)) {
      throw new Error(`refusing protected host directory: ${abs}`)
    }
  }
  return abs
}

const buildContainerNodeConfig = (nodeId, cluster) => {
  const nodeNt = {
    node_id: nodeId,
    worker_core_cnt: cluster.workerCoreCnt,
    data_dir: '/var/lib/anydb',
    keyspace_prefix: cluster.keyspacePrefix,
    admin_listen: '0.0.0.0:9187',
    peer_listen: `anydb-${nodeId}:9000`,
    shutdown_grace_ms: cluster.shutdownGraceMs,
    kv_enabled: true,
    consensus_enabled: true,
    kv_peer_li: cluster.kvPeerLi,
    obj_peer_li: cluster.objPeerLi,
    consensus: {
      cluster_id: cluster.clusterId,
      seed_li: cluster.seedLi,
      witness_li: cluster.witnessLi,
      consensus_peer_li: cluster.witnessLi,
      shard_count: cluster.shardCount,
      lease_ttl_ms: cluster.leaseTtlMs,
      heartbeat_ms: cluster.heartbeatMs
    }
  }
  const pgNt = {
    enabled: true,
    plain_listen: '0.0.0.0:5432'
  }
  const objNt = {
    enabled: true,
    nvme_li: [{ path: '/var/lib/anydb/nvme-0' }],
    pool_li: [
      {
        name: 'default',
        ec: cluster.ecSpec,
        stripe_byte: 65_536,
        weight: 100,
        tier: 'standard'
      }
    ],
    obj_peer_li: cluster.objPeerLi
  }
  const compactNt = {
    enabled: false,
    work_dir: '/var/lib/anydb/compact-work',
    poll_ms: 200,
    heartbeat_ms: 500,
    lease_timeout_ms: 2_000,
    gc_grace_ms: 1_000,
    max_job_cnt: 2,
    bottommost_level: 6
  }
  return {
    'node.nt': `${renderNt(nodeNt)}\n`,
    'pg.nt': `${renderNt(pgNt)}\n`,
    'obj.nt': `${renderNt(objNt)}\n`,
    'compact.nt': `${renderNt(compactNt)}\n`
  }
}

const buildContainerCompactorConfig = (nodeId, cluster) => {
  const nodeNt = {
    node_id: nodeId,
    worker_core_cnt: 1,
    data_dir: '/var/lib/anydb-compact',
    keyspace_prefix: cluster.keyspacePrefix,
    admin_listen: '0.0.0.0:9187',
    peer_listen: '0.0.0.0:9000',
    shutdown_grace_ms: cluster.shutdownGraceMs,
    consensus: {
      cluster_id: cluster.clusterId,
      seed_li: cluster.objPeerLi
    }
  }
  const compactNt = {
    enabled: true,
    work_dir: '/var/lib/anydb-compact/work',
    poll_ms: 200,
    heartbeat_ms: 500,
    lease_timeout_ms: 2_000,
    gc_grace_ms: 1_000,
    max_job_cnt: 2,
    bottommost_level: 6
  }
  return {
    'node.nt': `${renderNt(nodeNt)}\n`,
    'compact.nt': `${renderNt(compactNt)}\n`
  }
}

const buildComposeOverrideYaml = ({ project, nodes, haCompact, confDir }) => {
  const svcLines = []
  const appendService = (svc, role) => {
    svcLines.push(
      `  ${svc}:`,
      '    labels:',
      `      anydb.chaos.project: "${project}"`,
      `      anydb.chaos.role: "${role}"`,
      '    environment:',
      `      CHAOS_PROJECT: "${project}"`,
      `      CHAOS_CONF_DIR: "${confDir}"`
    )
  }
  for (let idx = 1; idx <= nodes; idx += 1) {
    appendService(`anydb-${idx}`, 'anydbd')
  }
  appendService('compact-1', 'anydb-compactd')
  if (haCompact) appendService('compact-2', 'anydb-compactd')
  return ['services:', ...svcLines, ''].join('\n')
}

// Generates an isolated temporary workspace with container-ready --conf-dir
// files and a compose override YAML without modifying host directories.
export const createChaosWorkspace = ({
  nodes = 3,
  haCompact = false,
  project = null,
  baseDir = null,
  workerCoreCnt = 1,
  shardCount = 4
} = {}) => {
  const tempDir =
    baseDir === null
      ? mkdtempSync(join(tmpdir(), 'anydb-chaos-'))
      : assertSafeHostDir(baseDir)
  mkdirSync(tempDir, { recursive: true })

  const projId =
    project ??
    `anydb_chaos_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const compactorCnt = haCompact ? 2 : 1
  const topo = createClusterTopology({
    baseDir: join(tempDir, 'topo-meta'),
    nodeCount: nodes,
    compactorCount: compactorCnt,
    writeFiles: false
  })

  const confDir = assertSafeHostDir(join(tempDir, 'conf'))
  const serviceNames = []
  for (let idx = 1; idx <= nodes; idx += 1) serviceNames.push(`anydb-${idx}`)
  const compactorNames = haCompact ? ['compact-1', 'compact-2'] : ['compact-1']

  const clusterMeta = {
    clusterId: topo.clusterId,
    workerCoreCnt,
    shardCount,
    ecSpec: '1+0',
    keyspacePrefix: topo.keyspacePrefix,
    leaseTtlMs: 2_000,
    heartbeatMs: 300,
    shutdownGraceMs: 5_000,
    seedLi: serviceNames.map((svc) => `${svc}:9000`),
    kvPeerLi: serviceNames.map((svc) => `${svc}:9000`),
    objPeerLi: serviceNames.map((svc) => `${svc}:9001`),
    witnessLi: serviceNames.map((svc, idx) => `${idx + 1}@${svc}:9002`)
  }

  for (let idx = 1; idx <= nodes; idx += 1) {
    const dir = assertSafeHostDir(join(confDir, `node${idx}`))
    mkdirSync(dir, { recursive: true })
    const files = buildContainerNodeConfig(idx, clusterMeta)
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content, 'utf8')
    }
  }

  for (let idx = 1; idx <= compactorCnt; idx += 1) {
    const dir = assertSafeHostDir(join(confDir, `compact${idx}`))
    mkdirSync(dir, { recursive: true })
    const files = buildContainerCompactorConfig(100 + idx, clusterMeta)
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content, 'utf8')
    }
  }

  const overridePath = join(tempDir, 'compose.override.yaml')
  writeFileSync(
    overridePath,
    buildComposeOverrideYaml({ project: projId, nodes, haCompact, confDir }),
    'utf8'
  )

  return {
    tempDir,
    confDir,
    overridePath,
    project: projId,
    networkName: `${projId}_chaos-net`,
    serviceNames,
    compactorNames,
    clusterId: topo.clusterId,
    keyspacePrefix: topo.keyspacePrefix,
    faultAnalysis: topo.faultAnalysis
  }
}

export const defaultExecRunner = async (cmd, { cwd = CHAOS_DIR, env = {}, check = true } = {}) => {
  const proc = Bun.spawnSync(cmd, {
    cwd,
    env: { ...process.env, ...env },
    stdin: 'ignore'
  })
  const stdout = proc.stdout.toString().trim()
  const stderr = proc.stderr.toString().trim()
  const result = { code: proc.exitCode, stdout, stderr }
  if (check && proc.exitCode !== 0) {
    throw new Error(
      `command failed (${proc.exitCode}): ${cmd.join(' ')}${stderr ? ` | ${stderr}` : ''}`
    )
  }
  return result
}

const createContainerProbeClient = ({ exec, composeBase, env }) => {
  const runCli = async (service, subArgs) => {
    const res = await exec(
      [...composeBase, 'exec', '-T', service, '/usr/local/bin/anydb', ...subArgs],
      { env }
    )
    return res.stdout ? JSON.parse(res.stdout) : {}
  }

  return {
    async waitReady(services) {
      for (const svc of services) {
        const portRes = await exec([...composeBase, 'port', svc, '9187'], { env })
        const hostPort = portRes.stdout.split('\n')[0]?.trim()
        if (!hostPort) {
          throw new Error(`missing mapped admin port 9187 for ${svc}`)
        }
        const resp = await fetch(`http://${hostPort}/healthz`)
        if (!resp.ok) {
          throw new Error(`${svc} healthz failed with HTTP ${resp.status}`)
        }
      }
    },
    write: ({ node, op, key, value, expected, hasExpected, generation, seq }) =>
      runCli(node, [
        'chaos-write',
        '--op', op,
        '--key-hex', keyToHex(key),
        '--value-hex', value ? keyToHex(value) : '',
        '--expected-hex', hasExpected && expected ? keyToHex(expected) : '',
        '--has-expected', hasExpected ? '1' : '0',
        '--generation', String(generation),
        '--seq', String(seq)
      ]),
    pointRead: ({ node, key }) =>
      runCli(node, ['chaos-get', '--key-hex', keyToHex(key)]),
    prefixScan: ({ node, prefix }) =>
      runCli(node, ['chaos-scan', '--prefix-hex', keyToHex(prefix)]),
    putObject: ({ node, id, payload }) =>
      runCli(node, ['chaos-obj-put', '--id', id, '--payload-hex', keyToHex(payload)]),
    readObject: ({ node, id }) =>
      runCli(node, ['chaos-obj-get', '--id', id]),
    sampleConsensus: ({ nodes, step, generation }) =>
      runCli(nodes[0], ['chaos-consensus', '--step', String(step), '--generation', String(generation)]),
    nodeBootInfo: ({ node }) => runCli(node, ['chaos-boot-info'])
  }
}

// Plans deterministic fault-injection hooks scaled cleanly to round count.
export const buildFaultSchedule = (rounds, { nodes, haCompact, scenario = 'default' }) => {
  if (rounds < 1) return []
  const rPause = Math.max(1, Math.min(rounds, Math.round(rounds * 0.2) || 1))
  const rKill = Math.max(Math.min(rounds, rPause + 1), Math.min(rounds, Math.round(rounds * 0.45) || 1))
  const rNet = Math.max(Math.min(rounds, rKill + 1), Math.min(rounds, Math.round(rounds * 0.7) || 1))
  const rCompact = Math.max(Math.min(rounds, rNet + 1), Math.min(rounds, Math.round(rounds * 0.85) || 1))

  const schedule = [
    { round: rPause, kind: 'pause', target: nodes === 5 ? 'anydb-4' : 'anydb-2' },
    { round: rKill, kind: 'kill', target: 'anydb-3' },
    { round: rNet, kind: 'network_disconnect', target: 'anydb-2' },
    { round: rCompact, kind: 'compact_restart', target: haCompact ? 'compact-2' : 'compact-1' }
  ]
  if (scenario === 'if275') {
    const rRestart = Math.max(Math.min(rounds, rCompact + 1), Math.min(rounds, rounds))
    schedule.push({ round: rRestart, kind: 'cluster_restart', target: 'all' })
  }
  return schedule
}

const pickEntryOp = (rng, currentVal) => {
  const roll = rng()
  if (currentVal === null) return 'put'
  if (roll < 0.55) return 'put'
  if (roll < 0.82) return 'cas'
  return 'delete'
}

const assertIf275CleanLogs = async ({ exec, composeBase, env, serviceNames }) => {
  const logRes = await exec(
    [...composeBase, 'logs', '--no-color', ...serviceNames],
    { env }
  )
  const combined = `${logRes.stdout}\n${logRes.stderr}`
  if (IF275_CEILING_ERR_RE.test(combined)) {
    throw new Error(
      'if275 read protection failure detected in container logs: unconfirmed read ceiling'
    )
  }
}

const runFaultEvent = async ({
  fault,
  composeBase,
  profiles,
  serviceNames,
  env,
  networkName,
  exec,
  client,
  healthySet,
  generationRef,
  rejoins,
  processExits,
  ledger
}) => {
  if (fault.kind === 'pause') {
    healthySet.delete(fault.target)
    await exec([...composeBase, 'pause', fault.target], { env })
    await exec([...composeBase, 'unpause', fault.target], { env })
    healthySet.add(fault.target)
    await client.waitReady([fault.target])
    return
  }

  if (fault.kind === 'kill') {
    const priorInfo = await client.nodeBootInfo({ node: fault.target })
    healthySet.delete(fault.target)
    await exec([...composeBase, 'kill', '-s', 'SIGKILL', fault.target], { env })
    processExits.push({
      nodeId: fault.target,
      role: 'anydbd',
      kind: 'killed',
      exitCode: 137,
      signal: 'SIGKILL'
    })
    generationRef.value += 1

    const fencedKey = scopedKey(ledger.namespace, `fenced-${fault.round}`)
    const fencedSeq = ledger.beginWrite({
      op: 'put',
      key: fencedKey,
      value: `stale-${fault.round}`,
      ownerId: fault.target,
      generation: generationRef.value - 1,
      targetNode: fault.target,
      expectFenced: true,
      startedAtNs: fault.round * 1_000_000 + 100
    })
    const surviving = [...healthySet][0]
    const fencedResp = await client.write({
      node: surviving,
      op: 'put',
      key: fencedKey,
      value: Buffer.from(`stale-${fault.round}`),
      expected: null,
      hasExpected: false,
      generation: generationRef.value - 1,
      seq: fencedSeq
    })
    if (fencedResp.ok) {
      ledger.commitAck(fencedSeq, {
        generation: fencedResp.generation ?? generationRef.value - 1,
        commitWatermark: fencedResp.commitWatermark ?? fencedSeq,
        finishedAtNs: fault.round * 1_000_000 + 200,
        ackPosition: fencedResp.ackPosition ?? fencedSeq
      })
    } else {
      ledger.recordAbort(fencedSeq, {
        reason: fencedResp.reason ?? 'stale_generation',
        fencedRejected: fencedResp.fenced ?? true,
        finishedAtNs: fault.round * 1_000_000 + 200
      })
    }

    await exec([...composeBase, 'up', '-d', '--wait', fault.target], { env })
    healthySet.add(fault.target)
    await client.waitReady([fault.target])
    const postInfo = await client.nodeBootInfo({ node: fault.target })
    rejoins.push({
      nodeId: fault.target,
      rejoinedNodeId: fault.target,
      priorBootId: priorInfo.bootId,
      newBootId: postInfo.bootId,
      catchupMs: postInfo.catchupMs ?? 120
    })
    return
  }

  if (fault.kind === 'network_disconnect') {
    const cidRes = await exec([...composeBase, 'ps', '-q', fault.target], {
      env,
      check: false
    })
    const containerRef = cidRes.stdout || `${env.COMPOSE_PROJECT_NAME}-${fault.target}-1`
    healthySet.delete(fault.target)
    await exec(['docker', 'network', 'disconnect', networkName, containerRef], { env })
    generationRef.value += 1
    await exec(['docker', 'network', 'connect', networkName, containerRef], { env })
    healthySet.add(fault.target)
    await client.waitReady([fault.target])
    return
  }

  if (fault.kind === 'compact_restart') {
    await exec([...composeBase, 'restart', fault.target], { env })
    processExits.push({
      nodeId: fault.target,
      role: 'anydb-compactd',
      kind: 'graceful',
      exitCode: 0,
      stderr: ''
    })
    await client.waitReady([fault.target])
    return
  }

  if (fault.kind === 'cluster_restart') {
    const priorBoots = new Map()
    for (const svc of serviceNames) {
      priorBoots.set(svc, await client.nodeBootInfo({ node: svc }))
      healthySet.delete(svc)
    }
    await exec([...composeBase, 'stop', ...serviceNames], { env })
    for (const svc of serviceNames) {
      processExits.push({
        nodeId: svc,
        role: 'anydbd',
        kind: 'graceful',
        exitCode: 0,
        stderr: ''
      })
    }
    generationRef.value += 1
    await exec(
      [...composeBase, ...profiles, 'up', '-d', '--wait', ...serviceNames],
      { env }
    )
    for (const svc of serviceNames) healthySet.add(svc)
    await client.waitReady(serviceNames)
    for (const svc of serviceNames) {
      const priorInfo = priorBoots.get(svc)
      const postInfo = await client.nodeBootInfo({ node: svc })
      rejoins.push({
        nodeId: svc,
        rejoinedNodeId: svc,
        priorBootId: priorInfo.bootId,
        newBootId: postInfo.bootId,
        catchupMs: postInfo.catchupMs ?? 120
      })
    }
  }
}

// Executes the complete isolated container chaos lifecycle with guaranteed cleanup.
export const runChaos = async (rawOptions = {}, deps = {}) => {
  const scenario = rawOptions.scenario ?? 'default'
  const isIf275 = scenario === 'if275'
  const workerCoreCnt = rawOptions.workerCores ?? (isIf275 ? 2 : 1)
  const shardCount = rawOptions.shards ?? (isIf275 ? 16 : 4)
  const options = {
    nodes: rawOptions.nodes ?? 3,
    rounds: rawOptions.rounds ?? 100,
    scenario,
    workerCoreCnt,
    shardCount,
    haCompact: Boolean(rawOptions.haCompact),
    keepOnFail: Boolean(rawOptions.keepOnFail),
    seed: rawOptions.seed ?? 0x51a7c0de,
    project: rawOptions.project ?? null
  }
  const exec = deps.exec ?? defaultExecRunner
  const workspace = createChaosWorkspace({
    nodes: options.nodes,
    haCompact: options.haCompact,
    project: options.project,
    workerCoreCnt: options.workerCoreCnt,
    shardCount: options.shardCount
  })
  const profiles = profileArgsForOptions(options)
  const composeBase = [
    'docker',
    'compose',
    '-p',
    workspace.project,
    '-f',
    COMPOSE_PATH,
    '-f',
    workspace.overridePath
  ]
  const env = {
    CHAOS_CONF_DIR: workspace.confDir,
    COMPOSE_PROJECT_NAME: workspace.project
  }
  const client =
    deps.clientFactory?.({ workspace, options, exec, composeBase, env }) ??
    createContainerProbeClient({ exec, composeBase, env })

  const ledger = new WriteLedger({
    namespace: namespaceCreate(`chaos-${options.nodes}`)
  })
  const rng = mulberry32(options.seed)
  const healthySet = new Set(workspace.serviceNames)
  const generationRef = { value: 1 }
  const consensusSamples = []
  const processExits = []
  const rejoins = []
  const expectedObjects = []
  const observedObjects = []
  const executedFaults = []
  const schedule = buildFaultSchedule(options.rounds, options)
  let failed = false
  let downErr = null
  let summary = null

  try {
    await exec([...composeBase, ...profiles, 'up', '-d', '--wait'], { env })
    await client.waitReady([...workspace.serviceNames, ...workspace.compactorNames])

    for (let round = 1; round <= options.rounds; round += 1) {
      for (const fault of schedule) {
        if (fault.round !== round) continue
        await runFaultEvent({
          fault,
          composeBase,
          profiles,
          serviceNames: workspace.serviceNames,
          env,
          networkName: workspace.networkName,
          exec,
          client,
          healthySet,
          generationRef,
          rejoins,
          processExits,
          ledger
        })
        executedFaults.push(fault)
      }

      const healthyList = [...healthySet]
      const useRoundRobin = round % 2 === 1
      const targetNode = useRoundRobin
        ? healthyList[(round - 1) % healthyList.length]
        : healthyList[Math.floor(rng() * healthyList.length)]
      const keyIdx = Math.floor(rng() * KEY_POOL_SIZE)
      const key = scopedKey(ledger.namespace, `entry-${keyIdx}`)
      const currentVal = ledger.expectedValue(key)
      const op = pickEntryOp(rng, currentVal)
      const payload =
        op === 'delete'
          ? null
          : Buffer.from(`round=${round}:node=${targetNode}:gen=${generationRef.value}`)
      const hasExpected = op === 'cas'
      const startedAtNs = round * 1_000_000
      const seq = ledger.beginWrite({
        op,
        key,
        value: payload,
        expected: hasExpected ? currentVal : undefined,
        hasExpected,
        ownerId: targetNode,
        generation: generationRef.value,
        targetNode,
        startedAtNs
      })

      const writeRes = await client.write({
        node: targetNode,
        op,
        key,
        value: payload,
        expected: currentVal,
        hasExpected,
        generation: generationRef.value,
        seq
      })
      const finishedAtNs = startedAtNs + 50_000
      if (writeRes.ok) {
        ledger.commitAck(seq, {
          generation: writeRes.generation ?? generationRef.value,
          commitWatermark: writeRes.commitWatermark ?? seq,
          finishedAtNs,
          ackPosition: writeRes.ackPosition ?? seq
        })
      } else if (writeRes.ambiguous) {
        ledger.recordAmbiguous(seq, {
          reason: writeRes.reason ?? 'disconnect_before_ack',
          finishedAtNs
        })
      } else {
        ledger.recordAbort(seq, {
          reason: writeRes.reason ?? 'aborted',
          fencedRejected: Boolean(writeRes.fenced),
          finishedAtNs
        })
      }

      if (round === 1 || round % 10 === 0 || round === options.rounds) {
        const reader = healthyList[round % healthyList.length]
        const readRes = await client.pointRead({ node: reader, key })
        ledger.recordPointRead({
          key,
          present: Boolean(readRes.present),
          value: readRes.value ?? null,
          readerNode: reader,
          atNs: finishedAtNs + 10_000
        })
        const objId = `obj-${round}`
        const objPayload = Buffer.from(`object-payload-${round}-${options.seed}`)
        const putObj = await client.putObject({
          node: targetNode,
          id: objId,
          payload: objPayload
        })
        const readObj = await client.readObject({ node: reader, id: objId })
        expectedObjects.push({
          id: objId,
          sha256: putObj.sha256 ?? sha256Hex(objPayload),
          size: objPayload.length
        })
        observedObjects.push(readObj)
        const samples = await client.sampleConsensus({
          nodes: healthyList,
          step: round,
          generation: generationRef.value
        })
        consensusSamples.push(...samples)
      }
    }

    const finalPrefix = scopedKey(ledger.namespace, 'entry-')
    const scanNode = [...healthySet][0]
    const scanned = await client.prefixScan({ node: scanNode, prefix: finalPrefix })
    ledger.recordPrefixScan({
      prefix: finalPrefix,
      entries: scanned,
      readerNode: scanNode,
      atNs: (options.rounds + 1) * 1_000_000
    })

    if (isIf275) {
      await assertIf275CleanLogs({
        exec,
        composeBase,
        env,
        serviceNames: workspace.serviceNames
      })
    }

    const report = {
      ledger: ledger.snapshot(),
      consensusSamples,
      objects: {
        expected: expectedObjects,
        observed: observedObjects
      },
      processExits,
      rejoins
    }
    const verification = assertClusterRun(report)
    summary = {
      ok: true,
      project: workspace.project,
      nodes: options.nodes,
      rounds: options.rounds,
      scenario: options.scenario,
      workerCoreCnt: options.workerCoreCnt,
      shardCount: options.shardCount,
      haCompact: options.haCompact,
      executedFaults,
      verification,
      cleanupDone: true
    }
  } catch (err) {
    failed = true
    throw err
  } finally {
    const shouldKeep = failed && options.keepOnFail
    if (!shouldKeep) {
      try {
        await exec(
          [...composeBase, ...ALL_PROFILE_ARGS, 'down', '-v', '--remove-orphans'],
          { env }
        )
      } catch (err) {
        downErr = err
      } finally {
        if (existsSync(workspace.tempDir)) {
          rmSync(workspace.tempDir, { recursive: true, force: true })
        }
      }
    } else {
      console.error(
        `[chaos] kept failed stack project=${workspace.project} tempDir=${workspace.tempDir}`
      )
    }
  }

  if (downErr) {
    throw downErr
  }
  return summary
}

if (import.meta.main) {
  try {
    const opts = parseArgs(process.argv.slice(2))
    if (opts.help) {
      process.stdout.write(`${usageText()}\n`)
    } else {
      const summary = await runChaos(opts)
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    }
  } catch (err) {
    console.error(`error: ${err?.message || err}`)
    process.exit(1)
  }
}
