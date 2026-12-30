#!/usr/bin/env bun
import { parseBuildArgs, printBuildHelp, runLocalBuild } from './lib/build/cli.js'

try {
  const opts = parseBuildArgs(Bun.argv.slice(2), true)
  if (opts.help) {
    printBuildHelp('./build.js', true)
  } else {
    for (const target of opts.targets) {
      await runLocalBuild(target, opts)
    }
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
