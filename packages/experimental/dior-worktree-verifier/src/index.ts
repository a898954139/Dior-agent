/**
 * Read-only Host verifier for Dior-agent explicit worktrees. Git is invoked
 * through the injected subprocess seam with immutable argv; this package has
 * no create, switch, merge, delete, repair, or shell-command operation.
 * @module @deepseek-ai/dsh-experimental-dior-worktree-verifier
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { inspectArtifacts, uncheckedArtifacts } from './artifacts.ts'
import { appendFailure, failureFor, messageOf, toFailure, VerificationAbort } from './errors.ts'
import { inspectGit, validateGitExecutable } from './git.ts'
import { assertHostUnchanged, inspectHostPaths } from './host.ts'
import type { HostFacts } from './host.ts'
import { throwIfAborted } from './lifecycle.ts'
import { resolveConfig, validateRequest, WorktreeInputError } from './validation.ts'
import type { ResolvedConfig } from './validation.ts'
import {
  DEFAULT_GRACE_MS,
  DEFAULT_MAX_ARTIFACT_BYTES,
  DEFAULT_MAX_ARTIFACTS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_STATUS_PATHS,
  DEFAULT_TIMEOUT_MS,
} from './validation.ts'
import type {
  Config,
  HostVerification,
  WorktreeArtifactVerification,
  WorktreeDiffCheck,
  WorktreeIdentity,
  WorktreeVerification,
  WorktreeVerificationErrorCode,
  WorktreeVerificationFailure,
  WorktreeVerifyRequest,
  WorktreeVerifyResult,
} from './types.ts'

export type {
  Config,
  HostVerification,
  HostVerifyRequest,
  HostVerifyResult,
  WorktreeArtifactManifestEntry,
  WorktreeArtifactVerification,
  WorktreeDiffCheck,
  WorktreeIdentity,
  WorktreeVerification,
  WorktreeVerificationErrorCode,
  WorktreeVerificationFailure,
  WorktreeVerifyRequest,
  WorktreeVerifyResult,
} from './types.ts'
export {
  DEFAULT_GRACE_MS,
  DEFAULT_MAX_ARTIFACT_BYTES,
  DEFAULT_MAX_ARTIFACTS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_STATUS_PATHS,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMER_DELAY_MS,
  WorktreeInputError,
  isPathInside,
  resolveConfig,
  validateRequest,
} from './validation.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The explicit-worktree Host verifier mounted by this package. */
    diorWorktreeVerifier: WorktreeVerifier
  }
}

interface ActiveVerification {
  readonly controller: AbortController
  readonly promise: Promise<WorktreeVerifyResult>
}

/**
 * Abstract Host verification seam. The local provider below is the package's
 * only implementation; callers receive independent worktree, artifact, and
 * Host outcomes from {@link verify}.
 */
export abstract class WorktreeVerifier extends Service {
  constructor(ctx: Context) {
    super(ctx, 'diorWorktreeVerifier')
  }

  /**
   * Verify one exact absolute worktree and bounded artifact manifest.
   * @param request - immutable paths, expected identity, manifest, and signal.
   * @returns detached independent verification outcomes; no mutation is performed.
   */
  abstract verify(request: WorktreeVerifyRequest): Promise<WorktreeVerifyResult>
}

/**
 * Local read-only verifier. Git calls run with `ctx.subprocess.spawn()` and
 * explicit output caps; files are opened with no-follow semantics and read in
 * bounded chunks. Active calls are aborted and joined during disposal.
 */
export class LocalWorktreeVerifier extends WorktreeVerifier {
  static inject = ['subprocess']

  /** Validated deployment caps for Git output, artifacts, and lifecycle. */
  static Config: z<Config> = z.object({
    gitPath: z.string().required(),
    maxArtifacts: z.natural().min(1).default(DEFAULT_MAX_ARTIFACTS),
    maxArtifactBytes: z.natural().min(1).default(DEFAULT_MAX_ARTIFACT_BYTES),
    maxOutputBytes: z.natural().min(1).default(DEFAULT_MAX_OUTPUT_BYTES),
    maxStatusPaths: z.natural().min(1).default(DEFAULT_MAX_STATUS_PATHS),
    timeoutMs: z.natural().min(1).default(DEFAULT_TIMEOUT_MS),
    graceMs: z.natural().min(1).default(DEFAULT_GRACE_MS),
  })

  /** Validated configuration after schema defaults. */
  readonly config: ResolvedConfig
  private accepting = true
  private readonly active = new Set<ActiveVerification>()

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
        operation.controller.abort(new VerificationAbort('cancelled', 'Dior-agent verifier disposed'))
      }
      await Promise.allSettled(operations.map(operation => operation.promise))
    }, 'dior worktree verifier teardown')
  }

  /**
   * Verify one request. Invalid input is returned as a failed result before
   * any filesystem read or subprocess launch, so direct callers and command
   * callers share the same fail-closed behavior.
   * @param input - caller request validated at this service boundary.
   * @returns independent bounded verification outcomes.
   */
  async verify(input: WorktreeVerifyRequest): Promise<WorktreeVerifyResult> {
    if (!this.accepting) return failedResult('cancelled', 'Dior-agent verifier is disposed', this.config)

    let request: WorktreeVerifyRequest
    try {
      request = validateRequest(input, this.config)
    } catch (error: unknown) {
      /* v8 ignore next -- validation throws WorktreeInputError for every reachable input failure. */
      const code = error instanceof WorktreeInputError ? error.code : 'invalid-input'
      return failedResult(code, messageOf(error, this.config), this.config)
    }

    const controller = new AbortController()
    const onCallerAbort = (): void => {
      controller.abort(new VerificationAbort('cancelled', 'Dior-agent verification cancelled by caller'))
    }
    if (request.signal !== undefined) {
      if (request.signal.aborted) onCallerAbort()
      else request.signal.addEventListener('abort', onCallerAbort, { once: true })
    }
    const timeout = setTimeout(() => {
      controller.abort(new VerificationAbort('timeout', 'Dior-agent verification timed out'))
    }, this.config.timeoutMs)

    const operation = this.execute(request, controller.signal)
    const active: ActiveVerification = { controller, promise: operation }
    this.active.add(active)
    try {
      return await operation
    /* v8 ignore next -- execute() normalizes every expected failure; this is a provider-contract backstop. */
    } catch (error: unknown) {
      /* v8 ignore next -- execute() catches all expected errors before this outer promise boundary. */
      return failedResult('host-unavailable', messageOf(error, this.config), this.config)
    } finally {
      this.active.delete(active)
      clearTimeout(timeout)
      request.signal?.removeEventListener('abort', onCallerAbort)
    }
  }

  private async execute(request: WorktreeVerifyRequest, signal: AbortSignal): Promise<WorktreeVerifyResult> {
    const worktreeFailures: WorktreeVerificationFailure[] = []
    const artifactFailures: WorktreeVerificationFailure[] = []
    const hostFailures: WorktreeVerificationFailure[] = []
    let identity: WorktreeIdentity | null = null
    let clean: boolean | null = null
    let diff: WorktreeDiffCheck | null = null
    let artifacts: WorktreeArtifactVerification = { passed: true, entries: [], failures: [] }
    let hostAvailable = false

    try {
      throwIfAborted(signal)
      if (!(this.ctx.subprocess instanceof LocalSubprocessRuntime)) {
        const failure = failureFor(
          'execution-world-mismatch',
          'Host filesystem and subprocess providers do not share a proven local execution world',
          this.config,
        )
        hostFailures.push(failure)
        worktreeFailures.push(failureFor('not-checked', 'worktree was not checked after execution-world admission failed', this.config))
        artifacts = uncheckedArtifacts(request.artifacts, this.config)
        artifactFailures.push(...artifacts.failures)
        return assembleResult(worktreeFailures, artifactFailures, hostFailures, identity, clean, diff, artifacts, hostAvailable)
      }
      let host: HostFacts
      try {
        host = await inspectHostPaths(request, signal)
        hostAvailable = true
      } catch (error: unknown) {
        /* v8 ignore next -- cancellation during local lstat admission needs a stalled filesystem call. */
        if (error instanceof VerificationAbort) throw error
        const failure = toFailure(error, 'host-unavailable', this.config)
        hostFailures.push(failure)
        worktreeFailures.push(failureFor('worktree-unavailable', failure.message, this.config))
        artifacts = uncheckedArtifacts(request.artifacts, this.config)
        artifactFailures.push(...artifacts.failures)
        return assembleResult(worktreeFailures, artifactFailures, hostFailures, identity, clean, diff, artifacts, hostAvailable)
      }

      try {
        const git = await inspectGit(this.ctx, request, host.worktree.realpath, signal, this.config)
        identity = git.identity
        clean = git.clean
        diff = git.diff
        worktreeFailures.push(...git.failures)
      } catch (error: unknown) {
        /* v8 ignore next -- cancellation after Git admission needs a stalled post-check filesystem call. */
        if (error instanceof VerificationAbort) throw error
        const failure = toFailure(error, 'git-failed', this.config)
        worktreeFailures.push(failure)
        if (failure.code === 'git-spawn-failed') appendFailure(hostFailures, failureFor('host-unavailable', failure.message, this.config))
      }

      artifacts = await inspectArtifacts(request.worktreePath, host.worktree.realpath, request.artifacts, signal, this.config)
      artifactFailures.push(...artifacts.failures)
      try {
        await assertHostUnchanged(request, host, signal)
      } catch (error: unknown) {
        /* v8 ignore next -- cancellation during the final identity read needs a stalled filesystem call. */
        if (error instanceof VerificationAbort) throw error
        const failure = toFailure(error, 'host-state-changed', this.config)
        appendFailure(hostFailures, failure)
        appendFailure(worktreeFailures, failure)
        appendFailure(artifactFailures, failure)
      }
    } catch (error: unknown) {
      /* v8 ignore start -- this final catch only protects an impossible provider-contract violation;
       * all reachable cancellation and provider errors are normalized in their owning branches. */
      if (error instanceof VerificationAbort) {
        const failure = failureFor(error.code, error.message, this.config)
        appendFailure(worktreeFailures, failure)
        appendFailure(artifactFailures, failure)
        appendFailure(hostFailures, failure)
      /* v8 ignore next 2 -- execute() catches every expected provider failure at its owning operation. */
      } else {
        /* v8 ignore next -- execute() catches every expected provider failure at its owning operation. */
        appendFailure(hostFailures, toFailure(error, 'host-unavailable', this.config))
      }
      /* v8 ignore stop */
    }

    /* v8 ignore next -- a failed Git operation always records a worktree failure before returning. */
    if (identity === null && worktreeFailures.length === 0) {
      worktreeFailures.push(failureFor('not-repository', 'Git did not return a worktree identity', this.config))
    }
    return assembleResult(worktreeFailures, artifactFailures, hostFailures, identity, clean, diff, artifacts, hostAvailable)
  }
}

/** Default Loader target: the local Host implementation. */
export default LocalWorktreeVerifier

/** Return a failed result with one bounded reason visible in every category. */
function failedResult(code: WorktreeVerificationErrorCode, message: string, config: ResolvedConfig): WorktreeVerifyResult {
  const failure = failureFor(code, message, config)
  return assembleResult(
    [failure],
    [failure],
    [failure],
    null,
    null,
    null,
    { passed: false, entries: [], failures: [failure] },
    false,
  )
}

/** Assemble detached category arrays so callers cannot mutate provider state. */
function assembleResult(
  worktreeFailures: readonly WorktreeVerificationFailure[],
  artifactFailures: readonly WorktreeVerificationFailure[],
  hostFailures: readonly WorktreeVerificationFailure[],
  identity: WorktreeIdentity | null,
  clean: boolean | null,
  diff: WorktreeDiffCheck | null,
  artifacts: WorktreeArtifactVerification,
  hostAvailable: boolean,
): WorktreeVerifyResult {
  const worktree: WorktreeVerification = {
    passed: worktreeFailures.length === 0 && identity !== null && clean !== null && diff !== null,
    identity,
    clean,
    diff,
    failures: [...worktreeFailures],
  }
  const artifact: WorktreeArtifactVerification = {
    passed: artifactFailures.length === 0 && artifacts.passed,
    entries: artifacts.entries.map(entry => ({ ...entry })),
    failures: [...artifactFailures],
  }
  const host: HostVerification = {
    passed: hostFailures.length === 0 && hostAvailable,
    available: hostAvailable,
    failures: [...hostFailures],
  }
  return { ok: worktree.passed && artifact.passed && host.passed, readOnly: true, worktree, artifact, host }
}
