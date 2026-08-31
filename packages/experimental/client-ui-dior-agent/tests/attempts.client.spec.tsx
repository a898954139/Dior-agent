// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import { DiorAttempts } from '../src/client/DiorAttempts.tsx'
import { attempt, node, t } from './fixture.client.ts'

afterEach(cleanup)

describe('DiorAttempts', () => {
  it('renders the whole supersedes chain, keeping the rejected predecessor visible', () => {
    const current = node({
      id: 'execute' as never,
      attempts: [
        attempt({ id: 'a1' as never, nodeId: 'execute' as never, status: 'rejected', rejectionFeedback: 'missing a test' }),
        attempt({ id: 'a2' as never, nodeId: 'execute' as never, ordinal: 2, supersedes: 'a1' as never, status: 'running' }),
      ],
    })
    render(<DiorAttempts node={current} t={t} />)
    const first = screen.getByTestId('dior-attempt-a1')
    expect(within(first).getByText('第 1 次嘗試')).toBeTruthy()
    expect(within(first).getByText('首次嘗試')).toBeTruthy()
    expect(within(first).getByText('審查意見：missing a test')).toBeTruthy()
    const second = screen.getByTestId('dior-attempt-a2')
    expect(within(second).getByText('第 2 次嘗試')).toBeTruthy()
    expect(within(second).getByText('取代 a1')).toBeTruthy()
    expect(within(second).getByText('狀態：執行中')).toBeTruthy()
  })

  it('labels every attempt status', () => {
    const statuses = ['running', 'completed', 'rejected', 'failed', 'cancelled', 'interrupted'] as const
    const current = node({
      id: 'execute' as never,
      attempts: statuses.map((status, index) => attempt({
        id: `a${index + 1}` as never,
        nodeId: 'execute' as never,
        ordinal: index + 1,
        supersedes: index === 0 ? null : `a${index}` as never,
        status,
      })),
    })
    render(<DiorAttempts node={current} t={t} />)
    for (const label of ['執行中', '已完成', '已退回', '失敗', '已取消', '已中斷']) {
      expect(screen.getAllByText(`狀態：${label}`).length).toBeGreaterThan(0)
    }
  })

  it('explains an empty attempt chain and an absent artifact set', () => {
    render(<DiorAttempts node={node({ id: 'plan' as never })} t={t} />)
    expect(screen.getByText('尚未有任何嘗試。')).toBeTruthy()
    expect(screen.getByText('此節點尚未產生產物。')).toBeTruthy()
  })

  it('renders artifact receipts with their size and digest', () => {
    const current = node({
      id: 'execute' as never,
      outputArtifacts: [{ id: 'patch.diff', digest: 'abc123', size: 2048 }],
    })
    render(<DiorAttempts node={current} t={t} />)
    const receipt = screen.getByTestId('dior-artifact-patch.diff')
    expect(within(receipt).getByText('patch.diff（2048 位元組）')).toBeTruthy()
    expect(within(receipt).getByText('摘要 abc123')).toBeTruthy()
  })

  it('renders the handoff a dependent node received from its producer', () => {
    const current = node({
      id: 'review' as never,
      handoff: { sourceNodeId: 'execute' as never, summary: 'patch applied', artifacts: [] },
    })
    render(<DiorAttempts node={current} t={t} />)
    expect(screen.getByText('來源節點 execute')).toBeTruthy()
    expect(screen.getByText('摘要：patch applied')).toBeTruthy()
  })

  it('renders an attempt summary when the attempt recorded one', () => {
    const current = node({
      id: 'execute' as never,
      attempts: [attempt({ id: 'a1' as never, nodeId: 'execute' as never, summary: 'done' })],
    })
    render(<DiorAttempts node={current} t={t} />)
    expect(within(screen.getByTestId('dior-attempt-a1')).getByText('摘要：done')).toBeTruthy()
  })
})
