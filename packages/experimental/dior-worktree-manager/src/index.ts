/**
 * Managed Git worktree provisioning for Dior-agent runs. Each run attempt
 * receives its own worktree on its own task branch, so a retry never inherits
 * a predecessor's working tree. Git is invoked through the injected subprocess
 * seam with explicit argv and never through a shell; this package has no
 * merge, publish, or branch-deletion operation.
 * @module @deepseek-ai/dsh-experimental-dior-worktree-manager
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-subprocess'
import { ManagerAbort, failureFor, messageOf, toFailure } from './errors.ts'
import { validateGitExecutable } from './git.ts'
import { createWorktree, inspectWorktree, removeWorktree } from './operations.ts'
import type { WorktreeFacts } from './operations.ts'
import {
  DEFAULT_BRANCH_PREFIX,
  DEFAULT_GRACE_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_STATUS_PATHS,
  DEFAULT_TIMEOUT_MS,
  resolveConfig,
  validateCleanupRequest,
  validateCreateRequest,
  validateStatusRequest,
  WorktreeManagerInputError,
} from './validation.ts'
import type { ResolvedConfig } from './validation.ts'
import type {
  Config,
  WorktreeCleanupRequest,
  WorktreeCleanupResult,
  WorktreeCreateRequest,
  WorktreeCreateResult,
  WorktreeIdentity,
  WorktreeManagerErrorCode,
  WorktreeManagerFailure,
  WorktreeStatusRequest,
  WorktreeStatusResult,
} from './types.ts'

export type {
  Config,
  WorktreeCleanupRequest,
  WorktreeCleanupResult,
  WorktreeCreateRequest,
  WorktreeCreateResult,
  WorktreeExpectedRepo,
  WorktreeIdentity,
  WorktreeManagerErrorCode,
  WorktreeManagerFailure,
  WorktreeStatusRequest,
  WorktreeStatusResult,
} from './types.ts'
export { DiorWorktreeRunId } from './types.ts'
export {
  DEFAULT_BRANCH_PREFIX,
  DEFAULT_GRACE_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_STATUS_PATHS,
  DEFAULT_TIMEOUT_MS,
  MAX_ATTEMPT_ORDINAL,
  MAX_EXPECTED_PATHS,
  MAX_REF_LENGTH,
  MAX_RUN_ID_LENGTH,
  MAX_TIMER_DELAY_MS,
  WorktreeManagerInputError,
  isPathInside,
  resolveConfig,
  taskBranchName,
  taskWorktreePath,
  validateCleanupRequest,
  validateCreateRequest,
  validateStatusRequest,
} from './validation.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The managed-worktree provisioning service mounted by this package. */
    diorWorktreeManager: DiorWorktreeManager
  }
}

/** One in-flight operation retained so disposal can cancel and join it. */
interface ActiveOperation {
  readonly controller: AbortController
  readonly promise: Promise<unknown>
}

/** Observed worktree facts paired with the allowlist comparison they feed. */
interface StatusObservation {
  readonly facts: WorktreeFacts
  readonly unexpectedPaths: readonly string[]
}

/**
 * Abstract managed-worktree seam. The local provider below is this package's
 * only implementation. Every operation returns a fail-closed result rather
 * than throwing, so a caller branches on `ok` and `failures` instead of
 * distinguishing rejection classes.
 */
export abstract class DiorWorktreeManager extends Service {
  constructor(ctx: Context) {
    super(ctx, 'diorWorktreeManager')
  }

  /**
   * Create one isolated worktree and unique task branch for one run attempt.
   * @param request - expected repository, base ref, run identity, and attempt ordinal.
   * @returns the created worktree's detached identity, or bounded failures.
   */
  abstract create(request: WorktreeCreateRequest): Promise<WorktreeCreateResult>

  /**
   * Report independently observed status for one managed worktree.
   * @param request - expected repository, worktree path, and expected-path allowlist.
   * @returns identity, cleanliness, changed paths, and unexpected paths, or bounded failures.
   */
  abstract status(request: WorktreeStatusRequest): Promise<WorktreeStatusResult>

  /**
   * Remove exactly one managed worktree.
   * @param request - expected repository and the managed worktree path to remove.
   * @returns success, or bounded failures; the primary checkout is always refused.
   */
  abstract cleanup(request: WorktreeCleanupRequest): Promise<WorktreeCleanupResult>
}

/**
 * Local managed-worktree provider. Git runs through `ctx.subprocess.spawn()`
 * with immutable argv, a scrubbed environment, and explicit output caps.
 * Active operations are aborted and joined during disposal.
 */
export class LocalWorktreeManager extends DiorWorktreeManager {
  static inject = ['subprocess']

  /** Validated deployment paths, branch naming, output caps, and lifecycle limits. */
  static Config: z<Config> = z.object({
    gitPath: z.string().required(),
    worktreeRoot: z.string().required(),
    branchPrefix: z.string().default(DEFAULT_BRANCH_PREFIX),
    maxOutputBytes: z.natural().min(1).default(DEFAULT_MAX_OUTPUT_BYTES),
    maxStatusPaths: z.natural().min(1).default(DEFAULT_MAX_STATUS_PATHS),
    timeoutMs: z.natural().min(1).default(DEFAULT_TIMEOUT_MS),
    graceMs: z.natural().min(1).default(DEFAULT_GRACE_MS),
  })

  /** Validated configuration after schema defaults. */
  readonly config: ResolvedConfig
  private accepting = true
  private readonly active = new Set<ActiveOperation>()

  /**
   * @param ctx - context carrying the subprocess capability.
   * @param config - schema-resolved deployment limits.
   */
  constructor(ctx: Context, config?: Config) {
    super(ctx)
    const resolved = resolveConfig(config)
    this.config = { ...resolved, gitPath: validateGitExecutable(resolved.gitPath) }
    ctx.effect(() => async () => {
      this.accepting = false
      const operations = [...this.active]
      for (const operation of operations) {
        operation.controller.abort(new ManagerAbort('cancelled', 'Dior-agent worktree manager disposed'))
      }
      await Promise.allSettled(operations.map(operation => operation.promise))
    }, 'dior worktree manager teardown')
  }

  /**
   * Create one worktree. Invalid input becomes a failed result before any
   * filesystem or subprocess work, so direct and command callers share the
   * same fail-closed behavior.
   * @param input - caller request validated at this service boundary.
   * @returns the created identity, or bounded failures.
   */
  async create(input: WorktreeCreateRequest): Promise<WorktreeCreateResult> {
    return this.run<WorktreeCreateRequest, WorktreeIdentity, WorktreeCreateResult>(
      () => validateCreateRequest(input),
      (request, signal) => createWorktree(this.ctx, request, signal, this.config),
      identity => ({ ok: true, identity, failures: [] }),
      failures => ({ ok: false, identity: null, failures }),
    )
  }

  /**
   * Report status for one managed worktree.
   * @param input - caller request validated at this service boundary.
   * @returns observed status facts, or bounded failures.
   */
  async status(input: WorktreeStatusRequest): Promise<WorktreeStatusResult> {
    return this.run<WorktreeStatusRequest, StatusObservation, WorktreeStatusResult>(
      () => validateStatusRequest(input, this.config),
      async (request, signal) => {
        const facts = await inspectWorktree(this.ctx, request, signal, this.config)
        const expected = new Set(request.expectedPaths)
        const unexpectedPaths = facts.changedPaths.filter(path => !expected.has(path))
        return { facts, unexpectedPaths }
      },
      ({ facts, unexpectedPaths }) => ({
        ok: unexpectedPaths.length === 0,
        identity: facts.identity,
        clean: facts.changedPaths.length === 0,
        changedPaths: [...facts.changedPaths],
        unexpectedPaths,
        failures: unexpectedPaths.length === 0
          ? []
          : [this.failure('unexpected-paths', 'worktree contains changed paths outside the expected allowlist')],
      }),
      failures => ({ ok: false, identity: null, clean: null, changedPaths: [], unexpectedPaths: [], failures }),
    )
  }

  /**
   * Remove one managed worktree.
   *
   * `deleteBranch` is validated and then refused: this package performs no
   * branch deletion, and reports the refusal rather than silently ignoring the
   * request. See the package README for the reasoning.
   *
   * @param input - caller request validated at this service boundary.
   * @returns success, or bounded failures.
   */
  async cleanup(input: WorktreeCleanupRequest): Promise<WorktreeCleanupResult> {
    return this.run<WorktreeCleanupRequest, void, WorktreeCleanupResult>(
      () => {
        const request = validateCleanupRequest(input, this.config)
        if (request.deleteBranch) {
          throw new WorktreeManagerInputError(
            'branch deletion is outside this package; request.deleteBranch must be false',
          )
        }
        return request
      },
      (request, signal) => removeWorktree(this.ctx, request, signal, this.config),
      () => ({ ok: true, failures: [] }),
      failures => ({ ok: false, failures }),
    )
  }

  /**
   * Validate, bound, and run one operation under a cancellable timeout.
   *
   * All three operations share this shape: reject invalid input before any
   * side effect, run under a controller that disposal can abort, and convert
   * every error into the closed public failure vocabulary.
   */
  private async run<Request, Value, Result>(
    validate: () => Request,
    execute: (request: Request, signal: AbortSignal) => Promise<Value>,
    succeed: (value: Value) => Result,
    fail: (failures: readonly WorktreeManagerFailure[]) => Result,
  ): Promise<Result> {
    if (!this.accepting) {
      return fail([this.failure('cancelled', 'Dior-agent worktree manager is disposed')])
    }
    let request: Request
    try {
      request = validate()
    } catch (error: unknown) {
      /* v8 ignore next -- validation throws WorktreeManagerInputError for every reachable input failure. */
      const code = error instanceof WorktreeManagerInputError ? error.code : 'invalid-input'
      return fail([this.failure(code, messageOf(error, this.config))])
    }

    const controller = new AbortController()
    const callerSignal = (request as { signal?: AbortSignal }).signal
    const onCallerAbort = (): void => {
      controller.abort(new ManagerAbort('cancelled', 'Dior-agent worktree operation cancelled by caller'))
    }
    if (callerSignal !== undefined) {
      if (callerSignal.aborted) onCallerAbort()
      else callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
    const timeout = setTimeout(() => {
      controller.abort(new ManagerAbort('timeout', 'Dior-agent worktree operation timed out'))
    }, this.config.timeoutMs)

    const operation = execute(request, controller.signal)
    const active: ActiveOperation = { controller, promise: operation }
    this.active.add(active)
    try {
      return succeed(await operation)
    } catch (error: unknown) {
      return fail([toFailure(error, 'host-unavailable', this.config)])
    } finally {
      this.active.delete(active)
      clearTimeout(timeout)
      callerSignal?.removeEventListener('abort', onCallerAbort)
    }
  }

  /** Build one bounded, redacted failure from this provider's limits. */
  private failure(code: WorktreeManagerErrorCode, message: string): WorktreeManagerFailure {
    return failureFor(code, message, this.config)
  }
}

/** Default Loader target: the local Host implementation. */
export default LocalWorktreeManager
