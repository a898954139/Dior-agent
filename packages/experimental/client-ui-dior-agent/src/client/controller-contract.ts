/** Type-only adapter between the Dior Client package and controller exports. */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  RemoteResult,
  TypertRemoteContribution,
  TypertRemoteNamespace,
} from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-experimental-dior-controller/remote'
import type {} from '@deepseek-ai/dsh-experimental-dior-phase-runner/types'

/** Current controller Remote and projection vocabulary, owned by the controller package. */
export type {
  DiorBlockPhaseRequest,
  DiorConfigureVerificationRequest,
  DiorControllerAttemptId,
  DiorControllerChange,
  DiorControllerPhaseSnapshot,
  DiorControllerPhaseStatus,
  DiorControllerProjection,
  DiorControllerRef,
  DiorControllerRemoteResult,
  DiorControllerSnapshot,
  DiorControllerTaskCurrent,
  DiorControllerView,
  DiorControllerMemoryCandidate,
  DiorControllerMemoryCandidateControl,
  DiorControllerMemoryCandidateInput,
  DiorPhaseControlRequest,
  DiorPhaseDecision,
  DiorPhaseId,
  DiorProviderProfileSnapshot,
  DiorUpdatePhaseProfileRequest,
  DiorVerificationSpec,
  DiorHostEvidence,
} from '@deepseek-ai/dsh-experimental-dior-controller/types'
export type {
  DiorPhaseRunProjection,
  DiorPhaseRunSnapshot,
} from '@deepseek-ai/dsh-experimental-dior-phase-runner/types'

/** Generated controller Remote contribution selected by the Client entry. */
export type DiorControllerContribution = TypertRemoteContribution

/** Generated Remote namespace mounted by the Client adapter. */
export type DiorControllerRemote = TypertRemoteNamespace<'diorController'>

/** Outer Client carrier returned by one generated controller Remote method. */
export type DiorControllerClientResult<T> = RemoteResult<T>

/** Session identity accepted by the mounted direct controller namespace. */
export type DiorControllerSessionId = SessionId
