/** Shared fixture builders for Tasks board tests. */

import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  DiorControllerNodeSnapshot, DiorControllerProjection, DiorControllerSnapshot, DiorRunState,
} from '@deepseek-ai/dsh-experimental-dior-controller/types'

/** Build one controller node snapshot with sensible test defaults. */
export function node(overrides: Partial<DiorControllerNodeSnapshot> = {}): DiorControllerNodeSnapshot {
  return {
    id: 'plan' as never,
    kind: 'plan',
    taskId: 'task-1' as never,
    profile: { provider: 'claude-code', model: 'model', reasoningEffort: 'high' },
    status: 'pending',
    attempts: [],
    ...overrides,
  }
}

/** Build one durable controller snapshot (the value a `diorController` projection carries). */
function run(overrides: Partial<DiorControllerSnapshot> = {}): DiorControllerSnapshot {
  return {
    id: 'run-1',
    revision: 1,
    rootSessionId: 'session-1' as never,
    goalRef: { id: 'goal-1' as never, initialRevision: 1 },
    graphSpec: {
      version: 1,
      workflowDefinitionId: 'bug-fix',
      selectionReason: 'defect keywords matched',
      profiles: {},
      nodes: [],
    },
    nodes: [node()],
    runState: 'running',
    goalCompleted: false,
    ...overrides,
  }
}

/** Build one session-row projection value carrying a controller run. */
function projection(overrides: Partial<DiorControllerProjection> = {}): DiorControllerProjection {
  return {
    rootSessionId: 'session-1' as never,
    run: run(),
    objective: null,
    pullRequestUrl: null,
    commit: null,
    ...overrides,
  }
}

/** Build one Session list row, optionally carrying a `diorController` projection. */
export function summary(overrides: Partial<SessionSummary> & { readonly diorController?: DiorControllerProjection } = {}): SessionSummary {
  const { diorController, ...rest } = overrides
  return {
    id: 'session-1' as never,
    displayTitle: 'Session 1',
    running: false,
    blank: false,
    updatedAt: 1000,
    ...(diorController === undefined ? {} : { projectionValues: { diorController } }),
    ...rest,
  }
}

/** Build a `byId` map from a list of sessions keyed by their own id. */
export function byId(sessions: readonly SessionSummary[]): SessionListState['byId'] {
  return Object.fromEntries(sessions.map(session => [session.id, session]))
}

/** Convenience: one running-run session summary for id/runState-only test cases. */
export function sessionWithRun(
  id: string,
  runState: DiorRunState,
  overrides: Partial<DiorControllerSnapshot> = {},
  summaryOverrides: Partial<SessionSummary> = {},
  projectionOverrides: Partial<Omit<DiorControllerProjection, 'rootSessionId' | 'run'>> = {},
): SessionSummary {
  return summary({
    id: id as never,
    displayTitle: id,
    diorController: projection({
      rootSessionId: id as never,
      run: run({ rootSessionId: id as never, runState, ...overrides }),
      ...projectionOverrides,
    }),
    ...summaryOverrides,
  })
}
