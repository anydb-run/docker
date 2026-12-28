// Auto-discovered web control panel loader and lifecycle orchestrator.

import { readdirSync } from 'node:fs'
import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CMD_CODE, CMD_ERR, CMD_OUT, httpWait } from './cmd.js'
import { dockerCapture, execCapture } from './docker.js'
import { valOrDefault } from './env.js'
import { COMPOSE_PANEL, PANEL_DIR } from './path.js'

export const PANEL_PORT_BASE = 8081,
  WAIT_TIMEOUT_SEC = 120,
  P_ID = 0,
  P_NAME = 1,
  P_ORDER = 2,
  P_PORT_KEY = 3,
  P_TAG_KEY = 4,
  P_TAG_DEFAULT = 5,
  P_LANG_KEY = 6,
  P_DIR_LI = 7,
  P_DEFAULT_PORT = 8,
  P_EXTRA_SPEC = 9,
  P_LANG_FN = 10,
  P_COMPOSE_FN = 11,
  P_BEFORE_FN = 12,
  P_READY_FN = 13,
  P_OPEN_FN = 14,
  P_AFTER_FN = 15,
  P_PROBE_FN = 16,
  PROBE_NAME = 0,
  PROBE_OK = 1,
  PROBE_DETAIL = 2

const REQUIRED_FN_LI = [
    'langResolve',
    'composeLineLi',
    'readyUrl',
    'openUrl',
    'probeRun'
  ],
  REQUIRED_STR_LI = [
    'PANEL_ID',
    'PANEL_NAME',
    'PANEL_PORT_KEY',
    'PANEL_TAG_KEY',
    'PANEL_TAG_DEFAULT',
    'PANEL_LANG_KEY'
  ],
  moduleValidate = (mod, file_name) => {
    for (const key of REQUIRED_STR_LI) {
      if (typeof mod[key] !== 'string' || !mod[key]) {
        throw new Error(file_name + ': missing string export ' + key)
      }
    }
    if (!Number.isFinite(mod.PANEL_ORDER)) {
      throw new Error(file_name + ': missing numeric export PANEL_ORDER')
    }
    if (!Array.isArray(mod.PANEL_DIR_LI)) {
      throw new Error(file_name + ': missing array export PANEL_DIR_LI')
    }
    for (const key of REQUIRED_FN_LI) {
      if (typeof mod[key] !== 'function') {
        throw new Error(file_name + ': missing function export ' + key)
      }
    }
  },
  langResolver = (langFn) => (old_map, key, lang_override) =>
    lang_override
      ? langFn(lang_override)
      : old_map.get(key) || langFn('')

export const panelLiLoad = async () => {
    const file_li = readdirSync(PANEL_DIR)
        .filter(
          (name) =>
            name.endsWith('.js') &&
            !name.endsWith('.test.js') &&
            !name.startsWith('_')
        )
        .sort(),
      loaded_li = []

    for (const file_name of file_li) {
      const mod = await import(pathToFileURL(join(PANEL_DIR, file_name)).href)
      moduleValidate(mod, file_name)
      loaded_li.push([mod, file_name])
    }

    loaded_li.sort(
      (left, right) =>
        left[0].PANEL_ORDER - right[0].PANEL_ORDER ||
        left[1].localeCompare(right[1])
    )

    return loaded_li.map(([mod], idx) => [
      mod.PANEL_ID,
      mod.PANEL_NAME,
      mod.PANEL_ORDER,
      mod.PANEL_PORT_KEY,
      mod.PANEL_TAG_KEY,
      mod.PANEL_TAG_DEFAULT,
      mod.PANEL_LANG_KEY,
      mod.PANEL_DIR_LI,
      String(PANEL_PORT_BASE + idx),
      typeof mod.extraEnvSpecLi === 'function' ? mod.extraEnvSpecLi() : [],
      mod.langResolve,
      mod.composeLineLi,
      typeof mod.beforeUp === 'function' ? mod.beforeUp : null,
      mod.readyUrl,
      mod.openUrl,
      typeof mod.afterReady === 'function' ? mod.afterReady : null,
      mod.probeRun
    ])
  },
  panelEnvSpecLi = (panel_li) => {
    const spec_li = []
    for (const panel of panel_li) {
      spec_li.push(
        [panel[P_TAG_KEY], valOrDefault(panel[P_TAG_DEFAULT])],
        [panel[P_PORT_KEY], valOrDefault(panel[P_DEFAULT_PORT])],
        [panel[P_LANG_KEY], langResolver(panel[P_LANG_FN])],
        ...panel[P_EXTRA_SPEC]
      )
    }
    return spec_li
  },
  panelDirLi = (panel_li) => panel_li.flatMap((panel) => panel[P_DIR_LI]),
  panelComposeWrite = async (panel_li, env_map) => {
    const line_li = [
      '# Auto-generated control panel overlay (do not edit; add modules under ./panel/).',
      '',
      'services:',
      '  anydb:',
      '    command: ["--conf-dir", "/etc/anydb", "--mariadb-enabled=true", "--mariadb-plain-listen=0.0.0.0:3306", "--valkey-enabled=true", "--valkey-plain-listen=0.0.0.0:6379"]',
      '    ports:',
      '      - "127.0.0.1:${ANYDB_MARIADB_PORT}:3306"',
      '      - "127.0.0.1:${ANYDB_VALKEY_PORT}:6379"',
      '    environment:',
      '      ANYDB_MARIADB_PASSWORD: ${ANYDB_MARIADB_PASSWORD}',
      '      ANYDB_VALKEY_PASSWORD: ${ANYDB_VALKEY_PASSWORD}'
    ]
    for (const panel of panel_li) {
      line_li.push(...panel[P_COMPOSE_FN](env_map), '')
    }
    await Bun.write(COMPOSE_PANEL, line_li.join('\n'))
    await chmod(COMPOSE_PANEL, 0o644)
  },
  panelBeforeUp = async (panel_li, env_map) => {
    await panelComposeWrite(panel_li, env_map)
    for (const panel of panel_li) {
      const beforeFn = panel[P_BEFORE_FN]
      if (beforeFn) {
        await beforeFn(env_map)
      }
    }
  },
  panelReadyWait = async (ctx, panel_li, env_map) => {
    const name_li = panel_li.map((panel) => panel[P_NAME])
    console.log('>>> Waiting for ' + name_li.join(', ') + '...')
    await Promise.all(
      panel_li.map((panel) =>
        httpWait(
          panel[P_READY_FN](env_map.get(panel[P_PORT_KEY])),
          WAIT_TIMEOUT_SEC,
          panel[P_NAME]
        )
      )
    )
    for (const panel of panel_li) {
      const afterFn = panel[P_AFTER_FN]
      if (afterFn) {
        await afterFn(ctx, env_map)
      }
    }
    return panel_li.map((panel) =>
      panel[P_OPEN_FN](env_map.get(panel[P_PORT_KEY]))
    )
  },
  panelConsoleRowLi = (panel_li, env_map) =>
    panel_li.map((panel) => [
      panel[P_NAME],
      panel[P_OPEN_FN](env_map.get(panel[P_PORT_KEY]))
    ]),
  probeExecAppend = (ctx, container, cmd_li, check_li) => {
    const res = execCapture(ctx, container, cmd_li)
    if (res[CMD_CODE] !== 0) {
      check_li.push([
        'plugin:source_probe',
        false,
        (res[CMD_ERR] || res[CMD_OUT]).trim().slice(0, 300)
      ])
      return
    }
    const marker_line = res[CMD_OUT]
      .split('\n')
      .find((line) => line.startsWith('PROBE_JSON:'))
    if (!marker_line) {
      check_li.push(['plugin:source_probe', false, 'missing PROBE_JSON output'])
      return
    }
    for (const row of JSON.parse(marker_line.slice(11))) {
      check_li.push(row)
    }
  },
  containerLogCheck = (ctx, container, err_re, check_li, ignore_re = null) => {
    const res = dockerCapture(ctx, ['logs', '--tail', '200', container]),
      text = res[CMD_OUT] + '\n' + res[CMD_ERR],
      hit_li = text
        .split('\n')
        .filter((line) => err_re.test(line) && !(ignore_re && ignore_re.test(line)))
    check_li.push([
      'logs:clean',
      res[CMD_CODE] === 0 && hit_li.length === 0,
      hit_li.length > 0 ? hit_li[0].slice(0, 140) : 'ok'
    ])
  },
  panelProbeAll = async (ctx, panel_li, env_map, only_id = '') => {
    const target_li = only_id
      ? panel_li.filter((panel) => panel[P_ID] === only_id)
      : panel_li
    if (target_li.length === 0) {
      throw new Error('Unknown panel id: ' + only_id)
    }
    let fail_cnt = 0
    for (const panel of target_li) {
      console.log('\n== ' + panel[P_NAME] + ' (' + panel[P_ID] + ') ==')
      const [passed, check_li] = await panel[P_PROBE_FN](ctx, env_map)
      for (const item of check_li) {
        const mark = item[PROBE_OK] ? 'ok  ' : 'FAIL',
          detail = item[PROBE_DETAIL] ? ': ' + item[PROBE_DETAIL] : ''
        console.log('  ' + mark + ' ' + item[PROBE_NAME] + detail)
        if (!item[PROBE_OK]) {
          ++fail_cnt
        }
      }
      console.log(
        '  summary: ' + passed + '/' + check_li.length + ' checks passed'
      )
    }
    return fail_cnt === 0
  }
