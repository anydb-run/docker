#!/usr/bin/env bun
import { parseBuildArgs, printBuildHelp, runLocalBuild } from './lib/build/cli.js'

try {
  const opts = parseBuildArgs(Bun.argv.slice(2))
  if (opts.help) printBuildHelp('./build.pg.js')
  else await runLocalBuild('pg', opts)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
