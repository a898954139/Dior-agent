/**
 * Headless CLI driver for the Dior-agent create-task e2e.
 *
 * No shipped bundle routes a slash command without a model turn: dsh-headless
 * always sends its task string through agent.followup() as a user message
 * (packages/bundle/headless/src/index.ts), and /create-task otherwise reaches
 * ctx.commands.execute() only through the Web session-controller Remote
 * (packages/api/session-controller/src/client/sessions/session.ts). This
 * fixture plugin is the real-CLI-subprocess substitute the workstream brief
 * asks for when no shipped headless path exists: it creates an Agent the same
 * way dsh-headless does, then calls ctx.commands.execute() directly so
 * /create-task provisions the Dior run without ever starting a turn.
 */

import { randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import { SessionId } from '@deepseek-ai/dsh-session'
import { installModelSelection } from '@deepseek-ai/dsh-agent'

export const name = 'dior-create-task-driver'
export const inject = ['agentDefaultModel', 'agents', 'commands', 'sessions']

export const Config = z.object({
  objective: z.string().required(),
  /** Repository the run is provisioned against; `/create-task` requires one. */
  repository: z.string().required(),
  /** Target branch the run's pull request would open against; mandatory. */
  targetBranch: z.string().required(),
})

export function apply(ctx, config) {
  const exit = ctx.get('appExit')
  if (exit === undefined) {
    throw new Error('dior-create-task-driver: the launcher must provide ctx.appExit before the tree mounts')
  }
  void run(ctx, config).then(
    () => exit(0),
    (error) => {
      process.stderr.write(`dior-create-task-driver: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      exit(1)
    },
  )
}

async function run(ctx, config) {
  await ctx.get('loader')?.await()
  const agents = ctx.get('agents')
  const defaultModel = ctx.get('agentDefaultModel')
  const commands = ctx.get('commands')
  const sessions = ctx.get('sessions')
  if (agents === undefined || defaultModel === undefined || commands === undefined || sessions === undefined) return

  const selection = defaultModel.currentSelection()
  const { agent } = await agents.create({
    sessionId: SessionId(`session-${randomUUID()}`),
    meta: { cwd: config.repository },
    agentOptions: { provider: selection.provider, model: selection.model },
    setup: (agentCtx) => {
      installModelSelection(agentCtx, { current: selection, assembled: undefined })
    },
  })
  await agent.whenIdle()

  // The target branch is mandatory: Dior-agent never defaults to main or
  // master, so the command line always carries it explicitly.
  const line = `/create-task ${config.objective} --repository ${config.repository} --target-branch ${config.targetBranch}`
  const execution = await commands.execute(agent, line, [], new AbortController().signal)
  if (execution === undefined) throw new Error('create-task command was not registered')
  if (execution.result.kind !== 'success') {
    throw new Error(`create-task command failed: ${execution.result.text ?? '(no text)'}`)
  }
  process.stdout.write(execution.result.text + '\n')

  await sessions.flush(agent.session)
}
