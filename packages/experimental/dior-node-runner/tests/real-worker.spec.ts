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

/** The leader body the default provider hands back for a run. */
const FAN_OUT_SCRIPT = "const values = await parallel([() => agent('first'), () => agent('second')]); return { values }"

class ScriptedProvider implements SubagentProvider {
  readonly name = 'claude-code'
  readonly capabilities: SubagentCapabilities = {
    agentOptions: true,
    outputSchema: false,
    depthLimit: false,
    toolFilter: false,
    persona: false, cwd: false,
  }
  readonly inheritsParentContext = false
  starts = 0

  constructor(private readonly script: string = FAN_OUT_SCRIPT) {}

  async start(_request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    this.starts += 1
    const output = this.starts === 1
      ? JSON.stringify({
        meta: { name: 'dynamic-phase', description: 'fan out phase work' },
        script: this.script,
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

async function mount(script?: string): Promise<{ readonly ctx: Context; readonly parent: ReturnType<AgentLoop['create']>; readonly provider: ScriptedProvider }> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(InvariantRegistry)
  await ctx.plugin(SessionInvariant)
  await ctx.plugin(AgentInvariant)
  await ctx.plugin(AgentLoopInvariant)
  await ctx.plugin(PhaseRunnerInvariant)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  const provider = script === undefined ? new ScriptedProvider() : new ScriptedProvider(script)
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

  it.each([
    ['a computed key', "return await agent('first', { ['mod' + 'el']: 'other-model' })"],
    ['a spread bag built with a computed key', "const o = { ['prov' + 'ider']: 'codex' }; return await agent('first', { ...o })"],
  ])('starts no child when the leader script reroutes one through %s', async (_label, script) => {
    // The script's source text names no route option, so the node runner's
    // lexical check passes it through; only the locked run stops it.
    const { ctx, parent, provider } = await mount(script)
    const handle = await ctx.diorNodeRunner.start(parent, request)
    const result = await handle.result

    expect(result.run.status).toBe('failed')
    expect(result.run.failure?.code).toBe('workflow-failed')
    // One start: the leader itself. The rerouted child never reached a provider.
    expect(provider.starts).toBe(1)
    await handle.dispose()
    await ctx.fiber.dispose()
  })

  it('rejects a literally-named route option at the lexical fast path, before any workflow runs', async () => {
    const { ctx, parent, provider } = await mount("return await agent('first', { model: 'other-model' })")
    const handle = await ctx.diorNodeRunner.start(parent, request)
    const result = await handle.result

    expect(result.run.status).toBe('failed')
    expect(result.run.failure?.code).toBe('route-override')
    expect(provider.starts).toBe(1)
    await handle.dispose()
    await ctx.fiber.dispose()
  })
})
