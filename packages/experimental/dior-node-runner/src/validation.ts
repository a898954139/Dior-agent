/** Validation and model-boundary helpers for one Dior node attempt. */

import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { WorkflowMeta, WorkflowPhase } from '@deepseek-ai/dsh-workflow'
import { DiorNodeId } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { DiorContractProvider, DiorNodeKind } from '@deepseek-ai/dsh-experimental-dior-contracts'
import { DiorNodeRunError } from './error.ts'
import { nodeKinds } from './contracts.ts'
import type { DiorNodeDuty } from './contracts.ts'
import { boundedJsonSnapshot, digestJson, utf8Size } from './json.ts'
import type {
  Config,
  DiorInputArtifactRef,
  DiorNodeRunRequest,
  DiorProviderProfileSnapshot,
  DiorResolvedNodeRunBounds,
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

/** Maximum characters accepted in one registered subagent provider name. */
const MAX_PROVIDER_NAME_LENGTH = 256

/** Config after direct-constructor validation. */
export type ResolvedConfig = {
  -readonly [Key in keyof typeof DEFAULT_LIMITS]: number
} & {
  /** Validated dispatch map, or undefined when the deployment supplies none. */
  readonly providerDispatch: ResolvedProviderDispatch | undefined
}

/**
 * Registered subagent provider names for one provider kind, keyed by the duty
 * the executing node's contract imposes.
 */
export type ResolvedProviderDispatchEntry = {
  readonly [Duty in DiorNodeDuty]?: string
}

/** Validated provider dispatch map, keyed by profile provider kind. */
export type ResolvedProviderDispatch = {
  readonly [Kind in DiorContractProvider]?: ResolvedProviderDispatchEntry
}

/** The closed provider vocabulary a node profile may name. */
const PROVIDER_KINDS: readonly DiorContractProvider[] = ['claude-code', 'codex', 'deepseek']

/** The closed duty vocabulary a node contract may impose. */
const DUTIES: readonly DiorNodeDuty[] = ['read-only', 'write']

/**
 * Validate the deployment's provider dispatch rules at load. Values are checked
 * here; which (kind, duty) pairs a run actually needs is unknowable at load, so
 * a missing pair fails at dispatch instead ({@link resolveDispatchProvider}).
 * @param value - unknown `providerDispatch` config field.
 * @returns the validated map, or undefined when no rule is supplied.
 */
export function resolveProviderDispatch(value: unknown): ResolvedProviderDispatch | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new DiorNodeRunError('Dior providerDispatch must be an array of rules', 'DIOR_PHASE_INVALID_CONFIG')
  // An empty list states no routing decision, so it means the same as an absent
  // one: the identity default applies rather than every dispatch failing
  // closed. schemastery defaults an omitted array field to `[]`, so this is
  // also how an unconfigured deployment arrives here.
  if (value.length === 0) return undefined
  const result: { [Kind in DiorContractProvider]?: { [Duty in DiorNodeDuty]?: string } } = {}
  for (const [index, rule] of value.entries()) {
    if (!isRecord(rule)) throw new DiorNodeRunError(`Dior providerDispatch[${index}] must be a record`, 'DIOR_PHASE_INVALID_CONFIG')
    if (Object.keys(rule).some(key => !['duty', 'kind', 'provider'].includes(key))) {
      throw new DiorNodeRunError(`Dior providerDispatch[${index}] contains an unknown field`, 'DIOR_PHASE_INVALID_CONFIG')
    }
    const kind = rule['kind']
    if (typeof kind !== 'string' || !PROVIDER_KINDS.includes(kind as DiorContractProvider)) {
      throw new DiorNodeRunError(`Dior providerDispatch[${index}].kind is not a known provider kind`, 'DIOR_PHASE_INVALID_CONFIG')
    }
    const duty = rule['duty']
    if (typeof duty !== 'string' || !DUTIES.includes(duty as DiorNodeDuty)) {
      throw new DiorNodeRunError(`Dior providerDispatch[${index}].duty is not a known node duty`, 'DIOR_PHASE_INVALID_CONFIG')
    }
    const provider = rule['provider']
    if (typeof provider !== 'string' || provider.trim().length === 0 || provider.trim() !== provider || provider.length > MAX_PROVIDER_NAME_LENGTH) {
      throw new DiorNodeRunError(
        `Dior providerDispatch[${index}].provider must be a non-empty normalized provider name`,
        'DIOR_PHASE_INVALID_CONFIG',
      )
    }
    const entry = result[kind as DiorContractProvider] ?? {}
    if (entry[duty as DiorNodeDuty] !== undefined) {
      throw new DiorNodeRunError(
        `Dior providerDispatch names ${kind} ${duty} more than once`,
        'DIOR_PHASE_INVALID_CONFIG',
      )
    }
    entry[duty as DiorNodeDuty] = provider
    result[kind as DiorContractProvider] = entry
  }
  return result
}

/**
 * Resolve the registered subagent provider name one node attempt dispatches to.
 *
 * Configured rules are authoritative and fail closed: a needed (kind, duty)
 * pair no rule names is an error, never a silent fall back to the kind name,
 * because a deployment that routes `codex` write to a write-capable provider
 * and lists no read-only rule must not run an audit under write permissions.
 *
 * With no rules configured — absent, or an empty list — the kind name IS the
 * provider name. That identity default keeps a deployment that registers its
 * providers under the kind vocabulary, and every direct-construction test,
 * working without restating the mapping.
 * @param dispatch - the validated deployment map, or undefined when unconfigured.
 * @param provider - the node profile's provider kind.
 * @param duty - the executing node kind's contract duty.
 * @returns the registered subagent provider name to start.
 */
export function resolveDispatchProvider(
  dispatch: ResolvedProviderDispatch | undefined,
  provider: DiorContractProvider,
  duty: DiorNodeDuty,
): string {
  if (dispatch === undefined) return provider
  const name = dispatch[provider]?.[duty]
  if (name === undefined) {
    throw new DiorNodeRunError(
      `Dior providerDispatch has no ${duty} provider for ${provider}`,
      'DIOR_PHASE_PROVIDER_UNMAPPED',
    )
  }
  return name
}

/** Validated detached request used by the asynchronous run owner. */
export interface ResolvedNodeRunRequest {
  readonly nodeId: DiorNodeId
  readonly kind: DiorNodeKind
  readonly taskId: string
  readonly attemptId: string
  readonly objective: string
  readonly instructions?: string
  readonly profile: DiorProviderProfileSnapshot
  readonly artifactRefs: readonly DiorInputArtifactRef[]
  readonly bounds: DiorResolvedNodeRunBounds
  /** Absolute working directory every child of this attempt is confined to, when the caller isolates one. */
  readonly worktreePath?: string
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
    throw new DiorNodeRunError(`${name} must be a positive safe integer within its format limit`, 'DIOR_PHASE_INVALID_BOUNDS')
  }
  return value as number
}

/** Normalize one bounded non-empty text field. */
function boundedText(value: unknown, name: string, maxLength: number, code: 'DIOR_PHASE_INVALID_INPUT' | 'DIOR_PHASE_INVALID_PROFILE' | 'DIOR_PHASE_OUTPUT_INVALID'): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DiorNodeRunError(`${name} must be a non-empty string`, code)
  }
  const normalized = value.trim()
  if (normalized.length > maxLength) {
    throw new DiorNodeRunError(`${name} exceeds its configured length`, code)
  }
  return normalized
}

/** Normalize a workflow script while enforcing the exact UTF-8 byte boundary. */
function boundedUtf8Text(value: unknown, name: string, maxBytes: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DiorNodeRunError(`${name} must be a non-empty string`, 'DIOR_PHASE_OUTPUT_INVALID')
  }
  const normalized = value.trim()
  if (utf8Size(normalized) > maxBytes) {
    throw new DiorNodeRunError(`${name} exceeds its configured byte limit`, 'DIOR_PHASE_OUTPUT_INVALID')
  }
  return normalized
}

/** Reject unknown keys from one strict object boundary. */
function strictKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    throw new DiorNodeRunError(`${label} contains an unknown field`, 'DIOR_PHASE_INVALID_INPUT')
  }
}

/**
 * Resolve service limits without retaining caller-owned configuration.
 * @param config - optional node-runner deployment config.
 * @returns validated service limits.
 */
export function resolveConfig(config: Config = {}): ResolvedConfig {
  if (!isRecord(config)) throw new DiorNodeRunError('Dior node runner config must be a record', 'DIOR_PHASE_INVALID_CONFIG')
  const keys = Object.keys(config)
  const allowed = [...Object.keys(DEFAULT_LIMITS), 'providerDispatch']
  if (keys.some(key => !allowed.includes(key))) {
    throw new DiorNodeRunError('Dior node runner config contains an unknown field', 'DIOR_PHASE_INVALID_CONFIG')
  }
  const result = {} as Record<keyof typeof DEFAULT_LIMITS, number>
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof typeof DEFAULT_LIMITS)[]) {
    const value = config[key] ?? DEFAULT_LIMITS[key]
    result[key] = positiveLimit(value, key, HARD_LIMITS[key])
  }
  return { ...result, providerDispatch: resolveProviderDispatch(config['providerDispatch']) }
}

/**
 * Validate the parent-owned profile snapshot while detaching every nested value.
 * @param value - unknown profile input.
 * @param config - resolved node-runner limits.
 * @returns normalized provider profile snapshot.
 */
export function resolveProfile(value: unknown, config: ResolvedConfig): DiorProviderProfileSnapshot {
  if (!isRecord(value)) throw new DiorNodeRunError('Dior node profile must be a record', 'DIOR_PHASE_INVALID_PROFILE')
  strictKeys(value, ['model', 'provider', 'reasoningEffort'], 'Dior node profile')
  const provider = value['provider']
  if (provider !== 'claude-code' && provider !== 'codex' && provider !== 'deepseek') {
    throw new DiorNodeRunError('Dior node profile provider is invalid', 'DIOR_PHASE_INVALID_PROFILE')
  }
  return {
    provider,
    model: boundedText(value['model'], 'model', config.maxTextLength, 'DIOR_PHASE_INVALID_PROFILE'),
    reasoningEffort: boundedText(value['reasoningEffort'], 'reasoningEffort', config.maxTextLength, 'DIOR_PHASE_INVALID_PROFILE'),
  }
}

/**
 * Resolve run bounds against deployment ceilings.
 * @param value - unknown per-run bounds input.
 * @param config - resolved node-runner limits.
 * @returns normalized node-run bounds.
 */
export function resolveBounds(value: unknown, config: ResolvedConfig): DiorResolvedNodeRunBounds {
  if (value !== undefined && !isRecord(value)) {
    throw new DiorNodeRunError('Dior node run bounds must be a record', 'DIOR_PHASE_INVALID_BOUNDS')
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
  const resolve = (key: keyof DiorResolvedNodeRunBounds): number => positiveLimit(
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
  if (!Array.isArray(value)) throw new DiorNodeRunError('Dior artifactRefs must be an array', 'DIOR_PHASE_INVALID_INPUT')
  if (value.length > config.maxArtifactRefs) throw new DiorNodeRunError('Dior artifactRefs exceed the configured item limit', 'DIOR_PHASE_INVALID_INPUT')
  return value.map((item, index) => {
    if (!isRecord(item)) throw new DiorNodeRunError(`Dior artifactRefs[${index}] must be a record`, 'DIOR_PHASE_INVALID_INPUT')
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
 * Validate the optional attempt worktree the node's children are confined to.
 * The path must be absolute because it becomes a child process working
 * directory; a relative one would be re-anchored to the harness launch
 * directory and silently escape the isolation the caller asked for. Existence
 * is checked by the subagent provider at its own start, the earliest point that
 * can distinguish a missing directory from a racing removal.
 * @param value - unknown `worktreePath` input.
 * @returns the absolute path when supplied, otherwise undefined.
 */
export function resolveWorktreePath(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim() !== value) {
    throw new DiorNodeRunError('Dior worktreePath must be a non-empty normalized string', 'DIOR_PHASE_INVALID_INPUT')
  }
  if (!isAbsolute(value)) {
    throw new DiorNodeRunError('Dior worktreePath must be an absolute path', 'DIOR_PHASE_INVALID_INPUT')
  }
  return value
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
    throw new DiorNodeRunError('Dior node signal must be an AbortSignal', 'DIOR_PHASE_INVALID_INPUT')
  }
  return value as AbortSignal
}

/**
 * Validate and detach a full node request before any append or provider call.
 * @param request - untrusted node run request.
 * @param config - resolved node-runner limits.
 * @returns detached node run request.
 */
export function resolveRequest(request: DiorNodeRunRequest, config: ResolvedConfig): ResolvedNodeRunRequest {
  if (!isRecord(request)) throw new DiorNodeRunError('Dior node run request must be a record', 'DIOR_PHASE_INVALID_INPUT')
  strictKeys(request, ['artifactRefs', 'attemptId', 'bounds', 'instructions', 'kind', 'nodeId', 'objective', 'profile', 'signal', 'taskId', 'worktreePath'], 'Dior node run request')
  const kind: unknown = request['kind']
  if (typeof kind !== 'string' || !nodeKinds().includes(kind as DiorNodeKind)) {
    throw new DiorNodeRunError('Dior node kind is invalid', 'DIOR_PHASE_INVALID_INPUT')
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
  const worktreePath = resolveWorktreePath(request['worktreePath'])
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
    ...worktreePath === undefined ? {} : { worktreePath },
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
      throw new DiorNodeRunError('Dior leader output exceeds its configured byte limit', 'DIOR_PHASE_OUTPUT_INVALID')
    }
  }
  if (text.trim().length === 0) throw new DiorNodeRunError('Dior leader returned no text', 'DIOR_PHASE_OUTPUT_INVALID')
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
 * sets one could give a child a different provider, model, or effort than the
 * node's profile. Every child inherits the node's single route instead.
 */
export const FORBIDDEN_AGENT_OPTIONS: readonly string[] = ['provider', 'model', 'reasoningEffort']

/**
 * Reject a script whose source text names a route option in `agent()` option
 * position, so an obviously non-conforming leader output fails before a worker
 * is spawned.
 *
 * This is a fast-path courtesy, NOT the route guarantee. The script runs
 * verbatim inside the worker's vm, where a key built at runtime — a computed
 * `{[expr]: …}`, a unicode escape, a spread — carries no matching source text
 * and passes this check. The guarantee is the `childRouteLocked` start request
 * the run is published with: the worker rejects a route option in the RESOLVED
 * `agent()` options object however its key was written.
 * @param script - generated workflow body.
 */
function assertNoRouteOverride(script: string): void {
  const stripped = script
    .replace(/\/\*[\s\S]*?\*\//gu, ' ')
    .replace(/\/\/[^\n]*/gu, ' ')
  for (const option of FORBIDDEN_AGENT_OPTIONS) {
    const named = new RegExp(`(?:^|[^\\p{ID_Continue}$])(?:${option}|['"\`]${option}['"\`])\\s*[:=]`, 'u')
    if (named.test(stripped)) {
      throw new DiorNodeRunError(
        `Dior workflow script sets the ${option} option; every child inherits the node profile`,
        'DIOR_PHASE_ROUTE_OVERRIDE',
      )
    }
  }
}

/** Validate a workflow meta phase object without evaluating model text. */
function workflowPhase(value: unknown, index: number, config: ResolvedConfig): WorkflowPhase {
  if (!isRecord(value)) throw new DiorNodeRunError(`workflow meta phases[${index}] must be a record`, 'DIOR_PHASE_OUTPUT_INVALID')
  const allowed = ['detail', 'model', 'provider', 'title']
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new DiorNodeRunError('workflow meta contains an unknown phase field', 'DIOR_PHASE_OUTPUT_INVALID')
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
export function parseDshWorkflow(text: string, bounds: DiorResolvedNodeRunBounds, config: ResolvedConfig): DshWorkflow {
  if (utf8Size(text) > bounds.maxLeaderOutputBytes) throw new DiorNodeRunError('Dior leader output exceeds its configured byte limit', 'DIOR_PHASE_OUTPUT_INVALID')
  const fenced = /^```(?:json)?\r?\n([\s\S]+)\r?\n```$/u.exec(text)
  const jsonText = fenced?.[1] ?? text
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText) as unknown
  } catch {
    throw new DiorNodeRunError('Dior leader output is not valid JSON', 'DIOR_PHASE_OUTPUT_INVALID')
  }
  let detached: unknown
  try {
    detached = boundedJsonSnapshot(parsed, bounds.maxLeaderOutputBytes, bounds.maxWorkflowItems, 'leader workflow')
  } catch {
    throw new DiorNodeRunError('Dior leader workflow JSON is cyclic, oversized, or not plain JSON', 'DIOR_PHASE_OUTPUT_INVALID')
  }
  if (!isRecord(detached)) throw new DiorNodeRunError('Dior leader workflow must be an object', 'DIOR_PHASE_OUTPUT_INVALID')
  const rootKeys = Object.keys(detached).sort()
  if (rootKeys.join(',') !== 'args,meta,script') throw new DiorNodeRunError('Dior leader workflow must contain exactly meta, script, and args', 'DIOR_PHASE_OUTPUT_INVALID')
  const rawMeta = detached['meta']
  if (!isRecord(rawMeta)) throw new DiorNodeRunError('Dior workflow meta must be an object', 'DIOR_PHASE_OUTPUT_INVALID')
  if (Object.keys(rawMeta).some(key => !['description', 'name', 'phases', 'whenToUse'].includes(key))) {
    throw new DiorNodeRunError('Dior workflow meta contains an unknown field', 'DIOR_PHASE_OUTPUT_INVALID')
  }
  const phasesValue = rawMeta['phases']
  const phases = phasesValue === undefined
    ? undefined
    : Array.isArray(phasesValue)
      ? phasesValue.map((phase, index) => workflowPhase(phase, index, config))
      : (() => { throw new DiorNodeRunError('Dior workflow meta phases must be an array', 'DIOR_PHASE_OUTPUT_INVALID') })()
  /* v8 ignore next -- the complete JSON item bound rejects before this defensive per-field check. */
  if (phases !== undefined && phases.length > bounds.maxWorkflowItems) throw new DiorNodeRunError('Dior workflow phases exceed the item limit', 'DIOR_PHASE_OUTPUT_INVALID')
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
    throw new DiorNodeRunError('Dior workflow args are cyclic, oversized, or not plain JSON', 'DIOR_PHASE_OUTPUT_INVALID')
  }
  return { meta, script, args }
}

/**
 * Bound one workflow result at the host boundary and detach caller aliases.
 * @param value - unknown workflow result.
 * @param bounds - per-run workflow result bounds.
 * @returns detached bounded workflow result.
 */
export function boundWorkflowResult(value: unknown, bounds: DiorResolvedNodeRunBounds): unknown {
  try {
    return boundedJsonSnapshot(value, bounds.maxWorkflowResultBytes, bounds.maxWorkflowItems, 'workflow result')
  } catch {
    throw new DiorNodeRunError('Dior workflow result is cyclic, oversized, or not plain JSON', 'DIOR_PHASE_OUTPUT_INVALID')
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
