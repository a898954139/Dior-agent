// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NodeProfileSettings } from '../src/client/NodeProfileSettings.tsx'
import type { DiorConfigureVerificationRequest, DiorUpdateNodeProfileRequest } from '../src/client/controller-contract.ts'
import { linearView, node, specNode, t, view } from './fixture.client.ts'

afterEach(cleanup)

function settings(overrides: Parameters<typeof linearView>[0] = {}, pending = false): {
  readonly onSaveProfile: Mock<(request: DiorUpdateNodeProfileRequest) => Promise<void>>
  readonly onSaveVerification: Mock<(request: DiorConfigureVerificationRequest) => Promise<void>>
} {
  const onSaveProfile = vi.fn(async (_request: DiorUpdateNodeProfileRequest) => {})
  const onSaveVerification = vi.fn(async (_request: DiorConfigureVerificationRequest) => {})
  const current = linearView(overrides)
  render(
    <NodeProfileSettings
      view={current}
      expectedRevision={current.revision}
      pending={pending}
      onSaveProfile={onSaveProfile}
      onSaveVerification={onSaveVerification}
      t={t}
    />,
  )
  return { onSaveProfile, onSaveVerification }
}

describe('NodeProfileSettings', () => {
  it('lists every GraphSpec node by its title', () => {
    settings()
    const select = screen.getByLabelText('節點')
    expect([...select.querySelectorAll('option')].map(option => option.textContent))
      .toEqual(['Plan the fix', 'Apply the fix', 'Review the fix'])
  })

  it('saves a profile edit for a pending node with the visible revision', async () => {
    const { onSaveProfile } = settings()
    fireEvent.change(screen.getByLabelText('節點'), { target: { value: 'execute' } })
    fireEvent.change(screen.getByLabelText('模型'), { target: { value: 'opus' } })
    fireEvent.change(screen.getByLabelText('推理等級'), { target: { value: 'medium' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[0] as HTMLElement)
    await waitFor(() => {
      expect(onSaveProfile).toHaveBeenCalledWith({
        expectedRevision: 4,
        nodeId: 'execute',
        profile: { provider: 'claude-code', model: 'opus', reasoningEffort: 'medium' },
      })
    })
  })

  it('refuses a profile edit once the node left pending and explains why', () => {
    settings()
    fireEvent.change(screen.getByLabelText('節點'), { target: { value: 'plan' } })
    expect(screen.getByLabelText('模型').hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('note').textContent).toBe('只有等待中的節點可以編輯 profile')
    expect((screen.getAllByRole('button', { name: '儲存' })[0] as HTMLElement).hasAttribute('disabled')).toBe(true)
  })

  it('keeps the provider field read-only because the catalog owns it', () => {
    settings()
    expect(screen.getByLabelText('Provider').hasAttribute('disabled')).toBe(true)
  })

  it('saves a verification spec, treating a blank branch as a detached head', async () => {
    const { onSaveVerification } = settings()
    fireEvent.change(screen.getByLabelText('Workspace 路徑'), { target: { value: '/repo' } })
    fireEvent.change(screen.getByLabelText('Worktree 路徑'), { target: { value: '/repo/wt' } })
    fireEvent.change(screen.getByLabelText('Repository identity'), { target: { value: 'origin' } })
    fireEvent.change(screen.getByLabelText('Head'), { target: { value: 'abc' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[1] as HTMLElement)
    await waitFor(() => {
      expect(onSaveVerification).toHaveBeenCalledWith({
        expectedRevision: 4,
        verification: {
          workspacePath: '/repo',
          worktreePath: '/repo/wt',
          expected: { repoIdentity: 'origin', head: 'abc', branch: null },
          artifacts: [],
        },
      })
    })
  })

  it('carries an existing branch and artifact set through an edit', async () => {
    const current = linearView({
      verification: {
        workspacePath: '/repo',
        worktreePath: '/repo/wt',
        expected: { repoIdentity: 'origin', head: 'abc', branch: 'main' },
        artifacts: [{ relativePath: 'out.txt', size: 3, sha256: 'a'.repeat(64) }],
      },
    })
    const onSaveVerification = vi.fn(async (_request: DiorConfigureVerificationRequest) => {})
    render(
      <NodeProfileSettings
        view={current}
        expectedRevision={current.revision}
        pending={false}
        onSaveProfile={vi.fn()}
        onSaveVerification={onSaveVerification}
        t={t}
      />,
    )
    expect(screen.getByText('1 個 artifact')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[1] as HTMLElement)
    await waitFor(() => {
      expect(onSaveVerification.mock.calls[0]?.[0]).toMatchObject({
        verification: { expected: { branch: 'main' }, artifacts: [{ relativePath: 'out.txt' }] },
      })
    })
  })

  it('edits the branch field, which the save then carries through', async () => {
    const { onSaveVerification } = settings()
    fireEvent.change(screen.getByLabelText('Workspace 路徑'), { target: { value: '/repo' } })
    fireEvent.change(screen.getByLabelText('Worktree 路徑'), { target: { value: '/repo/wt' } })
    fireEvent.change(screen.getByLabelText('Repository identity'), { target: { value: 'origin' } })
    fireEvent.change(screen.getByLabelText('Head'), { target: { value: 'abc' } })
    fireEvent.change(screen.getByLabelText('Branch'), { target: { value: 'topic' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[1] as HTMLElement)
    await waitFor(() => {
      expect(onSaveVerification.mock.calls[0]?.[0]).toMatchObject({
        verification: { expected: { branch: 'topic' } },
      })
    })
  })

  it('leaves the saved notice off when a verification write is refused', async () => {
    const onSaveVerification = vi.fn(async () => { throw new Error('rejected') })
    const current = linearView()
    render(
      <NodeProfileSettings
        view={current}
        expectedRevision={current.revision}
        pending={false}
        onSaveProfile={vi.fn()}
        onSaveVerification={onSaveVerification}
        t={t}
      />,
    )
    fireEvent.change(screen.getByLabelText('Workspace 路徑'), { target: { value: '/repo' } })
    fireEvent.change(screen.getByLabelText('Worktree 路徑'), { target: { value: '/repo/wt' } })
    fireEvent.change(screen.getByLabelText('Repository identity'), { target: { value: 'origin' } })
    fireEvent.change(screen.getByLabelText('Head'), { target: { value: 'abc' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[1] as HTMLElement)
    await waitFor(() => { expect(onSaveVerification).toHaveBeenCalled() })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('disables both editors while another operation is pending', () => {
    settings({}, true)
    expect(screen.getByLabelText('節點').hasAttribute('disabled')).toBe(true)
    expect(screen.getByLabelText('Head').hasAttribute('disabled')).toBe(true)
  })

  it('reports a saved profile edit', async () => {
    const { onSaveProfile } = settings()
    fireEvent.change(screen.getByLabelText('節點'), { target: { value: 'execute' } })
    fireEvent.click(screen.getAllByRole('button', { name: '儲存' })[0] as HTMLElement)
    expect(await screen.findByRole('status')).toBeTruthy()
    expect(onSaveProfile).toHaveBeenCalled()
  })

  it('leaves the form inert when the run declares no node', () => {
    const empty = view([], [])
    render(
      <NodeProfileSettings
        view={empty}
        expectedRevision={empty.revision}
        pending={false}
        onSaveProfile={vi.fn()}
        onSaveVerification={vi.fn()}
        t={t}
      />,
    )
    expect((screen.getAllByRole('button', { name: '儲存' })[0] as HTMLElement).hasAttribute('disabled')).toBe(true)
  })

  it('reselects the first node when the selected one leaves the graph', () => {
    const current = view(
      [node({ id: 'plan' as never })],
      [specNode({ id: 'plan' as never, title: 'Only node' })],
    )
    const { rerender } = render(
      <NodeProfileSettings
        view={current}
        expectedRevision={current.revision}
        pending={false}
        onSaveProfile={vi.fn()}
        onSaveVerification={vi.fn()}
        t={t}
      />,
    )
    const replaced = view(
      [node({ id: 'other' as never })],
      [specNode({ id: 'other' as never, title: 'Replacement' })],
      { revision: 5 },
    )
    rerender(
      <NodeProfileSettings
        view={replaced}
        expectedRevision={replaced.revision}
        pending={false}
        onSaveProfile={vi.fn()}
        onSaveVerification={vi.fn()}
        t={t}
      />,
    )
    expect(screen.getByLabelText<HTMLSelectElement>('節點').value).toBe('other')
  })
})
