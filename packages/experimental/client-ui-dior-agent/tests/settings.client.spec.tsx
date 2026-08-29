// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PhaseProfileSettings, type PhaseProfileSettingsProps } from '../src/client/PhaseProfileSettings.tsx'
import type { DiorControllerView } from '../src/client/controller-contract.ts'

// Fully synchronous render/fireEvent assertions still hit the default 5000ms
// testTimeout under full-suite fork contention (host scheduling delay, not
// an async wait in the test body). Leave headroom without weakening any assertion.
vi.setConfig({ testTimeout: 15_000 })

const t: PhaseProfileSettingsProps['t'] = (key, values) => {
  let text: string = key
  for (const [name, value] of Object.entries(values ?? {})) text = text.replace(`{${name}}`, String(value))
  return text
}

afterEach(cleanup)

const view: DiorControllerView = {
  id: 'run-1',
  revision: 8,
  rootSessionId: 'session-1' as never,
  objective: 'Ship feature',
  goalRef: { id: 'goal-1' as never, initialRevision: 2 },
  profiles: {
    plan: {
      providerName: 'provider-a', model: 'model-a', reasoningEffort: 'medium',
      bounds: { maxTurns: 4 }, approvalPolicy: 'manual',
    },
    plan_audit: { providerName: 'provider-a', model: 'model-a', reasoningEffort: 'medium' },
    execute: { providerName: 'provider-a', model: 'model-a', reasoningEffort: 'medium' },
    review: { providerName: 'provider-a', model: 'model-a', reasoningEffort: 'medium' },
    host_verify: { providerName: 'provider-a', model: 'model-a', reasoningEffort: 'medium' },
  },
  phases: [{
    id: 'plan', taskId: 'task-plan' as never,
    profile: { providerName: 'provider-a', model: 'model-a', reasoningEffort: 'medium' },
    status: 'pending', attempts: 0,
  }],
  verification: {
    workspacePath: '/workspace', worktreePath: '/workspace/tree',
    expected: { repoIdentity: 'repo', head: 'abc', branch: 'main' }, artifacts: [],
  },
  goalCompleted: false,
  coreStatus: 'ready',
  taskCurrent: [{ id: 'task-plan' as never, revision: 1, status: 'pending', ready: true }],
}

describe('PhaseProfileSettings', () => {
  it('round-trips provider/model/reasoning and verification with the displayed revision', () => {
    const onSaveProfile = vi.fn()
    const onSaveVerification = vi.fn()
    render(<PhaseProfileSettings
      view={view}
      expectedRevision={8}
      pending={false}
      onSaveProfile={onSaveProfile}
      onSaveVerification={onSaveVerification}
      t={t}
    />)
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.model' }), { target: { value: 'model-b' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.reasoning' }), { target: { value: 'high' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'settings.approval' }), { target: { value: 'automatic' } })
    const saves = screen.getAllByRole('button', { name: 'action.save' })
    fireEvent.click(saves[0]!)
    expect(onSaveProfile).toHaveBeenCalledWith({
      expectedRevision: 8,
      phase: 'plan',
      profile: {
        providerName: 'provider-a', model: 'model-b', reasoningEffort: 'high',
        bounds: { maxTurns: 4 }, approvalPolicy: 'automatic',
      },
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.head' }), { target: { value: 'def' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.branch' }), { target: { value: '' } })
    fireEvent.click(saves[1]!)
    expect(onSaveVerification).toHaveBeenCalledWith({
      expectedRevision: 8,
      verification: {
        workspacePath: '/workspace', worktreePath: '/workspace/tree',
        expected: { repoIdentity: 'repo', head: 'def', branch: null }, artifacts: [],
      },
    })
  })

  it('keeps the selected phase across a revision and makes HostVerify profile read-only', () => {
    const onSaveProfile = vi.fn()
    const onSaveVerification = vi.fn()
    const viewWithHost = {
      ...view,
      phases: [
        ...view.phases,
        {
          id: 'host_verify' as const,
          taskId: 'task-host' as never,
          profile: view.profiles.host_verify,
          status: 'pending' as const,
          attempts: 0,
        },
      ],
      profiles: { ...view.profiles },
    }
    const rendered = render(<PhaseProfileSettings
      view={viewWithHost}
      expectedRevision={8}
      pending={false}
      onSaveProfile={onSaveProfile}
      onSaveVerification={onSaveVerification}
      t={t}
    />)
    fireEvent.change(screen.getByRole('combobox', { name: 'settings.phase' }), { target: { value: 'host_verify' } })
    expect(screen.getByRole('textbox', { name: 'settings.provider' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('textbox', { name: 'settings.model' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('textbox', { name: 'settings.reasoning' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getAllByRole('button', { name: 'action.save' })[0]?.hasAttribute('disabled')).toBe(true)
    rendered.rerender(<PhaseProfileSettings
      view={{ ...viewWithHost, revision: 9, phases: viewWithHost.phases.filter(phase => phase.id !== 'host_verify') }}
      expectedRevision={9}
      pending={false}
      onSaveProfile={onSaveProfile}
      onSaveVerification={onSaveVerification}
      t={t}
    />)
    const phaseSelect = screen.getByRole('combobox', { name: 'settings.phase' })
    expect(phaseSelect instanceof HTMLSelectElement ? phaseSelect.value : '').toBe('plan')
  })

  it('validates a blank verification draft before sending it', () => {
    const { verification: omittedVerification, ...incompleteBase } = view
    void omittedVerification
    const incomplete = { ...incompleteBase }
    const onSaveVerification = vi.fn()
    render(<PhaseProfileSettings
      view={incomplete}
      expectedRevision={8}
      pending={false}
      onSaveProfile={vi.fn()}
      onSaveVerification={onSaveVerification}
      t={t}
    />)
    const saves = screen.getAllByRole('button', { name: 'action.save' })
    expect(saves[1]?.hasAttribute('disabled')).toBe(true)
    expect(onSaveVerification).not.toHaveBeenCalled()
  })

  it('updates every verification field and preserves an optional-free profile', async () => {
    const sparse = {
      ...view,
      profiles: {
        ...view.profiles,
        plan: { providerName: 'provider-a', model: 'model-a', reasoningEffort: 'medium' },
      },
    }
    const onSaveProfile = vi.fn(async () => {})
    const onSaveVerification = vi.fn(async () => {})
    render(<PhaseProfileSettings
      view={sparse}
      expectedRevision={11}
      pending={false}
      onSaveProfile={onSaveProfile}
      onSaveVerification={onSaveVerification}
      t={t}
    />)
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.model' }), { target: { value: 'model-sparse' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.reasoning' }), { target: { value: 'low' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'action.save' })[0]!)
    await waitFor(() => { expect(onSaveProfile).toHaveBeenCalled() })
    expect(onSaveProfile).toHaveBeenCalledWith({
      expectedRevision: 11,
      phase: 'plan',
      profile: { providerName: 'provider-a', model: 'model-sparse', reasoningEffort: 'low' },
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.workspacePath' }), { target: { value: '/next' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.worktreePath' }), { target: { value: '/next/tree' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.repoIdentity' }), { target: { value: 'repo-2' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.head' }), { target: { value: 'def' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.branch' }), { target: { value: 'feature' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'action.save' })[1]!)
    await waitFor(() => { expect(onSaveVerification).toHaveBeenCalled() })
    expect(onSaveVerification).toHaveBeenCalledWith({
      expectedRevision: 11,
      verification: {
        workspacePath: '/next', worktreePath: '/next/tree',
        expected: { repoIdentity: 'repo-2', head: 'def', branch: 'feature' }, artifacts: [],
      },
    })
  })

  it('disables settings writes while pending and ignores invalid drafts', () => {
    const onSaveProfile = vi.fn()
    const onSaveVerification = vi.fn()
    render(<PhaseProfileSettings
      view={view}
      expectedRevision={8}
      pending={true}
      onSaveProfile={onSaveProfile}
      onSaveVerification={onSaveVerification}
      t={t}
    />)
    expect(screen.getByRole('textbox', { name: 'settings.model' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('combobox', { name: 'settings.phase' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getAllByRole('button', { name: 'action.save' })[0]?.hasAttribute('disabled')).toBe(true)

    cleanup()
    render(<PhaseProfileSettings
      view={view}
      expectedRevision={8}
      pending={false}
      onSaveProfile={onSaveProfile}
      onSaveVerification={onSaveVerification}
      t={t}
    />)
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.model' }), { target: { value: '' } })
    expect(screen.getAllByRole('button', { name: 'action.save' })[0]?.hasAttribute('disabled')).toBe(true)
    expect(onSaveProfile).not.toHaveBeenCalled()
    expect(onSaveVerification).not.toHaveBeenCalled()
  })

  it('defaults artifacts to empty when no previous verification exists and reverts a failed save', async () => {
    const { verification: omittedVerification, ...incompleteBase } = view
    void omittedVerification
    const noVerification = { ...incompleteBase }
    const onSaveVerification = vi.fn(async () => { throw new Error('write rejected') })
    render(<PhaseProfileSettings
      view={noVerification}
      expectedRevision={8}
      pending={false}
      onSaveProfile={vi.fn()}
      onSaveVerification={onSaveVerification}
      t={t}
    />)
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.workspacePath' }), { target: { value: '/ws' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.worktreePath' }), { target: { value: '/ws/tree' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.repoIdentity' }), { target: { value: 'repo-new' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.head' }), { target: { value: 'head-new' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'action.save' })[1]!)
    await waitFor(() => { expect(onSaveVerification).toHaveBeenCalled() })
    expect(onSaveVerification).toHaveBeenCalledWith({
      expectedRevision: 8,
      verification: {
        workspacePath: '/ws', worktreePath: '/ws/tree',
        expected: { repoIdentity: 'repo-new', head: 'head-new', branch: null }, artifacts: [],
      },
    })
    await waitFor(() => { expect(screen.queryByRole('status')).toBeNull() })
  })

  it('falls back to the plan provider profile when the view has no phases', () => {
    const noPhases = { ...view, phases: [] }
    render(<PhaseProfileSettings
      view={noPhases}
      expectedRevision={8}
      pending={false}
      onSaveProfile={vi.fn()}
      onSaveVerification={vi.fn()}
      t={t}
    />)
    expect(screen.getByRole('combobox', { name: 'settings.phase' }).querySelectorAll('option')).toHaveLength(0)
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'settings.model' }).value).toBe('model-a')
  })

  it('resets the selected phase to the plan profile when a revision bump drops every phase', () => {
    const rendered = render(<PhaseProfileSettings
      view={view}
      expectedRevision={8}
      pending={false}
      onSaveProfile={vi.fn()}
      onSaveVerification={vi.fn()}
      t={t}
    />)
    rendered.rerender(<PhaseProfileSettings
      view={{ ...view, revision: 9, phases: [] }}
      expectedRevision={9}
      pending={false}
      onSaveProfile={vi.fn()}
      onSaveVerification={vi.fn()}
      t={t}
    />)
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'settings.model' }).value).toBe('model-a')
  })

  it('updates a disabled Provider field through its onChange wiring', () => {
    render(<PhaseProfileSettings
      view={view}
      expectedRevision={8}
      pending={false}
      onSaveProfile={vi.fn()}
      onSaveVerification={vi.fn()}
      t={t}
    />)
    const providerField = screen.getByRole<HTMLInputElement>('textbox', { name: 'settings.provider' })
    expect(providerField.hasAttribute('disabled')).toBe(true)
    fireEvent.change(providerField, { target: { value: 'provider-b' } })
    expect(providerField.value).toBe('provider-b')
  })

  it('clears the approval policy back to unset', () => {
    const onSaveProfile = vi.fn()
    render(<PhaseProfileSettings
      view={view}
      expectedRevision={8}
      pending={false}
      onSaveProfile={onSaveProfile}
      onSaveVerification={vi.fn()}
      t={t}
    />)
    const approvalSelect = screen.getByRole('combobox', { name: 'settings.approval' })
    fireEvent.change(approvalSelect, { target: { value: 'automatic' } })
    expect(approvalSelect instanceof HTMLSelectElement ? approvalSelect.value : '').toBe('automatic')
    fireEvent.change(approvalSelect, { target: { value: '' } })
    expect(approvalSelect instanceof HTMLSelectElement ? approvalSelect.value : '').toBe('')
    fireEvent.click(screen.getAllByRole('button', { name: 'action.save' })[0]!)
    expect(onSaveProfile).toHaveBeenCalledWith({
      expectedRevision: 8,
      phase: 'plan',
      profile: {
        providerName: 'provider-a', model: 'model-a', reasoningEffort: 'medium',
        bounds: { maxTurns: 4 },
      },
    })
  })
})
