/** Pure Dior phase-to-column projection used by the Client board. */

import type {
  DiorControllerPhaseSnapshot,
  DiorControllerTaskCurrent,
  DiorControllerView,
} from './controller-contract.ts'

/** The six fixed columns shown by the Dior-agent board. */
export const DIOR_COLUMNS = ['inbox', 'planning', 'executing', 'review', 'blocked', 'done'] as const

/** Stable column identity. */
export type DiorColumnId = (typeof DIOR_COLUMNS)[number]

/** One phase and its current Team facts as rendered on the board. */
export interface DiorKanbanCard {
  readonly phase: DiorControllerPhaseSnapshot
  readonly task: DiorControllerTaskCurrent | undefined
  readonly dependencyComplete: boolean
  readonly column: DiorColumnId
}

/**
 * Map a controller phase to the board column without changing domain state.
 * @param phase - controller phase snapshot to place.
 * @param task - optional current Team task for the phase.
 * @param dependencyComplete - whether the previous phase and task are complete.
 * @returns stable board column id for the phase.
 */
export function columnForPhase(
  phase: DiorControllerPhaseSnapshot,
  task: DiorControllerTaskCurrent | undefined,
  dependencyComplete: boolean,
): DiorColumnId {
  switch (phase.status) {
    case 'completed': return 'done'
    case 'blocked':
    case 'failed':
    case 'cancelled': return 'blocked'
    case 'awaiting_approval': return 'review'
    case 'pending':
      if (!dependencyComplete || task?.ready !== true) return 'inbox'
      break
    case 'running':
    case 'changes_requested':
      break
  }
  switch (phase.id) {
    case 'plan':
    case 'plan_audit': return 'planning'
    case 'execute': return 'executing'
    case 'review':
    case 'host_verify': return 'review'
  }
}

/**
 * Derive all board cards from the authoritative controller view.
 * @param view - authoritative Dior controller projection.
 * @returns ordered cards with their computed board columns.
 */
export function buildKanbanCards(view: DiorControllerView): readonly DiorKanbanCard[] {
  const tasks = new Map(view.taskCurrent.map(task => [task.id, task]))
  return view.phases.map((phase, index) => {
    const task = tasks.get(phase.taskId)
    const previous = index === 0 ? undefined : view.phases[index - 1]
    const previousTask = previous === undefined ? undefined : tasks.get(previous.taskId)
    const dependencyComplete = previous === undefined
      || (previous.status === 'completed' && previousTask?.status === 'completed')
    return {
      phase,
      task,
      dependencyComplete,
      column: columnForPhase(
        phase,
        task,
        dependencyComplete,
      ),
    }
  })
}

/**
 * Group board cards in fixed display order, retaining phase order in each column.
 * @param view - authoritative Dior controller projection.
 * @returns cards grouped by fixed board column id.
 */
export function groupKanbanCards(view: DiorControllerView): Readonly<Record<DiorColumnId, readonly DiorKanbanCard[]>> {
  const groups = Object.fromEntries(DIOR_COLUMNS.map(column => [column, [] as DiorKanbanCard[]])) as Record<DiorColumnId, DiorKanbanCard[]>
  for (const card of buildKanbanCards(view)) groups[card.column].push(card)
  return groups
}
