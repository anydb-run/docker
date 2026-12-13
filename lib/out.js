// Formatted startup banners and connection summaries.

import { ENV_PATH } from './path.js'

const LABEL_WIDTH = 12,
  HOST = '127.0.0.1',
  rowFormat = (label, value) => '  ' + label.padEnd(LABEL_WIDTH) + value,
  sectionPrint = (title, row_li) => {
    console.log('\n[' + title + ']')
    for (const [label, value] of row_li) {
      console.log(rowFormat(label, value))
    }
  }

export const bannerPrint = (title, env_map, ctx = '') => {
    const row_li = [['Image', env_map.get('ANYDB_IMAGE')]]
    if (ctx) {
      row_li.unshift(['Context', ctx])
    }
    sectionPrint(title, row_li)
    console.log('')
  },
  endpointPrint = (env_map, console_row_li = []) => {
    const pg_port = env_map.get('ANYDB_PG_PORT'),
      pg_pass = env_map.get('ANYDB_POSTGRESQL_PASSWORD'),
      maria_port = env_map.get('ANYDB_MARIADB_PORT'),
      maria_user = env_map.get('ANYDB_MARIADB_USER'),
      maria_pass = env_map.get('ANYDB_MARIADB_PASSWORD'),
      valkey_port = env_map.get('ANYDB_VALKEY_PORT'),
      valkey_pass = env_map.get('ANYDB_VALKEY_PASSWORD'),
      admin_port = env_map.get('ANYDB_ADMIN_PORT')

    if (console_row_li.length > 0) {
      sectionPrint('Web Console', console_row_li)
    }

    sectionPrint('PostgreSQL', [
      ['Host', HOST + ':' + pg_port],
      ['User', 'anydb'],
      ['Database', 'anydb'],
      ['Password', pg_pass],
      [
        'CLI',
        "psql 'postgres://anydb:" + pg_pass + '@' + HOST + ':' + pg_port + "/anydb'"
      ]
    ])

    sectionPrint('MariaDB', [
      ['Host', HOST + ':' + maria_port],
      ['User', maria_user],
      ['Database', 'anydb'],
      ['Password', maria_pass],
      [
        'CLI',
        'mysql -h ' +
          HOST +
          ' -P ' +
          maria_port +
          ' -u ' +
          maria_user +
          " -p'" +
          maria_pass +
          "' anydb"
      ]
    ])

    sectionPrint('Valkey / Redis', [
      ['Host', HOST + ':' + valkey_port],
      ['Password', valkey_pass],
      [
        'CLI',
        'redis-cli -h ' + HOST + ' -p ' + valkey_port + " -a '" + valkey_pass + "'"
      ]
    ])

    sectionPrint('Admin', [
      ['Health', 'http://' + HOST + ':' + admin_port + '/healthz'],
      ['Env', ENV_PATH]
    ])
  }
