/**
 * Canonical Dior Agent Web V1 contract vocabulary: `GraphSpec`, `PhaseProfile`,
 * `ArtifactReceipt`, `VerificationReceipt`, `Attempt`, and `Recovery` intent
 * types, plus their fail-closed `parse*` validators. Every export is
 * browser-safe (no Node import) so the Web UI, Controller, Materializer, and
 * Runner share one vocabulary instead of independent copies (AC-004, AC-012).
 *
 * @module @deepseek-ai/dsh-experimental-dior-contracts
 */

export { DiorContractError } from './error.ts'
export type { DiorContractErrorCode } from './error.ts'

export { DiorAttemptId, DiorNodeId } from './ids.ts'

export {
  MAX_EDGES,
  MAX_ID_LENGTH,
  MAX_INSTRUCTIONS_LENGTH,
  MAX_NODES,
  MAX_PROFILES,
  MAX_PROFILE_TEXT_LENGTH,
  MAX_TITLE_LENGTH,
  parseGraphSpec,
} from './graph-spec.ts'

export { parsePhaseProfile } from './phase-profile.ts'

export { DECISION_LINE, lastLineDecision } from './decision-line.ts'
export type { DiorNodeDecision } from './decision-line.ts'

export {
  hex64Digest,
  isRecord,
  relativePathNoEscape,
} from './parse-helpers.ts'

export {
  parseArtifactReceipt,
  MAX_INPUT_LINEAGE,
  MAX_LINEAGE_ENTRY_LENGTH,
  MAX_PATH_LENGTH,
  MAX_ARTIFACT_SIZE,
} from './artifact-receipt.ts'

export {
  parseVerificationReceipt,
  VERIFICATION_KINDS,
  MAX_FAILURE_CODES,
  MAX_FAILURE_CODE_LENGTH,
  MAX_VERIFICATION_TEXT_LENGTH,
} from './verification-receipt.ts'

export { parseAttempt, ATTEMPT_STATUSES, MAX_REJECTION_FEEDBACK_LENGTH } from './attempt.ts'

export { parseRecoveryIntent, RECOVERY_INTENT_KINDS, MAX_IDEMPOTENCY_KEY_LENGTH } from './recovery.ts'

export { REVIEW_NODE_KINDS } from './types.ts'
export type {
  Attempt,
  AttemptStatus,
  ArtifactReceipt,
  DiorContractProvider,
  DiorNodeKind,
  DiorProfileId,
  GraphSpec,
  GraphSpecNode,
  PhaseProfile,
  RecoveryIntent,
  RecoveryIntentKind,
  VerificationKind,
  VerificationOutcome,
  VerificationReceipt,
  VerificationTarget,
} from './types.ts'
