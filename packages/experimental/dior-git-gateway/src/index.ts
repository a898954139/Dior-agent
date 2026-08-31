/**
 * Dior-agent git gateway. This package is the only dior package permitted to
 * run commands against an attempt worktree, so independent test re-derivation
 * for HostVerify lives here rather than in the read-only worktree verifier.
 * Commands are spawned with explicit argv through the injected subprocess seam
 * and never through a shell; this package has no merge, publish, or
 * branch-deletion operation.
 * @module @deepseek-ai/dsh-experimental-dior-git-gateway
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { parseRecoveryIntent } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { RecoveryIntent } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import { GatewayAbort, failureFor, messageOf, toFailure } from './errors.ts'
import { awaitWithAbort } from './lifecycle.ts'
import { deriveTestResult } from './verify-tests.ts'
import type { DerivedTestResult } from './verify-tests.ts'
import { performCommit, performPullRequest, performPush } from './operations.ts'
import { createClientTransport } from './transport.ts'
import { evaluateSecurityTriggers } from './security-triggers.ts'
import { conventionalSubject } from './commit-message.ts'
import {
  DEFAULT_COMMIT_BODY_COLUMNS,
  DEFAULT_GRACE_MS,
  DEFAULT_MAX_COMMAND_ARGS,
  DEFAULT_MAX_COMMAND_BYTES,
  DEFAULT_MAX_DIFF_SCAN_BYTES,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_STAGED_PATHS,
  DEFAULT_TIMEOUT_MS,
  GitGatewayInputError,
  resolveConfig,
  validateCommitRequest,
  validatePullRequestRequest,
  validatePushRequest,
  validateSecurityTriggerInput,
  validateVerifyTestsRequest,
} from './validation.ts'
import type { ResolvedConfig } from './validation.ts'
import type {
  Config,
  DiorGitChange,
  DiorWorktreeChange,
  GitCommitRequest,
  GitCommitResult,
  GitGatewayErrorCode,
  GitGatewayFailure,
  GitPushRequest,
  GitPushResult,
  PullRequestCreateRequest,
  PullRequestCreateResult,
  PullRequestTransport,
  SecurityTriggerInput,
  SecurityTriggerResult,
  VerifyTestsRequest,
  VerifyTestsResult,
} from './types.ts'

export type {
  Config,
  DiorGitChange,
  DiorWorktreeChange,
  GateEvidence,
  GitCommitRequest,
  GitCommitResult,
  GitGatewayErrorCode,
  GitGatewayFailure,
  GitPushRequest,
  GitPushResult,
  PullRequestCreateRequest,
  PullRequestCreateResult,
  PullRequestOpen,
  PullRequestQuery,
  PullRequestTransport,
  SecurityTriggerClass,
  SecurityTriggerHit,
  SecurityTriggerInput,
  SecurityTriggerPatterns,
  SecurityTriggerResult,
  TestClaim,
  TestObservation,
  VerifyTestsRequest,
  VerifyTestsResult,
} from './types.ts'
export {
  DEFAULT_COMMIT_BODY_COLUMNS,
  DEFAULT_GRACE_MS,
  DEFAULT_MAX_COMMAND_ARGS,
  DEFAULT_MAX_COMMAND_BYTES,
  DEFAULT_MAX_DIFF_SCAN_BYTES,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_STAGED_PATHS,
  DEFAULT_TIMEOUT_MS,
  GitGatewayInputError,
  MAX_COMMIT_TEXT_LENGTH,
  MAX_GATE_EVIDENCE,
  MAX_IDENTITY_LENGTH,
  MAX_TIMER_DELAY_MS,
  compilePatterns,
  exactAbsolutePath,
  resolveConfig,
  resolveSecurityTriggers,
  validateCommand,
  validateCommitRequest,
  validateExecutable,
  validatePullRequestRequest,
  validatePushRequest,
  validateSecurityTriggerInput,
  validateVerifyTestsRequest,
} from './validation.ts'
export type { ResolvedConfig, Validated } from './validation.ts'
export {
  TEST_CLAIM_CONTRADICTION,
  TEST_COMMAND_FAILED,
  TEST_OUTPUT_TRUNCATED,
  deriveTestResult,
} from './verify-tests.ts'
export type { DerivedTestResult } from './verify-tests.ts'
export {
  CHECKS_RUN_HEADING,
  RUN_TRAILER_KEY,
  conventionalSubject,
  renderChecksRun,
  renderCommitMessage,
  renderEvidenceSummary,
  renderPullRequestBody,
  runTrailer,
  wrapProse,
} from './commit-message.ts'
export {
  DEFAULT_SECURITY_TRIGGERS,
  MAX_TRIGGER_EVIDENCE,
  MAX_TRIGGER_EXCERPT_BYTES,
  SECURITY_TRIGGER_CLASSES,
  evaluateSecurityTriggers,
} from './security-triggers.ts'
export type { ResolvedSecurityTriggers } from './security-triggers.ts'
export { createClientTransport } from './transport.ts'
export { observeWorktree, performCommit, performPullRequest, performPush } from './operations.ts'
export type { CommitOutcome, PullRequestOutcome, PushOutcome, WorktreeObservation } from './operations.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The Dior-agent git gateway service mounted by this package. */
    diorGitGateway: DiorGitGateway
  }
}

/** One in-flight operation retained so disposal can cancel and join it. */
interface ActiveOperation {
  readonly controller: AbortController
  readonly promise: Promise<unknown>
}

/**
 * Abstract git gateway seam. The local provider below is this package's only
 * implementation. Every operation returns a fail-closed result rather than
 * throwing, so a caller branches on `ok` and `failures` instead of
 * distinguishing rejection classes.
 */
export abstract class DiorGitGateway extends Service {
  constructor(ctx: Context) {
    super(ctx, 'diorGitGateway')
  }

  /**
   * Re-run one node's declared test command inside its attempt worktree and
   * emit a receipt derived from the observed exit code alone.
   * @param request - worktree identity, declared argv command, timeout, and the node's claim.
   * @returns the derived receipt and observation, or bounded failures.
   */
  abstract verifyTests(request: VerifyTestsRequest): Promise<VerifyTestsResult>

  /**
   * Create this run's auto-commit in an attempt worktree, staging exactly the
   * requested paths and probing first for a commit this run already made.
   * @param request - worktree, run and attempt identity, message parts, receipt-backed gates, and the staging allowlist.
   * @param agent - Agent whose Session records the intent and outcome; omitted when the caller logs them.
   * @returns the created or already-present commit, or bounded failures.
   */
  abstract commit(request: GitCommitRequest, agent?: Agent): Promise<GitCommitResult>

  /**
   * Publish the attempt's task branch to the configured remote, probing first
   * for a remote ref already standing at the local head.
   * @param request - worktree, remote, branch, and the head commit expected locally.
   * @param agent - Agent whose Session records the intent and outcome; omitted when the caller logs them.
   * @returns the published ref, or bounded failures.
   */
  abstract push(request: GitPushRequest, agent?: Agent): Promise<GitPushResult>

  /**
   * Open a pull request from the task branch to the target branch, probing
   * first for one already open from that branch. Never merges it.
   * @param request - worktree, branches, title, prose body, and the receipts summarized as evidence.
   * @param agent - Agent whose Session records the intent and outcome; omitted when the caller logs them.
   * @returns the opened or already-open request's URL, or bounded failures.
   */
  abstract createPullRequest(request: PullRequestCreateRequest, agent?: Agent): Promise<PullRequestCreateResult>

  /**
   * Evaluate which security triggers one mutating attempt's changes fire.
   *
   * Pure: it reads changed paths and diff content, never a node's objective
   * text, and reports hits for the controller to act on rather than acting.
   *
   * @param input - the attempt's changed repository-relative paths and unified diff text.
   * @returns which trigger classes fired, with bounded matching evidence.
   */
  abstract securityTriggers(input: SecurityTriggerInput): SecurityTriggerResult
}

/**
 * Local git gateway provider. Commands run through `ctx.subprocess.spawn()`
 * with immutable argv and explicit output caps. Active operations are aborted
 * and joined during disposal.
 */
export class LocalGitGateway extends DiorGitGateway {
  static inject = ['subprocess']

  /** Validated deployment output caps, argv caps, executables, and lifecycle limits. */
  static Config: z<Config> = z.object({
    maxOutputBytes: z.natural().min(1).default(DEFAULT_MAX_OUTPUT_BYTES),
    timeoutMs: z.natural().min(1).default(DEFAULT_TIMEOUT_MS),
    graceMs: z.natural().min(1).default(DEFAULT_GRACE_MS),
    maxCommandArgs: z.natural().min(1).default(DEFAULT_MAX_COMMAND_ARGS),
    maxCommandBytes: z.natural().min(1).default(DEFAULT_MAX_COMMAND_BYTES),
    gitPath: z.string(),
    pullRequestClientPath: z.string(),
    commitBodyColumns: z.natural().min(1).default(DEFAULT_COMMIT_BODY_COLUMNS),
    maxStagedPaths: z.natural().min(1).default(DEFAULT_MAX_STAGED_PATHS),
    securityTriggers: z.dict(z.object({
      paths: z.array(z.string()),
      content: z.array(z.string()),
    })),
    maxDiffScanBytes: z.natural().min(1).default(DEFAULT_MAX_DIFF_SCAN_BYTES),
  })

  /** Validated configuration after schema defaults. */
  readonly config: ResolvedConfig
  private accepting = true
  private readonly active = new Set<ActiveOperation>()
  private readonly transport: PullRequestTransport

  /**
   * @param ctx - context carrying the subprocess capability.
   * @param config - schema-resolved deployment limits.
   * @param transport - pull-request transport; defaults to the configured client.
   */
  constructor(ctx: Context, config?: Config, transport?: PullRequestTransport) {
    super(ctx)
    this.config = resolveConfig(config)
    this.transport = transport ?? createClientTransport(ctx, this.config)
    ctx.effect(() => async () => {
      this.accepting = false
      const operations = [...this.active]
      for (const operation of operations) {
        operation.controller.abort(new GatewayAbort('cancelled', 'Dior-agent git gateway disposed'))
      }
      await Promise.allSettled(operations.map(operation => operation.promise))
    }, 'dior git gateway teardown')
  }

  /**
   * Independently re-derive one node's test result.
   *
   * Invalid input becomes a failed result before any subprocess work, and a
   * request that never produced an observation yields `receipt: null` — a
   * caller can never read "could not verify" as "verified as passing".
   *
   * @param input - caller request validated at this service boundary.
   * @returns the derived receipt and observation, or bounded failures.
   */
  async verifyTests(input: VerifyTestsRequest): Promise<VerifyTestsResult> {
    if (!this.accepting) {
      return this.rejected([this.failure('cancelled', 'Dior-agent git gateway is disposed')])
    }
    let request: VerifyTestsRequest
    try {
      request = validateVerifyTestsRequest(input, this.config)
    } catch (error: unknown) {
      /* v8 ignore next -- validation throws GitGatewayInputError for every reachable input failure. */
      const code = error instanceof GitGatewayInputError ? error.code : 'invalid-input'
      return this.rejected([this.failure(code, messageOf(error, this.config))])
    }

    const controller = new AbortController()
    const onCallerAbort = (): void => {
      controller.abort(new GatewayAbort('cancelled', 'Dior-agent test verification cancelled by caller'))
    }
    if (request.signal !== undefined) {
      if (request.signal.aborted) onCallerAbort()
      else request.signal.addEventListener('abort', onCallerAbort, { once: true })
    }
    const timeout = setTimeout(() => {
      controller.abort(new GatewayAbort('timeout', 'Dior-agent test verification timed out'))
    }, request.timeoutMs)

    const operation = deriveTestResult(this.ctx, request, controller.signal, this.config, this.now)
    const active: ActiveOperation = { controller, promise: operation }
    this.active.add(active)
    try {
      const derived: DerivedTestResult = await operation
      return {
        ok: derived.agreed,
        receipt: derived.receipt,
        observation: derived.observation,
        failures: derived.agreed
          ? []
          : derived.receipt.outcome.failureCodes.map(code =>
            this.failure('verification-failed', `independent test verification recorded ${code}`)),
      }
    } catch (error: unknown) {
      return this.rejected([toFailure(error, 'host-unavailable', this.config)])
    } finally {
      this.active.delete(active)
      clearTimeout(timeout)
      request.signal?.removeEventListener('abort', onCallerAbort)
    }
  }

  /**
   * Create this run's auto-commit, or report the one this run already made.
   *
   * The `Dior-Run` trailer is what makes a restart safe: the probe looks for a
   * commit carrying this run and attempt before staging anything, so a crash
   * between the flushed intent and the commit cannot produce a duplicate.
   *
   * @param input - caller request validated at this service boundary.
   * @param agent - Agent whose Session records the intent and outcome.
   * @returns the created or already-present commit, or bounded failures.
   */
  async commit(input: GitCommitRequest, agent?: Agent): Promise<GitCommitResult> {
    const validated = this.validate(input, validateCommitRequest)
    if (validated.failures !== null) {
      return { ok: false, commit: null, alreadyPresent: false, message: null, failures: validated.failures }
    }
    const request = validated.value
    const intent = this.intent('git_commit', `${request.runId}:commit`, request.nodeId, request.attemptId)
    this.appendGit(agent, { version: 1, intent, phase: 'intent', ok: false })

    return this.runOperation<GitCommitResult>(request.timeoutMs, request.signal, async (signal) => {
      const outcome = await performCommit(this.ctx, {
        ...request,
        subject: conventionalSubject(request.commitType, request.commitScope, request.subject),
      }, signal, this.config)
      this.appendWorktree(agent, {
        version: 1,
        worktreePath: request.worktreePath,
        branch: outcome.observation.branch,
        head: outcome.commit,
        nodeId: request.nodeId,
        attemptId: request.attemptId,
        changedPaths: outcome.observation.changedPaths,
        unexpectedPaths: outcome.observation.unexpectedPaths,
      })
      this.appendGit(agent, {
        version: 1,
        intent,
        phase: 'outcome',
        ok: true,
        commit: outcome.commit,
        alreadyPresent: outcome.alreadyPresent,
      })
      return {
        ok: true,
        commit: outcome.commit,
        alreadyPresent: outcome.alreadyPresent,
        message: outcome.message,
        failures: [],
      }
    }, (failure) => {
      this.appendGit(agent, { version: 1, intent, phase: 'outcome', ok: false, failureCodes: [failure.code] })
      return { ok: false, commit: null, alreadyPresent: false, message: null, failures: [failure] }
    })
  }

  /**
   * Publish the attempt's task branch, or report that the remote already has it.
   *
   * @param input - caller request validated at this service boundary.
   * @param agent - Agent whose Session records the intent and outcome.
   * @returns the published ref, or bounded failures.
   */
  async push(input: GitPushRequest, agent?: Agent): Promise<GitPushResult> {
    const validated = this.validate(input, validatePushRequest)
    if (validated.failures !== null) {
      return { ok: false, ref: null, remoteHead: null, alreadyPresent: false, failures: validated.failures }
    }
    const request = validated.value
    const intent = this.intent('git_push', `${request.branch}:${request.head}:push`, request.nodeId, null)
    this.appendGit(agent, { version: 1, intent, phase: 'intent', ok: false })

    return this.runOperation<GitPushResult>(request.timeoutMs, request.signal, async (signal) => {
      const outcome = await performPush(this.ctx, request, signal, this.config)
      this.appendGit(agent, {
        version: 1,
        intent,
        phase: 'outcome',
        ok: true,
        ref: outcome.ref,
        alreadyPresent: outcome.alreadyPresent,
      })
      return {
        ok: true,
        ref: outcome.ref,
        remoteHead: outcome.remoteHead,
        alreadyPresent: outcome.alreadyPresent,
        failures: [],
      }
    }, (failure) => {
      this.appendGit(agent, { version: 1, intent, phase: 'outcome', ok: false, failureCodes: [failure.code] })
      return { ok: false, ref: null, remoteHead: null, alreadyPresent: false, failures: [failure] }
    })
  }

  /**
   * Open a pull request from the task branch, or report the one already open.
   *
   * @param input - caller request validated at this service boundary.
   * @param agent - Agent whose Session records the intent and outcome.
   * @returns the opened or already-open request's URL, or bounded failures.
   */
  async createPullRequest(input: PullRequestCreateRequest, agent?: Agent): Promise<PullRequestCreateResult> {
    const validated = this.validate(input, validatePullRequestRequest)
    if (validated.failures !== null) {
      return { ok: false, url: null, alreadyPresent: false, failures: validated.failures }
    }
    const request = validated.value
    const intent = this.intent('pr_create', `${request.branch}:${request.targetBranch}:pr`, request.nodeId, null)
    this.appendGit(agent, { version: 1, intent, phase: 'intent', ok: false })

    return this.runOperation<PullRequestCreateResult>(request.timeoutMs, request.signal, async (signal) => {
      const outcome = await performPullRequest(request, this.transport, signal, this.config)
      this.appendGit(agent, {
        version: 1,
        intent,
        phase: 'outcome',
        ok: true,
        url: outcome.url,
        alreadyPresent: outcome.alreadyPresent,
      })
      return { ok: true, url: outcome.url, alreadyPresent: outcome.alreadyPresent, failures: [] }
    }, (failure) => {
      this.appendGit(agent, { version: 1, intent, phase: 'outcome', ok: false, failureCodes: [failure.code] })
      return { ok: false, url: null, alreadyPresent: false, failures: [failure] }
    })
  }

  /**
   * Evaluate which security triggers one attempt's changes fire.
   *
   * @param input - the attempt's changed repository-relative paths and unified diff text.
   * @returns which trigger classes fired, with bounded matching evidence.
   */
  securityTriggers(input: SecurityTriggerInput): SecurityTriggerResult {
    const validated = validateSecurityTriggerInput(input, this.config)
    return evaluateSecurityTriggers(validated, this.config.securityTriggers, this.config.maxDiffScanBytes)
  }

  /** Timestamp source for emitted receipts; overridden in tests for determinism. */
  protected now = (): Date => new Date()

  /** Build the durable recovery intent for one mutation. */
  private intent(
    kind: RecoveryIntent['kind'],
    idempotencyKey: string,
    nodeId: string,
    attemptId: string | null,
  ): RecoveryIntent {
    return parseRecoveryIntent({ kind, idempotencyKey, nodeId, attemptId })
  }

  /** Append one git record when the caller supplied a Session-bearing Agent. */
  private appendGit(agent: Agent | undefined, change: DiorGitChange): void {
    agent?.session.append('dior/git', change)
  }

  /** Append one worktree observation when the caller supplied a Session-bearing Agent. */
  private appendWorktree(agent: Agent | undefined, change: DiorWorktreeChange): void {
    agent?.session.append('dior/worktree', change)
  }

  /**
   * Validate one request, converting a rejection into bounded failures.
   *
   * Validation runs before any intent is written, so a malformed request never
   * leaves an intent recording a mutation that was never attempted.
   */
  private validate<T>(
    input: unknown,
    validator: (value: unknown, config: ResolvedConfig) => T,
  ): { readonly value: T; readonly failures: null } | { readonly value: never; readonly failures: readonly GitGatewayFailure[] } {
    if (!this.accepting) {
      return { failures: [this.failure('cancelled', 'Dior-agent git gateway is disposed')] } as never
    }
    try {
      return { value: validator(input, this.config), failures: null }
    } catch (error: unknown) {
      /* v8 ignore next -- validation throws GitGatewayInputError for every reachable input failure. */
      const code = error instanceof GitGatewayInputError ? error.code : 'invalid-input'
      return { failures: [this.failure(code, messageOf(error, this.config))] } as never
    }
  }

  /**
   * Run one bounded operation under the caller's cancellation and timeout.
   *
   * Failure is never thrown to the caller: it is converted through `onFailure`
   * into the operation's own typed result, which is what lets a controller
   * read any git failure as `blocked{reason:'git-failure'}` without
   * distinguishing rejection classes.
   */
  private async runOperation<T>(
    timeoutMs: number,
    callerSignal: AbortSignal | undefined,
    body: (signal: AbortSignal) => Promise<T>,
    onFailure: (failure: GitGatewayFailure) => T,
  ): Promise<T> {
    const controller = new AbortController()
    const onCallerAbort = (): void => {
      controller.abort(new GatewayAbort('cancelled', 'Dior-agent git operation cancelled by caller'))
    }
    if (callerSignal !== undefined) {
      if (callerSignal.aborted) onCallerAbort()
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
    const timeout = setTimeout(() => {
      controller.abort(new GatewayAbort('timeout', 'Dior-agent git operation timed out'))
    }, timeoutMs)

    const operation = body(controller.signal)
    const active: ActiveOperation = { controller, promise: operation }
    this.active.add(active)
    try {
      // Race the abort rather than only passing the signal down: a transport is
      // an external client, and one that ignores its signal must still not be
      // able to hold this operation open past its timeout.
      return await awaitWithAbort(operation, controller.signal)
    } catch (error: unknown) {
      return onFailure(toFailure(error, 'host-unavailable', this.config))
    } finally {
      this.active.delete(active)
      clearTimeout(timeout)
      callerSignal?.removeEventListener('abort', onCallerAbort)
    }
  }

  /** Build a fully failed result carrying no receipt and no observation. */
  private rejected(failures: readonly GitGatewayFailure[]): VerifyTestsResult {
    return { ok: false, receipt: null, observation: null, failures }
  }

  /** Build one bounded, redacted failure from this provider's limits. */
  private failure(code: GitGatewayErrorCode, message: string): GitGatewayFailure {
    return failureFor(code, message, this.config)
  }
}

/** Default Loader target: the local Host implementation. */
export default LocalGitGateway
