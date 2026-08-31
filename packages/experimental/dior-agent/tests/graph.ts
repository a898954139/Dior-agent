/** Shared GraphSpec fixtures for the Dior-agent provisioning suites. */

import type { GraphSpec, GraphSpecNode, PhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts'

/** One valid profile-catalog entry. */
export function profile(): PhaseProfile {
  return { provider: 'deepseek', model: 'reasoner', reasoningEffort: 'medium' }
}

/** Build one node with the fixture defaults filled in. */
export function node(overrides: Partial<GraphSpecNode> & Pick<GraphSpecNode, 'id' | 'kind'>): GraphSpecNode {
  return {
    dependsOn: [],
    profileId: 'default',
    mutating: false,
    conditional: false,
    title: `node ${overrides.id}`,
    instructions: `do ${overrides.id}`,
    ...overrides,
  }
}

/** Wrap nodes into a complete GraphSpec with a one-entry profile catalog. */
export function graph(nodes: readonly GraphSpecNode[], overrides: Partial<GraphSpec> = {}): GraphSpec {
  return {
    version: 1,
    workflowDefinitionId: 'fixture',
    selectionReason: 'fixture graph',
    profiles: { default: profile() },
    nodes,
    ...overrides,
  }
}

/**
 * The five-node chain the package materialized before graphs existed. Kept as
 * a fixture because a linear graph is still one valid catalog definition.
 */
export function linearGraph(): GraphSpec {
  return graph([
    node({ id: 'plan' as never, kind: 'plan' }),
    node({ id: 'audit' as never, kind: 'audit', dependsOn: ['plan'] as never }),
    node({ id: 'execute' as never, kind: 'execute', dependsOn: ['audit'] as never, mutating: true }),
    node({ id: 'review' as never, kind: 'review', dependsOn: ['execute'] as never }),
    node({ id: 'verify' as never, kind: 'host_verify', dependsOn: ['review'] as never }),
  ])
}

/**
 * A diamond: `plan` fans out to two independent branches that rejoin at
 * `synthesis`, which one review node then covers. Materializing this proves
 * `blockedBy` carries real predecessor sets rather than a linear chain.
 */
export function diamondGraph(): GraphSpec {
  return graph([
    node({ id: 'plan' as never, kind: 'plan' }),
    node({ id: 'left' as never, kind: 'execute', dependsOn: ['plan'] as never, mutating: true }),
    node({ id: 'right' as never, kind: 'research', dependsOn: ['plan'] as never }),
    node({ id: 'synthesis' as never, kind: 'synthesis', dependsOn: ['left', 'right'] as never }),
    node({ id: 'review' as never, kind: 'review', dependsOn: ['synthesis'] as never }),
  ])
}
