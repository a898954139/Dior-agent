/** One-shot real-provider acceptance driver for the Dior-agent phase pipeline. */

import { execFile as execFileCallback } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import z from '@deepseek-ai/schemastery'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'

const execFile = promisify(execFileCallback)
const PHASES = ['plan', 'plan_audit', 'execute']
const PROOF_FILE = 'dior-live-proof.txt'
const PROOF_TEXT = 'Dior-agent live dispatch proof.\n'

export const name = 'dior-live-dispatch-driver'
export const inject = ['agentDefaultModel', 'agents', 'commands', 'diorController', 'sessions']

export const Config = z.object({
  gitPath: z.string().required(),
  objective: z.string().required(),
  outputPath: z.string().required(),
  workspacePath: z.string().required(),
})

export function apply(ctx, config) {
  const exit = ctx.get('appExit')
  if (exit === undefined) throw new Error('dior-live-dispatch-driver requires appExit')
  void run(ctx, config).then(
    () => exit(0),
    async (error) => {
      const view = ctx.get('agents')?.list()[0] === undefined
        ? undefined
        : ctx.diorController.view(ctx.get('agents').list()[0])
      await writeFile(config.outputPath, JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        view,
      }, undefined, 2) + '\n').catch(() => undefined)
      process.stderr.write(`dior-live-dispatch-driver: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      exit(1)
    },
  )
}

async function git(gitPath, cwd, args) {
  const { stdout } = await execFile(gitPath, args, { cwd })
  return stdout.trim()
}

async function verificationSpec(config) {
  const worktreePath = await realpath(process.cwd())
  const workspacePath = await realpath(config.workspacePath)
  const commonDir = await git(config.gitPath, worktreePath, ['rev-parse', '--git-common-dir'])
  const repoIdentity = await realpath(resolve(worktreePath, commonDir))
  const head = await git(config.gitPath, worktreePath, ['rev-parse', 'HEAD'])
  const branch = await git(config.gitPath, worktreePath, ['branch', '--show-current'])
  const content = await readFile(resolve(worktreePath, PROOF_FILE))
  const fileStat = await stat(resolve(worktreePath, PROOF_FILE))
  if (content.toString() !== PROOF_TEXT) throw new Error(`${PROOF_FILE} does not contain the required proof text`)
  return {
    workspacePath,
    worktreePath,
    expected: { repoIdentity, head, branch },
    artifacts: [{
      relativePath: PROOF_FILE,
      size: fileStat.size,
      sha256: createHash('sha256').update(content).digest('hex'),
    }],
  }
}

function phaseState(view, id) {
  const phase = view.phases.find(candidate => candidate.id === id)
  if (phase === undefined) throw new Error(`missing phase ${id}`)
  return phase
}

async function startAndApprove(ctx, agent, view, id) {
  const expectedRevision = view?.revision ?? 0
  process.stdout.write(`LIVE_PHASE_START ${id} revision=${expectedRevision}\n`)
  const settledView = await ctx.diorController.startPhase(agent, { phase: id, expectedRevision })
  const settled = phaseState(settledView, id)
  process.stdout.write(`LIVE_PHASE_SETTLED ${id} status=${settled.status} leader=${settled.leaderRunId ?? ''} workflow=${settled.workflowRunId ?? ''}\n`)
  if (settled.status !== 'awaiting_approval') return settledView
  const approved = await ctx.diorController.approvePhase(agent, {
    phase: id,
    expectedRevision: settledView.revision,
  })
  if (phaseState(approved, id).status !== 'completed') throw new Error(`${id} approval did not complete the phase`)
  process.stdout.write(`LIVE_PHASE_APPROVED ${id} revision=${approved.revision}\n`)
  return approved
}

async function run(ctx, config) {
  await ctx.get('loader')?.await()
  const agents = ctx.get('agents')
  const defaultModel = ctx.get('agentDefaultModel')
  const commands = ctx.get('commands')
  const sessions = ctx.get('sessions')
  if (agents === undefined || defaultModel === undefined || commands === undefined || sessions === undefined) {
    throw new Error('Dior live driver dependencies are unavailable')
  }

  const selection = defaultModel.currentSelection()
  const { agent } = await agents.create({
    sessionId: SessionId(`dior-live-${randomUUID()}`),
    meta: { cwd: process.cwd() },
    agentOptions: { provider: selection.provider, model: selection.model },
    setup: (agentCtx) => {
      installModelSelection(agentCtx, { current: selection, assembled: undefined })
    },
  })
  await agent.whenIdle()

  const command = await commands.execute(
    agent,
    `/create-task ${config.objective}`,
    [],
    new AbortController().signal,
  )
  if (command?.result.kind !== 'success') {
    throw new Error(`create-task failed: ${command?.result.text ?? 'command unavailable'}`)
  }
  process.stdout.write(`${command.result.text}\n`)

  let view = ctx.diorController.view(agent)
  for (const id of PHASES) {
    view = await startAndApprove(ctx, agent, view, id)
    if (phaseState(view, id).status !== 'completed') {
      throw new Error(`${id} did not reach its approval gate`)
    }
    if (id !== 'execute' && existsSync(resolve(process.cwd(), PROOF_FILE))) {
      throw new Error(`${id} wrote the Execute proof artifact before the Execute phase`)
    }
  }

  for (let cycle = 0; cycle < 3; cycle += 1) {
    view = await startAndApprove(ctx, agent, view, 'review')
    if (phaseState(view, 'review').status === 'completed') break
    const execute = phaseState(view, 'execute')
    if (phaseState(view, 'review').status !== 'pending'
      || execute.status !== 'pending'
      || execute.decision !== 'changes_requested') {
      throw new Error('review did not complete or request executable changes')
    }
    if (cycle === 2) throw new Error('Review did not pass after two correction cycles')
    process.stdout.write(`LIVE_REVIEW_CHANGES ${execute.summary ?? ''}\n`)
    view = await startAndApprove(ctx, agent, view, 'execute')
    if (phaseState(view, 'execute').status !== 'completed') throw new Error('corrective Execute did not complete')
  }
  if (phaseState(view, 'review').status !== 'completed') throw new Error('Review did not complete')

  const verification = await verificationSpec(config)
  view = await ctx.diorController.configureVerification(agent, {
    expectedRevision: view?.revision ?? 0,
    verification,
  })
  process.stdout.write(`LIVE_PHASE_START host_verify revision=${view.revision}\n`)
  view = await ctx.diorController.startPhase(agent, {
    phase: 'host_verify',
    expectedRevision: view.revision,
  })
  const hostVerify = phaseState(view, 'host_verify')
  process.stdout.write(`LIVE_PHASE_SETTLED host_verify status=${hostVerify.status}\n`)

  if (!view.phases.every(phase => phase.status === 'completed')) throw new Error('not every Dior phase completed')
  if (!view.goalCompleted || view.goalCurrent?.phase !== 'complete') throw new Error('Dior Goal did not complete')
  if (view.hostEvidence?.worktreePassed !== true
    || view.hostEvidence.artifactPassed !== true
    || view.hostEvidence.hostPassed !== true) {
    throw new Error('HostVerify evidence did not pass')
  }

  await sessions.flush(agent.session)
  const summary = {
    ok: true,
    runId: view.id,
    revision: view.revision,
    goalCompleted: view.goalCompleted,
    goalPhase: view.goalCurrent?.phase,
    hostEvidence: view.hostEvidence,
    profiles: view.profiles,
    phases: view.phases.map(phase => ({
      id: phase.id,
      status: phase.status,
      attempts: phase.attempts,
      decision: phase.decision,
      summary: phase.summary,
      phaseRunId: phase.phaseRunId,
      leaderRunId: phase.leaderRunId,
      workflowRunId: phase.workflowRunId,
    })),
    sessionCount: sessions.list().length,
    rootEventTypes: agent.session.events.map(event => event.type),
  }
  await writeFile(config.outputPath, JSON.stringify(summary, undefined, 2) + '\n')
  process.stdout.write(`LIVE_DISPATCH_COMPLETE ${view.id}\n`)
}
