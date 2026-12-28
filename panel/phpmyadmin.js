// phpMyAdmin web console panel plugin for MariaDB.

import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { execCapture } from '../lib/docker.js'
import { langResolveMapped } from '../lib/lang.js'
import { containerLogCheck, probeExecAppend } from '../lib/panel.js'
import { DATA_DIR } from '../lib/path.js'

export const PANEL_ID = 'phpmyadmin',
  PANEL_NAME = 'phpMyAdmin',
  PANEL_ORDER = 3,
  PANEL_PORT_KEY = 'PHPMYADMIN_PORT',
  PANEL_TAG_KEY = 'PHPMYADMIN_TAG',
  PANEL_TAG_DEFAULT = 'latest',
  PANEL_LANG_KEY = 'PHPMYADMIN_LANG',
  PANEL_DIR_LI = ['phpmyadmin']

const CONTAINER = 'anydb-phpmyadmin',
  PMA_ZH = ['zh_CN', 'zh_TW'],
  HTTP_MIN_LEN = 5000,
  SERVER_ROUTE_LI = [
    '/',
    '/index.php?route=/server/databases',
    '/index.php?route=/server/sql',
    '/index.php?route=/server/status',
    '/index.php?route=/server/status/processes',
    '/index.php?route=/server/status/queries',
    '/index.php?route=/server/status/variables',
    '/index.php?route=/server/status/advisor',
    '/index.php?route=/server/privileges',
    '/index.php?route=/server/engines',
    '/index.php?route=/server/plugins',
    '/index.php?route=/server/variables',
    '/index.php?route=/server/collations',
    '/index.php?route=/server/export',
    '/index.php?route=/server/import',
    '/index.php?route=/server/replication'
  ],
  DB_ROUTE_LI = [
    '/index.php?route=/database/structure&db=anydb',
    '/index.php?route=/database/sql&db=anydb',
    '/index.php?route=/database/search&db=anydb',
    '/index.php?route=/database/export&db=anydb',
    '/index.php?route=/database/import&db=anydb',
    '/index.php?route=/database/operations&db=anydb',
    '/index.php?route=/database/routines&db=anydb',
    '/index.php?route=/database/events&db=anydb',
    '/index.php?route=/database/triggers&db=anydb'
  ],
  TABLE_ROUTE_PREFIX_LI = [
    '/index.php?route=/sql',
    '/index.php?route=/table/structure',
    '/index.php?route=/table/sql',
    '/index.php?route=/table/search',
    '/index.php?route=/table/change',
    '/index.php?route=/table/export',
    '/index.php?route=/table/operations',
    '/index.php?route=/table/triggers'
  ],
  PROBE_TABLE = '_anydb_pma_http_probe',
  PHP_ERR_RE =
    /(?:Warning|Notice|Deprecated|Fatal error|Parse error|Uncaught|DivisionByZeroError|TypeError|ValueError)\b[^<\n]{0,160}/,
  SQL_ERR_RE = /#\d{4}\s*-[^<\n]{0,120}/,
  LOG_ERR_RE =
    /PHP (?:Fatal|Warning|Notice|Parse|Deprecated)|Uncaught/,
  tagStrip = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
  htmlIssueFind = (body, expected_lang) => {
    const clean = body.replace(/<noscript>[\s\S]*?<\/noscript>/gi, ''),
      php_hit = clean.match(PHP_ERR_RE)
    if (php_hit) {
      return 'php: ' + php_hit[0].trim().slice(0, 140)
    }
    if (/\bBacktrace\b/.test(clean)) {
      return 'php backtrace'
    }
    const pma_err = clean.match(/<div[^>]+id="pma_errors"[^>]*>([\s\S]*?)<\/div>/i),
      pma_err_text = pma_err ? tagStrip(pma_err[1]) : ''
    if (pma_err_text) {
      return 'pma_errors: ' + pma_err_text.slice(0, 140)
    }
    for (const match of clean.matchAll(
      /<div[^>]+class="[^"]*alert-(?:danger|warning)[^"]*"[^>]*>([\s\S]*?)<\/div>/gi
    )) {
      const alert_text = tagStrip(match[1])
      if (alert_text) {
        return 'alert: ' + alert_text.slice(0, 140)
      }
    }
    const sql_hit = clean.match(SQL_ERR_RE)
    if (sql_hit) {
      return 'sql: ' + sql_hit[0].trim().slice(0, 140)
    }
    if (!body.includes('lang="' + expected_lang + '"')) {
      return 'missing lang=' + expected_lang
    }
    return ''
  },
  dbiRunCode = (sql) =>
    [
      '$_SERVER["SCRIPT_NAME"] = "/index.php";',
      '$_SERVER["PHP_SELF"] = "/index.php";',
      '$_SERVER["HTTP_HOST"] = "127.0.0.1";',
      '$_SERVER["REQUEST_URI"] = "/";',
      'define("ROOT_PATH", "/var/www/html/");',
      'define("PHPMYADMIN", true);',
      'chdir("/var/www/html");',
      'require_once ROOT_PATH . "libraries/constants.php";',
      'require_once AUTOLOAD_FILE;',
      'ob_start();',
      'PhpMyAdmin\\Common::run(true);',
      'ob_end_clean();',
      sql
    ].join('\n'),
  httpProbeTableSetup = (ctx) => {
    execCapture(ctx, CONTAINER, [
      'php',
      '-r',
      dbiRunCode(
        '$dbi = $GLOBALS["dbi"]; $dbi->selectDb("anydb"); $dbi->tryQuery("DROP TABLE IF EXISTS ' +
          PROBE_TABLE +
          '"); $dbi->tryQuery("CREATE TABLE ' +
          PROBE_TABLE +
          ' (id INT PRIMARY KEY, name VARCHAR(64) NOT NULL)"); $dbi->tryQuery("INSERT INTO ' +
          PROBE_TABLE +
          ' VALUES (1, \'ok\')");'
      )
    ])
  },
  httpProbeTableCleanup = (ctx) => {
    execCapture(ctx, CONTAINER, [
      'php',
      '-r',
      dbiRunCode(
        '$dbi = $GLOBALS["dbi"]; $dbi->selectDb("anydb"); $dbi->tryQuery("DROP TABLE IF EXISTS ' +
          PROBE_TABLE +
          '");'
      )
    ])
  },
  phpProbeScript = () =>
    [
      '$_SERVER["SCRIPT_NAME"] = "/index.php";',
      '$_SERVER["PHP_SELF"] = "/index.php";',
      '$_SERVER["HTTP_HOST"] = "127.0.0.1";',
      '$_SERVER["REQUEST_URI"] = "/";',
      'define("ROOT_PATH", "/var/www/html/");',
      'define("PHPMYADMIN", true);',
      'chdir("/var/www/html");',
      'require_once ROOT_PATH . "libraries/constants.php";',
      'require_once AUTOLOAD_FILE;',
      'ob_start();',
      'PhpMyAdmin\\Common::run(true);',
      'ob_end_clean();',
      '$dbi = $GLOBALS["dbi"];',
      '$checks = [];',
      '$add = function ($name, $ok, $detail = "") use (&$checks) { $checks[] = [$name, (bool)$ok, (string)$detail]; };',
      '$add("dbi:superuser", $dbi->isSuperUser(), "isSuperUser=" . ($dbi->isSuperUser() ? "true" : "false"));',
      '$dbs_res = $dbi->tryQuery("SHOW DATABASES");',
      '$db_names = [];',
      'while ($dbs_res && ($r = $dbs_res->fetchRow())) { $db_names[] = $r[0]; }',
      '$add("dbi:show_databases_unique", count($db_names) > 0 && count($db_names) === count(array_unique($db_names)), implode(",", $db_names));',
      '$q = [',
      '  "no_db_charsets" => "SELECT `CHARACTER_SET_NAME` FROM `information_schema`.`CHARACTER_SETS`",',
      '  "no_db_collapp" => "SELECT `collapp`.`FULL_COLLATION_NAME`, `collapp`.`CHARACTER_SET_NAME` FROM `information_schema`.`COLLATION_CHARACTER_SET_APPLICABILITY` `collapp`",',
      '  "server_databases" => "SELECT *, CAST(BIN_NAME AS CHAR CHARACTER SET utf8) AS SCHEMA_NAME FROM (SELECT BINARY s.SCHEMA_NAME AS BIN_NAME, s.DEFAULT_COLLATION_NAME FROM `information_schema`.SCHEMATA s GROUP BY BINARY s.SCHEMA_NAME, s.DEFAULT_COLLATION_NAME ORDER BY BINARY `SCHEMA_NAME` ASC) a",',
      '  "info_plugins" => "SELECT * FROM information_schema.PLUGINS ORDER BY PLUGIN_TYPE, PLUGIN_NAME",',
      '  "mysql_user_priv" => "SELECT *, IF(`Password` = _latin1 \'\', \'N\', \'Y\') AS \'Password\' FROM `mysql`.`user` ORDER BY `User` ASC, `Host` ASC",',
      '  "table_status_mysql" => "SHOW TABLE STATUS FROM `mysql`",',
      '];',
      'foreach ($q as $name => $sql) {',
      '  $res = $dbi->tryQuery($sql);',
      '  $add("dbi:" . $name, $res !== false, $res === false ? $dbi->getError() : "rows=" . $res->numRows());',
      '}',
      '$st_res = $dbi->tryQuery("SHOW GLOBAL STATUS");',
      '$st = [];',
      'while ($st_res && ($r = $st_res->fetchRow())) { $st[$r[0]] = $r[1]; }',
      '$add("dbi:status_uptime_questions", intval($st["Uptime"] ?? 0) >= 1 && intval($st["Questions"] ?? 0) >= 1, "Uptime=" . ($st["Uptime"] ?? "missing") . ",Questions=" . ($st["Questions"] ?? "missing"));',
      '$dbi->selectDb("anydb");',
      '$q_db = [',
      '  "expr_functions" => "SELECT CASE WHEN 1=1 THEN \'yes\' ELSE \'no\' END AS c, 2 IN (1, 2, 3) AS i, IFNULL(NULL, \'ok\') AS n, IF(1=2, \'a\', \'b\') AS f, DATE_FORMAT(\'2026-03-14 09:05:07\', \'%Y-%m-%d\') AS d",',
      '  "show_proc" => "SHOW PROCEDURE STATUS WHERE Db = \'anydb\'",',
      '  "show_func" => "SHOW FUNCTION STATUS WHERE Db = \'anydb\'",',
      '  "show_events" => "SHOW EVENTS FROM `anydb`",',
      '  "info_columns" => "SELECT SRS_ID FROM `information_schema`.`COLUMNS` WHERE TABLE_SCHEMA = \'anydb\'",',
      '  "info_routines" => "SELECT LAST_ALTERED, CREATED, DTD_IDENTIFIER FROM `information_schema`.`ROUTINES` WHERE ROUTINE_SCHEMA = \'anydb\'",',
      '  "info_triggers" => "SELECT CREATED FROM `information_schema`.`TRIGGERS` WHERE TRIGGER_SCHEMA = \'anydb\'",',
      '  "info_parameters" => "SELECT PARAMETER_NAME FROM `information_schema`.`PARAMETERS` WHERE SPECIFIC_SCHEMA = \'anydb\'",',
      '  "info_events" => "SELECT EVENT_NAME FROM `information_schema`.`EVENTS` WHERE EVENT_SCHEMA = \'anydb\'",',
      '];',
      'foreach ($q_db as $name => $sql) {',
      '  $res = $dbi->tryQuery($sql);',
      '  $add("dbi:" . $name, $res !== false, $res === false ? $dbi->getError() : "rows=" . $res->numRows());',
      '}',
      '$dbi->tryQuery("DROP TABLE IF EXISTS _anydb_pma_probe");',
      '$ok_c = $dbi->tryQuery("CREATE TABLE _anydb_pma_probe (id INT PRIMARY KEY, name VARCHAR(64) NOT NULL)");',
      '$ok_i = $dbi->tryQuery("INSERT INTO _anydb_pma_probe VALUES (1, \'ok\')");',
      '$tables = $dbi->getTablesFull("anydb", "_anydb_pma_probe");',
      '$cols = $dbi->getColumnsFull("anydb", "_anydb_pma_probe");',
      '$idx = $dbi->getTableIndexes("anydb", "_anydb_pma_probe");',
      '$ok_ddl = $ok_c !== false && $ok_i !== false && isset($tables["_anydb_pma_probe"]) && count($cols) === 2;',
      '$dbi->tryQuery("DROP TABLE IF EXISTS _anydb_pma_probe");',
      '$add("dbi:ddl_and_inspect", $ok_ddl, "cols=" . count($cols) . " idx=" . count($idx));',
      'echo "PROBE_JSON:" . json_encode($checks) . "\\n";'
    ].join('\n')

export const langResolve = (override = '') => langResolveMapped(override, PMA_ZH),
  extraEnvSpecLi = () => [],
  composeLineLi = () => [
    '  phpmyadmin:',
    '    image: phpmyadmin:${PHPMYADMIN_TAG:-latest}',
    '    container_name: ' + CONTAINER,
    '    restart: unless-stopped',
    '    networks:',
    '      - anydb-net',
    '    depends_on:',
    '      anydb:',
    '        condition: service_healthy',
    '    ports:',
    "      - '127.0.0.1:${PHPMYADMIN_PORT:-8083}:80'",
    '    environment:',
    '      PMA_HOST: anydb',
    "      PMA_PORT: '3306'",
    "      PMA_ARBITRARY: '0'",
    "      ANYDB_MARIADB_USER: '${ANYDB_MARIADB_USER:-anydb}'",
    "      ANYDB_MARIADB_PASSWORD: '${ANYDB_MARIADB_PASSWORD:-secret}'",
    '    volumes:',
    '      - ../data/phpmyadmin/config.user.inc.php:/etc/phpmyadmin/config.user.inc.php:ro'
  ],
  beforeUp = async (env_map) => {
    const lang = env_map.get(PANEL_LANG_KEY),
      cfg_path = join(DATA_DIR, 'phpmyadmin', 'config.user.inc.php'),
      php =
        '<?php\n' +
        '// Auto-generated by docker panel plugin\n' +
        "$cfg['Lang'] = '" +
        lang +
        "';\n" +
        "$cfg['DefaultLang'] = '" +
        lang +
        "';\n" +
        "$cfg['VersionCheck'] = false;\n" +
        "$cfg['Servers'][1]['auth_type'] = 'config';\n" +
        "$cfg['Servers'][1]['AllowNoPassword'] = true;\n" +
        "$pmaUser = getenv('ANYDB_MARIADB_USER');\n" +
        "$cfg['Servers'][1]['user'] = ($pmaUser !== false && $pmaUser !== '') ? $pmaUser : 'anydb';\n" +
        "$pmaPass = getenv('ANYDB_MARIADB_PASSWORD');\n" +
        "$cfg['Servers'][1]['password'] = ($pmaPass !== false) ? $pmaPass : '';\n"
    await Bun.write(cfg_path, php)
    await chmod(cfg_path, 0o644)
  },
  readyUrl = (port) => 'http://127.0.0.1:' + port + '/',
  openUrl = (port) => 'http://127.0.0.1:' + port + '/',
  probeRun = async (ctx, env_map) => {
    const base_url = openUrl(env_map.get(PANEL_PORT_KEY)).slice(0, -1),
      expected_lang = env_map.get(PANEL_LANG_KEY),
      check_li = [],
      table_route_li = [
        ...TABLE_ROUTE_PREFIX_LI.map(
          (prefix) => prefix + '&db=anydb&table=' + PROBE_TABLE
        ),
        ...TABLE_ROUTE_PREFIX_LI.map((prefix) => prefix + '&db=mysql&table=user')
      ],
      route_li = [...SERVER_ROUTE_LI, ...DB_ROUTE_LI, ...table_route_li]
    let cookie = '',
      token = ''

    httpProbeTableSetup(ctx)
    try {
      for (const route of route_li) {
        const headers = cookie ? { Cookie: cookie } : {},
          res = await fetch(base_url + route, { headers }),
          body = await res.text(),
          set_cookie = res.headers.get('set-cookie')
        if (set_cookie && !cookie) {
          cookie = set_cookie
            .split(/,(?=[^;]+=)/)
            .map((part) => part.split(';')[0].trim())
            .join('; ')
        }
        if (!token) {
          const tok_m =
            body.match(/name="token"\s+value="([^"]+)"/) ||
            body.match(/token=([0-9a-f]{16,})/)
          if (tok_m) {
            token = tok_m[1]
          }
        }
        const issue = htmlIssueFind(body, expected_lang),
          ok = res.ok && body.length > HTTP_MIN_LEN && !issue
        check_li.push([
          'http:' + route,
          ok,
          issue ||
            (!res.ok
              ? 'status=' + res.status
              : body.length <= HTTP_MIN_LEN
                ? 'short body len=' + body.length
                : 'len=' + body.length)
        ])
      }

      for (const [name, form] of [
        ['http:nav_root', 'ajax_request=1&token=' + encodeURIComponent(token)],
        [
          'http:nav_anydb',
          'ajax_request=1&token=' +
            encodeURIComponent(token) +
            '&aPath=cm9vdA==.YW55ZGI=&vPath=cm9vdA==.YW55ZGI=&pos=0'
        ]
      ]) {
        const headers = {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Requested-With': 'XMLHttpRequest'
        }
        if (cookie) {
          headers.Cookie = cookie
        }
        const res = await fetch(
            base_url + '/index.php?route=/navigation&ajax_request=1',
            { method: 'POST', headers, body: form }
          ),
          text = await res.text()
        let parsed = null
        try {
          parsed = JSON.parse(text)
        } catch {
          parsed = null
        }
        const php_hit = text.match(PHP_ERR_RE),
          sql_hit = text.match(SQL_ERR_RE),
          ok =
            res.ok &&
            parsed !== null &&
            parsed.success !== false &&
            !parsed._errors &&
            !php_hit &&
            !sql_hit
        check_li.push([
          name,
          ok,
          php_hit
            ? php_hit[0]
            : sql_hit
              ? sql_hit[0]
              : 'len=' + text.length
        ])
      }
    } finally {
      httpProbeTableCleanup(ctx)
    }

    probeExecAppend(ctx, CONTAINER, ['php', '-r', phpProbeScript()], check_li)
    containerLogCheck(ctx, CONTAINER, LOG_ERR_RE, check_li)

    const passed = check_li.filter((item) => item[1]).length
    return [passed, check_li]
  }
