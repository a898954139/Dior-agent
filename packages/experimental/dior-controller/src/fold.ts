/** Strict replay fold and root-scoped projection for controller events. */

import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import { DiorControllerError } from './error.ts'
import type {
  DiorControllerChange,
  DiorControllerArtifactRef,
  DiorControllerHandoff,
  DiorControllerPhaseSnapshot,
  DiorControllerProjection,
  DiorControllerSnapshot,
  DiorPhaseId,
  DiorProviderProfileSnapshot,
  DiorVerificationSpec,
} from './types.ts'

const PHASES: readonly DiorPhaseId[] = ['plan', 'plan_audit', 'execute', 'review', 'host_verify']

function record(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`${label} is invalid`)
  return value as Record<string, unknown>
}

function text(value: unknown, label: string, max = 256): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || value.length > max) throw new Error(`${label} is invalid`)
  return value
}

function positive(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`${label} is invalid`)
  return value as number
}

function nonnegative(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${label} is invalid`)
  return value as number
}

function profile(value: unknown): DiorProviderProfileSnapshot {
  const item = record(value, ['approvalPolicy', 'bounds', 'model', 'providerName', 'reasoningEffort'], 'profile')
  const rawBounds = item['bounds']
  let bounds: DiorProviderProfileSnapshot['bounds']
  if (rawBounds !== undefined) {
    const bound = record(rawBounds, ['maxTurns', 'maxTokens', 'timeoutMs'], 'profile.bounds')
    if (Object.keys(bound).length === 0) throw new Error('profile.bounds is invalid')
    bounds = {
      ...bound['maxTurns'] === undefined ? {} : { maxTurns: positive(bound['maxTurns'], 'profile.maxTurns') },
      ...bound['maxTokens'] === undefined ? {} : { maxTokens: positive(bound['maxTokens'], 'profile.maxTokens') },
      ...bound['timeoutMs'] === undefined ? {} : { timeoutMs: positive(bound['timeoutMs'], 'profile.timeoutMs') },
    }
  }
  const policy = item['approvalPolicy']
  if (policy !== undefined && policy !== 'manual' && policy !== 'automatic' && policy !== 'required' && policy !== 'not-required') throw new Error('profile.approvalPolicy is invalid')
  return {
    providerName: text(item['providerName'], 'profile.providerName'),
    model: text(item['model'], 'profile.model'),
    reasoningEffort: text(item['reasoningEffort'], 'profile.reasoningEffort'),
    ...bounds === undefined ? {} : { bounds },
    ...policy === undefined ? {} : { approvalPolicy: policy },
  }
}

function verification(value: unknown): DiorVerificationSpec {
  const item = record(value, ['artifacts', 'expected', 'worktreePath', 'workspacePath'], 'verification')
  const expected = record(item['expected'], ['branch', 'head', 'repoIdentity'], 'verification.expected')
  const rawArtifacts = item['artifacts']
  if (!Array.isArray(rawArtifacts) || rawArtifacts.length > 256) throw new Error('verification.artifacts is invalid')
  return {
    workspacePath: text(item['workspacePath'], 'verification.workspacePath', 4_096),
    worktreePath: text(item['worktreePath'], 'verification.worktreePath', 4_096),
    expected: {
      repoIdentity: text(expected['repoIdentity'], 'verification.repoIdentity', 4_096),
      head: text(expected['head'], 'verification.head', 128),
      branch: expected['branch'] === null ? null : text(expected['branch'], 'verification.branch', 256),
    },
    artifacts: rawArtifacts.map((artifact, index) => {
      const item = record(artifact, ['relativePath', 'sha256', 'size'], `verification.artifacts[${index}]`)
      return { relativePath: text(item['relativePath'], 'artifact.relativePath', 1_024), size: positive(item['size'], 'artifact.size'), sha256: text(item['sha256'], 'artifact.sha256', 256) }
    }),
  }
}

function phase(value: unknown): DiorControllerPhaseSnapshot {
  const item = record(value, ['attempts', 'currentAttemptId', 'decision', 'handoff', 'id', 'leaderRunId', 'memoryEventSeq', 'outputArtifacts', 'phaseRunId', 'profile', 'status', 'summary', 'taskId', 'workflowRunId'], 'phase')
  const id = item['id']
  if (!PHASES.includes(id as DiorPhaseId)) throw new Error('phase.id is invalid')
  const status = item['status']
  if (!['pending', 'running', 'awaiting_approval', 'completed', 'changes_requested', 'blocked', 'failed', 'cancelled'].includes(status as string)) throw new Error('phase.status is invalid')
  const decision = item['decision']
  if (decision !== undefined && decision !== 'pass' && decision !== 'changes_requested' && decision !== 'blocked') throw new Error('phase.decision is invalid')
  const optionalText = (key: string, max = 256): string | undefined => item[key] === undefined ? undefined : text(item[key], `phase.${key}`, max)
  const phaseRunId = optionalText('phaseRunId')
  const leaderRunId = optionalText('leaderRunId')
  const workflowRunId = optionalText('workflowRunId')
  const summary = optionalText('summary', 2_048)
  const outputArtifacts = artifactRefs(item['outputArtifacts'])
  const handoff = item['handoff'] === undefined ? undefined : parseHandoff(item['handoff'])
  return {
    id: id as DiorPhaseId,
    taskId: TeamTaskId(text(item['taskId'], 'phase.taskId')),
    profile: profile(item['profile']),
    status: status as DiorControllerPhaseSnapshot['status'],
    attempts: nonnegative(item['attempts'], 'phase.attempts'),
    ...item['currentAttemptId'] === undefined ? {} : { currentAttemptId: text(item['currentAttemptId'], 'phase.currentAttemptId') as NonNullable<DiorControllerPhaseSnapshot['currentAttemptId']> },
    ...phaseRunId === undefined ? {} : { phaseRunId },
    ...leaderRunId === undefined ? {} : { leaderRunId },
    ...workflowRunId === undefined ? {} : { workflowRunId },
    ...item['memoryEventSeq'] === undefined ? {} : { memoryEventSeq: positive(item['memoryEventSeq'], 'phase.memoryEventSeq') },
    ...decision === undefined ? {} : { decision },
    ...summary === undefined ? {} : { summary },
    ...outputArtifacts === undefined ? {} : { outputArtifacts },
    ...handoff === undefined ? {} : { handoff },
  }
}

function artifactRefs(value: unknown): readonly DiorControllerArtifactRef[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 256) throw new Error('phase.outputArtifacts is invalid')
  return value.map((raw, index) => {
    const item = record(raw, ['digest', 'id', 'size'], `phase.outputArtifacts[${index}]`)
    return {
      id: text(item['id'], `phase.outputArtifacts[${index}].id`),
      digest: text(item['digest'], `phase.outputArtifacts[${index}].digest`),
      size: positive(item['size'], `phase.outputArtifacts[${index}].size`),
    }
  })
}

function parseHandoff(value: unknown): DiorControllerHandoff {
  const item = record(value, ['artifacts', 'leaderRunId', 'phaseRunId', 'sourcePhase', 'summary', 'workflowRunId'], 'phase.handoff')
  const sourcePhase = item['sourcePhase']
  if (!PHASES.includes(sourcePhase as DiorPhaseId)) throw new Error('phase.handoff.sourcePhase is invalid')
  if (!Array.isArray(item['artifacts'])) throw new Error('phase.handoff.artifacts is invalid')
  const phaseRunId = item['phaseRunId'] === undefined ? undefined : text(item['phaseRunId'], 'phase.handoff.phaseRunId')
  const leaderRunId = item['leaderRunId'] === undefined ? undefined : text(item['leaderRunId'], 'phase.handoff.leaderRunId')
  const workflowRunId = item['workflowRunId'] === undefined ? undefined : text(item['workflowRunId'], 'phase.handoff.workflowRunId')
  return {
    sourcePhase: sourcePhase as DiorPhaseId,
    summary: text(item['summary'], 'phase.handoff.summary', 2_048),
    /* v8 ignore next -- the array check above guarantees artifactRefs never returns undefined here. */
    artifacts: artifactRefs(item['artifacts']) ?? [],
    ...phaseRunId === undefined ? {} : { phaseRunId },
    ...leaderRunId === undefined ? {} : { leaderRunId },
    ...workflowRunId === undefined ? {} : { workflowRunId },
  }
}

function snapshot(value: unknown): DiorControllerSnapshot {
  const item = record(value, ['goalCompleted', 'goalRef', 'id', 'phases', 'profiles', 'revision', 'rootSessionId', 'verification', 'hostEvidence', 'pendingIntent'], 'controller')
  const rawPhases = item['phases']
  if (!Array.isArray(rawPhases) || rawPhases.length !== PHASES.length) throw new Error('controller.phases is invalid')
  const phases = rawPhases.map(phase)
  if (phases.some((item, index) => item.id !== PHASES[index])) throw new Error('controller phases must use fixed order')
  if (new Set(phases.map(item => item.taskId)).size !== phases.length) throw new Error('controller task ids must be unique')
  for (const [index, item] of phases.entries()) {
    if (item.handoff === undefined) continue
    const predecessor = phases[index - 1]
    if (predecessor === undefined || item.handoff.sourcePhase !== predecessor.id
      || item.handoff.summary !== (predecessor.summary ?? 'No predecessor summary was recorded')
      || item.handoff.phaseRunId !== predecessor.phaseRunId
      || item.handoff.leaderRunId !== predecessor.leaderRunId
      || item.handoff.workflowRunId !== predecessor.workflowRunId
      || JSON.stringify(item.handoff.artifacts) !== JSON.stringify(predecessor.outputArtifacts ?? [])) {
      throw new Error('phase.handoff does not match the immediate predecessor')
    }
  }
  const rawProfiles = record(item['profiles'], [...PHASES], 'controller.profiles')
  const profiles = Object.fromEntries(PHASES.map(id => [id, profile(rawProfiles[id])])) as DiorControllerSnapshot['profiles']
  const goal = record(item['goalRef'], ['id', 'initialRevision'], 'controller.goalRef')
  const evidence = item['hostEvidence']
  let hostEvidence: DiorControllerSnapshot['hostEvidence']
  if (evidence !== undefined) {
    const item = record(evidence, ['artifactPassed', 'failureCodes', 'hostPassed', 'worktreePassed'], 'controller.hostEvidence')
    if (!Array.isArray(item['failureCodes']) || item['failureCodes'].length > 64) throw new Error('controller.hostEvidence.failureCodes is invalid')
    hostEvidence = {
      worktreePassed: item['worktreePassed'] === true,
      artifactPassed: item['artifactPassed'] === true,
      hostPassed: item['hostPassed'] === true,
      failureCodes: item['failureCodes'].map((code, index) => text(code, `failureCodes[${index}]`, 64)),
    }
  }
  const rawIntent = item['pendingIntent']
  let pendingIntent: DiorControllerSnapshot['pendingIntent']
  if (rawIntent !== undefined) {
    const intent = record(rawIntent, ['expectedRevision', 'goalRevision', 'operation', 'phase', 'taskId'], 'controller.pendingIntent')
    const operation = intent['operation']
    if (!['claim', 'release', 'complete', 'reopen', 'goal-block', 'goal-pause', 'goal-resume', 'goal-complete'].includes(operation as string)) throw new Error('controller.pendingIntent.operation is invalid')
    const rawPhase = intent['phase']
    if (rawPhase !== undefined && !PHASES.includes(rawPhase as DiorPhaseId)) throw new Error('controller.pendingIntent.phase is invalid')
    const needsTask = operation === 'claim' || operation === 'release' || operation === 'complete' || operation === 'reopen'
    const needsGoal = operation === 'goal-block' || operation === 'goal-pause' || operation === 'goal-resume' || operation === 'goal-complete'
    if (needsTask && (rawPhase === undefined || intent['taskId'] === undefined || intent['expectedRevision'] === undefined)) throw new Error('controller.pendingIntent.task fields are invalid')
    if (needsGoal && (intent['goalRevision'] === undefined || rawPhase !== undefined || intent['taskId'] !== undefined)) throw new Error('controller.pendingIntent.goal fields are invalid')
    pendingIntent = {
      operation: operation as NonNullable<DiorControllerSnapshot['pendingIntent']>['operation'],
      ...rawPhase === undefined ? {} : { phase: rawPhase as DiorPhaseId },
      ...intent['taskId'] === undefined ? {} : { taskId: TeamTaskId(text(intent['taskId'], 'pendingIntent.taskId')) },
      ...intent['expectedRevision'] === undefined ? {} : { expectedRevision: positive(intent['expectedRevision'], 'pendingIntent.expectedRevision') },
      ...intent['goalRevision'] === undefined ? {} : { goalRevision: positive(intent['goalRevision'], 'pendingIntent.goalRevision') },
    }
  }
  return {
    id: text(item['id'], 'controller.id'),
    revision: positive(item['revision'], 'controller.revision'),
    rootSessionId: SessionId(text(item['rootSessionId'], 'controller.rootSessionId')),
    goalRef: { id: goal['id'] as DiorControllerSnapshot['goalRef']['id'], initialRevision: positive(goal['initialRevision'], 'goalRef.initialRevision') },
    profiles,
    phases,
    ...item['verification'] === undefined ? {} : { verification: verification(item['verification']) },
    ...hostEvidence === undefined ? {} : { hostEvidence },
    ...pendingIntent === undefined ? {} : { pendingIntent },
    goalCompleted: item['goalCompleted'] === true,
  }
}

/** Strict state with the root identity outside the mutable run value. */
export interface DiorControllerFoldState {
  readonly rootSessionId: SessionId
  run: DiorControllerSnapshot | undefined
}

/**
 * Construct an empty controller fold scoped to one root Session.
 * @param rootSessionId - root Session whose controller events are accepted.
 * @returns mutable fold accumulator for replay.
 */
export function emptyDiorControllerFoldState(rootSessionId: SessionId): DiorControllerFoldState {
  return { rootSessionId, run: undefined }
}

/**
 * Narrow a Session event to the controller event family.
 * @param event - arbitrary persisted Session event.
 * @returns true when the event is a Dior controller control event.
 */
export function isDiorControllerEvent(event: SessionEvent): event is SessionEvent<'dior/control'> {
  return event.type === 'dior/control'
}

/**
 * Decode one persisted controller payload with strict snapshot validation.
 * @param value - untrusted persisted event payload.
 * @returns validated controller change.
 */
export function decodeDiorControllerChange(value: unknown): DiorControllerChange {
  try {
    const item = record(value, ['run', 'version'], 'controller change')
    if (item['version'] !== 1) throw new Error('version')
    return { version: 1, run: snapshot(item['run']) }
  } catch (error: unknown) {
    throw new DiorControllerError('Dior controller event is invalid', 'DIOR_CONTROLLER_INVALID_EVENT', { cause: error })
  }
}

function sameRefs(left: DiorControllerSnapshot, right: DiorControllerSnapshot): boolean {
  return left.id === right.id && left.rootSessionId === right.rootSessionId
    && left.goalRef.id === right.goalRef.id
    && left.goalRef.initialRevision === right.goalRef.initialRevision
    && left.phases.every((phase, index) => {
      const counterpart = right.phases[index]
      return counterpart !== undefined && phase.id === counterpart.id && phase.taskId === counterpart.taskId
    })
}

function applyProgression(previous: DiorControllerSnapshot, next: DiorControllerSnapshot): void {
  if (!sameRefs(previous, next)) throw new DiorControllerError('Dior controller references changed', 'DIOR_CONTROLLER_INVALID_EVENT')
  if (next.revision !== previous.revision + 1) throw new DiorControllerError('Dior controller revision is stale', 'DIOR_CONTROLLER_STALE_REVISION')
  if (previous.goalCompleted && !next.goalCompleted) throw new DiorControllerError('completed Goal cannot reopen in controller state', 'DIOR_CONTROLLER_INVALID_EVENT')
  for (const [index, before] of previous.phases.entries()) {
    const after = next.phases[index]
    /* v8 ignore next -- snapshot() fixes every decoded phases array at PHASES.length, so both sides always align. */
    if (after === undefined) throw new DiorControllerError('Dior controller phase is missing', 'DIOR_CONTROLLER_INVALID_EVENT')
    if (!phaseTransitionAllowed(before.status, after.status)) throw new DiorControllerError('Dior controller phase transition is invalid', 'DIOR_CONTROLLER_INVALID_EVENT')
    if (JSON.stringify(before.profile) !== JSON.stringify(after.profile)
      && (before.status !== 'pending' || after.status !== 'pending')) {
      throw new DiorControllerError('phase profile cannot change after activation', 'DIOR_CONTROLLER_CONFLICT')
    }
  }
  if (JSON.stringify({ ...previous, revision: 0 }) === JSON.stringify({ ...next, revision: 0 })) {
    throw new DiorControllerError('Dior controller event does not advance state', 'DIOR_CONTROLLER_INVALID_EVENT')
  }
}

function phaseTransitionAllowed(before: DiorControllerPhaseSnapshot['status'], after: DiorControllerPhaseSnapshot['status']): boolean {
  if (before === after) return true
  if (before === 'pending') return after === 'running' || after === 'blocked' || after === 'cancelled'
  if (before === 'running') return after === 'awaiting_approval' || after === 'completed' || after === 'changes_requested' || after === 'blocked' || after === 'failed' || after === 'cancelled' || after === 'pending'
  if (before === 'awaiting_approval') return after === 'completed' || after === 'pending' || after === 'changes_requested'
  if (before === 'completed') return after === 'pending'
  /* v8 ignore next -- the status union is closed: after excluding the five prior branches, `before` is always one of these four. */
  if (before === 'changes_requested' || before === 'blocked' || before === 'failed' || before === 'cancelled') return after === 'running' || after === 'pending' // oxlint-disable-line typescript/no-unnecessary-condition -- replay input is validated separately.
  /* v8 ignore next -- the status union is closed and strict decoding rejects unknown values. */
  return false
}

/**
 * Apply one controller event to a replay accumulator.
 * @param state - mutable fold accumulator.
 * @param event - arbitrary persisted Session event.
 */
export function applyDiorControllerEvent(state: DiorControllerFoldState, event: SessionEvent): void {
  if (!isDiorControllerEvent(event)) return
  const change = decodeDiorControllerChange(event.data)
  if (change.run.rootSessionId !== state.rootSessionId) return
  if (state.run === undefined) {
    if (change.run.revision !== 1) throw new DiorControllerError('controller stream must begin at revision one', 'DIOR_CONTROLLER_INVALID_EVENT')
    state.run = structuredClone(change.run)
    return
  }
  applyProgression(state.run, change.run)
  state.run = structuredClone(change.run)
}

/**
 * Fold controller events for one root Session.
 * @param rootSessionId - root Session whose events are accepted.
 * @param events - ordered Session events to replay.
 * @returns latest controller snapshot, or undefined before creation.
 */
export function foldDiorController(rootSessionId: SessionId, events: readonly SessionEvent[]): DiorControllerSnapshot | undefined {
  const state = emptyDiorControllerFoldState(rootSessionId)
  for (const event of events) applyDiorControllerEvent(state, event)
  return state.run === undefined ? undefined : structuredClone(state.run)
}

/**
 * Apply one controller event to a browser-safe projection.
 * @param state - prior browser projection.
 * @param event - arbitrary persisted Session event.
 * @returns updated projection, or original state for invalid or foreign events.
 */
export function applyDiorControllerProjection(state: DiorControllerProjection, event: SessionEvent): DiorControllerProjection {
  if (!isDiorControllerEvent(event)) return state
  try {
    const folded = emptyDiorControllerFoldState(state.rootSessionId)
    if (state.run !== null) folded.run = structuredClone(state.run)
    applyDiorControllerEvent(folded, event)
    return { rootSessionId: state.rootSessionId, run: folded.run === undefined ? null : structuredClone(folded.run) }
  } catch {
    return state
  }
}
