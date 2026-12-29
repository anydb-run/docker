import { execFileSync } from 'node:child_process'
import { cpSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ROOT_DIR } from './path.js'

// Named Docker contexts can upload the entire checkout before COPY exclusions.
// Read tracked files from disk so local edits are included without build caches.
function snapshot(cwd, dest) {
  const files = execFileSync('git', [
    'ls-files', '-z', '--', '.', ':(exclude,glob)**/*.env*', ':(exclude,glob)**/.cargo/credentials*'
  ], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (!files) throw new Error('没有可构建的 Git 源文件，请检查 ' + cwd)
  for (const file of files.split('\0')) {
    if (!file) continue
    const source = join(cwd, file), target = join(dest, file)
    // Unstaged deletions still appear in the index.
    if (!lstatSync(source, { throwIfNoEntry: false })) continue
    mkdirSync(dirname(target), { recursive: true })
    cpSync(source, target, { verbatimSymlinks: true })
  }
  return dest
}

export async function buildLocal(run) {
  const root = join(ROOT_DIR, '../anydb'),
    dir = mkdtempSync(join(tmpdir(), 'anydb-build-'))
  try {
    await run({
      ANYDB_SOURCE: process.env.ANYDB_SOURCE || snapshot(root, join(dir, 'source')),
      WORKERD_SOURCE: process.env.WORKERD_SOURCE ||
        snapshot(join(root, 'worker/workerd/anydb/rs'), join(dir, 'workerd'))
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
