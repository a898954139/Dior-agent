/** Human-facing `/create-task` command for starting one Dior-agent run. */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { DiorError, DIOR_PHASE_IDS } from '@deepseek-ai/dsh-experimental-dior-agent'
import type {
  DiorProviderProfileMap,
  DiorProviderProfileSnapshot,
  DiorStartRequest,
} from '@deepseek-ai/dsh-experimental-dior-agent'

export const name = 'command-dior-agent'
export const inject = ['commands', 'diorOrchestration']

const USAGE = 'Usage: /create-task <objective>'
const APPROVAL_POLICIES = ['manual', 'automatic', 'required', 'not-required'] as const
const BOUND_FIELDS = ['maxTurns', 'maxTokens', 'timeoutMs'] as const
const PROFILE_FIELDS = ['providerName', 'model', 'reasoningEffort', 'bounds', 'approvalPolicy'] as const
const CONFIG_FIELDS = ['profiles'] as const

/** Reject fields outside one explicitly owned configuration object. */
function rejectUnknownFields<T extends Record<string, unknown>>(
  value: T,
  allowed: readonly string[],
  label: string,
): T {
  const unknown = Object.keys(value).find(key => !allowed.includes(key))
  if (unknown !== undefined) throw new TypeError(`${label} contains an unknown field: ${unknown}`)
  return value
}

/** Bound values accepted by one Dior provider profile. */
const boundsConfig = z.transform(
  z.object({
    maxTurns: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
    maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
    timeoutMs: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  }),
  (value) => {
    rejectUnknownFields(value, [...BOUND_FIELDS], 'provider profile bounds')
    if (Object.keys(value).length === 0) {
      throw new TypeError('provider profile bounds must contain at least one limit')
    }
    return value
  },
)

/** Provider profile configured for one Dior phase. */
const profileConfig = z.transform(
  z.object({
    providerName: z.string().min(1).required(),
    model: z.string().min(1).required(),
    reasoningEffort: z.string().min(1).required(),
    bounds: z.union([boundsConfig, z.never()]),
    approvalPolicy: z.union([...APPROVAL_POLICIES]),
  }),
  value => rejectUnknownFields(value, [...PROFILE_FIELDS], 'provider profile'),
)

/** Explicit provider profiles required by the fixed five-phase Dior run. */
const profilesConfig = z.transform(
  z.object({
    plan: profileConfig.required(),
    plan_audit: profileConfig.required(),
    execute: profileConfig.required(),
    review: profileConfig.required(),
    host_verify: profileConfig.required(),
  }),
  value => rejectUnknownFields(value, [...DIOR_PHASE_IDS], 'Dior profiles'),
)

/** Stable command errors for known Dior business rejection codes. */
const DIOR_ERROR_TEXT: Readonly<Record<string, string>> = {
  DIOR_AGENT_NOT_LIVE: 'Dior-agent cannot start because the target agent is not live.',
  DIOR_NOT_READY: 'Dior-agent is not ready because a required service is unavailable.',
  DIOR_INVALID_CONFIG: 'Dior-agent rejected its deployment configuration.',
  DIOR_INVALID_OBJECTIVE: 'Dior-agent rejected the objective.',
  DIOR_INVALID_PROFILE: 'Dior-agent rejected one or more phase profiles.',
  DIOR_ALREADY_EXISTS: 'Dior-agent already has a run for this agent.',
  DIOR_RESUME_REQUIRED: 'Dior-agent has an incomplete run; resume it before starting another.',
  DIOR_ABORTED: 'Dior-agent creation was cancelled.',
  DIOR_DURABILITY_UNAVAILABLE: 'Dior-agent cannot start because Session durability is unavailable.',
  DIOR_PROVISIONING_FAILED: 'Dior-agent could not provision all five phases.',
  DIOR_INVALID_EVENT: 'Dior-agent rejected its durable event stream.',
  DIOR_DISPOSED: 'Dior-agent is unavailable because its service is disposed.',
}

/** Explicit provider profiles required by the fixed five-phase Dior run. */
export interface Config {
  /** One provider profile for each fixed Dior phase. */
  readonly profiles: DiorProviderProfileMap
}

/** Loader schema for the explicit five-phase provider profile map. */
export const Config: z<Config> = z.transform(
  z.object({ profiles: profilesConfig.required() }),
  value => rejectUnknownFields(value, [...CONFIG_FIELDS], 'command-dior-agent configuration'),
) as z<Config>

/** Detach configured profile objects before a command can hand them to a service. */
function resolveProfiles(config: Config): DiorProviderProfileMap {
  return Object.fromEntries(DIOR_PHASE_IDS.map((phase) => {
    const profile: DiorProviderProfileSnapshot = config.profiles[phase]
    return [phase, {
      ...profile,
      ...profile.bounds === undefined ? {} : { bounds: { ...profile.bounds } },
    }]
  })) as DiorProviderProfileMap
}

/** Execute one objective-only Dior start without opening a model turn. */
async function executeCreateTask(
  ctx: Context,
  profiles: DiorProviderProfileMap,
  invocation: CommandInvocation,
  signal: AbortSignal,
): Promise<CommandResult> {
  const objective = invocation.rawInput.trim()
  if (objective.length === 0) return { kind: 'error', text: USAGE }
  if (signal.aborted) {
    return { kind: 'error', text: 'Dior-agent task creation cancelled.' }
  }
  try {
    const request: DiorStartRequest & { readonly signal: AbortSignal } = {
      objective,
      profiles: structuredClone(profiles),
      signal,
    }
    const run = await ctx.diorOrchestration.start(invocation.agent, request)
    return {
      kind: 'success',
      text: `Dior-agent run ${run.id} created (status: ${run.status}).`,
    }
  } catch (error: unknown) {
    if (error instanceof DiorError) {
      return { kind: 'error', text: DIOR_ERROR_TEXT[error.code] ?? 'Dior-agent rejected the request.' }
    }
    throw error
  }
}

/** Register the global `/create-task` command for every composed command adapter. */
export function apply(ctx: Context, config: Config): void {
  const profiles = resolveProfiles(config)
  const lifetime = new AbortController()
  let accepting = true
  const active = new Set<Promise<CommandResult>>()
  const handler = (invocation: CommandInvocation): Promise<CommandResult> => {
    if (!accepting) {
      return Promise.resolve({
        kind: 'error',
        text: 'Dior-agent command is unavailable while unloading.',
      })
    }
    const signal = AbortSignal.any([invocation.signal, lifetime.signal])
    const operation = executeCreateTask(ctx, profiles, invocation, signal)
    active.add(operation)
    void operation.then(
      () => { active.delete(operation) },
      () => { active.delete(operation) },
    )
    return operation
  }

  ctx.effect(() => {
    const unregister = ctx.commands.register({
      name: 'create-task',
      description: 'Create a Dior-agent task',
      input: { hint: '<objective>' },
      recordInput: false,
      handler,
    })
    return async () => {
      accepting = false
      lifetime.abort(new Error('command-dior-agent is unloading'))
      await Promise.allSettled(active)
      unregister()
    }
  }, 'command-dior-agent lifecycle')
}
