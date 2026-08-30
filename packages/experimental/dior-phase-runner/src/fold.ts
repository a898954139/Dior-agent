/** Strict replay fold and optional projection for Dior node-run events. */

import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import { DiorNodeId } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { DiorNodeKind } from '@deepseek-ai/dsh-experimental-dior-contracts'
import { nodeKinds } from './contracts.ts'
import { DiorPhaseRunId } from './runtime.ts'
import type {
  DiorPhaseRunChange,
  DiorPhaseRunProjection,
  DiorPhaseRunSnapshot,
} from './types.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function strictRecord(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`${label} is invalid`)
  return value
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || value.length > max) throw new Error(`${label} is invalid`)
  return value
}

function positive(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > max) throw new Error(`${label} is invalid`)
  return value as number
}

function digest(value: unknown, label: string): { readonly digest: string; readonly size: number } {
  const record = strictRecord(value, ['digest', 'size'], label)
  return { digest: text(record['digest'], `${label}.digest`, 256), size: positive(record['size'], `${label}.size`, 1_073_741_824) }
}

function artifact(value: unknown, index: number): { readonly id: string; readonly digest: string; readonly size: number } {
  const record = strictRecord(value, ['digest', 'id', 'size'], `artifactRefs[${index}]`)
  return {
    id: text(record['id'], `artifactRefs[${index}].id`, 256),
    digest: text(record['digest'], `artifactRefs[${index}].digest`, 256),
    size: positive(record['size'], `artifactRefs[${index}].size`, 1_073_741_824),
  }
}

function profile(value: unknown): DiorPhaseRunSnapshot['profile'] {
  const record = strictRecord(value, ['approvalPolicy', 'bounds', 'model', 'providerName', 'reasoningEffort'], 'profile')
  const rawBounds = record['bounds']
  let bounds: DiorPhaseRunSnapshot['profile']['bounds']
  if (rawBounds !== undefined) {
    const boundRecord = strictRecord(rawBounds, ['maxTokens', 'maxTurns', 'timeoutMs'], 'profile.bounds')
    if (Object.keys(boundRecord).length === 0) throw new Error('profile.bounds is invalid')
    bounds = {
      ...boundRecord['maxTurns'] === undefined ? {} : { maxTurns: positive(boundRecord['maxTurns'], 'profile.bounds.maxTurns') },
      ...boundRecord['maxTokens'] === undefined ? {} : { maxTokens: positive(boundRecord['maxTokens'], 'profile.bounds.maxTokens') },
      ...boundRecord['timeoutMs'] === undefined ? {} : { timeoutMs: positive(boundRecord['timeoutMs'], 'profile.bounds.timeoutMs') },
    }
  }
  const approvalPolicy = record['approvalPolicy']
  if (approvalPolicy !== undefined && approvalPolicy !== 'manual' && approvalPolicy !== 'automatic' && approvalPolicy !== 'required' && approvalPolicy !== 'not-required') {
    throw new Error('profile.approvalPolicy is invalid')
  }
  return {
    providerName: text(record['providerName'], 'profile.providerName', 256),
    model: text(record['model'], 'profile.model', 256),
    reasoningEffort: text(record['reasoningEffort'], 'profile.reasoningEffort', 256),
    ...bounds === undefined ? {} : { bounds },
    ...approvalPolicy === undefined ? {} : { approvalPolicy },
  }
}

function snapshot(value: unknown): DiorPhaseRunSnapshot {
  const record = strictRecord(value, [
    'artifactRefs', 'attemptId', 'bounds', 'failure', 'id', 'kind', 'leaderRunId', 'nodeId', 'objective', 'objectiveText',
    'profile', 'result', 'revision', 'rootSessionId', 'status', 'stopReason', 'taskId', 'workflowRunId',
  ], 'run')
  const kind = record['kind']
  if (typeof kind !== 'string' || !nodeKinds().includes(kind as DiorNodeKind)) throw new Error('run.kind is invalid')
  const status = record['status']
  if (status !== 'running' && status !== 'completed' && status !== 'failed' && status !== 'cancelled') throw new Error('run.status is invalid')
  const rawArtifacts = record['artifactRefs']
  if (!Array.isArray(rawArtifacts) || rawArtifacts.length > 64) throw new Error('run.artifactRefs is invalid')
  const leaderRunId = record['leaderRunId']
  const workflowRunId = record['workflowRunId']
  const stopReason = record['stopReason']
  if (leaderRunId !== undefined) text(leaderRunId, 'run.leaderRunId', 256)
  if (workflowRunId !== undefined) text(workflowRunId, 'run.workflowRunId', 256)
  if (stopReason !== undefined) text(stopReason, 'run.stopReason', 64)
  const rawFailure = record['failure']
  let failure: DiorPhaseRunSnapshot['failure']
  if (rawFailure !== undefined) {
    const failureRecord = strictRecord(rawFailure, ['code', 'message'], 'run.failure')
    failure = { code: text(failureRecord['code'], 'run.failure.code', 64), message: text(failureRecord['message'], 'run.failure.message', 512) }
  }
  const result = record['result'] === undefined ? undefined : digest(record['result'], 'run.result')
  return {
    id: DiorPhaseRunId(text(record['id'], 'run.id', 256)),
    revision: positive(record['revision'], 'run.revision'),
    rootSessionId: SessionId(text(record['rootSessionId'], 'run.rootSessionId', 256)),
    nodeId: DiorNodeId(text(record['nodeId'], 'run.nodeId', 256)),
    kind: kind as DiorNodeKind,
    taskId: TeamTaskId(text(record['taskId'], 'run.taskId', 256)),
    attemptId: text(record['attemptId'], 'run.attemptId', 256),
    profile: profile(record['profile']),
    bounds: (() => {
      const bounds = strictRecord(record['bounds'], ['maxLeaderOutputBytes', 'maxWorkflowArgsBytes', 'maxWorkflowItems', 'maxWorkflowResultBytes', 'maxWorkflowScriptBytes', 'maxTotalAgents'], 'run.bounds')
      return {
        maxLeaderOutputBytes: positive(bounds['maxLeaderOutputBytes'], 'run.bounds.maxLeaderOutputBytes', 1_048_576),
        maxWorkflowScriptBytes: positive(bounds['maxWorkflowScriptBytes'], 'run.bounds.maxWorkflowScriptBytes', 1_048_576),
        maxWorkflowArgsBytes: positive(bounds['maxWorkflowArgsBytes'], 'run.bounds.maxWorkflowArgsBytes', 1_048_576),
        maxWorkflowResultBytes: positive(bounds['maxWorkflowResultBytes'], 'run.bounds.maxWorkflowResultBytes', 1_048_576),
        maxWorkflowItems: positive(bounds['maxWorkflowItems'], 'run.bounds.maxWorkflowItems', 4_096),
        maxTotalAgents: positive(bounds['maxTotalAgents'], 'run.bounds.maxTotalAgents', 1_000),
      }
    })(),
    objectiveText: text(record['objectiveText'], 'run.objectiveText', 16_384),
    objective: digest(record['objective'], 'run.objective'),
    artifactRefs: rawArtifacts.map((item, index) => artifact(item, index)),
    status,
    ...leaderRunId === undefined ? {} : { leaderRunId: SessionId(leaderRunId as string) },
    ...workflowRunId === undefined ? {} : { workflowRunId: workflowRunId as string },
    ...stopReason === undefined ? {} : { stopReason: stopReason as string },
    ...result === undefined ? {} : { result },
    ...failure === undefined ? {} : { failure },
  }
}

function decodeChange(value: unknown): DiorPhaseRunChange {
  const record = strictRecord(value, ['kind', 'run', 'version'], 'node-run change')
  if (record['version'] !== 1 || record['kind'] !== 'start' && record['kind'] !== 'end' && record['kind'] !== 'failure') throw new Error('node-run change is invalid')
  return { version: 1, kind: record['kind'], run: snapshot(record['run']) }
}

/** Mutable accumulator retained only by the strict replay fold. */
export interface DiorPhaseRunFoldState {
  readonly rootSessionId: string
  readonly runs: Map<string, DiorPhaseRunSnapshot>
  readonly attemptKeys: Set<string>
}

/** Session event type owned by this package. */
export type DiorPhaseRunEvent = SessionEvent<'dior/node-run'>

/**
 * Construct an empty root-scoped fold state.
 * @param rootSessionId - root Session whose node-run events are accepted.
 * @returns mutable node-run fold accumulator.
 */
export function emptyDiorPhaseRunFoldState(rootSessionId: string): DiorPhaseRunFoldState {
  return { rootSessionId, runs: new Map(), attemptKeys: new Set() }
}

/**
 * Narrow a Session event to the node-run family.
 * @param event - arbitrary persisted Session event.
 * @returns true when the event is a Dior node-run event.
 */
export function isDiorPhaseRunEvent(event: SessionEvent): event is DiorPhaseRunEvent {
  return event.type === 'dior/node-run'
}

/**
 * Decode one strict persisted node-run event payload.
 * @param value - untrusted persisted node-run payload.
 * @returns validated node-run change.
 */
export function decodeDiorPhaseRunChange(value: unknown): DiorPhaseRunChange {
  try {
    return decodeChange(value)
  } catch (error: unknown) {
    throw new Error('persisted Dior node-run payload is invalid', { cause: error })
  }
}

/** Reject foreign roots before strict decoding so a projection cannot inherit another Session. */
function belongsToRoot(value: unknown, rootSessionId: string): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return true
  const run = (value as Record<string, unknown>)['run']
  if (typeof run !== 'object' || run === null || Array.isArray(run)) return true
  const root = (run as Record<string, unknown>)['rootSessionId']
  return typeof root !== 'string' || root === rootSessionId
}

/** Compare all immutable request facts between two snapshots. */
function sameImmutableFacts(left: DiorPhaseRunSnapshot, right: DiorPhaseRunSnapshot): boolean {
  return left.id === right.id
    && left.rootSessionId === right.rootSessionId
    && left.nodeId === right.nodeId
    && left.kind === right.kind
    && left.taskId === right.taskId
    && left.attemptId === right.attemptId
    && left.objectiveText === right.objectiveText
    && JSON.stringify(left.profile) === JSON.stringify(right.profile)
    && JSON.stringify(left.bounds) === JSON.stringify(right.bounds)
    && JSON.stringify(left.objective) === JSON.stringify(right.objective)
    && JSON.stringify(left.artifactRefs) === JSON.stringify(right.artifactRefs)
}

/** Validate a terminal transition without mutating the preceding fold state. */
function validateProgression(previous: DiorPhaseRunSnapshot, next: DiorPhaseRunSnapshot, kind: DiorPhaseRunChange['kind']): void {
  if (!sameImmutableFacts(previous, next)) throw new Error('Dior node-run immutable facts changed')
  if (next.revision !== previous.revision + 1) throw new Error('Dior node-run revision is not contiguous')
  if (previous.status !== 'running') {
    if (kind === 'failure' && next.status === 'failed' && next.failure?.code === 'durability-unavailable') return
    throw new Error('Dior node-run is already terminal')
  }
  if (kind === 'start' || next.status === 'running') throw new Error('Dior node-run start may only be recorded once')
  if (kind === 'failure' && next.status !== 'failed') throw new Error('node-run failure event requires failed status')
  if (kind === 'end' && next.status !== 'completed' && next.status !== 'cancelled') {
    throw new Error('node-run end event requires completed or cancelled status')
  }
}

/**
 * Validate and apply one committed event to a strict fold.
 * @param state - mutable node-run replay accumulator.
 * @param event - arbitrary persisted Session event.
 */
export function applyDiorPhaseRunEvent(state: DiorPhaseRunFoldState, event: SessionEvent): void {
  if (!isDiorPhaseRunEvent(event) || !belongsToRoot(event.data, state.rootSessionId)) return
  const change = decodeDiorPhaseRunChange(event.data)
  const run = change.run
  /* v8 ignore next -- belongsToRoot already rejects a foreign string root before this defensive guard. */
  if (run.rootSessionId !== state.rootSessionId) return
  const previous = state.runs.get(run.id)
  if (previous === undefined) {
    /* v8 ignore next -- the decoded root identity and start event are validated at the projection boundary. */
    if (change.kind !== 'start' || run.status !== 'running' || run.revision !== 1) {
      throw new Error('Dior node-run must begin with a running start event at revision one')
    }
    const attemptKey = `${run.rootSessionId}\u0000${run.nodeId}\u0000${run.taskId}\u0000${run.attemptId}`
    if (state.attemptKeys.has(attemptKey)) throw new Error('Dior node-run attempt tuple is duplicated')
    state.runs.set(run.id, structuredClone(run))
    state.attemptKeys.add(attemptKey)
    return
  }
  validateProgression(previous, run, change.kind)
  state.runs.set(run.id, structuredClone(run))
}

/**
 * Fold all current node attempts from one root Session log.
 * @param rootSessionId - root Session whose events are accepted.
 * @param events - ordered Session events to replay.
 * @returns detached node-run snapshots.
 */
export function foldDiorPhaseRuns(rootSessionId: string, events: readonly SessionEvent[]): readonly DiorPhaseRunSnapshot[] {
  const state = emptyDiorPhaseRunFoldState(rootSessionId)
  for (const event of events) applyDiorPhaseRunEvent(state, event)
  return [...state.runs.values()].map(run => structuredClone(run))
}

/**
 * Apply one event to a client-safe projection, ignoring malformed or foreign records.
 * @param state - prior browser-safe projection.
 * @param event - arbitrary persisted Session event.
 * @returns updated projection, or original state for malformed or foreign events.
 */
export function applyDiorPhaseRunProjection(state: DiorPhaseRunProjection, event: SessionEvent): DiorPhaseRunProjection {
  if (!isDiorPhaseRunEvent(event) || !belongsToRoot(event.data, state.rootSessionId)) return state
  try {
    const folded = emptyDiorPhaseRunFoldState(state.rootSessionId)
    for (const run of state.runs) {
      const prior = structuredClone(run)
      folded.runs.set(prior.id, prior)
      folded.attemptKeys.add(`${prior.rootSessionId}\u0000${prior.nodeId}\u0000${prior.taskId}\u0000${prior.attemptId}`)
    }
    applyDiorPhaseRunEvent(folded, event)
    return { rootSessionId: state.rootSessionId, runs: [...folded.runs.values()].map(run => structuredClone(run)) }
  } catch {
    return state
  }
}
