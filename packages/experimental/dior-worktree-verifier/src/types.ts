/** Public request, result, and failure vocabulary for Dior-agent Host verification. */

/** Closed failure codes emitted by one read-only verification. */
export type WorktreeVerificationErrorCode =
  | 'invalid-input'
  | 'path-not-absolute'
  | 'path-traversal'
  | 'path-outside-root'
  | 'execution-world-mismatch'
  | 'git-executable-invalid'
  | 'unsafe-git-config'
  | 'repo-identity-unavailable'
  | 'no-follow-unavailable'
  | 'host-state-changed'
  | 'artifact-path-invalid'
  | 'workspace-unavailable'
  | 'worktree-unavailable'
  | 'worktree-symlink'
  | 'not-repository'
  | 'repo-identity-mismatch'
  | 'top-level-mismatch'
  | 'head-mismatch'
  | 'branch-mismatch'
  | 'detached-mismatch'
  | 'git-failed'
  | 'git-spawn-failed'
  | 'output-overflow'
  | 'git-output-invalid'
  | 'diff-check-failed'
  | 'diff-mismatch'
  | 'artifact-missing'
  | 'artifact-symlink'
  | 'artifact-outside-root'
  | 'artifact-not-regular'
  | 'artifact-too-large'
  | 'artifact-size-mismatch'
  | 'artifact-digest-mismatch'
  | 'artifact-read-failed'
  | 'artifact-changed'
  | 'host-unavailable'
  | 'cancelled'
  | 'timeout'
  | 'quiescence-timeout'
  | 'not-checked'

/** One bounded, machine-readable reason attached to an independent result. */
export interface WorktreeVerificationFailure {
  /** Closed reason that consumers can present or branch on. */
  readonly code: WorktreeVerificationErrorCode
  /** Bounded human-readable diagnostic. */
  readonly message: string
}

/** Expected repository facts supplied by the caller for one verification. */
export interface WorktreeExpectedIdentity {
  /** Absolute canonical path of Git's common directory (`.git` for a main worktree). */
  readonly repoIdentity: string
  /** Expected full commit id at `HEAD`. */
  readonly head: string
  /** Expected short branch name, or `null` when the worktree must be detached. */
  readonly branch: string | null
}

/** One expected output artifact. Paths are relative to the exact worktree path. */
export interface WorktreeArtifactManifestEntry {
  /** Slash-separated relative path under the exact worktree. */
  readonly relativePath: string
  /** Expected byte length. */
  readonly size: number
  /** Lowercase SHA-256 digest of the complete file bytes. */
  readonly sha256: string
}

/** One explicit Host verification request. */
export interface WorktreeVerifyRequest {
  /** Absolute workspace root used as the containment root. */
  readonly workspacePath: string
  /** Exact absolute worktree path to inspect; the verifier never creates one. */
  readonly worktreePath: string
  /** Expected detached worktree/repository facts. */
  readonly expected: WorktreeExpectedIdentity
  /** Bounded expected artifact manifest. */
  readonly artifacts: readonly WorktreeArtifactManifestEntry[]
  /** Caller cancellation; cancellation never mutates the checked world. */
  readonly signal?: AbortSignal
}

/** Detached identity facts observed through Git. */
export interface WorktreeIdentity {
  /** Git's canonical top-level path. */
  readonly topLevel: string
  /** Canonical Git common directory identity. */
  readonly repoIdentity: string
  /** Canonical per-worktree Git directory. */
  readonly gitDir: string
  /** Full commit id at `HEAD`. */
  readonly head: string
  /** Current short branch name, or `null` while detached. */
  readonly branch: string | null
  /** Whether the current `HEAD` is detached. */
  readonly detached: boolean
}

/** The observed changed paths and their bounded allow-list comparison. */
export interface WorktreeDiffCheck {
  /** True when every observed path is named by the artifact manifest. */
  readonly passed: boolean
  /** True when `git diff --check --` exited with zero. */
  readonly checkPassed: boolean
  /** Relative paths returned by `git status --porcelain=v1 -z`. */
  readonly paths: readonly string[]
  /** Observed paths not named by the artifact manifest. */
  readonly unexpectedPaths: readonly string[]
}

/** Independent repository identity, clean/dirty, and diff outcome. */
export interface WorktreeVerification {
  /** True only when every requested worktree fact passed. */
  readonly passed: boolean
  /** Observed identity, when Git returned enough facts to build one. */
  readonly identity: WorktreeIdentity | null
  /** Whether Git reported no tracked or untracked changes. */
  readonly clean: boolean | null
  /** Diff allow-list comparison, when status completed. */
  readonly diff: WorktreeDiffCheck | null
  /** Identity, Git, and diff failures only. */
  readonly failures: readonly WorktreeVerificationFailure[]
}

/** One independently checked artifact result. */
export interface WorktreeArtifactVerificationEntry {
  /** Manifest path relative to the exact worktree. */
  readonly relativePath: string
  /** Observed size, when the file could be opened and stat'ed. */
  readonly size?: number
  /** Observed lowercase SHA-256, when bytes could be read. */
  readonly sha256?: string
  /** Whether size, digest, regular-file, and containment checks passed. */
  readonly passed: boolean
}

/** Independent artifact verification result. */
export interface WorktreeArtifactVerification {
  /** True only when every manifest entry passed. */
  readonly passed: boolean
  /** One detached result per manifest entry, in manifest order. */
  readonly entries: readonly WorktreeArtifactVerificationEntry[]
  /** Artifact failures only. */
  readonly failures: readonly WorktreeVerificationFailure[]
}

/** Independent Host readiness and lifecycle result. */
export interface HostVerification {
  /** True when the configured Host paths were available and the operation quiesced. */
  readonly passed: boolean
  /** Whether the Host path checks completed. */
  readonly available: boolean
  /** Host availability, cancellation, timeout, and cleanup failures only. */
  readonly failures: readonly WorktreeVerificationFailure[]
}

/** Complete result with independent worktree, artifact, and Host outcomes. */
export interface WorktreeVerifyResult {
  /** True only when all three independent outcomes passed. */
  readonly ok: boolean
  /** Always true for this capability; mutation operations are not exposed. */
  readonly readOnly: true
  /** Repository identity and diff facts. */
  readonly worktree: WorktreeVerification
  /** Artifact bytes and digest facts. */
  readonly artifact: WorktreeArtifactVerification
  /** Host path and lifecycle facts. */
  readonly host: HostVerification
}

/** Deployment limits for the local Host verifier. */
export interface Config {
  /** Exact absolute Git executable path; PATH lookup is never used. */
  readonly gitPath: string
  /** Maximum artifact manifest entries accepted in one request. */
  readonly maxArtifacts?: number
  /** Maximum bytes read from one artifact. */
  readonly maxArtifactBytes?: number
  /** Maximum bytes retained from each Git stdout/stderr stream. */
  readonly maxOutputBytes?: number
  /** Maximum changed paths parsed from one Git status response. */
  readonly maxStatusPaths?: number
  /** Whole verification timeout in milliseconds. */
  readonly timeoutMs?: number
  /** Process termination and quiescence grace in milliseconds. */
  readonly graceMs?: number
}

/** Alias used by Dior HostVerify consumers. */
export type HostVerifyRequest = WorktreeVerifyRequest
/** Alias used by Dior HostVerify consumers. */
export type HostVerifyResult = WorktreeVerifyResult
