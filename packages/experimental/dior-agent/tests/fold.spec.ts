import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import {
  applyDiorEvent,
  applyDiorProjection,
  decodeDiorRunChange,
  diorRunSchema,
  emptyDiorFoldState,
  foldDior,
} from '../src/fold.ts'
import type { DiorRunSnapshot } from '../src/types.ts'
import { DiorRunId } from '../src/types.ts'
import { diamondGraph, linearGraph } from './graph.ts'

const ROOT = SessionId('fold-root')

function run(overrides: Partial<DiorRunSnapshot> = {}): DiorRunSnapshot {
  return {
    id: DiorRunId('dior-run-1'),
    revision: 1,
    rootSessionId: ROOT,
    objective: 'ship',
    idempotencyKey: 'run-1',
    status: 'provisioning',
    graphSpec: linearGraph(),
    nodes: linearGraph().nodes.map(node => ({ nodeId: node.id })),
    repository: 'repo',
    targetBranch: 'main',
    ...overrides,
  } as unknown as DiorRunSnapshot
}

function event(value: unknown, seq = 0): SessionEvent {
  return { type: 'dior/run', seq, time: seq, data: value } as SessionEvent
}

function readyRun(overrides: Partial<DiorRunSnapshot> = {}): DiorRunSnapshot {
  return run({
    ...overrides,
    status: 'ready',
    goal: { id: 'goal-1' as never, initialRevision: 1 },
    nodes: linearGraph().nodes.map((node, index) => ({ nodeId: node.id, taskId: TeamTaskId(`task-${index + 1}`) })),
  })
}

describe('Dior replay fold', () => {
  it('folds intent/progress/ready snapshots and ignores foreign roots', () => {
    const intent = run()
    const withGoal = run({ revision: 2, goal: { id: 'goal-1' as never, initialRevision: 1 } })
    const withTask = run({
      revision: 3,
      goal: { id: 'goal-1' as never, initialRevision: 1 },
      nodes: [
        { nodeId: 'plan' as never, taskId: TeamTaskId('task-1') },
        ...linearGraph().nodes.slice(1).map(node => ({ nodeId: node.id })),
      ],
    })
    const foreign = run({ rootSessionId: SessionId('foreign') })
    const folded = foldDior(ROOT, [
      event({ version: 1, run: foreign }, 0),
      event({ version: 1, run: intent }, 1),
      event({ version: 1, run: withGoal }, 2),
      event({ version: 1, run: withTask }, 3),
    ])
    expect(folded).toEqual(withTask)
    expect(folded).not.toBe(withTask)
  })

  it('strictly validates snapshots and preserves state on invalid progression', () => {
    const intent = run()
    const current = readyRun({ revision: 2 })
    const state = emptyDiorFoldState(ROOT)
    applyDiorEvent(state, event({ version: 1, run: intent }))
    applyDiorEvent(state, event({ version: 1, run: current }))
    const before = structuredClone(state)
    const mutations: unknown[] = [
      { ...current, revision: 4 },
      { ...current, revision: 3, objective: 'changed' },
      { ...current, revision: 3, idempotencyKey: 'changed' },
      { ...current, revision: 3, repository: 'changed' },
      { ...current, revision: 3, targetBranch: 'changed' },
      { ...current, revision: 3, status: 'provisioning', graphSpec: diamondGraph(), nodes: diamondGraph().nodes.map(node => ({ nodeId: node.id })) },
      { ...current, revision: 3, status: 'provisioning', goal: undefined },
      { ...current, revision: 3, status: 'failed' },
      {
        ...current,
        revision: 3,
        status: 'provisioning',
        nodes: [{ nodeId: 'plan', taskId: TeamTaskId('other') }, ...current.nodes.slice(1)],
      },
    ]
    for (const candidate of mutations) {
      expect(() => { applyDiorEvent(state, event({ version: 1, run: candidate }, 1)) }).toThrow()
      expect(state).toEqual(before)
    }
    expect(() => {
      applyDiorEvent(state, event({
        version: 1,
        run: { ...current, revision: 3, status: 'failed', failure: { code: 'other', message: 'x' } },
      }, 1))
    }).toThrow(/durability failure/)
    expect(() => {
      applyDiorEvent(state, event({ version: 1, run: { ...current, revision: 3, status: 'provisioning' } }, 1))
    }).toThrow(/ready Dior run cannot transition/)
    const failed = { ...current, revision: 2, status: 'failed' as const, failure: { code: 'provisioning-failed', message: 'failed' } }
    const failedState = emptyDiorFoldState(ROOT)
    applyDiorEvent(failedState, event({ version: 1, run: intent }))
    applyDiorEvent(failedState, event({ version: 1, run: failed }))
    expect(() => {
      applyDiorEvent(failedState, event({ version: 1, run: { ...current, revision: 3, status: 'ready' } }, 1))
    }).toThrow(/cannot transition from failed to ready/)
    expect(() => { decodeDiorRunChange({ version: 2, run: current }) }).toThrow(/persisted Dior-agent run payload is invalid/)
    expect(() => {
      decodeDiorRunChange({ version: 1, run: { ...current, nodes: [] } })
    }).toThrow(/persisted Dior-agent run payload is invalid/)
    expect(() => {
      applyDiorEvent(emptyDiorFoldState(ROOT), event({ version: 1, run: current }))
    }).toThrow(/must begin in provisioning/)
    expect(() => {
      applyDiorEvent(emptyDiorFoldState(ROOT), event(null))
    }).toThrow(/persisted Dior-agent run payload is invalid/)
    expect(() => {
      applyDiorEvent(emptyDiorFoldState(ROOT), event({ run: null }))
    }).toThrow(/persisted Dior-agent run payload is invalid/)
  })

  it('rejects a persisted GraphSpec the contract parser would not accept', () => {
    const cyclic = {
      ...linearGraph(),
      nodes: [
        { ...linearGraph().nodes[0], dependsOn: ['verify'] },
        ...linearGraph().nodes.slice(1),
      ],
    }
    expect(() => diorRunSchema.parse(run({ graphSpec: cyclic as never }))).toThrow()
  })

  it('rejects a node set that is not exactly the GraphSpec node set', () => {
    const current = readyRun()
    const invalid: unknown[] = [
      { ...current, nodes: current.nodes.slice(1) },
      { ...current, nodes: [...current.nodes, { nodeId: 'extra', taskId: TeamTaskId('task-6') }] },
      { ...current, nodes: current.nodes.map((node, index) => index === 0 ? { ...node, nodeId: 'unknown' } : node) },
      {
        ...current,
        nodes: current.nodes.map((node, index) => index === 1 ? { ...node, nodeId: current.nodes[0]?.nodeId } : node),
      },
    ]
    for (const candidate of invalid) expect(() => diorRunSchema.parse(candidate)).toThrow()
  })

  it('rejects malformed status/task/worktree combinations before folding', () => {
    const current = readyRun()
    const invalid: unknown[] = [
      { ...current, status: 'ready', failure: { code: 'failed', message: 'x' } },
      { ...current, status: 'failed', failure: undefined },
      { ...current, nodes: current.nodes.map((node, index) => index === 1 ? { ...node, taskId: current.nodes[0]?.taskId } : node) },
      { ...current, nodes: current.nodes.map((node, index) => index === 1 ? { nodeId: node.nodeId } : node) },
      { ...current, failure: { code: 'bad code', message: 'x' }, status: 'failed' },
      { ...current, failure: { code: 'failed', message: ' ' }, status: 'failed' },
      { ...current, repository: '' },
      { ...current, targetBranch: ' main' },
      { ...current, worktree: { path: '/tmp/wt' } },
      { ...current, worktree: { path: '/tmp/wt', branch: 'b', extra: 1 } },
    ]
    for (const candidate of invalid) expect(() => diorRunSchema.parse(candidate)).toThrow()
    expect(() => diorRunSchema.parse({ ...current, worktree: { path: '/tmp/wt', branch: 'dior/run-1' } })).not.toThrow()
  })

  it('holds the worktree reference immutable once recorded', () => {
    const withWorktree = run({ revision: 2, worktree: { path: '/tmp/wt', branch: 'dior/run-1' } })
    const state = emptyDiorFoldState(ROOT)
    applyDiorEvent(state, event({ version: 1, run: run() }))
    applyDiorEvent(state, event({ version: 1, run: withWorktree }))
    expect(() => {
      applyDiorEvent(state, event({ version: 1, run: { ...withWorktree, revision: 3, worktree: undefined } }))
    }).toThrow(/worktree reference changed/)
    expect(() => {
      applyDiorEvent(state, event({
        version: 1,
        run: { ...withWorktree, revision: 3, worktree: { path: '/tmp/other', branch: 'dior/run-1' } },
      }))
    }).toThrow(/worktree reference changed/)
    expect(() => {
      applyDiorEvent(state, event({
        version: 1,
        run: { ...withWorktree, revision: 3, worktree: { path: '/tmp/wt', branch: 'dior/other' } },
      }))
    }).toThrow(/worktree reference changed/)
  })

  it('projects only the initialized root and ignores foreign or malformed events', () => {
    const state = { rootSessionId: ROOT, run: null }
    expect(applyDiorProjection(state, event({ version: 1, run: readyRun({ rootSessionId: SessionId('foreign') }) }))).toBe(state)
    const next = applyDiorProjection(state, event({ version: 1, run: readyRun() }))
    expect(next.rootSessionId).toBe(ROOT)
    expect(next.run?.id).toBe('dior-run-1')
    expect(applyDiorProjection(next, event({ version: 2, run: readyRun() }))).toBe(next)
    expect(applyDiorProjection(next, { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } } as never)).toBe(next)
  })
})
