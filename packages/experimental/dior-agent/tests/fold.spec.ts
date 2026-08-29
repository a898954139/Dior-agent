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
import type { DiorProviderProfileMap, DiorRunSnapshot } from '../src/types.ts'
import { DIOR_PHASE_IDS, DiorRunId } from '../src/types.ts'

const ROOT = SessionId('fold-root')

function profiles(): DiorProviderProfileMap {
  return Object.fromEntries(DIOR_PHASE_IDS.map(id => [id, {
    providerName: 'deepseek', model: 'reasoner', reasoningEffort: 'medium',
  }])) as unknown as DiorProviderProfileMap
}

function run(overrides: Partial<DiorRunSnapshot> = {}): DiorRunSnapshot {
  return {
    id: DiorRunId('dior-run-1'),
    revision: 1,
    rootSessionId: ROOT,
    objective: 'ship',
    idempotencyKey: 'run-1',
    status: 'provisioning',
    phases: DIOR_PHASE_IDS.map(id => ({ id })),
    profiles: profiles(),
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
    phases: DIOR_PHASE_IDS.map((id, index) => ({ id, taskId: TeamTaskId(`task-${index + 1}`) })),
  })
}

describe('Dior replay fold', () => {
  it('folds intent/progress/ready snapshots and ignores foreign roots', () => {
    const intent = run()
    const withGoal = run({ revision: 2, goal: { id: 'goal-1' as never, initialRevision: 1 } })
    const withTask = run({
      revision: 3,
      goal: { id: 'goal-1' as never, initialRevision: 1 },
      phases: [{ id: 'plan', taskId: TeamTaskId('task-1') }, ...DIOR_PHASE_IDS.slice(1).map(id => ({ id }))],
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
      { ...current, revision: 3, status: 'provisioning', goal: undefined },
      { ...current, revision: 3, status: 'failed' },
      { ...current, revision: 3, status: 'provisioning', phases: [{ id: 'plan', taskId: TeamTaskId('other') }, ...current.phases.slice(1)] },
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
      decodeDiorRunChange({ version: 1, run: { ...current, phases: [] } })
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

  it('rejects malformed phase/status/failure combinations before folding', () => {
    const current = readyRun()
    const invalid: unknown[] = [
      { ...current, status: 'ready', failure: { code: 'failed', message: 'x' } },
      { ...current, status: 'failed', failure: undefined },
      { ...current, phases: [{ ...current.phases[0], id: 'execute' }, ...current.phases.slice(1)] },
      { ...current, phases: current.phases.map((phase, index) => index === 1 ? { ...phase, taskId: current.phases[0]?.taskId } : phase) },
      { ...current, phases: current.phases.map((phase, index) => index === 1 ? { id: phase.id } : phase) },
      { ...current, failure: { code: 'bad code', message: 'x' }, status: 'failed' },
      { ...current, failure: { code: 'failed', message: ' ' }, status: 'failed' },
      { ...current, profiles: { ...current.profiles, plan: { ...current.profiles.plan, bounds: {} } } },
    ]
    for (const candidate of invalid) expect(() => diorRunSchema.parse(candidate)).toThrow()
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
