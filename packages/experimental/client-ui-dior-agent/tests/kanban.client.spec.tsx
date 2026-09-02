// @vitest-environment jsdom
import { useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { DiorKanban } from '../src/client/DiorKanban.tsx'
import { diamondView, linearView, node, props, specNode, view } from './fixture.client.ts'

afterEach(cleanup)

describe('Dior board', () => {
  it('renders the five state lanes with membership derived from node state', async () => {
    render(<DiorKanban {...props(diamondView())} />)
    await screen.findByText('執行 run-1')
    expect(within(screen.getByTestId('dior-lane-completed')).getByTestId('dior-card-plan')).toBeTruthy()
    expect(within(screen.getByTestId('dior-lane-running')).getByTestId('dior-card-left')).toBeTruthy()
    expect(within(screen.getByTestId('dior-lane-ready')).getByTestId('dior-card-right')).toBeTruthy()
    expect(within(screen.getByTestId('dior-lane-pending')).getByTestId('dior-card-review')).toBeTruthy()
    expect(within(screen.getByTestId('dior-lane-blocked')).queryByRole('article')).toBeNull()
  })

  it('renders the DAG view alongside the board', async () => {
    render(<DiorKanban {...props(diamondView())} />)
    await screen.findByText('執行 run-1')
    expect(screen.getByTestId('dior-graph-node-review')).toBeTruthy()
    expect(screen.getByTestId('dior-edge-left-review')).toBeTruthy()
  })

  it('shows the workflow definition, selection reason, and run state', async () => {
    render(<DiorKanban {...props(linearView())} />)
    expect(await screen.findByText('工作流程定義：bug-fix')).toBeTruthy()
    expect(screen.getByText('選擇原因：defect keywords matched')).toBeTruthy()
    expect(screen.getByText('執行狀態：執行中')).toBeTruthy()
  })

  it('names the blocked reason when the run is paused', async () => {
    render(<DiorKanban {...props(linearView({ runState: 'blocked', blockedReason: 'git-failure' }))} />)
    expect(await screen.findByText('暫停原因：Git 操作失敗')).toBeTruthy()
  })

  it('renders each node kind, profile, and its declared dependencies', async () => {
    render(<DiorKanban {...props(linearView())} />)
    await screen.findByText('執行 run-1')
    const card = screen.getByTestId('dior-card-execute')
    expect(within(card).getByText('節點種類：Execute')).toBeTruthy()
    expect(within(card).getByText('相依於：plan')).toBeTruthy()
    expect(within(card).getByText('模型：model')).toBeTruthy()
    expect(within(card).getByText('推理等級：high')).toBeTruthy()
    expect(within(card).getByText('會修改工作樹')).toBeTruthy()
    expect(within(screen.getByTestId('dior-card-plan')).getByText('沒有相依項')).toBeTruthy()
  })

  it('marks a conditional node so a reader knows it may not run', async () => {
    const current = view(
      [node({ id: 'security' as never, kind: 'security_review' })],
      [specNode({ id: 'security' as never, kind: 'security_review', conditional: true, title: 'Security review' })],
    )
    render(<DiorKanban {...props(current)} />)
    expect(await screen.findByText('條件節點')).toBeTruthy()
  })

  it('renders Host evidence with the node that produced it', async () => {
    const current = linearView({
      hostEvidence: {
        nodeId: 'review' as never,
        worktreePassed: true,
        artifactPassed: false,
        hostPassed: true,
        failureCodes: ['artifact-missing'],
      },
    })
    render(<DiorKanban {...props(current)} />)
    expect(await screen.findByText('節點 review')).toBeTruthy()
    expect(screen.getByText('失敗代碼：artifact-missing')).toBeTruthy()
  })

  it('states each Git fact is unavailable rather than implying success', async () => {
    render(<DiorKanban {...props(linearView())} />)
    expect(await screen.findByText('尚未觀察到工作樹。')).toBeTruthy()
    expect(screen.getByText('尚未提交。')).toBeTruthy()
    expect(screen.getByText('尚未推送。')).toBeTruthy()
    expect(screen.getByText('尚未開啟 Pull Request。')).toBeTruthy()
  })

  it('renders observed worktree, commit, push, and PR facts', async () => {
    const current = linearView({
      gitEvidence: {
        worktree: { path: '/repo/wt', branch: 'topic' },
        commit: { sha: 'abc1234', alreadyPresent: false },
        push: { ref: 'refs/heads/topic', remoteHead: 'abc1234' },
        pullRequest: { url: 'https://github.com/o/r/pull/7' },
      },
    })
    render(<DiorKanban {...props(current)} />)
    await screen.findByText('執行 run-1')
    expect(screen.getByText('工作樹：/repo/wt')).toBeTruthy()
    expect(screen.getByText('分支：topic')).toBeTruthy()
    expect(screen.getByText('Commit abc1234')).toBeTruthy()
    expect(screen.getByText('已推送 refs/heads/topic')).toBeTruthy()
    expect(screen.getByText('遠端 head：abc1234')).toBeTruthy()
    const link = screen.getByRole('link', { name: '開啟 Pull Request' })
    expect(link.getAttribute('href')).toBe('https://github.com/o/r/pull/7')
  })

  it('marks an already-present commit as the idempotent replay it was', async () => {
    const current = linearView({
      gitEvidence: {
        worktree: { path: '/repo/wt', branch: null },
        commit: { sha: 'abc1234', alreadyPresent: true },
        push: { ref: 'refs/heads/topic', remoteHead: null },
        pullRequest: null,
      },
    })
    render(<DiorKanban {...props(current)} />)
    await screen.findByText('執行 run-1')
    expect(screen.getByText('已存在（重播時未重複提交）')).toBeTruthy()
    expect(screen.getByText('分支：未附加至分支')).toBeTruthy()
    expect(screen.getByText('遠端 head：無資料')).toBeTruthy()
    expect(screen.getByText('尚未開啟 Pull Request。')).toBeTruthy()
  })

  it('renders one receipt row per kind with its failure codes as chips', async () => {
    const current = linearView({
      receipts: [
        { kind: 'test', passed: false, producingAttemptId: 'a1' as never, failureCodes: ['exit-1', 'contradiction'] },
        { kind: 'typecheck', passed: true, producingAttemptId: 'a2' as never, failureCodes: [] },
      ],
    })
    render(<DiorKanban {...props(current)} />)
    await screen.findByText('執行 run-1')
    const test = screen.getByTestId('dior-receipt-test')
    expect(within(test).getByText('Test')).toBeTruthy()
    expect(within(test).getByText('失敗')).toBeTruthy()
    expect(within(test).getByText('exit-1')).toBeTruthy()
    expect(within(test).getByText('contradiction')).toBeTruthy()
    expect(within(test).getByText('嘗試 a1')).toBeTruthy()
    expect(within(screen.getByTestId('dior-receipt-typecheck')).getByText('通過')).toBeTruthy()
  })

  it('labels every verification kind a receipt may carry', async () => {
    const kinds = ['host_verify', 'security_review', 'test', 'build', 'lint', 'typecheck'] as const
    const current = linearView({
      receipts: kinds.map((kind, index) => ({
        kind,
        passed: true,
        producingAttemptId: `a${index}` as never,
        failureCodes: [],
      })),
    })
    render(<DiorKanban {...props(current)} />)
    await screen.findByText('執行 run-1')
    for (const kind of kinds) {
      expect(screen.getByTestId(`dior-receipt-${kind}`)).toBeTruthy()
    }
  })

  it('reports an absent receipt list rather than an empty panel', async () => {
    render(<DiorKanban {...props(linearView())} />)
    expect(await screen.findByText('尚未記錄任何驗證憑證。')).toBeTruthy()
  })

  it('reports an empty receipt list the same way', async () => {
    render(<DiorKanban {...props(linearView({ receipts: [] }))} />)
    expect(await screen.findByText('尚未記錄任何驗證憑證。')).toBeTruthy()
  })

  it('dispatches Start against the node id and the visible revision', async () => {
    const current = linearView()
    const running = {
      ...current,
      nodes: current.nodes.map(entry => entry.id === 'execute' ? { ...entry, status: 'running' as const } : entry),
    }
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: current })
      .mockResolvedValue({ ok: true as const, value: running })
    const started = Promise.withResolvers<{ readonly ok: true; readonly value: typeof current }>()
    const startNode = vi.fn(() => started.promise)
    render(<DiorKanban {...props(current, { load, startNode })} />)
    await screen.findByText('執行 run-1')
    fireEvent.click(screen.getByRole('button', { name: '開始' }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    expect(startNode).toHaveBeenCalledWith({ nodeId: 'execute', expectedRevision: 4 })
    started.resolve({ ok: true, value: running })
  })

  it('reloads and reports a conflict when a control is refused as stale', async () => {
    const current = linearView({
      nodes: [
        node({ id: 'plan' as never, kind: 'plan', status: 'completed' }),
        node({ id: 'execute' as never, kind: 'execute', status: 'completed' }),
        node({ id: 'review' as never, kind: 'review', status: 'awaiting_approval' }),
      ],
    })
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: current })
      .mockResolvedValue({ ok: true as const, value: { ...current, revision: 5 } })
    const approveNode = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'dior-controller-rejected' as const, message: 'stale revision' },
    }))
    render(<DiorKanban {...props(current, { load, approveNode })} />)
    await screen.findByText('執行 run-1')
    fireEvent.click(screen.getByRole('button', { name: '核准' }))
    expect(await screen.findByText('狀態已變更，已重新載入最新狀態。')).toBeTruthy()
    expect(approveNode).toHaveBeenCalledWith({ nodeId: 'review', expectedRevision: 4 })
  })

  it('dispatches Cancel and Request-Changes through their own Remote faces', async () => {
    const current = linearView({
      nodes: [
        node({ id: 'plan' as never, kind: 'plan', status: 'completed' }),
        node({ id: 'execute' as never, kind: 'execute', status: 'running' }),
        node({ id: 'review' as never, kind: 'review', status: 'awaiting_approval' }),
      ],
    })
    const bound = props(current)
    render(<DiorKanban {...bound} />)
    await screen.findByText('執行 run-1')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => { expect(bound.cancelNode).toHaveBeenCalledWith({ nodeId: 'execute', expectedRevision: 4 }) })
    fireEvent.click(screen.getByRole('button', { name: '要求修改' }))
    await waitFor(() => { expect(bound.requestChanges).toHaveBeenCalledWith({ nodeId: 'review', expectedRevision: 4 }) })
  })

  it('dispatches Pause with the operator-entered reason', async () => {
    const current = linearView()
    const bound = props(current)
    render(<DiorKanban {...bound} />)
    await screen.findByText('執行 run-1')
    const card = screen.getByTestId('dior-card-execute')
    fireEvent.change(within(card).getByLabelText('暫停代碼'), { target: { value: 'needs-input' } })
    fireEvent.change(within(card).getByLabelText('暫停原因'), { target: { value: 'waiting on the operator' } })
    fireEvent.click(within(card).getByRole('button', { name: '暫停' }))
    await waitFor(() => {
      expect(bound.blockNode).toHaveBeenCalledWith({
        nodeId: 'execute',
        expectedRevision: 4,
        reason: { code: 'needs-input', message: 'waiting on the operator' },
      })
    })
  })

  it('renders a state dot for every node status', async () => {
    const statuses = ['pending', 'running', 'awaiting_approval', 'completed', 'changes_requested', 'blocked', 'failed', 'cancelled'] as const
    const current = view(
      statuses.map((status, index) => node({ id: `n${index}` as never, status })),
      statuses.map((_, index) => specNode({ id: `n${index}` as never, title: `Node ${index}` })),
    )
    render(<DiorKanban {...props(current)} />)
    await screen.findByText('執行 run-1')
    for (const [index] of statuses.entries()) {
      expect(screen.getByTestId(`dior-card-n${index}`)).toBeTruthy()
    }
  })

  it('reports no run when the controller has none for the session', async () => {
    const load = vi.fn(async () => ({ ok: true as const, value: undefined }))
    render(<DiorKanban {...props(linearView(), { load })} />)
    expect(await screen.findByText('目前工作階段沒有 Dior-agent 執行。')).toBeTruthy()
  })

  it('surfaces a rejected load as a remote error', async () => {
    const load = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'dior-controller-rejected' as const, message: 'not ready' },
    }))
    render(<DiorKanban {...props(linearView(), { load })} />)
    expect(await screen.findByRole('alert')).toBeTruthy()
  })

  it('reloads without a click when the pushed controller projection revision advances', async () => {
    const current = linearView()
    const advanced = { ...current, revision: 5 }
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: current })
      .mockResolvedValue({ ok: true as const, value: advanced })
    let pushedRevision = current.revision
    const useProjection = ((key: string) => key === 'diorController'
      ? { rootSessionId: current.rootSessionId, run: { revision: pushedRevision } }
      : undefined) as never
    const { rerender } = render(<DiorKanban {...props(current, { load, useProjection })} />)
    expect(await screen.findByText('執行版本 4')).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(1)
    pushedRevision = 5
    rerender(<DiorKanban {...props(current, { load, useProjection })} />)
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    expect(await screen.findByText('執行版本 5')).toBeTruthy()
  })

  it('does not reload when the pushed controller projection revision does not advance', async () => {
    const current = linearView()
    const load = vi.fn(async () => ({ ok: true as const, value: current }))
    const useProjection = ((key: string) => key === 'diorController'
      ? { rootSessionId: current.rootSessionId, run: { revision: current.revision } }
      : undefined) as never
    const { rerender } = render(<DiorKanban {...props(current, { load, useProjection })} />)
    expect(await screen.findByText('執行版本 4')).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(1)
    rerender(<DiorKanban {...props(current, { load, useProjection })} />)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('lets an in-flight node operation own the reload while its revision push arrives', async () => {
    const current = linearView()
    // The poll loop's own refresh() calls hang here for the assertion window, so any
    // load() call observed during that window can only have come from the projection effect.
    const stalledLoad = Promise.withResolvers<{ readonly ok: true; readonly value: typeof current }>()
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: current })
      .mockImplementation(async () => stalledLoad.promise)
    const started = Promise.withResolvers<{ readonly ok: true; readonly value: typeof current }>()
    const startNode = vi.fn(() => started.promise)
    let pushedRevision = current.revision
    const useProjection = ((key: string) => key === 'diorController'
      ? { rootSessionId: current.rootSessionId, run: { revision: pushedRevision } }
      : undefined) as never
    const { rerender } = render(<DiorKanban {...props(current, { load, startNode, useProjection })} />)
    await screen.findByText('執行 run-1')
    fireEvent.click(screen.getByRole('button', { name: '開始' }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) }) // mount load + the poll loop's first refresh
    const loadCallsBeforePush = load.mock.calls.length
    pushedRevision = 5
    rerender(<DiorKanban {...props(current, { load, startNode, useProjection })} />)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(load).toHaveBeenCalledTimes(loadCallsBeforePush)
    stalledLoad.resolve({ ok: true, value: current })
    started.resolve({ ok: true, value: current })
  })

  it('reloads from the root session projection face on a subagent (node) tab', async () => {
    // dior/control events append only to the ROOT session's log, so a subagent-tab
    // binding's own `diorController` projection never carries a run — this asserts
    // rootProjections is what drives the reload, not a same-key useProjection fallback.
    const current = linearView()
    const advanced = { ...current, revision: 5 }
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: current })
      .mockResolvedValue({ ok: true as const, value: advanced })
    // The subagent tab's own current-session projection never carries a run.
    const useProjection = ((key: string) => key === 'diorController'
      ? { rootSessionId: current.rootSessionId, run: null }
      : undefined) as never
    const subscribers = new Set<() => void>()
    // useSyncExternalStore requires a stable getSnapshot() reference until the store
    // actually changes; a fresh object per call trips React's "cache the snapshot" check.
    let snapshot = { rootSessionId: current.rootSessionId, run: { revision: current.revision } }
    const diorControllerFace = {
      getSnapshot: () => snapshot,
      subscribe: (fn: () => void) => { subscribers.add(fn); return () => subscribers.delete(fn) },
    }
    const emptyFace = { getSnapshot: () => undefined, subscribe: () => () => {} }
    const rootFace = { faceOf: (key: string) => key === 'diorController' ? diorControllerFace : emptyFace } as never
    const rootProjections = () => rootFace
    render(<DiorKanban {...props(current, { load, useProjection, rootProjections })} />)
    expect(await screen.findByText('執行版本 4')).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(1)
    snapshot = { rootSessionId: current.rootSessionId, run: { revision: 5 } }
    for (const fn of subscribers) fn()
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    expect(await screen.findByText('執行版本 5')).toBeTruthy()
  })

  it('re-resolves rootProjections every render, picking up a root binding that arrives after mount', async () => {
    // The registration adapter's inject() output is cached per Session binding for its
    // whole lifetime (scoped-slots.tsx), so rootProjections must be called fresh each
    // render rather than snapshotted once — otherwise a tab opened before the root
    // binding loaded would fall back to useProjection forever, silently reviving the
    // original stale-board bug on exactly that tab.
    const current = linearView()
    const advanced = { ...current, revision: 5 }
    const load = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: current })
      .mockResolvedValue({ ok: true as const, value: advanced })
    const useProjection = ((key: string) => key === 'diorController'
      ? { rootSessionId: current.rootSessionId, run: null }
      : undefined) as never
    const subscribers = new Set<() => void>()
    const pushedSnapshot = { rootSessionId: current.rootSessionId, run: { revision: 5 } }
    const diorControllerFace = {
      getSnapshot: () => pushedSnapshot,
      subscribe: (fn: () => void) => { subscribers.add(fn); return () => subscribers.delete(fn) },
    }
    const emptyFace = { getSnapshot: () => undefined, subscribe: () => () => {} }
    const rootFace = { faceOf: (key: string) => key === 'diorController' ? diorControllerFace : emptyFace } as never
    // The sessions store: a real subscribe/getSnapshot pair so a "list changed"
    // notification forces DiorKanban to re-render (and so re-call rootProjections)
    // exactly the way a real root-binding arrival would, through the same
    // useSessions seat DiorKanban already reads on every render.
    const sessionsSubscribers = new Set<() => void>()
    let sessionsSnapshot = { ids: [], byId: {}, current: current.rootSessionId }
    const useSessions = ((selector: (state: typeof sessionsSnapshot) => unknown) => {
      const state = useSyncExternalStore(
        (fn) => { sessionsSubscribers.add(fn); return () => sessionsSubscribers.delete(fn) },
        () => sessionsSnapshot,
      )
      return selector(state)
    }) as never
    // rootProjections resolves to undefined until the root binding "arrives" (flipped
    // by the sessions-list notification below), simulating the subagent-tab race.
    let rootBindingLoaded = false
    const rootProjections = () => rootBindingLoaded ? rootFace : undefined
    render(<DiorKanban {...props(current, { load, useProjection, rootProjections, useSessions })} />)
    expect(await screen.findByText('執行版本 4')).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(1)
    rootBindingLoaded = true
    sessionsSnapshot = { ids: [], byId: {}, current: current.rootSessionId }
    for (const fn of sessionsSubscribers) fn()
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    expect(await screen.findByText('執行版本 5')).toBeTruthy()
  })
})
