// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { NodeControls, nodeControlAvailability } from '../src/client/NodeControls.tsx'
import { buildNodeCards } from '../src/client/graph.ts'
import type { DiorNodeCard } from '../src/client/graph.ts'
import { linearView, node, specNode, t, view } from './fixture.client.ts'

afterEach(cleanup)

function card(
  overrides: Parameters<typeof node>[0],
  spec: Partial<Parameters<typeof specNode>[0]> = {},
  ready = true,
): DiorNodeCard {
  const current = view(
    [node(overrides)],
    [specNode({ id: overrides.id, ...spec })],
    ready ? {} : { taskCurrent: [{ id: `task-${overrides.id}` as never, revision: 1, status: 'pending', ready: false }] },
  )
  const [only] = buildNodeCards(current)
  if (only === undefined) throw new Error('fixture produced no card')
  return only
}

describe('nodeControlAvailability', () => {
  it('offers Start only for a pending node whose dependencies and task are ready', () => {
    expect(nodeControlAvailability(card({ id: 'a' as never })).start).toBe(true)
    expect(nodeControlAvailability(card({ id: 'a' as never }, {}, false)).start).toBe(false)
  })

  it('offers Retry for every recoverable terminal state', () => {
    for (const status of ['failed', 'cancelled', 'changes_requested', 'blocked'] as const) {
      expect(nodeControlAvailability(card({ id: 'a' as never, status })).retry).toBe(true)
    }
    expect(nodeControlAvailability(card({ id: 'a' as never, status: 'completed' })).retry).toBe(false)
  })

  it('offers Request-Changes only on a review-kind node', () => {
    const review = card({ id: 'a' as never, kind: 'review', status: 'awaiting_approval' }, { kind: 'review' })
    const execute = card({ id: 'a' as never, kind: 'execute', status: 'awaiting_approval' }, { kind: 'execute' })
    expect(nodeControlAvailability(review).requestChanges).toBe(true)
    expect(nodeControlAvailability(execute).requestChanges).toBe(false)
  })

  it('offers Request-Changes on a failed HostVerify node', () => {
    const host = card({ id: 'a' as never, kind: 'host_verify', status: 'failed' }, { kind: 'host_verify' })
    expect(nodeControlAvailability(host).requestChanges).toBe(true)
  })

  it('offers Pause while pending or running and Cancel only while running', () => {
    expect(nodeControlAvailability(card({ id: 'a' as never, status: 'running' })).cancel).toBe(true)
    expect(nodeControlAvailability(card({ id: 'a' as never })).cancel).toBe(false)
    expect(nodeControlAvailability(card({ id: 'a' as never })).block).toBe(true)
    expect(nodeControlAvailability(card({ id: 'a' as never, status: 'completed' })).block).toBe(false)
  })
})

describe('NodeControls', () => {
  it('renders nothing when a completed node permits no control', () => {
    const { container } = render(
      <NodeControls card={card({ id: 'a' as never, status: 'completed' })} expectedRevision={4} pending={false} onAction={vi.fn()} t={t} />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('refuses to submit a Pause without both a code and a reason', () => {
    const onAction = vi.fn()
    render(<NodeControls card={card({ id: 'a' as never })} expectedRevision={4} pending={false} onAction={onAction} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: '暫停' }))
    expect(screen.getByRole('alert').textContent).toBe('請輸入暫停代碼和原因。')
    expect(onAction).not.toHaveBeenCalled()
  })

  it('submits a Pause from the Enter key once both fields are filled', () => {
    const onAction = vi.fn()
    render(<NodeControls card={card({ id: 'a' as never })} expectedRevision={4} pending={false} onAction={onAction} t={t} />)
    fireEvent.change(screen.getByLabelText('暫停代碼'), { target: { value: 'blocked' } })
    const message = screen.getByLabelText('暫停原因')
    fireEvent.change(message, { target: { value: 'needs a decision' } })
    fireEvent.keyDown(message, { key: 'Enter' })
    expect(onAction).toHaveBeenCalledWith('block', { code: 'blocked', message: 'needs a decision' })
  })

  it('leaves a non-Enter key in the reason field alone', () => {
    const onAction = vi.fn()
    render(<NodeControls card={card({ id: 'a' as never })} expectedRevision={4} pending={false} onAction={onAction} t={t} />)
    fireEvent.change(screen.getByLabelText('暫停代碼'), { target: { value: 'blocked' } })
    fireEvent.change(screen.getByLabelText('暫停原因'), { target: { value: 'why' } })
    fireEvent.keyDown(screen.getByLabelText('暫停原因'), { key: 'a' })
    expect(onAction).not.toHaveBeenCalled()
  })

  it('disables every control while an operation is pending', () => {
    render(<NodeControls card={card({ id: 'a' as never })} expectedRevision={4} pending onAction={vi.fn()} t={t} />)
    expect(screen.getByRole('button', { name: '開始' }).hasAttribute('disabled')).toBe(true)
  })

  it('reports Start against a graph-derived incomplete dependency', () => {
    const [, execute] = buildNodeCards(linearView({
      nodes: [
        node({ id: 'plan' as never, kind: 'plan', status: 'pending' }),
        node({ id: 'execute' as never, kind: 'execute', status: 'pending' }),
        node({ id: 'review' as never, kind: 'review', status: 'pending' }),
      ],
    }))
    if (execute === undefined) throw new Error('fixture produced no execute card')
    expect(nodeControlAvailability(execute).start).toBe(false)
  })
})
