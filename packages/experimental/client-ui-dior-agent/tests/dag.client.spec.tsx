// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { DiorGraph } from '../src/client/DiorGraph.tsx'
import { buildNodeCards } from '../src/client/graph.ts'
import { diamondView, linearView, t } from './fixture.client.ts'

afterEach(cleanup)

describe('DiorGraph', () => {
  it('renders one box per node and one line per dependsOn edge', () => {
    render(<DiorGraph cards={buildNodeCards(diamondView())} t={t} />)
    for (const id of ['plan', 'left', 'right', 'review']) {
      expect(screen.getByTestId(`dior-graph-node-${id}`)).toBeTruthy()
    }
    for (const edge of ['plan-left', 'plan-right', 'left-review', 'right-review']) {
      expect(screen.getByTestId(`dior-edge-${edge}`)).toBeTruthy()
    }
  })

  it('renders GraphSpec titles as content rather than translated labels', () => {
    render(<DiorGraph cards={buildNodeCards(diamondView())} t={t} />)
    expect(screen.getByTestId('dior-graph-node-left').textContent).toContain('Left branch')
    expect(screen.getByTestId('dior-graph-node-review').textContent).toContain('Join review')
  })

  it('highlights the execution frontier and the edges feeding it', () => {
    const { container } = render(<DiorGraph cards={buildNodeCards(diamondView())} t={t} />)
    expect(screen.getByTestId('dior-frontier-left')).toBeTruthy()
    expect(screen.getByTestId('dior-frontier-right')).toBeTruthy()
    expect(screen.queryByTestId('dior-frontier-review')).toBeNull()
    const frontierEdge = screen.getByTestId('dior-edge-plan-left')
    const plainEdge = screen.getByTestId('dior-edge-left-review')
    expect(frontierEdge.getAttribute('class')).not.toBe(plainEdge.getAttribute('class'))
    expect(container.querySelector('svg')).toBeTruthy()
  })

  it('lays a linear chain out one node per depth', () => {
    render(<DiorGraph cards={buildNodeCards(linearView())} t={t} />)
    const plan = screen.getByTestId('dior-graph-node-plan').querySelector('rect')
    const execute = screen.getByTestId('dior-graph-node-execute').querySelector('rect')
    expect(Number(execute?.getAttribute('x'))).toBeGreaterThan(Number(plan?.getAttribute('x')))
    expect(execute?.getAttribute('y')).toBe(plan?.getAttribute('y'))
  })

  it('explains an empty graph instead of rendering an empty canvas', () => {
    render(<DiorGraph cards={[]} t={t} />)
    expect(screen.getByText('此執行沒有可顯示的節點。')).toBeTruthy()
  })
})
