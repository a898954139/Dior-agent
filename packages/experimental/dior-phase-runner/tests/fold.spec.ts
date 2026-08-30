import { describe, expect, it } from 'vitest'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import { DiorPhaseRunId } from '../src/runtime.ts'
import {
  applyDiorPhaseRunEvent,
  applyDiorPhaseRunProjection,
  decodeDiorPhaseRunChange,
  emptyDiorPhaseRunFoldState,
  foldDiorPhaseRuns,
} from '../src/fold.ts'
import type { DiorPhaseRunChange, DiorPhaseRunProjection, DiorPhaseRunSnapshot } from '../src/types.ts'

const PROFILE = { providerName: 'p', model: 'm', reasoningEffort: 'high' } as const
const BOUNDS = {
  maxLeaderOutputBytes: 100,
  maxWorkflowScriptBytes: 100,
  maxWorkflowArgsBytes: 100,
  maxWorkflowResultBytes: 100,
  maxWorkflowItems: 10,
  maxTotalAgents: 2,
} as const

function run(status: DiorPhaseRunSnapshot['status'] = 'running'): DiorPhaseRunSnapshot {
  return {
    id: DiorPhaseRunId('run-1'),
    revision: status === 'running' ? 1 : 2,
    rootSessionId: SessionId('root-1'),
    nodeId: 'node-1' as never,
    kind: 'plan',
    taskId: TeamTaskId('task-1'),
    attemptId: 'attempt-1',
    profile: PROFILE,
    bounds: BOUNDS,
    objectiveText: 'objective text',
    objective: { digest: 'sha256:objective', size: 9 },
    artifactRefs: [],
    status,
    ...(status === 'completed'
      ? { stopReason: 'completed', result: { digest: 'sha256:result', size: 2 } }
      : status === 'cancelled'
        ? { stopReason: 'cancelled' }
        : status === 'failed'
          ? { failure: { code: 'workflow-failed', message: 'workflow failed' } }
          : {}),
  }
}

function richRun(status: DiorPhaseRunSnapshot['status'] = 'running'): DiorPhaseRunSnapshot {
  return {
    ...run(status),
    profile: {
      providerName: 'p', model: 'm', reasoningEffort: 'high',
      bounds: { maxTurns: 1, maxTokens: 2, timeoutMs: 3 }, approvalPolicy: 'manual',
    },
    objective: { digest: 'sha256:objective', size: 9 },
    artifactRefs: [{ id: 'a', digest: 'sha256:a', size: 1 }],
    leaderRunId: 'leader-1' as never,
    workflowRunId: 'workflow-1',
    ...(status === 'completed' ? { stopReason: 'completed', result: { digest: 'sha256:result', size: 2 } } : {}),
  }
}

function event(kind: DiorPhaseRunChange['kind'], snapshot = run()): DiorPhaseRunChange {
  return { version: 1, kind, run: snapshot }
}

function sessionEvents(): readonly import('@deepseek-ai/dsh-session').SessionEvent[] {
  const session = Session.create(SessionId('root-1'))
  session.append('dior/node-run', event('start'))
  session.append('dior/node-run', event('end', run('completed')))
  return session.events
}

describe('Dior node-run strict fold', () => {
  it('replays a start/end pair and returns detached snapshots', () => {
    const events = sessionEvents()
    const folded = foldDiorPhaseRuns(SessionId('root-1'), events)
    expect(folded).toHaveLength(1)
    expect(folded[0]?.status).toBe('completed')
    expect(folded[0]).not.toBe((events[1] as { data: DiorPhaseRunChange }).data.run)
    expect(() => decodeDiorPhaseRunChange({ version: 1, kind: 'start', run: run(), unknown: true })).toThrow()
    const rich = Session.create(SessionId('rich-root'))
    rich.append('dior/node-run', event('start', { ...richRun(), rootSessionId: SessionId('rich-root') }))
    rich.append('dior/node-run', event('end', { ...richRun('completed'), rootSessionId: SessionId('rich-root') }))
    expect(foldDiorPhaseRuns(SessionId('rich-root'), rich.events)[0]?.artifactRefs).toEqual([{ id: 'a', digest: 'sha256:a', size: 1 }])
    for (const bounds of [{ maxTurns: 1 }, { maxTokens: 1 }, { timeoutMs: 1 }]) {
      const candidate = { ...run(), profile: { ...PROFILE, bounds } }
      const single = Session.create(SessionId(`single-${JSON.stringify(bounds)}`))
      single.append('dior/node-run', event('start', { ...candidate, rootSessionId: single.id }))
      expect(foldDiorPhaseRuns(single.id, single.events)).toHaveLength(1)
    }
  })

  it('fails closed on invalid progression and duplicate terminal records', () => {
    const state = emptyDiorPhaseRunFoldState('root-1')
    applyDiorPhaseRunEvent(state, { type: 'dior/node-run', seq: 0, time: 0, data: event('start') } as never)
    expect(() => { applyDiorPhaseRunEvent(state, { type: 'dior/node-run', seq: 1, time: 0, data: event('end', run('failed')) } as never) }).toThrow()
    applyDiorPhaseRunEvent(state, { type: 'dior/node-run', seq: 1, time: 0, data: event('end', run('completed')) } as never)
    expect(() => { applyDiorPhaseRunEvent(state, { type: 'dior/node-run', seq: 2, time: 0, data: event('end', { ...run('completed'), revision: 3 }) } as never) }).toThrow()
    const invalidFirst = [
      event('end', { ...run('completed') }),
      event('failure', { ...run('failed'), revision: 2 }),
      event('start', { ...run(), revision: 2 }),
    ]
    for (const change of invalidFirst) expect(() => {
      applyDiorPhaseRunEvent(emptyDiorPhaseRunFoldState('root-1'), { type: 'dior/node-run', seq: 0, time: 0, data: change } as never)
    }).toThrow()
    const started = emptyDiorPhaseRunFoldState('root-1')
    applyDiorPhaseRunEvent(started, { type: 'dior/node-run', seq: 0, time: 0, data: event('start') } as never)
    expect(() => {
      applyDiorPhaseRunEvent(started, { type: 'dior/node-run', seq: 1, time: 0, data: event('end', { ...run('completed'), revision: 3 }) } as never)
    }).toThrow()
    const badProgressions: DiorPhaseRunChange[] = [
      event('start', { ...run(), revision: 2 }),
      event('end', { ...run(), revision: 2 }),
      event('failure', { ...run('completed'), revision: 2 }),
      event('end', { ...run('failed'), revision: 2 }),
      event('end', { ...run('completed'), revision: 3, profile: { ...PROFILE, model: 'other' } }),
    ]
    for (const change of badProgressions) expect(() => {
      applyDiorPhaseRunEvent(started, { type: 'dior/node-run', seq: 1, time: 0, data: change } as never)
    }).toThrow()
  })

  it('ignores foreign-root events in fold and projection', () => {
    const state = emptyDiorPhaseRunFoldState('root-1')
    applyDiorPhaseRunEvent(state, { type: 'dior/node-run', seq: 0, time: 0, data: event('start', { ...run(), rootSessionId: SessionId('other') }) } as never)
    expect(state.runs.size).toBe(0)
    const projection: DiorPhaseRunProjection = { rootSessionId: SessionId('root-1'), runs: [] }
    const next = applyDiorPhaseRunProjection(projection, { type: 'dior/node-run', seq: 0, time: 0, data: event('start', { ...run(), rootSessionId: SessionId('other') }) } as never)
    expect(next).toBe(projection)
    const malformed = applyDiorPhaseRunProjection(projection, { type: 'dior/node-run', seq: 0, time: 0, data: { version: 1 } } as never)
    expect(malformed).toBe(projection)
    const validStart = { type: 'dior/node-run', seq: 0, time: 0, data: event('start') } as never
    const projected = applyDiorPhaseRunProjection(projection, validStart)
    expect(projected.runs).toHaveLength(1)
    const projectedEnd = applyDiorPhaseRunProjection(projected, { type: 'dior/node-run', seq: 1, time: 0, data: event('end', run('completed')) } as never)
    expect(projectedEnd.runs[0]?.status).toBe('completed')
    const second = applyDiorPhaseRunProjection(projected, { type: 'dior/node-run', seq: 2, time: 0, data: event('start', { ...run(), id: DiorPhaseRunId('run-2'), taskId: TeamTaskId('task-2') }) } as never)
    const secondUpdated = applyDiorPhaseRunProjection(second, { type: 'dior/node-run', seq: 3, time: 0, data: event('end', { ...run('completed'), id: DiorPhaseRunId('run-1') }) } as never)
    expect(secondUpdated.runs[1]?.status).toBe('running')
    const duplicateStart = applyDiorPhaseRunProjection(projected, validStart)
    expect(duplicateStart).toBe(projected)
    const staleTerminal = applyDiorPhaseRunProjection(projectedEnd, { type: 'dior/node-run', seq: 2, time: 0, data: event('start') } as never)
    expect(staleTerminal).toBe(projectedEnd)
    expect(() => foldDiorPhaseRuns('root-1', [])).not.toThrow()
    expect(() => { applyDiorPhaseRunEvent(state, { type: 'other', seq: 1, time: 0, data: {} } as never) }).not.toThrow()
  })

  it('rejects malformed event fields before the transition fold', () => {
    const base = run()
    const invalidRuns: unknown[] = [
      null,
      [],
      { ...base, id: '' },
      { ...base, revision: 0 },
      { ...base, rootSessionId: '' },
      { ...base, kind: 'bad' },
      { ...base, nodeId: '' },
      { ...base, taskId: '' },
      { ...base, attemptId: '' },
      { ...base, profile: { ...PROFILE, model: '' } },
      { ...base, bounds: { ...BOUNDS, maxTotalAgents: 0 } },
      { ...base, objective: { digest: '', size: 1 } },
      { ...base, artifactRefs: [{ id: '', digest: 'd', size: 1 }] },
      { ...base, artifactRefs: [{ id: 'a', digest: 'd', size: 0 }] },
      { ...base, artifactRefs: new Array(65).fill({ id: 'a', digest: 'd', size: 1 }) },
      { ...base, status: 'bad' },
      { ...base, leaderRunId: '' },
      { ...base, workflowRunId: '' },
      { ...base, stopReason: '' },
      { ...base, failure: { code: '', message: 'x' } },
      { ...base, failure: { code: 'x', message: '' } },
      { ...base, profile: { ...PROFILE, approvalPolicy: 'invalid' } },
      { ...base, profile: { ...PROFILE, bounds: {} } },
      { ...base, result: { digest: '', size: 1 } },
      { ...base, extra: true },
    ]
    for (const value of invalidRuns) expect(() => decodeDiorPhaseRunChange({ version: 1, kind: 'start', run: value })).toThrow()
    const malformedRoots = [
      null,
      [],
      { run: null },
      { run: [] },
      { run: { rootSessionId: 1 } },
    ]
    for (const value of malformedRoots) expect(() => {
      applyDiorPhaseRunEvent(emptyDiorPhaseRunFoldState('root-1'), { type: 'dior/node-run', seq: 0, time: 0, data: value } as never)
    }).toThrow()
  })

  it('rejects duplicate node/task/attempt ownership even when run ids differ', () => {
    const first = run()
    const second = { ...run(), id: DiorPhaseRunId('run-2') }
    const session = Session.create(SessionId('duplicate-root'))
    session.append('dior/node-run', event('start', { ...first, rootSessionId: session.id }))
    session.append('dior/node-run', event('start', { ...second, rootSessionId: session.id }))
    expect(() => foldDiorPhaseRuns(session.id, session.events)).toThrow()
  })
})
