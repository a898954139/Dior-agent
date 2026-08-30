/** Strict controller input and result validation. */

import type { DiorProviderProfileSnapshot } from '@deepseek-ai/dsh-experimental-dior-agent/types'
import { DiorControllerError } from './error.ts'
import type {
  Config,
  DiorControllerArtifactRef,
  DiorControllerMemoryCandidateControl,
  DiorControllerMemoryCandidateInput,
  DiorConfigureVerificationRequest,
  DiorControllerRef,
  DiorPhaseControlRequest,
  DiorPhaseDecision,
  DiorVerificationSpec,
  DiorBlockPhaseRequest,
  DiorUpdatePhaseProfileRequest,
} from './types.ts'
import type { DiorPhaseId } from './types.ts'

/** Fixed controller phase order accepted by command and control APIs. */
export const PHASE_IDS: readonly DiorPhaseId[] = ['plan', 'plan_audit', 'execute', 'review', 'host_verify']

/** Default controller retention, retry, artifact, and disposal limits. */
export const DEFAULTS = {
  maxSummaryLength: 2_048,
  maxReasonMessageLength: 512,
  maxAttemptsPerPhase: 3,
  maxMemoryContextLength: 65_536,
  maxArtifactManifest: 256,
  disposalTimeoutMs: 5_000,
} as const

const HARD_LIMITS = {
  maxSummaryLength: 4_096,
  maxReasonMessageLength: 1_024,
  maxAttemptsPerPhase: 32,
  maxMemoryContextLength: 262_144,
  maxArtifactManifest: 256,
  disposalTimeoutMs: 60_000,
} as const

const MAX_PROFILE_TEXT_LENGTH = 256
const MAX_ARTIFACT_ID_LENGTH = 256
const MAX_ARTIFACT_DIGEST_LENGTH = 256

type MemoryFile = 'MEMORY.md' | 'USER.md'
type CandidateOrigin = 'review' | 'host_verify'

function memoryFile(value: unknown): MemoryFile | undefined {
  if (value === undefined) return undefined
  if (value !== 'MEMORY.md' && value !== 'USER.md') throw new DiorControllerError('memory candidate file is invalid', 'DIOR_CONTROLLER_INVALID_INPUT')
  return value
}

function candidateOrigin(value: unknown): CandidateOrigin {
  if (value !== 'review' && value !== 'host_verify') throw new DiorControllerError('memory candidate origin is invalid', 'DIOR_CONTROLLER_INVALID_INPUT')
  return value
}

/** Controller config after defaults and hard-limit validation. */
export type ResolvedConfig = { -readonly [Key in keyof typeof DEFAULTS]: number }

/**
 * Test whether unknown input is a plain object record.
 * @param value - unknown value from a public boundary.
 * @returns true when value is a non-array object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function strictKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    throw new DiorControllerError(`${label} contains an unknown field`, 'DIOR_CONTROLLER_INVALID_INPUT')
  }
}

/**
 * Normalize a non-empty text field and enforce a character cap.
 * @param value - unknown value to validate.
 * @param label - field label used in diagnostics.
 * @param maximum - inclusive character limit.
 * @returns trimmed text within the requested limit.
 */
export function boundedText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DiorControllerError(`${label} must be non-empty text`, 'DIOR_CONTROLLER_INVALID_INPUT')
  }
  const normalized = value.trim()
  if (normalized.length > maximum) throw new DiorControllerError(`${label} exceeds its bound`, 'DIOR_CONTROLLER_INVALID_INPUT')
  return normalized
}

function positive(value: unknown, label: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new DiorControllerError(`${label} must be a positive safe integer`, 'DIOR_CONTROLLER_INVALID_INPUT')
  }
  return value as number
}

/**
 * Resolve controller config defaults and hard limits.
 * @param config - optional deployment config.
 * @returns validated controller config.
 */
export function resolveConfig(config: Config = {}): ResolvedConfig {
  if (!isRecord(config)) throw new DiorControllerError('controller config must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(config, Object.keys(DEFAULTS), 'controller config')
  const resolved = {} as ResolvedConfig
  for (const key of Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[]) {
    const value = config[key] ?? DEFAULTS[key]
    resolved[key] = positive(value, key, HARD_LIMITS[key])
  }
  return resolved
}

/**
 * Validate and detach one phase provider profile.
 * @param value - unknown profile input.
 * @param config - resolved controller limits.
 * @returns normalized provider profile snapshot.
 */
export function resolveProfile(value: unknown, config: ResolvedConfig): DiorProviderProfileSnapshot {
  if (!isRecord(value)) throw new DiorControllerError('phase profile must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(value, ['approvalPolicy', 'bounds', 'model', 'providerName', 'reasoningEffort'], 'phase profile')
  const policy = value['approvalPolicy']
  if (policy !== undefined && policy !== 'manual' && policy !== 'automatic' && policy !== 'required' && policy !== 'not-required') {
    throw new DiorControllerError('phase profile approvalPolicy is invalid', 'DIOR_CONTROLLER_INVALID_INPUT')
  }
  const rawBounds = value['bounds']
  let bounds: DiorProviderProfileSnapshot['bounds']
  if (rawBounds !== undefined) {
    if (!isRecord(rawBounds)) throw new DiorControllerError('phase profile bounds must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
    strictKeys(rawBounds, ['maxTurns', 'maxTokens', 'timeoutMs'], 'phase profile bounds')
    if (Object.keys(rawBounds).length === 0) throw new DiorControllerError('phase profile bounds cannot be empty', 'DIOR_CONTROLLER_INVALID_INPUT')
    bounds = {
      ...rawBounds['maxTurns'] === undefined ? {} : { maxTurns: positive(rawBounds['maxTurns'], 'profile.maxTurns') },
      ...rawBounds['maxTokens'] === undefined ? {} : { maxTokens: positive(rawBounds['maxTokens'], 'profile.maxTokens') },
      ...rawBounds['timeoutMs'] === undefined ? {} : { timeoutMs: positive(rawBounds['timeoutMs'], 'profile.timeoutMs') },
    }
  }
  return {
    providerName: boundedText(value['providerName'], 'profile.providerName', 256),
    model: boundedText(value['model'], 'profile.model', 256),
    reasoningEffort: boundedText(value['reasoningEffort'], 'profile.reasoningEffort', Math.min(MAX_PROFILE_TEXT_LENGTH, config.maxSummaryLength)),
    ...bounds === undefined ? {} : { bounds },
    ...policy === undefined ? {} : { approvalPolicy: policy },
  }
}

/**
 * Validate one host verification specification.
 * @param value - unknown verification input.
 * @param config - resolved controller limits.
 * @returns normalized verification spec.
 */
export function resolveVerification(value: unknown, config: ResolvedConfig): DiorVerificationSpec {
  if (!isRecord(value)) throw new DiorControllerError('verification must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(value, ['artifacts', 'expected', 'worktreePath', 'workspacePath'], 'verification')
  const expected = value['expected']
  if (!isRecord(expected)) throw new DiorControllerError('verification.expected must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(expected, ['branch', 'head', 'repoIdentity'], 'verification.expected')
  const artifacts = value['artifacts']
  if (!Array.isArray(artifacts) || artifacts.length > config.maxArtifactManifest) throw new DiorControllerError('verification artifacts exceed their bound', 'DIOR_CONTROLLER_INVALID_INPUT')
  return {
    workspacePath: boundedText(value['workspacePath'], 'verification.workspacePath', 4_096),
    worktreePath: boundedText(value['worktreePath'], 'verification.worktreePath', 4_096),
    expected: {
      repoIdentity: boundedText(expected['repoIdentity'], 'verification.expected.repoIdentity', 4_096),
      head: boundedText(expected['head'], 'verification.expected.head', 128),
      branch: expected['branch'] === null ? null : boundedText(expected['branch'], 'verification.expected.branch', 256),
    },
    artifacts: artifacts.map((artifact, index) => {
      if (!isRecord(artifact)) throw new DiorControllerError(`verification.artifacts[${index}] must be a record`, 'DIOR_CONTROLLER_INVALID_INPUT')
      strictKeys(artifact, ['relativePath', 'sha256', 'size'], `verification.artifacts[${index}]`)
      return {
        relativePath: boundedText(artifact['relativePath'], 'artifact.relativePath', 1_024),
        size: positive(artifact['size'], 'artifact.size'),
        sha256: boundedText(artifact['sha256'], 'artifact.sha256', 256),
      }
    }),
  }
}

/**
 * Validate a controller CAS revision reference.
 * @param value - unknown request input.
 * @returns normalized expected revision reference.
 */
export function resolveRef(value: unknown): DiorControllerRef {
  if (!isRecord(value)) throw new DiorControllerError('controller ref must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(value, ['expectedRevision'], 'controller ref')
  const expectedRevision = value['expectedRevision']
  if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 0) throw new DiorControllerError('expectedRevision must be a non-negative safe integer', 'DIOR_CONTROLLER_INVALID_INPUT')
  return { expectedRevision: expectedRevision as number }
}

/**
 * Validate a phase control request.
 * @param value - unknown request input.
 * @returns normalized phase control request.
 */
export function resolveControl(value: unknown): DiorPhaseControlRequest {
  if (!isRecord(value)) throw new DiorControllerError('phase control must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(value, ['expectedRevision', 'goalAction', 'phase', 'signal'], 'phase control')
  const phase = value['phase']
  if (!PHASE_IDS.includes(phase as DiorPhaseId)) throw new DiorControllerError('phase is invalid', 'DIOR_CONTROLLER_INVALID_INPUT')
  const ref = resolveRef({ expectedRevision: value['expectedRevision'] })
  const signal = value['signal']
  if (signal !== undefined && (typeof signal !== 'object' || signal === null
    || typeof (signal as { addEventListener?: unknown }).addEventListener !== 'function'
    || typeof (signal as { removeEventListener?: unknown }).removeEventListener !== 'function')) {
    throw new DiorControllerError('phase signal is invalid', 'DIOR_CONTROLLER_INVALID_INPUT')
  }
  const goalAction = value['goalAction']
  if (goalAction !== undefined && goalAction !== 'block' && goalAction !== 'pause' && goalAction !== 'resume') throw new DiorControllerError('goalAction is invalid', 'DIOR_CONTROLLER_INVALID_INPUT')
  return {
    phase: phase as DiorPhaseId,
    expectedRevision: ref.expectedRevision,
    ...signal === undefined ? {} : { signal: signal as AbortSignal },
    ...goalAction === undefined ? {} : { goalAction },
  }
}

/**
 * Validate a phase profile update request.
 * @param value - unknown request input.
 * @param config - resolved controller limits.
 * @returns normalized phase profile update.
 */
export function resolveProfileRequest(value: unknown, config: ResolvedConfig): DiorUpdatePhaseProfileRequest {
  if (!isRecord(value)) throw new DiorControllerError('profile update must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(value, ['expectedRevision', 'phase', 'profile'], 'profile update')
  const control = resolveControl({ expectedRevision: value['expectedRevision'], phase: value['phase'] })
  return { phase: control.phase, expectedRevision: control.expectedRevision, profile: resolveProfile(value['profile'], config) }
}

/**
 * Validate a host verification configuration request.
 * @param value - unknown request input.
 * @param config - resolved controller limits.
 * @returns normalized verification configuration request.
 */
export function resolveVerificationRequest(value: unknown, config: ResolvedConfig): DiorConfigureVerificationRequest {
  if (!isRecord(value)) throw new DiorControllerError('verification request must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(value, ['expectedRevision', 'verification'], 'verification request')
  const ref = resolveRef({ expectedRevision: value['expectedRevision'] })
  return { expectedRevision: ref.expectedRevision, verification: resolveVerification(value['verification'], config) }
}

/**
 * Validate a request to block or pause a phase.
 * @param value - unknown request input.
 * @param config - resolved controller limits.
 * @returns normalized block request.
 */
export function resolveBlockRequest(value: unknown, config: ResolvedConfig): DiorBlockPhaseRequest {
  if (!isRecord(value)) throw new DiorControllerError('block request must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(value, ['expectedRevision', 'goalAction', 'phase', 'reason', 'signal'], 'block request')
  const control = resolveControl({
    expectedRevision: value['expectedRevision'],
    phase: value['phase'],
    ...value['goalAction'] === undefined ? {} : { goalAction: value['goalAction'] },
    ...value['signal'] === undefined ? {} : { signal: value['signal'] },
  })
  const reason = value['reason']
  if (!isRecord(reason)) throw new DiorControllerError('block reason must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(reason, ['code', 'message'], 'block reason')
  const goalAction = value['goalAction']
  /* v8 ignore next -- resolveControl validates the same closed union before this defensive check. */
  if (goalAction !== undefined && goalAction !== 'block' && goalAction !== 'pause' && goalAction !== 'resume') throw new DiorControllerError('goalAction is invalid', 'DIOR_CONTROLLER_INVALID_INPUT')
  return {
    ...control,
    reason: {
      code: boundedText(reason['code'], 'block reason.code', 64),
      message: boundedText(reason['message'], 'block reason.message', config.maxReasonMessageLength),
    },
    ...goalAction === undefined ? {} : { goalAction },
  }
}

/**
 * Validate one phase result decision from a runner.
 * @param value - unknown phase result value.
 * @param maxSummaryLength - maximum retained summary characters.
 * @returns normalized decision and bounded summary.
 */
export function resolveDecision(value: unknown, maxSummaryLength: number): { decision: DiorPhaseDecision; summary: string } {
  if (!isRecord(value)) throw new DiorControllerError('phase result must be an object', 'DIOR_CONTROLLER_EXECUTION_FAILED')
  strictKeys(value, ['decision', 'summary'], 'phase result')
  const decision = value['decision']
  if (decision !== 'pass' && decision !== 'changes_requested' && decision !== 'blocked') throw new DiorControllerError('phase result decision is invalid', 'DIOR_CONTROLLER_EXECUTION_FAILED')
  const rawSummary = value['summary']
  if (typeof rawSummary !== 'string' || rawSummary.trim().length === 0) {
    throw new DiorControllerError('phase result.summary must be non-empty text', 'DIOR_CONTROLLER_EXECUTION_FAILED')
  }
  return { decision, summary: rawSummary.trim().slice(0, maxSummaryLength) }
}

/**
 * Redact and bound an arbitrary error message for durable logs.
 * @param error - unknown thrown cause.
 * @param fallback - message used when the cause has no usable text.
 * @param maxLength - maximum returned characters.
 * @returns redacted durable error summary.
 */
export function sanitizeError(error: unknown, fallback: string, maxLength: number): string {
  const message = error instanceof Error ? error.message : fallback
  const redacted = message
    .replaceAll(/(?:^|\s)(?:[A-Z]:\\|\/)[^\s]*/gu, ' [redacted-path]')
    .replaceAll(/(?:api[_ -]?key|secret|token|password|authorization)\s*[:=]\s*[^\s]+/giu, '[redacted-secret]')
    .replaceAll(/Bearer\s+[A-Za-z0-9._~+/=-]+/gu, 'Bearer [redacted]')
    .replaceAll(/\s+/gu, ' ')
    .trim()
  return redacted.slice(0, maxLength) || fallback.slice(0, maxLength)
}

/**
 * Validate bounded output metadata without accepting model-provided content.
 * @param value - unknown artifact reference list.
 * @param maximum - maximum accepted reference count.
 * @returns normalized artifact references.
 */
export function resolveArtifactRefs(value: unknown, maximum: number): readonly DiorControllerArtifactRef[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > maximum) {
    throw new DiorControllerError('phase output artifacts exceed their bound', 'DIOR_CONTROLLER_EXECUTION_FAILED')
  }
  return value.map((item, index) => {
    if (!isRecord(item)) throw new DiorControllerError(`phase output artifact ${index} is invalid`, 'DIOR_CONTROLLER_EXECUTION_FAILED')
    strictKeys(item, ['digest', 'id', 'size'], `phase output artifact ${index}`)
    return {
      id: boundedText(item['id'], `phase output artifact ${index}.id`, MAX_ARTIFACT_ID_LENGTH),
      digest: boundedText(item['digest'], `phase output artifact ${index}.digest`, MAX_ARTIFACT_DIGEST_LENGTH),
      size: positive(item['size'], `phase output artifact ${index}.size`),
    }
  })
}

/**
 * Validate the memory-candidate boundary while keeping raw owner types private.
 * @param value - unknown memory candidate input.
 * @param maxLength - maximum accepted candidate text length.
 * @returns normalized memory candidate input.
 */
export function resolveMemoryCandidateInput(value: unknown, maxLength: number): DiorControllerMemoryCandidateInput {
  if (!isRecord(value)) throw new DiorControllerError('memory candidate must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(value, ['content', 'file', 'origin', 'target'], 'memory candidate')
  const file = memoryFile(value['file'])
  const target = memoryFile(value['target'])
  if (file !== undefined && target !== undefined && file !== target) throw new DiorControllerError('memory candidate file and target disagree', 'DIOR_CONTROLLER_INVALID_INPUT')
  const origin = candidateOrigin(value['origin'])
  const result: DiorControllerMemoryCandidateInput = {
    content: boundedText(value['content'], 'memory candidate content', maxLength),
    origin,
    ...file === undefined ? {} : { file },
    ...target === undefined ? {} : { target },
  }
  return result
}

/**
 * Validate one memory candidate CAS request before delegating to its owner.
 * @param value - unknown memory candidate control input.
 * @returns normalized memory candidate control request.
 */
export function resolveMemoryCandidateControl(value: unknown): DiorControllerMemoryCandidateControl {
  if (!isRecord(value)) throw new DiorControllerError('memory candidate control must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(value, ['candidateId', 'expectedRevision'], 'memory candidate control')
  const candidateId = boundedText(value['candidateId'], 'memory candidate candidateId', MAX_ARTIFACT_ID_LENGTH)
  const expectedRevision = value['expectedRevision']
  if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 1) throw new DiorControllerError('memory candidate expectedRevision is invalid', 'DIOR_CONTROLLER_INVALID_INPUT')
  return { candidateId, expectedRevision: expectedRevision as number }
}
