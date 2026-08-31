import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import * as SessionInvariant from '@deepseek-ai/dsh-session/invariant'
import * as AgentInvariant from '@deepseek-ai/dsh-agent/invariant'
import * as AgentLoopInvariant from '@deepseek-ai/dsh-agent-loop/invariant'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { ResolvedSubagentStartRequest, SubagentCapabilities, SubagentProvider, SubagentRun } from '@deepseek-ai/dsh-subagent'
import { SessionId as SessionIdentity } from '@deepseek-ai/dsh-session'
import WorkerThreadWorkflowEngine from '@deepseek-ai/dsh-workflow-worker-thread'
import * as PhaseRunnerInvariant from '../src/invariant.ts'
import PhaseRunner from '../src/index.ts'
import type { DiorNodeRunRequest } from '../src/types.ts'

class ScriptedProvider implements SubagentProvider {
  readonly name = 'claude-code'
  readonly capabilities: SubagentCapabilities = {
    agentOptions: true,
    outputSchema: false,
    depthLimit: false,
    toolFilter: false,
    persona: false,
  }
  readonly inheritsParentContext = false
  starts = 0

  async start(_request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    this.starts += 1
    const output = this.starts === 1
      ? JSON.stringify({
        meta: { name: 'dynamic-phase', description: 'fan out phase work' },
        script: "const values = await parallel([() => agent('first'), () => agent('second')]); return { values }",
        args: { marker: 'real-worker' },
      })
      : `child-${this.starts - 1}`
    return {
      id: SessionIdentity(`scripted-child-${this.starts}`),
      localAgent: undefined,
      result: Promise.resolve({ output: [{ type: 'text', text: output }], stopReason: 'completed' }),
      dispose: () => Promise.resolve(),
    }
  }
}

async function mount(): Promise<{ readonly ctx: Context; readonly parent: ReturnType<AgentLoop['create']>; readonly provider: ScriptedProvider }> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(InvariantRegistry)
  await ctx.plugin(SessionInvariant)
  await ctx.plugin(AgentInvariant)
  await ctx.plugin(AgentLoopInvariant)
  await ctx.plugin(PhaseRunnerInvariant)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  const provider = new ScriptedProvider()
  ctx.subagents.registerProvider(provider)
  await ctx.plugin(WorkerThreadWorkflowEngine, { provider: 'claude-code' })
  await ctx.plugin(PhaseRunner, { maxLeaderOutputBytes: 65_536 })
  ctx.on('session/flush', () => undefined)
  const parent = ctx.agentLoop.create(SessionId('phase-runner-real-parent'), { provider: 'claude-code', model: 'model-a' })
  return { ctx, parent, provider }
}

const request: DiorNodeRunRequest = {
  nodeId: 'node-execute' as never,
  kind: 'execute',
  taskId: 'real-task' as never,
  attemptId: 'real-attempt',
  objective: 'run dynamic worker workflow',
  profile: { provider: 'claude-code', model: 'model-a', reasoningEffort: 'high' },
  artifactRefs: [],
}

describe('Dior node runner with a real worker-thread WorkflowEngine', () => {
  it('runs a dynamically parallel workflow through the real worker and reloads the durable view', async () => {
    const { ctx, parent, provider } = await mount()
    const handle = await ctx.diorNodeRunner.start(parent, request)
    const result = await handle.result
    expect(result.run.status).toBe('completed')
    expect(result.value).toEqual({ values: ['child-1', 'child-2'] })
    expect(provider.starts).toBe(3)
    expect(ctx.diorNodeRunner.view(parent)[0]?.workflowRunId).toBe(String(result.run.workflowRunId))
    await handle.dispose()
    await ctx.fiber.dispose()
  })
})
