// pgAdmin 4 web console panel plugin for PostgreSQL.

import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { execCapture, execRun } from '../lib/docker.js'
import { valOrDefault, valOrSecret } from '../lib/env.js'
import { langResolveMapped } from '../lib/lang.js'
import { containerLogCheck, probeExecAppend } from '../lib/panel.js'
import { DATA_DIR } from '../lib/path.js'

export const PANEL_ID = 'pgadmin',
  PANEL_NAME = 'pgAdmin',
  PANEL_ORDER = 2,
  PANEL_PORT_KEY = 'PGADMIN_PORT',
  PANEL_TAG_KEY = 'PGADMIN_TAG',
  PANEL_TAG_DEFAULT = 'latest',
  PANEL_LANG_KEY = 'PGADMIN_LANG',
  PANEL_DIR_LI = ['pgadmin']

const CONTAINER = 'anydb-pgadmin',
  PGADMIN_ZH = ['zh_Hans_CN', 'zh_Hant_TW'],
  HTTP_PROBE_TABLE = '_anydb_pgadmin_http_probe',
  LOG_ERR_RE =
    /Traceback \(most recent call last\)|ERROR\tpgadmin|500 INTERNAL SERVER ERROR/,
  pgHttpJson = async (base_url, path, cookie, csrf, body_obj = null) => {
    const headers = {}
    if (cookie) {
      headers.Cookie = cookie
    }
    if (csrf) {
      headers['X-pgA-CSRFToken'] = csrf
    }
    const init = {
      method: body_obj === null ? 'GET' : 'POST',
      headers
    }
    if (body_obj !== null) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body_obj)
    }
    const res = await fetch(base_url + path, init),
      text = await res.text()
    try {
      return [res.ok, res.status, JSON.parse(text), text]
    } catch {
      return [res.ok, res.status, null, text]
    }
  },
  pgTempTableSql = (pg_pass, sql_li) =>
    [
      'import psycopg',
      'with psycopg.connect(host="anydb", port=5432, user="anydb", password=' +
        JSON.stringify(pg_pass) +
        ', dbname="anydb") as conn:',
      ...sql_li.map((sql) => '    conn.execute(' + JSON.stringify(sql) + ')'),
      '    conn.commit()'
    ].join('\n'),
  SERVERS_JSON = JSON.stringify(
    {
      Servers: {
        1: {
          Name: 'AnyDB',
          Group: 'Servers',
          Host: 'anydb',
          Port: 5432,
          MaintenanceDB: 'anydb',
          Username: 'anydb',
          SSLMode: 'prefer',
          PasswordExecCommand: 'printenv ANYDB_POSTGRESQL_PASSWORD',
          ConnectionParameters: {
            sslmode: 'prefer',
            connect_timeout: 10
          }
        }
      }
    },
    null,
    2
  ),
  pyProbeScript = (pg_pass, expected_lang) =>
    [
      'import json, os, sqlite3, jinja2, psycopg',
      'checks = []',
      'def add(name, ok, detail=""):',
      '    checks.append([name, bool(ok), str(detail)])',
      'db = sqlite3.connect("/var/lib/pgadmin/pgadmin4.db")',
      'srv = db.execute("SELECT name, host, port FROM server WHERE host=\'anydb\'").fetchall()',
      'add("sqlite:server", len(srv) >= 1, repr(srv))',
      'pref = db.execute("SELECT p.value FROM user_preferences p JOIN preferences pr ON pr.id=p.pid WHERE pr.name=\'user_language\'").fetchone()',
      'add("sqlite:user_language", bool(pref and pref[0] == ' +
        JSON.stringify(expected_lang) +
        '), repr(pref))',
      'root = "/pgadmin4/pgadmin/browser/server_groups/servers"',
      'def qt_literal(v, conn=None):',
      '    if isinstance(v, (int, float)): return str(v)',
      '    return "\'" + str(v).replace("\'", "\'\'") + "\'"',
      'def qt_ident(conn, *vals):',
      '    return ".".join(\'"\' + str(v).replace(\'"\', \'""\') + \'"\' for v in vals)',
      'env = jinja2.Environment(loader=jinja2.FileSystemLoader([',
      '    root + "/databases/schemas/templates",',
      '    root + "/databases/schemas/tables/templates",',
      '    root + "/databases/schemas/views/templates",',
      '    root + "/databases/schemas/sequences/templates",',
      '    root + "/databases/templates",',
      '    root + "/roles/templates",',
      '    root + "/templates",',
      ']))',
      'env.filters["qtLiteral"] = qt_literal',
      'env.filters["qtIdent"] = qt_ident',
      'with psycopg.connect(host="anydb", port=5432, user="anydb", password=' +
        JSON.stringify(pg_pass) +
        ', dbname="anydb") as conn:',
      '    with conn.cursor() as cur:',
      '        pub_oid = cur.execute("SELECT oid FROM pg_namespace WHERE nspname=\'public\'").fetchone()[0]',
      '        tpl_cases = [',
      '            ("tpl:databases", "databases/sql/default/nodes.sql", {"show_system_objects": False, "last_system_oid": 0}),',
      '            ("tpl:schemas", "schemas/pg/default/sql/nodes.sql", {"show_sysobj": False}),',
      '            ("tpl:tables", "tables/sql/default/nodes.sql", {"scid": pub_oid}),',
      '            ("tpl:views", "views/pg/default/sql/nodes.sql", {"scid": pub_oid}),',
      '            ("tpl:sequences", "sequences/sql/default/nodes.sql", {"scid": pub_oid}),',
      '            ("tpl:roles", "roles/sql/default/nodes.sql", {}),',
      '        ]',
      '        for name, path, ctx in tpl_cases:',
      '            try:',
      '                sql = env.get_template(path).render(**ctx)',
      '                rows = cur.execute(sql).fetchall()',
      '                add(name, True, "rows=" + str(len(rows)))',
      '            except Exception as err:',
      '                conn.rollback()',
      '                add(name, False, err)',
      '        try:',
      '            did = cur.execute("SELECT oid FROM pg_database WHERE datname=\'anydb\'").fetchone()[0]',
      '            cur.execute("DROP TABLE IF EXISTS _anydb_pgadmin_probe")',
      '            cur.execute("CREATE TABLE _anydb_pgadmin_probe (id INT PRIMARY KEY, note TEXT)")',
      '            cur.execute("INSERT INTO _anydb_pgadmin_probe VALUES (1, \'ok\')")',
      '            toid = cur.execute("SELECT oid FROM pg_class WHERE relname=\'_anydb_pgadmin_probe\'").fetchone()[0]',
      '            col_sql = env.get_template("columns/sql/default/nodes.sql").render(tid=toid)',
      '            cols = cur.execute(col_sql).fetchall()',
      '            add("tpl:columns", len(cols) == 2, "cols=" + str(len(cols)))',
      '            tbl_prop_sql = env.get_template("tables/sql/default/properties.sql").render(did=did, scid=pub_oid, tid=toid, datlastsysoid=0)',
      '            tbl_props = cur.execute(tbl_prop_sql).fetchall()',
      '            add("tpl:table_properties", len(tbl_props) == 1, "rows=" + str(len(tbl_props)))',
      '            acl_sql = env.get_template("tables/sql/default/acl.sql").render(scid=pub_oid, tid=toid)',
      '            acl_empty = cur.execute(acl_sql).fetchall()',
      '            add("tpl:table_acl_empty", len(acl_empty) == 0, "rows=" + str(len(acl_empty)))',
      '            cur.execute("GRANT SELECT ON _anydb_pgadmin_probe TO PUBLIC")',
      '            cur.execute("GRANT INSERT, UPDATE ON _anydb_pgadmin_probe TO anydb WITH GRANT OPTION")',
      '            acl_granted = cur.execute(acl_sql).fetchall()',
      '            add("tpl:table_acl_granted", len(acl_granted) == 2 and {row[1] for row in acl_granted} == {"PUBLIC", "anydb"}, repr(acl_granted))',
      '            cur.execute("DROP TABLE IF EXISTS _anydb_pgadmin_probe")',
      '            conn.commit()',
      '        except Exception as err:',
      '            conn.rollback()',
      '            add("tpl:columns_and_table_props", False, err)',
      'print("PROBE_JSON:" + json.dumps(checks))'
    ].join('\n')

export const langResolve = (override = '') =>
    langResolveMapped(override, PGADMIN_ZH),
  extraEnvSpecLi = () => [
    ['PGADMIN_EMAIL', valOrDefault('admin@anydb.dev')],
    ['PGADMIN_DEFAULT_PASSWORD', valOrSecret]
  ],
  composeLineLi = () => [
    '  pgadmin:',
    '    image: dpage/pgadmin4:${PGADMIN_TAG:-latest}',
    '    container_name: ' + CONTAINER,
    "    user: '0:0'",
    '    restart: unless-stopped',
    '    networks:',
    '      - anydb-net',
    '    depends_on:',
    '      anydb:',
    '        condition: service_healthy',
    '    ports:',
    "      - '127.0.0.1:${PGADMIN_PORT:-8082}:80'",
    '    environment:',
    "      PGADMIN_DEFAULT_EMAIL: '${PGADMIN_EMAIL:-admin@anydb.dev}'",
    "      PGADMIN_DEFAULT_PASSWORD: '${PGADMIN_DEFAULT_PASSWORD:-anydb}'",
    "      ANYDB_POSTGRESQL_PASSWORD: '${ANYDB_POSTGRESQL_PASSWORD:-secret}'",
    "      PGADMIN_CONFIG_SERVER_MODE: 'False'",
    "      PGADMIN_CONFIG_MASTER_PASSWORD_REQUIRED: 'False'",
    "      PGADMIN_CONFIG_UPGRADE_CHECK_ENABLED: 'False'",
    "      PGADMIN_REPLACE_SERVERS_ON_STARTUP: 'True'",
    "      PGADMIN_DISABLE_POSTFIX: '1'",
    '    volumes:',
    '      - ../data/pgadmin/servers.json:/pgadmin4/servers.json:ro',
    '      - ../data/pgadmin:/var/lib/pgadmin'
  ],
  beforeUp = async () => {
    const srv_path = join(DATA_DIR, 'pgadmin', 'servers.json')
    await Bun.write(srv_path, SERVERS_JSON + '\n')
    await chmod(srv_path, 0o644)
  },
  readyUrl = (port) => 'http://127.0.0.1:' + port + '/misc/ping',
  openUrl = (port) => 'http://127.0.0.1:' + port + '/',
  afterReady = async (ctx, env_map) => {
    await execRun(
      ctx,
      CONTAINER,
      [
        '/venv/bin/python3',
        '-W',
        'ignore::SyntaxWarning',
        '/pgadmin4/setup.py',
        'set-prefs',
        'pgadmin4@pgadmin.org',
        'misc:user_interface:user_language=' + env_map.get(PANEL_LANG_KEY),
        '--sqlite-path',
        '/var/lib/pgadmin/pgadmin4.db'
      ],
      'pgAdmin language config',
      '5050'
    )
  },
  probeRun = async (ctx, env_map) => {
    const check_li = [],
      ping_res = await fetch(readyUrl(env_map.get(PANEL_PORT_KEY))),
      ping_text = (await ping_res.text()).trim()
    check_li.push([
      'http:ping',
      ping_res.ok && ping_text === 'PING',
      'status=' + ping_res.status + ' body=' + ping_text
    ])

    const script = pyProbeScript(
      env_map.get('ANYDB_POSTGRESQL_PASSWORD'),
      env_map.get(PANEL_LANG_KEY)
    )
    probeExecAppend(
      ctx,
      CONTAINER,
      ['/venv/bin/python3', '-W', 'ignore::SyntaxWarning', '-c', script],
      check_li
    )

    const base_url = openUrl(env_map.get(PANEL_PORT_KEY)).slice(0, -1),
      pg_pass = env_map.get('ANYDB_POSTGRESQL_PASSWORD'),
      browser_res = await fetch(base_url + '/browser/'),
      set_cookie = browser_res.headers.get('set-cookie') || '',
      cookie = set_cookie
        .split(/,(?=[^;]+=)/)
        .map((part) => part.split(';')[0].trim())
        .filter(Boolean)
        .join('; '),
      utils_res = await fetch(
        base_url + '/browser/js/utils.js',
        cookie ? { headers: { Cookie: cookie } } : {}
      ),
      utils_text = await utils_res.text(),
      csrf_m = utils_text.match(
        /csrf_token['"\]]*\s*[:=]\s*['"]([^'"]+)['"]/
      ),
      csrf = csrf_m ? csrf_m[1] : ''
    check_li.push([
      'http:csrf_session',
      browser_res.ok && utils_res.ok && csrf.length > 0,
      'csrf_len=' + csrf.length
    ])

    const [setup_code, setup_out, setup_err] = execCapture(ctx, CONTAINER, [
      '/venv/bin/python3',
      '-W',
      'ignore::SyntaxWarning',
      '-c',
      pgTempTableSql(pg_pass, [
        'DROP TABLE IF EXISTS public.' + HTTP_PROBE_TABLE,
        'CREATE TABLE public.' +
          HTTP_PROBE_TABLE +
          ' (id INT PRIMARY KEY, note TEXT)'
      ])
    ])
    check_li.push([
      'http:probe_table_setup',
      setup_code === 0,
      setup_code === 0
        ? 'ok'
        : `code=${setup_code} err=${(setup_err || setup_out).trim()}`
    ])
    try {
      const [c_ok, c_st, c_json] = await pgHttpJson(
        base_url,
        '/browser/server/connect/1/1',
        cookie,
        csrf,
        {}
      )
      check_li.push([
        'http:server_connect',
        c_ok && c_json?.success === 1 && c_json?.data?.connected === true,
        'status=' + c_st + ' err=' + (c_json?.errormsg || '')
      ])

      for (const path of [
        '/browser/server/children/1/1',
        '/browser/database/nodes/1/1/',
        '/browser/role/nodes/1/1/',
        '/browser/tablespace/nodes/1/1/',
        '/dashboard/activity/1',
        '/dashboard/locks/1',
        '/dashboard/prepared/1',
        '/dashboard/config/1'
      ]) {
        const [ok, st, data] = await pgHttpJson(base_url, path, cookie, csrf),
          clean = ok && (data === null || typeof data !== 'object' || data.success !== 0)
        check_li.push([
          'http:' + path,
          clean,
          clean ? 'status=' + st : 'status=' + st + ' err=' + (data?.errormsg || '')
        ])
      }

      const [, , db_nodes] = await pgHttpJson(
          base_url,
          '/browser/database/nodes/1/1/',
          cookie,
          csrf
        ),
        anydb_node = (db_nodes?.data || []).find((node) => node.label === 'anydb'),
        did = anydb_node?._id
      if (did) {
        await pgHttpJson(
          base_url,
          '/browser/database/connect/1/1/' + did,
          cookie,
          csrf,
          {}
        )
        for (const path of [
          '/browser/database/children/1/1/' + did,
          '/browser/schema/nodes/1/1/' + did + '/',
          '/browser/extension/nodes/1/1/' + did + '/',
          '/browser/cast/nodes/1/1/' + did + '/',
          '/browser/language/nodes/1/1/' + did + '/',
          '/browser/event_trigger/nodes/1/1/' + did + '/',
          '/browser/publication/nodes/1/1/' + did + '/',
          '/browser/subscription/nodes/1/1/' + did + '/',
          '/browser/foreign_data_wrapper/nodes/1/1/' + did + '/'
        ]) {
          const [ok, st, data] = await pgHttpJson(base_url, path, cookie, csrf),
            clean = ok && (data === null || typeof data !== 'object' || data.success !== 0)
          check_li.push([
            'http:' + path,
            clean,
            clean ? 'status=' + st : 'status=' + st + ' err=' + (data?.errormsg || '')
          ])
        }

        const [, , sch_nodes] = await pgHttpJson(
            base_url,
            '/browser/schema/nodes/1/1/' + did + '/',
            cookie,
            csrf
          ),
          pub_node = (sch_nodes?.data || []).find((node) => node.label === 'public'),
          scid = pub_node?._id
        if (scid) {
          for (const path of [
            '/browser/schema/children/1/1/' + did + '/' + scid,
            '/browser/table/nodes/1/1/' + did + '/' + scid + '/',
            '/browser/view/nodes/1/1/' + did + '/' + scid + '/',
            '/browser/mview/nodes/1/1/' + did + '/' + scid + '/',
            '/browser/sequence/nodes/1/1/' + did + '/' + scid + '/',
            '/browser/function/nodes/1/1/' + did + '/' + scid + '/',
            '/browser/procedure/nodes/1/1/' + did + '/' + scid + '/',
            '/browser/trigger_function/nodes/1/1/' + did + '/' + scid + '/',
            '/browser/domain/nodes/1/1/' + did + '/' + scid + '/',
            '/browser/type/nodes/1/1/' + did + '/' + scid + '/',
            '/browser/collation/nodes/1/1/' + did + '/' + scid + '/',
            '/browser/foreign_table/nodes/1/1/' + did + '/' + scid + '/',
            '/browser/aggregate/nodes/1/1/' + did + '/' + scid + '/',
            '/browser/operator/nodes/1/1/' + did + '/' + scid + '/'
          ]) {
            const [ok, st, data] = await pgHttpJson(base_url, path, cookie, csrf),
              clean = ok && (data === null || typeof data !== 'object' || data.success !== 0)
            check_li.push([
              'http:' + path,
              clean,
              clean ? 'status=' + st : 'status=' + st + ' err=' + (data?.errormsg || '')
            ])
          }

          const [, , tbl_nodes] = await pgHttpJson(
              base_url,
              '/browser/table/nodes/1/1/' + did + '/' + scid + '/',
              cookie,
              csrf
            ),
            probe_tbl = (tbl_nodes?.data || []).find(
              (node) => node.label === HTTP_PROBE_TABLE
            ),
            tid = probe_tbl?._id
          check_li.push([
            'http:probe_table_visible',
            Boolean(tid),
            tid ? 'tid=' + tid : 'table missing from /browser/table/nodes'
          ])
          if (tid) {
            for (const path of [
              '/browser/table/children/1/1/' + did + '/' + scid + '/' + tid,
              '/browser/column/nodes/1/1/' + did + '/' + scid + '/' + tid + '/',
              '/browser/index/nodes/1/1/' + did + '/' + scid + '/' + tid + '/',
              '/browser/constraints/nodes/1/1/' + did + '/' + scid + '/' + tid + '/',
              '/browser/table/stats/1/1/' + did + '/' + scid + '/' + tid
            ]) {
              const [ok, st, data] = await pgHttpJson(
                  base_url,
                  path,
                  cookie,
                  csrf
                ),
                clean =
                  ok &&
                  (data === null ||
                    typeof data !== 'object' ||
                    data.success !== 0)
              check_li.push([
                'http:' + path,
                clean,
                clean ? 'status=' + st : 'status=' + st + ' err=' + (data?.errormsg || '')
              ])
            }
            const table_route_li = [
              [
                '/browser/table/obj/1/1/' + did + '/' + scid + '/' + tid,
                ''
              ],
              [
                '/browser/table/sql/1/1/' + did + '/' + scid + '/' + tid,
                'CREATE TABLE'
              ],
              [
                '/browser/table/select_sql/1/1/' + did + '/' + scid + '/' + tid,
                'SELECT'
              ]
            ]
            for (const [path, keyword] of table_route_li) {
              const [ok, st, data, text] = await pgHttpJson(
                  base_url,
                  path,
                  cookie,
                  csrf
                ),
                clean = ok && (data === null || typeof data !== 'object' || data.success !== 0),
                has_keyword =
                  clean &&
                  text.includes(HTTP_PROBE_TABLE) &&
                  (keyword === '' || text.includes(keyword))
              check_li.push([
                'http:' + path,
                has_keyword,
                has_keyword
                  ? 'status=' + st + ' keyword=' + (keyword || 'probe_table')
                  : 'status=' + st + ' err=' + (data?.errormsg || 'missing keyword')
              ])
            }
          }
        }
      }
    } finally {
      execCapture(ctx, CONTAINER, [
        '/venv/bin/python3',
        '-W',
        'ignore::SyntaxWarning',
        '-c',
        pgTempTableSql(pg_pass, ['DROP TABLE IF EXISTS public.' + HTTP_PROBE_TABLE])
      ])
    }

    containerLogCheck(ctx, CONTAINER, LOG_ERR_RE, check_li)

    const passed = check_li.filter((item) => item[1]).length
    return [passed, check_li]
  }
