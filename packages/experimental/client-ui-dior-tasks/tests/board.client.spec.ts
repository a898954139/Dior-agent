import { describe, expect, it } from 'vitest'
import { deriveTaskCards } from '../src/client/board.ts'
import { byId, node, sessionWithRun, summary } from './fixture.client.ts'

describe('deriveTaskCards', () => {
  it('excludes a session with no diorController projection', () => {
    const columns = deriveTaskCards(byId([summary({ id: 'session-1' as never })]))
    expect(columns.running).toEqual([])
    expect(columns.paused).toEqual([])
    expect(columns.complete).toEqual([])
  })

  it('excludes a session whose diorController projection carries no run', () => {
    const columns = deriveTaskCards(byId([
      summary({
        id: 'session-1' as never,
        projectionValues: {
          diorController: {
            rootSessionId: 'session-1' as never, run: null, objective: null, pullRequestUrl: null, commit: null,
          },
        },
      }),
    ]))
    expect(columns.running).toEqual([])
    expect(columns.paused).toEqual([])
    expect(columns.complete).toEqual([])
  })

  it('places a running run in the running column', () => {
    const columns = deriveTaskCards(byId([sessionWithRun('session-1', 'running')]))
    expect(columns.running).toHaveLength(1)
    expect(columns.running[0]?.sessionId).toBe('session-1')
    expect(columns.paused).toEqual([])
    expect(columns.complete).toEqual([])
  })

  it('places a blocked run in the paused column with its blockedReason', () => {
    const columns = deriveTaskCards(byId([
      sessionWithRun('session-1', 'blocked', { blockedReason: 'git-failure' }),
    ]))
    expect(columns.paused).toHaveLength(1)
    expect(columns.paused[0]?.blockedReason).toBe('git-failure')
    expect(columns.running).toEqual([])
    expect(columns.complete).toEqual([])
  })

  it('places a complete run in the complete column', () => {
    const columns = deriveTaskCards(byId([sessionWithRun('session-1', 'complete')]))
    expect(columns.complete).toHaveLength(1)
    expect(columns.running).toEqual([])
    expect(columns.paused).toEqual([])
  })

  it('carries no blockedReason on a running or complete card', () => {
    const columns = deriveTaskCards(byId([
      sessionWithRun('session-1', 'running'),
      sessionWithRun('session-2', 'complete'),
    ]))
    expect(columns.running[0]?.blockedReason).toBeUndefined()
    expect(columns.complete[0]?.blockedReason).toBeUndefined()
  })

  it('sorts cards within a column by updatedAt descending', () => {
    const columns = deriveTaskCards(byId([
      sessionWithRun('older', 'running', {}, { updatedAt: 100 }),
      sessionWithRun('newer', 'running', {}, { updatedAt: 200 }),
      sessionWithRun('middle', 'running', {}, { updatedAt: 150 }),
    ]))
    expect(columns.running.map(card => card.sessionId)).toEqual(['newer', 'middle', 'older'])
  })

  it('derives the current node as the first running node', () => {
    const columns = deriveTaskCards(byId([
      sessionWithRun('session-1', 'running', {
        nodes: [
          node({ id: 'plan' as never, status: 'completed' }),
          node({ id: 'execute' as never, status: 'running' }),
          node({ id: 'review' as never, status: 'pending' }),
        ],
      }),
    ]))
    expect(columns.running[0]?.currentNode).toEqual({ id: 'execute', status: 'running' })
  })

  it('falls back to the first pending node when none is running', () => {
    const columns = deriveTaskCards(byId([
      sessionWithRun('session-1', 'running', {
        nodes: [
          node({ id: 'plan' as never, status: 'completed' }),
          node({ id: 'execute' as never, status: 'pending' }),
          node({ id: 'review' as never, status: 'pending' }),
        ],
      }),
    ]))
    expect(columns.running[0]?.currentNode).toEqual({ id: 'execute', status: 'pending' })
  })

  it('leaves currentNode undefined when no node is running or pending', () => {
    const columns = deriveTaskCards(byId([
      sessionWithRun('session-1', 'complete', {
        nodes: [node({ id: 'plan' as never, status: 'completed' })],
      }),
    ]))
    expect(columns.complete[0]?.currentNode).toBeUndefined()
  })

  it('omits currentNode on a complete run even when a conditional node never triggered and stayed pending (Item 3)', () => {
    const columns = deriveTaskCards(byId([
      sessionWithRun('session-1', 'complete', {
        nodes: [
          node({ id: 'plan' as never, status: 'completed' }),
          node({ id: 'execute' as never, status: 'completed' }),
          // A conditional node the graph never activated: correctly stays
          // pending forever, and must not read as "still in progress" once
          // the run itself is complete.
          node({ id: 'security-review' as never, status: 'pending' }),
        ],
      }),
    ]))
    expect(columns.complete[0]?.currentNode).toBeUndefined()
  })

  it('still resolves a running or pending currentNode for a non-complete run', () => {
    const columns = deriveTaskCards(byId([
      sessionWithRun('session-1', 'blocked', {
        blockedReason: 'blocker',
        nodes: [node({ id: 'plan' as never, status: 'pending' })],
      }),
    ]))
    expect(columns.paused[0]?.currentNode).toEqual({ id: 'plan', status: 'pending' })
  })

  it('counts completed nodes over the total node count', () => {
    const columns = deriveTaskCards(byId([
      sessionWithRun('session-1', 'running', {
        nodes: [
          node({ id: 'plan' as never, status: 'completed' }),
          node({ id: 'audit' as never, status: 'completed' }),
          node({ id: 'execute' as never, status: 'running' }),
          node({ id: 'review' as never, status: 'pending' }),
        ],
      }),
    ]))
    expect(columns.running[0]?.nodesCompleted).toBe(2)
    expect(columns.running[0]?.nodesTotal).toBe(4)
  })

  it('carries revision, workflowDefinitionId, and session identity fields', () => {
    const columns = deriveTaskCards(byId([
      sessionWithRun('session-1', 'running', { revision: 7 }, {
        displayTitle: 'My session',
        cwd: '/repo',
        updatedAt: 555,
      }),
    ]))
    const card = columns.running[0]!
    expect(card.revision).toBe(7)
    expect(card.displayTitle).toBe('My session')
    expect(card.cwd).toBe('/repo')
    expect(card.updatedAt).toBe(555)
    expect(card.workflowDefinitionId).toBe('bug-fix')
  })

  it('carries the objective, pull-request URL, and commit from the projection when present', () => {
    const columns = deriveTaskCards(byId([
      sessionWithRun('session-1', 'running', {}, {}, {
        objective: 'Fix the flaky retry test',
        pullRequestUrl: 'https://example.invalid/pr/1',
        commit: 'cafef00d',
      }),
    ]))
    const card = columns.running[0]!
    expect(card.objective).toBe('Fix the flaky retry test')
    expect(card.pullRequestUrl).toBe('https://example.invalid/pr/1')
    expect(card.commit).toBe('cafef00d')
  })

  it('omits objective, pullRequestUrl, and commit when the projection has not recorded them', () => {
    const columns = deriveTaskCards(byId([sessionWithRun('session-1', 'running')]))
    const card = columns.running[0]!
    expect('objective' in card).toBe(false)
    expect('pullRequestUrl' in card).toBe(false)
    expect('commit' in card).toBe(false)
  })

  it('omits cwd when the session has none', () => {
    const columns = deriveTaskCards(byId([sessionWithRun('session-1', 'running')]))
    expect('cwd' in columns.running[0]!).toBe(false)
  })

  it('places every session with a run into exactly one column across a mixed list', () => {
    const columns = deriveTaskCards(byId([
      summary({ id: 'no-run' as never }),
      sessionWithRun('r1', 'running'),
      sessionWithRun('b1', 'blocked', { blockedReason: 'question' }),
      sessionWithRun('c1', 'complete'),
    ]))
    expect(columns.running.map(c => c.sessionId)).toEqual(['r1'])
    expect(columns.paused.map(c => c.sessionId)).toEqual(['b1'])
    expect(columns.complete.map(c => c.sessionId)).toEqual(['c1'])
  })
})
