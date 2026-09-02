/**
 * Fail-closed validation for {@link GraphSpec} (AC-004, AC-005, AC-013).
 * Every rejection throws {@link DiorContractError} before any node,
 * dependency, or profile is trusted by a Materializer or Runner.
 */

import { DiorContractError } from './error.ts'
import { DiorNodeId } from './ids.ts'
import { MAX_PROFILE_TEXT_LENGTH, parsePhaseProfile } from './phase-profile.ts'
import { boundedArray, boundedText, isRecord, strictKeys } from './parse-helpers.ts'
import { REVIEW_NODE_KINDS } from './types.ts'
import type { DiorNodeKind, DiorProfileId, GraphSpec, GraphSpecNode } from './types.ts'

/** Maximum accepted node count in one GraphSpec. */
export const MAX_NODES = 128
/** Maximum accepted total dependency-edge count across one GraphSpec. */
export const MAX_EDGES = 1_024
/** Maximum accepted length for a node id, `workflowDefinitionId`, or profile id. */
export const MAX_ID_LENGTH = 128
/** Maximum accepted length for `selectionReason` and a node `title`. */
export const MAX_TITLE_LENGTH = 512
/** Maximum accepted length for a node's `instructions`. */
export const MAX_INSTRUCTIONS_LENGTH = 16_384
/** Maximum accepted profile-catalog entries in one GraphSpec. */
export const MAX_PROFILES = 64

const NODE_KINDS: readonly DiorNodeKind[] = ['plan', 'audit', 'execute', 'review', 'security_review', 'host_verify', 'research', 'synthesis']

function assertNodeKind(value: unknown): DiorNodeKind {
  if (typeof value === 'string' && (NODE_KINDS as readonly string[]).includes(value)) return value as DiorNodeKind
  throw new DiorContractError(`node kind must be one of ${NODE_KINDS.join(', ')}`, 'DIOR_CONTRACT_INVALID_INPUT')
}

/**
 * Validate one profile catalog before nodes are resolved against it.
 * @param value - unknown `profiles` map input.
 * @returns normalized profile-id-to-{@link PhaseProfile} map.
 */
function parseProfileCatalog(value: unknown): GraphSpec['profiles'] {
  if (!isRecord(value)) throw new DiorContractError('GraphSpec profiles must be a record', 'DIOR_CONTRACT_INVALID_INPUT')
  const ids = Object.keys(value)
  if (ids.length > MAX_PROFILES) throw new DiorContractError('GraphSpec profiles exceed the profile-count bound', 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED')
  const catalog: Record<DiorProfileId, ReturnType<typeof parsePhaseProfile>> = {}
  for (const id of ids) {
    if (id.length === 0 || id.length > MAX_ID_LENGTH) throw new DiorContractError('GraphSpec profile id exceeds its length bound', 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED')
    catalog[id] = parsePhaseProfile(value[id])
  }
  return catalog
}

/**
 * Validate one node's own fields (not its dependency graph position).
 * @param value - unknown node input.
 * @param index - node index, used only in diagnostics.
 * @returns normalized {@link GraphSpecNode}.
 */
function parseNode(value: unknown, index: number): GraphSpecNode {
  if (!isRecord(value)) throw new DiorContractError(`GraphSpec node[${index}] must be a record`, 'DIOR_CONTRACT_INVALID_INPUT')
  strictKeys(value, ['id', 'kind', 'dependsOn', 'profileId', 'mutating', 'conditional', 'title', 'instructions'], `GraphSpec node[${index}]`)
  const rawDependsOn = boundedArray(value['dependsOn'], `GraphSpec node[${index}].dependsOn`, MAX_EDGES)
  const dependsOn = rawDependsOn.map((dep, depIndex) =>
    DiorNodeId(boundedText(dep, `GraphSpec node[${index}].dependsOn[${depIndex}]`, MAX_ID_LENGTH)))
  const mutating = value['mutating']
  if (typeof mutating !== 'boolean') throw new DiorContractError(`GraphSpec node[${index}].mutating must be a boolean`, 'DIOR_CONTRACT_INVALID_INPUT')
  const conditional = value['conditional']
  if (typeof conditional !== 'boolean') throw new DiorContractError(`GraphSpec node[${index}].conditional must be a boolean`, 'DIOR_CONTRACT_INVALID_INPUT')
  return {
    id: DiorNodeId(boundedText(value['id'], `GraphSpec node[${index}].id`, MAX_ID_LENGTH)),
    kind: assertNodeKind(value['kind']),
    dependsOn,
    profileId: boundedText(value['profileId'], `GraphSpec node[${index}].profileId`, MAX_ID_LENGTH),
    mutating,
    conditional,
    title: boundedText(value['title'], `GraphSpec node[${index}].title`, MAX_TITLE_LENGTH),
    instructions: boundedText(value['instructions'], `GraphSpec node[${index}].instructions`, MAX_INSTRUCTIONS_LENGTH),
  }
}

/**
 * Detect a dependency cycle with an iterative three-color DFS.
 * @param nodes - nodes already known to have unique ids.
 * @throws DiorContractError when any cycle is reachable from any node.
 */
function assertAcyclic(nodes: readonly GraphSpecNode[]): void {
  const byId = new Map(nodes.map(node => [node.id, node] as const))
  const color = new Map<string, 'visiting' | 'done'>()
  for (const start of nodes) {
    if (color.get(start.id) === 'done') continue
    const stack: { readonly node: GraphSpecNode; depIndex: number }[] = [{ node: start, depIndex: 0 }]
    color.set(start.id, 'visiting')
    for (;;) {
      const frame = stack.at(-1)
      if (frame === undefined) break
      const depId = frame.node.dependsOn[frame.depIndex]
      if (depId === undefined) {
        color.set(frame.node.id, 'done')
        stack.pop()
        continue
      }
      frame.depIndex += 1
      const depNode = byId.get(depId)
      /* v8 ignore next -- missing-dependency is rejected by assertDependenciesExist before this runs. */
      if (depNode === undefined) continue
      const depColor = color.get(depId)
      if (depColor === 'visiting') throw new DiorContractError(`GraphSpec has a dependency cycle involving node "${depId}"`, 'DIOR_CONTRACT_GRAPH_CYCLE')
      if (depColor === 'done') continue
      color.set(depId, 'visiting')
      stack.push({ node: depNode, depIndex: 0 })
    }
  }
}

/**
 * Reject a `dependsOn` entry that names no node in the spec.
 * @param nodes - normalized nodes.
 * @throws DiorContractError on the first unresolved dependency.
 */
function assertDependenciesExist(nodes: readonly GraphSpecNode[]): void {
  const ids = new Set(nodes.map(node => node.id))
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (!ids.has(dep)) throw new DiorContractError(`GraphSpec node "${node.id}" depends on missing node "${dep}"`, 'DIOR_CONTRACT_GRAPH_MISSING_NODE')
    }
  }
}

/**
 * Reject a node whose `profileId` resolves to no catalog entry.
 * @param nodes - normalized nodes.
 * @param profiles - normalized profile catalog.
 * @throws DiorContractError on the first unresolved profile reference.
 */
function assertProfilesResolve(nodes: readonly GraphSpecNode[], profiles: GraphSpec['profiles']): void {
  for (const node of nodes) {
    if (!(node.profileId in profiles)) {
      throw new DiorContractError(`GraphSpec node "${node.id}" references unknown profile "${node.profileId}"`, 'DIOR_CONTRACT_GRAPH_UNKNOWN_PROFILE')
    }
  }
}

/**
 * Build the forward-edge map: for each node id, the ids of the nodes that
 * declare a dependency on it.
 * @param nodes - normalized nodes.
 * @returns dependency-id-to-dependent-ids map.
 */
function forwardEdgeMap(nodes: readonly GraphSpecNode[]): Map<DiorNodeId, DiorNodeId[]> {
  const forwardEdges = new Map<DiorNodeId, DiorNodeId[]>()
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      const existing = forwardEdges.get(dep)
      if (existing === undefined) forwardEdges.set(dep, [node.id])
      else existing.push(node.id)
    }
  }
  return forwardEdges
}

/**
 * Enforce that every mutating node is followed, along a dependency path, by
 * an unconditional independent review-kind node (AC-013). Traverses
 * forward-edges (nodes that declare a dependency on the mutating node,
 * transitively). A conditional review node does not satisfy the obligation:
 * its trigger may never fire, so the mutation could reach completion
 * unreviewed.
 * @param nodes - normalized nodes, already known to be acyclic.
 * @throws DiorContractError when a mutating node has no downstream review.
 */
function assertMutationsAreReviewed(nodes: readonly GraphSpecNode[]): void {
  const forwardEdges = forwardEdgeMap(nodes)
  const byId = new Map(nodes.map(node => [node.id, node] as const))
  for (const node of nodes) {
    if (!node.mutating) continue
    const visited = new Set<DiorNodeId>([node.id])
    const queue = [...forwardEdges.get(node.id) ?? []]
    let reviewed = false
    for (;;) {
      const nextId = queue.shift()
      if (nextId === undefined) break
      if (visited.has(nextId)) continue
      visited.add(nextId)
      const next = byId.get(nextId)
      /* v8 ignore next -- forward edges are derived only from validated dependsOn entries. */
      if (next === undefined) continue
      if (!next.conditional && REVIEW_NODE_KINDS.includes(next.kind)) {
        reviewed = true
        break
      }
      queue.push(...forwardEdges.get(nextId) ?? [])
    }
    if (!reviewed) throw new DiorContractError(`GraphSpec mutating node "${node.id}" has no downstream review node`, 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
  }
}

/**
 * Enforce that every review node routes a rejection to exactly one producer
 * (AC-013, tech-spec §2f). The producer is the nearest mutating ancestor
 * reached over reverse edges. When two distinct mutating ancestors sit at the
 * same minimum distance, the Controller cannot derive which one a rejection
 * reopens, so the graph is rejected rather than resolved by an arbitrary tie
 * break.
 * @param nodes - normalized nodes, already known to be acyclic.
 * @throws DiorContractError when a review node's nearest mutating ancestor is ambiguous.
 */
function assertRejectionRoutingIsUnambiguous(nodes: readonly GraphSpecNode[]): void {
  const byId = new Map(nodes.map(node => [node.id, node] as const))
  for (const node of nodes) {
    if (!REVIEW_NODE_KINDS.includes(node.kind)) continue
    const visited = new Set<DiorNodeId>([node.id])
    let frontier: DiorNodeId[] = []
    for (const dep of node.dependsOn) {
      if (visited.has(dep)) continue
      visited.add(dep)
      frontier.push(dep)
    }
    while (frontier.length > 0) {
      const mutatingAtDistance = frontier.filter(id => byId.get(id)?.mutating === true)
      if (mutatingAtDistance.length > 1) {
        throw new DiorContractError(`GraphSpec review node "${node.id}" has ${mutatingAtDistance.length} equally near mutating ancestors, so a rejection has no single producer`, 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
      }
      if (mutatingAtDistance.length === 1) break
      const next: DiorNodeId[] = []
      for (const id of frontier) {
        const ancestor = byId.get(id)
        /* v8 ignore next -- frontier ids come only from validated dependsOn entries. */
        if (ancestor === undefined) continue
        for (const dep of ancestor.dependsOn) {
          if (visited.has(dep)) continue
          visited.add(dep)
          next.push(dep)
        }
      }
      frontier = next
    }
  }
}

/**
 * Validate a complete GraphSpec at a JSON boundary. Fails closed on cycles,
 * missing or duplicate node ids, unknown profile references, unknown fields,
 * over-limit inputs, a mutation reviewed by nothing or only by a conditional
 * node, and a review node whose nearest mutating ancestor is ambiguous
 * (AC-004, AC-013).
 * @param value - unknown GraphSpec input.
 * @returns normalized, detached {@link GraphSpec}.
 */
export function parseGraphSpec(value: unknown): GraphSpec {
  if (!isRecord(value)) throw new DiorContractError('GraphSpec must be a record', 'DIOR_CONTRACT_INVALID_INPUT')
  strictKeys(value, ['version', 'workflowDefinitionId', 'selectionReason', 'profiles', 'nodes'], 'GraphSpec')
  if (value['version'] !== 1) throw new DiorContractError('GraphSpec version must be exactly 1', 'DIOR_CONTRACT_INVALID_INPUT')
  const workflowDefinitionId = boundedText(value['workflowDefinitionId'], 'GraphSpec workflowDefinitionId', MAX_ID_LENGTH)
  const selectionReason = boundedText(value['selectionReason'], 'GraphSpec selectionReason', MAX_TITLE_LENGTH)
  const profiles = parseProfileCatalog(value['profiles'])
  const rawNodes = boundedArray(value['nodes'], 'GraphSpec nodes', MAX_NODES, 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED')
  if (rawNodes.length === 0) throw new DiorContractError('GraphSpec must contain at least one node', 'DIOR_CONTRACT_INVALID_INPUT')
  const nodes = rawNodes.map((node, index) => parseNode(node, index))

  const seenIds = new Set<string>()
  for (const node of nodes) {
    if (seenIds.has(node.id)) throw new DiorContractError(`GraphSpec has a duplicate node id "${node.id}"`, 'DIOR_CONTRACT_GRAPH_DUPLICATE_NODE')
    seenIds.add(node.id)
  }

  const totalEdges = nodes.reduce((sum, node) => sum + node.dependsOn.length, 0)
  if (totalEdges > MAX_EDGES) throw new DiorContractError('GraphSpec total dependency edges exceed the edge-count bound', 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED')

  assertDependenciesExist(nodes)
  assertAcyclic(nodes)
  assertProfilesResolve(nodes, profiles)
  assertMutationsAreReviewed(nodes)
  assertRejectionRoutingIsUnambiguous(nodes)

  return { version: 1, workflowDefinitionId, selectionReason, profiles, nodes }
}

/* v8 ignore next -- re-exported only so downstream packages can reuse the
profile text bound without importing phase-profile.ts directly. */
export { MAX_PROFILE_TEXT_LENGTH }
