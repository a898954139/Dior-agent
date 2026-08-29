/** Strict replay fold and projection helpers for Dior run snapshots. */

import { z } from 'zod'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import { DiorRunId, DIOR_PHASE_IDS } from './types.ts'
import type {
  DiorGoalRef,
  DiorProjection,
  DiorRunChange,
  DiorRunSnapshot,
} from './types.ts'

const safeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const positiveInteger = safeInteger.min(1)
const normalizedText = z.string().min(1).refine(value => value.trim() === value)

const profileBoundsSchema = z.object({
  maxTurns: positiveInteger.optional(),
  maxTokens: positiveInteger.optional(),
  timeoutMs: positiveInteger.optional(),
}).strict().refine(value => Object.keys(value).length > 0, {
  message: 'Dior provider profile bounds must contain at least one limit',
})

const profileSchema = z.object({
  providerName: normalizedText,
  model: normalizedText,
  reasoningEffort: normalizedText,
  bounds: profileBoundsSchema.optional(),
  approvalPolicy: z.enum(['manual', 'automatic', 'required', 'not-required']).optional(),
}).strict()

const profilesSchema = z.object({
  plan: profileSchema,
  plan_audit: profileSchema,
  execute: profileSchema,
  review: profileSchema,
  host_verify: profileSchema,
}).strict()

const goalRefSchema = z.object({
  id: z.string().min(1),
  initialRevision: positiveInteger,
}).strict()

const phaseSchema = z.object({
  id: z.enum(DIOR_PHASE_IDS),
  taskId: z.string().min(1).transform(value => TeamTaskId(value)).optional(),
}).strict()

const failureSchema = z.object({
  code: z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u).max(64),
  message: normalizedText.max(512),
}).strict()

/** Strict schema for one persisted Dior run snapshot. */
export const diorRunSchema = z.object({
  id: z.string().min(1).transform(value => DiorRunId(value)),
  revision: positiveInteger,
  rootSessionId: z.string().min(1).transform(value => SessionId(value)),
  objective: normalizedText.max(16_384),
  idempotencyKey: normalizedText.max(256),
  status: z.enum(['provisioning', 'ready', 'failed', 'interrupted']),
  goal: goalRefSchema.transform(value => value as DiorGoalRef).optional(),
  phases: z.array(phaseSchema).length(DIOR_PHASE_IDS.length),
  profiles: profilesSchema,
  failure: failureSchema.optional(),
}).strict().superRefine((run, context) => {
  if ((run.status === 'failed' || run.status === 'interrupted') && run.failure === undefined) {
    context.addIssue({ code: 'custom', message: 'failed or interrupted Dior run requires failure' })
  }
  if ((run.status === 'provisioning' || run.status === 'ready') && run.failure !== undefined) {
    context.addIssue({ code: 'custom', message: 'active Dior run cannot carry failure' })
  }
  const ids = run.phases.map(phase => phase.id)
  if (ids.some((id, index) => id !== DIOR_PHASE_IDS[index])) {
    context.addIssue({ code: 'custom', message: 'Dior phases must use the fixed order' })
  }
  const taskIds = new Set<string>()
  let missingTask = false
  for (const phase of run.phases) {
    if (phase.taskId === undefined) {
      missingTask = true
      continue
    }
    if (missingTask) context.addIssue({ code: 'custom', message: 'Dior task references must form a prefix' })
    if (taskIds.has(phase.taskId)) context.addIssue({ code: 'custom', message: 'Dior task references must be unique' })
    taskIds.add(phase.taskId)
  }
  if (run.status === 'ready' && (run.goal === undefined || missingTask)) {
    context.addIssue({ code: 'custom', message: 'ready Dior run requires Goal and all five Team task references' })
  }
})

const changeSchema = z.object({
  version: z.literal(1),
  run: diorRunSchema,
}).strict()

/** Mutable accumulator kept private to the replay fold. */
export interface DiorFoldState {
  readonly rootSessionId: SessionId
  run: DiorRunSnapshot | undefined
}

/**
 * Construct an empty fold for one root Session.
 * @param rootSessionId - Session identity selecting applicable records.
 * @returns mutable state with no current run.
 */
export function emptyDiorFoldState(rootSessionId: SessionId): DiorFoldState {
  return { rootSessionId, run: undefined }
}

/** Session event types owned by Dior-agent. */
export type DiorEventType = 'dior/run'

/**
 * Narrow one event to the Dior-owned event type.
 * @param event - candidate Session event.
 * @returns whether the event belongs to Dior-agent.
 */
export function isDiorEvent(event: SessionEvent): event is SessionEvent<DiorEventType> {
  return event.type === 'dior/run'
}

/**
 * Parse one persisted Dior event payload and preserve schema failures as replay errors.
 * @param value - persisted event payload.
 * @returns validated whole-value run change.
 */
export function decodeDiorRunChange(value: unknown): DiorRunChange {
  try {
    return changeSchema.parse(value) as unknown as DiorRunChange
  } catch (error: unknown) {
    throw new Error('persisted Dior-agent run payload is invalid', { cause: error })
  }
}

/** Check whether a raw payload names a different root before strict decoding. */
function belongsToRoot(value: unknown, rootSessionId: SessionId): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return true
  const run = (value as Record<string, unknown>)['run']
  if (typeof run !== 'object' || run === null || Array.isArray(run)) return true
  const root = (run as Record<string, unknown>)['rootSessionId']
  return typeof root !== 'string' || root === rootSessionId
}

/** Compare immutable reference fields between two full run snapshots. */
function sameImmutablePrefix(left: DiorRunSnapshot, right: DiorRunSnapshot): boolean {
  return left.id === right.id
    && left.rootSessionId === right.rootSessionId
    && left.objective === right.objective
    && left.idempotencyKey === right.idempotencyKey
    && JSON.stringify(left.profiles) === JSON.stringify(right.profiles)
}

/** Ensure a new snapshot only adds missing immutable references. */
function validateProgression(previous: DiorRunSnapshot, next: DiorRunSnapshot): void {
  if (!sameImmutablePrefix(previous, next)) throw new Error('Dior run immutable fields changed')
  if (next.revision !== previous.revision + 1) throw new Error('Dior run revision is not contiguous')
  if (previous.goal !== undefined
    && (next.goal === undefined
      || next.goal.id !== previous.goal.id
      || next.goal.initialRevision !== previous.goal.initialRevision)) {
    throw new Error('Dior Goal reference changed')
  }
  for (const [index, prior] of previous.phases.entries()) {
    const current = next.phases[index]
    /* v8 ignore next -- both snapshots pass the fixed five-element schema before progression. */
    if (current === undefined || current.id !== prior.id) throw new Error('Dior phase references changed')
    if (prior.taskId !== undefined && current.taskId !== prior.taskId) {
      throw new Error(`Dior task reference for ${prior.id} changed`)
    }
  }
  if (next.status === 'provisioning' && previous.status === 'provisioning') return
  if (next.status === 'provisioning' && (previous.status === 'failed' || previous.status === 'interrupted')) return
  if (next.status === 'ready' && previous.status === 'provisioning') return
  if ((next.status === 'failed' || next.status === 'interrupted')
    && (previous.status === 'provisioning' || previous.status === 'failed' || previous.status === 'interrupted')) return
  if ((next.status === 'failed' || next.status === 'interrupted') && previous.status === 'ready') {
    if (next.failure?.code !== 'durability-unavailable' && next.failure?.code !== 'provisioning-failed') {
      throw new Error('ready Dior run may only transition to a durability failure')
    }
    return
  }
  if (previous.status === 'ready') throw new Error('ready Dior run cannot transition')
  throw new Error(`Dior run cannot transition from ${previous.status} to ${next.status}`)
}

/**
 * Validate and apply one Dior run event without mutating on rejection.
 * @param state - preceding Dior fold state.
 * @param event - next Session event.
 */
export function applyDiorEvent(state: DiorFoldState, event: SessionEvent): void {
  if (!isDiorEvent(event) || !belongsToRoot(event.data, state.rootSessionId)) return
  const change = decodeDiorRunChange(event.data)
  const next = change.run
  if (state.run === undefined) {
    /* v8 ignore next -- belongsToRoot rejects a foreign string root before this defensive identity check. */
    if (next.rootSessionId !== state.rootSessionId) return
    if (next.status !== 'provisioning') throw new Error('Dior run must begin in provisioning status')
    state.run = structuredClone(next)
    return
  }
  validateProgression(state.run, next)
  state.run = structuredClone(next)
}

/**
 * Fold the current Dior run from one contiguous Session event log.
 * @param rootSessionId - Session identity selecting applicable records.
 * @param events - Session events in sequence order.
 * @returns detached current run, or undefined before provisioning.
 */
export function foldDior(rootSessionId: SessionId, events: readonly SessionEvent[]): DiorRunSnapshot | undefined {
  const state = emptyDiorFoldState(rootSessionId)
  for (const event of events) applyDiorEvent(state, event)
  return state.run === undefined ? undefined : structuredClone(state.run)
}

/**
 * Apply one valid Dior event to a root-scoped projection state.
 * @param state - previous root-scoped projection value.
 * @param event - committed Session event.
 * @returns next projection value.
 */
export function applyDiorProjection(state: DiorProjection, event: SessionEvent): DiorProjection {
  if (!isDiorEvent(event)) return state
  try {
    const change = decodeDiorRunChange(event.data)
    if (change.run.rootSessionId !== state.rootSessionId) return state
    return { rootSessionId: state.rootSessionId, run: structuredClone(change.run) }
  } catch (_invalidProjectionEvent) {
    return state
  }
}
