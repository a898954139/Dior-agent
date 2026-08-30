/**
 * Bounded `custom` composition (AC-002). A caller contributes work nodes; the
 * composer owns every mandatory node and appends it after validating the
 * contribution. The mandatory chain therefore cannot be dropped by omitting
 * it — there is no input field that carries it — and cannot be dropped by
 * supplying a counterfeit, because a contributed node whose kind is a review
 * kind is rejected outright.
 *
 * The composer always returns a spec that has passed `parseGraphSpec`, so a
 * composition that would produce an unreviewed mutation, a cycle, or an
 * unresolvable profile fails here rather than at materialization.
 */

import { DiorContractError, parseGraphSpec } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { GraphSpec } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import { CUSTOM_WORKFLOW_ID, PROFILE_IDS } from './definitions.ts'
import type { DiorCompositionNode, DiorCompositionRequest } from './types.ts'

/** Node kinds a caller may contribute; every review kind is absent by design. */
const CONTRIBUTABLE_KINDS: readonly DiorCompositionNode['kind'][] = ['plan', 'audit', 'execute', 'research', 'synthesis']

/** Ids the composer reserves for the nodes it owns. */
const RESERVED_IDS: readonly string[] = ['composed-review', 'composed-security-review', 'composed-host-verify']

/** Largest contribution accepted, leaving headroom under the GraphSpec node bound. */
export const MAX_COMPOSED_NODES = 64

/**
 * Reject a contribution the composer cannot safely complete. Every rejection
 * carries a `DIOR_CONTRACT_GRAPH_POLICY_VIOLATION` code, because each one is a
 * caller trying to change the policy the composer enforces rather than a
 * malformed value.
 * @param condition - true when the contribution is acceptable.
 * @param message - diagnostic naming what was rejected.
 */
function demand(condition: boolean, message: string): void {
  if (!condition) throw new DiorContractError(message, 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
}

/**
 * Validate the caller's contribution before any node is appended.
 * @param request - the caller's composition request.
 * @throws DiorContractError when the contribution is empty, over bound, names a
 * reserved id, contributes a review-kind node, or carries a duplicate id.
 */
function assertContributionIsComposable(request: DiorCompositionRequest): void {
  demand(request.nodes.length > 0, 'custom composition must contribute at least one node')
  demand(request.nodes.length <= MAX_COMPOSED_NODES, 'custom composition exceeds its contributed-node bound')

  const seen = new Set<string>()
  for (const contributed of request.nodes) {
    demand(
      CONTRIBUTABLE_KINDS.includes(contributed.kind),
      `custom composition may not contribute a "${contributed.kind}" node; the composer owns every review, security-review, and Host-verification node`,
    )
    demand(!RESERVED_IDS.includes(contributed.id), `custom composition may not use the reserved node id "${contributed.id}"`)
    demand(!seen.has(contributed.id), `custom composition has a duplicate node id "${contributed.id}"`)
    seen.add(contributed.id)
  }
  for (const contributed of request.nodes) {
    for (const dependency of contributed.dependsOn) {
      demand(seen.has(dependency), `custom composition node "${contributed.id}" depends on unknown node "${dependency}"`)
    }
  }
}

/**
 * Find the contributed nodes nothing else depends on. The mandatory review
 * hangs off exactly these, so every contributed path — including a mutation on
 * a branch the caller forgot about — runs through it.
 * @param nodes - the validated contributed nodes.
 * @returns the ids with no dependent, in contribution order.
 */
function terminalIds(nodes: readonly DiorCompositionNode[]): readonly string[] {
  const depended = new Set(nodes.flatMap(contributed => [...contributed.dependsOn]))
  return nodes.filter(contributed => !depended.has(contributed.id)).map(contributed => contributed.id)
}

/**
 * Compose one caller contribution into a validated `custom` GraphSpec.
 *
 * The composer appends an unconditional review depending on every contributed
 * terminal node, then a conditional security review and an unconditional Host
 * verification depending on that review. A contribution containing a mutation
 * is therefore always reviewed, and the review's nearest mutating ancestor
 * stays unique as long as the contributed graph itself has one — a
 * contribution whose two mutating branches converge on the same review is
 * rejected by `parseGraphSpec`'s routing rule, which is the correct outcome:
 * the Controller could not decide which branch a rejection reopens.
 *
 * @param request - the caller's profiles, work nodes, and selection reason.
 * @returns a GraphSpec that has passed every contract validator.
 * @throws DiorContractError when the contribution is not composable or the
 * completed graph violates a GraphSpec policy.
 */
export function composeCustomWorkflow(request: DiorCompositionRequest): GraphSpec {
  assertContributionIsComposable(request)

  const terminals = terminalIds(request.nodes)
  const profiles = { ...request.profiles }
  demand(
    PROFILE_IDS.critique in profiles && PROFILE_IDS.host in profiles,
    `custom composition profiles must define "${PROFILE_IDS.critique}" and "${PROFILE_IDS.host}" for the nodes the composer owns`,
  )

  return parseGraphSpec({
    version: 1,
    workflowDefinitionId: CUSTOM_WORKFLOW_ID,
    selectionReason: request.reason,
    profiles,
    nodes: [
      ...request.nodes.map(contributed => ({
        id: contributed.id,
        kind: contributed.kind,
        dependsOn: [...contributed.dependsOn],
        profileId: contributed.profileId,
        mutating: contributed.mutating,
        conditional: false,
        title: contributed.title,
        instructions: contributed.instructions,
      })),
      {
        id: 'composed-review',
        kind: 'review',
        dependsOn: [...terminals],
        profileId: PROFILE_IDS.critique,
        mutating: false,
        conditional: false,
        title: 'Review the composed work',
        instructions: 'Read every change the composed nodes produced against the objective they were given. Reject unrequested scope, an untested path, or a claim the diff does not support.',
      },
      {
        id: 'composed-security-review',
        kind: 'security_review',
        dependsOn: ['composed-review'],
        profileId: PROFILE_IDS.critique,
        mutating: false,
        conditional: true,
        title: 'Security review',
        instructions: 'Runs only when a security trigger fires on the changed paths or diff. Report each finding with the file and line it appears on, and reject the change if any finding is unresolved.',
      },
      {
        id: 'composed-host-verify',
        kind: 'host_verify',
        dependsOn: ['composed-review'],
        profileId: PROFILE_IDS.host,
        mutating: false,
        conditional: false,
        title: 'Host verification',
        instructions: 'Verify repository identity, branch, HEAD, worktree cleanliness, unexpected paths, and the declared artifact manifest against the Host. Report the observed facts; never accept a claim from the node that produced the change.',
      },
    ],
  })
}
