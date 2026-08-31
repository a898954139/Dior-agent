/** Type-only adapter between the Dior Client package and controller exports. */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  RemoteResult,
  TypertRemoteContribution,
  TypertRemoteNamespace,
} from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-experimental-dior-controller/remote'
import type {} from '@deepseek-ai/dsh-experimental-dior-node-runner/types'

/** Current controller Remote and projection vocabulary, owned by the controller package. */
export type {
  DiorBlockNodeRemoteRequest,
  DiorConfigureVerificationRequest,
  DiorControllerArtifactRef,
  DiorControllerAttempt,
  DiorControllerAttemptId,
  DiorControllerChange,
  DiorControllerHandoff,
  DiorControllerNodeSnapshot,
  DiorControllerNodeStatus,
  DiorControllerProjection,
  DiorControllerGitCommit,
  DiorControllerGitEvidence,
  DiorControllerGitPullRequest,
  DiorControllerGitPush,
  DiorControllerGitWorktree,
  DiorControllerReceipt,
  DiorControllerRef,
  DiorControllerRemoteResult,
  DiorControllerSnapshot,
  DiorControllerTaskCurrent,
  DiorControllerView,
  DiorControllerMemoryCandidate,
  DiorControllerMemoryCandidateControl,
  DiorControllerMemoryCandidateInput,
  DiorBlockedReason,
  DiorNodeControlRemoteRequest,
  DiorNodeDecision,
  DiorProviderProfileSnapshot,
  DiorRunState,
  DiorUpdateNodeProfileRequest,
  DiorVerificationSpec,
  DiorHostEvidence,
} from '@deepseek-ai/dsh-experimental-dior-controller/types'
export type {
  DiorNodeRunProjection,
  DiorNodeRunSnapshot,
} from '@deepseek-ai/dsh-experimental-dior-node-runner/types'

/**
 * Learning-candidate category vocabulary owned by the memory package. The
 * controller's Remote projection does not carry the field yet, so the UI
 * renders an explicit uncategorized state rather than defaulting a value.
 */
export type { MemoryCandidateCategory as DiorMemoryCandidateCategory } from '@deepseek-ai/dsh-experimental-dior-memory/types'

/** Generated controller Remote contribution selected by the Client entry. */
export type DiorControllerContribution = TypertRemoteContribution

/** Generated Remote namespace mounted by the Client adapter. */
export type DiorControllerRemote = TypertRemoteNamespace<'diorController'>

/** Outer Client carrier returned by one generated controller Remote method. */
export type DiorControllerClientResult<T> = RemoteResult<T>

/** Session identity accepted by the mounted direct controller namespace. */
export type DiorControllerSessionId = SessionId
