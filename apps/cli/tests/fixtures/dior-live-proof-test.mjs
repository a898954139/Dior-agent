#!/usr/bin/env node
/**
 * Declared test command for the Dior-agent live dispatch e2e.
 *
 * HostVerify re-derives a node's test claim through the git gateway rather than
 * trusting it (AC-015), so the run needs a real command with a real exit code.
 * This one checks the single fact the objective made the build node responsible
 * for: the proof artifact exists and ends at the exact required line. Exit 0 is
 * a pass; anything else is the failure the gateway records.
 *
 * The worktree to check is argv[1], passed explicitly so the command never
 * depends on an inherited working directory.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const REQUIRED = 'Dior-agent live dispatch proof.\n'
const worktree = process.argv[2]

if (worktree === undefined || worktree.length === 0) {
  process.stderr.write('dior-live-proof-test: a worktree path argument is required\n')
  process.exit(2)
}

let content
try {
  content = readFileSync(join(worktree, 'dior-live-proof.txt'), 'utf8')
} catch (error) {
  process.stderr.write(`dior-live-proof-test: dior-live-proof.txt is unreadable: ${error.code ?? error.message}\n`)
  process.exit(1)
}

if (content !== REQUIRED) {
  process.stderr.write(`dior-live-proof-test: expected ${JSON.stringify(REQUIRED)}, found ${JSON.stringify(content)}\n`)
  process.exit(1)
}

process.stdout.write('dior-live-proof-test: the proof artifact is complete\n')
