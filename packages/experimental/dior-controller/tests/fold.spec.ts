import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import type { GraphSpec } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { DiorControllerAttempt, DiorControllerNodeSnapshot, DiorControllerProjection, DiorControllerSnapshot } from '../src/types.ts'
import {
  applyDiorControllerEvent,
  applyDiorControllerProjection,
  decodeDiorControllerChange,
  emptyDiorControllerFoldState,
  foldDiorController,
} from '../src/fold.ts'

const profile = { provider: 'claude-code' as const, model: 'model', reasoningEffort: 'high' }

/** Linear plan → execute → review graph; `execute` is the only mutating node. */
const nodeIds = ['plan', 'execute', 'review'] as const

function graphSpec(): GraphSpec {
  return {
    version: 1,
    workflowDefinitionId: 'bug-fix',
    selectionReason: 'test graph',
    profiles: { default: profile },
    nodes: [
      { id: 'plan' as never, kind: 'plan', dependsOn: [], profileId: 'default', mutating: false, conditional: false, title: 'Plan', instructions: 'plan it' },
      { id: 'execute' as never, kind: 'execute', dependsOn: ['plan' as never], profileId: 'default', mutating: true, conditional: false, title: 'Execute', instructions: 'do it' },
      { id: 'review' as never, kind: 'review', dependsOn: ['execute' as never], profileId: 'default', mutating: false, conditional: false, title: 'Review', instructions: 'review it' },
    ],
  }
}

function attempt(nodeId: string, ordinal: number, update: Partial<DiorControllerAttempt> = {}): DiorControllerAttempt {
  return {
    id: `attempt-${nodeId}-${ordinal}` as never,
    nodeId: nodeId as never,
    ordinal,
    supersedes: ordinal === 1 ? null : `attempt-${nodeId}-${ordinal - 1}` as never,
    status: 'running',
    rejectionFeedback: null,
    ...update,
  }
}

function base(): DiorControllerSnapshot {
  return {
    id: 'run-1', revision: 1, rootSessionId: SessionId('root-1'), goalRef: { id: 'goal-1' as never, initialRevision: 1 },
    graphSpec: graphSpec(),
    nodes: nodeIds.map(id => ({
      id: id as never,
      kind: id === 'plan' ? 'plan' : id === 'execute' ? 'execute' : 'review',
      taskId: TeamTaskId(`task-${id}`),
      profile,
      status: 'pending' as const,
      attempts: [],
    })),
    runState: 'running',
    goalCompleted: false,
  }
}

function event(seq: number, run: DiorControllerSnapshot, root = run.rootSessionId): SessionEvent {
  return { seq, type: 'dior/control', data: { version: 1, run: { ...run, rootSessionId: root } } } as unknown as SessionEvent
}

const MAX_TEXT_LENGTH = 256

/** Empty projection scoped to one root, with `run` overridable per test. */
function emptyProjection(rootSessionId: SessionId, run: DiorControllerSnapshot | null = null): DiorControllerProjection {
  return { rootSessionId, run, objective: null, pullRequestUrl: null, commit: null }
}

function runEvent(seq: number, rootSessionId: SessionId, objective: string): SessionEvent {
  return { seq, type: 'dior/run', data: { version: 1, run: { rootSessionId, objective } } } as unknown as SessionEvent
}

function gitOutcomeEvent(
  seq: number,
  update: { readonly ok?: boolean; readonly commit?: string; readonly url?: string },
): SessionEvent {
  return { seq, type: 'dior/git', data: { phase: 'outcome', ok: true, ...update } } as unknown as SessionEvent
}

function next(run: DiorControllerSnapshot, update: Partial<DiorControllerNodeSnapshot>, nodeId = 'plan'): DiorControllerSnapshot {
  return { ...run, revision: run.revision + 1, nodes: run.nodes.map(item => item.id === nodeId ? { ...item, ...update } : item) }
}

describe('Dior controller fold', () => {
  it('replays the complete graph path and Goal revision progression', () => {
    let current = base()
    const events: SessionEvent[] = [event(0, current)]
    for (const id of nodeIds) {
      current = next(current, { status: 'running', attempts: [attempt(id, 1)], currentAttemptId: `attempt-${id}-1` as never }, id)
      events.push(event(events.length, current))
      current = next(current, {
        status: 'completed',
        attempts: [attempt(id, 1, { status: 'completed' })],
        decision: 'pass',
        summary: `${id} summary`,
        outputArtifacts: [{ id: `${id}-result`, digest: `digest-${id}`, size: 1 }],
      }, id)
      events.push(event(events.length, current))
    }
    current = { ...current, revision: current.revision + 1, goalCompleted: true, runState: 'complete' }
    events.push(event(events.length, current))
    expect(foldDiorController(SessionId('root-1'), events)).toEqual(current)
  })

  it('isolates foreign roots in fold and projection while applying valid progression', () => {
    const first = base()
    const second = next(first, { status: 'running', attempts: [attempt('plan', 1)], currentAttemptId: 'attempt-plan-1' as never })
    const state = emptyDiorControllerFoldState(SessionId('root-1'))
    applyDiorControllerEvent(state, event(0, first))
    applyDiorControllerEvent(state, event(1, second, SessionId('other-root')))
    expect(state.run).toEqual(first)
    const projection = applyDiorControllerProjection(
      emptyProjection(SessionId('root-1'), first),
      event(1, second, SessionId('other-root')),
      MAX_TEXT_LENGTH,
    )
    expect(projection.run).toEqual(first)
    const progressed = applyDiorControllerProjection(projection, event(1, second), MAX_TEXT_LENGTH)
    expect(progressed.run).toEqual(second)
  })

  it('fails closed on malformed events, stale revisions, and mutable references', () => {
    const run = base()
    const malformed = [
      null,
      { version: 2, run },
      { version: 1, run: { ...run, unknown: true } },
      { version: 1, run: { ...run, nodes: [] } },
      { version: 1, run: { ...run, graphSpec: { ...run.graphSpec, version: 2 } } },
      { version: 1, run: { ...run, nodes: run.nodes.map(node => ({ ...node, profile: { ...profile, unknown: true } })) } },
      { version: 1, run: { ...run, nodes: run.nodes.map(node => ({ ...node, profile: { ...profile, provider: 'bad' } })) } },
      // A node whose kind disagrees with its GraphSpec node.
      { version: 1, run: { ...run, nodes: run.nodes.map((node, index) => index === 0 ? { ...node, kind: 'review' } : node) } },
      // runState and blockedReason must agree.
      { version: 1, run: { ...run, runState: 'blocked' } },
      { version: 1, run: { ...run, blockedReason: 'blocker' } },
      { version: 1, run: { ...run, runState: 'blocked', blockedReason: 'not-a-reason' } },
    ]
    for (const value of malformed) expect(() => decodeDiorControllerChange(value)).toThrow()
    const state = emptyDiorControllerFoldState(SessionId('root-1'))
    applyDiorControllerEvent(state, event(0, run))
    expect(() => { applyDiorControllerEvent(state, event(1, { ...run, revision: 3 })) }).toThrow()
    expect(() => { applyDiorControllerEvent(state, event(1, { ...run, revision: 2 })) }).toThrow()
    const foreign = { ...run, revision: 2, id: 'other-run' }
    expect(() => { applyDiorControllerEvent(state, event(1, foreign)) }).toThrow()
    const changedProfile = { ...run, revision: 2, nodes: run.nodes.map((node, index) => index === 0 ? { ...node, status: 'running' as const, profile: { ...profile, model: 'new-model' } } : node) }
    expect(() => { applyDiorControllerEvent(state, event(1, changedProfile)) }).toThrow()
  })

  it('rejects an attempt chain that is not append-only', () => {
    const run = base()
    // Ordinals must ascend from one without gaps.
    expect(() => decodeDiorControllerChange({ version: 1, run: next(run, { attempts: [attempt('plan', 2)] }) })).toThrow()
    // Each attempt after the first supersedes its immediate predecessor.
    const brokenChain = next(run, { attempts: [attempt('plan', 1), { ...attempt('plan', 2), supersedes: null }] })
    expect(() => decodeDiorControllerChange({ version: 1, run: brokenChain })).toThrow()
    // An attempt must belong to its own node.
    expect(() => decodeDiorControllerChange({ version: 1, run: next(run, { attempts: [attempt('execute', 1)] }) })).toThrow()

    const state = emptyDiorControllerFoldState(SessionId('root-1'))
    const first = next(run, { status: 'running', attempts: [attempt('plan', 1)] })
    applyDiorControllerEvent(state, event(0, run))
    applyDiorControllerEvent(state, event(1, first))
    // A later snapshot may not shorten the chain.
    expect(() => { applyDiorControllerEvent(state, event(2, { ...next(first, { attempts: [] }), revision: 3 })) }).toThrow()
    // An attempt's identity is immutable even while it is still the live one.
    const reidentified = { ...first, revision: 3, nodes: first.nodes.map(node => node.id === 'plan'
      ? { ...node, attempts: [{ ...attempt('plan', 1), id: 'attempt-plan-renamed' as never }] }
      : node) }
    expect(() => { applyDiorControllerEvent(state, event(2, reidentified)) }).toThrow()
    // Settling the live attempt and appending its successor in one step is legal.
    const appended = { ...first, revision: 3, nodes: first.nodes.map(node => node.id === 'plan'
      ? { ...node, status: 'running' as const, attempts: [attempt('plan', 1, { status: 'rejected', rejectionFeedback: 'redo' }), attempt('plan', 2)] }
      : node) }
    expect(() => { applyDiorControllerEvent(state, event(2, appended)) }).not.toThrow()

    // Once superseded, that attempt is frozen: a further event may not rewrite it.
    const settled = emptyDiorControllerFoldState(SessionId('root-1'))
    applyDiorControllerEvent(settled, event(0, run))
    applyDiorControllerEvent(settled, event(1, first))
    applyDiorControllerEvent(settled, event(2, appended))
    const rewritesSuperseded = { ...appended, revision: 4, nodes: appended.nodes.map(node => node.id === 'plan'
      ? { ...node, attempts: [attempt('plan', 1, { status: 'rejected', rejectionFeedback: 'rewritten after the fact' }), attempt('plan', 2)] }
      : node) }
    expect(() => { applyDiorControllerEvent(settled, event(3, rewritesSuperseded)) }).toThrow()
  })

  it('rejects a progression that reopens a completed Goal or a complete run', () => {
    const run = base()
    const state = emptyDiorControllerFoldState(SessionId('root-1'))
    applyDiorControllerEvent(state, event(0, { ...run, goalCompleted: true, runState: 'complete' }))
    expect(() => { applyDiorControllerEvent(state, event(1, { ...run, revision: 2, goalCompleted: false, runState: 'complete' })) }).toThrow()
    expect(() => { applyDiorControllerEvent(state, event(1, { ...run, revision: 2, goalCompleted: true, runState: 'running' })) }).toThrow()
  })

  it('rejects impossible node status transitions and no-op progressions', () => {
    const run = base()
    const state = emptyDiorControllerFoldState(SessionId('root-1'))
    applyDiorControllerEvent(state, event(0, run))
    // pending cannot jump straight to completed.
    expect(() => { applyDiorControllerEvent(state, event(1, next(run, { status: 'completed' }))) }).toThrow()
    // An event that advances only the revision changes nothing.
    expect(() => { applyDiorControllerEvent(state, event(1, { ...run, revision: 2 })) }).toThrow()
  })

  it('permits every legal node transition edge', () => {
    const legal: readonly (readonly [DiorControllerNodeSnapshot['status'], DiorControllerNodeSnapshot['status']])[] = [
      ['pending', 'running'], ['pending', 'blocked'], ['pending', 'cancelled'],
      ['running', 'awaiting_approval'], ['running', 'completed'], ['running', 'changes_requested'],
      ['running', 'blocked'], ['running', 'failed'], ['running', 'cancelled'], ['running', 'pending'],
      ['awaiting_approval', 'completed'], ['awaiting_approval', 'pending'], ['awaiting_approval', 'changes_requested'],
      ['completed', 'pending'],
      ['changes_requested', 'running'], ['changes_requested', 'pending'],
      ['blocked', 'running'], ['blocked', 'pending'],
      ['failed', 'running'], ['failed', 'pending'],
      ['cancelled', 'running'], ['cancelled', 'pending'],
    ]
    for (const [before, after] of legal) {
      const state = emptyDiorControllerFoldState(SessionId('root-1'))
      const start = next(base(), { status: before })
      applyDiorControllerEvent(state, event(0, { ...start, revision: 1 }))
      expect(() => { applyDiorControllerEvent(state, event(1, next({ ...start, revision: 1 }, { status: after }))) }).not.toThrow()
    }
  })

  it('keeps a projection unchanged when a malformed progression arrives', () => {
    const run = base()
    const invalid = { ...run, revision: 2, nodes: run.nodes.map((node, index) => index === 0 ? { ...node, taskId: TeamTaskId('foreign-task') } : node) }
    const projection = applyDiorControllerProjection(emptyProjection(run.rootSessionId, run), event(1, invalid), MAX_TEXT_LENGTH)
    expect(projection.run).toEqual(run)
  })

  it('initializes a projection from a null run on the first controller event', () => {
    const run = base()
    const projection = applyDiorControllerProjection(emptyProjection(run.rootSessionId), event(0, run), MAX_TEXT_LENGTH)
    expect(projection.run).toEqual(run)
  })

  it('leaves fold state untouched for a non-controller event and returns undefined without one', () => {
    const state = emptyDiorControllerFoldState(SessionId('root-1'))
    applyDiorControllerEvent(state, { seq: 0, type: 'other/event', data: {} } as unknown as SessionEvent)
    expect(state.run).toBeUndefined()
    expect(foldDiorController(SessionId('root-1'), [])).toBeUndefined()
    const projection = applyDiorControllerProjection(
      emptyProjection(SessionId('root-1')),
      { seq: 0, type: 'other/event', data: {} } as unknown as SessionEvent,
      MAX_TEXT_LENGTH,
    )
    expect(projection.run).toBeNull()
  })

  it('folds a root\'s objective from its dior/run event, latest wins, and ignores a foreign root', () => {
    const root = SessionId('root-1')
    const started = applyDiorControllerProjection(emptyProjection(root), runEvent(0, root, 'first objective'), MAX_TEXT_LENGTH)
    expect(started.objective).toBe('first objective')
    const revised = applyDiorControllerProjection(started, runEvent(1, root, 'revised objective'), MAX_TEXT_LENGTH)
    expect(revised.objective).toBe('revised objective')
    const foreign = applyDiorControllerProjection(revised, runEvent(2, SessionId('other-root'), 'foreign objective'), MAX_TEXT_LENGTH)
    expect(foreign.objective).toBe('revised objective')
    const bounded = applyDiorControllerProjection(emptyProjection(root), runEvent(0, root, 'x'.repeat(300)), 10)
    expect(bounded.objective).toBe('x'.repeat(10))
  })

  it('folds the pull-request URL and commit from a dior/git outcome, ignoring intent-phase and failed records', () => {
    const root = SessionId('root-1')
    const afterIntent = applyDiorControllerProjection(
      emptyProjection(root),
      { seq: 0, type: 'dior/git', data: { phase: 'intent', ok: false, commit: 'deadbeef' } } as unknown as SessionEvent,
      MAX_TEXT_LENGTH,
    )
    expect(afterIntent.commit).toBeNull()
    const afterFailedOutcome = applyDiorControllerProjection(
      afterIntent,
      gitOutcomeEvent(1, { ok: false, commit: 'deadbeef' }),
      MAX_TEXT_LENGTH,
    )
    expect(afterFailedOutcome.commit).toBeNull()
    const withCommit = applyDiorControllerProjection(afterFailedOutcome, gitOutcomeEvent(2, { commit: 'cafef00d' }), MAX_TEXT_LENGTH)
    expect(withCommit.commit).toBe('cafef00d')
    expect(withCommit.pullRequestUrl).toBeNull()
    const withPr = applyDiorControllerProjection(withCommit, gitOutcomeEvent(3, { url: 'https://example.invalid/pr/1' }), MAX_TEXT_LENGTH)
    expect(withPr.pullRequestUrl).toBe('https://example.invalid/pr/1')
    // A later push-only outcome (no commit field on this record) does not erase the retained commit.
    const afterPush = applyDiorControllerProjection(withPr, gitOutcomeEvent(4, { url: undefined as never }), MAX_TEXT_LENGTH)
    expect(afterPush.commit).toBe('cafef00d')
    expect(afterPush.pullRequestUrl).toBe('https://example.invalid/pr/1')
    // A non-https URL is rejected and the prior value is retained.
    const insecure = applyDiorControllerProjection(withPr, gitOutcomeEvent(5, { url: 'javascript:alert(1)' }), MAX_TEXT_LENGTH)
    expect(insecure.pullRequestUrl).toBe('https://example.invalid/pr/1')
  })

  it('leaves a foreign-package event with unrelated data untouched by the run/git readers', () => {
    const root = SessionId('root-1')
    const projection = applyDiorControllerProjection(
      emptyProjection(root),
      { seq: 0, type: 'other/event', data: { run: { rootSessionId: root, objective: 'not a dior/run event' } } } as unknown as SessionEvent,
      MAX_TEXT_LENGTH,
    )
    expect(projection.objective).toBeNull()
  })

  it('never throws on a malformed dior/run or dior/git event.data, leaving the projection unchanged (review Item A)', () => {
    const root = SessionId('root-1')
    const malformedRunData = [
      null,
      'x',
      42,
      [],
      { run: null },
      { run: 'x' },
      { run: { rootSessionId: root, objective: 42 } },
      { run: { rootSessionId: root, objective: null } },
      { run: { rootSessionId: 'other-root' } },
    ]
    for (const data of malformedRunData) {
      const before = emptyProjection(root)
      const malformed = { seq: 0, type: 'dior/run', data } as unknown as SessionEvent
      expect(() => applyDiorControllerProjection(before, malformed, MAX_TEXT_LENGTH)).not.toThrow()
      expect(applyDiorControllerProjection(before, malformed, MAX_TEXT_LENGTH)).toEqual(before)
    }
    const malformedGitData = [
      null,
      'x',
      42,
      [],
      { phase: 'outcome', ok: true, commit: 42 },
      { phase: 'outcome', ok: true, url: 42 },
      { phase: null, ok: true, commit: 'cafef00d' },
      { phase: 'outcome', ok: 'yes', commit: 'cafef00d' },
    ]
    for (const data of malformedGitData) {
      const before = emptyProjection(root)
      const malformed = { seq: 0, type: 'dior/git', data } as unknown as SessionEvent
      expect(() => applyDiorControllerProjection(before, malformed, MAX_TEXT_LENGTH)).not.toThrow()
      expect(applyDiorControllerProjection(before, malformed, MAX_TEXT_LENGTH)).toEqual(before)
    }
  })

  it('requires the controller stream to begin at revision one', () => {
    const state = emptyDiorControllerFoldState(SessionId('root-1'))
    expect(() => { applyDiorControllerEvent(state, event(0, { ...base(), revision: 2 })) }).toThrow()
  })

  it('folds optional evidence, blocked reason, handoff, and output metadata', () => {
    const first = base()
    const executeAttempt = attempt('execute', 1, {
      status: 'completed',
      nodeRunId: 'run-1',
      leaderRunId: 'leader-1',
      workflowRunId: 'workflow-1',
      decision: 'pass',
      summary: 'execute summary',
      outputArtifacts: [{ id: 'artifact', digest: 'digest', size: 1 }],
    })
    const enriched: DiorControllerSnapshot = {
      ...first,
      revision: 2,
      runState: 'blocked',
      blockedReason: 'verification-failure',
      hostEvidence: { nodeId: 'review' as never, worktreePassed: true, artifactPassed: false, hostPassed: false, failureCodes: ['artifact-missing'] },
      pendingIntent: { operation: 'goal-pause', goalRevision: 1 },
      verification: {
        workspacePath: '/workspace',
        worktreePath: '/workspace/tree',
        expected: { repoIdentity: '/workspace/.git', head: 'abcdef', branch: null },
        artifacts: [{ relativePath: 'out.txt', size: 2, sha256: 'sha256:out' }],
      },
      nodes: first.nodes.map(node => node.id === 'execute'
        ? {
          ...node,
          status: 'completed' as const,
          attempts: [executeAttempt],
          memoryEventSeq: 1,
          decision: 'pass' as const,
          summary: 'execute summary',
          outputArtifacts: [{ id: 'artifact', digest: 'digest', size: 1 }],
        }
        : node.id === 'review'
          ? {
            ...node,
            handoff: {
              sourceNodeId: 'execute' as never,
              summary: 'execute summary',
              artifacts: [{ id: 'artifact', digest: 'digest', size: 1 }],
              nodeRunId: 'run-1',
              leaderRunId: 'leader-1',
              workflowRunId: 'workflow-1',
            },
          }
          : node),
    }
    // hostEvidence must name a host_verify node, and this graph has none.
    expect(() => decodeDiorControllerChange({ version: 1, run: enriched })).toThrow()
    const { hostEvidence: _hostEvidence, ...withoutEvidence } = enriched
    expect(decodeDiorControllerChange({ version: 1, run: withoutEvidence }).run).toEqual(withoutEvidence)
  })

  it('rejects a handoff that does not reproduce its producer', () => {
    const run = base()
    const withHandoff = (summary: string): DiorControllerSnapshot => ({
      ...run,
      nodes: run.nodes.map(node => node.id === 'review'
        ? { ...node, handoff: { sourceNodeId: 'execute' as never, summary, artifacts: [] } }
        : node),
    })
    // The producer recorded no summary, so only the documented fallback matches.
    expect(() => decodeDiorControllerChange({ version: 1, run: withHandoff('invented summary') })).toThrow()
    expect(decodeDiorControllerChange({ version: 1, run: withHandoff('No predecessor summary was recorded') }).run.nodes[2]?.handoff?.sourceNodeId).toBe('execute')
    // A handoff must quote an actual dependency: `plan` is not a dependency of `execute`.
    const wrongSource: DiorControllerSnapshot = {
      ...run,
      nodes: run.nodes.map(node => node.id === 'plan'
        ? { ...node, handoff: { sourceNodeId: 'execute' as never, summary: 'x', artifacts: [] } }
        : node),
    }
    expect(() => decodeDiorControllerChange({ version: 1, run: wrongSource })).toThrow()
  })

  it('rejects duplicate task ids across nodes', () => {
    const run = base()
    const duplicated = { ...run, nodes: run.nodes.map(node => ({ ...node, taskId: TeamTaskId('task-plan') })) }
    expect(() => decodeDiorControllerChange({ version: 1, run: duplicated })).toThrow()
  })

  it('rejects every malformed field the strict decoder guards', () => {
    const run = base()
    const decode = (value: unknown): unknown => decodeDiorControllerChange({ version: 1, run: value })
    // Bounded text: wrong type, empty, untrimmed, and over-length all fail.
    for (const id of [1, '', ' padded ', 'x'.repeat(300)]) expect(() => decode({ ...run, id })).toThrow()
    // Positive safe integers.
    for (const revision of [0, -1, 1.5, '1']) expect(() => decode({ ...run, revision })).toThrow()
    // Profile provider must be one of the three supported backends.
    expect(() => decode({ ...run, nodes: run.nodes.map(node => ({ ...node, profile: { ...profile, provider: 'other' } })) })).toThrow()
    // Node id must match its GraphSpec node.
    expect(() => decode({ ...run, nodes: run.nodes.map((node, index) => index === 0 ? { ...node, id: 'renamed' } : node) })).toThrow()
    // Node status and decision are closed unions.
    expect(() => decode(next(run, { status: 'not-a-status' as never }))).toThrow()
    expect(() => decode(next(run, { decision: 'not-a-decision' as never }))).toThrow()
    // Attempts must be a bounded array.
    expect(() => decode(next(run, { attempts: 'nope' as never }))).toThrow()
    expect(() => decode(next(run, { attempts: Array.from({ length: 129 }, (_item, index) => attempt('plan', index + 1)) }))).toThrow()
    // Attempt ids must be unique within a node.
    expect(() => decode(next(run, { attempts: [attempt('plan', 1), { ...attempt('plan', 2), id: 'attempt-plan-1' as never }] }))).toThrow()
    // Artifact references are bounded and strictly keyed.
    expect(() => decode(next(run, { outputArtifacts: 'nope' as never }))).toThrow()
    expect(() => decode(next(run, { outputArtifacts: [{ id: 'a', digest: 'd', size: 0 }] as never }))).toThrow()
    // A handoff must carry an artifacts array.
    expect(() => decode({ ...run, nodes: run.nodes.map(node => node.id === 'review' ? { ...node, handoff: { sourceNodeId: 'execute', summary: 'x', artifacts: 'nope' } } : node) })).toThrow()
    // hostEvidence failure codes are a bounded array.
    expect(() => decode({ ...run, hostEvidence: { nodeId: 'review', worktreePassed: true, artifactPassed: true, hostPassed: true, failureCodes: 'nope' } })).toThrow()
    // The verification spec is strictly keyed and bounded.
    const spec = { workspacePath: '/w', worktreePath: '/w/t', expected: { repoIdentity: '/w/.git', head: 'h', branch: null }, artifacts: [] }
    expect(() => decode({ ...run, verification: { ...spec, artifacts: 'nope' } })).toThrow()
    // A declared test command survives replay and is validated the same way.
    const withTests = { ...spec, tests: { command: ['/usr/bin/true', '--ci'], timeoutMs: 1_000 } }
    expect(decodeDiorControllerChange({ version: 1, run: { ...run, verification: withTests } }).run.verification?.tests)
      .toEqual(withTests.tests)
    expect(decodeDiorControllerChange({ version: 1, run: { ...run, verification: { ...spec, tests: { command: ['/usr/bin/true'] } } } }).run.verification?.tests?.timeoutMs).toBeUndefined()
    expect(() => decode({ ...run, verification: { ...spec, tests: { command: [] } } })).toThrow()
    expect(() => decode({ ...run, verification: { ...spec, tests: { command: ['relative'] } } })).toThrow()
    expect(() => decode({ ...run, verification: { ...spec, tests: { command: Array.from({ length: 65 }, () => '/x') } } })).toThrow()
    expect(() => decode({ ...run, verification: { ...spec, tests: { command: ['/usr/bin/true'], timeoutMs: 0 } } })).toThrow()
    // The node count must equal the GraphSpec node count.
    expect(() => decode({ ...run, nodes: run.nodes.slice(0, 2) })).toThrow()
    // An attempt's own decision is a closed union.
    expect(() => decode(next(run, { attempts: [attempt('plan', 1, { decision: 'not-a-decision' as never })] }))).toThrow()
    // decisionSource is a closed union and requires a decision to source.
    expect(() => decode(next(run, { attempts: [attempt('plan', 1, { decision: 'pass', decisionSource: 'not-a-source' as never })] }))).toThrow()
    expect(() => decode(next(run, { attempts: [attempt('plan', 1, { decisionSource: 'result' as never })] }))).toThrow()
    expect(decodeDiorControllerChange({ version: 1, run: next(run, { attempts: [attempt('plan', 1, { decision: 'pass', decisionSource: 'summary' })] }) }).run.nodes[0]?.attempts[0]?.decisionSource).toBe('summary')
    // failureKind is a closed union and requires status failed.
    expect(() => decode(next(run, { attempts: [attempt('plan', 1, { status: 'failed', failureKind: 'not-a-kind' as never })] }))).toThrow()
    expect(() => decode(next(run, { attempts: [attempt('plan', 1, { status: 'running', failureKind: 'provider' })] }))).toThrow()
    expect(decodeDiorControllerChange({ version: 1, run: next(run, { attempts: [attempt('plan', 1, { status: 'failed', failureKind: 'durability' })] }) }).run.nodes[0]?.attempts[0]?.failureKind).toBe('durability')
    // A later attempt must supersede its immediate predecessor, not an older one.
    expect(() => decode(next(run, {
      attempts: [attempt('plan', 1), attempt('plan', 2), { ...attempt('plan', 3), supersedes: 'attempt-plan-1' as never }],
    }))).toThrow()
    // Duplicate attempt ids are rejected even when every ordinal and supersedes link is valid:
    // attempts 1 and 3 share an id while each still supersedes its immediate predecessor.
    expect(() => decode(next(run, {
      attempts: [
        { ...attempt('plan', 1), id: 'repeat' as never },
        { ...attempt('plan', 2), supersedes: 'repeat' as never },
        { ...attempt('plan', 3), id: 'repeat' as never },
      ],
    }))).toThrow()
    // runState is a closed union.
    expect(() => decode({ ...run, runState: 'not-a-run-state' })).toThrow()
  })

  it('keeps a projection unchanged when its own run is already null and the event is foreign', () => {
    const run = base()
    const projection = applyDiorControllerProjection(
      emptyProjection(SessionId('root-1')),
      event(0, run, SessionId('other-root')),
      MAX_TEXT_LENGTH,
    )
    expect(projection.run).toBeNull()
  })

  it('decodes and fails closed on the bounded receipt list', () => {
    const run = base()
    const withAttempt = next(run, { attempts: [attempt('plan', 1)] })
    const decode = (receipts: unknown): unknown => decodeDiorControllerChange({ version: 1, run: { ...withAttempt, receipts } })
    const valid = [{ kind: 'test', passed: true, producingAttemptId: 'attempt-plan-1', failureCodes: [] }]
    expect((decodeDiorControllerChange({ version: 1, run: { ...withAttempt, receipts: valid } }).run.receipts ?? []).length).toBe(1)
    // A receipt must cite an attempt that actually exists on this run.
    expect(() => decode([{ kind: 'test', passed: true, producingAttemptId: 'attempt-nope', failureCodes: [] }])).toThrow()
    // kind is a closed union.
    expect(() => decode([{ kind: 'not-a-kind', passed: true, producingAttemptId: 'attempt-plan-1', failureCodes: [] }])).toThrow()
    // Two verdicts for one gate would leave a reader with no single answer.
    expect(() => decode([
      { kind: 'test', passed: true, producingAttemptId: 'attempt-plan-1', failureCodes: [] },
      { kind: 'test', passed: false, producingAttemptId: 'attempt-plan-1', failureCodes: [] },
    ])).toThrow()
    // Bounds: array shape, list length, failure-code array, and unknown fields.
    expect(() => decode('nope')).toThrow()
    expect(() => decode(Array.from({ length: 7 }, () => valid[0]))).toThrow()
    expect(() => decode([{ kind: 'test', passed: true, producingAttemptId: 'attempt-plan-1', failureCodes: 'nope' }])).toThrow()
    expect(() => decode([{ kind: 'test', passed: true, producingAttemptId: 'attempt-plan-1', failureCodes: [], extra: true }])).toThrow()
    expect(() => decode([{ kind: 'test', passed: true, producingAttemptId: 'attempt-plan-1', failureCodes: ['x'.repeat(65)] }])).toThrow()
    // Every VerificationKind is accepted.
    for (const kind of ['host_verify', 'security_review', 'test', 'build', 'lint', 'typecheck']) {
      expect(() => decode([{ kind, passed: false, producingAttemptId: 'attempt-plan-1', failureCodes: ['code'] }])).not.toThrow()
    }
  })

  it('accepts a pending node carrying changes_requested feedback', () => {
    // The reopened-with-feedback state a rejection leaves its producer in: pending, but
    // still carrying the verdict and summary its next attempt reads back.
    const run = base()
    const reopened = next(run, { status: 'pending', decision: 'changes_requested', summary: 'redo the plan' })
    const decoded = decodeDiorControllerChange({ version: 1, run: reopened }).run.nodes[0]
    expect(decoded).toMatchObject({ status: 'pending', decision: 'changes_requested', summary: 'redo the plan' })
  })

  it('validates pending intent field combinations', () => {
    const run = base()
    const withIntent = (intent: unknown): unknown => ({ version: 1, run: { ...run, pendingIntent: intent } })
    expect(() => decodeDiorControllerChange(withIntent({ operation: 'not-an-operation' }))).toThrow()
    // A task operation needs nodeId, taskId, and expectedRevision.
    expect(() => decodeDiorControllerChange(withIntent({ operation: 'claim', nodeId: 'plan' }))).toThrow()
    // A goal operation needs goalRevision and must carry no task fields.
    expect(() => decodeDiorControllerChange(withIntent({ operation: 'goal-pause' }))).toThrow()
    expect(() => decodeDiorControllerChange(withIntent({ operation: 'goal-pause', goalRevision: 1, nodeId: 'plan' }))).toThrow()
    // An intent naming an unknown node is rejected.
    expect(() => decodeDiorControllerChange(withIntent({ operation: 'claim', nodeId: 'nope', taskId: 'task-plan', expectedRevision: 1 }))).toThrow()
    const valid = decodeDiorControllerChange(withIntent({ operation: 'claim', nodeId: 'plan', taskId: 'task-plan', expectedRevision: 1 }))
    expect(valid.run.pendingIntent?.operation).toBe('claim')
  })
})
