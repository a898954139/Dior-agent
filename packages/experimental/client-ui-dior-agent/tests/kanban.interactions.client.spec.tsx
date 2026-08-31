// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import type { DiorNodeId, DiorNodeKind, GraphSpecNode } from '@deepseek-ai/dsh-experimental-dior-contracts'
import { DiorKanban, type DiorKanbanProps } from '../src/client/DiorKanban.tsx'
import type {
  DiorControllerNodeSnapshot,
  DiorControllerView,
} from '../src/client/controller-contract.ts'
import { candidate as makeCandidate } from './fixture.client.ts'
import { zh } from '../src/client/locales.ts'

// This file's early tests exercise multiple findByRole/waitFor round-trips
// per case; under full-suite fork contention the default 5000ms testTimeout
// starves before React's microtask/timer flush completes. Leave headroom
// without weakening any assertion.
vi.setConfig({ testTimeout: 15_000 })

const t: DiorKanbanProps['t'] = (key, values) => {
  let text: string = zh[key as keyof typeof zh] ?? key
  for (const [name, value] of Object.entries(values ?? {})) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const profile = {
  provider: 'claude-code' as const,
  model: 'model',
  reasoningEffort: 'high',
}

const KINDS: Record<string, DiorNodeKind> = {
  plan: 'plan',
  plan_audit: 'audit',
  execute: 'execute',
  review: 'review',
  host_verify: 'host_verify',
}

/** Run ids live on the attempt, so the fixture accepts them separately. */
interface AttemptRunIds {
  readonly nodeRunId?: string
  readonly leaderRunId?: string
  readonly workflowRunId?: string
}

function specSnapshot(
  id: string,
  status: DiorControllerNodeSnapshot['status'],
  extra: Partial<DiorControllerNodeSnapshot> & AttemptRunIds = {},
): DiorControllerNodeSnapshot {
  const { nodeRunId, leaderRunId, workflowRunId, ...node } = extra
  const attempts = status === 'pending'
    ? []
    : [{
      id: `attempt-${id}` as never,
      nodeId: id as DiorNodeId,
      ordinal: 1,
      supersedes: null,
      status: 'completed' as const,
      rejectionFeedback: null,
      ...nodeRunId === undefined ? {} : { nodeRunId },
      ...leaderRunId === undefined ? {} : { leaderRunId },
      ...workflowRunId === undefined ? {} : { workflowRunId },
    }]
  return {
    id: id as DiorNodeId,
    kind: KINDS[id] ?? 'execute',
    taskId: `task-${id}` as never,
    profile,
    status,
    attempts,
    ...node,
  }
}

function graphNode(node: DiorControllerNodeSnapshot, dependsOn: readonly string[]): GraphSpecNode {
  return {
    id: node.id,
    kind: node.kind,
    dependsOn: dependsOn as readonly DiorNodeId[],
    profileId: 'default',
    mutating: node.kind === 'execute',
    conditional: false,
    title: `Node ${node.id}`,
    instructions: 'do the work',
  }
}

function makeView(overrides: Partial<DiorControllerView> = {}): DiorControllerView {
  const nodes = overrides.nodes ?? [
    specSnapshot('plan', 'pending'),
    specSnapshot('plan_audit', 'awaiting_approval'),
    specSnapshot('execute', 'running'),
    specSnapshot('review', 'awaiting_approval', { summary: 'Review summary' }),
    specSnapshot('host_verify', 'failed', { summary: 'Host evidence failed' }),
  ]
  const tasks = nodes.map((item, index) => ({
    id: item.taskId,
    revision: index + 1,
    status: item.status === 'completed' ? 'completed' as const : item.status === 'running' ? 'in_progress' as const : 'pending' as const,
    ready: index === 0 || item.status !== 'pending',
  }))
  return {
    id: 'run-1',
    revision: 4,
    rootSessionId: 'session-1' as never,
    objective: 'Ship feature',
    goalRef: { id: 'goal-1' as never, initialRevision: 1 },
    graphSpec: {
      version: 1,
      workflowDefinitionId: 'bug-fix',
      selectionReason: 'defect keywords matched',
      profiles: { default: profile },
      nodes: nodes.map((node, index) => graphNode(node, index === 0 ? [] : [String(nodes[index - 1]?.id)])),
    },
    nodes,
    runState: 'running',
    gitEvidence: { worktree: null, commit: null, push: null, pullRequest: null },
    verification: {
      workspacePath: '/workspace',
      worktreePath: '/workspace/tree',
      expected: { repoIdentity: 'repo', head: 'abc', branch: 'main' },
      artifacts: [],
    },
    hostEvidence: {
      nodeId: 'host_verify' as DiorNodeId,
      worktreePassed: true,
      artifactPassed: false,
      hostPassed: true,
      failureCodes: ['artifact-missing'],
    },
    goalCompleted: false,
    coreStatus: 'ready',
    taskCurrent: tasks,
    ...overrides,
  }
}

function singleNodeView(
  id: string,
  status: DiorControllerNodeSnapshot['status'],
  extra: Partial<DiorControllerNodeSnapshot> & AttemptRunIds = {},
): DiorControllerView {
  const current = specSnapshot(id, status, extra)
  return makeView({
    nodes: [current],
    taskCurrent: [{
      id: current.taskId,
      revision: 2,
      status: status === 'completed' ? 'completed' : status === 'running' ? 'in_progress' : 'pending',
      ready: status !== 'pending' || id === 'plan',
    }],
  })
}

const ok = <T,>(value: T) => ({ ok: true as const, value })
const rejected = (message: string) => ({
  ok: false as const,
  error: { code: 'dior-controller-rejected' as const, message },
})

function props(view: DiorControllerView, overrides: Partial<DiorKanbanProps> = {}): DiorKanbanProps {
  const load = vi.fn(async () => ok(view))
  const action = vi.fn(async () => ok(view))
  return {
    sessionId: view.rootSessionId,
    useSession: (() => ({ blank: false })) as never,
    useSessions: ((selector?: (state: unknown) => unknown) => selector?.({
      ids: [], byId: {}, current: view.rootSessionId,
    }) ?? { ids: [], byId: {}, current: view.rootSessionId }) as never,
    useProjection: (() => undefined) as never,
    load,
    updateNodeProfile: action,
    configureVerification: action,
    startNode: action,
    retryNode: action,
    approveNode: action,
    requestChanges: action,
    blockNode: action,
    cancelNode: action,
    openSession: vi.fn(),
    t,
    viewRequest: null,
    openView: vi.fn(),
    completeViewRequest: vi.fn(),
    renderSlot: vi.fn(() => null),
    SessionProvider: ({ children }: { readonly children: ReactNode }): ReactNode => children,
    ...overrides,
  } as unknown as DiorKanbanProps
}

describe('Dior Kanban interactions', () => {
  it('renders empty, remote-error, thrown-error, and explicit refresh states', async () => {
    const emptyLoad = vi.fn(async () => ok<DiorControllerView | undefined>(undefined))
    render(<DiorKanban {...props(makeView(), { load: emptyLoad })} />)
    expect(await screen.findByText('目前工作階段沒有 Dior-agent 執行。')).toBeTruthy()

    cleanup()
    render(<DiorKanban {...props(makeView(), {
      load: vi.fn(async () => rejected('permission denied')),
    })} />)
    expect((await screen.findByRole('alert')).textContent).toContain('操作失敗：permission denied')

    cleanup()
    render(<DiorKanban {...props(makeView(), {
      load: vi.fn(async () => { throw new Error('network down') }),
    })} />)
    expect((await screen.findByRole('alert')).textContent).toContain('Error: network down')

    cleanup()
    const first = makeView()
    const second = makeView({ objective: 'Updated objective', revision: 5 })
    const load = vi.fn()
      .mockResolvedValueOnce(ok(first))
      .mockResolvedValueOnce(ok(second))
    render(<DiorKanban {...props(first, { load })} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '重新整理' }))
    expect(await screen.findByText('目標：Updated objective')).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('renders goal/core state labels and optional evidence/card facts', async () => {
    const goalStates = [
      ['active', '進行中'],
      ['paused', '已暫停'],
      ['blocked', '已暫停'],
      ['complete', '已完成'],
      ['unknown', '無法使用'],
    ] as const
    for (const [goalPhase, label] of goalStates) {
      cleanup()
      const current = makeView({
        goalCurrent: { id: 'goal-1' as never, revision: 2, phase: goalPhase },
        goalCompleted: false,
        objective: goalPhase,
      })
      render(<DiorKanban {...props(current)} />)
      expect(await screen.findByText(`Goal 狀態：${label}`)).toBeTruthy()
    }
    const coreStates = [
      ['provisioning', '準備中'],
      ['ready', '就緒'],
      ['failed', '失敗'],
      ['interrupted', '已中斷'],
    ] as const
    for (const [coreState, label] of coreStates) {
      cleanup()
      const current = makeView({ coreStatus: coreState, objective: coreState })
      render(<DiorKanban {...props(current)} />)
      expect(await screen.findByText(`核心狀態：${label}`)).toBeTruthy()
    }
    cleanup()
    const detailed = singleNodeView('review', 'completed', {
      currentAttemptId: 'attempt-2' as never,
      decision: 'pass',
      summary: 'Review completed',
    })
    render(<DiorKanban {...props(detailed)} />)
    expect(await screen.findByText('摘要：Review completed')).toBeTruthy()
    expect(screen.getByText('嘗試識別碼 attempt-2')).toBeTruthy()
    expect(screen.getByText('決定：pass')).toBeTruthy()

    cleanup()
    const noEvidenceView = makeView({ nodes: [specSnapshot('plan', 'completed')] })
    const { hostEvidence: omittedEvidence, ...noEvidenceBase } = noEvidenceView
    void omittedEvidence
    const noEvidence = { ...noEvidenceBase }
    render(<DiorKanban {...props(noEvidence)} />)
    expect(await screen.findByText('尚無摘要')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Host 證據' })).toBeNull()

    cleanup()
    const optionalCard = makeView({
      nodes: [specSnapshot('host_verify', 'cancelled', { summary: '   ' })],
      taskCurrent: [],
      hostEvidence: { nodeId: 'host_verify' as DiorNodeId, worktreePassed: true, artifactPassed: true, hostPassed: true, failureCodes: [] },
    })
    render(<DiorKanban {...props(optionalCard, { createMemoryCandidate: vi.fn(async () => ok({} as never)) })} />)
    expect(await screen.findByTestId('dior-card-host_verify')).toBeTruthy()
    expect(screen.getAllByText('已取消').length).toBeGreaterThan(0)
    expect(screen.getByText('未就緒')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '建立學習候選' })).toBeNull()
    expect(screen.queryByText('失敗代碼：')).toBeNull()
  })

  it('creates a learning candidate from a Review card and retains the displayed source', async () => {
    const current = singleNodeView('review', 'completed', { summary: 'Use this review fact' })
    const candidate = makeCandidate({ revision: 1, content: 'Use this review fact', contentSha256: 'hash' })
    const createMemoryCandidate = vi.fn(async () => ok(candidate))
    render(<DiorKanban {...props(current, { createMemoryCandidate })} />)
    expect(await screen.findByRole('button', { name: '建立學習候選' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '建立學習候選' }))
    await waitFor(() => {
      expect(createMemoryCandidate).toHaveBeenCalledWith({
        content: 'Use this review fact', file: 'MEMORY.md', origin: 'review',
      })
    })

    cleanup()
    const host = singleNodeView('host_verify', 'failed', { summary: 'Host learning' })
    const createHostCandidate = vi.fn(async () => ok(candidate))
    render(<DiorKanban {...props(host, { createMemoryCandidate: createHostCandidate })} />)
    fireEvent.click(await screen.findByRole('button', { name: '建立學習候選' }))
    await waitFor(() => {
      expect(createHostCandidate).toHaveBeenCalledWith({
        content: 'Host learning', file: 'MEMORY.md', origin: 'host_verify',
      })
    })
  })

  it('reports a rejected and a thrown create-candidate outcome', async () => {
    const current = singleNodeView('review', 'completed', { summary: 'Review learning' })
    render(<DiorKanban {...props(current, {
      createMemoryCandidate: vi.fn(async () => rejected('candidate denied')),
    })} />)
    fireEvent.click(await screen.findByRole('button', { name: '建立學習候選' }))
    expect((await screen.findByRole('alert')).textContent).toContain('操作失敗：candidate denied')

    cleanup()
    render(<DiorKanban {...props(current, {
      createMemoryCandidate: vi.fn(async () => { throw new Error('candidate transport down') }),
    })} />)
    fireEvent.click(await screen.findByRole('button', { name: '建立學習候選' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Error: candidate transport down')
  })

  it('suppresses a create-candidate outcome and a create-candidate throw after a session switch', async () => {
    const oldView = singleNodeView('review', 'completed', { summary: 'Review learning' })
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const deferredCreate = Promise.withResolvers<ReturnType<NonNullable<DiorKanbanProps['createMemoryCandidate']>> extends Promise<infer Result> ? Result : never>()
    const createMemoryCandidate = vi.fn(() => deferredCreate.promise)
    const { rerender } = render(<DiorKanban {...props(oldView, { createMemoryCandidate })} />)
    fireEvent.click(await screen.findByRole('button', { name: '建立學習候選' }))
    rerender(<DiorKanban {...props(newView, { createMemoryCandidate })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    deferredCreate.reject(new Error('stale create'))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('suppresses a create-candidate success resolved after the session switches', async () => {
    const oldView = singleNodeView('review', 'completed', { summary: 'Review learning' })
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const deferredCreate = Promise.withResolvers<ReturnType<NonNullable<DiorKanbanProps['createMemoryCandidate']>> extends Promise<infer Result> ? Result : never>()
    const createMemoryCandidate = vi.fn(() => deferredCreate.promise)
    const { rerender } = render(<DiorKanban {...props(oldView, { createMemoryCandidate })} />)
    fireEvent.click(await screen.findByRole('button', { name: '建立學習候選' }))
    rerender(<DiorKanban {...props(newView, { createMemoryCandidate })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    deferredCreate.resolve(ok(makeCandidate({ id: 'candidate-stale', revision: 1, content: 'Review learning', contentSha256: 'hash' })))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('runs approve, request-changes, block, cancel, retry, and reports domain errors', async () => {
    const approveView = singleNodeView('plan_audit', 'awaiting_approval')
    const approve = vi.fn(async () => ok(approveView))
    const approveLoad = vi.fn().mockResolvedValueOnce(ok(approveView)).mockResolvedValue(ok(approveView))
    render(<DiorKanban {...props(approveView, { load: approveLoad, approveNode: approve })} />)
    expect(await screen.findByRole('button', { name: '核准' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '核准' }))
    await waitFor(() => { expect(approve).toHaveBeenCalledWith({ nodeId: 'plan_audit', expectedRevision: 4 }) })
    cleanup()

    const changesView = singleNodeView('review', 'awaiting_approval')
    const requestChanges = vi.fn(async () => ok(changesView))
    render(<DiorKanban {...props(changesView, { requestChanges })} />)
    expect(await screen.findByRole('button', { name: '要求修改' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '要求修改' }))
    await waitFor(() => { expect(requestChanges).toHaveBeenCalledWith({ nodeId: 'review', expectedRevision: 4 }) })
    cleanup()

    const blockView = singleNodeView('plan', 'pending')
    const block = vi.fn(async () => ok(blockView))
    render(<DiorKanban {...props(blockView, { blockNode: block })} />)
    expect(await screen.findByRole('button', { name: '暫停' })).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: '暫停代碼' }), { target: { value: 'dependency' } })
    fireEvent.change(screen.getByRole('textbox', { name: '暫停原因' }), { target: { value: 'Needs input' } })
    fireEvent.click(screen.getByRole('button', { name: '暫停' }))
    await waitFor(() => {
      expect(block).toHaveBeenCalledWith({
        nodeId: 'plan', expectedRevision: 4, reason: { code: 'dependency', message: 'Needs input' },
      })
    })
    cleanup()

    const cancelView = singleNodeView('execute', 'running')
    const cancel = vi.fn(async () => ok(cancelView))
    render(<DiorKanban {...props(cancelView, { cancelNode: cancel })} />)
    expect(await screen.findByRole('button', { name: '取消' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => { expect(cancel).toHaveBeenCalledWith({ nodeId: 'execute', expectedRevision: 4 }) })
    cleanup()

    const retryView = singleNodeView('plan', 'failed')
    const retry = vi.fn(async () => ok(retryView))
    render(<DiorKanban {...props(retryView, { retryNode: retry })} />)
    expect(await screen.findByRole('button', { name: '重試' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '重試' }))
    await waitFor(() => { expect(retry).toHaveBeenCalledWith({ nodeId: 'plan', expectedRevision: 4 }) })
    cleanup()

    const errorView = singleNodeView('plan_audit', 'awaiting_approval')
    render(<DiorKanban {...props(errorView, {
      approveNode: vi.fn(async () => rejected('not allowed')),
    })} />)
    expect(await screen.findByRole('button', { name: '核准' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '核准' }))
    expect((await screen.findByRole('alert')).textContent).toContain('操作失敗：not allowed')
  })

  it('handles a thrown mutation and a failed authoritative reload', async () => {
    const current = singleNodeView('plan_audit', 'awaiting_approval')
    const throwing = vi.fn(async () => { throw new Error('transport down') })
    render(<DiorKanban {...props(current, { approveNode: throwing })} />)
    expect(await screen.findByRole('button', { name: '核准' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '核准' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Error: transport down')

    cleanup()
    const load = vi.fn().mockResolvedValueOnce(ok(current)).mockResolvedValueOnce(rejected('reload unavailable'))
    render(<DiorKanban {...props(current, {
      load,
      approveNode: vi.fn(async () => ok(current)),
    })} />)
    expect(await screen.findByRole('button', { name: '核准' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '核准' }))
    expect((await screen.findByRole('alert')).textContent).toContain('操作後的狀態重新載入失敗')
  })

  it('suppresses an older load after switching sessions', async () => {
    const oldView = makeView({ objective: 'Old session' })
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session' })
    const oldLoad = Promise.withResolvers<ReturnType<DiorKanbanProps['load']> extends Promise<infer Result> ? Result : never>()
    const load = vi.fn()
      .mockImplementationOnce(() => oldLoad.promise)
      .mockResolvedValueOnce(ok(newView))
    const firstProps = props(oldView, { load })
    const { rerender } = render(<DiorKanban {...firstProps} />)
    rerender(<DiorKanban {...props(newView, { load })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    oldLoad.resolve(ok(oldView))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByText('目標：Old session')).toBeNull()
  })

  it('polls a long start until running, keeps Cancel available, and refreshes terminal state', async () => {
    const initial = singleNodeView('plan', 'pending')
    const running = singleNodeView('plan', 'running')
    const completed = singleNodeView('plan', 'completed')
    const load = vi.fn()
      .mockResolvedValueOnce(ok(initial))
      .mockResolvedValueOnce(ok(running))
      .mockResolvedValueOnce(ok(completed))
    const started = Promise.withResolvers<ReturnType<DiorKanbanProps['startNode']> extends Promise<infer Result> ? Result : never>()
    const cancel = vi.fn(async () => ok(completed))
    render(<DiorKanban {...props(initial, { load, startNode: vi.fn(() => started.promise), cancelNode: cancel })} />)
    expect(await screen.findByRole('button', { name: '開始' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '開始' }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => { expect(cancel).toHaveBeenCalledWith({ nodeId: 'plan', expectedRevision: 4 }) })
    started.resolve(ok(completed))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(3) })
  })

  it('polls a retry through running and reloads once the long operation settles', async () => {
    const initial = singleNodeView('plan', 'failed')
    const running = singleNodeView('plan', 'running')
    const completed = singleNodeView('plan', 'completed')
    const load = vi.fn()
      .mockResolvedValueOnce(ok(initial))
      .mockResolvedValueOnce(ok(running))
      .mockResolvedValueOnce(ok(completed))
    const retried = Promise.withResolvers<ReturnType<DiorKanbanProps['retryNode']> extends Promise<infer Result> ? Result : never>()
    const retry = vi.fn(() => retried.promise)
    render(<DiorKanban {...props(initial, { load, retryNode: retry })} />)
    expect(await screen.findByRole('button', { name: '重試' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '重試' }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    retried.resolve(ok(completed))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(3) })
    expect(screen.queryByRole('button', { name: '重試' })).toBeNull()
  })

  it('reports a completed long operation that never became durable running', async () => {
    const current = singleNodeView('plan', 'pending')
    const load = vi.fn()
      .mockResolvedValueOnce(ok(current))
      .mockResolvedValueOnce(ok(current))
      .mockResolvedValueOnce(ok(current))
    const started = Promise.withResolvers<ReturnType<DiorKanbanProps['startNode']> extends Promise<infer Result> ? Result : never>()
    render(<DiorKanban {...props(current, { load, startNode: vi.fn(() => started.promise) })} />)
    expect(await screen.findByRole('button', { name: '開始' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '開始' }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    started.resolve(rejected('stale node'))
    expect((await screen.findByRole('alert')).textContent).toContain('狀態已變更')
    expect(load).toHaveBeenCalledTimes(3)
  })

  it('reports a failed reload after a conflicting long-node operation', async () => {
    const current = singleNodeView('plan', 'pending')
    const load = vi.fn()
      .mockResolvedValueOnce(ok(current))
      .mockResolvedValueOnce(ok(current))
      .mockResolvedValueOnce(rejected('reload also down'))
    const started = Promise.withResolvers<ReturnType<DiorKanbanProps['startNode']> extends Promise<infer Result> ? Result : never>()
    render(<DiorKanban {...props(current, { load, startNode: vi.fn(() => started.promise) })} />)
    fireEvent.click(await screen.findByRole('button', { name: '開始' }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    started.resolve(rejected('stale node'))
    expect((await screen.findByRole('alert')).textContent).toContain('操作後的狀態重新載入失敗：stale node')
  })

  it('reports a failed reload after a successful long-node operation that never observed running', async () => {
    const current = singleNodeView('plan', 'pending')
    const load = vi.fn()
      .mockResolvedValueOnce(ok(current))
      .mockResolvedValueOnce(ok(current))
      .mockResolvedValueOnce(rejected('reload down'))
    const started = Promise.withResolvers<ReturnType<DiorKanbanProps['startNode']> extends Promise<infer Result> ? Result : never>()
    render(<DiorKanban {...props(current, { load, startNode: vi.fn(() => started.promise) })} />)
    fireEvent.click(await screen.findByRole('button', { name: '開始' }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    started.resolve(ok(current))
    expect((await screen.findByRole('alert')).textContent).toContain('操作後的狀態重新載入失敗')
  })

  it('suppresses a long-node final reload resolved after the session switches', async () => {
    const oldView = singleNodeView('plan', 'pending')
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const stalledFinalReload = Promise.withResolvers<ReturnType<DiorKanbanProps['load']> extends Promise<infer Result> ? Result : never>()
    const load = vi.fn()
      .mockResolvedValueOnce(ok(oldView))
      .mockResolvedValueOnce(ok(oldView))
      .mockImplementationOnce(() => stalledFinalReload.promise)
    const started = Promise.withResolvers<ReturnType<DiorKanbanProps['startNode']> extends Promise<infer Result> ? Result : never>()
    const { rerender } = render(<DiorKanban {...props(oldView, { load, startNode: vi.fn(() => started.promise) })} />)
    fireEvent.click(await screen.findByRole('button', { name: '開始' }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    started.resolve(ok(oldView))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(3) })
    rerender(<DiorKanban {...props(newView, { load: vi.fn(async () => ok(newView)), startNode: vi.fn(() => started.promise) })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    stalledFinalReload.resolve(ok(oldView))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('uses CAS for settings, reloads conflicts, and suppresses stale session responses', async () => {
    const current = singleNodeView('plan', 'pending')
    const latest = makeView({ revision: 5, objective: 'Latest settings' })
    const load = vi.fn().mockResolvedValueOnce(ok(current)).mockResolvedValueOnce(ok(latest))
    const update = vi.fn(async () => rejected('stale revision'))
    render(<DiorKanban {...props(current, { load, updateNodeProfile: update })} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: '模型' }), { target: { value: 'model-2' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[0]!)
    expect((await screen.findByRole('alert')).textContent).toContain('狀態已變更')
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 4 }))
    expect(load).toHaveBeenCalledTimes(2)

    cleanup()
    const one = singleNodeView('plan', 'pending')
    const two = singleNodeView('plan', 'pending', { summary: 'new session' })
    const deferred = Promise.withResolvers<ReturnType<DiorKanbanProps['updateNodeProfile']> extends Promise<infer Result> ? Result : never>()
    const staleUpdate = vi.fn(() => deferred.promise)
    const firstLoad = vi.fn(async () => ok(one))
    const secondLoad = vi.fn(async () => ok(two))
    const firstProps = props(one, { load: firstLoad, updateNodeProfile: staleUpdate })
    const { rerender } = render(<DiorKanban {...firstProps} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: '模型' }), { target: { value: 'stale-model' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[0]!)
    rerender(<DiorKanban {...props(two, { load: secondLoad, updateNodeProfile: staleUpdate })} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    deferred.resolve(ok(one))
    await waitFor(() => { expect(secondLoad).toHaveBeenCalled() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('saves verification through the controller and surfaces a settings denial', async () => {
    const current = singleNodeView('plan', 'pending')
    const configured = vi.fn(async () => ok(current))
    render(<DiorKanban {...props(current, { configureVerification: configured })} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Head' }), { target: { value: 'def' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[1]!)
    await waitFor(() => { expect(configured).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 4 })) })

    cleanup()
    const denied = vi.fn(async () => rejected('settings denied'))
    render(<DiorKanban {...props(current, { updateNodeProfile: denied })} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[0]!)
    expect((await screen.findByRole('alert')).textContent).toContain('操作失敗：settings denied')
  })

  it('ignores a settings save while a node operation is still pending', async () => {
    const current = singleNodeView('plan_audit', 'awaiting_approval')
    const deferredApprove = Promise.withResolvers<ReturnType<DiorKanbanProps['approveNode']> extends Promise<infer Result> ? Result : never>()
    const approveNode = vi.fn(() => deferredApprove.promise)
    const updateNodeProfile = vi.fn(async () => ok(current))
    render(<DiorKanban {...props(current, { approveNode, updateNodeProfile })} />)
    fireEvent.click(await screen.findByRole('button', { name: '核准' }))
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[0]!)
    expect(updateNodeProfile).not.toHaveBeenCalled()
    deferredApprove.resolve(ok(current))
    await waitFor(() => { expect(approveNode).toHaveBeenCalled() })
  })

  it('reports a failed reload after a settings conflict, and after a settings success', async () => {
    const current = singleNodeView('plan', 'pending')
    const conflictLoad = vi.fn().mockResolvedValueOnce(ok(current)).mockResolvedValueOnce(rejected('reload unavailable'))
    const conflictUpdate = vi.fn(async () => rejected('stale revision'))
    render(<DiorKanban {...props(current, { load: conflictLoad, updateNodeProfile: conflictUpdate })} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: '模型' }), { target: { value: 'model-2' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[0]!)
    expect((await screen.findByRole('alert')).textContent).toContain('操作後的狀態重新載入失敗：stale revision')

    cleanup()
    const successLoad = vi.fn().mockResolvedValueOnce(ok(current)).mockResolvedValueOnce(rejected('reload unavailable'))
    const successUpdate = vi.fn(async () => ok(current))
    render(<DiorKanban {...props(current, { load: successLoad, updateNodeProfile: successUpdate })} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: '模型' }), { target: { value: 'model-2' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[0]!)
    expect((await screen.findByRole('alert')).textContent).toContain('操作後的狀態重新載入失敗')
  })

  it('suppresses a settings write outcome, its conflict reload, and its success reload after a session switch', async () => {
    const oldView = singleNodeView('plan', 'pending')
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const deferredUpdate = Promise.withResolvers<ReturnType<DiorKanbanProps['updateNodeProfile']> extends Promise<infer Result> ? Result : never>()
    const updateNodeProfile = vi.fn(() => deferredUpdate.promise)
    const { rerender } = render(<DiorKanban {...props(oldView, { updateNodeProfile })} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: '模型' }), { target: { value: 'model-2' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[0]!)
    rerender(<DiorKanban {...props(newView, { updateNodeProfile })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    deferredUpdate.resolve(rejected('stale revision'))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()

    cleanup()
    const oldConflict = singleNodeView('plan', 'pending')
    const newConflict = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const stalledReload = Promise.withResolvers<ReturnType<DiorKanbanProps['load']> extends Promise<infer Result> ? Result : never>()
    const conflictLoad = vi.fn()
      .mockResolvedValueOnce(ok(oldConflict))
      .mockImplementationOnce(() => stalledReload.promise)
    const conflictUpdate = vi.fn(async () => rejected('stale revision'))
    const rendered = render(<DiorKanban {...props(oldConflict, { load: conflictLoad, updateNodeProfile: conflictUpdate })} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: '模型' }), { target: { value: 'model-2' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[0]!)
    await waitFor(() => { expect(conflictLoad).toHaveBeenCalledTimes(2) })
    rendered.rerender(<DiorKanban {...props(newConflict, {
      load: vi.fn(async () => ok(newConflict)), updateNodeProfile: conflictUpdate,
    })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    stalledReload.resolve(ok(oldConflict))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()

    cleanup()
    const oldSuccess = singleNodeView('plan', 'pending')
    const newSuccess = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const stalledSuccessReload = Promise.withResolvers<ReturnType<DiorKanbanProps['load']> extends Promise<infer Result> ? Result : never>()
    const successLoad = vi.fn()
      .mockResolvedValueOnce(ok(oldSuccess))
      .mockImplementationOnce(() => stalledSuccessReload.promise)
    const successUpdate = vi.fn(async () => ok(oldSuccess))
    const successRendered = render(<DiorKanban {...props(oldSuccess, { load: successLoad, updateNodeProfile: successUpdate })} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: '模型' }), { target: { value: 'model-2' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[0]!)
    await waitFor(() => { expect(successLoad).toHaveBeenCalledTimes(2) })
    successRendered.rerender(<DiorKanban {...props(newSuccess, {
      load: vi.fn(async () => ok(newSuccess)), updateNodeProfile: successUpdate,
    })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    stalledSuccessReload.resolve(ok(oldSuccess))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('suppresses a settings-write throw caught after the session switches', async () => {
    const oldView = singleNodeView('plan', 'pending')
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const deferredUpdate = Promise.withResolvers<never>()
    const updateNodeProfile = vi.fn(() => deferredUpdate.promise)
    const { rerender } = render(<DiorKanban {...props(oldView, { updateNodeProfile })} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: '模型' }), { target: { value: 'model-2' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[0]!)
    rerender(<DiorKanban {...props(newView, { updateNodeProfile })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    deferredUpdate.reject(new Error('stale settings throw'))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('does not overwrite a remote settings error with a non-Error rejection, and swallows an empty-message Error', async () => {
    const current = singleNodeView('plan', 'pending')
    const nonErrorThrow = vi.fn(async () => { throw 'plain string rejection' })
    render(<DiorKanban {...props(current, { updateNodeProfile: nonErrorThrow })} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: '模型' }), { target: { value: 'model-2' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[0]!)
    await waitFor(() => { expect(nonErrorThrow).toHaveBeenCalled() })
    expect(screen.queryByRole('alert')).toBeNull()

    cleanup()
    const emptyMessageThrow = vi.fn(async () => { throw new Error('') })
    render(<DiorKanban {...props(current, { updateNodeProfile: emptyMessageThrow })} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: '模型' }), { target: { value: 'model-2' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[0]!)
    await waitFor(() => { expect(emptyMessageThrow).toHaveBeenCalled() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('accepts, rejects, and conflict-reloads memory candidates with candidate CAS', async () => {
    const current = singleNodeView('review', 'completed', { summary: 'Review learning' })
    const candidate = makeCandidate({ id: 'candidate-1', revision: 7, content: 'Review learning', contentSha256: 'hash' })
    const loadCandidates = vi.fn().mockResolvedValueOnce(ok([candidate])).mockResolvedValue(ok([]))
    const accept = vi.fn(async () => ok({ ...candidate, status: 'accepted' as const }))
    render(<DiorKanban {...props(current, { loadCandidates, acceptMemoryCandidate: accept })} />)
    expect(await screen.findByRole('button', { name: '接受候選' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '接受候選' }))
    await waitFor(() => { expect(accept).toHaveBeenCalledWith({ candidateId: 'candidate-1', expectedRevision: 7 }) })
    cleanup()

    const reject = vi.fn(async () => ok({ ...candidate, status: 'rejected' as const }))
    const rejectLoads = vi.fn().mockResolvedValueOnce(ok([candidate])).mockResolvedValue(ok([]))
    render(<DiorKanban {...props(current, { loadCandidates: rejectLoads, rejectMemoryCandidate: reject })} />)
    expect(await screen.findByRole('button', { name: '拒絕候選' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '拒絕候選' }))
    await waitFor(() => { expect(reject).toHaveBeenCalledWith({ candidateId: 'candidate-1', expectedRevision: 7 }) })
    cleanup()

    const conflictLoads = vi.fn().mockResolvedValueOnce(ok([candidate])).mockResolvedValue(ok([candidate]))
    const conflict = vi.fn(async () => rejected('candidate stale'))
    render(<DiorKanban {...props(current, { loadCandidates: conflictLoads, acceptMemoryCandidate: conflict })} />)
    expect(await screen.findByRole('button', { name: '接受候選' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '接受候選' }))
    expect((await screen.findByRole('alert')).textContent).toContain('狀態已變更')
  })

  it('reports a non-conflict candidate rejection and a failed reload after a candidate conflict', async () => {
    const current = singleNodeView('review', 'completed', { summary: 'Review learning' })
    const candidate = makeCandidate({ id: 'candidate-3', revision: 2, content: 'Candidate', contentSha256: 'hash' })
    render(<DiorKanban {...props(current, {
      loadCandidates: vi.fn(async () => ok([candidate])),
      acceptMemoryCandidate: vi.fn(async () => rejected('policy denied')),
    })} />)
    fireEvent.click(await screen.findByRole('button', { name: '接受候選' }))
    expect((await screen.findByRole('alert')).textContent).toContain('操作失敗：policy denied')

    cleanup()
    const conflictLoads = vi.fn()
      .mockResolvedValueOnce(ok([candidate]))
      .mockResolvedValueOnce(rejected('candidates offline'))
    render(<DiorKanban {...props(current, {
      loadCandidates: conflictLoads,
      acceptMemoryCandidate: vi.fn(async () => rejected('candidate stale revision')),
    })} />)
    fireEvent.click(await screen.findByRole('button', { name: '接受候選' }))
    expect((await screen.findByRole('alert')).textContent).toContain('操作後的狀態重新載入失敗：candidate stale revision')
  })

  it('reports a failed reload after a successful candidate accept', async () => {
    const current = singleNodeView('review', 'completed', { summary: 'Review learning' })
    const candidate = makeCandidate({ id: 'candidate-4', revision: 3, content: 'Candidate', contentSha256: 'hash' })
    const loadCandidates = vi.fn()
      .mockResolvedValueOnce(ok([candidate]))
      .mockResolvedValueOnce(rejected('candidates offline'))
    render(<DiorKanban {...props(current, {
      loadCandidates,
      acceptMemoryCandidate: vi.fn(async () => ok({ ...candidate, status: 'accepted' as const })),
    })} />)
    fireEvent.click(await screen.findByRole('button', { name: '接受候選' }))
    expect((await screen.findByRole('alert')).textContent).toContain('操作後的狀態重新載入失敗')
  })

  it('suppresses a candidate mutation outcome, its conflict reload, and its success reload after a session switch', async () => {
    const candidate = makeCandidate({ id: 'candidate-5', revision: 4, content: 'Candidate', contentSha256: 'hash' })
    const oldView = singleNodeView('review', 'completed', { summary: 'Review learning' })
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const deferredAccept = Promise.withResolvers<ReturnType<NonNullable<DiorKanbanProps['acceptMemoryCandidate']>> extends Promise<infer Result> ? Result : never>()
    const acceptMemoryCandidate = vi.fn(() => deferredAccept.promise)
    const firstProps = props(oldView, { loadCandidates: vi.fn(async () => ok([candidate])), acceptMemoryCandidate })
    const { rerender } = render(<DiorKanban {...firstProps} />)
    fireEvent.click(await screen.findByRole('button', { name: '接受候選' }))
    rerender(<DiorKanban {...props(newView, { loadCandidates: vi.fn(async () => ok([])), acceptMemoryCandidate })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    deferredAccept.resolve(rejected('candidate stale'))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()

    cleanup()
    const oldConflict = singleNodeView('review', 'completed', { summary: 'Review learning' })
    const newConflict = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const stalledReload = Promise.withResolvers<ReturnType<NonNullable<DiorKanbanProps['loadCandidates']>> extends Promise<infer Result> ? Result : never>()
    const conflictLoadCandidates = vi.fn()
      .mockResolvedValueOnce(ok([candidate]))
      .mockImplementationOnce(() => stalledReload.promise)
    const conflictAccept = vi.fn(async () => rejected('candidate stale'))
    const rendered = render(<DiorKanban {...props(oldConflict, {
      loadCandidates: conflictLoadCandidates, acceptMemoryCandidate: conflictAccept,
    })} />)
    fireEvent.click(await screen.findByRole('button', { name: '接受候選' }))
    await waitFor(() => { expect(conflictLoadCandidates).toHaveBeenCalledTimes(2) })
    rendered.rerender(<DiorKanban {...props(newConflict, {
      loadCandidates: vi.fn(async () => ok([])), acceptMemoryCandidate: conflictAccept,
    })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    stalledReload.resolve(ok([candidate]))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()

    cleanup()
    const oldSuccess = singleNodeView('review', 'completed', { summary: 'Review learning' })
    const newSuccess = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const stalledSuccessReload = Promise.withResolvers<ReturnType<NonNullable<DiorKanbanProps['loadCandidates']>> extends Promise<infer Result> ? Result : never>()
    const successLoadCandidates = vi.fn()
      .mockResolvedValueOnce(ok([candidate]))
      .mockImplementationOnce(() => stalledSuccessReload.promise)
    const successAccept = vi.fn(async () => ok({ ...candidate, status: 'accepted' as const }))
    const successRendered = render(<DiorKanban {...props(oldSuccess, {
      loadCandidates: successLoadCandidates, acceptMemoryCandidate: successAccept,
    })} />)
    fireEvent.click(await screen.findByRole('button', { name: '接受候選' }))
    await waitFor(() => { expect(successLoadCandidates).toHaveBeenCalledTimes(2) })
    successRendered.rerender(<DiorKanban {...props(newSuccess, {
      loadCandidates: vi.fn(async () => ok([])), acceptMemoryCandidate: successAccept,
    })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    stalledSuccessReload.resolve(ok([candidate]))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('suppresses a stale-session candidate throw and reports a fresh-session candidate throw', async () => {
    const candidate = makeCandidate({ id: 'candidate-6', revision: 5, content: 'Candidate', contentSha256: 'hash' })
    const current = singleNodeView('review', 'completed', { summary: 'Review learning' })
    render(<DiorKanban {...props(current, {
      loadCandidates: vi.fn(async () => ok([candidate])),
      acceptMemoryCandidate: vi.fn(async () => { throw new Error('candidate transport down') }),
    })} />)
    fireEvent.click(await screen.findByRole('button', { name: '接受候選' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Error: candidate transport down')

    cleanup()
    const oldView = singleNodeView('review', 'completed', { summary: 'Review learning' })
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const deferredThrow = Promise.withResolvers<never>()
    const throwingAccept = vi.fn(() => deferredThrow.promise)
    const firstProps = props(oldView, { loadCandidates: vi.fn(async () => ok([candidate])), acceptMemoryCandidate: throwingAccept })
    const { rerender } = render(<DiorKanban {...firstProps} />)
    fireEvent.click(await screen.findByRole('button', { name: '接受候選' }))
    rerender(<DiorKanban {...props(newView, { loadCandidates: vi.fn(async () => ok([])), acceptMemoryCandidate: throwingAccept })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    deferredThrow.reject(new Error('stale candidate throw'))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('handles candidate loading errors and absent candidate operations', async () => {
    const current = singleNodeView('review', 'completed', { summary: 'Review learning' })
    const candidate = makeCandidate({ id: 'candidate-2', revision: 1, content: 'Candidate', contentSha256: 'hash' })
    render(<DiorKanban {...props(current, {
      loadCandidates: vi.fn(async () => rejected('candidate unavailable')),
    })} />)
    expect((await screen.findByRole('alert')).textContent).toContain('操作失敗：candidate unavailable')

    cleanup()
    render(<DiorKanban {...props(current, {
      loadCandidates: vi.fn(async () => ok([candidate])),
    })} />)
    expect(await screen.findByRole('button', { name: '接受候選' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '接受候選' }))
    await waitFor(() => { expect(screen.getByRole('button', { name: '接受候選' })).toBeTruthy() })
  })

  it('renders every projection attempt and navigates only an existing leader Session', async () => {
    const current = singleNodeView('execute', 'running', { leaderRunId: 'leader-1', nodeRunId: 'run-current', workflowRunId: 'workflow-current' })
    const openSession = vi.fn()
    const projection = {
      rootSessionId: current.rootSessionId,
      runs: [
        { id: 'run-1', nodeId: 'execute', taskId: 'task-execute', attemptId: 'attempt-1', leaderRunId: 'leader-1', workflowRunId: 'workflow-1' },
        { id: 'run-2', nodeId: 'execute', taskId: 'task-execute', attemptId: 'attempt-2', workflowRunId: 'workflow-2' },
      ],
    }
    const sessions = ((selector?: (state: unknown) => unknown) => selector?.({
      ids: ['leader-1'], byId: { 'leader-1': {} }, current: current.rootSessionId,
    }) ?? { ids: ['leader-1'], byId: { 'leader-1': {} }, current: current.rootSessionId }) as never
    render(<DiorKanban {...props(current, {
      openSession,
      useSessions: sessions,
      useProjection: () => projection,
    })} />)
    expect(await screen.findByText('Node execute · attempt-1')).toBeTruthy()
    expect(screen.getByText('Node execute · attempt-2')).toBeTruthy()
    expect(screen.getByText('workflow-2')).toBeTruthy()
    const leader = screen.getByRole('button', { name: '開啟 DSH Session leader-1' })
    fireEvent.click(leader)
    expect(openSession).toHaveBeenCalledWith('leader-1')
    for (const lane of ['pending', 'ready', 'running', 'blocked', 'completed']) {
      expect(screen.getByTestId(`dior-lane-${lane}`)).toBeTruthy()
    }
  })

  it('renders without the node-run projection when useProjection is not supplied', async () => {
    const current = singleNodeView('execute', 'running', { leaderRunId: 'leader-1' })
    // The slot host supplies props dynamically; a host without the projection selector omits the statically-required prop.
    const { useProjection: _omitted, ...withoutProjection } = props(current, {})
    render(<DiorKanban {...(withoutProjection as DiorKanbanProps)} />)
    expect(await screen.findByText('目標：Ship feature')).toBeTruthy()
    expect(screen.getByText('leader-1')).toBeTruthy()
  })

  it('ignores an action on one card while another card operation is still pending', async () => {
    const current = makeView({
      nodes: [
        specSnapshot('plan', 'pending'),
        specSnapshot('plan_audit', 'awaiting_approval', { taskId: 'task-audit' as never }),
      ],
      taskCurrent: [
        { id: 'task-plan' as never, revision: 1, status: 'pending', ready: true },
        { id: 'task-audit' as never, revision: 1, status: 'pending', ready: true },
      ],
    })
    const deferredApprove = Promise.withResolvers<ReturnType<DiorKanbanProps['approveNode']> extends Promise<infer Result> ? Result : never>()
    const approveNode = vi.fn(() => deferredApprove.promise)
    const startNode = vi.fn(async () => ok(current))
    render(<DiorKanban {...props(current, { approveNode, startNode })} />)
    fireEvent.click(await screen.findByRole('button', { name: '核准' }))
    fireEvent.click(screen.getByRole('button', { name: '開始' }))
    expect(startNode).not.toHaveBeenCalled()
    deferredApprove.resolve(ok(current))
    await waitFor(() => { expect(approveNode).toHaveBeenCalled() })
  })

  it('surfaces a rejected long-node operation once it settles without ever running', async () => {
    const current = singleNodeView('plan', 'pending')
    const load = vi.fn(async () => ok(current))
    const startNode = vi.fn(async () => { throw new Error('transport reset') })
    render(<DiorKanban {...props(current, { load, startNode })} />)
    fireEvent.click(await screen.findByRole('button', { name: '開始' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Error: transport reset')
  })

  it('suppresses a long-node completion after the session switches mid-poll', async () => {
    const oldView = singleNodeView('plan', 'pending')
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const started = Promise.withResolvers<ReturnType<DiorKanbanProps['startNode']> extends Promise<infer Result> ? Result : never>()
    const load = vi.fn(async () => ok(oldView))
    const newLoad = vi.fn(async () => ok(newView))
    const startNode = vi.fn(() => started.promise)
    const firstProps = props(oldView, { load, startNode })
    const { rerender } = render(<DiorKanban {...firstProps} />)
    fireEvent.click(await screen.findByRole('button', { name: '開始' }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    rerender(<DiorKanban {...props(newView, { load: newLoad, startNode })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    // Let the 250ms node-poll interval elapse for real so the suspended poll
    // loop wakes, re-checks its session/generation guard, and exits quietly
    // instead of resuming the superseded operation against the new session.
    await new Promise((resolve) => { setTimeout(resolve, 400) })
    expect(screen.getByText('目標：New session')).toBeTruthy()
    expect(newLoad.mock.calls.length).toBeLessThanOrEqual(1)
    started.resolve(ok(oldView))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
  }, 20_000)

  it('suppresses a refresh throw superseded by a session switch', async () => {
    const oldView = singleNodeView('plan', 'pending')
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const stalledLoad = Promise.withResolvers<never>()
    const load = vi.fn(() => stalledLoad.promise)
    const { rerender } = render(<DiorKanban {...props(oldView, { load })} />)
    rerender(<DiorKanban {...props(newView, { load: vi.fn(async () => ok(newView)) })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    stalledLoad.reject(new Error('stale request'))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('suppresses a candidate load resolved after the session switches', async () => {
    const current = singleNodeView('review', 'completed', { summary: 'Review learning' })
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const stalledCandidates = Promise.withResolvers<ReturnType<NonNullable<DiorKanbanProps['loadCandidates']>> extends Promise<infer Result> ? Result : never>()
    const firstProps = props(current, { loadCandidates: vi.fn(() => stalledCandidates.promise) })
    const { rerender } = render(<DiorKanban {...firstProps} />)
    rerender(<DiorKanban {...props(newView, { loadCandidates: vi.fn(async () => ok([])) })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    stalledCandidates.resolve(ok([]))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reports a candidate-load throw and suppresses one superseded by a session switch', async () => {
    const current = singleNodeView('review', 'completed', { summary: 'Review learning' })
    render(<DiorKanban {...props(current, {
      loadCandidates: vi.fn(async () => { throw new Error('candidates offline') }),
    })} />)
    expect((await screen.findByRole('alert')).textContent).toContain('Error: candidates offline')

    cleanup()
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const stalledCandidates = Promise.withResolvers<never>()
    const firstProps = props(current, { loadCandidates: vi.fn(() => stalledCandidates.promise) })
    const { rerender } = render(<DiorKanban {...firstProps} />)
    rerender(<DiorKanban {...props(newView, { loadCandidates: vi.fn(async () => ok([])) })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    stalledCandidates.reject(new Error('stale candidates'))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('suppresses a stale-session approve outcome and a stale-session catch after a switch', async () => {
    const oldView = singleNodeView('plan_audit', 'awaiting_approval')
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const deferred = Promise.withResolvers<ReturnType<DiorKanbanProps['approveNode']> extends Promise<infer Result> ? Result : never>()
    const approveNode = vi.fn(() => deferred.promise)
    const firstProps = props(oldView, { approveNode })
    const { rerender } = render(<DiorKanban {...firstProps} />)
    fireEvent.click(await screen.findByRole('button', { name: '核准' }))
    rerender(<DiorKanban {...props(newView, { approveNode })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    deferred.resolve(ok(oldView))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()

    cleanup()
    const throwingView = singleNodeView('plan_audit', 'awaiting_approval')
    const anotherView = makeView({ rootSessionId: 'session-3' as never, objective: 'Another session', nodes: [specSnapshot('plan', 'pending')] })
    const throwingDeferred = Promise.withResolvers<never>()
    const throwingApprove = vi.fn(() => throwingDeferred.promise)
    const throwingProps = props(throwingView, { approveNode: throwingApprove })
    const rendered = render(<DiorKanban {...throwingProps} />)
    fireEvent.click(await screen.findByRole('button', { name: '核准' }))
    rendered.rerender(<DiorKanban {...props(anotherView, { approveNode: throwingApprove })} />)
    expect(await screen.findByText('目標：Another session')).toBeTruthy()
    throwingDeferred.reject(new Error('stale approve failure'))
    await waitFor(() => { expect(screen.getByText('目標：Another session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reports a failed reload after a conflicting approve without changing the conflict notice', async () => {
    const current = singleNodeView('plan_audit', 'awaiting_approval')
    const load = vi.fn().mockResolvedValueOnce(ok(current)).mockResolvedValueOnce(rejected('reload also down'))
    const approveNode = vi.fn(async () => rejected('stale revision'))
    render(<DiorKanban {...props(current, { load, approveNode })} />)
    fireEvent.click(await screen.findByRole('button', { name: '核准' }))
    expect((await screen.findByRole('alert')).textContent).toContain('操作後的狀態重新載入失敗：stale revision')
  })

  it('suppresses a conflict reload resolved after the session switches mid-approve', async () => {
    const oldView = singleNodeView('plan_audit', 'awaiting_approval')
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const stalledReload = Promise.withResolvers<ReturnType<DiorKanbanProps['load']> extends Promise<infer Result> ? Result : never>()
    const load = vi.fn()
      .mockResolvedValueOnce(ok(oldView))
      .mockImplementationOnce(() => stalledReload.promise)
    const approveNode = vi.fn(async () => rejected('stale revision'))
    const { rerender } = render(<DiorKanban {...props(oldView, { load, approveNode })} />)
    fireEvent.click(await screen.findByRole('button', { name: '核准' }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    rerender(<DiorKanban {...props(newView, { load: vi.fn(async () => ok(newView)), approveNode })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    stalledReload.resolve(ok(oldView))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('suppresses a successful-approve reload resolved after the session switches', async () => {
    const oldView = singleNodeView('plan_audit', 'awaiting_approval')
    const newView = makeView({ rootSessionId: 'session-2' as never, objective: 'New session', nodes: [specSnapshot('plan', 'pending')] })
    const stalledReload = Promise.withResolvers<ReturnType<DiorKanbanProps['load']> extends Promise<infer Result> ? Result : never>()
    const load = vi.fn()
      .mockResolvedValueOnce(ok(oldView))
      .mockImplementationOnce(() => stalledReload.promise)
    const approveNode = vi.fn(async () => ok(oldView))
    const { rerender } = render(<DiorKanban {...props(oldView, { load, approveNode })} />)
    fireEvent.click(await screen.findByRole('button', { name: '核准' }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    rerender(<DiorKanban {...props(newView, { load: vi.fn(async () => ok(newView)), approveNode })} />)
    expect(await screen.findByText('目標：New session')).toBeTruthy()
    stalledReload.resolve(ok(oldView))
    await waitFor(() => { expect(screen.getByText('目標：New session')).toBeTruthy() })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reports a non-conflict approve rejection distinctly from a conflict', async () => {
    const current = singleNodeView('plan_audit', 'awaiting_approval')
    render(<DiorKanban {...props(current, {
      approveNode: vi.fn(async () => rejected('policy denied')),
    })} />)
    fireEvent.click(await screen.findByRole('button', { name: '核准' }))
    expect((await screen.findByRole('alert')).textContent).toContain('操作失敗：policy denied')
  })

  it('reports a failed authoritative reload after a successful approve', async () => {
    const current = singleNodeView('plan_audit', 'awaiting_approval')
    const load = vi.fn().mockResolvedValueOnce(ok(current)).mockResolvedValueOnce(rejected('reload down'))
    render(<DiorKanban {...props(current, { load, approveNode: vi.fn(async () => ok(current)) })} />)
    fireEvent.click(await screen.findByRole('button', { name: '核准' }))
    expect((await screen.findByRole('alert')).textContent).toContain('操作後的狀態重新載入失敗')
  })
})
