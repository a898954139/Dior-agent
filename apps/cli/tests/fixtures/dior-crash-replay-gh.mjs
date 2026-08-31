#!/usr/bin/env node
/**
 * Fixture pull-request client for the Dior-agent crash/replay e2e.
 *
 * The git gateway's default transport shells out to a configured client with
 * `gh`'s argv and JSON output, so a fixture speaking that same argv is a real
 * transport rather than an in-process stub: the crash/replay test can point
 * `pullRequestClientPath` at this file and exercise the shipped transport code
 * path end to end without a forge.
 *
 * State is a JSON file named by DIOR_FIXTURE_PR_STATE, which is what makes the
 * double survive the SIGKILL: a pull request opened before the crash is still
 * open when the restarted process probes for one. Every invocation appends its
 * argv to that file's `calls`, so the test can assert the transport was asked
 * to open exactly once across both passes.
 */

import { readFileSync, writeFileSync } from 'node:fs'

const statePath = process.env.DIOR_FIXTURE_PR_STATE
if (statePath === undefined || statePath.length === 0) {
  process.stderr.write('dior-crash-replay-gh: DIOR_FIXTURE_PR_STATE is required\n')
  process.exit(2)
}

/** Read the durable double state, treating an absent file as no requests open. */
function readState() {
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return { open: null, calls: [] }
    throw error
  }
}

function writeState(state) {
  writeFileSync(statePath, JSON.stringify(state, undefined, 2) + '\n')
}

const argv = process.argv.slice(2)
const state = readState()
state.calls.push(argv)

// `pr list` is the gateway's probe and `pr create` its act; nothing else is
// reachable from the transport, so an unrecognized argv is a fixture bug
// rather than an input to tolerate.
if (argv[0] === 'pr' && argv[1] === 'list') {
  writeState(state)
  process.stdout.write(JSON.stringify(state.open === null ? [] : [{ url: state.open }]) + '\n')
  process.exit(0)
}

if (argv[0] === 'pr' && argv[1] === 'create') {
  state.open = 'https://forge.invalid/dior/crash-replay/pull/1'
  writeState(state)
  process.stdout.write(state.open + '\n')
  process.exit(0)
}

writeState(state)
process.stderr.write(`dior-crash-replay-gh: unexpected argv ${JSON.stringify(argv)}\n`)
process.exit(2)
