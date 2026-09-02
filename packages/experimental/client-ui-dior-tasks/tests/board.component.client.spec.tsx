// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { TasksBoard, type TasksBoardProps } from '../src/client/TasksBoard.tsx'
import { TasksButton, type TasksButtonProps } from '../src/client/TasksButton.tsx'
import { zh } from '../src/client/locales.ts'
import { byId, sessionWithRun, summary } from './fixture.client.ts'

afterEach(cleanup)

const t: TasksBoardProps['t'] = (key, values) => {
  let text: string = zh[key as keyof typeof zh] ?? key
  for (const [name, value] of Object.entries(values ?? {})) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

function useSessionsOf(state: SessionListState): TasksBoardProps['useSessions'] {
  return sel => sel(state)
}

function boardProps(overrides: {
  readonly state?: SessionListState
  readonly openStore?: ReturnType<typeof createSnapshotStore<boolean>>
  readonly openSession?: (id: never) => void
} = {}): TasksBoardProps {
  const state: SessionListState = overrides.state ?? {
    ids: [], byId: {}, current: undefined, phase: 'ready', subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
  }
  const openStore = overrides.openStore ?? createSnapshotStore(true)
  return {
    useSessions: useSessionsOf(state),
    isOpen: () => openStore.getSnapshot(),
    subscribeOpen: fn => openStore.subscribe(fn),
    close: () => { openStore.set(false) },
    openSession: overrides.openSession ?? vi.fn(),
    t,
  } as TasksBoardProps
}

function buttonProps(overrides: {
  readonly wide?: boolean
  readonly openStore?: ReturnType<typeof createSnapshotStore<boolean>>
  readonly toggle?: () => void
} = {}): TasksButtonProps {
  const openStore = overrides.openStore ?? createSnapshotStore(false)
  return {
    wide: overrides.wide ?? true,
    isOpen: () => openStore.getSnapshot(),
    subscribeOpen: fn => openStore.subscribe(fn),
    toggle: overrides.toggle ?? (() => { openStore.set(!openStore.getSnapshot()) }),
    t,
  } as TasksButtonProps
}

describe('TasksButton', () => {
  it('renders the open label when wide', () => {
    render(<TasksButton {...buttonProps()} />)
    expect(screen.getByText('任務看板')).toBeTruthy()
  })

  it('renders icon-only in the collapsed rail', () => {
    render(<TasksButton {...buttonProps({ wide: false })} />)
    expect(screen.queryByText('任務看板')).toBeNull()
  })

  it('toggles on click', () => {
    const toggle = vi.fn()
    render(<TasksButton {...buttonProps({ toggle })} />)
    fireEvent.click(screen.getByTestId('dior-tasks-toggle'))
    expect(toggle).toHaveBeenCalledOnce()
  })
})

describe('TasksBoard', () => {
  it('renders nothing while closed', () => {
    const openStore = createSnapshotStore(false)
    const { container } = render(<TasksBoard {...boardProps({ openStore })} />)
    expect(container.innerHTML).toBe('')
  })

  it('ignores Escape while it has never been opened', () => {
    const openStore = createSnapshotStore(false)
    render(<TasksBoard {...boardProps({ openStore })} />)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(openStore.getSnapshot()).toBe(false)
  })

  it('renders cards grouped into their columns while open', () => {
    const state = {
      ids: [], byId: byId([
        sessionWithRun('r1', 'running'),
        sessionWithRun('p1', 'blocked', { blockedReason: 'question' }),
        sessionWithRun('c1', 'complete'),
        summary({ id: 'no-run' as never }),
      ]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    render(<TasksBoard {...boardProps({ state })} />)
    expect(within(screen.getByTestId('dior-task-column-running')).getByTestId('dior-task-card-r1')).toBeTruthy()
    expect(within(screen.getByTestId('dior-task-column-paused')).getByTestId('dior-task-card-p1')).toBeTruthy()
    expect(within(screen.getByTestId('dior-task-column-complete')).getByTestId('dior-task-card-c1')).toBeTruthy()
    expect(screen.queryByTestId('dior-task-card-no-run')).toBeNull()
  })

  it('shows the blocked reason on a paused card', () => {
    const state = {
      ids: [], byId: byId([sessionWithRun('p1', 'blocked', { blockedReason: 'git-failure' })]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    render(<TasksBoard {...boardProps({ state })} />)
    expect(screen.getByText('暫停原因：Git 操作失敗')).toBeTruthy()
  })

  it('calls openSession and closes on card click', () => {
    const openSession = vi.fn()
    const openStore = createSnapshotStore(true)
    const state = {
      ids: [], byId: byId([sessionWithRun('r1', 'running')]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    render(<TasksBoard {...boardProps({ state, openStore, openSession })} />)
    fireEvent.click(screen.getByTestId('dior-task-card-r1'))
    expect(openSession).toHaveBeenCalledWith('r1')
    expect(openStore.getSnapshot()).toBe(false)
  })

  it('closes on Escape', () => {
    const openStore = createSnapshotStore(true)
    render(<TasksBoard {...boardProps({ openStore })} />)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(openStore.getSnapshot()).toBe(false)
  })

  it('closes on the close button', () => {
    const openStore = createSnapshotStore(true)
    render(<TasksBoard {...boardProps({ openStore })} />)
    fireEvent.click(within(screen.getByTestId('dior-tasks-close')).getByRole('button'))
    expect(openStore.getSnapshot()).toBe(false)
  })

  it('focuses the close button on open (review Item B)', () => {
    const openStore = createSnapshotStore(false)
    render(<TasksBoard {...boardProps({ openStore })} />)
    expect(document.activeElement).toBe(document.body)
    act(() => { openStore.set(true) })
    const closeButton = within(screen.getByTestId('dior-tasks-close')).getByRole('button')
    expect(document.activeElement).toBe(closeButton)
  })

  it('tolerates no active element to restore on open (review Item B)', () => {
    // jsdom always reports body as the fallback active element; stub the
    // element-less state a detached focus can leave (mirrors ImageLightbox's
    // own test for the same defensive branch).
    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => null })
    const openStore = createSnapshotStore(false)
    try {
      render(<TasksBoard {...boardProps({ openStore })} />)
      act(() => { openStore.set(true) })
      expect(() => { act(() => { openStore.set(false) }) }).not.toThrow()
    } finally {
      delete (document as { activeElement?: unknown }).activeElement
    }
  })

  it('restores focus to the triggering element on close (review Item B)', () => {
    const openStore = createSnapshotStore(false)
    render(
      <>
        <TasksButton {...buttonProps({ openStore })} />
        <TasksBoard {...boardProps({ openStore })} />
      </>,
    )
    const trigger = screen.getByTestId('dior-tasks-toggle')
    trigger.focus()
    expect(document.activeElement).toBe(trigger)
    fireEvent.click(trigger)
    expect(openStore.getSnapshot()).toBe(true)
    const closeButton = within(screen.getByTestId('dior-tasks-close')).getByRole('button')
    expect(document.activeElement).toBe(closeButton)
    fireEvent.click(closeButton)
    expect(openStore.getSnapshot()).toBe(false)
    expect(document.activeElement).toBe(trigger)
  })

  it('locks and restores body scroll across open/close and unmount (review Item B)', () => {
    const originalOverflow = document.body.style.overflow
    const openStore = createSnapshotStore(false)
    const { unmount } = render(<TasksBoard {...boardProps({ openStore })} />)
    expect(document.body.style.overflow).toBe(originalOverflow)
    act(() => { openStore.set(true) })
    expect(document.body.style.overflow).toBe('hidden')
    act(() => { openStore.set(false) })
    expect(document.body.style.overflow).toBe(originalOverflow)
    act(() => { openStore.set(true) })
    expect(document.body.style.overflow).toBe('hidden')
    unmount()
    expect(document.body.style.overflow).toBe(originalOverflow)
  })

  it('renders the empty-column message for a column with no cards', () => {
    render(<TasksBoard {...boardProps()} />)
    expect(within(screen.getByTestId('dior-task-column-running')).getByText('沒有任務。')).toBeTruthy()
    expect(within(screen.getByTestId('dior-task-column-paused')).getByText('沒有任務。')).toBeTruthy()
    expect(within(screen.getByTestId('dior-task-column-complete')).getByText('沒有任務。')).toBeTruthy()
  })

  it('shows the current node status text for both running and pending', () => {
    const state = {
      ids: [], byId: byId([
        sessionWithRun('running-node', 'running', {
          nodes: [{
            id: 'execute' as never, kind: 'execute', taskId: 't1' as never,
            profile: { provider: 'claude-code', model: 'm', reasoningEffort: 'high' }, status: 'running', attempts: [],
          }],
        }),
        sessionWithRun('pending-node', 'running', {
          nodes: [{
            id: 'plan' as never, kind: 'plan', taskId: 't2' as never,
            profile: { provider: 'claude-code', model: 'm', reasoningEffort: 'high' }, status: 'pending', attempts: [],
          }],
        }),
      ]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    render(<TasksBoard {...boardProps({ state })} />)
    expect(within(screen.getByTestId('dior-task-card-running-node')).getByText('目前節點：execute（執行中）')).toBeTruthy()
    expect(within(screen.getByTestId('dior-task-card-pending-node')).getByText('目前節點：plan（等待中）')).toBeTruthy()
  })

  it('shows the all-nodes-complete text on a complete card, never the no-current-node text (Item 3)', () => {
    const state = {
      ids: [], byId: byId([
        sessionWithRun('c1', 'complete', { nodes: [] }),
        // A conditional node that never triggered stays pending forever;
        // the complete card must still show the completion text, not read
        // that node as still in progress.
        sessionWithRun('c2', 'complete', {
          nodes: [{
            id: 'security-review' as never, kind: 'security_review', taskId: 't3' as never,
            profile: { provider: 'claude-code', model: 'm', reasoningEffort: 'high' }, status: 'pending', attempts: [],
          }],
        }),
      ]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    render(<TasksBoard {...boardProps({ state })} />)
    expect(within(screen.getByTestId('dior-task-card-c1')).getByText('所有必要節點皆已完成')).toBeTruthy()
    expect(within(screen.getByTestId('dior-task-card-c1')).queryByText('沒有進行中的節點')).toBeNull()
    expect(within(screen.getByTestId('dior-task-card-c2')).getByText('所有必要節點皆已完成')).toBeTruthy()
  })

  it('shows the no-current-node text for a non-complete card with no running or pending node', () => {
    // Not a state the controller actually produces (a running/paused run
    // always has an unfinished node by construction), but the presentation
    // path is exercised directly for completeness against an empty node list.
    const state = {
      ids: [], byId: byId([sessionWithRun('r1', 'running', { nodes: [] })]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    render(<TasksBoard {...boardProps({ state })} />)
    expect(within(screen.getByTestId('dior-task-card-r1')).getByText('沒有進行中的節點')).toBeTruthy()
  })

  it('shows the workspace path when the session has a cwd', () => {
    const state = {
      ids: [], byId: byId([sessionWithRun('r1', 'running', {}, { cwd: '/repo' })]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    render(<TasksBoard {...boardProps({ state })} />)
    expect(screen.getByText('工作目錄：/repo')).toBeTruthy()
  })

  it('opens a session on Enter when the card has focus', () => {
    const openSession = vi.fn()
    const openStore = createSnapshotStore(true)
    const state = {
      ids: [], byId: byId([sessionWithRun('r1', 'running')]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    render(<TasksBoard {...boardProps({ state, openSession, openStore })} />)
    fireEvent.keyDown(screen.getByTestId('dior-task-card-r1'), { key: 'Enter' })
    expect(openSession).toHaveBeenCalledWith('r1')
    expect(openStore.getSnapshot()).toBe(false)
  })

  it('opens a session on Space when the card has focus', () => {
    const openSession = vi.fn()
    const openStore = createSnapshotStore(true)
    const state = {
      ids: [], byId: byId([sessionWithRun('r1', 'running')]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    render(<TasksBoard {...boardProps({ state, openSession, openStore })} />)
    fireEvent.keyDown(screen.getByTestId('dior-task-card-r1'), { key: ' ' })
    expect(openSession).toHaveBeenCalledWith('r1')
    expect(openStore.getSnapshot()).toBe(false)
  })

  it('ignores an unrelated key on the card', () => {
    const openSession = vi.fn()
    const state = {
      ids: [], byId: byId([sessionWithRun('r1', 'running')]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    render(<TasksBoard {...boardProps({ state, openSession })} />)
    fireEvent.keyDown(screen.getByTestId('dior-task-card-r1'), { key: 'Tab' })
    expect(openSession).not.toHaveBeenCalled()
  })

  it('removes its Escape listener on unmount while open', () => {
    const openStore = createSnapshotStore(true)
    const { unmount } = render(<TasksBoard {...boardProps({ openStore })} />)
    unmount()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(openStore.getSnapshot()).toBe(true)
  })

  it('shows the objective as the card title when the projection has one', () => {
    const state = {
      ids: [], byId: byId([sessionWithRun('r1', 'running', {}, {}, { objective: 'Fix the flaky retry test' })]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    render(<TasksBoard {...boardProps({ state })} />)
    const card = screen.getByTestId('dior-task-card-r1')
    expect(within(card).getByRole('heading', { name: 'Fix the flaky retry test' })).toBeTruthy()
    expect(within(card).getByText('工作階段：r1')).toBeTruthy()
  })

  it('falls back to the session title as the card heading when no objective has arrived yet', () => {
    const state = {
      ids: [], byId: byId([sessionWithRun('r1', 'running')]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    render(<TasksBoard {...boardProps({ state })} />)
    expect(within(screen.getByTestId('dior-task-card-r1')).getByRole('heading', { name: 'r1' })).toBeTruthy()
  })

  it('renders the pull-request link and commit sha, and the link click does not open the session', () => {
    const openSession = vi.fn()
    const state = {
      ids: [], byId: byId([
        sessionWithRun('r1', 'running', {}, {}, { pullRequestUrl: 'https://example.invalid/pr/1', commit: 'cafef00d' }),
      ]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    render(<TasksBoard {...boardProps({ state, openSession })} />)
    const card = screen.getByTestId('dior-task-card-r1')
    const link = within(card).getByRole('link', { name: '開啟 Pull Request' })
    expect(link.getAttribute('href')).toBe('https://example.invalid/pr/1')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noreferrer')
    expect(within(card).getByText('Commit cafef00d')).toBeTruthy()
    fireEvent.click(link)
    expect(openSession).not.toHaveBeenCalled()
  })

  it('omits the pull-request link and commit line when the projection has not recorded them', () => {
    const state = {
      ids: [], byId: byId([sessionWithRun('r1', 'running')]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    render(<TasksBoard {...boardProps({ state })} />)
    const card = screen.getByTestId('dior-task-card-r1')
    expect(within(card).queryByRole('link')).toBeNull()
    expect(within(card).queryByText(/^Commit /)).toBeNull()
  })

  it('moves a card to a new column on rerender after a live state mutation', () => {
    const openStore = createSnapshotStore(true)
    let state = {
      ids: [], byId: byId([sessionWithRun('r1', 'running')]),
      current: undefined, phase: 'ready' as const, subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
    }
    const { rerender } = render(<TasksBoard {...boardProps({ state, openStore })} />)
    expect(within(screen.getByTestId('dior-task-column-running')).getByTestId('dior-task-card-r1')).toBeTruthy()

    state = {
      ...state,
      byId: byId([sessionWithRun('r1', 'complete')]),
    }
    rerender(<TasksBoard {...boardProps({ state, openStore })} />)
    expect(within(screen.getByTestId('dior-task-column-complete')).getByTestId('dior-task-card-r1')).toBeTruthy()
    expect(screen.queryByTestId('dior-task-column-running')?.querySelector('article')).toBeNull()
  })
})
