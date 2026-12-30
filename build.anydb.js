#!/usr/bin/env bun
import { parseBuildArgs, printBuildHelp, runLocalBuild } from './lib/build/cli.js'

try {
  const opts = parseBuildArgs(Bun.argv.slice(2))
  if (opts.help) printBuildHelp('./build.anydb.js')
  else await runLocalBuild('anydb', opts)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
