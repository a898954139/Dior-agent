/**
 * Independent test re-derivation for HostVerify (AC-015, FR-VER-1).
 *
 * `dior-worktree-verifier` re-derives git state, worktree state, artifact
 * digests, and unexpected paths, and stays read-only by contract, so it can
 * never run a test command. That leg lands here: this module re-runs a node's
 * declared test command inside that node's attempt worktree and builds a
 * `VerificationReceipt{kind:'test'}` from the exit code it observed itself.
 *
 * The node's own claim never contributes to `passed`. It is compared against
 * the derived result, and any disagreement fails closed in both directions.
 */

import type { Context } from '@deepseek-ai/cordis'
import { parseVerificationReceipt } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { VerificationReceipt } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import type {
  SubprocessHandle,
  SubprocessOutputRead,
  SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { GatewayAbort, GatewayFailure, boundedText, redactDiagnostic } from './errors.ts'
import { safeTestEnv } from './git.ts'
import { awaitWithAbort, joinHandle, throwIfAborted } from './lifecycle.ts'
import type { ResolvedConfig } from './validation.ts'
import { validateExecutable } from './validation.ts'
import type { TestObservation, VerifyTestsRequest } from './types.ts'

/**
 * Failure code recorded when the node's claim disagrees with what this gateway
 * observed. It is emitted for a disagreement in either direction, because
 * either one means the node's self-report cannot be trusted.
 */
export const TEST_CLAIM_CONTRADICTION = 'test-claim-contradiction'

/** Failure code recorded when the observed command exited non-zero or was signalled. */
export const TEST_COMMAND_FAILED = 'test-command-failed'

/**
 * Failure code noting that an output stream hit its byte cap.
 *
 * Truncation describes the captured diagnostic, not the verdict: the exit code
 * remains the authority on pass/fail, and a passing receipt may carry no
 * failure codes at all (`parseVerificationReceipt` rejects that combination).
 * It is therefore recorded only alongside an already-failing outcome, where it
 * tells a reader the captured output is incomplete. `TestObservation.truncated`
 * reports the fact unconditionally.
 */
export const TEST_OUTPUT_TRUNCATED = 'test-output-truncated'

/** One derived test result paired with the observation that produced it. */
export interface DerivedTestResult {
  /** Receipt built from the observed exit code alone. */
  readonly receipt: VerificationReceipt
  /** What this gateway observed while running the command. */
  readonly observation: TestObservation
  /** True only when the command passed and the node's claim agreed. */
  readonly agreed: boolean
}

/**
 * Re-run one node's declared test command and derive its receipt independently.
 *
 * @param ctx - context carrying the subprocess capability.
 * @param request - validated verify-tests request.
 * @param signal - operation cancellation signal.
 * @param config - gateway limits.
 * @param now - timestamp source for the receipt.
 * @returns the derived receipt, the observation behind it, and whether the claim agreed.
 */
export async function deriveTestResult(
  ctx: Context,
  request: VerifyTestsRequest,
  signal: AbortSignal,
  config: ResolvedConfig,
  now: () => Date,
): Promise<DerivedTestResult> {
  const observation = await runCommand(ctx, request, signal, config)
  // The single source of `passed`: this gateway's own observed exit code.
  // A signalled process (a timeout kill, for instance) has no exit code and
  // is never a pass.
  const derivedPassed = observation.exitCode === 0 && observation.signal === null
  const contradicted = request.claim.passed !== derivedPassed
  // Fail closed on disagreement in both directions: a claimed pass that this
  // run failed is an overstated result, and a claimed failure that this run
  // passed means the node reported something this worktree does not reproduce.
  // Either way the node's self-report is unreliable, so the receipt does not pass.
  const passed = derivedPassed && !contradicted
  const failureCodes: string[] = []
  if (!derivedPassed) failureCodes.push(TEST_COMMAND_FAILED)
  if (contradicted) failureCodes.push(TEST_CLAIM_CONTRADICTION)
  if (!passed && observation.truncated) failureCodes.push(TEST_OUTPUT_TRUNCATED)
  const receipt = parseVerificationReceipt({
    kind: 'test',
    target: {
      worktreePath: request.worktreePath,
      repoIdentity: request.repoIdentity,
      branch: request.branch,
      head: request.head,
    },
    outcome: { passed, failureCodes },
    producingAttemptId: request.attemptId,
    timestamp: now().toISOString(),
  })
  return { receipt, observation, agreed: passed }
}

/** Run one declared command through the subprocess seam with explicit argv and bounded output. */
async function runCommand(
  ctx: Context,
  request: VerifyTestsRequest,
  signal: AbortSignal,
  config: ResolvedConfig,
): Promise<TestObservation> {
  throwIfAborted(signal)
  const executable = request.command[0] as string
  // Revalidate immediately before spawning: the executable was checked during
  // request validation, and could have been replaced since.
  validateExecutable(executable)
  const spec: SubprocessSpawnSpec = {
    argv: [...request.command],
    cwd: request.worktreePath,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: config.maxOutputBytes },
      stderr: { maxBytes: config.maxOutputBytes },
    },
    graceMs: config.graceMs,
    signal,
    env: safeTestEnv(),
  }
  let handle: SubprocessHandle
  try {
    handle = ctx.subprocess.spawn(spec)
  } catch (error: unknown) {
    throw new GatewayFailure('spawn-failed', boundedText(messageOf(error), config.maxOutputBytes))
  }

  try {
    const outcome = await awaitWithAbort(handle.done, signal)
    const stdout = readCollected(handle, 'stdout', config)
    const stderr = readCollected(handle, 'stderr', config)
    const quiesced = await joinHandle(handle, config.graceMs)
    if (!quiesced) throw new GatewayAbort('quiescence-timeout', 'test subprocess did not reach quiescence')
    return {
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      // Bound before regex work so a hostile command's output cannot force an
      // unbounded redaction allocation, then bound again: redaction can only
      // shrink text, but the second pass keeps the guarantee explicit.
      stdout: boundedText(redactDiagnostic(stdout.text), config.maxOutputBytes),
      stderr: boundedText(redactDiagnostic(stderr.text), config.maxOutputBytes),
      truncated: stdout.truncated || stderr.truncated,
    }
  } catch (error: unknown) {
    await joinHandle(handle, config.graceMs)
    if (error instanceof GatewayAbort || error instanceof GatewayFailure) throw error
    /* v8 ignore next -- awaitWithAbort raises GatewayAbort for the AbortError path. */
    if (error instanceof Error && error.name === 'AbortError') {
      throw new GatewayAbort('cancelled', 'test subprocess was cancelled')
    }
    throw new GatewayFailure('spawn-failed', boundedText(messageOf(error), config.maxOutputBytes))
  }
}

/** One bounded stream read plus whether it reached the configured cap. */
interface BoundedRead extends SubprocessOutputRead {
  /** True when the stream produced at least the configured maximum bytes. */
  readonly truncated: boolean
}

/**
 * Read a collect-mode stream, preserving the complete-output bound for fake and
 * real providers. A reader reporting loss, spill, an invalid cursor, or an
 * over-cap value is not a trustworthy bounded collector, so it is rejected
 * before any byte conversion.
 */
function readCollected(handle: SubprocessHandle, stream: 'stdout' | 'stderr', config: ResolvedConfig): BoundedRead {
  const reader = handle.collected[stream]
  if (reader === undefined) throw new GatewayFailure('output-overflow', `test ${stream} collector was unavailable`)
  const result = reader.readFrom(0)
  const lossy: unknown = result.lossy
  if (typeof result.text !== 'string' || result.spillPath !== undefined) {
    throw new GatewayFailure('output-overflow', `test ${stream} collector spilled to disk`)
  }
  if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset < 0 || result.text.length > config.maxOutputBytes) {
    throw new GatewayFailure('output-overflow', `test ${stream} collector exceeded the configured bound`)
  }
  const textBytes = Buffer.byteLength(result.text, 'utf8')
  if (textBytes > config.maxOutputBytes || result.nextOffset < textBytes) {
    throw new GatewayFailure('output-overflow', `test ${stream} collector exceeded the configured byte bound`)
  }
  // A test command legitimately outproduces the cap, so exceeding it is a
  // recorded truncation rather than a rejection: the exit code remains the
  // authority on pass/fail, and the receipt records that output was cut.
  // `nextOffset` counts the whole stream while `text` holds only the retained
  // tail, so the two differing is exactly what was dropped.
  return {
    text: result.text,
    nextOffset: result.nextOffset,
    lossy: false,
    truncated: lossy === true || result.nextOffset > textBytes,
  }
}

/** Keep errors bounded before they reach the public result. */
function messageOf(error: unknown): string {
  /* v8 ignore next -- awaitWithAbort normalizes primitive rejections to Error instances. */
  return error instanceof Error ? error.message : String(error)
}
