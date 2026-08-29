// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { DiorTrace } from '../src/client/DiorTrace.tsx'
import type { DiorControllerPhaseSnapshot } from '../src/client/controller-contract.ts'
import type { DiorTraceProps } from '../src/client/DiorTrace.tsx'

const t: DiorTraceProps['t'] = (key, values) => {
  let text: string = key
  for (const [name, value] of Object.entries(values ?? {})) text = text.replace(`{${name}}`, String(value))
  return text
}

afterEach(cleanup)

const phase: DiorControllerPhaseSnapshot = {
  id: 'execute',
  taskId: 'task-execute' as DiorControllerPhaseSnapshot['taskId'],
  profile: { providerName: 'provider', model: 'model', reasoningEffort: 'high' },
  status: 'running',
  attempts: 1,
  phaseRunId: 'phase-session',
  leaderRunId: 'leader-session',
  workflowRunId: 'workflow-run',
}

describe('DiorTrace', () => {
  it('renders the task-to-workflow correlation and opens known DSH sessions', () => {
    const openSession = vi.fn()
    render(<DiorTrace phases={[phase]} hasSession={id => id === 'leader-session'} openSession={openSession} t={t} />)
    expect(screen.getByText('task-execute')).toBeTruthy()
    expect(screen.getByText('phase-session')).toBeTruthy()
    expect(screen.getByText('leader-session')).toBeTruthy()
    expect(screen.getByText('workflow-run')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'trace.openSession' }))
    expect(openSession).toHaveBeenCalledWith('leader-session')
    expect(screen.queryByRole('button', { name: /phase-session/u })).toBeNull()
  })

  it('labels missing trace identities without offering a navigation action', () => {
    const { phaseRunId: omittedPhaseRun, leaderRunId: omittedLeader, workflowRunId: omittedWorkflow, ...missingIds } = phase
    void omittedPhaseRun
    void omittedLeader
    void omittedWorkflow
    render(<DiorTrace
      phases={[missingIds]}
      hasSession={() => true}
      openSession={vi.fn()}
      t={t}
    />)
    expect(screen.getAllByText('trace.notRecorded')).toHaveLength(3)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('renders every attempt from the root phase-run projection', () => {
    const runs = [
      { id: 'phase-run-1', phase: 'execute', taskId: 'task-execute', attemptId: 'attempt-1', leaderRunId: 'leader-1', workflowRunId: 'workflow-1' },
      { id: 'phase-run-2', phase: 'execute', taskId: 'task-execute', attemptId: 'attempt-2', leaderRunId: 'leader-2', workflowRunId: 'workflow-2' },
    ] as never
    render(<DiorTrace phases={[phase]} phaseRuns={runs} hasSession={() => false} openSession={vi.fn()} t={t} />)
    expect(screen.getByText('phase-run-1')).toBeTruthy()
    expect(screen.getByText('phase-run-2')).toBeTruthy()
    expect(screen.getAllByText('trace.phaseAttempt')).toHaveLength(2)
  })

  it('falls back the workflow identity to "not recorded" for a projection attempt that omits it', () => {
    const runs = [
      { id: 'phase-run-1', phase: 'execute', taskId: 'task-execute', attemptId: 'attempt-1', leaderRunId: 'leader-1' },
    ] as never
    render(<DiorTrace phases={[phase]} phaseRuns={runs} hasSession={() => false} openSession={vi.fn()} t={t} />)
    expect(screen.getByText('phase-run-1')).toBeTruthy()
    expect(screen.getByText('leader-1')).toBeTruthy()
    expect(screen.getAllByText('trace.notRecorded')).toHaveLength(1)
  })

  it('renders an empty trace notice when no phase exists', () => {
    render(<DiorTrace phases={[]} hasSession={() => false} openSession={vi.fn()} t={t} />)
    expect(screen.getByText('trace.notRecorded')).toBeTruthy()
    expect(screen.queryByRole('list')).toBeNull()
  })
})
