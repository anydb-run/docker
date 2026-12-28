// DbGate web console panel plugin for PostgreSQL, MariaDB, and Valkey.

import { langResolveSet } from '../lib/lang.js'
import { containerLogCheck, probeExecAppend } from '../lib/panel.js'

export const PANEL_ID = 'dbgate',
  PANEL_NAME = 'DbGate',
  PANEL_ORDER = 1,
  PANEL_PORT_KEY = 'DBGATE_PORT',
  PANEL_TAG_KEY = 'DBGATE_TAG',
  PANEL_TAG_DEFAULT = 'latest',
  PANEL_LANG_KEY = 'DBGATE_LANG',
  PANEL_DIR_LI = ['dbgate']

const CONTAINER = 'anydb-dbgate',
  POLL_ATTEMPT_CNT = 20,
  POLL_DELAY_MS = 500,
  LOG_ERR_RE = /"level":(50|60)/,
  LOG_IGNORE_RE = /has no valid access policy/,
  DBGATE_LANG_SET = new Set([
    'en',
    'cs',
    'sk',
    'de',
    'fr',
    'zh',
    'es',
    'pt',
    'it',
    'ja',
    'ko'
  ]),
  apiJson = async (url, token = '', body_text = '') => {
    const headers = {},
      init = { method: body_text ? 'POST' : 'GET', headers }
    if (token) {
      headers.Authorization = 'Bearer ' + token
    }
    if (body_text) {
      headers['Content-Type'] = 'application/json'
      init.body = body_text
    }
    const res = await fetch(url, init)
    if (!res.ok) {
      throw new Error(url + ' HTTP ' + res.status)
    }
    return res.json()
  },
  pluginProbeScript = (pg_pass, maria_user, maria_pass, valkey_pass) =>
    [
      'const main = async () => {',
      '  require("/home/dbgate-docker/bundle.js");',
      '  const pgMod = require("/home/dbgate-docker/plugins/dbgate-plugin-postgres/dist/backend.js");',
      '  const myMod = require("/home/dbgate-docker/plugins/dbgate-plugin-mysql/dist/backend.js");',
      '  const rdMod = require("/home/dbgate-docker/plugins/dbgate-plugin-redis/dist/backend.js");',
      '  const check_li = [];',
      '  const push = (name, ok, detail = "") => check_li.push([name, ok, detail]);',
      '  const pgD = pgMod.drivers.find((d) => d.engine === "postgres@dbgate-plugin-postgres");',
      '  const pgPool = await pgD.connect({ engine: pgD.engine, server: "anydb", port: 5432, user: "anydb", password: ' +
        JSON.stringify(pg_pass) +
        ', database: "anydb" });',
      '  try {',
      '    const ver = await pgD.getVersion(pgPool);',
      '    push("pg:getVersion", !!ver?.version, String(ver?.versionText || ver?.version || ""));',
      '    const db_li = await pgD.listDatabases(pgPool);',
      '    push("pg:listDatabases", db_li.some((d) => d.name === "anydb"), "count=" + db_li.length);',
      '    await pgD.query(pgPool, "DROP TABLE IF EXISTS _anydb_dbgate_probe");',
      '    await pgD.query(pgPool, "CREATE TABLE _anydb_dbgate_probe (id INT PRIMARY KEY, label TEXT NOT NULL)");',
      '    await pgD.query(pgPool, "INSERT INTO _anydb_dbgate_probe VALUES (1, \'ok\')");',
      '    const meta = await pgD.analyseFull(pgPool);',
      '    const tbl = (meta.tables || []).find((t) => t.pureName === "_anydb_dbgate_probe");',
      '    push("pg:analyseFull", !!tbl && (tbl.columns || []).length === 2, "tables=" + (meta.tables || []).length);',
      '    await pgD.query(pgPool, "DROP TABLE IF EXISTS _anydb_dbgate_probe");',
      '  } finally { await pgD.close(pgPool); }',
      '  const myD = myMod.drivers.find((d) => d.engine === "mariadb@dbgate-plugin-mysql");',
      '  const myPool = await myD.connect({ engine: myD.engine, server: "anydb", port: 3306, user: ' +
        JSON.stringify(maria_user) +
        ', password: ' +
        JSON.stringify(maria_pass) +
        ', database: "anydb" });',
      '  try {',
      '    const ver = await myD.getVersion(myPool);',
      '    push("mariadb:getVersion", !!ver?.version, String(ver?.versionText || ver?.version || ""));',
      '    const db_li = await myD.listDatabases(myPool);',
      '    const db_names = db_li.map((d) => d.name);',
      '    push("mariadb:listDatabases", db_li.some((d) => d.name === "anydb") && db_names.length === new Set(db_names).size, "dbs=" + db_names.join(","));',
      '    await myD.query(myPool, "DROP TABLE IF EXISTS _anydb_dbgate_probe");',
      '    await myD.query(myPool, "CREATE TABLE _anydb_dbgate_probe (id INT PRIMARY KEY, label VARCHAR(64) NOT NULL)");',
      '    await myD.query(myPool, "INSERT INTO _anydb_dbgate_probe VALUES (1, \'ok\')");',
      '    const meta = await myD.analyseFull(myPool);',
      '    const tbl = (meta.tables || []).find((t) => t.pureName === "_anydb_dbgate_probe");',
      '    push("mariadb:analyseFull", !!tbl && (tbl.columns || []).length === 2, "tables=" + (meta.tables || []).length);',
      '    await myD.query(myPool, "DROP TABLE IF EXISTS _anydb_dbgate_probe");',
      '  } finally { await myD.close(myPool); }',
      '  const rdD = rdMod.drivers.find((d) => d.engine === "redis@dbgate-plugin-redis");',
      '  const rdPool = await rdD.connect({ engine: rdD.engine, server: "anydb", port: 6379, password: ' +
        JSON.stringify(valkey_pass) +
        ' });',
      '  try {',
      '    const ver = await rdD.getVersion(rdPool);',
      '    push("valkey:getVersion", !!ver?.version, String(ver?.versionText || ver?.version || ""));',
      '    const db_li = await rdD.listDatabases(rdPool);',
      '    push("valkey:listDatabases", Array.isArray(db_li) && db_li.length > 0, "count=" + db_li.length);',
      '    await rdD.callMethod(rdPool, "set", ["_anydb_dbgate_probe", "ok"]);',
      '    const val = await rdD.callMethod(rdPool, "get", ["_anydb_dbgate_probe"]);',
      '    await rdD.callMethod(rdPool, "del", ["_anydb_dbgate_probe"]);',
      '    push("valkey:set_get_del", val === "ok", String(val));',
      '  } finally { await rdD.close(rdPool); }',
      '  process.stdout.write("PROBE_JSON:" + JSON.stringify(check_li) + "\\n");',
      '};',
      'main().catch((e) => { console.error(e); process.exit(1); });'
    ].join('\n')

export const langResolve = (override = '') =>
    langResolveSet(override, DBGATE_LANG_SET, 'en'),
  extraEnvSpecLi = () => [],
  composeLineLi = () => [
    '  dbgate:',
    '    image: dbgate/dbgate:${DBGATE_TAG:-latest}',
    '    container_name: ' + CONTAINER,
    '    restart: unless-stopped',
    '    networks:',
    '      - anydb-net',
    '    depends_on:',
    '      anydb:',
    '        condition: service_healthy',
    '    ports:',
    "      - '127.0.0.1:${DBGATE_PORT:-8081}:3000'",
    '    environment:',
    "      LANGUAGE: '${DBGATE_LANG:-en}'",
    "      CONNECTIONS: 'pg,mariadb,valkey'",
    "      LABEL_pg: 'AnyDB PostgreSQL'",
    "      ENGINE_pg: 'postgres@dbgate-plugin-postgres'",
    '      SERVER_pg: anydb',
    "      PORT_pg: '5432'",
    '      USER_pg: anydb',
    "      PASSWORD_pg: '${ANYDB_POSTGRESQL_PASSWORD:-secret}'",
    '      CONNECTION_pg_defaultDatabase: anydb',
    "      LABEL_mariadb: 'AnyDB MariaDB'",
    "      ENGINE_mariadb: 'mariadb@dbgate-plugin-mysql'",
    '      SERVER_mariadb: anydb',
    "      PORT_mariadb: '3306'",
    "      USER_mariadb: '${ANYDB_MARIADB_USER:-anydb}'",
    "      PASSWORD_mariadb: '${ANYDB_MARIADB_PASSWORD:-secret}'",
    '      CONNECTION_mariadb_defaultDatabase: anydb',
    "      LABEL_valkey: 'AnyDB Valkey'",
    "      ENGINE_valkey: 'redis@dbgate-plugin-redis'",
    '      SERVER_valkey: anydb',
    "      PORT_valkey: '6379'",
    "      PASSWORD_valkey: '${ANYDB_VALKEY_PASSWORD:-secret}'",
    '    volumes:',
    '      - ../data/dbgate:/root/.dbgate'
  ],
  readyUrl = (port) => 'http://127.0.0.1:' + port + '/',
  openUrl = (port) => 'http://127.0.0.1:' + port + '/',
  probeRun = async (ctx, env_map) => {
    const base_url = openUrl(env_map.get(PANEL_PORT_KEY)),
      check_li = [],
      cfg = await apiJson(base_url + 'config/get', '', '{}'),
      expected_lang = env_map.get(PANEL_LANG_KEY)
    check_li.push([
      'http:config_lang',
      cfg.preferrendLanguage === expected_lang,
      'got=' + cfg.preferrendLanguage + ' want=' + expected_lang
    ])
    const login = await apiJson(
        base_url + 'auth/login',
        '',
        '{"amoid":"none"}'
      ),
      token = login.accessToken || ''
    check_li.push(['http:auth_login', token.length > 0, ''])
    const conn_li = await apiJson(base_url + 'connections/list', token, '{}')
    check_li.push([
      'http:connections',
      Array.isArray(conn_li) && conn_li.length === 3,
      'count=' + (Array.isArray(conn_li) ? conn_li.length : 0)
    ])

    for (const cid of ['pg', 'mariadb']) {
      await apiJson(
        base_url + 'server-connections/refresh',
        token,
        JSON.stringify({ conid: cid, keepOpen: true })
      )
      await apiJson(
        base_url + 'database-connections/refresh',
        token,
        JSON.stringify({ conid: cid, database: 'anydb', keepOpen: true })
      )
      let ver = null,
        db_li = []
      for (let attempt = 0; attempt < POLL_ATTEMPT_CNT; ++attempt) {
        ver = await apiJson(
          base_url + 'server-connections/version',
          token,
          JSON.stringify({ conid: cid })
        )
        db_li = await apiJson(
          base_url + 'server-connections/list-databases',
          token,
          JSON.stringify({ conid: cid })
        )
        if (ver?.version && Array.isArray(db_li) && db_li.length > 0) {
          break
        }
        await Bun.sleep(POLL_DELAY_MS)
      }
      const name_li = Array.isArray(db_li) ? db_li.map((d) => d.name) : [],
        unique_ok =
          name_li.includes('anydb') &&
          new Set(name_li).size === name_li.length
      check_li.push([
        'http:' + cid + '_version',
        Boolean(ver?.version),
        String(ver?.versionText || ver?.version || 'null')
      ])
      check_li.push([
        'http:' + cid + '_databases_unique',
        unique_ok,
        name_li.join(',')
      ])
      const st = await apiJson(
        base_url + 'database-connections/structure',
        token,
        JSON.stringify({ conid: cid, database: 'anydb' })
      )
      check_li.push([
        'http:' + cid + '_structure',
        Array.isArray(st?.tables) && !st?.errorMessage,
        st?.errorMessage || 'tables=' + (st?.tables?.length ?? 0)
      ])
    }

    const pg_q = await apiJson(
      base_url + 'database-connections/query-data',
      token,
      '{"conid":"pg","database":"anydb","sql":"SELECT 1 AS ok"}'
    )
    check_li.push([
      'http:pg_query',
      pg_q?.rows?.[0]?.ok === 1,
      JSON.stringify(pg_q?.rows?.[0] ?? pg_q)
    ])
    const maria_q = await apiJson(
      base_url + 'database-connections/query-data',
      token,
      '{"conid":"mariadb","database":"anydb","sql":"SELECT 1 AS ok"}'
    )
    check_li.push([
      'http:mariadb_query',
      Number(maria_q?.rows?.[0]?.ok) === 1,
      JSON.stringify(maria_q?.rows?.[0] ?? maria_q)
    ])

    await apiJson(
      base_url + 'database-connections/refresh',
      token,
      '{"conid":"valkey","database":"db0","keepOpen":true}'
    )
    await apiJson(
      base_url + 'database-connections/call-method',
      token,
      '{"conid":"valkey","database":"db0","method":"set","args":["_anydb_dbgate_http_probe","ok"]}'
    )
    const valkey_get = await apiJson(
        base_url + 'database-connections/call-method',
        token,
        '{"conid":"valkey","database":"db0","method":"get","args":["_anydb_dbgate_http_probe"]}'
      ),
      valkey_keys = await apiJson(
        base_url + 'database-connections/call-method',
        token,
        '{"conid":"valkey","database":"db0","method":"keys","args":["*"]}'
      )
    await apiJson(
      base_url + 'database-connections/call-method',
      token,
      '{"conid":"valkey","database":"db0","method":"del","args":["_anydb_dbgate_http_probe"]}'
    )
    check_li.push([
      'http:valkey_roundtrip',
      valkey_get === 'ok' && Array.isArray(valkey_keys),
      'get=' + JSON.stringify(valkey_get) + ' keys=' + (Array.isArray(valkey_keys) ? valkey_keys.length : valkey_keys?.errorMessage)
    ])

    const script = pluginProbeScript(
      env_map.get('ANYDB_POSTGRESQL_PASSWORD'),
      env_map.get('ANYDB_MARIADB_USER'),
      env_map.get('ANYDB_MARIADB_PASSWORD'),
      env_map.get('ANYDB_VALKEY_PASSWORD')
    )
    probeExecAppend(ctx, CONTAINER, ['node', '-e', script], check_li)
    containerLogCheck(ctx, CONTAINER, LOG_ERR_RE, check_li, LOG_IGNORE_RE)

    const passed = check_li.filter((item) => item[1]).length
    return [passed, check_li]
  }
