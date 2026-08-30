/** Validation and model-boundary helpers for one Dior node attempt. */

import { randomUUID } from 'node:crypto'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { WorkflowMeta, WorkflowPhase } from '@deepseek-ai/dsh-workflow'
import { DiorNodeId } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { DiorNodeKind } from '@deepseek-ai/dsh-experimental-dior-contracts'
import { DiorPhaseRunError } from './error.ts'
import { nodeKinds } from './contracts.ts'
import { boundedJsonSnapshot, digestJson, utf8Size } from './json.ts'
import type {
  Config,
  DiorInputArtifactRef,
  DiorPhaseRunRequest,
  DiorProviderProfileSnapshot,
  DiorResolvedPhaseRunBounds,
} from './types.ts'

/** Deployment defaults; every retained or emitted value is below one of these caps. */
export const DEFAULT_LIMITS = {
  maxObjectiveLength: 16_384,
  maxTextLength: 256,
  maxArtifactRefs: 64,
  maxArtifactIdLength: 256,
  maxArtifactDigestLength: 256,
  maxFailureMessageLength: 512,
  maxLeaderOutputBytes: 65_536,
  maxWorkflowScriptBytes: 131_072,
  maxWorkflowArgsBytes: 131_072,
  maxWorkflowResultBytes: 131_072,
  maxWorkflowItems: 256,
  maxTotalAgents: 64,
  disposalTimeoutMs: 5_000,
} as const

/** Hard format ceilings keep direct constructors from accepting unbounded deployment limits. */
const HARD_LIMITS = {
  maxObjectiveLength: 16_384,
  maxTextLength: 256,
  maxArtifactRefs: 64,
  maxArtifactIdLength: 256,
  maxArtifactDigestLength: 256,
  maxFailureMessageLength: 512,
  maxLeaderOutputBytes: 1_048_576,
  maxWorkflowScriptBytes: 1_048_576,
  maxWorkflowArgsBytes: 1_048_576,
  maxWorkflowResultBytes: 1_048_576,
  maxWorkflowItems: 4_096,
  maxTotalAgents: 1_000,
  disposalTimeoutMs: 60_000,
} as const

/** Config after direct-constructor validation. */
export type ResolvedConfig = {
  -readonly [Key in keyof typeof DEFAULT_LIMITS]: number
}

/** Validated detached request used by the asynchronous run owner. */
export interface ResolvedPhaseRunRequest {
  readonly nodeId: DiorNodeId
  readonly kind: DiorNodeKind
  readonly taskId: string
  readonly attemptId: string
  readonly objective: string
  readonly instructions?: string
  readonly profile: DiorProviderProfileSnapshot
  readonly artifactRefs: readonly DiorInputArtifactRef[]
  readonly bounds: DiorResolvedPhaseRunBounds
  readonly signal?: AbortSignal
}

/**
 * Plain record guard at every untrusted boundary.
 * @param value - unknown value from a public boundary.
 * @returns true when value is a non-array object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Positive safe integer accepted for a deployment or run bound. */
function positiveLimit(value: unknown, name: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new DiorPhaseRunError(`${name} must be a positive safe integer within its format limit`, 'DIOR_PHASE_INVALID_BOUNDS')
  }
  return value as number
}

/** Normalize one bounded non-empty text field. */
function boundedText(value: unknown, name: string, maxLength: number, code: 'DIOR_PHASE_INVALID_INPUT' | 'DIOR_PHASE_INVALID_PROFILE' | 'DIOR_PHASE_OUTPUT_INVALID'): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DiorPhaseRunError(`${name} must be a non-empty string`, code)
  }
  const normalized = value.trim()
  if (normalized.length > maxLength) {
    throw new DiorPhaseRunError(`${name} exceeds its configured length`, code)
  }
  return normalized
}

/** Normalize a workflow script while enforcing the exact UTF-8 byte boundary. */
function boundedUtf8Text(value: unknown, name: string, maxBytes: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DiorPhaseRunError(`${name} must be a non-empty string`, 'DIOR_PHASE_OUTPUT_INVALID')
  }
  const normalized = value.trim()
  if (utf8Size(normalized) > maxBytes) {
    throw new DiorPhaseRunError(`${name} exceeds its configured byte limit`, 'DIOR_PHASE_OUTPUT_INVALID')
  }
  return normalized
}

/** Reject unknown keys from one strict object boundary. */
function strictKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    throw new DiorPhaseRunError(`${label} contains an unknown field`, 'DIOR_PHASE_INVALID_INPUT')
  }
}

/**
 * Resolve service limits without retaining caller-owned configuration.
 * @param config - optional node-runner deployment config.
 * @returns validated service limits.
 */
export function resolveConfig(config: Config = {}): ResolvedConfig {
  if (!isRecord(config)) throw new DiorPhaseRunError('Dior node runner config must be a record', 'DIOR_PHASE_INVALID_CONFIG')
  const keys = Object.keys(config)
  const allowed = Object.keys(DEFAULT_LIMITS)
  if (keys.some(key => !allowed.includes(key))) {
    throw new DiorPhaseRunError('Dior node runner config contains an unknown field', 'DIOR_PHASE_INVALID_CONFIG')
  }
  const result = {} as Record<keyof typeof DEFAULT_LIMITS, number>
  for (const key of allowed as (keyof typeof DEFAULT_LIMITS)[]) {
    const value = config[key] ?? DEFAULT_LIMITS[key]
    result[key] = positiveLimit(value, key, HARD_LIMITS[key])
  }
  return result
}

/**
 * Validate the parent-owned profile snapshot while detaching every nested value.
 * @param value - unknown profile input.
 * @param config - resolved node-runner limits.
 * @returns normalized provider profile snapshot.
 */
export function resolveProfile(value: unknown, config: ResolvedConfig): DiorProviderProfileSnapshot {
  if (!isRecord(value)) throw new DiorPhaseRunError('Dior node profile must be a record', 'DIOR_PHASE_INVALID_PROFILE')
  strictKeys(value, ['approvalPolicy', 'bounds', 'model', 'providerName', 'reasoningEffort'], 'Dior node profile')
  const approvalPolicy = value['approvalPolicy']
  if (approvalPolicy !== undefined
    && approvalPolicy !== 'manual'
    && approvalPolicy !== 'automatic'
    && approvalPolicy !== 'required'
    && approvalPolicy !== 'not-required') {
    throw new DiorPhaseRunError('Dior node profile approvalPolicy is invalid', 'DIOR_PHASE_INVALID_PROFILE')
  }
  const rawBounds = value['bounds']
  let bounds: DiorProviderProfileSnapshot['bounds']
  if (rawBounds !== undefined) {
    if (!isRecord(rawBounds)) throw new DiorPhaseRunError('Dior node profile bounds must be a record', 'DIOR_PHASE_INVALID_PROFILE')
    strictKeys(rawBounds, ['maxTurns', 'maxTokens', 'timeoutMs'], 'Dior node profile bounds')
    if (Object.keys(rawBounds).length === 0) throw new DiorPhaseRunError('Dior node profile bounds cannot be empty', 'DIOR_PHASE_INVALID_PROFILE')
    bounds = {
      ...rawBounds['maxTurns'] === undefined ? {} : { maxTurns: positiveLimit(rawBounds['maxTurns'], 'profile maxTurns', Number.MAX_SAFE_INTEGER) },
      ...rawBounds['maxTokens'] === undefined ? {} : { maxTokens: positiveLimit(rawBounds['maxTokens'], 'profile maxTokens', Number.MAX_SAFE_INTEGER) },
      ...rawBounds['timeoutMs'] === undefined ? {} : { timeoutMs: positiveLimit(rawBounds['timeoutMs'], 'profile timeoutMs', Number.MAX_SAFE_INTEGER) },
    }
  }
  return {
    providerName: boundedText(value['providerName'], 'providerName', config.maxTextLength, 'DIOR_PHASE_INVALID_PROFILE'),
    model: boundedText(value['model'], 'model', config.maxTextLength, 'DIOR_PHASE_INVALID_PROFILE'),
    reasoningEffort: boundedText(value['reasoningEffort'], 'reasoningEffort', config.maxTextLength, 'DIOR_PHASE_INVALID_PROFILE'),
    ...bounds === undefined ? {} : { bounds },
    ...approvalPolicy === undefined ? {} : { approvalPolicy },
  }
}

/**
 * Resolve run bounds against deployment ceilings.
 * @param value - unknown per-run bounds input.
 * @param config - resolved node-runner limits.
 * @returns normalized node-run bounds.
 */
export function resolveBounds(value: unknown, config: ResolvedConfig): DiorResolvedPhaseRunBounds {
  if (value !== undefined && !isRecord(value)) {
    throw new DiorPhaseRunError('Dior node run bounds must be a record', 'DIOR_PHASE_INVALID_BOUNDS')
  }
  const record = value
  if (record !== undefined) strictKeys(record, [
    'maxLeaderOutputBytes',
    'maxWorkflowScriptBytes',
    'maxWorkflowArgsBytes',
    'maxWorkflowResultBytes',
    'maxWorkflowItems',
    'maxTotalAgents',
  ], 'Dior node run bounds')
  const resolve = (key: keyof DiorResolvedPhaseRunBounds): number => positiveLimit(
    record?.[key] ?? config[key],
    key,
    config[key],
  )
  return {
    maxLeaderOutputBytes: resolve('maxLeaderOutputBytes'),
    maxWorkflowScriptBytes: resolve('maxWorkflowScriptBytes'),
    maxWorkflowArgsBytes: resolve('maxWorkflowArgsBytes'),
    maxWorkflowResultBytes: resolve('maxWorkflowResultBytes'),
    maxWorkflowItems: resolve('maxWorkflowItems'),
    maxTotalAgents: resolve('maxTotalAgents'),
  }
}

/**
 * Resolve input artifact refs as bounded detached metadata.
 * @param value - unknown artifact reference list.
 * @param config - resolved node-runner limits.
 * @returns normalized input artifact references.
 */
export function resolveArtifactRefs(value: unknown, config: ResolvedConfig): readonly DiorInputArtifactRef[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new DiorPhaseRunError('Dior artifactRefs must be an array', 'DIOR_PHASE_INVALID_INPUT')
  if (value.length > config.maxArtifactRefs) throw new DiorPhaseRunError('Dior artifactRefs exceed the configured item limit', 'DIOR_PHASE_INVALID_INPUT')
  return value.map((item, index) => {
    if (!isRecord(item)) throw new DiorPhaseRunError(`Dior artifactRefs[${index}] must be a record`, 'DIOR_PHASE_INVALID_INPUT')
    strictKeys(item, ['digest', 'id', 'size'], `Dior artifactRefs[${index}]`)
    const size = positiveLimit(item['size'], `Dior artifactRefs[${index}].size`, 1_073_741_824)
    return {
      id: boundedText(item['id'], `Dior artifactRefs[${index}].id`, config.maxArtifactIdLength, 'DIOR_PHASE_INVALID_INPUT'),
      digest: boundedText(item['digest'], `Dior artifactRefs[${index}].digest`, config.maxArtifactDigestLength, 'DIOR_PHASE_INVALID_INPUT'),
      size,
    }
  })
}

/**
 * Validate the optional AbortSignal shape at the operation boundary.
 * @param value - unknown signal input.
 * @returns AbortSignal when supplied, otherwise undefined.
 */
export function resolveSignal(value: unknown): AbortSignal | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null
    || typeof (value as { addEventListener?: unknown }).addEventListener !== 'function'
    || typeof (value as { removeEventListener?: unknown }).removeEventListener !== 'function') {
    throw new DiorPhaseRunError('Dior node signal must be an AbortSignal', 'DIOR_PHASE_INVALID_INPUT')
  }
  return value as AbortSignal
}

/**
 * Validate and detach a full node request before any append or provider call.
 * @param request - untrusted node run request.
 * @param config - resolved node-runner limits.
 * @returns detached node run request.
 */
export function resolveRequest(request: DiorPhaseRunRequest, config: ResolvedConfig): ResolvedPhaseRunRequest {
  if (!isRecord(request)) throw new DiorPhaseRunError('Dior node run request must be a record', 'DIOR_PHASE_INVALID_INPUT')
  strictKeys(request, ['artifactRefs', 'attemptId', 'bounds', 'instructions', 'kind', 'nodeId', 'objective', 'profile', 'signal', 'taskId'], 'Dior node run request')
  const kind: unknown = request['kind']
  if (typeof kind !== 'string' || !nodeKinds().includes(kind as DiorNodeKind)) {
    throw new DiorPhaseRunError('Dior node kind is invalid', 'DIOR_PHASE_INVALID_INPUT')
  }
  const nodeId = DiorNodeId(boundedText(request['nodeId'], 'Dior nodeId', 256, 'DIOR_PHASE_INVALID_INPUT'))
  const instructions = request['instructions'] === undefined
    ? undefined
    : boundedText(request['instructions'], 'Dior node instructions', config.maxObjectiveLength, 'DIOR_PHASE_INVALID_INPUT')
  const taskId = boundedText(request['taskId'], 'Dior taskId', 256, 'DIOR_PHASE_INVALID_INPUT')
  const attemptId = request['attemptId'] === undefined
    ? `attempt-${randomUUID()}`
    : boundedText(request['attemptId'], 'Dior attemptId', 256, 'DIOR_PHASE_INVALID_INPUT')
  const objective = boundedText(request['objective'], 'Dior objective', config.maxObjectiveLength, 'DIOR_PHASE_INVALID_INPUT')
  const profile = resolveProfile(request['profile'], config)
  const artifactRefs = resolveArtifactRefs(request['artifactRefs'], config)
  const bounds = resolveBounds(request['bounds'], config)
  const signal = resolveSignal(request['signal'])
  return {
    nodeId,
    kind: kind as DiorNodeKind,
    taskId,
    attemptId,
    objective,
    ...instructions === undefined ? {} : { instructions },
    profile: structuredClone(profile),
    artifactRefs: structuredClone(artifactRefs),
    bounds,
    ...signal === undefined ? {} : { signal },
  }
}

/**
 * Return one text-only leader output, rejecting a response over its byte cap.
 * @param output - leader content blocks.
 * @param maxBytes - maximum accumulated text bytes.
 * @returns concatenated leader text.
 */
export function leaderText(output: readonly ContentBlock[], maxBytes: number): string {
  let text = ''
  for (const block of output) {
    if (block.type !== 'text') continue
    text += block.text
    if (utf8Size(text) > maxBytes) {
      throw new DiorPhaseRunError('Dior leader output exceeds its configured byte limit', 'DIOR_PHASE_OUTPUT_INVALID')
    }
  }
  if (text.trim().length === 0) throw new DiorPhaseRunError('Dior leader returned no text', 'DIOR_PHASE_OUTPUT_INVALID')
  return text
}

/** Strict workflow data accepted from the leader. */
export interface DshWorkflow {
  readonly meta: WorkflowMeta
  readonly script: string
  readonly args: unknown
}

/**
 * Route options the generated script may never set. `agent()` accepts them
 * (`SUPPORTED_AGENT_OPTIONS` in dsh-workflow-worker-thread), so a script that
 * names one could give a child a different provider, model, or effort than the
 * node's profile. Every child inherits the node's single route instead.
 */
export const FORBIDDEN_AGENT_OPTIONS: readonly string[] = ['provider', 'model', 'reasoningEffort']

/**
 * Reject a script that names a route option in `agent()` option position.
 *
 * The script is untrusted source text evaluated later inside the worker, so
 * this is a lexical check over the whole body: any occurrence of a forbidden
 * key used as an object key or assigned property rejects the run. That refuses
 * some scripts that would not in fact override a route — the node's route is
 * an invariant, and a leader has no reason to write these names at all.
 * @param script - generated workflow body.
 */
function assertNoRouteOverride(script: string): void {
  const stripped = script
    .replace(/\/\*[\s\S]*?\*\//gu, ' ')
    .replace(/\/\/[^\n]*/gu, ' ')
  for (const option of FORBIDDEN_AGENT_OPTIONS) {
    const named = new RegExp(`(?:^|[^\\p{ID_Continue}$])(?:${option}|['"\`]${option}['"\`])\\s*[:=]`, 'u')
    if (named.test(stripped)) {
      throw new DiorPhaseRunError(
        `Dior workflow script sets the ${option} option; every child inherits the node profile`,
        'DIOR_PHASE_ROUTE_OVERRIDE',
      )
    }
  }
}

/** Validate a workflow meta phase object without evaluating model text. */
function workflowPhase(value: unknown, index: number, config: ResolvedConfig): WorkflowPhase {
  if (!isRecord(value)) throw new DiorPhaseRunError(`workflow meta phases[${index}] must be a record`, 'DIOR_PHASE_OUTPUT_INVALID')
  const allowed = ['detail', 'model', 'provider', 'title']
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new DiorPhaseRunError('workflow meta contains an unknown phase field', 'DIOR_PHASE_OUTPUT_INVALID')
  return {
    title: boundedText(value['title'], `workflow meta phases[${index}].title`, config.maxTextLength, 'DIOR_PHASE_OUTPUT_INVALID'),
    ...value['detail'] === undefined ? {} : { detail: boundedText(value['detail'], `workflow meta phases[${index}].detail`, config.maxTextLength, 'DIOR_PHASE_OUTPUT_INVALID') },
    ...value['provider'] === undefined ? {} : { provider: boundedText(value['provider'], `workflow meta phases[${index}].provider`, config.maxTextLength, 'DIOR_PHASE_OUTPUT_INVALID') },
    ...value['model'] === undefined ? {} : { model: boundedText(value['model'], `workflow meta phases[${index}].model`, config.maxTextLength, 'DIOR_PHASE_OUTPUT_INVALID') },
  }
}

/**
 * Parse one leader final text as a strict, bounded DSH workflow request.
 * @param text - leader-produced text.
 * @param bounds - per-run workflow bounds.
 * @param config - resolved node-runner limits.
 * @returns normalized workflow start payload.
 */
export function parseDshWorkflow(text: string, bounds: DiorResolvedPhaseRunBounds, config: ResolvedConfig): DshWorkflow {
  if (utf8Size(text) > bounds.maxLeaderOutputBytes) throw new DiorPhaseRunError('Dior leader output exceeds its configured byte limit', 'DIOR_PHASE_OUTPUT_INVALID')
  const fenced = /^```(?:json)?\r?\n([\s\S]+)\r?\n```$/u.exec(text)
  const jsonText = fenced?.[1] ?? text
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText) as unknown
  } catch {
    throw new DiorPhaseRunError('Dior leader output is not valid JSON', 'DIOR_PHASE_OUTPUT_INVALID')
  }
  let detached: unknown
  try {
    detached = boundedJsonSnapshot(parsed, bounds.maxLeaderOutputBytes, bounds.maxWorkflowItems, 'leader workflow')
  } catch {
    throw new DiorPhaseRunError('Dior leader workflow JSON is cyclic, oversized, or not plain JSON', 'DIOR_PHASE_OUTPUT_INVALID')
  }
  if (!isRecord(detached)) throw new DiorPhaseRunError('Dior leader workflow must be an object', 'DIOR_PHASE_OUTPUT_INVALID')
  const rootKeys = Object.keys(detached).sort()
  if (rootKeys.join(',') !== 'args,meta,script') throw new DiorPhaseRunError('Dior leader workflow must contain exactly meta, script, and args', 'DIOR_PHASE_OUTPUT_INVALID')
  const rawMeta = detached['meta']
  if (!isRecord(rawMeta)) throw new DiorPhaseRunError('Dior workflow meta must be an object', 'DIOR_PHASE_OUTPUT_INVALID')
  if (Object.keys(rawMeta).some(key => !['description', 'name', 'phases', 'whenToUse'].includes(key))) {
    throw new DiorPhaseRunError('Dior workflow meta contains an unknown field', 'DIOR_PHASE_OUTPUT_INVALID')
  }
  const phasesValue = rawMeta['phases']
  const phases = phasesValue === undefined
    ? undefined
    : Array.isArray(phasesValue)
      ? phasesValue.map((phase, index) => workflowPhase(phase, index, config))
      : (() => { throw new DiorPhaseRunError('Dior workflow meta phases must be an array', 'DIOR_PHASE_OUTPUT_INVALID') })()
  /* v8 ignore next -- the complete JSON item bound rejects before this defensive per-field check. */
  if (phases !== undefined && phases.length > bounds.maxWorkflowItems) throw new DiorPhaseRunError('Dior workflow phases exceed the item limit', 'DIOR_PHASE_OUTPUT_INVALID')
  const meta: WorkflowMeta = {
    name: boundedText(rawMeta['name'], 'workflow meta.name', config.maxTextLength, 'DIOR_PHASE_OUTPUT_INVALID'),
    description: boundedText(rawMeta['description'], 'workflow meta.description', config.maxTextLength, 'DIOR_PHASE_OUTPUT_INVALID'),
    ...rawMeta['whenToUse'] === undefined ? {} : { whenToUse: boundedText(rawMeta['whenToUse'], 'workflow meta.whenToUse', config.maxTextLength, 'DIOR_PHASE_OUTPUT_INVALID') },
    ...phases === undefined ? {} : { phases },
  }
  const script = boundedUtf8Text(detached['script'], 'workflow script', bounds.maxWorkflowScriptBytes)
  assertNoRouteOverride(script)
  let args: unknown
  try {
    args = boundedJsonSnapshot(detached['args'], bounds.maxWorkflowArgsBytes, bounds.maxWorkflowItems, 'workflow args')
    void digestJson(args)
  } catch {
    throw new DiorPhaseRunError('Dior workflow args are cyclic, oversized, or not plain JSON', 'DIOR_PHASE_OUTPUT_INVALID')
  }
  return { meta, script, args }
}

/**
 * Bound one workflow result at the host boundary and detach caller aliases.
 * @param value - unknown workflow result.
 * @param bounds - per-run workflow result bounds.
 * @returns detached bounded workflow result.
 */
export function boundWorkflowResult(value: unknown, bounds: DiorResolvedPhaseRunBounds): unknown {
  try {
    return boundedJsonSnapshot(value, bounds.maxWorkflowResultBytes, bounds.maxWorkflowItems, 'workflow result')
  } catch {
    throw new DiorPhaseRunError('Dior workflow result is cyclic, oversized, or not plain JSON', 'DIOR_PHASE_OUTPUT_INVALID')
  }
}

/**
 * Map arbitrary causes to a bounded durable failure.
 * @param error - unknown thrown cause.
 * @param fallback - failure category used for stable code and message.
 * @param maxLength - maximum retained failure message characters.
 * @returns durable failure facts.
 */
export function failureFor(error: unknown, fallback: 'leader' | 'workflow' | 'output' | 'route-override' | 'durability' | 'cancelled', maxLength: number): { readonly code: string; readonly message: string } {
  const code = fallback === 'leader'
    ? 'leader-failed'
    : fallback === 'workflow'
      ? 'workflow-failed'
      : fallback === 'output'
        ? 'output-invalid'
        : fallback === 'route-override'
          ? 'route-override'
          : fallback === 'durability'
            ? 'durability-unavailable'
            : 'cancelled'
  const message = fallback === 'cancelled'
    ? 'Dior node run was cancelled'
    : fallback === 'durability'
      ? 'Dior node Session durability is unavailable'
      : fallback === 'leader'
        ? 'Dior leader did not produce a valid workflow'
        : fallback === 'workflow'
          ? 'Dior workflow did not complete successfully'
          : fallback === 'route-override'
            ? 'Dior workflow script set a per-child provider, model, or reasoning effort'
            : 'Dior node output was invalid or exceeded its limits'
  void error
  return { code, message: message.slice(0, maxLength) }
}
