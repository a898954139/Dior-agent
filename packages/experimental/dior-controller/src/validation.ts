/** Strict controller input and result validation. */

import { DiorNodeId, parsePhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts'
import { DiorControllerError } from './error.ts'
import type {
  Config,
  DiorControllerArtifactRef,
  DiorControllerMemoryCandidateControl,
  DiorControllerMemoryCandidateInput,
  DiorConfigureVerificationRequest,
  DiorControllerRef,
  DiorNodeControlRequest,
  DiorNodeDecision,
  DiorProviderProfileSnapshot,
  DiorVerificationSpec,
  DiorVerificationTestCommand,
  DiorBlockNodeRequest,
  DiorUpdateNodeProfileRequest,
} from './types.ts'

/** Default controller retention, budget, artifact, and disposal limits. */
export const DEFAULTS = {
  maxSummaryLength: 4_096,
  maxReasonMessageLength: 512,
  maxAttemptsPerNode: 3,
  maxWallClockMs: 3_600_000,
  maxTotalTokens: 2_000_000,
  maxMemoryContextLength: 65_536,
  maxArtifactManifest: 256,
  disposalTimeoutMs: 5_000,
} as const

const HARD_LIMITS = {
  maxSummaryLength: 4_096,
  maxReasonMessageLength: 1_024,
  maxAttemptsPerNode: 32,
  maxWallClockMs: 86_400_000,
  maxTotalTokens: 1_000_000_000,
  maxMemoryContextLength: 262_144,
  maxArtifactManifest: 256,
  disposalTimeoutMs: 60_000,
} as const

const MAX_NODE_ID_LENGTH = 128
const MAX_ARTIFACT_ID_LENGTH = 256
const MAX_ARTIFACT_DIGEST_LENGTH = 256

const MAX_TEST_COMMAND_ARGS = 64
const MAX_TEST_COMMAND_ARG_LENGTH = 4_096
const MAX_TEST_TIMEOUT_MS = 3_600_000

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

/** Default remote and commit identity automatic delivery uses. */
export const DELIVERY_DEFAULTS = {
  deliveryRemote: 'origin',
  commitAuthorName: 'Dior Agent',
  commitAuthorEmail: 'dior-agent@invalid.invalid',
} as const

const MAX_DELIVERY_FIELD_LENGTH = 256

/** Controller config after defaults and hard-limit validation. */
export type ResolvedConfig =
  & { -readonly [Key in keyof typeof DEFAULTS]: number }
  & { -readonly [Key in keyof typeof DELIVERY_DEFAULTS]: string }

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
  // `autoContinue` is a boolean switch the service reads directly; the numeric
  // budgets and the delivery identity resolve here.
  strictKeys(config, [...Object.keys(DEFAULTS), ...Object.keys(DELIVERY_DEFAULTS), 'autoContinue'], 'controller config')
  const resolved = {} as ResolvedConfig
  for (const key of Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[]) {
    const value = config[key] ?? DEFAULTS[key]
    resolved[key] = positive(value, key, HARD_LIMITS[key])
  }
  for (const key of Object.keys(DELIVERY_DEFAULTS) as (keyof typeof DELIVERY_DEFAULTS)[]) {
    const value = config[key] ?? DELIVERY_DEFAULTS[key]
    resolved[key] = boundedText(value, key, MAX_DELIVERY_FIELD_LENGTH)
  }
  return resolved
}

/**
 * Validate and detach one node provider profile through the contract parser.
 * @param value - unknown profile input.
 * @returns normalized provider profile snapshot.
 */
export function resolveProfile(value: unknown): DiorProviderProfileSnapshot {
  try {
    return parsePhaseProfile(value)
  } catch (error: unknown) {
    throw new DiorControllerError('node profile is invalid', 'DIOR_CONTROLLER_INVALID_INPUT', { cause: error })
  }
}

/**
 * Validate one graph node identity at a public boundary.
 * @param value - unknown node id input.
 * @returns branded node id within its length bound.
 */
export function resolveNodeId(value: unknown): DiorNodeId {
  return DiorNodeId(boundedText(value, 'nodeId', MAX_NODE_ID_LENGTH))
}

/**
 * Validate the optional declared test command.
 *
 * The command is argv, so element 0 must be an exact absolute executable path:
 * a relative element would resolve against whatever the gateway's working
 * directory happened to be, which is not a decision this spec may leave open.
 * @param value - unknown `tests` input.
 * @returns normalized test command, or undefined when none is declared.
 */
function resolveTestCommand(value: unknown): DiorVerificationTestCommand | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new DiorControllerError('verification.tests must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(value, ['command', 'timeoutMs'], 'verification.tests')
  const command = value['command']
  if (!Array.isArray(command) || command.length === 0 || command.length > MAX_TEST_COMMAND_ARGS) {
    throw new DiorControllerError('verification.tests.command must be a bounded non-empty argv array', 'DIOR_CONTROLLER_INVALID_INPUT')
  }
  const argv = command.map((argument, index) => boundedText(argument, `verification.tests.command[${index}]`, MAX_TEST_COMMAND_ARG_LENGTH))
  const executable = argv[0]
  /* v8 ignore next -- the length check above guarantees element 0 exists. */
  if (executable === undefined || !executable.startsWith('/')) {
    throw new DiorControllerError('verification.tests.command[0] must be an exact absolute executable path', 'DIOR_CONTROLLER_INVALID_INPUT')
  }
  const timeoutMs = value['timeoutMs']
  return {
    command: argv,
    ...timeoutMs === undefined ? {} : { timeoutMs: positive(timeoutMs, 'verification.tests.timeoutMs', MAX_TEST_TIMEOUT_MS) },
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
  strictKeys(value, ['artifacts', 'expected', 'tests', 'worktreePath', 'workspacePath'], 'verification')
  const expected = value['expected']
  if (!isRecord(expected)) throw new DiorControllerError('verification.expected must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(expected, ['branch', 'head', 'repoIdentity'], 'verification.expected')
  const artifacts = value['artifacts']
  if (!Array.isArray(artifacts) || artifacts.length > config.maxArtifactManifest) throw new DiorControllerError('verification artifacts exceed their bound', 'DIOR_CONTROLLER_INVALID_INPUT')
  const tests = resolveTestCommand(value['tests'])
  return {
    ...tests === undefined ? {} : { tests },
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
 * Validate a node control request.
 * @param value - unknown request input.
 * @returns normalized node control request.
 */
export function resolveControl(value: unknown): DiorNodeControlRequest {
  if (!isRecord(value)) throw new DiorControllerError('node control must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(value, ['expectedRevision', 'goalAction', 'nodeId', 'signal'], 'node control')
  const nodeId = resolveNodeId(value['nodeId'])
  const ref = resolveRef({ expectedRevision: value['expectedRevision'] })
  const signal = value['signal']
  if (signal !== undefined && (typeof signal !== 'object' || signal === null
    || typeof (signal as { addEventListener?: unknown }).addEventListener !== 'function'
    || typeof (signal as { removeEventListener?: unknown }).removeEventListener !== 'function')) {
    throw new DiorControllerError('node signal is invalid', 'DIOR_CONTROLLER_INVALID_INPUT')
  }
  const goalAction = value['goalAction']
  if (goalAction !== undefined && goalAction !== 'block' && goalAction !== 'pause' && goalAction !== 'resume') throw new DiorControllerError('goalAction is invalid', 'DIOR_CONTROLLER_INVALID_INPUT')
  return {
    nodeId,
    expectedRevision: ref.expectedRevision,
    ...signal === undefined ? {} : { signal: signal as AbortSignal },
    ...goalAction === undefined ? {} : { goalAction },
  }
}

/**
 * Validate a node profile update request.
 * @param value - unknown request input.
 * @returns normalized node profile update.
 */
export function resolveProfileRequest(value: unknown): DiorUpdateNodeProfileRequest {
  if (!isRecord(value)) throw new DiorControllerError('profile update must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(value, ['expectedRevision', 'nodeId', 'profile'], 'profile update')
  const control = resolveControl({ expectedRevision: value['expectedRevision'], nodeId: value['nodeId'] })
  return { nodeId: control.nodeId, expectedRevision: control.expectedRevision, profile: resolveProfile(value['profile']) }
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
 * Validate a request to block or pause a node.
 * @param value - unknown request input.
 * @param config - resolved controller limits.
 * @returns normalized block request.
 */
export function resolveBlockRequest(value: unknown, config: ResolvedConfig): DiorBlockNodeRequest {
  if (!isRecord(value)) throw new DiorControllerError('block request must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(value, ['expectedRevision', 'goalAction', 'nodeId', 'reason', 'signal'], 'block request')
  const control = resolveControl({
    expectedRevision: value['expectedRevision'],
    nodeId: value['nodeId'],
    ...value['goalAction'] === undefined ? {} : { goalAction: value['goalAction'] },
    ...value['signal'] === undefined ? {} : { signal: value['signal'] },
  })
  const reason = value['reason']
  if (!isRecord(reason)) throw new DiorControllerError('block reason must be a record', 'DIOR_CONTROLLER_INVALID_INPUT')
  strictKeys(reason, ['code', 'message'], 'block reason')
  return {
    ...control,
    reason: {
      code: boundedText(reason['code'], 'block reason.code', 64),
      message: boundedText(reason['message'], 'block reason.message', config.maxReasonMessageLength),
    },
  }
}

/**
 * Matches a `decision: pass|changes_requested|blocked` line stating a child's
 * own verdict, tolerating light markdown emphasis around `decision:` and the
 * verdict word (`**decision: blocked**`, `_decision: pass_`) and trailing
 * punctuation/emphasis/whitespace after the verdict word — never a partial
 * word match (`blockedxyz`, `passing` do not match).
 */
const DECISION_LINE = /^[*_\s]*decision:\s*[*_\s]*(pass|changes_requested|blocked)[*_.!\s]*$/iu

/**
 * Find the child's own stated verdict in a summary: the LAST non-empty line
 * first (the leader prompt tells a judging child to END its reply with the
 * verdict line, so a `decision:`-shaped line earlier in the text is not it),
 * falling back to the FIRST non-empty line only when the last carries no
 * verdict — real audit replies have opened with `decision: …` rather than
 * ending with it, and honoring that shape only absent a conflicting last line
 * keeps that case caught without letting a stray first line override a stated
 * last line.
 * @param trimmedSummary - already-trimmed, non-empty summary text.
 * @returns the stated verdict, or undefined when neither line states one.
 */
function statedVerdict(trimmedSummary: string): DiorNodeDecision | undefined {
  // trimmedSummary is non-empty, so split always yields at least one non-empty
  // line: lastLine/firstLine are never undefined here.
  const lines = trimmedSummary.split('\n').map(line => line.trim()).filter(line => line.length > 0)
  const lastLine = lines.at(-1) as string
  const firstLine = lines[0] as string
  const statedOnLast = DECISION_LINE.exec(lastLine)?.[1]?.toLowerCase()
  const statedOnFirst = DECISION_LINE.exec(firstLine)?.[1]?.toLowerCase()
  return (statedOnLast ?? statedOnFirst) as DiorNodeDecision | undefined
}

/**
 * Validate one node result decision from a runner.
 *
 * The leader-generated workflow is plumbing that carries a judging child's
 * stated verdict forward; the child's own verdict is the fact. For `pass` and
 * `changes_requested`, when the summary's stated verdict (see
 * {@link statedVerdict}) disagrees with the workflow's returned `decision`,
 * the stated verdict wins and `decisionSource` records that the workflow
 * mis-mapped it — the deterministic guard against a leader-generated script
 * that reports a different decision than the child it quotes actually gave.
 *
 * `blocked` on a **verdict-kind** node (`verdictKind: true` — `audit` and the
 * review kinds) gets one additional, asymmetric rule on top of the override
 * above: it is rejected outright when the summary states NO verdict at all
 * (`stated === undefined`) — a leader-generated script has been observed
 * inventing `blocked` on its own — discarding the judging child's entire
 * review — when its own line-matching logic failed to find any verdict line
 * in the child's reply, rather than surfacing that as the provider fault it
 * is. A summary that states a real, different verdict (`changes_requested`)
 * is not this case: it is the ordinary override above, trusting the child's
 * actual verdict over a `blocked` the workflow returned. `blocked` with no
 * stated verdict at all is therefore never resolved as a decision: this
 * function throws `DIOR_CONTROLLER_EXECUTION_FAILED`, which the caller's
 * existing catch-block settles as a `failed` attempt with `failureKind:
 * 'provider'`, retried by `autoRetryFailedNode` like any other leader/script
 * fault (§ leader-verdict-mapping-and-continuation-stall). `blocked` on a
 * non-verdict-kind node (`verdictKind: false`) is unaffected by this rule and
 * resolves exactly as `pass`/`changes_requested` do.
 * @param value - unknown node result value.
 * @param maxSummaryLength - maximum retained summary characters.
 * @param verdictKind - true when the executing node is a verdict-kind node
 * (`audit` or a review kind), which judges someone else's work rather than
 * performing new work.
 * @returns normalized decision, bounded summary, and which one was authoritative.
 */
export function resolveDecision(value: unknown, maxSummaryLength: number, verdictKind: boolean): { decision: DiorNodeDecision; summary: string; decisionSource: 'result' | 'summary' } {
  if (!isRecord(value)) throw new DiorControllerError('node result must be an object', 'DIOR_CONTROLLER_EXECUTION_FAILED')
  strictKeys(value, ['decision', 'summary'], 'node result')
  const decision = value['decision']
  if (decision !== 'pass' && decision !== 'changes_requested' && decision !== 'blocked') throw new DiorControllerError('node result decision is invalid', 'DIOR_CONTROLLER_EXECUTION_FAILED')
  const rawSummary = value['summary']
  if (typeof rawSummary !== 'string' || rawSummary.trim().length === 0) {
    throw new DiorControllerError('node result.summary must be non-empty text', 'DIOR_CONTROLLER_EXECUTION_FAILED')
  }
  const trimmedSummary = rawSummary.trim()
  const stated = statedVerdict(trimmedSummary)
  // The asymmetric gate applies only when the summary states no verdict at
  // all: a summary that states a real, different verdict (changes_requested)
  // is the existing override case just below, not an invented blocked.
  if (verdictKind && decision === 'blocked' && stated === undefined) {
    throw new DiorControllerError('verdict node returned blocked without a child verdict line', 'DIOR_CONTROLLER_EXECUTION_FAILED')
  }
  const resolved = stated !== undefined && stated !== decision ? stated : decision
  return { decision: resolved, summary: trimmedSummary.slice(0, maxSummaryLength), decisionSource: resolved === decision ? 'result' : 'summary' }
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
    throw new DiorControllerError('node output artifacts exceed their bound', 'DIOR_CONTROLLER_EXECUTION_FAILED')
  }
  return value.map((item, index) => {
    if (!isRecord(item)) throw new DiorControllerError(`node output artifact ${index} is invalid`, 'DIOR_CONTROLLER_EXECUTION_FAILED')
    strictKeys(item, ['digest', 'id', 'size'], `node output artifact ${index}`)
    return {
      id: boundedText(item['id'], `node output artifact ${index}.id`, MAX_ARTIFACT_ID_LENGTH),
      digest: boundedText(item['digest'], `node output artifact ${index}.digest`, MAX_ARTIFACT_DIGEST_LENGTH),
      size: positive(item['size'], `node output artifact ${index}.size`),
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
