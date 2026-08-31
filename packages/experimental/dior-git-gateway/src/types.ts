/** Public request, result, and failure vocabulary for the Dior-agent git gateway. */

import type { DiorAttemptId, DiorNodeId } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { RecoveryIntent, VerificationReceipt } from '@deepseek-ai/dsh-experimental-dior-contracts/types'

/** Closed failure codes emitted by the git gateway. */
export type GitGatewayErrorCode =
  | 'invalid-input'
  | 'path-not-absolute'
  | 'path-traversal'
  | 'worktree-not-found'
  | 'command-not-executable'
  | 'verification-failed'
  | 'spawn-failed'
  | 'output-overflow'
  | 'host-unavailable'
  | 'cancelled'
  | 'timeout'
  | 'quiescence-timeout'
  | 'git-executable-invalid'
  | 'git-failed'
  | 'git-output-invalid'
  | 'unexpected-paths'
  | 'nothing-to-commit'
  | 'remote-diverged'
  | 'transport-failed'
  | 'transport-output-invalid'

/** One bounded, machine-readable reason attached to an operation result. */
export interface GitGatewayFailure {
  /** Closed reason that consumers can present or branch on. */
  readonly code: GitGatewayErrorCode
  /** Bounded human-readable diagnostic. */
  readonly message: string
}

/**
 * The node's own claim about its test run, carried into verification only so
 * the gateway can detect a contradiction. It never influences the derived
 * result: `passed` on the emitted receipt comes from the observed exit code.
 */
export interface TestClaim {
  /** What the node reported about its own test run. */
  readonly passed: boolean
}

/**
 * One request to independently re-derive a node's test result.
 *
 * The command is an argv array, never a shell string: the gateway spawns the
 * executable directly, so no element is ever interpreted by a shell.
 */
export interface VerifyTestsRequest {
  /** Exact absolute path of the attempt worktree the command runs inside. */
  readonly worktreePath: string
  /** Expected canonical repository identity recorded on the emitted receipt. */
  readonly repoIdentity: string
  /** Branch of the attempt worktree; `null` on a detached head. */
  readonly branch: string | null
  /** Full commit id at the worktree's `HEAD`, recorded on the emitted receipt. */
  readonly head: string
  /** Declared test command as argv; element 0 is an exact absolute executable path. */
  readonly command: readonly string[]
  /** Attempt whose claim is being verified; recorded as the receipt's producing attempt. */
  readonly attemptId: string
  /** The node's self-reported outcome, compared against the derived one. */
  readonly claim: TestClaim
  /** Whole-operation timeout in milliseconds; overrides the configured default. */
  readonly timeoutMs?: number
  /** Caller cancellation. */
  readonly signal?: AbortSignal
}

/** What the gateway itself observed while running the declared command. */
export interface TestObservation {
  /** Process exit code, or `null` when the process was signalled. */
  readonly exitCode: number | null
  /** Terminating signal name, or `null` on a normal exit. */
  readonly signal: string | null
  /** Bounded stdout text. */
  readonly stdout: string
  /** Bounded stderr text. */
  readonly stderr: string
  /** Whether either stream reached its configured byte cap and was truncated. */
  readonly truncated: boolean
}

/**
 * Result of one `verifyTests` operation.
 *
 * `receipt` is present only when the command actually ran to an observed
 * outcome. A rejected request or a host failure yields `receipt: null` and
 * bounded `failures`, so a caller can never mistake "could not verify" for
 * "verified as passing".
 */
export interface VerifyTestsResult {
  /** True only when the command ran, exited zero, and the node's claim agreed. */
  readonly ok: boolean
  /** Receipt built from the observed exit code, or `null` when nothing was observed. */
  readonly receipt: VerificationReceipt | null
  /** What the gateway observed, or `null` when the command never ran. */
  readonly observation: TestObservation | null
  /** Fail-closed reasons; empty when `ok` is true. */
  readonly failures: readonly GitGatewayFailure[]
}

/**
 * One gate result offered for a commit message's `Checks run:` list.
 *
 * The gateway prints a gate only when a `VerificationReceipt` for it is
 * present in the same request. Nothing else can put a line in that list, so
 * the commit message never asserts a check that produced no evidence.
 */
export interface GateEvidence {
  /** Gate name printed in the commit trailer, for example `test` or `typecheck`. */
  readonly name: string
  /** The receipt that observed this gate; its `outcome.passed` decides the printed verdict. */
  readonly receipt: VerificationReceipt
}

/**
 * One request to create the run's auto-commit inside an attempt worktree.
 *
 * Staging is an allowlist: exactly `expectedPaths` is staged, and any other
 * dirty path fails the operation closed rather than being swept into the
 * commit. The commit carries a `Dior-Run` trailer built from `runId` and
 * `attemptId`, which is what a recovery probe matches on.
 */
export interface GitCommitRequest {
  /** Exact absolute path of the attempt worktree the commit is created in. */
  readonly worktreePath: string
  /** Stable run identity; half of the idempotency trailer. */
  readonly runId: string
  /** Node this commit is made for; recorded on the intent a recovery probe reads. */
  readonly nodeId: DiorNodeId
  /** Attempt identity; the other half of the idempotency trailer. */
  readonly attemptId: DiorAttemptId
  /** Conventional-Commit type, for example `feat` or `fix`. */
  readonly commitType: string
  /** Conventional-Commit scope, or `null` for an unscoped subject. */
  readonly commitScope: string | null
  /** Conventional-Commit description; the text after the type and scope. */
  readonly subject: string
  /** Prose body paragraphs, wrapped by the gateway to the configured column. */
  readonly bodyParagraphs: readonly string[]
  /** Gate results permitted in the `Checks run:` list; each needs its own receipt. */
  readonly gates: readonly GateEvidence[]
  /** Repository-relative paths this commit is allowed to stage. */
  readonly expectedPaths: readonly string[]
  /** Author name recorded on the commit. */
  readonly authorName: string
  /** Author email recorded on the commit. */
  readonly authorEmail: string
  /** Whole-operation timeout in milliseconds; overrides the configured default. */
  readonly timeoutMs?: number
  /** Caller cancellation. */
  readonly signal?: AbortSignal
}

/** Result of one `commit` operation. */
export interface GitCommitResult {
  /** True only when a commit carrying this run's trailer exists at `HEAD`. */
  readonly ok: boolean
  /** Full commit id, or `null` when no commit was observed. */
  readonly commit: string | null
  /** True when a probe found the commit already present and no new commit was created. */
  readonly alreadyPresent: boolean
  /** The exact message the gateway wrote or observed, or `null` when none exists. */
  readonly message: string | null
  /** Fail-closed reasons; empty when `ok` is true. */
  readonly failures: readonly GitGatewayFailure[]
}

/**
 * One request to publish the attempt's task branch to a configured remote.
 *
 * The branch is always the worktree's own current branch: the request names it
 * so the gateway can refuse a mismatch, never so a caller can redirect the
 * push. No force variant exists on this seam.
 */
export interface GitPushRequest {
  /** Exact absolute path of the attempt worktree whose branch is published. */
  readonly worktreePath: string
  /** Node this push is made for; recorded on the intent a recovery probe reads. */
  readonly nodeId: DiorNodeId
  /** Remote name the branch is published to. */
  readonly remote: string
  /** Branch expected to be checked out; a mismatch fails closed. */
  readonly branch: string
  /** Commit expected at local `HEAD`; a mismatch fails closed. */
  readonly head: string
  /** Whole-operation timeout in milliseconds; overrides the configured default. */
  readonly timeoutMs?: number
  /** Caller cancellation. */
  readonly signal?: AbortSignal
}

/** Result of one `push` operation. */
export interface GitPushResult {
  /** True only when the remote branch is observed at the local head commit. */
  readonly ok: boolean
  /** Fully-qualified published ref, or `null` when nothing was published. */
  readonly ref: string | null
  /** Commit the remote ref was observed at, or `null` when it could not be read. */
  readonly remoteHead: string | null
  /** True when a probe found the remote already at this head and nothing was sent. */
  readonly alreadyPresent: boolean
  /** Fail-closed reasons; empty when `ok` is true. */
  readonly failures: readonly GitGatewayFailure[]
}

/** One request to open a pull request from the task branch to the target branch. */
export interface PullRequestCreateRequest {
  /** Exact absolute path of the attempt worktree the request is made from. */
  readonly worktreePath: string
  /** Node this pull request is opened for; recorded on the intent a recovery probe reads. */
  readonly nodeId: DiorNodeId
  /** Branch the pull request is opened from. */
  readonly branch: string
  /** Branch the pull request targets; never written to by this package. */
  readonly targetBranch: string
  /** Pull request title. */
  readonly title: string
  /** Prose body paragraphs; the evidence summary is appended after them. */
  readonly bodyParagraphs: readonly string[]
  /** Receipts summarized in the body's evidence section. */
  readonly evidence: readonly GateEvidence[]
  /** Whole-operation timeout in milliseconds; overrides the configured default. */
  readonly timeoutMs?: number
  /** Caller cancellation. */
  readonly signal?: AbortSignal
}

/** Result of one `createPullRequest` operation. */
export interface PullRequestCreateResult {
  /** True only when an open pull request from this branch is observed. */
  readonly ok: boolean
  /** Pull request URL, or `null` when none exists. */
  readonly url: string | null
  /** True when a probe found an open request already and nothing was opened. */
  readonly alreadyPresent: boolean
  /** Fail-closed reasons; empty when `ok` is true. */
  readonly failures: readonly GitGatewayFailure[]
}

/**
 * Transport that opens and finds pull requests for the local provider.
 *
 * The transport is a seam so the operation can be tested without a forge and
 * so a deployment can replace `gh` with another client. It carries no merge
 * operation, and no implementation may add one.
 */
export interface PullRequestTransport {
  /**
   * Find the open pull request opened from one branch.
   * @param query - branch, target branch, worktree, and cancellation.
   * @returns the existing request's URL, or `null` when none is open.
   */
  find(query: PullRequestQuery): Promise<string | null>
  /**
   * Open one pull request from a branch to a target branch.
   * @param request - branch, target branch, title, and rendered body.
   * @returns the opened request's URL.
   */
  open(request: PullRequestOpen): Promise<string>
}

/** Inputs for one transport probe. */
export interface PullRequestQuery {
  /** Exact absolute worktree the transport runs against. */
  readonly worktreePath: string
  /** Branch the pull request would be opened from. */
  readonly branch: string
  /** Branch the pull request targets. */
  readonly targetBranch: string
  /** Operation cancellation. */
  readonly signal: AbortSignal
}

/** Inputs for one transport open. */
export interface PullRequestOpen extends PullRequestQuery {
  /** Pull request title. */
  readonly title: string
  /** Fully rendered pull request body, evidence summary included. */
  readonly body: string
}

/** One security-trigger class evaluated against changed paths and diff content. */
export type SecurityTriggerClass =
  | 'auth'
  | 'credentials'
  | 'filesystem-boundary'
  | 'external-api'
  | 'database'
  | 'user-input'
  | 'cryptography'

/**
 * Deployment-tunable pattern set for one trigger class.
 *
 * The arrays are mutable because this type is parsed from `cordis.yml`
 * configuration; `resolveSecurityTriggers` compiles and detaches them before
 * anything else reads them.
 */
export interface SecurityTriggerPatterns {
  /** Regular-expression sources matched against each changed repository-relative path. */
  paths?: string[]
  /** Regular-expression sources matched against added diff content lines. */
  content?: string[]
}

/** One trigger that fired, with the evidence that fired it. */
export interface SecurityTriggerHit {
  /** Trigger class that matched. */
  readonly trigger: SecurityTriggerClass
  /** Changed paths that matched this class's path patterns. */
  readonly matchedPaths: readonly string[]
  /** Bounded added-content excerpts that matched this class's content patterns. */
  readonly matchedContent: readonly string[]
}

/**
 * Inputs to security-trigger evaluation.
 *
 * The objective text is deliberately absent: a trigger is evidence of what the
 * change touched, never of what a node said it would touch (FR-VER-2).
 */
export interface SecurityTriggerInput {
  /** Repository-relative changed paths reported for the attempt worktree. */
  readonly changedPaths: readonly string[]
  /** Unified diff text for the attempt's changes; only added lines are matched. */
  readonly diffText: string
}

/** Which trigger classes fired for one mutating attempt. */
export interface SecurityTriggerResult {
  /** Hits in trigger-class declaration order; empty when nothing fired. */
  readonly hits: readonly SecurityTriggerHit[]
  /** True when at least one trigger fired and the conditional review must run. */
  readonly triggered: boolean
}

/** Durable record of one git-gateway intent and its observed outcome. */
export interface DiorGitChange {
  /** Whole-value snapshot version. */
  readonly version: 1
  /** The intent this record accompanies; its `idempotencyKey` is the recovery probe key. */
  readonly intent: RecoveryIntent
  /** Whether this record was written before acting or after observing an outcome. */
  readonly phase: 'intent' | 'outcome'
  /** True only when the named mutation was observed complete. */
  readonly ok: boolean
  /** Commit id observed for a `git_commit` outcome, absent otherwise. */
  readonly commit?: string
  /** Published ref observed for a `git_push` outcome, absent otherwise. */
  readonly ref?: string
  /** Pull request URL observed for a `pr_create` outcome, absent otherwise. */
  readonly url?: string
  /** True when a probe found the mutation already applied and nothing was re-sent. */
  readonly alreadyPresent?: boolean
  /** Bounded failure codes recorded on a failed outcome, absent otherwise. */
  readonly failureCodes?: readonly string[]
}

/** Durable record of one worktree observation made by the git gateway. */
export interface DiorWorktreeChange {
  /** Whole-value snapshot version. */
  readonly version: 1
  /** Exact absolute worktree the observation was made in. */
  readonly worktreePath: string
  /** Branch checked out at observation time; `null` on a detached head. */
  readonly branch: string | null
  /** Full commit id observed at `HEAD`. */
  readonly head: string
  /** Node the observation was made for, or `null` for a run-level observation. */
  readonly nodeId: DiorNodeId | null
  /** Attempt the observation was made for. */
  readonly attemptId: DiorAttemptId
  /** Repository-relative paths observed dirty at that moment. */
  readonly changedPaths: readonly string[]
  /** Dirty paths outside the operation's allowlist; a non-empty list fails the operation. */
  readonly unexpectedPaths: readonly string[]
}

/** Deployment limits for the local git gateway. */
export interface Config {
  /** Maximum bytes retained from each stdout/stderr stream. */
  readonly maxOutputBytes?: number
  /** Default whole-operation timeout in milliseconds. */
  readonly timeoutMs?: number
  /** Process termination and quiescence grace in milliseconds. */
  readonly graceMs?: number
  /** Maximum accepted argv element count for a declared command. */
  readonly maxCommandArgs?: number
  /** Maximum accepted total argv byte length for a declared command. */
  readonly maxCommandBytes?: number
  /** Exact absolute Git executable path; PATH lookup is never used. */
  readonly gitPath?: string
  /** Exact absolute pull-request client path used by the default transport. */
  readonly pullRequestClientPath?: string
  /** Column the commit body prose is wrapped to. */
  readonly commitBodyColumns?: number
  /** Maximum repository-relative paths one commit may stage. */
  readonly maxStagedPaths?: number
  /** Deployment-tunable security-trigger pattern sets, keyed by trigger class. */
  securityTriggers?: { [K in SecurityTriggerClass]?: SecurityTriggerPatterns }
  /** Maximum bytes of diff text scanned for security-trigger content matches. */
  readonly maxDiffScanBytes?: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Records one externally-visible Git mutation twice: once as the durable
     * intent written before the gateway acts, and once as the outcome observed
     * afterwards. The payload carries the recovery intent whose
     * `idempotencyKey` a restart probes against, and the commit id, published
     * ref, or pull request URL that was observed. Commit message prose, diff
     * content, and command output are never copied into the log.
     */
    'dior/git': DiorGitChange
    /**
     * Records what the git gateway observed in one attempt worktree at the
     * moment it staged or inspected changes: the worktree path, its branch and
     * head, the node and attempt it belongs to, the dirty repository-relative
     * paths, and any of those paths falling outside the operation's allowlist.
     * File contents are never copied into the log.
     */
    'dior/worktree': DiorWorktreeChange
  }
}
