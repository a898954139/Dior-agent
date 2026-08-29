// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { DiorMemoryCandidates, type DiorMemoryCandidatesProps } from '../src/client/DiorMemoryCandidates.tsx'
import type { DiorControllerMemoryCandidate } from '../src/client/controller-contract.ts'

const t: DiorMemoryCandidatesProps['t'] = (key, values) => {
  let text: string = key
  for (const [name, value] of Object.entries(values ?? {})) text = text.replace(`{${name}}`, String(value))
  return text
}

afterEach(cleanup)

const candidate: DiorControllerMemoryCandidate = {
  id: 'memory-candidate-1' as never,
  revision: 2,
  file: 'MEMORY.md',
  content: 'Keep verification read-only.',
  contentSha256: 'hash',
  origin: 'review',
  status: 'pending',
}

describe('DiorMemoryCandidates', () => {
  it('shows bounded candidate provenance and dispatches accept/reject actions', () => {
    const onAction = vi.fn()
    render(<DiorMemoryCandidates candidates={[candidate]} pendingId={null} onAction={onAction} t={t} />)
    expect(screen.getByText(candidate.content)).toBeTruthy()
    expect(screen.getByText('candidate.file')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'candidate.accept' }))
    expect(onAction).toHaveBeenCalledWith(candidate, 'accept')
    fireEvent.click(screen.getByRole('button', { name: 'candidate.reject' }))
    expect(onAction).toHaveBeenCalledWith(candidate, 'reject')
  })

  it('hides controls while a candidate operation is pending and handles settled rows', () => {
    const settled = { ...candidate, status: 'accepted' as const }
    render(<DiorMemoryCandidates candidates={[settled]} pendingId={candidate.id as string} onAction={vi.fn()} t={t} />)
    expect(screen.getByText('candidate.empty')).toBeTruthy()
    expect(screen.getByText('candidate.statusLine')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })
})
