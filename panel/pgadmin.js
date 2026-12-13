// pgAdmin 4 web console panel plugin for PostgreSQL.

import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { execRun } from '../lib/docker.js'
import { valOrDefault, valOrSecret } from '../lib/env.js'
import { langResolveMapped } from '../lib/lang.js'
import { probeExecAppend } from '../lib/panel.js'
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
      '            cur.execute("DROP TABLE IF EXISTS _anydb_pgadmin_probe")',
      '            cur.execute("CREATE TABLE _anydb_pgadmin_probe (id INT PRIMARY KEY, note TEXT)")',
      '            cur.execute("INSERT INTO _anydb_pgadmin_probe VALUES (1, \'ok\')")',
      '            toid = cur.execute("SELECT oid FROM pg_class WHERE relname=\'_anydb_pgadmin_probe\'").fetchone()[0]',
      '            col_sql = env.get_template("columns/sql/default/nodes.sql").render(tid=toid)',
      '            cols = cur.execute(col_sql).fetchall()',
      '            add("tpl:columns", len(cols) == 2, "cols=" + str(len(cols)))',
      '            cur.execute("DROP TABLE IF EXISTS _anydb_pgadmin_probe")',
      '            conn.commit()',
      '        except Exception as err:',
      '            conn.rollback()',
      '            add("tpl:columns", False, err)',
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
    '      - ./data/pgadmin/servers.json:/pgadmin4/servers.json:ro',
    '      - ./data/pgadmin:/var/lib/pgadmin'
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

    const passed = check_li.filter((item) => item[1]).length
    return [passed, check_li]
  }
