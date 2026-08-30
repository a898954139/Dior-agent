/**
 * Turn one catalog definition plus a selection into a validated `GraphSpec`
 * (AC-002, AC-004). Serialization is deterministic: the same definition and
 * the same selection reason always produce the same spec, node order included,
 * so a replayed run reconstructs the graph it originally ran.
 */

import { parseGraphSpec } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { GraphSpec, PhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import { definitionFor } from './definitions.ts'
import type { DiorWorkflowId } from './types.ts'

/**
 * Build the validated GraphSpec for one workflow definition.
 *
 * A caller may substitute the profile catalog — that is how a deployment binds
 * the definition's role names to real providers and models — but it may not
 * change the graph: nodes come from catalog data only. A substituted catalog
 * missing a role a node names is rejected by `parseGraphSpec`.
 *
 * @param id - the catalog workflow to materialize.
 * @param selectionReason - bounded text recording why this workflow was chosen.
 * @param profiles - optional profile catalog replacing the definition's own.
 * @returns the validated, detached GraphSpec.
 * @throws DiorContractError when the resulting spec fails any contract validator.
 */
export function materializeWorkflow(
  id: DiorWorkflowId,
  selectionReason: string,
  profiles?: { readonly [profileId: string]: PhaseProfile },
): GraphSpec {
  const definition = definitionFor(id)
  return parseGraphSpec({
    version: 1,
    workflowDefinitionId: definition.id,
    selectionReason,
    profiles: { ...(profiles ?? definition.profiles) },
    nodes: definition.nodes.map(node => ({
      id: node.id,
      kind: node.kind,
      dependsOn: [...node.dependsOn],
      profileId: node.profileId,
      mutating: node.mutating,
      conditional: node.conditional,
      title: node.title,
      instructions: node.instructions,
    })),
  })
}
