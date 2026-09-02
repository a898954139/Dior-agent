import { describe, expect, it } from 'vitest'
import { REVIEW_NODE_KINDS } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { GraphSpec, GraphSpecNode } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import { CUSTOM_WORKFLOW_ID, PROFILE_IDS, WORKFLOW_IDS } from '../src/definitions.ts'
import { shippedWorkflowDefinitions } from './shipped-definitions.ts'
import { materializeWorkflow } from '../src/materialize.ts'
import { DiorWorkflowId } from '../src/types.ts'
import type { DiorWorkflowDefinition } from '../src/types.ts'

const definitions = shippedWorkflowDefinitions()

/** Look up one shipped built-in definition, failing the test if it is missing. */
function definitionFor(id: DiorWorkflowId): DiorWorkflowDefinition {
  const found = definitions.get(id)
  if (found === undefined) throw new Error(`no shipped definition for "${id}"`)
  return found
}

/** Materialize one shipped built-in workflow by id. */
function materialize(id: DiorWorkflowId, reason: string): GraphSpec {
  return materializeWorkflow(definitionFor(id), reason)
}

/** Node ids reachable forward from one node, excluding the node itself. */
function descendants(spec: GraphSpec, from: string): ReadonlySet<string> {
  const reached = new Set<string>()
  let frontier = [from]
  while (frontier.length > 0) {
    const next: string[] = []
    for (const node of spec.nodes) {
      if (reached.has(node.id)) continue
      if (node.dependsOn.some(dependency => frontier.includes(dependency))) {
        reached.add(node.id)
        next.push(node.id)
      }
    }
    frontier = next
  }
  return reached
}

function nodeById(spec: GraphSpec, id: string): GraphSpecNode {
  const found = spec.nodes.find(node => node.id === id)
  if (found === undefined) throw new Error(`spec has no node "${id}"`)
  return found
}

const MUTATING_WORKFLOWS: readonly DiorWorkflowId[] = WORKFLOW_IDS.filter(id => id !== 'research')

describe('catalog definitions', () => {
  it('exposes exactly the six specified workflow identities', () => {
    expect([...WORKFLOW_IDS]).toEqual(['bug-fix', 'new-feature', 'behavior-change', 'refactor', 'research', 'mvp'])
    expect(new Set(WORKFLOW_IDS).size).toBe(WORKFLOW_IDS.length)
    expect(WORKFLOW_IDS).not.toContain(CUSTOM_WORKFLOW_ID)
  })

  it.each(WORKFLOW_IDS)('materializes %s into a spec that passes every contract validator', (id) => {
    const spec = materialize(id, `selected ${id}: acceptance test`)
    expect(spec.version).toBe(1)
    expect(spec.workflowDefinitionId).toBe(id)
    expect(spec.nodes.length).toBeGreaterThan(0)
    expect(new Set(spec.nodes.map(node => node.id)).size).toBe(spec.nodes.length)
    for (const node of spec.nodes) expect(node.profileId in spec.profiles).toBe(true)
  })

  it.each(WORKFLOW_IDS)('gives %s a distinct revision, summary, and node set', (id) => {
    const definition = definitionFor(id)
    expect(definition.id).toBe(id)
    expect(definition.revision).toBeGreaterThanOrEqual(1)
    expect(definition.summary.length).toBeGreaterThan(0)
    expect(definition.nodes.length).toBeGreaterThan(0)
  })

  it('gives the six definitions six different graph shapes', () => {
    const shapes = WORKFLOW_IDS.map((id) => {
      const definition = definitionFor(id)
      return definition.nodes.map(node => `${node.kind}:${node.dependsOn.length}`).join('|')
    })
    expect(new Set(shapes).size).toBe(WORKFLOW_IDS.length)
  })

  it.each(MUTATING_WORKFLOWS)('%s reviews every mutating node with an unconditional review-kind descendant', (id) => {
    const spec = materialize(id, 'acceptance test')
    const mutating = spec.nodes.filter(node => node.mutating)
    expect(mutating.length).toBeGreaterThan(0)
    for (const node of mutating) {
      const reviewed = [...descendants(spec, node.id)]
        .map(descendantId => nodeById(spec, descendantId))
        .some(descendant => !descendant.conditional && REVIEW_NODE_KINDS.includes(descendant.kind))
      expect(reviewed, `${id}/${node.id} has no unconditional review downstream`).toBe(true)
    }
  })

  it.each(MUTATING_WORKFLOWS)('%s ships a conditional security review and an unconditional host verification', (id) => {
    const spec = materialize(id, 'acceptance test')
    const security = spec.nodes.filter(node => node.kind === 'security_review')
    expect(security).toHaveLength(1)
    expect(security[0]!.conditional).toBe(true)
    expect(security[0]!.mutating).toBe(false)

    const host = spec.nodes.filter(node => node.kind === 'host_verify')
    expect(host).toHaveLength(1)
    expect(host[0]!.conditional).toBe(false)
    expect(host[0]!.mutating).toBe(false)
    expect(host[0]!.profileId).toBe(PROFILE_IDS.host)
  })

  it('gives research no mutating node, no review chain, and no security trigger surface', () => {
    const spec = materialize(DiorWorkflowId('research'), 'acceptance test')
    expect(spec.nodes.some(node => node.mutating)).toBe(false)
    expect(spec.nodes.some(node => REVIEW_NODE_KINDS.includes(node.kind))).toBe(false)
    expect(spec.nodes.some(node => node.kind === 'execute')).toBe(false)
  })

  it('reproduces before repairing in bug-fix, reviewing each mutation separately', () => {
    const spec = materialize(DiorWorkflowId('bug-fix'), 'acceptance test')
    expect(nodeById(spec, 'reproduce').mutating).toBe(true)
    expect(nodeById(spec, 'repair').dependsOn).toEqual(['reproduction-review'])
    expect(descendants(spec, 'reproduce').has('repair')).toBe(true)
  })

  it('fans mvp out into two parallel build branches that rejoin at integration', () => {
    const spec = materialize(DiorWorkflowId('mvp'), 'acceptance test')
    expect(nodeById(spec, 'build-core').dependsOn).toEqual(['scope-audit'])
    expect(nodeById(spec, 'build-surface').dependsOn).toEqual(['scope-audit'])
    expect([...nodeById(spec, 'integrate').dependsOn].sort()).toEqual(['core-review', 'surface-review'])
  })

  it('pins behavior before restructuring in refactor', () => {
    const spec = materialize(DiorWorkflowId('refactor'), 'acceptance test')
    expect(nodeById(spec, 'pin-behavior').mutating).toBe(true)
    expect(nodeById(spec, 'restructure').dependsOn).toEqual(['pin-review'])
  })

  it('records the current behavior read-only before changing it in behavior-change', () => {
    const spec = materialize(DiorWorkflowId('behavior-change'), 'acceptance test')
    expect(nodeById(spec, 'capture-current').kind).toBe('research')
    expect(nodeById(spec, 'capture-current').mutating).toBe(false)
    expect(nodeById(spec, 'apply-change').mutating).toBe(true)
  })

  it('audits the plan before any mutation in new-feature', () => {
    const spec = materialize(DiorWorkflowId('new-feature'), 'acceptance test')
    expect(nodeById(spec, 'plan-audit').kind).toBe('audit')
    expect(nodeById(spec, 'build').dependsOn).toEqual(['plan-audit'])
  })

  it('carries no provider secret or runtime credential in definition data', () => {
    for (const id of WORKFLOW_IDS) {
      const serialized = JSON.stringify(definitionFor(id))
      expect(serialized).not.toMatch(/api[_-]?key|token|secret|password|bearer/iu)
    }
  })
})

describe('materialization determinism', () => {
  it.each(WORKFLOW_IDS)('serializes %s identically across repeated calls', (id) => {
    const first = materialize(id, 'stable reason')
    const second = materialize(id, 'stable reason')
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  })

  it('detaches each materialized spec from the definition it came from', () => {
    const definition = definitionFor(DiorWorkflowId('bug-fix'))
    const spec = materialize(DiorWorkflowId('bug-fix'), 'detachment test')
    expect(spec.nodes).not.toBe(definition.nodes)
    expect(spec.nodes[0]!.dependsOn).not.toBe(definition.nodes[0]!.dependsOn)
    expect(spec.profiles).not.toBe(definition.profiles)
  })

  it('records the caller-supplied selection reason verbatim', () => {
    const spec = materialize(DiorWorkflowId('research'), 'selected research: objective asks a question ("investigate")')
    expect(spec.selectionReason).toBe('selected research: objective asks a question ("investigate")')
  })

  it('binds a substituted profile catalog without changing the graph', () => {
    const substituted = {
      [PROFILE_IDS.reasoning]: { provider: 'deepseek' as const, model: 'fixture-reasoning', reasoningEffort: 'high' },
      [PROFILE_IDS.critique]: { provider: 'deepseek' as const, model: 'fixture-critique', reasoningEffort: 'high' },
      [PROFILE_IDS.implementation]: { provider: 'deepseek' as const, model: 'fixture-implementation', reasoningEffort: 'low' },
      [PROFILE_IDS.host]: { provider: 'deepseek' as const, model: 'fixture-host', reasoningEffort: 'none' },
    }
    const spec = materializeWorkflow(definitionFor(DiorWorkflowId('new-feature')), 'substitution test', substituted)
    expect(spec.profiles[PROFILE_IDS.critique]!.model).toBe('fixture-critique')
    expect(spec.nodes.map(node => node.id)).toEqual(definitionFor(DiorWorkflowId('new-feature')).nodes.map(node => node.id))
  })

  it('rejects a substituted catalog that omits a role a node names', () => {
    expect(() => materializeWorkflow(definitionFor(DiorWorkflowId('new-feature')), 'incomplete catalog', {
      [PROFILE_IDS.reasoning]: { provider: 'deepseek', model: 'fixture', reasoningEffort: 'high' },
    })).toThrow(/unknown profile/u)
  })
})
