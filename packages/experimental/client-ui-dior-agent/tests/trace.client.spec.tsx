// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { DiorTrace } from '../src/client/DiorTrace.tsx'
import type { DiorNodeId } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { DiorNodeRunSnapshot } from '../src/client/controller-contract.ts'
import { attempt, node, t } from './fixture.client.ts'

afterEach(cleanup)

const titles = new Map<DiorNodeId, string>([['execute' as never, 'Apply the fix']])

describe('DiorTrace', () => {
  it('renders the Task → nodeRun → leader → workflow chain from the projection', () => {
    const runs = [{
      id: 'run-1',
      nodeId: 'execute',
      taskId: 'task-execute',
      attemptId: 'attempt-1',
      leaderRunId: 'leader-1',
      workflowRunId: 'workflow-1',
    }] as unknown as readonly DiorNodeRunSnapshot[]
    render(
      <DiorTrace
        nodes={[node({ id: 'execute' as never })]}
        titles={titles}
        nodeRuns={runs}
        openSession={vi.fn()}
        hasSession={() => false}
        t={t}
      />,
    )
    expect(screen.getByText('Apply the fix · attempt-1')).toBeTruthy()
    expect(screen.getByText('task-execute')).toBeTruthy()
    expect(screen.getByText('run-1')).toBeTruthy()
    expect(screen.getByText('workflow-1')).toBeTruthy()
  })

  it('falls back to the node\'s latest attempt when no projection run exists', () => {
    const current = node({
      id: 'execute' as never,
      currentAttemptId: 'attempt-9' as never,
      attempts: [attempt({
        id: 'attempt-9' as never,
        nodeId: 'execute' as never,
        nodeRunId: 'run-9',
        leaderRunId: 'leader-9',
      })],
    })
    render(
      <DiorTrace nodes={[current]} titles={titles} openSession={vi.fn()} hasSession={() => false} t={t} />,
    )
    expect(screen.getByText('Apply the fix · attempt-9')).toBeTruthy()
    expect(screen.getByText('run-9')).toBeTruthy()
  })

  it('omits a projection run\'s absent leader and workflow ids', () => {
    const runs = [{
      id: 'run-1',
      nodeId: 'execute',
      taskId: 'task-execute',
      attemptId: 'attempt-1',
    }] as unknown as readonly DiorNodeRunSnapshot[]
    render(
      <DiorTrace
        nodes={[node({ id: 'execute' as never })]}
        titles={titles}
        nodeRuns={runs}
        openSession={vi.fn()}
        hasSession={() => false}
        t={t}
      />,
    )
    expect(screen.getAllByText('未記錄')).toHaveLength(2)
  })

  it('renders an attempt\'s recorded workflow id', () => {
    const current = node({
      id: 'execute' as never,
      currentAttemptId: 'attempt-4' as never,
      attempts: [attempt({
        id: 'attempt-4' as never,
        nodeId: 'execute' as never,
        nodeRunId: 'run-4',
        leaderRunId: 'leader-4',
        workflowRunId: 'workflow-4',
      })],
    })
    render(<DiorTrace nodes={[current]} titles={titles} openSession={vi.fn()} hasSession={() => false} t={t} />)
    expect(screen.getByText('workflow-4')).toBeTruthy()
    expect(screen.queryByText('未記錄')).toBeNull()
  })

  it('omits an attempt\'s absent workflow id while keeping its recorded run id', () => {
    const current = node({
      id: 'execute' as never,
      currentAttemptId: 'attempt-3' as never,
      attempts: [attempt({ id: 'attempt-3' as never, nodeId: 'execute' as never, nodeRunId: 'run-3' })],
    })
    render(<DiorTrace nodes={[current]} titles={titles} openSession={vi.fn()} hasSession={() => false} t={t} />)
    expect(screen.getByText('run-3')).toBeTruthy()
    expect(screen.getAllByText('未記錄')).toHaveLength(2)
  })

  it('renders an unrecorded id rather than an empty cell', () => {
    render(
      <DiorTrace nodes={[node({ id: 'execute' as never })]} titles={titles} openSession={vi.fn()} hasSession={() => false} t={t} />,
    )
    expect(screen.getAllByText('未記錄').length).toBeGreaterThan(0)
  })

  it('renders token and tool figures as unavailable, never as zero', () => {
    render(
      <DiorTrace nodes={[node({ id: 'execute' as never })]} titles={titles} openSession={vi.fn()} hasSession={() => false} t={t} />,
    )
    expect(screen.getByText('Token：無資料')).toBeTruthy()
    expect(screen.getByText('工具呼叫：無資料')).toBeTruthy()
    expect(screen.queryByText('Token：0')).toBeNull()
  })

  it('opens a leader Session only when the client knows that Session', () => {
    const openSession = vi.fn()
    const current = node({
      id: 'execute' as never,
      currentAttemptId: 'attempt-1' as never,
      attempts: [attempt({ id: 'attempt-1' as never, nodeId: 'execute' as never, leaderRunId: 'leader-1' })],
    })
    render(
      <DiorTrace nodes={[current]} titles={titles} openSession={openSession} hasSession={id => id === 'leader-1'} t={t} />,
    )
    fireEvent.click(screen.getByRole('button', { name: '開啟 DSH Session leader-1' }))
    expect(openSession).toHaveBeenCalledWith('leader-1')
  })

  it('falls back to the node id when the graph declares no title', () => {
    render(
      <DiorTrace nodes={[node({ id: 'ghost' as never })]} titles={new Map()} openSession={vi.fn()} hasSession={() => false} t={t} />,
    )
    expect(screen.getByText('ghost')).toBeTruthy()
  })

  it('reports an empty trace when the run has no node', () => {
    render(<DiorTrace nodes={[]} titles={new Map()} openSession={vi.fn()} hasSession={() => false} t={t} />)
    expect(screen.getByText('未記錄')).toBeTruthy()
  })
})
