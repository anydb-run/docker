#!/usr/bin/env bun
import { project } from './lib/project.js'

try {
  await project('down', Bun.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
