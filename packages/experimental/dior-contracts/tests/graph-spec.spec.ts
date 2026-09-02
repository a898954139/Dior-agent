import { describe, expect, it } from 'vitest'
import { DiorContractError } from '../src/error.ts'
import {
  MAX_EDGES,
  MAX_ID_LENGTH,
  MAX_INSTRUCTIONS_LENGTH,
  MAX_NODES,
  MAX_PROFILES,
  MAX_PROFILE_TEXT_LENGTH,
  MAX_TITLE_LENGTH,
  parseGraphSpec,
} from '../src/graph-spec.ts'
import { graphSpecInput, nodeInput, profilesInput } from './fixtures.ts'
import type { DiorContractErrorCode } from '../src/error.ts'

function expectRejection(value: unknown, code: DiorContractErrorCode): void {
  try {
    parseGraphSpec(value)
  } catch (error) {
    expect(error).toBeInstanceOf(DiorContractError)
    expect((error as DiorContractError).code).toBe(code)
    return
  }
  throw new Error('parseGraphSpec accepted an input it must reject')
}

describe('parseGraphSpec acceptance', () => {
  it('normalizes a reviewed mutating graph and detaches it from its input', () => {
    const input = graphSpecInput()
    const spec = parseGraphSpec(input)
    expect(spec.version).toBe(1)
    expect(spec.workflowDefinitionId).toBe('bug-fix')
    expect(spec.selectionReason).toBe('objective names a defect')
    expect(spec.nodes.map(node => node.id)).toEqual(['execute', 'review'])
    expect(spec.nodes[0]!.mutating).toBe(true)
    expect(spec.nodes[0]!.conditional).toBe(false)
    expect(spec.profiles['default']).toEqual({ provider: 'claude-code', model: 'opus', reasoningEffort: 'high' })
    expect(spec.nodes).not.toBe(input['nodes'])
  })

  it('trims surrounding whitespace on every text field', () => {
    const spec = parseGraphSpec(graphSpecInput({
      workflowDefinitionId: '  bug-fix  ',
      selectionReason: '  because  ',
      nodes: [
        nodeInput({ id: ' execute ', kind: 'execute', mutating: true, title: ' t ', instructions: ' i ' }),
        nodeInput({ id: 'review', kind: 'review', dependsOn: [' execute '] }),
      ],
    }))
    expect(spec.workflowDefinitionId).toBe('bug-fix')
    expect(spec.selectionReason).toBe('because')
    expect(spec.nodes[0]!.id).toBe('execute')
    expect(spec.nodes[1]!.dependsOn).toEqual(['execute'])
  })

  it('accepts a diamond whose two branches converge on one review', () => {
    const spec = parseGraphSpec(graphSpecInput({
      nodes: [
        nodeInput({ id: 'plan' }),
        nodeInput({ id: 'execute', kind: 'execute', dependsOn: ['plan'], mutating: true }),
        nodeInput({ id: 'research', kind: 'research', dependsOn: ['plan'] }),
        nodeInput({ id: 'review', kind: 'review', dependsOn: ['execute', 'research'] }),
      ],
    }))
    expect(spec.nodes).toHaveLength(4)
  })

  it('accepts a non-mutating graph with no review at all', () => {
    const spec = parseGraphSpec(graphSpecInput({
      nodes: [
        nodeInput({ id: 'research', kind: 'research' }),
        nodeInput({ id: 'synthesis', kind: 'synthesis', dependsOn: ['research'] }),
      ],
    }))
    expect(spec.nodes.map(node => node.kind)).toEqual(['research', 'synthesis'])
  })

  it('accepts a mutation reviewed only transitively, through a non-review node', () => {
    const spec = parseGraphSpec(graphSpecInput({
      nodes: [
        nodeInput({ id: 'execute', kind: 'execute', mutating: true }),
        nodeInput({ id: 'synthesis', kind: 'synthesis', dependsOn: ['execute'] }),
        nodeInput({ id: 'host_verify', kind: 'host_verify', dependsOn: ['synthesis'] }),
      ],
    }))
    expect(spec.nodes).toHaveLength(3)
  })

  it('accepts every node kind', () => {
    const kinds = ['plan', 'audit', 'execute', 'review', 'security_review', 'host_verify', 'research', 'synthesis']
    for (const kind of kinds) {
      const spec = parseGraphSpec(graphSpecInput({
        nodes: [nodeInput({ id: 'only', kind, mutating: false })],
      }))
      expect(spec.nodes[0]!.kind).toBe(kind)
    }
  })

  it('re-exports the profile text bound used by downstream packages', () => {
    expect(MAX_PROFILE_TEXT_LENGTH).toBe(256)
  })
})

describe('parseGraphSpec structural rejection', () => {
  const cases: readonly (readonly [string, unknown, DiorContractErrorCode])[] = [
    ['a non-record spec', 'nope', 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an array spec', [], 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a null spec', null, 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an unknown top-level field', { ...graphSpecInput(), extra: 1 }, 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a version other than 1', graphSpecInput({ version: 2 }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-text workflowDefinitionId', graphSpecInput({ workflowDefinitionId: 7 }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a blank workflowDefinitionId', graphSpecInput({ workflowDefinitionId: '   ' }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an over-limit workflowDefinitionId', graphSpecInput({ workflowDefinitionId: 'x'.repeat(MAX_ID_LENGTH + 1) }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an over-limit selectionReason', graphSpecInput({ selectionReason: 'x'.repeat(MAX_TITLE_LENGTH + 1) }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-record profile catalog', graphSpecInput({ profiles: [] }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['non-array nodes', graphSpecInput({ nodes: {} }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED'],
    ['an empty node list', graphSpecInput({ nodes: [] }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-record node', graphSpecInput({ nodes: ['x'] }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an unknown node field', graphSpecInput({ nodes: [{ ...nodeInput(), extra: 1 }] }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an unsupported node kind', graphSpecInput({ nodes: [nodeInput({ kind: 'deploy' })] }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-text node kind', graphSpecInput({ nodes: [{ ...nodeInput(), kind: 3 }] }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-boolean mutating', graphSpecInput({ nodes: [{ ...nodeInput(), mutating: 'yes' }] }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-boolean conditional', graphSpecInput({ nodes: [{ ...nodeInput(), conditional: 'yes' }] }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['a non-array dependsOn', graphSpecInput({ nodes: [{ ...nodeInput(), dependsOn: 'plan' }] }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['an over-limit node title', graphSpecInput({ nodes: [nodeInput({ title: 'x'.repeat(MAX_TITLE_LENGTH + 1) })] }), 'DIOR_CONTRACT_INVALID_INPUT'],
    ['over-limit node instructions', graphSpecInput({ nodes: [nodeInput({ instructions: 'x'.repeat(MAX_INSTRUCTIONS_LENGTH + 1) })] }), 'DIOR_CONTRACT_INVALID_INPUT'],
  ]

  it.each(cases)('rejects %s', (_label, value, code) => {
    expectRejection(value, code)
  })
})

describe('parseGraphSpec graph rejection', () => {
  it('rejects a duplicate node id', () => {
    expectRejection(graphSpecInput({
      nodes: [nodeInput({ id: 'plan' }), nodeInput({ id: 'plan' })],
    }), 'DIOR_CONTRACT_GRAPH_DUPLICATE_NODE')
  })

  it('rejects a dependency naming no node', () => {
    expectRejection(graphSpecInput({
      nodes: [nodeInput({ id: 'plan', dependsOn: ['ghost'] })],
    }), 'DIOR_CONTRACT_GRAPH_MISSING_NODE')
  })

  it('rejects a two-node cycle', () => {
    expectRejection(graphSpecInput({
      nodes: [
        nodeInput({ id: 'a', dependsOn: ['b'] }),
        nodeInput({ id: 'b', dependsOn: ['a'] }),
      ],
    }), 'DIOR_CONTRACT_GRAPH_CYCLE')
  })

  it('rejects a self-referential node', () => {
    expectRejection(graphSpecInput({
      nodes: [nodeInput({ id: 'a', dependsOn: ['a'] })],
    }), 'DIOR_CONTRACT_GRAPH_CYCLE')
  })

  it('rejects a longer cycle reachable only from a separate root', () => {
    expectRejection(graphSpecInput({
      nodes: [
        nodeInput({ id: 'root', dependsOn: ['a'] }),
        nodeInput({ id: 'a', dependsOn: ['b'] }),
        nodeInput({ id: 'b', dependsOn: ['c'] }),
        nodeInput({ id: 'c', dependsOn: ['a'] }),
      ],
    }), 'DIOR_CONTRACT_GRAPH_CYCLE')
  })

  it('accepts a shared dependency reached twice, proving the done-colour short circuit', () => {
    const spec = parseGraphSpec(graphSpecInput({
      nodes: [
        nodeInput({ id: 'shared' }),
        nodeInput({ id: 'left', dependsOn: ['shared'] }),
        nodeInput({ id: 'right', dependsOn: ['shared', 'left'] }),
      ],
    }))
    expect(spec.nodes).toHaveLength(3)
  })

  it('accepts a graph whose later nodes were already finished as dependencies', () => {
    // `leaf` is listed last, so the outer cycle scan reaches its own turn with
    // the node already coloured done by the traversal that started at `root`.
    const spec = parseGraphSpec(graphSpecInput({
      nodes: [
        nodeInput({ id: 'root', dependsOn: ['leaf'] }),
        nodeInput({ id: 'leaf' }),
      ],
    }))
    expect(spec.nodes.map(node => node.id)).toEqual(['root', 'leaf'])
  })

  it('rejects a node referencing an unknown profile', () => {
    expectRejection(graphSpecInput({
      nodes: [nodeInput({ profileId: 'missing' })],
    }), 'DIOR_CONTRACT_GRAPH_UNKNOWN_PROFILE')
  })
})

describe('parseGraphSpec bounds', () => {
  it('rejects more nodes than MAX_NODES', () => {
    const nodes = Array.from({ length: MAX_NODES + 1 }, (_unused, index) => nodeInput({ id: `n${index}` }))
    expectRejection(graphSpecInput({ nodes }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED')
  })

  it('rejects a dependsOn list longer than MAX_EDGES', () => {
    expectRejection(graphSpecInput({
      nodes: [nodeInput({ dependsOn: Array.from({ length: MAX_EDGES + 1 }, (_unused, index) => `n${index}`) })],
    }), 'DIOR_CONTRACT_INVALID_INPUT')
  })

  it('rejects a total edge count above MAX_EDGES spread across nodes', () => {
    const half = MAX_NODES / 2
    const sources = Array.from({ length: half }, (_unused, index) => nodeInput({ id: `n${index}` }))
    const ids = sources.map(node => node.id)
    // Each dependent lists all `half` sources, so the total reaches half^2
    // edges while no single dependsOn list crosses MAX_EDGES.
    const nodes = [
      ...sources,
      ...Array.from({ length: half }, (_unused, index) => nodeInput({ id: `d${index}`, dependsOn: ids })),
    ]
    expect(half * half).toBeGreaterThan(MAX_EDGES)
    expectRejection(graphSpecInput({ nodes }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED')
  })

  it('rejects a dependency id longer than MAX_ID_LENGTH', () => {
    expectRejection(graphSpecInput({
      nodes: [nodeInput({ dependsOn: ['x'.repeat(MAX_ID_LENGTH + 1)] })],
    }), 'DIOR_CONTRACT_INVALID_INPUT')
  })

  it('rejects more profiles than MAX_PROFILES', () => {
    const profiles: Record<string, unknown> = {}
    for (let index = 0; index <= MAX_PROFILES; index += 1) {
      profiles[`p${index}`] = { provider: 'codex', model: 'gpt', reasoningEffort: 'low' }
    }
    expectRejection(graphSpecInput({ profiles }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED')
  })

  it('rejects an empty profile id', () => {
    expectRejection(graphSpecInput({ profiles: { '': { provider: 'codex', model: 'gpt', reasoningEffort: 'low' } } }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED')
  })

  it('rejects a profile id longer than MAX_ID_LENGTH', () => {
    expectRejection(graphSpecInput({
      profiles: { ['x'.repeat(MAX_ID_LENGTH + 1)]: { provider: 'codex', model: 'gpt', reasoningEffort: 'low' } },
    }), 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED')
  })

  it('accepts exactly MAX_NODES nodes', () => {
    const nodes = Array.from({ length: MAX_NODES }, (_unused, index) => nodeInput({ id: `n${index}` }))
    expect(parseGraphSpec(graphSpecInput({ nodes })).nodes).toHaveLength(MAX_NODES)
  })

  it('accepts exactly MAX_PROFILES profiles', () => {
    const profiles: Record<string, unknown> = profilesInput()
    for (let index = 0; index < MAX_PROFILES - 1; index += 1) {
      profiles[`p${index}`] = { provider: 'deepseek', model: 'chat', reasoningEffort: 'low' }
    }
    expect(Object.keys(parseGraphSpec(graphSpecInput({ profiles })).profiles)).toHaveLength(MAX_PROFILES)
  })
})

describe('mandatory-review policy (AC-013)', () => {
  it('rejects a mutating node with no downstream node at all', () => {
    expectRejection(graphSpecInput({
      nodes: [nodeInput({ id: 'execute', kind: 'execute', mutating: true })],
    }), 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
  })

  it('rejects a mutating node whose only downstream nodes are non-review kinds', () => {
    expectRejection(graphSpecInput({
      nodes: [
        nodeInput({ id: 'execute', kind: 'execute', mutating: true }),
        nodeInput({ id: 'synthesis', kind: 'synthesis', dependsOn: ['execute'] }),
      ],
    }), 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
  })

  it('rejects a mutation reviewed only by a conditional review node', () => {
    expectRejection(graphSpecInput({
      nodes: [
        nodeInput({ id: 'execute', kind: 'execute', mutating: true }),
        nodeInput({ id: 'security_review', kind: 'security_review', dependsOn: ['execute'], conditional: true }),
      ],
    }), 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
  })

  it('accepts a conditional review node alongside an unconditional one', () => {
    const spec = parseGraphSpec(graphSpecInput({
      nodes: [
        nodeInput({ id: 'execute', kind: 'execute', mutating: true }),
        nodeInput({ id: 'security_review', kind: 'security_review', dependsOn: ['execute'], conditional: true }),
        nodeInput({ id: 'review', kind: 'review', dependsOn: ['execute'] }),
      ],
    }))
    expect(spec.nodes.filter(node => node.conditional)).toHaveLength(1)
  })

  it('accepts a mutation whose downstream fan-out reconverges before any review', () => {
    // `join` is queued once by each of `left` and `right`; the second dequeue
    // is dropped as already visited, and the search continues to `review`.
    const spec = parseGraphSpec(graphSpecInput({
      nodes: [
        nodeInput({ id: 'execute', kind: 'execute', mutating: true }),
        nodeInput({ id: 'left', kind: 'synthesis', dependsOn: ['execute'] }),
        nodeInput({ id: 'right', kind: 'synthesis', dependsOn: ['execute'] }),
        nodeInput({ id: 'join', kind: 'synthesis', dependsOn: ['left', 'right'] }),
        nodeInput({ id: 'review', kind: 'review', dependsOn: ['join'] }),
      ],
    }))
    expect(spec.nodes).toHaveLength(5)
  })

  it('rejects a mutation whose review is upstream rather than downstream', () => {
    expectRejection(graphSpecInput({
      nodes: [
        nodeInput({ id: 'review', kind: 'review' }),
        nodeInput({ id: 'execute', kind: 'execute', dependsOn: ['review'], mutating: true }),
      ],
    }), 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
  })
})

describe('rejection-routing ancestry policy (tech-spec 2f)', () => {
  it('rejects a review node with two mutating ancestors at equal distance', () => {
    expectRejection(graphSpecInput({
      nodes: [
        nodeInput({ id: 'left', kind: 'execute', mutating: true }),
        nodeInput({ id: 'right', kind: 'execute', mutating: true }),
        nodeInput({ id: 'review', kind: 'review', dependsOn: ['left', 'right'] }),
      ],
    }), 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
  })

  it('rejects equal-distance mutating ancestors found only after a hop', () => {
    expectRejection(graphSpecInput({
      nodes: [
        nodeInput({ id: 'left', kind: 'execute', mutating: true }),
        nodeInput({ id: 'right', kind: 'execute', mutating: true }),
        nodeInput({ id: 'leftGap', kind: 'synthesis', dependsOn: ['left'] }),
        nodeInput({ id: 'rightGap', kind: 'synthesis', dependsOn: ['right'] }),
        nodeInput({ id: 'review', kind: 'review', dependsOn: ['leftGap', 'rightGap'] }),
      ],
    }), 'DIOR_CONTRACT_GRAPH_POLICY_VIOLATION')
  })

  it('accepts two mutating ancestors at different distances', () => {
    const spec = parseGraphSpec(graphSpecInput({
      nodes: [
        nodeInput({ id: 'far', kind: 'execute', mutating: true }),
        nodeInput({ id: 'near', kind: 'execute', dependsOn: ['far'], mutating: true }),
        nodeInput({ id: 'review', kind: 'review', dependsOn: ['near'] }),
      ],
    }))
    expect(spec.nodes).toHaveLength(3)
  })

  it('accepts a review node whose ancestry contains no mutating node', () => {
    const spec = parseGraphSpec(graphSpecInput({
      nodes: [
        nodeInput({ id: 'research', kind: 'research' }),
        nodeInput({ id: 'audit', kind: 'audit', dependsOn: ['research'] }),
        nodeInput({ id: 'review', kind: 'review', dependsOn: ['audit'] }),
      ],
    }))
    expect(spec.nodes).toHaveLength(3)
  })

  it('accepts a review node with no ancestors at all', () => {
    const spec = parseGraphSpec(graphSpecInput({
      nodes: [nodeInput({ id: 'review', kind: 'review' })],
    }))
    expect(spec.nodes[0]!.dependsOn).toEqual([])
  })

  it('accepts a duplicated dependency edge naming one mutating ancestor once', () => {
    const spec = parseGraphSpec(graphSpecInput({
      nodes: [
        nodeInput({ id: 'execute', kind: 'execute', mutating: true }),
        nodeInput({ id: 'review', kind: 'review', dependsOn: ['execute', 'execute'] }),
      ],
    }))
    expect(spec.nodes[1]!.dependsOn).toEqual(['execute', 'execute'])
  })

  it('accepts a diamond whose two ancestors converge on one shared mutating node', () => {
    const spec = parseGraphSpec(graphSpecInput({
      nodes: [
        nodeInput({ id: 'execute', kind: 'execute', mutating: true }),
        nodeInput({ id: 'left', kind: 'synthesis', dependsOn: ['execute'] }),
        nodeInput({ id: 'right', kind: 'synthesis', dependsOn: ['execute'] }),
        nodeInput({ id: 'review', kind: 'review', dependsOn: ['left', 'right'] }),
      ],
    }))
    expect(spec.nodes).toHaveLength(4)
  })
})
