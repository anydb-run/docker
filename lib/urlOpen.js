// Open console URLs in the host desktop browser.

import { ROOT_DIR } from './path.js'

const OPENER_MAP = new Map([
  ['darwin', 'open'],
  ['linux', 'xdg-open']
])

export default (url_li) => {
  const opener = OPENER_MAP.get(process.platform)
  if (!opener || !Bun.which(opener)) return
  for (const url of url_li) {
    Bun.spawnSync([opener, url], { cwd: ROOT_DIR })
  }
}
