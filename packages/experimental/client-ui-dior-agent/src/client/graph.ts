/**
 * Pure graph projection shared by the Dior board and DAG views. Lanes derive
 * from node state and DAG edges come from `GraphSpec.dependsOn`, so neither
 * surface depends on node identity or on the order nodes appear in the view.
 */

import type { DiorNodeId, GraphSpecNode } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type {
  DiorControllerNodeSnapshot,
  DiorControllerTaskCurrent,
  DiorControllerView,
} from './controller-contract.ts'

/** The five lanes the board shows, in fixed display order. */
export const DIOR_LANES = ['pending', 'ready', 'running', 'blocked', 'completed'] as const

/** Stable lane identity; membership is dynamic, the lane set is not. */
export type DiorLaneId = (typeof DIOR_LANES)[number]

/** One node joined with its GraphSpec entry and current Team facts. */
export interface DiorNodeCard {
  readonly node: DiorControllerNodeSnapshot
  readonly spec: GraphSpecNode
  readonly task: DiorControllerTaskCurrent | undefined
  /** True when every `dependsOn` predecessor reached `completed`. */
  readonly dependenciesComplete: boolean
  /** True when this node is a next-executable node of the current frontier. */
  readonly frontier: boolean
  readonly lane: DiorLaneId
}

/** One rendered `dependsOn` edge, from predecessor to dependent. */
export interface DiorGraphEdge {
  readonly from: DiorNodeId
  readonly to: DiorNodeId
  /** True when the dependent is on the frontier, so the edge feeds live work. */
  readonly frontier: boolean
}

/**
 * Place one node in a lane from its own state alone.
 *
 * `ready` is derived exactly as the controller derives it — a pending node
 * whose dependencies all completed and whose Team task reports `ready` — so
 * the lane never claims a node is startable when the Host would refuse it.
 * @param node - controller node snapshot to place.
 * @param dependenciesComplete - whether every `dependsOn` predecessor completed.
 * @param task - current Team task for the node, when Team facts are joined.
 * @returns the lane this node belongs to.
 */
export function laneForNode(
  node: DiorControllerNodeSnapshot,
  dependenciesComplete: boolean,
  task: DiorControllerTaskCurrent | undefined,
): DiorLaneId {
  switch (node.status) {
    case 'completed': return 'completed'
    case 'blocked':
    case 'failed':
    case 'cancelled': return 'blocked'
    case 'running':
    case 'awaiting_approval':
    case 'changes_requested': return 'running'
    case 'pending':
      return dependenciesComplete && task?.ready === true ? 'ready' : 'pending'
  }
}

/**
 * Join every controller node with its GraphSpec entry, Team task, and lane.
 *
 * A node the GraphSpec does not declare is dropped rather than rendered from a
 * guessed spec: the graph is the authority on what exists.
 * @param view - authoritative controller projection.
 * @returns cards in GraphSpec node order.
 */
export function buildNodeCards(view: DiorControllerView): readonly DiorNodeCard[] {
  const tasks = new Map(view.taskCurrent.map(task => [task.id, task]))
  const completed = new Set(view.nodes.filter(node => node.status === 'completed').map(node => node.id))
  const cards: DiorNodeCard[] = []
  for (const spec of view.graphSpec.nodes) {
    const node = view.nodes.find(candidate => candidate.id === spec.id)
    if (node === undefined) continue
    const task = tasks.get(node.taskId)
    const dependenciesComplete = spec.dependsOn.every(id => completed.has(id))
    const lane = laneForNode(node, dependenciesComplete, task)
    cards.push({
      node,
      spec,
      task,
      dependenciesComplete,
      frontier: lane === 'ready' || lane === 'running',
      lane,
    })
  }
  return cards
}

/**
 * Group cards into the fixed lane set, preserving GraphSpec order in each lane.
 * @param cards - cards produced by {@link buildNodeCards}.
 * @returns every lane, including the empty ones, keyed by lane id.
 */
export function groupNodeCards(
  cards: readonly DiorNodeCard[],
): Readonly<Record<DiorLaneId, readonly DiorNodeCard[]>> {
  const lanes = Object.fromEntries(DIOR_LANES.map(lane => [lane, [] as DiorNodeCard[]])) as Record<DiorLaneId, DiorNodeCard[]>
  for (const card of cards) lanes[card.lane].push(card)
  return lanes
}

/**
 * Derive every `dependsOn` edge declared by the GraphSpec.
 *
 * An edge whose predecessor is absent from the graph is skipped; validation
 * owns rejecting such a spec, and the view renders only what it can explain.
 * @param cards - cards produced by {@link buildNodeCards}.
 * @returns edges in dependent-then-predecessor declaration order.
 */
export function buildGraphEdges(cards: readonly DiorNodeCard[]): readonly DiorGraphEdge[] {
  const present = new Set(cards.map(card => card.spec.id))
  const edges: DiorGraphEdge[] = []
  for (const card of cards) {
    for (const from of card.spec.dependsOn) {
      if (!present.has(from)) continue
      edges.push({ from, to: card.spec.id, frontier: card.frontier })
    }
  }
  return edges
}

/**
 * Assign each node a depth equal to its longest path from a root, so the DAG
 * view can lay parallel branches out side by side in one column per depth.
 * @param cards - cards produced by {@link buildNodeCards}.
 * @returns depth per node id; a node with no present predecessor has depth 0.
 */
export function graphDepths(cards: readonly DiorNodeCard[]): ReadonlyMap<DiorNodeId, number> {
  const byId = new Map(cards.map(card => [card.spec.id, card]))
  const depths = new Map<DiorNodeId, number>()
  const resolve = (id: DiorNodeId, seen: ReadonlySet<DiorNodeId>): number => {
    const known = depths.get(id)
    if (known !== undefined) return known
    const card = byId.get(id)
    /* v8 ignore next -- resolve is only ever called with an id taken from byId or from a dependsOn entry already filtered against it. */
    if (card === undefined || seen.has(id)) return 0
    const next = new Set(seen).add(id)
    const parents = card.spec.dependsOn.filter(parent => byId.has(parent))
    const depth = parents.length === 0
      ? 0
      : Math.max(...parents.map(parent => resolve(parent, next) + 1))
    depths.set(id, depth)
    return depth
  }
  for (const card of cards) resolve(card.spec.id, new Set())
  return depths
}

/**
 * Group cards by DAG depth for column layout.
 * @param cards - cards produced by {@link buildNodeCards}.
 * @returns one entry per occupied depth, ascending, each keeping card order.
 */
export function graphColumns(cards: readonly DiorNodeCard[]): readonly (readonly DiorNodeCard[])[] {
  const depths = graphDepths(cards)
  const columns = new Map<number, DiorNodeCard[]>()
  for (const card of cards) {
    /* v8 ignore next -- graphDepths resolves every card in this same list, so each id is present. */
    const depth = depths.get(card.spec.id) ?? 0
    const column = columns.get(depth)
    if (column === undefined) columns.set(depth, [card])
    else column.push(card)
  }
  return [...columns.entries()].sort(([a], [b]) => a - b).map(([, column]) => column)
}
