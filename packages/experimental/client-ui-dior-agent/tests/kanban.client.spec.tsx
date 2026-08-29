// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach } from 'vitest'
import type { ReactNode } from 'react'
import { DiorKanban, type DiorKanbanProps } from '../src/client/DiorKanban.tsx'
import { buildKanbanCards, columnForPhase, groupKanbanCards } from '../src/client/kanban.ts'
import type { DiorControllerPhaseSnapshot, DiorControllerView } from '../src/client/controller-contract.ts'
import { zh } from '../src/client/locales.ts'

const t: DiorKanbanProps['t'] = (key, values) => {
  let text: string = zh[key as keyof typeof zh] ?? key
  for (const [name, value] of Object.entries(values ?? {})) text = text.replace(`{${name}}`, String(value))
  return text
}

afterEach(cleanup)

const phase = (value: Partial<DiorControllerPhaseSnapshot>): DiorControllerPhaseSnapshot => ({
  id: 'plan',
  taskId: 'task-plan' as DiorControllerPhaseSnapshot['taskId'],
  profile: { providerName: 'provider', model: 'model', reasoningEffort: 'high' },
  status: 'pending',
  attempts: 0,
  ...value,
})

function view(): DiorControllerView {
  return {
    id: 'run-1',
    revision: 4,
    rootSessionId: 'session-1' as DiorControllerView['rootSessionId'],
    objective: 'Ship feature',
    goalRef: { id: 'goal-1' as DiorControllerView['goalRef']['id'], initialRevision: 1 },
    profiles: {
      plan: { providerName: 'provider', model: 'model', reasoningEffort: 'high' },
      plan_audit: { providerName: 'provider', model: 'model', reasoningEffort: 'high' },
      execute: { providerName: 'provider', model: 'model', reasoningEffort: 'high' },
      review: { providerName: 'provider', model: 'model', reasoningEffort: 'high' },
      host_verify: { providerName: 'provider', model: 'model', reasoningEffort: 'high' },
    },
    phases: [
      phase({ id: 'plan', taskId: 'task-plan' as never }),
      phase({ id: 'plan_audit', taskId: 'task-audit' as never, status: 'awaiting_approval', attempts: 1, phaseRunId: 'phase-1' }),
      phase({ id: 'execute', taskId: 'task-execute' as never, status: 'running', attempts: 1, phaseRunId: 'phase-2', leaderRunId: 'leader-2', workflowRunId: 'workflow-2' }),
      phase({ id: 'review', taskId: 'task-review' as never, status: 'blocked', decision: 'blocked', summary: 'Needs input' }),
      phase({ id: 'host_verify', taskId: 'task-host' as never, status: 'completed', attempts: 1 }),
    ],
    hostEvidence: { worktreePassed: true, artifactPassed: false, hostPassed: true, failureCodes: ['artifact-missing'] },
    goalCompleted: false,
    coreStatus: 'ready',
    taskCurrent: [
      { id: 'task-plan' as never, revision: 2, status: 'pending', ready: true },
      { id: 'task-audit' as never, revision: 3, status: 'in_progress', ready: false },
      { id: 'task-execute' as never, revision: 1, status: 'in_progress', ready: true },
      { id: 'task-review' as never, revision: 5, status: 'pending', ready: false },
      { id: 'task-host' as never, revision: 6, status: 'completed', ready: true },
    ],
  }
}

function props(value: DiorControllerView): DiorKanbanProps {
  const load = vi.fn(async () => ({ ok: true as const, value }))
  return {
    sessionId: value.rootSessionId,
    useSession: (() => ({ blank: false })) as never,
    useSessions: ((selector?: (state: unknown) => unknown) => selector?.({
      ids: [], byId: {}, current: value.rootSessionId,
    }) ?? { ids: [], byId: {}, current: value.rootSessionId }) as never,
    useProjection: (() => undefined) as never,
    load,
    updatePhaseProfile: vi.fn(),
    configureVerification: vi.fn(),
    startPhase: vi.fn(),
    retryPhase: vi.fn(),
    approvePhase: vi.fn(),
    requestChanges: vi.fn(),
    blockPhase: vi.fn(),
    cancelPhase: vi.fn(),
    openSession: vi.fn(),
    t,
    viewRequest: null,
    openView: vi.fn(),
    completeViewRequest: vi.fn(),
    renderSlot: vi.fn(() => null),
    SessionProvider: ({ children }: { readonly children: ReactNode }): ReactNode => children,
  } as unknown as DiorKanbanProps
}

describe('Dior Kanban', () => {
  it('maps controller phases into the six derived columns and renders evidence', async () => {
    const current = view()
    render(<DiorKanban {...props(current)} />)
    expect(await screen.findByText('摘要：Needs input')).toBeTruthy()
    expect(screen.getByText('執行 run-1')).toBeTruthy()
    expect(screen.getByText('失敗代碼：artifact-missing')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: 'Dior-agent 工作面板' })).getAllByRole('region')).toHaveLength(6)
  })

  it('keeps dependency readiness and terminal states in their domain columns', () => {
    const current = view()
    const [plan, audit, , review, host] = current.phases
    if (plan === undefined || audit === undefined || review === undefined || host === undefined) {
      throw new Error('fixture phases missing')
    }
    expect(columnForPhase(plan, current.taskCurrent[0], true)).toBe('planning')
    expect(columnForPhase(audit, current.taskCurrent[1], false)).toBe('review')
    expect(columnForPhase(review, current.taskCurrent[3], false)).toBe('blocked')
    expect(columnForPhase(host, current.taskCurrent[4], true)).toBe('done')
  })

  it('releases admission pending after running is durable so Cancel stays available', async () => {
    const current = view()
    const running = {
      ...current,
      phases: current.phases.map(phase => phase.id === 'plan' ? { ...phase, status: 'running' as const, attempts: 1 } : phase),
    }
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: current })
      .mockResolvedValueOnce({ ok: true as const, value: running })
      .mockResolvedValue({ ok: true as const, value: running })
    const started = Promise.withResolvers<ReturnType<DiorKanbanProps['startPhase']> extends Promise<infer Result> ? Result : never>()
    const startPhase = vi.fn(() => started.promise)
    render(<DiorKanban {...props(current)} load={load} startPhase={startPhase} />)
    await screen.findByText('執行 run-1')
    fireEvent.click(screen.getByRole('button', { name: '開始' }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    expect(screen.getAllByRole('button', { name: '取消' }).length).toBeGreaterThan(0)
    expect(startPhase).toHaveBeenCalledWith({ phase: 'plan', expectedRevision: 4 })
    started.resolve({ ok: true, value: running })
  })

  it('reloads after a stale control and preserves the conflict notice', async () => {
    const current = view()
    const latest = { ...current, revision: 5 }
    const awaiting = {
      ...current,
      phases: current.phases.map(phase => phase.id === 'plan_audit'
        ? { ...phase, status: 'awaiting_approval' as const }
        : phase),
    }
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: awaiting })
      .mockResolvedValueOnce({ ok: true as const, value: latest })
    const approvePhase = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'dior-controller-rejected' as const, message: 'stale revision' },
    }))
    render(<DiorKanban {...props(awaiting)} load={load} approvePhase={approvePhase} />)
    await screen.findByText('執行 run-1')
    fireEvent.click(screen.getByRole('button', { name: '核准' }))
    expect(await screen.findByText('狀態已變更，已重新載入最新狀態。')).toBeTruthy()
    expect(approvePhase).toHaveBeenCalledWith({ phase: 'plan_audit', expectedRevision: 4 })
    expect(load).toHaveBeenCalledTimes(2)
  })
})

describe('columnForPhase', () => {
  it('sends a pending phase to Inbox when its dependency is incomplete or its task is not ready', () => {
    const pending = phase({ id: 'execute', status: 'pending' })
    expect(columnForPhase(pending, { id: 'task-plan' as never, revision: 1, status: 'pending', ready: true }, false)).toBe('inbox')
    expect(columnForPhase(pending, { id: 'task-plan' as never, revision: 1, status: 'pending', ready: false }, true)).toBe('inbox')
    expect(columnForPhase(pending, undefined, true)).toBe('inbox')
  })

  it('routes a running or changes-requested Review/HostVerify phase to the Review column', () => {
    const runningReview = phase({ id: 'review', status: 'running' })
    const changesHost = phase({ id: 'host_verify', status: 'changes_requested' })
    expect(columnForPhase(runningReview, undefined, true)).toBe('review')
    expect(columnForPhase(changesHost, undefined, true)).toBe('review')
  })
})

describe('buildKanbanCards', () => {
  it('treats a missing or incomplete previous task as an incomplete dependency', () => {
    const current = view()
    const [plan, , execute] = current.phases
    if (plan === undefined || execute === undefined) throw new Error('fixture phases missing')
    const withoutPreviousTask: DiorControllerView = {
      ...current,
      phases: [{ ...plan, status: 'completed' }, execute],
      taskCurrent: current.taskCurrent.filter(task => task.id !== plan.taskId),
    }
    const cards = buildKanbanCards(withoutPreviousTask)
    expect(cards[1]?.dependencyComplete).toBe(false)
  })

  it('groups every derived card under its fixed column key, including phases the fixture never covers', () => {
    const current = view()
    const grouped = groupKanbanCards(current)
    expect(Object.keys(grouped).sort()).toEqual(['blocked', 'done', 'executing', 'inbox', 'planning', 'review'].sort())
    expect(grouped.inbox).toEqual([])
  })
})
