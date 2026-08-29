// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { PhaseControls, phaseControlAvailability, type PhaseControlsProps } from '../src/client/PhaseControls.tsx'
import type { DiorControllerPhaseSnapshot } from '../src/client/controller-contract.ts'

const t: PhaseControlsProps['t'] = (key, values) => {
  let text: string = key
  for (const [name, value] of Object.entries(values ?? {})) text = text.replace(`{${name}}`, String(value))
  return text
}

afterEach(cleanup)

const phase = (status: DiorControllerPhaseSnapshot['status']): DiorControllerPhaseSnapshot => ({
  id: 'plan_audit',
  taskId: 'task-audit' as DiorControllerPhaseSnapshot['taskId'],
  profile: { providerName: 'provider', model: 'model', reasoningEffort: 'high' },
  status,
  attempts: 1,
})

const task = { id: 'task-audit' as never, revision: 1, status: 'pending' as const, ready: true }

describe('PhaseControls', () => {
  it('exposes only state-permitted controls and sends a required block reason', () => {
    expect(phaseControlAvailability(phase('pending'), task, true)).toMatchObject({ start: true, approve: false, retry: false })
    expect(phaseControlAvailability(phase('awaiting_approval'), task, true)).toMatchObject({ approve: true, requestChanges: true })
    const onAction = vi.fn()
    render(<PhaseControls phase={phase('awaiting_approval')} task={task} dependencyComplete={true} expectedRevision={7} pending={false} onAction={onAction} t={t} />)
    expect(screen.getByText('revision.expected')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'action.approve' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'action.requestChanges' })).toBeTruthy()
    cleanup()
    render(<PhaseControls phase={phase('pending')} task={task} dependencyComplete={true} expectedRevision={7} pending={false} onAction={onAction} t={t} />)
    expect(screen.getByRole('button', { name: 'action.start' })).toBeTruthy()
    cleanup()
    render(<PhaseControls phase={phase('failed')} task={task} dependencyComplete={true} expectedRevision={7} pending={false} onAction={onAction} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: 'action.retry' }))
    cleanup()
    render(<PhaseControls phase={phase('running')} task={task} dependencyComplete={true} expectedRevision={7} pending={false} onAction={onAction} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: 'action.block' }))
    expect(onAction).not.toHaveBeenCalledWith('block', expect.anything())
    fireEvent.change(screen.getByRole('textbox', { name: 'block.code' }), { target: { value: 'waiting' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'block.message' }), { target: { value: 'Need input' } })
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'block.message' }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: 'action.block' }))
    expect(onAction).toHaveBeenCalledWith('block', { code: 'waiting', message: 'Need input' })
    fireEvent.click(screen.getByRole('button', { name: 'action.cancel' }))
  })

  it('does not offer controls for a completed phase', () => {
    render(<PhaseControls phase={phase('completed')} task={{ ...task, status: 'completed', ready: true }} dependencyComplete={true} expectedRevision={3} pending={false} onAction={vi.fn()} t={t} />)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('offers Request changes for an awaiting-approval HostVerify phase', () => {
    const hostVerify = { ...phase('awaiting_approval'), id: 'host_verify' as const }
    expect(phaseControlAvailability(hostVerify, task, true)).toMatchObject({ approve: true, requestChanges: true })
    render(<PhaseControls
      phase={hostVerify} task={task} dependencyComplete={true} expectedRevision={7} pending={false} onAction={vi.fn()} t={t}
    />)
    expect(screen.getByRole('button', { name: 'action.requestChanges' })).toBeTruthy()
  })

  it('ignores a non-Enter key in the block reason fields', () => {
    const onAction = vi.fn()
    render(<PhaseControls phase={phase('running')} task={task} dependencyComplete={true} expectedRevision={7} pending={false} onAction={onAction} t={t} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'block.code' }), { target: { value: 'waiting' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'block.message' }), { target: { value: 'Need input' } })
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'block.message' }), { key: 'a' })
    expect(onAction).not.toHaveBeenCalled()
  })
})
