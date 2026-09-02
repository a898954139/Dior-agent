/** Pure derivation of Tasks board columns from the Session list projection. */

import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  DiorControllerNodeSnapshot, DiorControllerProjection, DiorControllerSnapshot, DiorRunState,
} from '@deepseek-ai/dsh-experimental-dior-controller/types'
import type { TaskCard, TaskCardCurrentNode, TaskColumnId, TaskColumns } from '../types.ts'

/** Fixed column order; every {@link DiorRunState} member maps to exactly one. */
export const TASK_COLUMNS: readonly TaskColumnId[] = ['running', 'paused', 'complete']

/* v8 ignore start -- unreachable while DiorRunState stays a closed three-member union; this is the
 * fail-closed backstop for a future member the switch below has not been updated to handle. */
function assertNever(value: never): never {
  throw new Error(`unreachable Dior run state: ${String(value)}`)
}
/* v8 ignore stop */

function columnOf(runState: DiorRunState): TaskColumnId {
  switch (runState) {
    case 'running': return 'running'
    case 'blocked': return 'paused'
    case 'complete': return 'complete'
    /* v8 ignore next -- see assertNever above. */
    default: return assertNever(runState)
  }
}

/**
 * The node a reader should look at next, or `undefined` when there is none —
 * always for a `complete` run: `complete` never forces every node to a
 * terminal status (a `conditional` node that never triggered stays `pending`
 * forever), so a completed run's own pending fallback would misreport that
 * node as the thing still in progress.
 */
function currentNodeOf(
  nodes: readonly DiorControllerNodeSnapshot[],
  runState: DiorRunState,
): TaskCardCurrentNode | undefined {
  if (runState === 'complete') return undefined
  const runningNode = nodes.find(node => node.status === 'running')
  if (runningNode !== undefined) return { id: runningNode.id, status: 'running' }
  const pendingNode = nodes.find(node => node.status === 'pending')
  if (pendingNode !== undefined) return { id: pendingNode.id, status: 'pending' }
  return undefined
}

function cardOf(
  sessionId: SessionId,
  session: SessionSummary,
  run: DiorControllerSnapshot,
  projection: DiorControllerProjection,
): TaskCard {
  const nodesCompleted = run.nodes.filter(node => node.status === 'completed').length
  const currentNode = currentNodeOf(run.nodes, run.runState)
  return {
    sessionId,
    displayTitle: session.displayTitle,
    ...session.cwd === undefined ? {} : { cwd: session.cwd },
    ...projection.objective === null ? {} : { objective: projection.objective },
    workflowDefinitionId: run.graphSpec.workflowDefinitionId,
    revision: run.revision,
    updatedAt: session.updatedAt,
    ...currentNode === undefined ? {} : { currentNode },
    nodesCompleted,
    nodesTotal: run.nodes.length,
    ...run.blockedReason === undefined ? {} : { blockedReason: run.blockedReason },
    ...projection.pullRequestUrl === null ? {} : { pullRequestUrl: projection.pullRequestUrl },
    ...projection.commit === null ? {} : { commit: projection.commit },
  }
}

function byUpdatedAtDesc(a: TaskCard, b: TaskCard): number {
  return b.updatedAt - a.updatedAt
}

/**
 * Derive the Tasks board columns from the current Session list, purely
 * client-side (Step 0: every listed session's `diorController` projection
 * value is seeded from the host baseline regardless of whether it is open in
 * this browser — see the Agent Note for the cited evidence). A session with
 * no run, or whose `diorController` projection has not arrived yet, is
 * excluded entirely rather than shown as an empty card.
 * @param byId - the Session list's row-by-id map.
 * @returns cards grouped into the three fixed columns, each sorted by
 * `updatedAt` descending.
 */
export function deriveTaskCards(byId: SessionListState['byId']): TaskColumns {
  const columns: Record<TaskColumnId, TaskCard[]> = { running: [], paused: [], complete: [] }
  for (const [sessionId, session] of Object.entries(byId)) {
    const projection = session.projectionValues?.diorController
    const run = projection?.run
    if (run === null || run === undefined || projection === undefined) continue
    columns[columnOf(run.runState)].push(cardOf(sessionId as SessionId, session, run, projection))
  }
  return {
    running: columns.running.toSorted(byUpdatedAtDesc),
    paused: columns.paused.toSorted(byUpdatedAtDesc),
    complete: columns.complete.toSorted(byUpdatedAtDesc),
  }
}
