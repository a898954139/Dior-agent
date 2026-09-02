/** Human-facing `/create-task` command for starting one Dior-agent run. */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { DiorError } from '@deepseek-ai/dsh-experimental-dior-agent'
import type { DiorStartRequest } from '@deepseek-ai/dsh-experimental-dior-agent'
import { DiorWorkflowId } from '@deepseek-ai/dsh-experimental-dior-workflow-catalog'
import type { PhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts/types'

export const name = 'command-dior-agent'
export const inject = ['commands', 'diorOrchestration', 'diorWorkflowCatalog']

const USAGE = 'Usage: /create-task <objective> [--repository <path>] --target-branch <branch> [--workflow <name>]'
const MAX_FLAG_VALUE_LENGTH = 1_024
const PROFILE_FIELDS = ['provider', 'model', 'reasoningEffort'] as const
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

/** Provider profile bound to one catalog profile id (`reasoning`, `critique`, `implementation`, `host`). */
const profileConfig = z.transform(
  z.object({
    provider: z.union(['claude-code', 'codex', 'deepseek']),
    model: z.string().min(1).required(),
    reasoningEffort: z.string().min(1).required(),
  }),
  value => rejectUnknownFields(value, [...PROFILE_FIELDS], 'catalog profile'),
)

/** Optional profile catalog overriding the selected workflow definition's own defaults. */
const profilesConfig = z.union([z.dict(profileConfig), z.never()])

/** Stable command errors for known Dior business rejection codes. */
const DIOR_ERROR_TEXT: Readonly<Record<string, string>> = {
  DIOR_AGENT_NOT_LIVE: 'Dior-agent cannot start because the target agent is not live.',
  DIOR_NOT_READY: 'Dior-agent is not ready because a required service is unavailable.',
  DIOR_INVALID_CONFIG: 'Dior-agent rejected its deployment configuration.',
  DIOR_INVALID_OBJECTIVE: 'Dior-agent rejected the objective.',
  DIOR_INVALID_GRAPH: 'Dior-agent rejected the generated workflow graph.',
  DIOR_INVALID_REPOSITORY: 'Dior-agent rejected the repository or target branch.',
  DIOR_ALREADY_EXISTS: 'Dior-agent already has a run for this agent.',
  DIOR_RESUME_REQUIRED: 'Dior-agent has an incomplete run; resume it before starting another.',
  DIOR_ABORTED: 'Dior-agent creation was cancelled.',
  DIOR_DURABILITY_UNAVAILABLE: 'Dior-agent cannot start because Session durability is unavailable.',
  DIOR_PROVISIONING_FAILED: 'Dior-agent could not provision the selected workflow.',
  DIOR_INVALID_EVENT: 'Dior-agent rejected its durable event stream.',
  DIOR_DISPOSED: 'Dior-agent is unavailable because its service is disposed.',
}

/** Optional deployment-bound profile catalog, keyed by catalog profile id. */
export interface Config {
  /** Profile catalog overriding the selected workflow definition's own defaults. */
  readonly profiles?: { readonly [profileId: string]: PhaseProfile }
}

/** Loader schema for the optional deployment-bound profile catalog. */
export const Config: z<Config> = z.transform(
  z.object({ profiles: profilesConfig }),
  value => rejectUnknownFields(value, [...CONFIG_FIELDS], 'command-dior-agent configuration'),
) as z<Config>

/** One parsed `/create-task` invocation before the catalog and orchestration service run. */
interface ParsedInvocation {
  readonly objective: string
  readonly repository: string | undefined
  readonly targetBranch: string
  readonly workflow: string | undefined
}

/** Recognized `/create-task` flags; `--target-branch` is mandatory, the rest are optional. */
const FLAGS = new Map<string, 'repository' | 'targetBranch' | 'workflow'>([
  ['--repository', 'repository'],
  ['--target-branch', 'targetBranch'],
  ['--workflow', 'workflow'],
])

/**
 * Split `/create-task`'s raw input into its objective text and `--repository`/
 * `--target-branch` flag values. Parsing is fail-closed: an unknown flag, a
 * flag missing its value, or a duplicate flag is rejected rather than
 * guessed at.
 * @param rawInput - the exact text following the command name.
 * @returns the objective and any supplied flag values, or an error message.
 */
function parseInvocationLine(rawInput: string): ParsedInvocation | string {
  const tokens = rawInput.split(/\s+/u).filter(token => token.length > 0)
  const objectiveWords: string[] = []
  const values = new Map<'repository' | 'targetBranch' | 'workflow', string>()
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as string
    const flag = FLAGS.get(token)
    if (flag === undefined) {
      objectiveWords.push(token)
      continue
    }
    const value = tokens[index + 1]
    if (value === undefined) return `${token} requires a value`
    if (value.length > MAX_FLAG_VALUE_LENGTH) return `${token} value exceeds ${MAX_FLAG_VALUE_LENGTH} characters`
    if (values.has(flag)) return `${token} was supplied more than once`
    values.set(flag, value)
    index += 1
  }
  const objective = objectiveWords.join(' ')
  if (objective.length === 0) return USAGE
  const targetBranch = values.get('targetBranch')
  if (targetBranch === undefined) {
    return '/create-task requires --target-branch <branch>: Dior-agent never defaults to main or master.'
  }
  return { objective, repository: values.get('repository'), targetBranch, workflow: values.get('workflow') }
}

/**
 * Resolve the repository an explicit `--repository` flag did not name. The
 * default is the calling agent's current session workspace, read explicitly
 * here rather than defaulted inside the orchestration service.
 * @param invocation - the command invocation whose agent owns the session.
 * @returns the explicit repository flag value, or the agent's session cwd.
 */
function resolveRepository(explicit: string | undefined, invocation: CommandInvocation): string | undefined {
  return explicit ?? invocation.agent.session.header.cwd
}

/** Execute one `/create-task` invocation: parse, select, materialize, and start. */
async function executeCreateTask(
  ctx: Context,
  profiles: { readonly [profileId: string]: PhaseProfile } | undefined,
  invocation: CommandInvocation,
  signal: AbortSignal,
): Promise<CommandResult> {
  const parsed = parseInvocationLine(invocation.rawInput)
  if (typeof parsed === 'string') return { kind: 'error', text: parsed }
  const repository = resolveRepository(parsed.repository, invocation)
  if (repository === undefined) {
    return {
      kind: 'error',
      text: '/create-task could not resolve a repository: pass --repository <path> or run it from a session with a workspace.',
    }
  }
  if (signal.aborted) {
    return { kind: 'error', text: 'Dior-agent task creation cancelled.' }
  }
  if (parsed.workflow !== undefined && !ctx.diorWorkflowCatalog.list().includes(DiorWorkflowId(parsed.workflow))) {
    return {
      kind: 'error',
      text: `/create-task does not know workflow "${parsed.workflow}". `
        + `Known workflows: ${ctx.diorWorkflowCatalog.list().join(', ')}.`,
    }
  }
  try {
    const selection = parsed.workflow === undefined
      ? ctx.diorWorkflowCatalog.select(parsed.objective)
      : {
        id: DiorWorkflowId(parsed.workflow),
        reason: `selected ${parsed.workflow}: chosen explicitly by --workflow`,
        ambiguous: false,
      }
    const graphSpec = ctx.diorWorkflowCatalog.materialize(
      selection.id,
      selection.reason,
      profiles === undefined ? undefined : structuredClone(profiles),
    )
    const request: DiorStartRequest & { readonly signal: AbortSignal } = {
      objective: parsed.objective,
      graphSpec,
      repository,
      targetBranch: parsed.targetBranch,
      signal,
    }
    const run = await ctx.diorOrchestration.start(invocation.agent, request)
    // Immediate execution (AC-006): a controller deployed with autoContinue
    // starts the first ready nodes as soon as the run exists; without a
    // controller (or with continuation disabled) the run stays dispatchable.
    const controller = ctx.get('diorController') as { continueRun?(agent: CommandInvocation['agent']): void } | undefined
    controller?.continueRun?.(invocation.agent)
    return {
      kind: 'success',
      text: `Dior-agent run ${run.id} created (workflow: ${selection.id}, reason: ${selection.reason}, `
        + `nodes: ${run.graphSpec.nodes.length}, status: ${run.status}).`,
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
  const profiles = config.profiles === undefined ? undefined : structuredClone(config.profiles)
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
      input: { hint: '<objective> [--repository <path>] --target-branch <branch> [--workflow <name>]' },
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
