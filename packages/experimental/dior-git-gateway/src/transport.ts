/**
 * Default pull-request transport for the local provider.
 *
 * The transport is a seam so `createPullRequest` can be exercised without a
 * forge and so a deployment can substitute another client. This implementation
 * shells out to a configured pull-request client — the exact absolute path from
 * validated `Config`, never a `PATH` lookup — with explicit argv.
 *
 * It offers exactly two operations, find and open. Nothing here integrates a
 * branch; that operation is absent from this package rather than guarded.
 */

import type { Context } from '@deepseek-ai/cordis'
import { GatewayFailure } from './errors.ts'
import { runCommand, transportEnv, validateConfiguredExecutable } from './git.ts'
import type { ResolvedConfig } from './validation.ts'
import type { PullRequestOpen, PullRequestQuery, PullRequestTransport } from './types.ts'

/**
 * Build the default client-backed pull-request transport.
 * @param ctx - context carrying the subprocess capability.
 * @param config - gateway limits carrying the client path.
 * @returns a transport that finds and opens pull requests through the client.
 */
export function createClientTransport(ctx: Context, config: ResolvedConfig): PullRequestTransport {
  return {
    find: (query: PullRequestQuery) => findPullRequest(ctx, config, query),
    open: (request: PullRequestOpen) => openPullRequest(ctx, config, request),
  }
}

/** Ask the client for an open request from one branch, returning its URL or null. */
async function findPullRequest(
  ctx: Context,
  config: ResolvedConfig,
  query: PullRequestQuery,
): Promise<string | null> {
  const executable = clientPath(config)
  const result = await runCommand(ctx, {
    argv: [
      executable,
      'pr',
      'list',
      '--head', query.branch,
      '--base', query.targetBranch,
      '--state', 'open',
      '--limit', '1',
      '--json', 'url',
    ],
    cwd: query.worktreePath,
    env: transportEnv(executable),
    label: 'pull request list',
  }, query.signal, config)
  const entries = parseJsonArray(result.stdout)
  if (entries.length === 0) return null
  const first = entries[0]
  if (typeof first !== 'object' || first === null || Array.isArray(first)) {
    throw new GatewayFailure('transport-output-invalid', 'pull request listing entry was not an object')
  }
  const url = (first as Record<string, unknown>)['url']
  if (typeof url !== 'string') {
    throw new GatewayFailure('transport-output-invalid', 'pull request listing carried no URL')
  }
  return url
}

/** Ask the client to open one request and return the URL it printed. */
async function openPullRequest(
  ctx: Context,
  config: ResolvedConfig,
  request: PullRequestOpen,
): Promise<string> {
  const executable = clientPath(config)
  const result = await runCommand(ctx, {
    argv: [
      executable,
      'pr',
      'create',
      '--head', request.branch,
      '--base', request.targetBranch,
      '--title', request.title,
      '--body', request.body,
    ],
    cwd: request.worktreePath,
    env: transportEnv(executable),
    label: 'pull request create',
  }, request.signal, config)
  // The client prints the created request's URL as its final output line.
  /* v8 ignore next -- String.split always yields a last element, so the fallback is unreachable. */
  const url = result.stdout.trim().split('\n').at(-1)?.trim() ?? ''
  if (url.length === 0) {
    throw new GatewayFailure('transport-output-invalid', 'pull request creation printed no URL')
  }
  return url
}

/** Resolve and revalidate the configured client immediately before each call. */
function clientPath(config: ResolvedConfig): string {
  if (config.pullRequestClientPath === null) {
    throw new GatewayFailure(
      'git-executable-invalid',
      'no pull request client is configured; set config.pullRequestClientPath or supply a transport',
    )
  }
  return validateConfiguredExecutable(config.pullRequestClientPath, 'pull request client')
}

/**
 * Parse one JSON array from transport output.
 *
 * The text is already bounded: `runCommand` caps the collected stream at
 * `config.maxOutputBytes` and rejects a collector that exceeded it, so this
 * function never sees an unbounded string and adds no second cap of its own.
 */
function parseJsonArray(text: string): readonly unknown[] {
  const trimmed = text.trim()
  if (trimmed.length === 0) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error: unknown) {
    /* v8 ignore next -- JSON.parse rejects only with SyntaxError instances. */
    const reason = error instanceof Error ? error.message : String(error)
    throw new GatewayFailure('transport-output-invalid', `pull request listing was not JSON: ${reason}`)
  }
  if (!Array.isArray(parsed)) {
    throw new GatewayFailure('transport-output-invalid', 'pull request listing was not a JSON array')
  }
  return parsed
}
