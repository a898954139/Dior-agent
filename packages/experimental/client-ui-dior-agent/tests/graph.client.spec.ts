// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  buildGraphEdges,
  buildNodeCards,
  graphColumns,
  graphDepths,
  groupNodeCards,
  laneForNode,
  DIOR_LANES,
} from '../src/client/graph.ts'
import type { DiorControllerNodeSnapshot } from '../src/client/controller-contract.ts'
import { diamondView, linearView, node, specNode, view } from './fixture.client.ts'

const readyTask = { id: 'task-x' as DiorControllerNodeSnapshot['taskId'], revision: 1, status: 'pending' as const, ready: true }
const blockedTask = { ...readyTask, ready: false }

describe('laneForNode', () => {
  it('places a pending node in ready only when its dependencies and task agree', () => {
    const pending = node({ id: 'execute' as never })
    expect(laneForNode(pending, true, readyTask)).toBe('ready')
    expect(laneForNode(pending, false, readyTask)).toBe('pending')
    expect(laneForNode(pending, true, blockedTask)).toBe('pending')
    expect(laneForNode(pending, true, undefined)).toBe('pending')
  })

  it('derives every other lane from node status alone', () => {
    expect(laneForNode(node({ id: 'a' as never, status: 'completed' }), false, undefined)).toBe('completed')
    expect(laneForNode(node({ id: 'a' as never, status: 'blocked' }), true, readyTask)).toBe('blocked')
    expect(laneForNode(node({ id: 'a' as never, status: 'failed' }), true, readyTask)).toBe('blocked')
    expect(laneForNode(node({ id: 'a' as never, status: 'cancelled' }), true, readyTask)).toBe('blocked')
    expect(laneForNode(node({ id: 'a' as never, status: 'running' }), false, undefined)).toBe('running')
    expect(laneForNode(node({ id: 'a' as never, status: 'awaiting_approval' }), false, undefined)).toBe('running')
    expect(laneForNode(node({ id: 'a' as never, status: 'changes_requested' }), false, undefined)).toBe('running')
  })
})

describe('buildNodeCards', () => {
  it('derives dependency completion from graph edges on a linear chain', () => {
    const cards = buildNodeCards(linearView())
    expect(cards.map(card => card.spec.id)).toEqual(['plan', 'execute', 'review'])
    expect(cards[1]?.dependenciesComplete).toBe(true)
    expect(cards[2]?.dependenciesComplete).toBe(false)
  })

  it('requires every predecessor of a join node on a diamond graph', () => {
    const cards = buildNodeCards(diamondView())
    const join = cards.find(card => card.spec.id === 'review')
    expect(join?.dependenciesComplete).toBe(false)
    const right = cards.find(card => card.spec.id === 'right')
    expect(right?.dependenciesComplete).toBe(true)
  })

  it('marks ready and running nodes as the execution frontier', () => {
    const cards = buildNodeCards(diamondView())
    expect(cards.filter(card => card.frontier).map(card => card.spec.id).sort()).toEqual(['left', 'right'])
  })

  it('drops a controller node the GraphSpec does not declare', () => {
    const current = view(
      [node({ id: 'plan' as never }), node({ id: 'ghost' as never })],
      [specNode({ id: 'plan' as never })],
    )
    expect(buildNodeCards(current).map(card => card.spec.id)).toEqual(['plan'])
  })

  it('skips a declared node the controller has not materialized yet', () => {
    const current = view(
      [node({ id: 'plan' as never })],
      [specNode({ id: 'plan' as never }), specNode({ id: 'later' as never, dependsOn: ['plan'] as never })],
    )
    expect(buildNodeCards(current).map(card => card.spec.id)).toEqual(['plan'])
  })
})

describe('groupNodeCards', () => {
  it('returns every lane with dynamic membership', () => {
    const lanes = groupNodeCards(buildNodeCards(diamondView()))
    expect(Object.keys(lanes).sort()).toEqual([...DIOR_LANES].sort())
    expect(lanes.completed.map(card => card.spec.id)).toEqual(['plan'])
    expect(lanes.running.map(card => card.spec.id)).toEqual(['left'])
    expect(lanes.ready.map(card => card.spec.id)).toEqual(['right'])
    expect(lanes.pending.map(card => card.spec.id)).toEqual(['review'])
    expect(lanes.blocked).toEqual([])
  })
})

describe('buildGraphEdges', () => {
  it('emits one edge per declared dependency and flags those feeding the frontier', () => {
    const edges = buildGraphEdges(buildNodeCards(diamondView()))
    expect(edges.map(edge => `${edge.from}->${edge.to}`)).toEqual([
      'plan->left', 'plan->right', 'left->review', 'right->review',
    ])
    expect(edges.filter(edge => edge.frontier).map(edge => edge.to)).toEqual(['left', 'right'])
  })

  it('skips an edge whose predecessor is absent from the rendered graph', () => {
    const current = view(
      [node({ id: 'execute' as never })],
      [specNode({ id: 'execute' as never, dependsOn: ['missing'] as never })],
    )
    expect(buildGraphEdges(buildNodeCards(current))).toEqual([])
  })
})

describe('graphDepths and graphColumns', () => {
  it('gives each node its longest path from a root', () => {
    const depths = graphDepths(buildNodeCards(diamondView()))
    expect(depths.get('plan' as never)).toBe(0)
    expect(depths.get('left' as never)).toBe(1)
    expect(depths.get('right' as never)).toBe(1)
    expect(depths.get('review' as never)).toBe(2)
  })

  it('places parallel branches in one column and orders columns by depth', () => {
    const columns = graphColumns(buildNodeCards(diamondView()))
    expect(columns.map(column => column.map(card => card.spec.id))).toEqual([
      ['plan'], ['left', 'right'], ['review'],
    ])
  })

  it('treats a node whose only predecessor is absent as a root', () => {
    const current = view(
      [node({ id: 'orphan' as never })],
      [specNode({ id: 'orphan' as never, dependsOn: ['gone'] as never })],
    )
    expect(graphColumns(buildNodeCards(current)).length).toBe(1)
  })
})
