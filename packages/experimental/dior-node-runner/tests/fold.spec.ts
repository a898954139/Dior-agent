import { describe, expect, it } from 'vitest'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import { DiorNodeRunId } from '../src/runtime.ts'
import {
  applyDiorNodeRunEvent,
  applyDiorNodeRunProjection,
  decodeDiorNodeRunChange,
  emptyDiorNodeRunFoldState,
  foldDiorNodeRuns,
} from '../src/fold.ts'
import type { DiorNodeLeaderOutputSnapshot, DiorNodeRunChange, DiorNodeRunProjection, DiorNodeRunSnapshot } from '../src/types.ts'

const PROFILE = { provider: 'claude-code', model: 'm', reasoningEffort: 'high' } as const
const BOUNDS = {
  maxLeaderOutputBytes: 100,
  maxWorkflowScriptBytes: 100,
  maxWorkflowArgsBytes: 100,
  maxWorkflowResultBytes: 100,
  maxWorkflowItems: 10,
  maxTotalAgents: 2,
} as const

function run(status: DiorNodeRunSnapshot['status'] = 'running'): DiorNodeRunSnapshot {
  return {
    id: DiorNodeRunId('run-1'),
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

const LEADER_OUTPUT: DiorNodeLeaderOutputSnapshot = {
  meta: {
    name: 'wf',
    description: 'desc',
    whenToUse: 'when needed',
    phases: [{ title: 'phase-1', detail: 'do it', provider: 'claude-code', model: 'm' }],
  },
  script: 'return { decision: "pass", summary: "ok" }',
  args: { a: 1 },
  digest: 'sha256:leader-output',
  size: 5,
}

function richRun(status: DiorNodeRunSnapshot['status'] = 'running'): DiorNodeRunSnapshot {
  return {
    ...run(status),
    profile: PROFILE,
    objective: { digest: 'sha256:objective', size: 9 },
    artifactRefs: [{ id: 'a', digest: 'sha256:a', size: 1 }],
    leaderRunId: 'leader-1' as never,
    workflowRunId: 'workflow-1',
    ...(status === 'completed' ? { stopReason: 'completed', result: { digest: 'sha256:result', size: 2 }, leaderOutput: LEADER_OUTPUT } : {}),
  }
}

function event(kind: DiorNodeRunChange['kind'], snapshot = run()): DiorNodeRunChange {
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
    const folded = foldDiorNodeRuns(SessionId('root-1'), events)
    expect(folded).toHaveLength(1)
    expect(folded[0]?.status).toBe('completed')
    expect(folded[0]).not.toBe((events[1] as { data: DiorNodeRunChange }).data.run)
    expect(() => decodeDiorNodeRunChange({ version: 1, kind: 'start', run: run(), unknown: true })).toThrow()
    const rich = Session.create(SessionId('rich-root'))
    rich.append('dior/node-run', event('start', { ...richRun(), rootSessionId: SessionId('rich-root') }))
    rich.append('dior/node-run', event('end', { ...richRun('completed'), rootSessionId: SessionId('rich-root') }))
    const folded1 = foldDiorNodeRuns(SessionId('rich-root'), rich.events)
    expect(folded1[0]?.artifactRefs).toEqual([{ id: 'a', digest: 'sha256:a', size: 1 }])
    expect(folded1[0]?.leaderOutput).toEqual(LEADER_OUTPUT)
  })

  it('decodes a leaderOutput whose meta omits whenToUse and every optional phase field', () => {
    const minimal = decodeDiorNodeRunChange({
      version: 1,
      kind: 'end',
      run: {
        ...richRun('completed'),
        leaderOutput: {
          ...LEADER_OUTPUT,
          meta: { name: 'wf', description: 'desc', phases: [{ title: 'phase-1' }] },
        },
      },
    })
    expect(minimal.run.leaderOutput?.meta).toEqual({ name: 'wf', description: 'desc', phases: [{ title: 'phase-1' }] })
  })

  it('fails closed on invalid progression and duplicate terminal records', () => {
    const state = emptyDiorNodeRunFoldState('root-1')
    applyDiorNodeRunEvent(state, { type: 'dior/node-run', seq: 0, time: 0, data: event('start') } as never)
    expect(() => { applyDiorNodeRunEvent(state, { type: 'dior/node-run', seq: 1, time: 0, data: event('end', run('failed')) } as never) }).toThrow()
    applyDiorNodeRunEvent(state, { type: 'dior/node-run', seq: 1, time: 0, data: event('end', run('completed')) } as never)
    expect(() => { applyDiorNodeRunEvent(state, { type: 'dior/node-run', seq: 2, time: 0, data: event('end', { ...run('completed'), revision: 3 }) } as never) }).toThrow()
    const invalidFirst = [
      event('end', { ...run('completed') }),
      event('failure', { ...run('failed'), revision: 2 }),
      event('start', { ...run(), revision: 2 }),
    ]
    for (const change of invalidFirst) expect(() => {
      applyDiorNodeRunEvent(emptyDiorNodeRunFoldState('root-1'), { type: 'dior/node-run', seq: 0, time: 0, data: change } as never)
    }).toThrow()
    const started = emptyDiorNodeRunFoldState('root-1')
    applyDiorNodeRunEvent(started, { type: 'dior/node-run', seq: 0, time: 0, data: event('start') } as never)
    expect(() => {
      applyDiorNodeRunEvent(started, { type: 'dior/node-run', seq: 1, time: 0, data: event('end', { ...run('completed'), revision: 3 }) } as never)
    }).toThrow()
    const badProgressions: DiorNodeRunChange[] = [
      event('start', { ...run(), revision: 2 }),
      event('end', { ...run(), revision: 2 }),
      event('failure', { ...run('completed'), revision: 2 }),
      event('end', { ...run('failed'), revision: 2 }),
      event('end', { ...run('completed'), revision: 3, profile: { ...PROFILE, model: 'other' } }),
    ]
    for (const change of badProgressions) expect(() => {
      applyDiorNodeRunEvent(started, { type: 'dior/node-run', seq: 1, time: 0, data: change } as never)
    }).toThrow()
  })

  it('ignores foreign-root events in fold and projection', () => {
    const state = emptyDiorNodeRunFoldState('root-1')
    applyDiorNodeRunEvent(state, { type: 'dior/node-run', seq: 0, time: 0, data: event('start', { ...run(), rootSessionId: SessionId('other') }) } as never)
    expect(state.runs.size).toBe(0)
    const projection: DiorNodeRunProjection = { rootSessionId: SessionId('root-1'), runs: [] }
    const next = applyDiorNodeRunProjection(projection, { type: 'dior/node-run', seq: 0, time: 0, data: event('start', { ...run(), rootSessionId: SessionId('other') }) } as never)
    expect(next).toBe(projection)
    const malformed = applyDiorNodeRunProjection(projection, { type: 'dior/node-run', seq: 0, time: 0, data: { version: 1 } } as never)
    expect(malformed).toBe(projection)
    const validStart = { type: 'dior/node-run', seq: 0, time: 0, data: event('start') } as never
    const projected = applyDiorNodeRunProjection(projection, validStart)
    expect(projected.runs).toHaveLength(1)
    const projectedEnd = applyDiorNodeRunProjection(projected, { type: 'dior/node-run', seq: 1, time: 0, data: event('end', run('completed')) } as never)
    expect(projectedEnd.runs[0]?.status).toBe('completed')
    const second = applyDiorNodeRunProjection(projected, { type: 'dior/node-run', seq: 2, time: 0, data: event('start', { ...run(), id: DiorNodeRunId('run-2'), taskId: TeamTaskId('task-2') }) } as never)
    const secondUpdated = applyDiorNodeRunProjection(second, { type: 'dior/node-run', seq: 3, time: 0, data: event('end', { ...run('completed'), id: DiorNodeRunId('run-1') }) } as never)
    expect(secondUpdated.runs[1]?.status).toBe('running')
    const duplicateStart = applyDiorNodeRunProjection(projected, validStart)
    expect(duplicateStart).toBe(projected)
    const staleTerminal = applyDiorNodeRunProjection(projectedEnd, { type: 'dior/node-run', seq: 2, time: 0, data: event('start') } as never)
    expect(staleTerminal).toBe(projectedEnd)
    expect(() => foldDiorNodeRuns('root-1', [])).not.toThrow()
    expect(() => { applyDiorNodeRunEvent(state, { type: 'other', seq: 1, time: 0, data: {} } as never) }).not.toThrow()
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
      { ...base, profile: { ...PROFILE, provider: 'invalid' } },
      { ...base, profile: { ...PROFILE, extra: true } },
      { ...base, result: { digest: '', size: 1 } },
      { ...base, extra: true },
      { ...base, leaderOutput: { ...LEADER_OUTPUT, script: '' } },
      { ...base, leaderOutput: { ...LEADER_OUTPUT, digest: '' } },
      { ...base, leaderOutput: { ...LEADER_OUTPUT, size: 0 } },
      { ...base, leaderOutput: { ...LEADER_OUTPUT, meta: { ...LEADER_OUTPUT.meta, name: '' } } },
      { ...base, leaderOutput: { ...LEADER_OUTPUT, meta: { ...LEADER_OUTPUT.meta, extra: true } } },
      { ...base, leaderOutput: { ...LEADER_OUTPUT, meta: { ...LEADER_OUTPUT.meta, phases: [{ title: '' }] } } },
      { ...base, leaderOutput: { ...LEADER_OUTPUT, meta: { ...LEADER_OUTPUT.meta, phases: [{ title: 't', extra: true }] } } },
      { ...base, leaderOutput: { ...LEADER_OUTPUT, meta: { ...LEADER_OUTPUT.meta, phases: 'not-an-array' } } },
      { ...base, leaderOutput: { ...LEADER_OUTPUT, args: { big: 'x'.repeat(1_048_576) } } },
      { ...base, leaderOutput: { ...LEADER_OUTPUT, extra: true } },
    ]
    for (const value of invalidRuns) expect(() => decodeDiorNodeRunChange({ version: 1, kind: 'start', run: value })).toThrow()
    const malformedRoots = [
      null,
      [],
      { run: null },
      { run: [] },
      { run: { rootSessionId: 1 } },
    ]
    for (const value of malformedRoots) expect(() => {
      applyDiorNodeRunEvent(emptyDiorNodeRunFoldState('root-1'), { type: 'dior/node-run', seq: 0, time: 0, data: value } as never)
    }).toThrow()
  })

  it('rejects duplicate node/task/attempt ownership even when run ids differ', () => {
    const first = run()
    const second = { ...run(), id: DiorNodeRunId('run-2') }
    const session = Session.create(SessionId('duplicate-root'))
    session.append('dior/node-run', event('start', { ...first, rootSessionId: session.id }))
    session.append('dior/node-run', event('start', { ...second, rootSessionId: session.id }))
    expect(() => foldDiorNodeRuns(session.id, session.events)).toThrow()
  })
})
