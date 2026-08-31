/**
 * Profile-named Codex one-shot subagent provider. Every accepted run starts a
 * fresh official package-local Codex wrapper with `app-server --stdio` in the
 * delegating Session's workspace and publishes only after an ephemeral thread exists.
 *
 * @module @deepseek-ai/dsh-subagent-codex
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { AgentOptions } from '@deepseek-ai/dsh-agent'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import {
  assertPositiveFinite,
  NO_START_CAPABILITIES,
  resolveChildCwd,
  type ResolvedSubagentStartRequest,
  type SubagentCapabilities,
  type SubagentProvider,
} from '@deepseek-ai/dsh-subagent'
import {
  CODEX_PERMISSION_MODES,
  DEFAULT_CODEX_PERMISSION_MODE,
  DEFAULT_DISPOSE_GRACE_MS,
  codexStartupFailure,
  startCodexRun,
  type CodexPermissionMode,
  type CodexRunSpec,
} from './run.ts'

export const name = 'subagent-codex'
export const inject = ['subagents', 'subprocess']

const DEFAULT_PROVIDER_NAME = 'codex'

/** Deployment-owned model, reasoning effort, permission, environment, and process-release settings. */
export interface Config {
  /** Provider name on `ctx.subagents` (default `codex`). */
  providerName?: string
  /** Native Codex model fixed for this instance; omitted to inherit Codex settings. */
  model?: string
  /** Native Codex reasoning effort fixed for this instance; omitted to inherit Codex settings. */
  reasoningEffort?: ReasoningEffortId
  /**
   * Explicit environment entries layered over the subprocess seam's
   * credential-scrubbed parent environment.
   */
  env?: Record<string, string>
  /** Native non-interactive permission mode fixed for this Provider instance. */
  permissionMode?: CodexPermissionMode
  /** Grace in milliseconds for app-server process-tree termination. */
  disposeGraceMs?: number
}

export const Config: z<Config> = z.object({
  providerName: z.string().min(1).default(DEFAULT_PROVIDER_NAME),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1) as z<ReturnType<typeof ReasoningEffortId>>,
  env: z.dict(z.string()).default({}),
  permissionMode: z.union([...CODEX_PERMISSION_MODES])
    .default(DEFAULT_CODEX_PERMISSION_MODE),
  disposeGraceMs: z.number().default(DEFAULT_DISPOSE_GRACE_MS),
})

type ResolvedConfig = Omit<Required<Config>, 'model' | 'reasoningEffort'>
  & Pick<Config, 'model' | 'reasoningEffort'>

/** Codex accepts only the route fields that its app-server wire can carry. */
const CODEX_SUPPORTED_AGENT_OPTIONS = Object.freeze(['model', 'reasoningEffort'] as const)

const CODEX_START_CAPABILITIES: SubagentCapabilities = Object.freeze({
  ...NO_START_CAPABILITIES,
  agentOptions: true,
  supportedAgentOptions: CODEX_SUPPORTED_AGENT_OPTIONS,
  // The app-server takes the thread's working directory per start, so a
  // per-request cwd is honoured exactly, not approximated.
  cwd: true,
})

/** Resolve request route overrides without silently dropping unsupported fields. */
function resolveAgentOptions(
  options: AgentOptions | undefined,
  config: ResolvedConfig,
): Pick<CodexRunSpec, 'model' | 'reasoningEffort'> {
  if (options === undefined) {
    return {
      ...config.model === undefined ? {} : { model: config.model },
      ...config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort },
    }
  }
  if (options.provider !== undefined) {
    throw new Error(
      'subagent-codex: provider overrides are unsupported; configure the provider instance instead',
    )
  }
  if (options.maxTokens !== undefined) {
    throw new Error(
      'subagent-codex: maxTokens overrides are unsupported; configure the provider instance instead',
    )
  }
  const unsupported = Object.keys(options).find(
    key => key !== 'model' && key !== 'reasoningEffort',
  )
  if (unsupported !== undefined) {
    throw new Error(
      `subagent-codex: agentOptions.${unsupported} is unsupported; only model and reasoningEffort are supported`,
    )
  }
  return {
    ...options.model === undefined
      ? config.model === undefined ? {} : { model: config.model }
      : { model: options.model },
    ...options.reasoningEffort === undefined
      ? config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }
      : { reasoningEffort: options.reasoningEffort },
  }
}

class CodexProvider implements SubagentProvider {
  readonly capabilities: SubagentCapabilities = CODEX_START_CAPABILITIES
  readonly inheritsParentContext = false

  constructor(
    readonly name: string,
    private readonly ctx: Context,
    private readonly config: ResolvedConfig,
  ) {}

  start(request: ResolvedSubagentStartRequest) {
    if (request.signal.aborted) {
      throw new Error('subagent-codex: request was aborted before app-server startup')
    }
    const options = resolveAgentOptions(request.agentOptions, this.config)
    const parentCwd = request.parent.session.header.cwd
    if (request.cwd === undefined && parentCwd === undefined) {
      throw new Error(
        'subagent-codex: no working directory for the child — delegate from a parent session that has one',
      )
    }
    let cwd: string
    try {
      cwd = resolveChildCwd(
        'subagent-codex',
        undefined,
        parentCwd,
        request.cwd,
      )
    } catch (error: unknown) {
      throw codexStartupFailure(error)
    }
    const spec: CodexRunSpec = {
      cwd,
      ...options,
      permissionMode: this.config.permissionMode,
      env: this.config.env,
      disposeGraceMs: this.config.disposeGraceMs,
      spawn: spawnSpec => this.ctx.subprocess.spawn(spawnSpec),
      onError: (error, stopReason) => {
        this.ctx.logger.warn(
          `subagent-codex "${this.name}": child run failed (${stopReason}): ${error.message}`,
        )
      },
    }
    return startCodexRun(request, spec)
  }
}

/**
 * Register one Profile-named Codex provider.
 * @param ctx - context carrying shared subagent and subprocess services.
 * @param config - registry name, optional model, permission mode, child environment, and disposal grace.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved: ResolvedConfig = {
    providerName: config.providerName ?? DEFAULT_PROVIDER_NAME,
    ...config.model === undefined ? {} : { model: config.model },
    ...config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort },
    env: config.env as Record<string, string>,
    permissionMode: config.permissionMode ?? DEFAULT_CODEX_PERMISSION_MODE,
    disposeGraceMs: config.disposeGraceMs as number,
  }
  assertPositiveFinite(
    'subagent-codex',
    'disposeGraceMs',
    resolved.disposeGraceMs,
  )
  if (resolved.disposeGraceMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `subagent-codex: disposeGraceMs must be no greater than ${MAX_TIMER_DELAY_MS}`,
    )
  }
  ctx.subagents.registerProvider(new CodexProvider(
    resolved.providerName,
    ctx,
    resolved,
  ))
}
