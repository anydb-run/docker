// phpMyAdmin web console panel plugin for MariaDB.

import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { langResolveMapped } from '../lib/lang.js'
import { probeExecAppend } from '../lib/panel.js'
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
  HTTP_ROUTE_LI = [
    '/',
    '/index.php?route=/server/databases',
    '/index.php?route=/server/collations',
    '/index.php?route=/server/variables',
    '/index.php?route=/server/engines',
    '/index.php?route=/server/privileges',
    '/index.php?route=/server/status/processes',
    '/index.php?route=/database/structure&db=anydb',
    '/index.php?route=/database/routines&db=anydb',
    '/index.php?route=/database/triggers&db=anydb',
    '/index.php?route=/database/events&db=anydb'
  ],
  SQL_ERR_RE = /#(1045|1046|1054|1064|1146|1235)\b/,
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
      '$q = [',
      '  "no_db_charsets" => "SELECT `CHARACTER_SET_NAME` FROM `information_schema`.`CHARACTER_SETS`",',
      '  "no_db_collapp" => "SELECT `collapp`.`FULL_COLLATION_NAME`, `collapp`.`CHARACTER_SET_NAME` FROM `information_schema`.`COLLATION_CHARACTER_SET_APPLICABILITY` `collapp`",',
      '  "server_databases" => "SELECT *, CAST(BIN_NAME AS CHAR CHARACTER SET utf8) AS SCHEMA_NAME FROM (SELECT BINARY s.SCHEMA_NAME AS BIN_NAME, s.DEFAULT_COLLATION_NAME FROM `information_schema`.SCHEMATA s GROUP BY BINARY s.SCHEMA_NAME, s.DEFAULT_COLLATION_NAME ORDER BY BINARY `SCHEMA_NAME` ASC) a",',
      '];',
      'foreach ($q as $name => $sql) {',
      '  $res = $dbi->tryQuery($sql);',
      '  $add("dbi:" . $name, $res !== false, $res === false ? $dbi->getError() : "rows=" . $res->numRows());',
      '}',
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
    '      - ./data/phpmyadmin/config.user.inc.php:/etc/phpmyadmin/config.user.inc.php:ro'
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
      check_li = []
    let cookie = ''

    for (const route of HTTP_ROUTE_LI) {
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
      const sql_err = body.match(SQL_ERR_RE),
        no_priv =
          route.includes('/server/privileges') && body.includes('无权限'),
        lang_ok = body.includes('lang="' + expected_lang + '"'),
        ok = res.ok && body.length > 5000 && lang_ok && !sql_err && !no_priv,
        detail = sql_err
          ? sql_err[0]
          : no_priv
            ? 'no privileges alert'
            : 'len=' + body.length
      check_li.push(['http:' + route, ok, detail])
    }

    probeExecAppend(ctx, CONTAINER, ['php', '-r', phpProbeScript()], check_li)

    const passed = check_li.filter((item) => item[1]).length
    return [passed, check_li]
  }
