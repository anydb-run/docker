#!/usr/bin/env bun
// Isolated multi-process container chaos runner for P05 (multi-node chaos)
// and UL1_05 (continuous write handoff & rejoin verification).

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  WriteLedger,
  hexToBytes,
  keyToHex,
  namespaceCreate,
  scopedKey,
  sha256Hex
} from '../../compat/cluster/ledger.js'
import { createClusterTopology, renderNt } from '../../compat/cluster/topology.js'
import { assertClusterRun } from '../../compat/cluster/verifier.js'
import { pgConnect } from '../../compat/pg/sqllogictest/wire.js'
import { isAnyDbRequestId, signSigV4Headers, verifyS3Endpoint } from '../../compat/s3/config.js'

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
    '  --nodes <3|4|5>           Number of anydbd containers (default: 3)',
    '  --rounds <n>              Number of write/fault rounds (default: 100)',
    '  --no-faults               Run without fault injection (baseline mode)',
    '  --baseline-rounds <n>     Run <n> no-fault baseline rounds before fault rounds',
    '  --scenario <name>         Scenario preset: default or if275 (default: default)',
    '  --worker-cores <n>        Override worker_core_cnt per node (if275 default: 2)',
    '  --shards <n>              Override consensus shard_count (if275 default: 16)',
    '  --ha-compact              Enable second compactor container compact-2',
    '  --keep-on-fail            Preserve compose stack and temp conf-dir on failure',
    '  --seed <n>                Deterministic PRNG seed',
    '  --project <name>          Explicit compose project name',
    '  --s3-dsn <uri>            Real S3 endpoint/DSN for object probes',
    '  --s3-port <port>          Container S3 port mapped via compose',
    '  --s3-bucket <name>        S3 bucket name for object probes',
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
    } else if (arg === '--no-faults') {
      opts.noFaults = true
    } else if (arg === '--baseline-rounds' || arg.startsWith('--baseline-rounds=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--baseline-rounds')
      idx = nextIdx
      const parsed = raw.trim() === '' ? NaN : Number(raw)
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--baseline-rounds must be a positive integer, got ${JSON.stringify(raw)}`)
      }
      opts.baselineRounds = parsed
    } else if (arg === '--nodes' || arg.startsWith('--nodes=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--nodes')
      idx = nextIdx
      const parsed = raw.trim() === '' ? NaN : Number(raw)
      if (!Number.isInteger(parsed) || parsed < 3 || parsed > 5) {
        throw new Error(`--nodes must be 3, 4, or 5, got ${JSON.stringify(raw)}`)
      }
      opts.nodes = parsed
    } else if (arg === '--rounds' || arg.startsWith('--rounds=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--rounds')
      idx = nextIdx
      const parsed = raw.trim() === '' ? NaN : Number(raw)
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--rounds must be a positive integer, got ${JSON.stringify(raw)}`)
      }
      opts.rounds = parsed
    } else if (arg === '--seed' || arg.startsWith('--seed=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--seed')
      idx = nextIdx
      const parsed = raw.trim() === '' ? NaN : Number(raw)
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
      const parsed = raw.trim() === '' ? NaN : Number(raw)
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--worker-cores must be a positive integer, got ${JSON.stringify(raw)}`)
      }
      opts.workerCores = parsed
    } else if (arg === '--shards' || arg.startsWith('--shards=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--shards')
      idx = nextIdx
      const parsed = raw.trim() === '' ? NaN : Number(raw)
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
    } else if (arg === '--s3-dsn' || arg.startsWith('--s3-dsn=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--s3-dsn')
      idx = nextIdx
      if (!raw.trim()) {
        throw new Error('--s3-dsn must not be empty')
      }
      opts.s3Dsn = raw.trim()
    } else if (arg === '--s3-port' || arg.startsWith('--s3-port=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--s3-port')
      idx = nextIdx
      const parsed = raw.trim() === '' ? NaN : Number(raw)
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error(`--s3-port must be 1..65535, got ${JSON.stringify(raw)}`)
      }
      opts.s3Port = parsed
    } else if (arg === '--s3-bucket' || arg.startsWith('--s3-bucket=')) {
      const [raw, nextIdx] = takeFlagValue(argv, idx, '--s3-bucket')
      idx = nextIdx
      if (!raw.trim()) {
        throw new Error('--s3-bucket must not be empty')
      }
      opts.s3Bucket = raw.trim()
    } else {
      throw new Error(`unknown argument: ${JSON.stringify(arg)}`)
    }
  }

  return opts
}

// Returns compose --profile flags required for the requested topology.
export const profileArgsForOptions = ({ nodes, haCompact }) => {
  const args = []
  if (nodes >= 4) args.push('--profile', 'five')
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

// Derives a deterministic private /24 subnet from the compose project name so
// concurrent or retained chaos stacks never collide on bridge IPAM pools.
export const deriveChaosSubnet = (project) => {
  let hash = 0x811c9dc5
  for (let idx = 0; idx < project.length; idx += 1) {
    hash ^= project.charCodeAt(idx)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  const oct2 = 240 + (hash % 15)
  const oct3 = 1 + ((hash >>> 8) % 254)
  const prefix = `10.${oct2}.${oct3}`
  return {
    prefix,
    subnet: `${prefix}.0/24`,
    gateway: `${prefix}.1`,
    ipRange: `${prefix}.128/25`
  }
}

const buildContainerNodeConfig = (nodeId, cluster) => {
  const nodeIp = cluster.nodeIps[nodeId - 1]
  const nodeNt = {
    node_id: nodeId,
    worker_core_cnt: cluster.workerCoreCnt,
    data_dir: '/var/lib/anydb',
    keyspace_prefix: cluster.keyspacePrefix,
    admin_listen: '0.0.0.0:9187',
    admin_uds: '/var/lib/anydb/admin.sock',
    peer_listen: `${nodeIp}:9000`,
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
  const s3Nt = {
    enabled: true,
    plain_listen: `0.0.0.0:${cluster.s3Port}`
  }
  const objNt = {
    enabled: true,
    nvme_li: [{ path: '/var/lib/anydb/nvme-0' }]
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
    's3.nt': `${renderNt(s3Nt)}\n`,
    'obj.nt': `${renderNt(objNt)}\n`,
    'compact.nt': `${renderNt(compactNt)}\n`
  }
}

const buildContainerCompactorConfig = (nodeId, compactorIp, cluster) => {
  const nodeNt = {
    node_id: nodeId,
    worker_core_cnt: 1,
    data_dir: '/var/lib/anydb-compact',
    keyspace_prefix: cluster.keyspacePrefix,
    admin_listen: '0.0.0.0:9187',
    peer_listen: `${compactorIp}:9000`,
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

const buildComposeOverrideYaml = ({
  project,
  nodes,
  haCompact,
  confDir,
  netSpec,
  serviceIps,
  s3Port = 9010
}) => {
  const svcLines = []
  const appendService = (svc, role) => {
    const envLines = [
      '    environment:',
      `      CHAOS_PROJECT: "${project}"`,
      `      CHAOS_CONF_DIR: "${confDir}"`
    ]
    const portLines = []
    if (role === 'anydbd') {
      envLines.push(
        '      ANYDB_INIT_USER: "anydb"',
        '      ANYDB_INIT_PASSWORD: "${CHAOS_PG_PASSWORD:-chaos-test-pw}"'
      )
      if (s3Port !== 9010) {
        portLines.push('    ports:', `      - '127.0.0.1::${s3Port}'`)
      }
    }
    svcLines.push(
      `  ${svc}:`,
      '    labels:',
      `      anydb.chaos.project: "${project}"`,
      `      anydb.chaos.role: "${role}"`,
      ...envLines,
      ...portLines,
      '    networks:',
      '      chaos-net:',
      `        ipv4_address: ${serviceIps[svc]}`
    )
  }
  for (let idx = 1; idx <= nodes; idx += 1) {
    appendService(`anydb-${idx}`, 'anydbd')
  }
  appendService('compact-1', 'anydb-compactd')
  if (haCompact) appendService('compact-2', 'anydb-compactd')
  return [
    'services:',
    ...svcLines,
    'networks:',
    '  chaos-net:',
    '    ipam:',
    '      driver: default',
    '      config:',
    `        - subnet: ${netSpec.subnet}`,
    `          gateway: ${netSpec.gateway}`,
    `          ip_range: ${netSpec.ipRange}`,
    ''
  ].join('\n')
}

// Generates an isolated temporary workspace with container-ready --conf-dir
// files and a compose override YAML without modifying host directories.
export const createChaosWorkspace = ({
  nodes = 3,
  haCompact = false,
  project = null,
  baseDir = null,
  workerCoreCnt = 1,
  shardCount = 4,
  s3Port = 9010
} = {}) => {
  if (!Number.isInteger(s3Port) || s3Port < 1 || s3Port > 65535) {
    throw new Error(`s3Port must be 1..65535, got ${JSON.stringify(s3Port)}`)
  }
  const tempDir =
    baseDir === null ? mkdtempSync(join(tmpdir(), 'anydb-chaos-')) : assertSafeHostDir(baseDir)
  mkdirSync(tempDir, { recursive: true })

  const projId =
    project ?? `anydb_chaos_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const compactorCnt = haCompact ? 2 : 1
  const topo = createClusterTopology({
    baseDir: join(tempDir, 'topo-meta'),
    nodeCount: nodes,
    compactorCount: compactorCnt,
    writeFiles: false
  })

  const confDir = assertSafeHostDir(join(tempDir, 'conf'))
  const netSpec = deriveChaosSubnet(projId)
  const serviceNames = []
  const nodeIps = []
  const serviceIps = {}
  for (let idx = 1; idx <= nodes; idx += 1) {
    const svc = `anydb-${idx}`
    const ip = `${netSpec.prefix}.${10 + idx}`
    serviceNames.push(svc)
    nodeIps.push(ip)
    serviceIps[svc] = ip
  }
  const compactorNames = haCompact ? ['compact-1', 'compact-2'] : ['compact-1']
  const compactorIps = compactorNames.map((svc, idx) => {
    const ip = `${netSpec.prefix}.${21 + idx}`
    serviceIps[svc] = ip
    return ip
  })

  const clusterMeta = {
    clusterId: topo.clusterId,
    workerCoreCnt,
    shardCount,
    s3Port,
    nodeIps,
    keyspacePrefix: topo.keyspacePrefix,
    leaseTtlMs: 2_000,
    heartbeatMs: 300,
    shutdownGraceMs: 5_000,
    seedLi: nodeIps.map((ip) => `${ip}:9000`),
    kvPeerLi: nodeIps.map((ip) => `${ip}:9000`),
    objPeerLi: nodeIps.map((ip) => `${ip}:9001`),
    witnessLi: nodeIps.map((ip, idx) => `${idx + 1}@${ip}:9002`)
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
    const files = buildContainerCompactorConfig(100 + idx, compactorIps[idx - 1], clusterMeta)
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content, 'utf8')
    }
  }

  const overridePath = join(tempDir, 'compose.override.yaml')
  writeFileSync(
    overridePath,
    buildComposeOverrideYaml({
      project: projId,
      nodes,
      haCompact,
      confDir,
      netSpec,
      serviceIps,
      s3Port
    }),
    'utf8'
  )

  return {
    tempDir,
    confDir,
    overridePath,
    project: projId,
    networkName: `${projId}_chaos-net`,
    subnet: netSpec.subnet,
    serviceIps,
    serviceNames,
    compactorNames,
    clusterId: topo.clusterId,
    keyspacePrefix: topo.keyspacePrefix,
    s3Port,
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

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const splitHostPort = (raw) => {
  const trimmed = String(raw || '').trim()
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']')
    if (close < 0 || trimmed[close + 1] !== ':') {
      throw new Error(`invalid host:port ${JSON.stringify(raw)}`)
    }
    const host = trimmed.slice(1, close)
    const port = Number(trimmed.slice(close + 2))
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`invalid port in ${JSON.stringify(raw)}`)
    }
    return { host, port }
  }
  const colon = trimmed.lastIndexOf(':')
  if (colon <= 0) {
    throw new Error(`invalid host:port ${JSON.stringify(raw)}`)
  }
  const host = trimmed.slice(0, colon)
  const port = Number(trimmed.slice(colon + 1))
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid port in ${JSON.stringify(raw)}`)
  }
  return { host, port }
}

// Executes one SQL query via compat/pg/sqllogictest/wire.js `pgConnect`.
export const pgQuery = async ({
  host,
  port,
  user = 'anydb',
  database = 'anydb',
  password = '',
  sql,
  timeoutMs = 15_000,
  connectImpl = pgConnect
}) => {
  const client = await connectImpl({
    host,
    port,
    user,
    database,
    password,
    raw_rows: true,
    timeout_ms: timeoutMs
  })
  try {
    const res = await client.query(sql)
    if (res.error) {
      const sqlstate = res.error.code ? `[${res.error.code}] ` : ''
      throw new Error(`pg error ${sqlstate}${res.error.message || 'unknown backend error'}`)
    }
    return {
      columns: res.column_li ?? [],
      rows: res.row_li ?? [],
      tag: res.tag ?? null
    }
  } finally {
    client.close()
  }
}

const AK1_ACCESS_KEY_RE = /^AK[0-9A-Fa-f]{32}$/i
const AK2_ACCESS_KEY_RE = /^AK2[0-9A-Fa-f]{48}$/

const assertValidS3AccessKey = (accessKey, { requireAk2 = true } = {}) => {
  if (typeof accessKey !== 'string' || !accessKey) {
    throw new Error('S3 target requires a non-empty accessKey')
  }
  if (AK1_ACCESS_KEY_RE.test(accessKey)) {
    throw new Error(
      `legacy AK1 S3 access key is unsupported; expected AK2<48hex> (got ${JSON.stringify(accessKey)})`
    )
  }
  if (requireAk2 && !AK2_ACCESS_KEY_RE.test(accessKey)) {
    throw new Error(
      `invalid S3 access key format; expected AK2<48hex> (got ${JSON.stringify(accessKey)})`
    )
  }
  return accessKey
}

const parseS3Endpoint = (raw, defaultRegion) => {
  const parsed = new URL(String(raw))
  let endpoint = ''
  if (parsed.protocol === 's3:') {
    if (!parsed.hostname) {
      throw new Error(`invalid S3 DSN ${JSON.stringify(raw)}`)
    }
    endpoint = `http://${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`
  } else if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    endpoint = `${parsed.protocol}//${parsed.host}`
  } else {
    throw new Error(`unsupported S3 URI scheme ${JSON.stringify(parsed.protocol)}`)
  }
  const urlAccessKey = parsed.username ? decodeURIComponent(parsed.username) : null
  const urlSecretKey = parsed.password ? decodeURIComponent(parsed.password) : null
  return {
    endpoint: endpoint.replace(/\/+$/, ''),
    urlAccessKey,
    urlSecretKey,
    region: defaultRegion
  }
}

// EngineId::SYS (1 << 6 = 64) | EngineId::PG (1 << 0 = 1), CAP_CLUSTER_ADMIN (1 << 62).
const ADMIN_TOKEN_ENGINE_MASK = 65n
const ADMIN_TOKEN_CAP_MASK = 4611686018427387904n

const parseFiniteFenceNum = (raw) => {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN
  if (typeof raw === 'string') {
    if (raw.trim() === '') return NaN
    const n = Number(raw)
    return Number.isFinite(n) ? n : NaN
  }
  return NaN
}

const parseExpectedNodeId = (node) => {
  if (typeof node !== 'string') return null
  const m = /^anydb-(\d+)$/.exec(node)
  return m ? Number(m[1]) : null
}

// Validates the full 9-field WitnessStatus contract shared with
// `anydb/app/srv/src/server/node_witness/relay.rs`.
export const assertWitnessStatus = (st, node = null) => {
  if (!st || typeof st !== 'object' || Array.isArray(st)) {
    throw new Error(`invalid witness status from ${node}: ${JSON.stringify(st)}`)
  }
  if (!Number.isInteger(st.self_id) || st.self_id < 1) {
    throw new Error(`invalid witness status from ${node}: missing numeric self_id`)
  }
  const expectedId = parseExpectedNodeId(node)
  if (expectedId !== null && st.self_id !== expectedId) {
    throw new Error(`witness status node mismatch on ${node}: got self_id=${st.self_id}`)
  }
  if (typeof st.local_addr !== 'string' || st.local_addr.trim() === '') {
    throw new Error(`invalid witness status from ${node}: missing local_addr`)
  }
  if (
    !Array.isArray(st.local_addr_li) ||
    st.local_addr_li.length === 0 ||
    st.local_addr_li.some((addr) => typeof addr !== 'string' || addr.trim() === '')
  ) {
    throw new Error(`invalid witness status from ${node}: missing local_addr_li`)
  }
  if (
    !Array.isArray(st.member_li) ||
    st.member_li.length === 0 ||
    st.member_li.some((id) => !Number.isInteger(id) || id < 1)
  ) {
    throw new Error(`invalid witness status from ${node}: missing non-empty member_li`)
  }
  if (
    !Array.isArray(st.comm_peer_li) ||
    st.comm_peer_li.some((id) => !Number.isInteger(id) || id < 1)
  ) {
    throw new Error(`invalid witness status from ${node}: missing comm_peer_li`)
  }
  if (typeof st.fenced !== 'boolean') {
    throw new Error(`invalid witness status from ${node}: missing boolean fenced`)
  }
  if (
    st.committed_slot !== null &&
    (!Number.isInteger(st.committed_slot) || st.committed_slot < 0)
  ) {
    throw new Error(`invalid witness status from ${node}: invalid committed_slot`)
  }
  if (!Number.isInteger(st.term) || st.term < 0) {
    throw new Error(`invalid witness status from ${node}: invalid term`)
  }
  if (!Number.isInteger(st.member_epoch) || st.member_epoch < 0) {
    throw new Error(`invalid witness status from ${node}: invalid member_epoch`)
  }
  return st
}

export const createContainerProbeClient = ({
  exec,
  composeBase,
  env,
  compactorNames = [],
  keyspacePrefix = 'chaos',
  pgPassword = env?.CHAOS_PG_PASSWORD ?? 'chaos-test-pw',
  adminToken = process.env.ANYDB_API_TOKEN ?? null,
  s3Dsn = process.env.ANYDB_S3_DSN ?? null,
  s3Endpoint = process.env.ANYDB_S3_ENDPOINT ?? null,
  s3Endpoints = null,
  s3Port = null,
  s3AccessKey = process.env.AWS_ACCESS_KEY_ID ?? process.env.ANYDB_S3_ACCESS_KEY ?? null,
  s3SecretKey = process.env.AWS_SECRET_ACCESS_KEY ?? process.env.ANYDB_S3_SECRET_KEY ?? null,
  s3Bucket = process.env.ANYDB_S3_BUCKET ?? null,
  s3Region = process.env.AWS_DEFAULT_REGION ?? 'us-east-1',
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  pgConnectImpl = pgConnect,
  pgQueryImpl = null,
  verifyS3 = true,
  verifyS3Endpoint: verifyS3Opt = null,
  readyTimeoutMs = 30_000,
  pollIntervalMs = 250
}) => {
  const compactorSet = new Set(compactorNames)
  const safePrefix = String(keyspacePrefix).replace(/[^A-Za-z0-9_]/g, '_')
  const kvTable = `chaos_ledger_${safePrefix}`
  const fenceTable = `chaos_fence_${safePrefix}`
  const resolvedBucket = (
    s3Bucket ?? `chaos-${safePrefix.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`
  )
    .slice(0, 63)
    .replace(/^-+|-+$/g, '0')
  const bootStateByNode = new Map()
  const ensuredBuckets = new Set()
  const verifiedS3Endpoints = new Set()
  const sessionsByNode = new Map()
  const effectiveVerifyS3 = verifyS3Opt ?? verifyS3
  let schemaReady = false
  let lastPgNode = null
  let cachedAdminToken = adminToken
  let cachedS3Cred = null
  let mintS3CredPromise = null

  const resolveMappedEndpoint = async (svc, containerPort) => {
    const portRes = await exec([...composeBase, 'port', svc, String(containerPort)], { env })
    const hostPort = portRes.stdout.split('\n')[0]?.trim()
    if (!hostPort) {
      throw new Error(`missing mapped port ${containerPort} for ${svc}`)
    }
    return hostPort
  }

  const getNodePool = (node) => {
    let entry = sessionsByNode.get(node)
    if (!entry) {
      entry = { idle: [], active: new Set() }
      sessionsByNode.set(node, entry)
    }
    return entry
  }

  const acquireSession = async (node, { allowPool = true } = {}) => {
    const entry = getNodePool(node)
    if (allowPool && entry.idle.length > 0) {
      const client = entry.idle.pop()
      entry.active.add(client)
      return { client, fromPool: true }
    }
    const hostPort = await resolveMappedEndpoint(node, 5432)
    const { host, port } = splitHostPort(hostPort)
    const client = await pgConnectImpl({
      host,
      port,
      user: 'anydb@root',
      database: 'postgres',
      password: pgPassword,
      raw_rows: true,
      timeout_ms: 15_000
    })
    entry.active.add(client)
    return { client, fromPool: false }
  }

  const releaseSession = (node, client, broken) => {
    const entry = sessionsByNode.get(node)
    if (!entry) {
      try {
        client.close()
      } catch {
        // Ignore close errors on already-evicted session.
      }
      return
    }
    entry.active.delete(client)
    if (broken) {
      try {
        client.close()
      } catch {
        // Ignore close errors on broken socket.
      }
      return
    }
    entry.idle.push(client)
  }

  const invalidateNode = (node) => {
    for (const key of verifiedS3Endpoints) {
      if (key.startsWith(`${node}:`)) verifiedS3Endpoints.delete(key)
    }
    const entry = sessionsByNode.get(node)
    if (!entry) return
    sessionsByNode.delete(node)
    for (const client of [...entry.idle, ...entry.active]) {
      try {
        client.close()
      } catch {
        // Ignore close errors during node invalidation.
      }
    }
  }

  const closeAllSessions = async () => {
    for (const node of Array.from(sessionsByNode.keys())) {
      invalidateNode(node)
    }
  }

  const withPgSession = async (node, fn) => {
    lastPgNode = node
    if (pgQueryImpl) {
      const hostPort = await resolveMappedEndpoint(node, 5432)
      const { host, port } = splitHostPort(hostPort)
      return fn((sql) =>
        pgQueryImpl({
          host,
          port,
          user: 'anydb@root',
          database: 'postgres',
          password: pgPassword,
          sql
        })
      )
    }
    let { client, fromPool } = await acquireSession(node)
    let broken = false
    let queryCount = 0
    const runSql = async (sql) => {
      let res
      for (;;) {
        try {
          res = await client.query(sql)
          break
        } catch (err) {
          // Only reconnect once on the first packet of a pooled idle socket
          // (before any SQL/transaction begins); never retry mid-transaction.
          if (fromPool && queryCount === 0) {
            releaseSession(node, client, true)
            broken = true
            ;({ client, fromPool } = await acquireSession(node, { allowPool: false }))
            broken = false
            continue
          }
          broken = true
          if (err && typeof err === 'object') {
            err.isTransportError = true
          }
          throw err
        }
      }
      queryCount += 1
      if (res?.error) {
        const sqlstate = res.error.code ? `[${res.error.code}] ` : ''
        throw new Error(`pg error ${sqlstate}${res.error.message || 'unknown backend error'}`)
      }
      return {
        columns: res?.column_li ?? [],
        rows: res?.row_li ?? [],
        tag: res?.tag ?? null
      }
    }
    try {
      return await fn(runSql)
    } finally {
      releaseSession(node, client, broken)
    }
  }

  const execSql = (node, sql) => withPgSession(node, (runSql) => runSql(sql))

  const ensureTables = async (node) => {
    if (schemaReady) return
    await withPgSession(node, async (runSql) => {
      await runSql(
        `CREATE TABLE IF NOT EXISTS ${kvTable} (k TEXT PRIMARY KEY, v TEXT NOT NULL, gen BIGINT NOT NULL)`
      )
      await runSql(
        `CREATE TABLE IF NOT EXISTS ${fenceTable} (id TEXT PRIMARY KEY, gen BIGINT NOT NULL, watermark BIGINT NOT NULL)`
      )
      await runSql(
        `INSERT INTO ${fenceTable} (id, gen, watermark) VALUES ('active', 1, 0) ON CONFLICT (id) DO NOTHING`
      )
    })
    schemaReady = true
  }

  const mintAdminToken = async (node) => {
    const res = await execSql(
      node,
      `SELECT anydb.token_new('chaos', ${ADMIN_TOKEN_ENGINE_MASK}::bigint, ${ADMIN_TOKEN_CAP_MASK}::bigint)::text`
    )
    const raw = res.rows?.[0]?.[0]?.trim()
    if (!raw) return null
    const token = raw.startsWith('adb1.') ? raw : JSON.parse(raw)?.token
    if (typeof token === 'string' && token.startsWith('adb1.')) {
      cachedAdminToken = token
      return cachedAdminToken
    }
    return null
  }

  const adminGetJson = async (node, path) => {
    const hostPort = await resolveMappedEndpoint(node, 9187)
    const fetchWithToken = (token) =>
      fetchImpl(`http://${hostPort}${path}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {}
      })

    let resp = await fetchWithToken(cachedAdminToken)
    if (resp.status === 401) {
      await resp.body?.cancel?.().catch(() => {})
      const refreshed = await mintAdminToken(node)
      if (!refreshed) {
        throw new Error(`${node} ${path} failed with HTTP 401`)
      }
      resp = await fetchWithToken(refreshed)
    }
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '')
      throw new Error(
        `${node} ${path} failed with HTTP ${resp.status}${errText ? `: ${errText}` : ''}`
      )
    }
    return resp.json()
  }

  const mintS3Credential = async (node) => {
    if (cachedS3Cred) return cachedS3Cred
    if (mintS3CredPromise) return mintS3CredPromise
    mintS3CredPromise = (async () => {
      const secretKey = s3SecretKey ?? pgPassword
      if (typeof secretKey !== 'string' || !secretKey || secretKey.includes('\0')) {
        throw new Error('S3 AK2 credential provisioning requires a valid non-empty secret key')
      }
      const escapedSecret = secretKey.replaceAll("'", "''")
      const res = await execSql(
        node,
        `SELECT anydb.s3_key_new(1::bigint, '${escapedSecret}')::text`
      )
      const raw = res.rows?.[0]?.[0]?.trim()
      if (!raw) {
        throw new Error(
          `failed to provision S3 AK2 credential on ${node}: empty s3_key_new response`
        )
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch (err) {
        throw new Error(
          `failed to provision S3 AK2 credential on ${node}: invalid JSON (${err?.message || err})`
        )
      }
      if (parsed?.ok !== true) {
        throw new Error(
          `failed to provision S3 AK2 credential on ${node}: unexpected s3_key_new response ${raw}`
        )
      }
      const accessKey = assertValidS3AccessKey(parsed.access_key, { requireAk2: true })
      cachedS3Cred = { accessKey, secretKey }
      return cachedS3Cred
    })()
    try {
      return await mintS3CredPromise
    } finally {
      mintS3CredPromise = null
    }
  }

  const resolveS3Endpoint = async (node) => {
    const perNodeRaw =
      typeof s3Endpoints === 'function' ? await s3Endpoints(node) : s3Endpoints?.[node]
    const explicitRaw = perNodeRaw ?? s3Dsn ?? s3Endpoint
    if (explicitRaw) {
      return parseS3Endpoint(explicitRaw, s3Region)
    }
    if (Number.isInteger(s3Port) && s3Port > 0) {
      const hostPort = await resolveMappedEndpoint(node, s3Port)
      return parseS3Endpoint(`http://${hostPort}`, s3Region)
    }
    throw new Error(
      `missing S3 endpoint/DSN for ${node}; configure --s3-dsn / ANYDB_S3_DSN or s3Port (refusing PG table fallback)`
    )
  }

  const resolveS3Target = async (node) => {
    const resolved = await resolveS3Endpoint(node)
    await ensureS3Verified(node, resolved)
    const explicitAccessKey = resolved.urlAccessKey ?? s3AccessKey
    const explicitSecretKey = resolved.urlSecretKey ?? s3SecretKey ?? pgPassword
    if (explicitAccessKey !== null && explicitAccessKey !== undefined) {
      const accessKey = assertValidS3AccessKey(explicitAccessKey, {
        requireAk2: Boolean(effectiveVerifyS3)
      })
      if (
        explicitSecretKey === undefined ||
        explicitSecretKey === null ||
        explicitSecretKey === ''
      ) {
        throw new Error('S3 target requires valid accessKey and secretKey')
      }
      return {
        endpoint: resolved.endpoint,
        accessKey,
        secretKey: explicitSecretKey,
        region: resolved.region
      }
    }
    const provisioned = await mintS3Credential(node)
    return {
      endpoint: resolved.endpoint,
      accessKey: provisioned.accessKey,
      secretKey: provisioned.secretKey,
      region: resolved.region
    }
  }

  const ensureS3Verified = async (node, target) => {
    if (!effectiveVerifyS3) return
    const cacheKey = `${node}:${target.endpoint}`
    if (verifiedS3Endpoints.has(cacheKey)) return
    if (typeof effectiveVerifyS3 === 'function') {
      await effectiveVerifyS3(target.endpoint)
    } else if (fetchImpl === fetch) {
      await verifyS3Endpoint(target.endpoint)
    } else {
      const res = await fetchImpl(`${target.endpoint}/`, { method: 'HEAD' })
      const reqId = res.headers.get('x-amz-request-id') ?? ''
      const server = res.headers.get('server') ?? ''
      await res.body?.cancel?.().catch(() => {})
      if (/rustfs/i.test(server)) {
        throw new Error(`refusing reference RustFS endpoint ${target.endpoint} (server: ${server})`)
      }
      if (!isAnyDbRequestId(reqId)) {
        throw new Error(
          `endpoint ${target.endpoint} is not an AnyDB S3 gateway ` +
            `(status ${res.status}, x-amz-request-id ${JSON.stringify(reqId)})`
        )
      }
    }
    verifiedS3Endpoints.add(cacheKey)
  }

  const ensureS3Bucket = async (target) => {
    const cacheKey = `${target.endpoint}/${resolvedBucket}`
    if (ensuredBuckets.has(cacheKey)) return
    const url = `${target.endpoint}/${encodeURIComponent(resolvedBucket)}`
    const headers = signSigV4Headers({
      method: 'PUT',
      url,
      body: '',
      access_key: target.accessKey,
      secret_key: target.secretKey,
      region: target.region
    })
    const resp = await fetchImpl(url, { method: 'PUT', headers, body: '' })
    if (resp.status === 200 || resp.status === 204) {
      await resp.body?.cancel?.().catch(() => {})
      ensuredBuckets.add(cacheKey)
      return
    }
    const text = await resp.text()
    if (
      resp.status === 409 &&
      (text.includes('BucketAlreadyOwnedByYou') || text.includes('BucketAlreadyExists'))
    ) {
      ensuredBuckets.add(cacheKey)
      return
    }
    throw new Error(`S3 bucket create ${resolvedBucket} failed with HTTP ${resp.status}: ${text}`)
  }

  return {
    async advanceGeneration(generation, { node = null } = {}) {
      if (!Number.isInteger(generation) || generation < 1) {
        throw new Error(`generation must be a positive integer, got ${JSON.stringify(generation)}`)
      }
      const targetNode = node ?? lastPgNode
      if (!targetNode) {
        throw new Error('advanceGeneration requires a reachable PG node')
      }
      await ensureTables(targetNode)
      return withPgSession(targetNode, async (runSql) => {
        let inTxn = false
        try {
          await runSql('BEGIN')
          inTxn = true
          await runSql(
            `INSERT INTO ${fenceTable} (id, gen, watermark) VALUES ('active', ${generation}, 0) ON CONFLICT (id) DO UPDATE SET gen = EXCLUDED.gen WHERE ${fenceTable}.gen < EXCLUDED.gen`
          )
          const checkRes = await runSql(
            `SELECT gen, watermark FROM ${fenceTable} WHERE id = 'active' FOR UPDATE`
          )
          const serverGen = parseFiniteFenceNum(checkRes.rows?.[0]?.[0])
          const serverWatermark = parseFiniteFenceNum(checkRes.rows?.[0]?.[1])
          if (!Number.isFinite(serverGen) || serverGen < generation) {
            throw new Error(
              `server fence generation on ${targetNode} failed to advance to ${generation} (got ${serverGen})`
            )
          }
          if (!Number.isFinite(serverWatermark)) {
            throw new Error(`invalid server fence state on ${targetNode}`)
          }
          await runSql('COMMIT')
          inTxn = false
          return {
            generation: serverGen,
            watermark: serverWatermark
          }
        } catch (err) {
          if (inTxn && !err?.isTransportError) {
            try {
              await runSql('ROLLBACK')
            } catch {
              // Ignore rollback failure on broken session.
            }
          }
          throw err
        }
      })
    },
    async waitReady(services) {
      const maxAttempts = Math.max(3, Math.ceil(readyTimeoutMs / Math.max(1, pollIntervalMs)))
      for (const svc of services) {
        const deadline = Date.now() + readyTimeoutMs
        let lastErr = 'not ready'
        let ready = false

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          try {
            if (compactorSet.has(svc)) {
              const psRes = await exec([...composeBase, 'ps', '--status', 'running', '-q', svc], {
                env,
                check: false
              })
              if (psRes.code !== 0 || !psRes.stdout.trim()) {
                lastErr = `${svc} container not running`
              } else {
                const chkRes = await exec(
                  [
                    ...composeBase,
                    'exec',
                    '-T',
                    svc,
                    '/usr/local/bin/anydb-compactd',
                    '--conf-dir',
                    '/etc/anydb',
                    '--check'
                  ],
                  { env, check: false }
                )
                if (chkRes.code === 0) {
                  ready = true
                  break
                }
                lastErr = chkRes.stderr || `${svc} anydb-compactd --check exited ${chkRes.code}`
              }
            } else {
              const portRes = await exec([...composeBase, 'port', svc, '9187'], {
                env,
                check: false
              })
              const hostPort = portRes.stdout.split('\n')[0]?.trim()
              if (!hostPort) {
                lastErr = `missing mapped admin port 9187 for ${svc}`
              } else {
                const liveResp = await fetchImpl(`http://${hostPort}/livez`)
                await liveResp.body?.cancel?.().catch(() => {})
                if (!liveResp.ok) {
                  lastErr = `/livez HTTP ${liveResp.status}`
                } else {
                  const healthResp = await fetchImpl(`http://${hostPort}/healthz`)
                  await healthResp.body?.cancel?.().catch(() => {})
                  if (healthResp.ok) {
                    ready = true
                    break
                  }
                  lastErr = `/healthz HTTP ${healthResp.status}`
                }
              }
            }
          } catch (err) {
            lastErr = err?.message || String(err)
          }

          if (attempt >= maxAttempts || Date.now() >= deadline) break
          await sleepImpl(pollIntervalMs)
        }

        if (!ready) {
          throw new Error(`${svc} readiness check failed: ${lastErr}`)
        }
      }
    },
    async write({ node, op, key, value, expected, hasExpected, generation, seq }) {
      if (!Number.isInteger(generation) || generation < 1) {
        throw new Error(`generation must be a positive integer, got ${JSON.stringify(generation)}`)
      }
      if (!Number.isInteger(seq) || seq < 1) {
        throw new Error(`seq must be a positive integer, got ${JSON.stringify(seq)}`)
      }
      await ensureTables(node)
      const kHex = keyToHex(key)
      const vHex = value === null || value === undefined ? '' : keyToHex(value)
      return withPgSession(node, async (runSql) => {
        let inTxn = false
        try {
          await runSql('BEGIN')
          inTxn = true
          const fenceRes = await runSql(
            `SELECT gen, watermark FROM ${fenceTable} WHERE id = 'active' FOR UPDATE`
          )
          if (!fenceRes.rows?.length) {
            throw new Error(`missing server fence row on ${node}`)
          }
          const serverGen = parseFiniteFenceNum(fenceRes.rows[0][0])
          const serverWatermark = parseFiniteFenceNum(fenceRes.rows[0][1])
          if (!Number.isFinite(serverGen) || !Number.isFinite(serverWatermark)) {
            throw new Error(`invalid server fence state on ${node}`)
          }
          if (generation < serverGen) {
            await runSql('ROLLBACK')
            inTxn = false
            return {
              ok: false,
              fenced: true,
              reason: 'fenced_stale_generation',
              serverGeneration: serverGen
            }
          }

          if (op === 'delete') {
            const delRes = await runSql(
              `DELETE FROM ${kvTable} WHERE k = '${kHex}' AND gen <= ${generation} RETURNING k`
            )
            if (delRes.rows.length === 0) {
              const rowGenRes = await runSql(
                `SELECT gen FROM ${kvTable} WHERE k = '${kHex}' FOR UPDATE`
              )
              if (rowGenRes.rows.length > 0) {
                const rowGen = parseFiniteFenceNum(rowGenRes.rows[0][0])
                if (!Number.isFinite(rowGen)) {
                  throw new Error(`invalid server row generation on ${node}`)
                }
                if (rowGen > generation) {
                  await runSql('ROLLBACK')
                  inTxn = false
                  return { ok: false, fenced: true, reason: 'fenced_stale_generation' }
                }
              }
            }
          } else if (op === 'cas') {
            if (!hasExpected || expected === null || expected === undefined) {
              const res = await runSql(
                `INSERT INTO ${kvTable} (k, v, gen) VALUES ('${kHex}', '${vHex}', ${generation}) ON CONFLICT (k) DO NOTHING RETURNING k`
              )
              if (res.rows.length === 0) {
                await runSql('ROLLBACK')
                inTxn = false
                return { ok: false, fenced: false, reason: 'cas_mismatch' }
              }
            } else {
              const eHex = keyToHex(expected)
              const res = await runSql(
                `UPDATE ${kvTable} SET v = '${vHex}', gen = ${generation} WHERE k = '${kHex}' AND v = '${eHex}' AND gen <= ${generation} RETURNING k`
              )
              if (res.rows.length === 0) {
                const rowGenRes = await runSql(
                  `SELECT gen FROM ${kvTable} WHERE k = '${kHex}' FOR UPDATE`
                )
                if (rowGenRes.rows.length > 0) {
                  const rowGen = parseFiniteFenceNum(rowGenRes.rows[0][0])
                  if (!Number.isFinite(rowGen)) {
                    throw new Error(`invalid server row generation on ${node}`)
                  }
                  if (rowGen > generation) {
                    await runSql('ROLLBACK')
                    inTxn = false
                    return { ok: false, fenced: true, reason: 'fenced_stale_generation' }
                  }
                }
                await runSql('ROLLBACK')
                inTxn = false
                return { ok: false, fenced: false, reason: 'cas_mismatch' }
              }
            }
          } else {
            const putRes = await runSql(
              `INSERT INTO ${kvTable} (k, v, gen) VALUES ('${kHex}', '${vHex}', ${generation}) ` +
                `ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, gen = EXCLUDED.gen ` +
                `WHERE ${kvTable}.gen <= EXCLUDED.gen RETURNING k`
            )
            if (putRes.rows.length === 0) {
              await runSql('ROLLBACK')
              inTxn = false
              return { ok: false, fenced: true, reason: 'fenced_stale_generation' }
            }
          }

          const nextWatermark = Math.max(serverWatermark + 1, seq)
          const wmRes = await runSql(
            `UPDATE ${fenceTable} SET watermark = ${nextWatermark} WHERE id = 'active' RETURNING watermark`
          )
          const committedWatermark = parseFiniteFenceNum(wmRes.rows?.[0]?.[0])
          if (!Number.isFinite(committedWatermark)) {
            throw new Error(`invalid server RETURNING watermark on ${node}`)
          }
          await runSql('COMMIT')
          inTxn = false
          return {
            ok: true,
            generation,
            commitWatermark: committedWatermark,
            ackPosition: committedWatermark
          }
        } catch (err) {
          if (inTxn && !err?.isTransportError) {
            try {
              await runSql('ROLLBACK')
            } catch {
              // Ignore rollback failure on broken session.
            }
          }
          throw err
        }
      })
    },
    async readFenceState({ node = null } = {}) {
      const targetNode = node ?? lastPgNode
      if (!targetNode) {
        throw new Error('readFenceState requires a reachable PG node')
      }
      await ensureTables(targetNode)
      const res = await execSql(
        targetNode,
        `SELECT gen, watermark FROM ${fenceTable} WHERE id = 'active'`
      )
      if (res.rows.length === 0) return null
      const gen = parseFiniteFenceNum(res.rows[0][0])
      const watermark = parseFiniteFenceNum(res.rows[0][1])
      if (!Number.isFinite(gen) || !Number.isFinite(watermark)) {
        throw new Error(`invalid server fence state on ${targetNode}`)
      }
      return {
        id: 'active',
        gen,
        watermark
      }
    },
    async pointRead({ node, key }) {
      await ensureTables(node)
      const kHex = keyToHex(key)
      const res = await execSql(node, `SELECT v FROM ${kvTable} WHERE k = '${kHex}'`)
      if (res.rows.length === 0) return { present: false, value: null }
      return { present: true, value: hexToBytes(res.rows[0][0]) }
    },
    async prefixScan({ node, prefix }) {
      await ensureTables(node)
      const pHex = keyToHex(prefix)
      const res = await execSql(
        node,
        `SELECT k, v FROM ${kvTable} WHERE k LIKE '${pHex}%' ORDER BY k ASC`
      )
      return res.rows.map(([kHex, vHex]) => ({
        key: hexToBytes(kHex),
        value: hexToBytes(vHex)
      }))
    },
    async putObject({ node, id, payload }) {
      const target = await resolveS3Target(node)
      await ensureS3Bucket(target)
      const body = payload instanceof Uint8Array ? payload : Buffer.from(payload)
      const url = `${target.endpoint}/${encodeURIComponent(resolvedBucket)}/${encodeURIComponent(id)}`
      const headers = signSigV4Headers({
        method: 'PUT',
        url,
        body,
        access_key: target.accessKey,
        secret_key: target.secretKey,
        region: target.region
      })
      const resp = await fetchImpl(url, { method: 'PUT', headers, body })
      if (!resp.ok) {
        const text = await resp.text()
        throw new Error(
          `S3 PUT ${resolvedBucket}/${id} on ${node} failed (HTTP ${resp.status}): ${text}`
        )
      }
      await resp.body?.cancel?.().catch(() => {})
      return { id, nodeId: node, sha256: sha256Hex(body), size: body.length }
    },
    async readObject({ node, id }) {
      const target = await resolveS3Target(node)
      const url = `${target.endpoint}/${encodeURIComponent(resolvedBucket)}/${encodeURIComponent(id)}`
      const headers = signSigV4Headers({
        method: 'GET',
        url,
        body: '',
        access_key: target.accessKey,
        secret_key: target.secretKey,
        region: target.region
      })
      const resp = await fetchImpl(url, { method: 'GET', headers })
      if (resp.status === 404) {
        const text = await resp.text()
        if (text.includes('NoSuchBucket')) {
          throw new Error(
            `S3 GET ${resolvedBucket}/${id} on ${node} failed (HTTP 404 NoSuchBucket): ${text}`
          )
        }
        throw new Error(`S3 GET ${resolvedBucket}/${id} on ${node} failed (HTTP 404): ${text}`)
      }
      if (!resp.ok) {
        const text = await resp.text()
        throw new Error(
          `S3 GET ${resolvedBucket}/${id} on ${node} failed (HTTP ${resp.status}): ${text}`
        )
      }
      const bytes = new Uint8Array(await resp.arrayBuffer())
      return { id, nodeId: node, sha256: sha256Hex(bytes), size: bytes.length }
    },
    async sampleConsensus({ nodes, step }) {
      const samples = []
      for (const node of nodes) {
        const st = assertWitnessStatus(await adminGetJson(node, '/api/v1/witness/status'), node)

        const members = [...st.member_li].map(String).sort()
        const sample = {
          nodeId: node,
          selfId: st.self_id,
          localAddr: st.local_addr,
          localAddrLi: [...st.local_addr_li],
          step,
          term: st.term,
          memberEpoch: st.member_epoch,
          commitWatermark: st.committed_slot ?? 0,
          quorumCommitted: !st.fenced && st.committed_slot !== null,
          fenced: st.fenced,
          members,
          commPeers: [...st.comm_peer_li].map(String).sort()
        }
        if (
          Number.isInteger(st.owner_id) &&
          st.owner_id >= 1 &&
          Number.isInteger(st.owner_gen) &&
          st.owner_gen >= 1
        ) {
          sample.ownerId = st.owner_id
          sample.ownerGen = st.owner_gen
        }
        samples.push(sample)
      }
      return samples
    },
    async nodeBootInfo({ node }) {
      const probeStartMs = Date.now()
      const hostPort = await resolveMappedEndpoint(node, 9187)
      const liveResp = await fetchImpl(`http://${hostPort}/livez`)
      await liveResp.body?.cancel?.().catch(() => {})
      if (!liveResp.ok) {
        throw new Error(`${node} livez failed with HTTP ${liveResp.status}`)
      }
      const healthResp = await fetchImpl(`http://${hostPort}/healthz`)
      await healthResp.body?.cancel?.().catch(() => {})
      if (!healthResp.ok) {
        throw new Error(`${node} healthz failed with HTTP ${healthResp.status}`)
      }
      const psRes = await exec([...composeBase, 'ps', '-q', node], { env, check: false })
      const cid = psRes.stdout.split('\n')[0]?.trim()
      if (psRes.code !== 0 || !cid) {
        throw new Error(`missing running container id for ${node}`)
      }
      const inspectRes = await exec(['docker', 'inspect', '-f', '{{.State.StartedAt}}', cid], {
        env,
        check: false
      })
      const startedAtRaw = inspectRes.stdout.trim()
      const startedAtMs = Date.parse(startedAtRaw)
      if (inspectRes.code !== 0 || !Number.isFinite(startedAtMs) || startedAtMs <= 0) {
        throw new Error(
          `failed to inspect StartedAt for ${node} (${cid}): ${inspectRes.stderr || startedAtRaw}`
        )
      }
      const prev = bootStateByNode.get(node)
      const bootId =
        prev && startedAtRaw !== prev.startedAtRaw && startedAtMs <= prev.bootId
          ? prev.bootId + 1
          : startedAtMs
      bootStateByNode.set(node, { bootId, startedAtRaw })
      return {
        bootId,
        startedAt: startedAtRaw,
        probeMs: Math.max(0, Date.now() - probeStartMs)
      }
    },
    invalidateNode,
    close: closeAllSessions
  }
}

const createMonotonicClock = () => {
  const origin = process.hrtime.bigint()
  return () => Number(process.hrtime.bigint() - origin) + 1
}

const ratioOrNull = (num, den) =>
  typeof num === 'number' && typeof den === 'number' && den > 0 ? num / den : null

// Validates server-returned generation, commitWatermark, and ackPosition on successful writes.
const resolveServerWriteAck = (ack) => {
  if (typeof ack?.generation !== 'number' || !Number.isFinite(ack.generation)) {
    throw new Error('client.write ack missing finite generation')
  }
  if (typeof ack?.commitWatermark !== 'number' || !Number.isFinite(ack.commitWatermark)) {
    throw new Error('client.write ack missing finite commitWatermark')
  }
  if (typeof ack?.ackPosition !== 'number' || !Number.isFinite(ack.ackPosition)) {
    throw new Error('client.write ack missing finite ackPosition')
  }
  return {
    generation: ack.generation,
    commitWatermark: ack.commitWatermark,
    ackPosition: ack.ackPosition
  }
}

// Plans deterministic fault-injection hooks scaled cleanly to round count.
export const buildFaultSchedule = (
  rounds,
  { nodes, haCompact, scenario = 'default', noFaults = false }
) => {
  if (noFaults || rounds < 1) return []
  const rPause = Math.max(1, Math.min(rounds, Math.round(rounds * 0.2) || 1))
  const rKill = Math.max(
    Math.min(rounds, rPause + 1),
    Math.min(rounds, Math.round(rounds * 0.45) || 1)
  )
  const rNet = Math.max(
    Math.min(rounds, rKill + 1),
    Math.min(rounds, Math.round(rounds * 0.7) || 1)
  )
  const rCompact = Math.max(
    Math.min(rounds, rNet + 1),
    Math.min(rounds, Math.round(rounds * 0.85) || 1)
  )

  const schedule = [
    { round: rPause, kind: 'pause', target: nodes >= 4 ? 'anydb-4' : 'anydb-2' },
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
  const logRes = await exec([...composeBase, 'logs', '--no-color', ...serviceNames], { env })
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
  serviceIps,
  env,
  networkName,
  exec,
  client,
  healthySet,
  generationRef,
  rejoins,
  processExits,
  ledger,
  nowNs = createMonotonicClock()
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
    client.invalidateNode?.(fault.target)
    processExits.push({
      nodeId: fault.target,
      role: 'anydbd',
      kind: 'killed',
      exitCode: 137,
      signal: 'SIGKILL'
    })
    const staleGen = generationRef.value
    generationRef.value += 1
    const surviving = [...healthySet][0]
    if (!surviving) {
      throw new Error('no surviving healthy nodes after kill')
    }
    const advKill = await client.advanceGeneration?.(generationRef.value, { node: surviving })
    if (
      advKill &&
      Number.isFinite(advKill.generation) &&
      advKill.generation > generationRef.value
    ) {
      generationRef.value = advKill.generation
    }

    const fencedKey = scopedKey(ledger.namespace, `fenced-${fault.round}`)
    const fencedStartedAtNs = nowNs()
    const fencedSeq = ledger.beginWrite({
      op: 'put',
      key: fencedKey,
      value: `stale-${fault.round}`,
      ownerId: fault.target,
      generation: staleGen,
      targetNode: fault.target,
      expectFenced: true,
      startedAtNs: fencedStartedAtNs
    })
    const fencedResp = await client.write({
      node: surviving,
      op: 'put',
      key: fencedKey,
      value: Buffer.from(`stale-${fault.round}`),
      expected: null,
      hasExpected: false,
      generation: staleGen,
      seq: fencedSeq
    })
    const fencedFinishedAtNs = nowNs()
    if (fencedResp.ok) {
      const resolvedAck = resolveServerWriteAck(fencedResp)
      ledger.commitAck(fencedSeq, {
        ...resolvedAck,
        finishedAtNs: fencedFinishedAtNs
      })
    } else {
      ledger.recordAbort(fencedSeq, {
        reason: fencedResp.reason ?? 'fenced_stale_generation',
        fencedRejected: Boolean(fencedResp.fenced),
        finishedAtNs: fencedFinishedAtNs
      })
    }

    const rejoinStartedMs = Date.now()
    await exec([...composeBase, 'up', '-d', '--wait', fault.target], { env })
    healthySet.add(fault.target)
    await client.waitReady([fault.target])
    const postInfo = await client.nodeBootInfo({ node: fault.target })
    rejoins.push({
      nodeId: fault.target,
      rejoinedNodeId: fault.target,
      priorBootId: priorInfo.bootId,
      newBootId: postInfo.bootId,
      catchupMs:
        typeof postInfo.catchupMs === 'number'
          ? postInfo.catchupMs
          : Math.max(0, Date.now() - rejoinStartedMs)
    })
    return
  }

  if (fault.kind === 'network_disconnect') {
    const cidRes = await exec([...composeBase, 'ps', '-q', fault.target], {
      env,
      check: false
    })
    const containerRef = cidRes.stdout || `${env.COMPOSE_PROJECT_NAME}-${fault.target}-1`
    const targetIp = serviceIps?.[fault.target]
    healthySet.delete(fault.target)
    await exec(['docker', 'network', 'disconnect', networkName, containerRef], { env })
    client.invalidateNode?.(fault.target)
    const staleGen = generationRef.value
    generationRef.value += 1
    const surviving = [...healthySet][0]
    if (!surviving) {
      throw new Error('no surviving healthy nodes after network_disconnect')
    }
    const advNet = await client.advanceGeneration?.(generationRef.value, { node: surviving })
    if (advNet && Number.isFinite(advNet.generation) && advNet.generation > generationRef.value) {
      generationRef.value = advNet.generation
    }

    const fencedKey = scopedKey(ledger.namespace, `fenced-net-${fault.round}`)
    const fencedStartedAtNs = nowNs()
    const fencedSeq = ledger.beginWrite({
      op: 'put',
      key: fencedKey,
      value: `stale-net-${fault.round}`,
      ownerId: fault.target,
      generation: staleGen,
      targetNode: fault.target,
      expectFenced: true,
      startedAtNs: fencedStartedAtNs
    })
    const fencedResp = await client.write({
      node: surviving,
      op: 'put',
      key: fencedKey,
      value: Buffer.from(`stale-net-${fault.round}`),
      expected: null,
      hasExpected: false,
      generation: staleGen,
      seq: fencedSeq
    })
    const fencedFinishedAtNs = nowNs()
    if (fencedResp.ok) {
      const resolvedAck = resolveServerWriteAck(fencedResp)
      ledger.commitAck(fencedSeq, {
        ...resolvedAck,
        finishedAtNs: fencedFinishedAtNs
      })
    } else {
      ledger.recordAbort(fencedSeq, {
        reason: fencedResp.reason ?? 'fenced_stale_generation',
        fencedRejected: Boolean(fencedResp.fenced),
        finishedAtNs: fencedFinishedAtNs
      })
    }

    await exec(
      targetIp
        ? ['docker', 'network', 'connect', '--ip', targetIp, networkName, containerRef]
        : ['docker', 'network', 'connect', networkName, containerRef],
      { env }
    )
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
      client.invalidateNode?.(svc)
      processExits.push({
        nodeId: svc,
        role: 'anydbd',
        kind: 'graceful',
        exitCode: 0,
        stderr: ''
      })
    }
    generationRef.value += 1
    const restartStartedMs = Date.now()
    await exec([...composeBase, ...profiles, 'up', '-d', '--wait', ...serviceNames], { env })
    for (const svc of serviceNames) healthySet.add(svc)
    await client.waitReady(serviceNames)
    const advRestart = await client.advanceGeneration?.(generationRef.value, {
      node: serviceNames[0]
    })
    if (
      advRestart &&
      Number.isFinite(advRestart.generation) &&
      advRestart.generation > generationRef.value
    ) {
      generationRef.value = advRestart.generation
    }
    for (const svc of serviceNames) {
      const priorInfo = priorBoots.get(svc)
      const postInfo = await client.nodeBootInfo({ node: svc })
      rejoins.push({
        nodeId: svc,
        rejoinedNodeId: svc,
        priorBootId: priorInfo.bootId,
        newBootId: postInfo.bootId,
        catchupMs:
          typeof postInfo.catchupMs === 'number'
            ? postInfo.catchupMs
            : Math.max(0, Date.now() - restartStartedMs)
      })
    }
  }
}

const runWorkloadPhase = async ({
  rounds,
  schedule,
  options,
  composeBase,
  profiles,
  workspace,
  env,
  exec,
  client,
  healthySet,
  generationRef,
  rng,
  nowNs,
  ledgerTag,
  objPrefix,
  checkIf275Logs
}) => {
  const ledger = new WriteLedger({
    namespace: namespaceCreate(ledgerTag)
  })
  const consensusSamples = []
  const processExits = []
  const rejoins = []
  const expectedObjects = []
  const observedObjects = []
  const executedFaults = []

  for (let round = 1; round <= rounds; round += 1) {
    for (const fault of schedule) {
      if (fault.round !== round) continue
      await runFaultEvent({
        fault,
        composeBase,
        profiles,
        serviceNames: workspace.serviceNames,
        serviceIps: workspace.serviceIps,
        env,
        networkName: workspace.networkName,
        exec,
        client,
        healthySet,
        generationRef,
        rejoins,
        processExits,
        ledger,
        nowNs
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
    const startedAtNs = nowNs()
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

    let writeRes = null
    let transportErr = null
    try {
      writeRes = await client.write({
        node: targetNode,
        op,
        key,
        value: payload,
        expected: currentVal,
        hasExpected,
        generation: generationRef.value,
        seq
      })
    } catch (err) {
      if (err?.isTransportError === true) {
        transportErr = err
      } else {
        throw err
      }
    }
    const finishedAtNs = nowNs()
    if (transportErr) {
      ledger.recordAmbiguous(seq, {
        reason: transportErr?.message ?? 'transport_error',
        finishedAtNs
      })
    } else if (writeRes.ok) {
      const resolvedAck = resolveServerWriteAck(writeRes)
      ledger.commitAck(seq, {
        ...resolvedAck,
        finishedAtNs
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

    if (round === 1 || round % 10 === 0 || round === rounds) {
      const reader = healthyList[round % healthyList.length]
      const readRes = await client.pointRead({ node: reader, key })
      ledger.recordPointRead({
        key,
        present: Boolean(readRes.present),
        value: readRes.value ?? null,
        readerNode: reader,
        atNs: nowNs()
      })
      const objId = `${objPrefix}-${round}`
      const objPayload = Buffer.from(`object-payload-${objPrefix}-${round}-${options.seed}`)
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
    atNs: nowNs()
  })

  if (checkIf275Logs) {
    await assertIf275CleanLogs({
      exec,
      composeBase,
      env,
      serviceNames: workspace.serviceNames
    })
  }

  let serverFence = null
  if (typeof client.readFenceState === 'function') {
    const healthyNodes = [...healthySet]
    if (healthyNodes.length === 0) {
      throw new Error('no healthy nodes available to verify server fence watermark')
    }
    const snapshot = ledger.snapshot()
    const maxAckedWm = snapshot.ops.reduce(
      (acc, item) =>
        item.state === 'acked' && typeof item.commit_watermark === 'number'
          ? Math.max(acc, item.commit_watermark)
          : acc,
      0
    )
    const states = await Promise.all(healthyNodes.map((node) => client.readFenceState({ node })))
    for (let idx = 0; idx < healthyNodes.length; idx += 1) {
      const fenceNode = healthyNodes[idx]
      const st = states[idx]
      if (!st || !Number.isFinite(st.gen) || !Number.isFinite(st.watermark)) {
        throw new Error(`missing or invalid server fence state on ${fenceNode}`)
      }
      if (st.gen < generationRef.value) {
        throw new Error(
          `server fence generation ${st.gen} lagged behind generation ${generationRef.value} on ${fenceNode}`
        )
      }
      if (st.watermark < maxAckedWm) {
        throw new Error(
          `server watermark ${st.watermark} lagged behind max acked commitWatermark ${maxAckedWm} on ${fenceNode}`
        )
      }
    }
    serverFence = states[0]
  }

  const report = {
    ledger: ledger.snapshot(),
    serverFence,
    consensusSamples,
    objects: {
      expected: expectedObjects,
      observed: observedObjects
    },
    processExits,
    rejoins
  }
  const verification = assertClusterRun(report)
  return {
    executedFaults,
    serverFence,
    verification
  }
}

// Executes the complete isolated container chaos lifecycle with guaranteed cleanup.
export const runChaos = async (rawOptions = {}, deps = {}) => {
  const scenario = rawOptions.scenario ?? 'default'
  const isIf275 = scenario === 'if275'
  const workerCoreCnt = rawOptions.workerCores ?? (isIf275 ? 2 : 1)
  const shardCount = rawOptions.shards ?? (isIf275 ? 16 : 4)
  const noFaults = Boolean(rawOptions.noFaults)
  const baselineRounds = noFaults ? 0 : (rawOptions.baselineRounds ?? 0)
  const options = {
    nodes: rawOptions.nodes ?? 3,
    rounds: rawOptions.rounds ?? 100,
    noFaults,
    baselineRounds,
    scenario,
    workerCoreCnt,
    shardCount,
    s3Port: rawOptions.s3Port ?? 9010,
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
    shardCount: options.shardCount,
    s3Port: options.s3Port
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
  const pgPassword = rawOptions.pgPassword ?? process.env.CHAOS_PG_PASSWORD ?? 'chaos-test-pw'
  const env = {
    CHAOS_CONF_DIR: workspace.confDir,
    COMPOSE_PROJECT_NAME: workspace.project,
    CHAOS_PG_PASSWORD: pgPassword
  }
  const client =
    deps.clientFactory?.({ workspace, options, exec, composeBase, env }) ??
    createContainerProbeClient({
      exec,
      composeBase,
      env,
      compactorNames: workspace.compactorNames,
      keyspacePrefix: workspace.keyspacePrefix,
      pgPassword,
      adminToken: rawOptions.adminToken ?? process.env.ANYDB_API_TOKEN ?? null,
      s3Dsn: rawOptions.s3Dsn ?? process.env.ANYDB_S3_DSN ?? null,
      s3Endpoint: rawOptions.s3Endpoint ?? process.env.ANYDB_S3_ENDPOINT ?? null,
      s3Endpoints: rawOptions.s3Endpoints ?? null,
      s3Port: options.s3Port,
      s3AccessKey:
        rawOptions.s3AccessKey ??
        process.env.AWS_ACCESS_KEY_ID ??
        process.env.ANYDB_S3_ACCESS_KEY ??
        null,
      s3SecretKey:
        rawOptions.s3SecretKey ??
        process.env.AWS_SECRET_ACCESS_KEY ??
        process.env.ANYDB_S3_SECRET_KEY ??
        null,
      s3Bucket: rawOptions.s3Bucket ?? process.env.ANYDB_S3_BUCKET ?? null,
      verifyS3: rawOptions.verifyS3 ?? true,
      verifyS3Endpoint: rawOptions.verifyS3Endpoint ?? null
    })

  const nowNs = createMonotonicClock()
  const healthySet = new Set(workspace.serviceNames)
  const generationRef = { value: 1 }
  const schedule = buildFaultSchedule(options.rounds, options)
  const upTargets =
    options.nodes === 4 ? [...workspace.serviceNames, ...workspace.compactorNames] : []
  let failed = false
  let downErr = null
  let summary = null

  try {
    await exec([...composeBase, ...profiles, 'up', '-d', '--wait', ...upTargets], { env })
    await client.waitReady([...workspace.serviceNames, ...workspace.compactorNames])

    let baseline = null
    if (options.baselineRounds > 0) {
      const baselinePhase = await runWorkloadPhase({
        rounds: options.baselineRounds,
        schedule: [],
        options,
        composeBase,
        profiles,
        workspace,
        env,
        exec,
        client,
        healthySet,
        generationRef,
        rng: mulberry32((options.seed ^ 0x9e3779b9) >>> 0),
        nowNs,
        ledgerTag: `chaos-${options.nodes}-baseline`,
        objPrefix: 'baseline-obj',
        checkIf275Logs: false
      })
      baseline = {
        rounds: options.baselineRounds,
        faultsInjected: 0,
        metrics: baselinePhase.verification.metrics
      }
    }

    const mainPhase = await runWorkloadPhase({
      rounds: options.rounds,
      schedule,
      options,
      composeBase,
      profiles,
      workspace,
      env,
      exec,
      client,
      healthySet,
      generationRef,
      rng: mulberry32(options.seed),
      nowNs,
      ledgerTag: `chaos-${options.nodes}`,
      objPrefix: 'obj',
      checkIf275Logs: isIf275
    })

    if (options.noFaults) {
      baseline = {
        rounds: options.rounds,
        faultsInjected: 0,
        metrics: mainPhase.verification.metrics
      }
    } else if (baseline) {
      baseline.comparison = {
        throughputRatio: ratioOrNull(
          mainPhase.verification.metrics?.throughput_ops_sec,
          baseline.metrics?.throughput_ops_sec
        ),
        p50Ratio: ratioOrNull(
          mainPhase.verification.metrics?.latency_ns?.p50,
          baseline.metrics?.latency_ns?.p50
        ),
        p95Ratio: ratioOrNull(
          mainPhase.verification.metrics?.latency_ns?.p95,
          baseline.metrics?.latency_ns?.p95
        ),
        p99Ratio: ratioOrNull(
          mainPhase.verification.metrics?.latency_ns?.p99,
          baseline.metrics?.latency_ns?.p99
        )
      }
    }

    summary = {
      ok: true,
      project: workspace.project,
      nodes: options.nodes,
      rounds: options.rounds,
      noFaults: options.noFaults,
      comparisonGroup: options.noFaults
        ? 'baseline'
        : options.baselineRounds > 0
          ? 'faults_with_baseline'
          : 'faults',
      faultRounds: options.noFaults ? 0 : options.rounds,
      baselineRounds: options.noFaults ? options.rounds : options.baselineRounds,
      baseline,
      scenario: options.scenario,
      workerCoreCnt: options.workerCoreCnt,
      shardCount: options.shardCount,
      haCompact: options.haCompact,
      executedFaults: mainPhase.executedFaults,
      serverFence: mainPhase.serverFence,
      verification: mainPhase.verification,
      cleanupDone: true
    }
  } catch (err) {
    failed = true
    throw err
  } finally {
    await client.close?.()
    const shouldKeep = failed && options.keepOnFail
    if (!shouldKeep) {
      try {
        await exec([...composeBase, ...ALL_PROFILE_ARGS, 'down', '-v', '--remove-orphans'], { env })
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
