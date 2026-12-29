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
      s3_port = env_map.get('ANYDB_S3_PORT'),
      admin_port = env_map.get('ANYDB_ADMIN_PORT')

    if (console_row_li.length > 0) {
      sectionPrint('Web Console', console_row_li)
    }

    sectionPrint('PostgreSQL', [
      ['Host', HOST + ':' + pg_port],
      ['User', 'anydb'],
      ['Database', 'anydb'],
      ['CLI', 'psql -h ' + HOST + ' -p ' + pg_port + ' -U anydb -d anydb -W']
    ])

    sectionPrint('S3', [['Endpoint', 'http://' + HOST + ':' + s3_port]])

    sectionPrint('Admin', [
      ['Health', 'http://' + HOST + ':' + admin_port + '/healthz'],
      ['Env', ENV_PATH]
    ])
  }
