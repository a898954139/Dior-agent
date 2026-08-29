import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import type { DiorControllerSnapshot } from '../src/types.ts'
import {
  applyDiorControllerEvent,
  applyDiorControllerProjection,
  decodeDiorControllerChange,
  emptyDiorControllerFoldState,
  foldDiorController,
} from '../src/fold.ts'

const profile = { providerName: 'provider', model: 'model', reasoningEffort: 'high', approvalPolicy: 'not-required' as const }
const phases = ['plan', 'plan_audit', 'execute', 'review', 'host_verify'] as const

function base(): DiorControllerSnapshot {
  return {
    id: 'run-1', revision: 1, rootSessionId: SessionId('root-1'), goalRef: { id: 'goal-1' as never, initialRevision: 1 },
    profiles: Object.fromEntries(phases.map(phase => [phase, profile])) as DiorControllerSnapshot['profiles'],
    phases: phases.map(phase => ({ id: phase, taskId: TeamTaskId(`task-${phase}`), profile, status: 'pending' as const, attempts: 0 })),
    goalCompleted: false,
  }
}

function event(seq: number, run: DiorControllerSnapshot, root = run.rootSessionId): SessionEvent {
  return { seq, type: 'dior/control', data: { version: 1, run: { ...run, rootSessionId: root } } } as unknown as SessionEvent
}

function next(run: DiorControllerSnapshot, update: Partial<DiorControllerSnapshot['phases'][number]>, phase = 'plan'): DiorControllerSnapshot {
  return { ...run, revision: run.revision + 1, phases: run.phases.map(item => item.id === phase ? { ...item, ...update } : item) }
}

describe('Dior controller fold', () => {
  it('replays the complete five-phase path and Goal revision progression', () => {
    let current = base()
    const events: SessionEvent[] = [event(0, current)]
    for (const phase of phases) {
      current = next(current, { status: 'running', attempts: 1, currentAttemptId: `attempt-${phase}` as never }, phase)
      events.push(event(events.length, current))
      current = next(current, { status: 'completed', decision: 'pass', summary: `${phase} summary`, outputArtifacts: [{ id: `${phase}-result`, digest: `digest-${phase}`, size: 1 }] }, phase)
      current = { ...current, phases: current.phases.map(item => item.id === phase ? { ...item, status: 'completed' as const, decision: 'pass' as const, summary: `${phase} summary`, outputArtifacts: [{ id: `${phase}-result`, digest: `digest-${phase}`, size: 1 }] } : item) }
      events.push(event(events.length, current))
    }
    current = { ...current, revision: current.revision + 1, goalCompleted: true }
    events.push(event(events.length, current))
    expect(foldDiorController(SessionId('root-1'), events)).toEqual(current)
  })

  it('isolates foreign roots in fold and projection while applying valid progression', () => {
    const first = base()
    const second = next(first, { status: 'running', attempts: 1, currentAttemptId: 'attempt' as never })
    const state = emptyDiorControllerFoldState(SessionId('root-1'))
    applyDiorControllerEvent(state, event(0, first))
    applyDiorControllerEvent(state, event(1, second, SessionId('other-root')))
    expect(state.run).toEqual(first)
    const projection = applyDiorControllerProjection({ rootSessionId: SessionId('root-1'), run: first }, event(1, second, SessionId('other-root')))
    expect(projection.run).toEqual(first)
    const progressed = applyDiorControllerProjection(projection, event(1, second))
    expect(progressed.run).toEqual(second)
  })

  it('fails closed on malformed events, stale revisions, and mutable references', () => {
    const run = base()
    const malformed = [
      null,
      { version: 2, run },
      { version: 1, run: { ...run, unknown: true } },
      { version: 1, run: { ...run, phases: [] } },
      { version: 1, run: { ...run, profiles: { ...run.profiles, plan: { ...profile, unknown: true } } } },
      { version: 1, run: { ...run, profiles: { ...run.profiles, plan: { ...profile, bounds: null } } } },
      { version: 1, run: { ...run, profiles: { ...run.profiles, plan: { ...profile, bounds: {} } } } },
    ]
    for (const value of malformed) expect(() => decodeDiorControllerChange(value)).toThrow()
    const state = emptyDiorControllerFoldState(SessionId('root-1'))
    applyDiorControllerEvent(state, event(0, run))
    expect(() => { applyDiorControllerEvent(state, event(1, { ...run, revision: 3 })) }).toThrow()
    expect(() => { applyDiorControllerEvent(state, event(1, { ...run, revision: 2 })) }).toThrow()
    const foreign = { ...run, revision: 2, id: 'other-run' }
    expect(() => { applyDiorControllerEvent(state, event(1, foreign)) }).toThrow()
    const changedProfile = { ...run, revision: 2, phases: run.phases.map((phase, index) => index === 0 ? { ...phase, status: 'running' as const, profile: { ...profile, model: 'new-model' } } : phase) }
    expect(() => { applyDiorControllerEvent(state, event(1, changedProfile)) }).toThrow()
  })

  it('keeps a projection unchanged when a malformed progression arrives', () => {
    const run = base()
    const invalid = { ...run, revision: 2, phases: run.phases.map((phase, index) => index === 0 ? { ...phase, taskId: TeamTaskId('foreign-task') } : phase) }
    const projection = applyDiorControllerProjection({ rootSessionId: run.rootSessionId, run }, event(1, invalid))
    expect(projection.run).toEqual(run)
  })

  it('folds optional evidence, trace handoff, and output metadata', () => {
    const first = base()
    const enriched = {
      ...first,
      revision: 2,
      hostEvidence: { worktreePassed: true, artifactPassed: false, hostPassed: false, failureCodes: ['artifact-missing'] },
      pendingIntent: { operation: 'goal-pause' as const, goalRevision: 1 },
      phases: first.phases.map((phase, index) => index === 0
        ? {
          ...phase,
          summary: 'plan',
          phaseRunId: 'run-0',
          leaderRunId: 'leader-0',
          workflowRunId: 'workflow-0',
          outputArtifacts: [{ id: 'artifact', digest: 'digest', size: 1 }],
        }
        : index === 1
          ? {
            ...phase,
            profile: { ...profile, bounds: { maxTurns: 1, maxTokens: 2, timeoutMs: 3 } },
            status: 'running' as const,
            attempts: 1,
            currentAttemptId: 'attempt-1' as never,
            phaseRunId: 'run-1',
            leaderRunId: 'leader-1',
            workflowRunId: 'workflow-1',
            memoryEventSeq: 1,
            decision: 'pass' as const,
            summary: 'handoff',
            outputArtifacts: [{ id: 'artifact', digest: 'digest', size: 1 }],
            handoff: { sourcePhase: 'plan' as const, summary: 'plan', artifacts: [{ id: 'artifact', digest: 'digest', size: 1 }], phaseRunId: 'run-0', leaderRunId: 'leader-0', workflowRunId: 'workflow-0' },
          }
          : phase),
    }
    const decoded = decodeDiorControllerChange({ version: 1, run: enriched })
    expect(decoded.run.hostEvidence?.failureCodes).toEqual(['artifact-missing'])
    expect(decoded.run.phases[1]?.handoff?.workflowRunId).toBe('workflow-0')
    expect(decoded.run.pendingIntent?.operation).toBe('goal-pause')
  })

  it('rejects the first controller event when it does not start at revision one', () => {
    const state = emptyDiorControllerFoldState(SessionId('root-1'))
    const run = { ...base(), revision: 2 }
    expect(() => { applyDiorControllerEvent(state, event(0, run)) }).toThrow(expect.objectContaining({ code: 'DIOR_CONTROLLER_INVALID_EVENT' }))
    expect(state.run).toBeUndefined()
  })

  it('rejects a progression that reopens a completed Goal or drops a phase entirely', () => {
    const completedGoal = { ...base(), goalCompleted: true }
    const state = emptyDiorControllerFoldState(SessionId('root-1'))
    applyDiorControllerEvent(state, event(0, completedGoal))
    const reopened = { ...completedGoal, revision: 2, goalCompleted: false }
    expect(() => { applyDiorControllerEvent(state, event(1, reopened)) }).toThrow(expect.objectContaining({ code: 'DIOR_CONTROLLER_INVALID_EVENT' }))

    const droppedPhase = emptyDiorControllerFoldState(SessionId('root-1'))
    const run = base()
    applyDiorControllerEvent(droppedPhase, event(0, run))
    const truncated = { ...run, revision: 2, phases: run.phases.slice(0, 4) }
    expect(() => { applyDiorControllerEvent(droppedPhase, event(1, truncated)) }).toThrow(expect.objectContaining({ code: 'DIOR_CONTROLLER_INVALID_EVENT' }))
  })

  it('rejects every impossible phase status transition and no-op progression', () => {
    const state = emptyDiorControllerFoldState(SessionId('root-1'))
    const run = base()
    applyDiorControllerEvent(state, event(0, run))
    // pending -> completed is not a legal direct transition.
    const skipped = next(run, { status: 'completed' })
    expect(() => { applyDiorControllerEvent(state, event(1, skipped)) }).toThrow(expect.objectContaining({ code: 'DIOR_CONTROLLER_INVALID_EVENT' }))
    // A revision bump that changes nothing else does not advance state.
    const noop = { ...run, revision: run.revision + 1 }
    expect(() => { applyDiorControllerEvent(state, event(1, noop)) }).toThrow(expect.objectContaining({ code: 'DIOR_CONTROLLER_INVALID_EVENT' }))
  })

  it('permits every legal phase transition edge, including awaiting_approval to changes_requested', () => {
    const state = emptyDiorControllerFoldState(SessionId('root-1'))
    let current = base()
    applyDiorControllerEvent(state, event(0, current))
    current = next(current, { status: 'running', attempts: 1 })
    applyDiorControllerEvent(state, event(1, current))
    current = next(current, { status: 'awaiting_approval', decision: 'pass' })
    applyDiorControllerEvent(state, event(2, current))
    current = next(current, { status: 'changes_requested', decision: 'changes_requested' })
    applyDiorControllerEvent(state, event(3, current))
    expect(state.run?.phases[0]?.status).toBe('changes_requested')
    current = next(current, { status: 'pending' })
    applyDiorControllerEvent(state, event(4, current))
    current = next(current, { status: 'blocked' })
    applyDiorControllerEvent(state, event(5, current))
    current = next(current, { status: 'running', attempts: 2 })
    applyDiorControllerEvent(state, event(6, current))
    current = next(current, { status: 'failed' })
    applyDiorControllerEvent(state, event(7, current))
    current = next(current, { status: 'pending' })
    applyDiorControllerEvent(state, event(8, current))
    expect(state.run?.phases[0]?.status).toBe('pending')
    current = next(current, { status: 'running', attempts: 3 })
    applyDiorControllerEvent(state, event(9, current))
    current = next(current, { status: 'completed', decision: 'pass' })
    applyDiorControllerEvent(state, event(10, current))
    // completed -> pending: a completed phase can be reopened for retry.
    current = next(current, { status: 'pending' })
    applyDiorControllerEvent(state, event(11, current))
    current = next(current, { status: 'running', attempts: 4 })
    applyDiorControllerEvent(state, event(12, current))
    current = next(current, { status: 'cancelled' })
    applyDiorControllerEvent(state, event(13, current))
    // cancelled -> running: a cancelled phase can be started again directly.
    current = next(current, { status: 'running', attempts: 5 })
    applyDiorControllerEvent(state, event(14, current))
    expect(state.run?.phases[0]?.status).toBe('running')
    // running -> pending: an in-flight attempt can be released back to pending directly.
    current = next(current, { status: 'pending' })
    applyDiorControllerEvent(state, event(15, current))
    expect(state.run?.phases[0]?.status).toBe('pending')
  })

  it('initializes a projection from a null run on the first controller event', () => {
    const run = base()
    const projection = applyDiorControllerProjection({ rootSessionId: run.rootSessionId, run: null }, event(0, run))
    expect(projection.run).toEqual(run)
  })

  it('leaves fold state untouched when applyDiorControllerEvent receives a non-controller event', () => {
    const state = emptyDiorControllerFoldState(SessionId('root-1'))
    const run = base()
    applyDiorControllerEvent(state, event(0, run))
    const other = { seq: 1, type: 'message', data: {} } as unknown as SessionEvent
    applyDiorControllerEvent(state, other)
    expect(state.run).toEqual(run)
  })

  it('returns undefined from foldDiorController when no event establishes a run', () => {
    expect(foldDiorController(SessionId('root-1'), [])).toBeUndefined()
    const foreign = event(0, base(), SessionId('other-root'))
    expect(foldDiorController(SessionId('root-1'), [foreign])).toBeUndefined()
  })

  it('keeps a projection run null when the first controller event never establishes state', () => {
    const run = base()
    const invalidFirst = event(0, { ...run, revision: 2 })
    const projection = applyDiorControllerProjection({ rootSessionId: run.rootSessionId, run: null }, invalidFirst)
    expect(projection.run).toBeNull()
  })

  it('keeps a projection run null when the first event belongs to a foreign root', () => {
    const run = base()
    const foreign = event(0, run, SessionId('other-root'))
    const projection = applyDiorControllerProjection({ rootSessionId: run.rootSessionId, run: null }, foreign)
    expect(projection.run).toBeNull()
  })

  it('ignores non-controller events in the projection path', () => {
    const run = base()
    const other = { seq: 0, type: 'message', data: {} } as unknown as SessionEvent
    const projection = applyDiorControllerProjection({ rootSessionId: run.rootSessionId, run: null }, other)
    expect(projection).toEqual({ rootSessionId: run.rootSessionId, run: null })
  })

  it('rejects every malformed text, numeric, and enum field across the decode surface', () => {
    const run = base()
    const cases: readonly unknown[] = [
      // text(): non-string, empty, untrimmed, over-length
      { version: 1, run: { ...run, id: 7 } },
      { version: 1, run: { ...run, id: '' } },
      { version: 1, run: { ...run, id: ' padded ' } },
      { version: 1, run: { ...run, id: 'x'.repeat(257) } },
      // positive(): not a safe integer, below minimum
      { version: 1, run: { ...run, revision: 1.5 } },
      { version: 1, run: { ...run, revision: 0 } },
      // nonnegative(): not a safe integer, below minimum
      { version: 1, run: { ...run, phases: run.phases.map((phase, index) => index === 0 ? { ...phase, attempts: -1 } : phase) } },
      { version: 1, run: { ...run, phases: run.phases.map((phase, index) => index === 0 ? { ...phase, attempts: 1.5 } : phase) } },
      // profile.approvalPolicy invalid value
      { version: 1, run: { ...run, profiles: { ...run.profiles, plan: { ...profile, approvalPolicy: 'unknown' } } } },
      // verification.artifacts not an array / too long
      {
        version: 1,
        run: {
          ...run,
          verification: {
            workspacePath: '/workspace', worktreePath: '/workspace/tree',
            expected: { repoIdentity: 'repo', head: 'head', branch: null },
            artifacts: 'not-an-array',
          },
        },
      },
      // phase.id invalid
      { version: 1, run: { ...run, phases: run.phases.map((phase, index) => index === 0 ? { ...phase, id: 'unknown' } : phase) } },
      // phase.status invalid
      { version: 1, run: { ...run, phases: run.phases.map((phase, index) => index === 0 ? { ...phase, status: 'unknown' } : phase) } },
      // phase.decision invalid
      { version: 1, run: { ...run, phases: run.phases.map((phase, index) => index === 0 ? { ...phase, decision: 'unknown' } : phase) } },
      // phase.outputArtifacts not an array
      { version: 1, run: { ...run, phases: run.phases.map((phase, index) => index === 0 ? { ...phase, outputArtifacts: 'not-an-array' } : phase) } },
      // controller.hostEvidence.failureCodes not an array
      {
        version: 1,
        run: { ...run, hostEvidence: { worktreePassed: true, artifactPassed: true, hostPassed: true, failureCodes: 'not-an-array' } },
      },
      // controller.pendingIntent.operation invalid
      { version: 1, run: { ...run, pendingIntent: { operation: 'unknown' } } },
      // controller.pendingIntent.phase invalid
      { version: 1, run: { ...run, pendingIntent: { operation: 'claim', phase: 'unknown', taskId: 'task-plan', expectedRevision: 1 } } },
      // controller.pendingIntent task fields incomplete
      { version: 1, run: { ...run, pendingIntent: { operation: 'claim', phase: 'plan' } } },
      // controller.pendingIntent goal fields incomplete (phase present when it must be absent)
      { version: 1, run: { ...run, pendingIntent: { operation: 'goal-pause', goalRevision: 1, phase: 'plan' } } },
      // controller.pendingIntent goal fields incomplete (missing goalRevision)
      { version: 1, run: { ...run, pendingIntent: { operation: 'goal-pause' } } },
      // controller.phases wrong length
      { version: 1, run: { ...run, phases: run.phases.slice(0, 4) } },
      // controller.phases wrong order (same length, phases swapped)
      { version: 1, run: { ...run, phases: [run.phases[1]!, run.phases[0]!, ...run.phases.slice(2)] } },
      // controller.pendingIntent goal operation reopen with task fields also invalid
      { version: 1, run: { ...run, pendingIntent: { operation: 'reopen' } } },
      // controller task ids not unique
      {
        version: 1,
        run: { ...run, phases: run.phases.map((phase, index) => index === 1 ? { ...phase, taskId: run.phases[0]!.taskId } : phase) },
      },
    ]
    for (const value of cases) expect(() => decodeDiorControllerChange(value)).toThrow(expect.objectContaining({ code: 'DIOR_CONTROLLER_INVALID_EVENT' }))
  })

  it('decodes optional numeric bounds and every optional field individually', () => {
    const run = base()
    const partialBounds = {
      version: 1,
      run: {
        ...run,
        profiles: {
          ...run.profiles,
          plan: { model: 'model', providerName: 'provider', reasoningEffort: 'high', bounds: { maxTokens: 5 } },
        },
        verification: {
          workspacePath: '/workspace', worktreePath: '/workspace/tree',
          expected: { repoIdentity: 'repo', head: 'head', branch: null },
          artifacts: [{ relativePath: 'out.txt', sha256: 'sha', size: 1 }],
        },
        pendingIntent: { operation: 'complete', phase: 'plan', taskId: 'task-plan', expectedRevision: 1 },
      },
    }
    const decoded = decodeDiorControllerChange(partialBounds)
    expect(decoded.run.profiles.plan.bounds).toEqual({ maxTokens: 5 })
    expect(decoded.run.profiles.plan.approvalPolicy).toBeUndefined()
    expect(decoded.run.verification?.expected.branch).toBeNull()
    expect(decoded.run.verification?.artifacts).toEqual([{ relativePath: 'out.txt', sha256: 'sha', size: 1 }])
    expect(decoded.run.pendingIntent?.operation).toBe('complete')

    const goalIntent = { version: 1, run: { ...run, pendingIntent: { operation: 'goal-complete', goalRevision: 2 } } }
    const decodedGoal = decodeDiorControllerChange(goalIntent)
    expect(decodedGoal.run.pendingIntent).toEqual({ operation: 'goal-complete', goalRevision: 2 })

    const timeoutOnlyBounds = {
      version: 1,
      run: { ...run, profiles: { ...run.profiles, plan: { ...profile, bounds: { timeoutMs: 9 } } } },
    }
    expect(decodeDiorControllerChange(timeoutOnlyBounds).run.profiles.plan.bounds).toEqual({ timeoutMs: 9 })

    const namedBranch = {
      version: 1,
      run: {
        ...run,
        verification: {
          workspacePath: '/workspace', worktreePath: '/workspace/tree',
          expected: { repoIdentity: 'repo', head: 'head', branch: 'feature-branch' },
          artifacts: [],
        },
      },
    }
    expect(decodeDiorControllerChange(namedBranch).run.verification?.expected.branch).toBe('feature-branch')
  })

  it('rejects a handoff carrying an invalid source phase or a non-array artifact list', () => {
    const run = base()
    const badSourcePhase = {
      ...run,
      phases: run.phases.map((phase, index) => index === 1
        ? { ...phase, handoff: { sourcePhase: 'unknown', summary: 'x', artifacts: [] } }
        : phase),
    }
    expect(() => decodeDiorControllerChange({ version: 1, run: badSourcePhase })).toThrow(expect.objectContaining({ code: 'DIOR_CONTROLLER_INVALID_EVENT' }))
    const badArtifacts = {
      ...run,
      phases: run.phases.map((phase, index) => index === 1
        ? { ...phase, handoff: { sourcePhase: 'plan', summary: 'x', artifacts: 'not-an-array' } }
        : phase),
    }
    expect(() => decodeDiorControllerChange({ version: 1, run: badArtifacts })).toThrow(expect.objectContaining({ code: 'DIOR_CONTROLLER_INVALID_EVENT' }))
  })

  it('accepts a handoff matching the fallback summary when the predecessor has none recorded', () => {
    const run = base()
    const withHandoff = {
      ...run,
      phases: [
        run.phases[0]!,
        { ...run.phases[1]!, handoff: { sourcePhase: 'plan' as const, summary: 'No predecessor summary was recorded', artifacts: [] } },
        ...run.phases.slice(2),
      ],
    }
    const decoded = decodeDiorControllerChange({ version: 1, run: withHandoff })
    expect(decoded.run.phases[1]?.handoff?.summary).toBe('No predecessor summary was recorded')
  })

  it('rejects a handoff whose artifacts differ from the predecessor despite matching trace fields', () => {
    const run = base()
    const predecessor = { ...run.phases[0]!, summary: 'plan summary', outputArtifacts: [{ id: 'plan-result', digest: 'digest', size: 1 }] }
    const foreignArtifacts = {
      ...run,
      phases: [
        predecessor,
        { ...run.phases[1]!, handoff: { sourcePhase: 'plan' as const, summary: 'plan summary', artifacts: [{ id: 'different', digest: 'digest', size: 1 }] } },
        ...run.phases.slice(2),
      ],
    }
    expect(() => decodeDiorControllerChange({ version: 1, run: foreignArtifacts })).toThrow(expect.objectContaining({ code: 'DIOR_CONTROLLER_INVALID_EVENT' }))
  })

  it('decodes a handoff carrying its own trace ids independent of its predecessor phase', () => {
    const run = base()
    const predecessor = { ...run.phases[0]!, summary: 'plan summary', phaseRunId: 'p-run', leaderRunId: 'p-leader', workflowRunId: 'p-workflow', outputArtifacts: [{ id: 'a', digest: 'd', size: 1 }] }
    const withHandoff = {
      ...run,
      phases: [
        predecessor,
        { ...run.phases[1]!, handoff: { sourcePhase: 'plan' as const, summary: 'plan summary', phaseRunId: 'p-run', leaderRunId: 'p-leader', workflowRunId: 'p-workflow', artifacts: predecessor.outputArtifacts } },
        ...run.phases.slice(2),
      ],
    }
    const decoded = decodeDiorControllerChange({ version: 1, run: withHandoff })
    expect(decoded.run.phases[1]?.handoff?.workflowRunId).toBe('p-workflow')
  })

  it('rejects a handoff from a non-immediate phase or foreign artifact set', () => {
    const run = base()
    const invalid = {
      ...run,
      phases: run.phases.map((phase, index) => index === 1
        ? { ...phase, handoff: { sourcePhase: 'review' as const, summary: 'foreign', artifacts: [] } }
        : phase),
    }
    expect(() => decodeDiorControllerChange({ version: 1, run: invalid })).toThrow()
    const predecessor = {
      ...run.phases[0]!,
      summary: 'plan summary',
      phaseRunId: 'phase-run-plan',
      outputArtifacts: [{ id: 'plan-result', digest: 'digest', size: 1 }],
    }
    const traceMismatch = {
      ...run,
      phases: [
        predecessor,
        {
          ...run.phases[1]!,
          handoff: {
            sourcePhase: 'plan' as const,
            summary: 'different summary',
            phaseRunId: 'different-run',
            artifacts: predecessor.outputArtifacts,
          },
        },
        ...run.phases.slice(2),
      ],
    }
    expect(() => decodeDiorControllerChange({ version: 1, run: traceMismatch })).toThrow()
  })
})
