// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { DiorMemoryCandidates } from '../src/client/DiorMemoryCandidates.tsx'
import { candidate, t } from './fixture.client.ts'

afterEach(cleanup)

describe('DiorMemoryCandidates', () => {
  it('renders each pending candidate with its file, origin, and revision', () => {
    render(<DiorMemoryCandidates candidates={[candidate()]} pendingId={null} onAction={vi.fn()} t={t} />)
    expect(screen.getByText('prefer the graph view')).toBeTruthy()
    expect(screen.getByText('檔案：MEMORY.md')).toBeTruthy()
    expect(screen.getByText('來源：Review')).toBeTruthy()
    expect(screen.getByText('候選版本 2')).toBeTruthy()
  })

  it('labels each supported category', () => {
    const categories = ['user', 'project', 'skill-domain'] as const
    const labels = ['使用者', '專案', '技能領域']
    categories.forEach((category, index) => {
      cleanup()
      render(
        <DiorMemoryCandidates
          candidates={[{ ...candidate(), category }]}
          pendingId={null}
          onAction={vi.fn()}
          t={t}
        />,
      )
      expect(within(screen.getByTestId('dior-candidate-category-candidate-1')).getByText(`分類：${labels[index]}`)).toBeTruthy()
    })
  })

  it('renders the projected category on the candidate card', () => {
    render(<DiorMemoryCandidates candidates={[candidate()]} pendingId={null} onAction={vi.fn()} t={t} />)
    expect(screen.getByText('分類：專案')).toBeTruthy()
  })

  it('dispatches accept and reject for one candidate', () => {
    const onAction = vi.fn()
    const only = candidate()
    render(<DiorMemoryCandidates candidates={[only]} pendingId={null} onAction={onAction} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: '接受候選' }))
    expect(onAction).toHaveBeenCalledWith(only, 'accept')
    fireEvent.click(screen.getByRole('button', { name: '拒絕候選' }))
    expect(onAction).toHaveBeenCalledWith(only, 'reject')
  })

  it('disables both controls while another candidate operation is pending', () => {
    render(<DiorMemoryCandidates candidates={[candidate()]} pendingId="candidate-1" onAction={vi.fn()} t={t} />)
    expect(screen.getByRole('button', { name: '接受候選' }).hasAttribute('disabled')).toBe(true)
  })

  it('summarizes settled candidates outside the pending list', () => {
    render(
      <DiorMemoryCandidates
        candidates={[candidate({ id: 'candidate-2', status: 'accepted' })]}
        pendingId={null}
        onAction={vi.fn()}
        t={t}
      />,
    )
    expect(screen.getByText('目前沒有待審查的學習候選。')).toBeTruthy()
    expect(screen.getByText('candidate-2：已接受')).toBeTruthy()
  })

  it('labels a HostVerify-origin candidate', () => {
    render(
      <DiorMemoryCandidates candidates={[candidate({ origin: 'host_verify' })]} pendingId={null} onAction={vi.fn()} t={t} />,
    )
    expect(screen.getByText('來源：HostVerify')).toBeTruthy()
  })

  it('labels the remaining settled statuses', () => {
    render(
      <DiorMemoryCandidates
        candidates={[
          candidate({ id: 'c-a', status: 'accepting' }),
          candidate({ id: 'c-r', status: 'rejected' }),
        ]}
        pendingId={null}
        onAction={vi.fn()}
        t={t}
      />,
    )
    expect(screen.getByText(/c-a：接受中/u)).toBeTruthy()
    expect(screen.getByText(/c-r：已拒絕/u)).toBeTruthy()
  })
})
