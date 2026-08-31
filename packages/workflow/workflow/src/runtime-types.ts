/**
 * Host-only workflow request and live-run handles. The browser-safe durable
 * vocabulary remains in `./types` so Client programs never import Agent or
 * host Cordis context declarations.
 *
 * @module @deepseek-ai/dsh-workflow
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {
  WorkflowMeta, WorkflowResult, WorkflowRunId,
} from './types.ts'

/**
 * What a caller asks for when starting a workflow run. `meta` and `args` are
 * plain JSON data by the seam contract. `parent` is required because every
 * `agent()` spawned by the script is attributed to that live Agent.
 */
export interface WorkflowStartRequest {
  /** The plain-JS script body (top-level await allowed; ends with `return <json-value>`). */
  script: string
  /** The workflow's identity block, as plain JSON data (shape-validated by the engine). */
  meta: WorkflowMeta
  /** Optional input exposed verbatim to the script as the `args` global. */
  args?: unknown
  /** Optional engine-wide child-provider override for this run. */
  subagentProvider?: string
  /** Optional model inherited by child calls that do not select one explicitly. */
  subagentModel?: string
  /** Optional reasoning effort inherited by child calls that do not select one explicitly. */
  subagentReasoningEffort?: ReasoningEffortId
  /**
   * Optional absolute working directory every child of this run is started in,
   * overriding the parent session's workspace cwd. A caller whose run is
   * confined to a directory it owns sets it; the chosen subagent provider must
   * advertise the `cwd` capability, or the first child start fails.
   */
  subagentCwd?: string
  /**
   * When true, the engine REJECTS any `provider`, `model`, or `reasoningEffort`
   * the script passes to `agent()`, failing that call and the run. A caller
   * whose route is an invariant of the run — every child on the one route the
   * request names — sets it so the guarantee holds against a computed or
   * spread option key, which no check over the script's source text can see.
   */
  childRouteLocked?: boolean
  /** Optional per-run total-child ceiling. */
  maxTotalAgents?: number
  /** The agent on whose behalf the run executes (parent of every child). */
  parent: Agent
  /** Cancels the run when aborted. */
  signal?: AbortSignal
}

/**
 * Holder-owned live workflow. `result` never rejects; consumers may cancel
 * and must call idempotent `dispose()` to await script and child quiescence.
 */
export interface WorkflowRun {
  readonly id: WorkflowRunId
  /** The validated meta block available before the script body runs. */
  readonly meta: WorkflowMeta
  readonly result: Promise<WorkflowResult>
  /** Cancel the run and its children. */
  cancel(reason?: string): void
  /** Cancel if needed and await bounded settlement and cleanup. */
  dispose(): Promise<void>
}
