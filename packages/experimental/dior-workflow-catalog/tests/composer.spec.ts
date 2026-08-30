import { describe, expect, it } from 'vitest'
import { DiorContractError } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { PhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import { composeCustomWorkflow, MAX_COMPOSED_NODES } from '../src/composer.ts'
import { CUSTOM_WORKFLOW_ID, PROFILE_IDS } from '../src/definitions.ts'
import type { DiorCompositionNode, DiorCompositionRequest } from '../src/types.ts'

const PROFILES: { readonly [profileId: string]: PhaseProfile } = {
  [PROFILE_IDS.reasoning]: { provider: 'claude-code', model: 'fixture', reasoningEffort: 'high' },
  [PROFILE_IDS.critique]: { provider: 'codex', model: 'fixture', reasoningEffort: 'high' },
  [PROFILE_IDS.implementation]: { provider: 'codex', model: 'fixture', reasoningEffort: 'medium' },
  [PROFILE_IDS.host]: { provider: 'deepseek', model: 'fixture', reasoningEffort: 'none' },
}

function workNode(overrides: Partial<DiorCompositionNode> = {}): DiorCompositionNode {
  return {
    id: 'work',
    kind: 'execute',
    dependsOn: [],
    profileId: PROFILE_IDS.implementation,
    mutating: true,
    title: 'Do the work',
    instructions: 'Change the code the objective names.',
    ...overrides,
  }
}

function request(overrides: Partial<DiorCompositionRequest> = {}): DiorCompositionRequest {
  return { profiles: PROFILES, nodes: [workNode()], reason: 'caller composed this run', ...overrides }
}

function expectPolicyRejection(input: DiorCompositionRequest): DiorContractError {
  try {
    composeCustomWorkflow(input)
  } catch (error) {
    expect(error).toBeInstanceOf(DiorContractError)
    return error as DiorContractError
  }
  throw new Error('composeCustomWorkflow accepted a contribution it must reject')
}

describe('bounded custom composition', () => {
  it('always appends the review, security-review, and host-verification nodes', () => {
    const spec = composeCustomWorkflow(request())
    expect(spec.workflowDefinitionId).toBe(CUSTOM_WORKFLOW_ID)
    const appended = spec.nodes.filter(node => node.id.startsWith('composed-'))
    expect(appended.map(node => node.kind)).toEqual(['review', 'security_review', 'host_verify'])
    expect(appended.find(node => node.kind === 'security_review')!.conditional).toBe(true)
    expect(appended.find(node => node.kind === 'review')!.conditional).toBe(false)
    expect(appended.find(node => node.kind === 'host_verify')!.conditional).toBe(false)
  })

  it('hangs the mandatory review off every contributed terminal node', () => {
    const spec = composeCustomWorkflow(request({
      nodes: [
        workNode({ id: 'plan-it', kind: 'plan', mutating: false, profileId: PROFILE_IDS.reasoning }),
        workNode({ id: 'change-it', dependsOn: ['plan-it'] }),
        workNode({ id: 'read-it', kind: 'research', mutating: false, dependsOn: ['plan-it'], profileId: PROFILE_IDS.reasoning }),
      ],
    }))
    const review = spec.nodes.find(node => node.id === 'composed-review')!
    expect([...review.dependsOn].sort()).toEqual(['change-it', 'read-it'])
  })

  it('rejects a contribution that supplies its own review node', () => {
    const error = expectPolicyRejection(request({
      nodes: [workNode(), { ...workNode({ id: 'my-review' }), kind: 'review' } as unknown as DiorCompositionNode],
    }))
    expect(error.code).toBe('DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
    expect(error.message).toContain('the composer owns every review')
  })

  it('rejects a contribution that supplies its own host-verification node', () => {
    const error = expectPolicyRejection(request({
      nodes: [{ ...workNode({ id: 'my-host-verify' }), kind: 'host_verify' } as unknown as DiorCompositionNode],
    }))
    expect(error.code).toBe('DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
  })

  it('rejects a contribution that supplies its own security-review node', () => {
    const error = expectPolicyRejection(request({
      nodes: [{ ...workNode({ id: 'my-security' }), kind: 'security_review' } as unknown as DiorCompositionNode],
    }))
    expect(error.code).toBe('DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
  })

  it('rejects a contribution that reuses a reserved node id to displace an appended node', () => {
    for (const reserved of ['composed-review', 'composed-security-review', 'composed-host-verify']) {
      const error = expectPolicyRejection(request({ nodes: [workNode({ id: reserved })] }))
      expect(error.message).toContain('reserved node id')
    }
  })

  it('leaves an unreviewed mutation impossible even when the caller contributes only a mutation', () => {
    const spec = composeCustomWorkflow(request({ nodes: [workNode({ id: 'lone-mutation' })] }))
    const review = spec.nodes.find(node => node.id === 'composed-review')!
    expect(review.dependsOn).toEqual(['lone-mutation'])
    expect(spec.nodes.filter(node => node.mutating).map(node => node.id)).toEqual(['lone-mutation'])
  })

  it('rejects a contribution whose two mutating branches would share one review', () => {
    const error = expectPolicyRejection(request({
      nodes: [workNode({ id: 'branch-a' }), workNode({ id: 'branch-b' })],
    }))
    expect(error.code).toBe('DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
    expect(error.message).toContain('equally near mutating ancestors')
  })

  it('rejects an empty contribution', () => {
    expect(expectPolicyRejection(request({ nodes: [] })).message).toContain('at least one node')
  })

  it('rejects a contribution beyond its node bound', () => {
    const nodes = Array.from({ length: MAX_COMPOSED_NODES + 1 }, (_value, index) =>
      workNode({ id: `work-${index}`, mutating: false, kind: 'research', profileId: PROFILE_IDS.reasoning }))
    expect(expectPolicyRejection(request({ nodes })).message).toContain('contributed-node bound')
  })

  it('rejects a duplicate contributed node id', () => {
    const error = expectPolicyRejection(request({ nodes: [workNode({ mutating: false, kind: 'plan', profileId: PROFILE_IDS.reasoning }), workNode()] }))
    expect(error.message).toContain('duplicate node id')
  })

  it('rejects a dependency naming no contributed node', () => {
    const error = expectPolicyRejection(request({ nodes: [workNode({ dependsOn: ['absent'] })] }))
    expect(error.message).toContain('unknown node "absent"')
  })

  it('rejects profiles missing a role the appended nodes need', () => {
    for (const omitted of [PROFILE_IDS.critique, PROFILE_IDS.host]) {
      const profiles = Object.fromEntries(Object.entries(PROFILES).filter(([id]) => id !== omitted))
      const error = expectPolicyRejection(request({ profiles }))
      expect(error.message).toContain('must define')
    }
  })

  it('rejects a contributed node whose profile resolves to no catalog entry', () => {
    const error = expectPolicyRejection(request({ nodes: [workNode({ profileId: 'absent-role' })] }))
    expect(error.code).toBe('DIOR_CONTRACT_GRAPH_UNKNOWN_PROFILE')
  })

  it('rejects an over-bound composition reason at the contract boundary', () => {
    const error = expectPolicyRejection(request({ reason: 'r'.repeat(4_096) }))
    expect(error.code).toBe('DIOR_CONTRACT_INVALID_INPUT')
  })

  it('composes a read-only contribution with no mutating node at all', () => {
    const spec = composeCustomWorkflow(request({
      nodes: [workNode({ id: 'look', kind: 'research', mutating: false, profileId: PROFILE_IDS.reasoning })],
    }))
    expect(spec.nodes.some(node => node.mutating)).toBe(false)
    expect(spec.nodes.map(node => node.id)).toContain('composed-host-verify')
  })

  it('serializes an identical spec for an identical contribution', () => {
    expect(JSON.stringify(composeCustomWorkflow(request()))).toBe(JSON.stringify(composeCustomWorkflow(request())))
  })

  it('detaches the composed spec from the caller-supplied request', () => {
    const input = request()
    const spec = composeCustomWorkflow(input)
    expect(spec.profiles).not.toBe(input.profiles)
    expect(spec.nodes[0]!.dependsOn).not.toBe(input.nodes[0]!.dependsOn)
  })
})
