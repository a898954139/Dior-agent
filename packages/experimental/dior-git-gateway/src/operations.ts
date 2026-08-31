/**
 * Commit, push, and pull-request operations, each probe-then-act (AC-018).
 *
 * Every externally-visible mutation asks first whether it already happened,
 * and acts only when the probe says no. A restart after a crash between the
 * flushed intent and the act therefore observes reality rather than repeating
 * a mutation the forge or the remote already accepted.
 *
 * Probes, per tech-spec §2c:
 * - commit — is there a commit on this branch carrying this run's trailer;
 * - push — does the remote ref already stand at the local head commit;
 * - pull request — is there already an open request opened from this branch.
 *
 * This package never integrates a branch, never deletes one, and never
 * publishes a build; those operations are absent rather than guarded.
 */

import type { Context } from '@deepseek-ai/cordis'
import { GatewayFailure } from './errors.ts'
import { parseStatusPaths, runGit, singleLine } from './git.ts'
import { renderCommitMessage, renderPullRequestBody, runTrailer, RUN_TRAILER_KEY } from './commit-message.ts'
import { throwIfAborted } from './lifecycle.ts'
import type { ResolvedConfig } from './validation.ts'
import type {
  GitCommitRequest,
  GitPushRequest,
  PullRequestCreateRequest,
  PullRequestTransport,
} from './types.ts'

/** What the gateway observed in a worktree while staging one commit. */
export interface WorktreeObservation {
  /** Branch checked out at observation time; `null` on a detached head. */
  readonly branch: string | null
  /** Full commit id observed at `HEAD`, or `null` on an unborn branch. */
  readonly head: string | null
  /** Repository-relative paths Git reported dirty. */
  readonly changedPaths: readonly string[]
  /** Dirty paths falling outside the operation's allowlist. */
  readonly unexpectedPaths: readonly string[]
}

/** One commit observed or created by the gateway. */
export interface CommitOutcome {
  /** Full commit id. */
  readonly commit: string
  /** The exact message on that commit. */
  readonly message: string
  /** True when the probe found it already present and nothing new was created. */
  readonly alreadyPresent: boolean
  /** What the worktree looked like when the operation ran. */
  readonly observation: WorktreeObservation
}

/**
 * Observe one worktree's branch, head, and dirty paths against an allowlist.
 * @param ctx - context carrying the subprocess capability.
 * @param worktreePath - exact absolute worktree path.
 * @param expectedPaths - repository-relative paths the caller expects dirty.
 * @param signal - operation cancellation signal.
 * @param config - gateway limits.
 * @returns the observed branch, head, changed paths, and unexpected paths.
 */
export async function observeWorktree(
  ctx: Context,
  worktreePath: string,
  expectedPaths: readonly string[],
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<WorktreeObservation> {
  const branchResult = await runGit(ctx, worktreePath, ['branch', '--show-current'], signal, config)
  const branch = singleLine(branchResult, 'branch --show-current', config, true)
  const headResult = await runGit(ctx, worktreePath, ['rev-parse', 'HEAD'], signal, config, true)
  const head = headResult.outcome.exitCode === 0 ? singleLine(headResult, 'rev-parse HEAD', config) : null
  const statusResult = await runGit(ctx, worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], signal, config)
  const changedPaths = parseStatusPaths(statusResult.stdout, config.maxStagedPaths)
  const allowed = new Set(expectedPaths)
  return {
    branch: branch.length === 0 ? null : branch,
    head,
    changedPaths,
    unexpectedPaths: changedPaths.filter(path => !allowed.has(path)),
  }
}

/**
 * Create this run's auto-commit, or report the one a prior attempt already made.
 *
 * The probe searches the current branch for a commit whose `Dior-Run` trailer
 * carries this run and attempt. When one exists the operation is a no-op: a
 * restart between the flushed intent and the act must not produce a second
 * commit of the same work.
 *
 * Staging is an allowlist. Dirty paths outside `expectedPaths` fail the
 * operation closed rather than being swept into the commit, because a commit
 * that quietly carries a file nobody asked for is worse than no commit.
 *
 * @param ctx - context carrying the subprocess capability.
 * @param request - validated commit request.
 * @param signal - operation cancellation signal.
 * @param config - gateway limits.
 * @returns the created or already-present commit and the worktree observation.
 */
export async function performCommit(
  ctx: Context,
  request: GitCommitRequest,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<CommitOutcome> {
  const trailer = runTrailer(request.runId, request.attemptId)
  const observation = await observeWorktree(ctx, request.worktreePath, request.expectedPaths, signal, config)

  const existing = await findTrailerCommit(ctx, request.worktreePath, request.runId, request.attemptId, signal, config)
  if (existing !== null) {
    const message = await readCommitMessage(ctx, request.worktreePath, existing, signal, config)
    return { commit: existing, message, alreadyPresent: true, observation }
  }

  if (observation.unexpectedPaths.length > 0) {
    throw new GatewayFailure(
      'unexpected-paths',
      `worktree carries ${observation.unexpectedPaths.length} path(s) outside the commit allowlist`,
    )
  }
  if (observation.changedPaths.length === 0) {
    throw new GatewayFailure('nothing-to-commit', 'worktree has no changes to commit')
  }

  throwIfAborted(signal)
  // Stage exactly the allowlisted paths. `--` fences the list so a path that
  // begins with a dash is a pathspec rather than an option, and `--pathspec-
  // from-file` is avoided because these paths are already validated argv.
  await runGit(ctx, request.worktreePath, ['add', '--', ...request.expectedPaths], signal, config)

  const message = renderCommitMessage({
    subject: request.subject,
    bodyParagraphs: request.bodyParagraphs,
    gates: request.gates,
    trailer,
  }, config.commitBodyColumns)
  await runGit(ctx, request.worktreePath, [
    '-c', `user.name=${request.authorName}`,
    '-c', `user.email=${request.authorEmail}`,
    'commit',
    '--no-verify',
    '--only',
    '--message', message,
    '--',
    ...request.expectedPaths,
  ], signal, config)

  const created = singleLine(
    await runGit(ctx, request.worktreePath, ['rev-parse', 'HEAD'], signal, config),
    'rev-parse HEAD',
    config,
  )
  const written = await readCommitMessage(ctx, request.worktreePath, created, signal, config)
  if (!written.includes(trailer)) {
    throw new GatewayFailure('git-output-invalid', 'created commit does not carry this run trailer')
  }
  return { commit: created, message: written, alreadyPresent: false, observation }
}

/**
 * Search the current branch for a commit whose `Dior-Run` TRAILER carries this
 * run and attempt.
 *
 * The match is positional, not textual. `--grep` alone accepts the trailer text
 * anywhere in a message, so a commit whose prose body spelled a later attempt's
 * trailer would answer that attempt's probe and make it skip a commit it never
 * made. `%(trailers:key=…)` reports only what git parses as a trailer in the
 * message's trailing block, so a mid-body line yields nothing.
 *
 * `--grep` stays as the walk filter: candidates are few, and each is then
 * confirmed by its parsed trailer value.
 */
async function findTrailerCommit(
  ctx: Context,
  worktreePath: string,
  runId: string,
  attemptId: string,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<string | null> {
  const trailer = runTrailer(runId, attemptId)
  // `--fixed-strings` keeps the trailer a literal. An unborn branch makes log
  // fail, which is "no such commit".
  const result = await runGit(ctx, worktreePath, [
    'log',
    '--fixed-strings',
    `--grep=${trailer}`,
    `--format=%H %(trailers:key=${RUN_TRAILER_KEY},valueonly,separator=%x2C)`,
    'HEAD',
  ], signal, config, true)
  if (result.outcome.exitCode !== 0 || result.outcome.signal !== null) return null
  const wanted = `${runId}/${attemptId}`
  for (const line of result.stdout.split('\n')) {
    const separator = line.indexOf(' ')
    if (separator === -1) continue
    const commit = line.slice(0, separator)
    // A commit may carry several trailers under this key; only an exact value
    // among them identifies this attempt.
    if (line.slice(separator + 1).split(',').some(value => value.trim() === wanted)) return commit
  }
  return null
}

/** Read one commit's exact raw message body. */
async function readCommitMessage(
  ctx: Context,
  worktreePath: string,
  commit: string,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<string> {
  const result = await runGit(ctx, worktreePath, ['show', '--no-patch', '--format=%B', commit], signal, config)
  return result.stdout
}

/** One publish observed or performed by the gateway. */
export interface PushOutcome {
  /** Fully-qualified published ref. */
  readonly ref: string
  /** Commit the remote ref was observed at. */
  readonly remoteHead: string
  /** True when the probe found the remote already at this head. */
  readonly alreadyPresent: boolean
}

/**
 * Publish the attempt's task branch, or report that the remote already has it.
 *
 * The probe reads the remote ref and compares it with local `HEAD`. Equal
 * means the push already landed and nothing is sent. A remote standing at some
 * other commit is a divergence the gateway refuses: this seam has no force
 * variant, so overwriting another writer's work is not reachable from here.
 *
 * @param ctx - context carrying the subprocess capability.
 * @param request - validated push request.
 * @param signal - operation cancellation signal.
 * @param config - gateway limits.
 * @returns the published ref and the commit the remote stands at.
 */
export async function performPush(
  ctx: Context,
  request: GitPushRequest,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<PushOutcome> {
  const ref = `refs/heads/${request.branch}`
  const branch = singleLine(
    await runGit(ctx, request.worktreePath, ['branch', '--show-current'], signal, config, true),
    'branch --show-current',
    config,
    true,
  )
  if (branch !== request.branch) {
    throw new GatewayFailure('git-failed', 'worktree is not on the branch this push names')
  }
  const localHead = singleLine(
    await runGit(ctx, request.worktreePath, ['rev-parse', 'HEAD'], signal, config),
    'rev-parse HEAD',
    config,
  )
  if (localHead !== request.head) {
    throw new GatewayFailure('git-failed', 'worktree head is not the commit this push names')
  }

  const probed = await readRemoteHead(ctx, request, ref, signal, config)
  if (probed === localHead) return { ref, remoteHead: probed, alreadyPresent: true }
  if (probed !== null) {
    throw new GatewayFailure('remote-diverged', 'remote branch stands at a different commit')
  }

  throwIfAborted(signal)
  await runGit(ctx, request.worktreePath, ['push', request.remote, `${localHead}:${ref}`], signal, config)

  const confirmed = await readRemoteHead(ctx, request, ref, signal, config)
  if (confirmed !== localHead) {
    throw new GatewayFailure('git-output-invalid', 'remote ref does not match the pushed commit')
  }
  return { ref, remoteHead: confirmed, alreadyPresent: false }
}

/** Read the commit one remote ref stands at, or `null` when the ref is absent. */
async function readRemoteHead(
  ctx: Context,
  request: GitPushRequest,
  ref: string,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<string | null> {
  const result = await runGit(ctx, request.worktreePath, ['ls-remote', '--exit-code', request.remote, ref], signal, config, true)
  // Exit code 2 is ls-remote's "no matching ref", which is a legitimate probe
  // answer rather than a failure; any other non-zero exit is a real fault.
  if (result.outcome.exitCode === 2) return null
  if (result.outcome.exitCode !== 0 || result.outcome.signal !== null) {
    throw new GatewayFailure('git-failed', 'remote ref could not be read')
  }
  /* v8 ignore next 3 -- String.split always yields at least one element, so neither fallback is reachable. */
  const line = result.stdout.trim().split('\n')[0] ?? ''
  /* v8 ignore next */
  const commit = line.split(/\s+/)[0] ?? ''
  if (!/^[0-9a-f]{40,64}$/.test(commit)) {
    throw new GatewayFailure('git-output-invalid', 'remote ref listing was not a commit id')
  }
  return commit
}

/** One pull request observed or opened by the gateway. */
export interface PullRequestOutcome {
  /** Pull request URL. */
  readonly url: string
  /** True when the probe found an open request already. */
  readonly alreadyPresent: boolean
}

/**
 * Open a pull request from the task branch, or report the one already open.
 *
 * The probe asks the transport for an open request from this branch. Finding
 * one makes the operation a no-op, which is what keeps a restart from opening
 * a duplicate. The gateway never merges the request it opens.
 *
 * @param request - validated pull-request creation request.
 * @param transport - pull-request transport, real or a test double.
 * @param signal - operation cancellation signal.
 * @param config - gateway limits.
 * @returns the opened or already-open request's URL.
 */
export async function performPullRequest(
  request: PullRequestCreateRequest,
  transport: PullRequestTransport,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<PullRequestOutcome> {
  const query = {
    worktreePath: request.worktreePath,
    branch: request.branch,
    targetBranch: request.targetBranch,
    signal,
  }
  const existing = validateUrl(await transport.find(query), true)
  if (existing !== null) return { url: existing, alreadyPresent: true }

  throwIfAborted(signal)
  const body = renderPullRequestBody(request.bodyParagraphs, request.evidence, config.commitBodyColumns)
  const opened = validateUrl(await transport.open({ ...query, title: request.title, body }), false)
  /* v8 ignore next -- validateUrl returns null only when allowNull permits it. */
  if (opened === null) throw new GatewayFailure('transport-output-invalid', 'transport opened no pull request')
  return { url: opened, alreadyPresent: false }
}

/** Accept only an absolute http(s) URL from the transport. */
function validateUrl(value: string | null, allowNull: boolean): string | null {
  if (value === null) {
    if (allowNull) return null
    throw new GatewayFailure('transport-output-invalid', 'transport returned no pull request URL')
  }
  if (typeof value !== 'string' || !/^https:\/\/[^\s]+$/.test(value)) {
    throw new GatewayFailure('transport-output-invalid', 'transport returned an invalid pull request URL')
  }
  return value
}
