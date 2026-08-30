import { describe, expect, it } from 'vitest'
import {
  boundWorkflowResult,
  boundedJsonSnapshot,
  digestJson,
  digestText,
  FORBIDDEN_AGENT_OPTIONS,
  isMutatingKind,
  leaderText,
  NODE_CONTRACTS,
  nodeKinds,
  parseDshWorkflow,
  resolveConfig,
  resolveRequest,
} from '../src/index.ts'
import { DiorPhaseAttemptId, DiorPhaseRunId } from '../src/runtime.ts'
import type { DiorPhaseRunRequest } from '../src/types.ts'

const profile = { providerName: 'p', model: 'm', reasoningEffort: 'high' } as const
const request: DiorPhaseRunRequest = {
  nodeId: 'node-1' as never,
  kind: 'plan',
  taskId: 'task-1' as never,
  attemptId: 'attempt-1',
  objective: 'objective',
  profile,
  artifactRefs: [],
}

describe('Dior node-run boundaries', () => {
  it('brands node and attempt identities without changing their runtime strings', () => {
    expect(DiorPhaseAttemptId('attempt')).toBe('attempt')
    expect(DiorPhaseRunId('run')).toBe('run')
  })
  it('normalizes detached request values and computes bounded digests', () => {
    const resolved = resolveRequest({ ...request, objective: ' objective ' }, resolveConfig({}))
    expect(resolved.objective).toBe('objective')
    expect(resolved.bounds.maxTotalAgents).toBe(64)
    expect(resolved.profile).not.toBe(request.profile)
    const digest = digestText('é')
    expect(typeof digest.digest).toBe('string')
    expect(digest.digest.startsWith('sha256:')).toBe(true)
    expect(digest.size).toBe(2)
    expect(digestJson({ a: 1 }).size).toBe(7)
  })

  it('rejects invalid inputs, profiles, artifacts, bounds, and unknown keys before effects', () => {
    const config = resolveConfig({})
    const invalids: unknown[] = [
      { ...request, objective: '' },
      { ...request, kind: 'bad' },
      { ...request, nodeId: '' },
      { ...request, profile: { ...profile, unexpected: true } },
      { ...request, artifactRefs: [{ id: 'a', digest: 'd', size: 0 }] },
      { ...request, bounds: { maxTotalAgents: 0 } },
      { ...request, unknown: true },
    ]
    for (const invalid of invalids) expect(() => resolveRequest(invalid as DiorPhaseRunRequest, config)).toThrow()
    for (const invalid of [null, [], 'config', 1]) expect(() => resolveConfig(invalid as never)).toThrow()
    for (const invalid of [null, [], 'profile']) expect(() => resolveRequest({ ...request, profile: invalid } as never, config)).toThrow()
    expect(() => resolveRequest(null as never, config)).toThrow()
    for (const invalid of [null, [], 1]) expect(() => resolveRequest({ ...request, bounds: invalid } as never, config)).toThrow()
    for (const invalid of [null, 1]) expect(() => resolveRequest({ ...request, artifactRefs: invalid } as never, config)).toThrow()
    expect(resolveRequest({
      nodeId: request.nodeId,
      kind: request.kind,
      taskId: request.taskId,
      objective: request.objective,
      profile: request.profile,
    }, config).attemptId).toMatch(/^attempt-/u)
    for (const invalid of [null, [], 1, { addEventListener: () => {} }, { removeEventListener: () => {} }]) {
      expect(() => resolveRequest({ ...request, signal: invalid } as never, config)).toThrow()
    }
    for (const invalid of [null, [], 'bounds']) expect(() => resolveRequest({ ...request, profile: { ...profile, bounds: invalid } } as never, config)).toThrow()
    expect(() => resolveRequest({ ...request, profile: { ...profile, bounds: {} } }, config)).toThrow()
    expect(() => resolveRequest({ ...request, profile: { ...profile, bounds: { maxTurns: 0 } } }, config)).toThrow()
    expect(() => resolveRequest({ ...request, profile: { ...profile, approvalPolicy: 'invalid' } } as never, config)).toThrow()
    expect(resolveRequest({ ...request, profile: { ...profile, bounds: { maxTurns: 1, maxTokens: 2, timeoutMs: 3 }, approvalPolicy: 'manual' } }, config).profile)
      .toMatchObject({ approvalPolicy: 'manual', bounds: { maxTurns: 1, maxTokens: 2, timeoutMs: 3 } })
    for (const bounds of [{ maxTurns: 1 }, { maxTokens: 1 }, { timeoutMs: 1 }]) {
      expect(resolveRequest({ ...request, profile: { ...profile, bounds } }, config).profile.bounds).toEqual(bounds)
    }
    expect(() => resolveRequest({ ...request, artifactRefs: [{ id: 'x', digest: 'd', size: 1, extra: true }] } as never, config)).toThrow()
    expect(() => resolveRequest({ ...request, artifactRefs: [{ id: 'x', digest: 'd', size: 1 }] }, resolveConfig({ maxArtifactRefs: 1 }))).not.toThrow()
    expect(() => resolveRequest({ ...request, artifactRefs: new Array(2).fill({ id: 'x', digest: 'd', size: 1 }) }, resolveConfig({ maxArtifactRefs: 1 }))).toThrow()
    expect(() => resolveRequest({ ...request, artifactRefs: [null] } as never, config)).toThrow()
    expect(() => resolveRequest({ ...request, objective: 'x'.repeat(config.maxObjectiveLength + 1) }, config)).toThrow()
    expect(() => resolveRequest({ ...request, profile: { ...profile, model: 'x'.repeat(config.maxTextLength + 1) } }, config)).toThrow()
    expect(() => resolveConfig({ unknown: 1 } as never)).toThrow()
    expect(() => resolveConfig({ maxTotalAgents: Number.MAX_SAFE_INTEGER })).toThrow()
    for (const key of ['maxObjectiveLength', 'maxTextLength', 'maxArtifactRefs', 'maxArtifactIdLength', 'maxArtifactDigestLength', 'maxFailureMessageLength', 'maxLeaderOutputBytes', 'maxWorkflowScriptBytes', 'maxWorkflowArgsBytes', 'maxWorkflowResultBytes', 'maxWorkflowItems', 'maxTotalAgents', 'disposalTimeoutMs'] as const) {
      expect(() => resolveConfig({ [key]: 0 })).toThrow()
    }
  })

  it('accepts exact or singly fenced workflow JSON and rejects prose, unknown keys, and limits', () => {
    const config = resolveConfig({})
    const bounds = resolveRequest(request, config).bounds
    const valid = JSON.stringify({ meta: { name: 'flow', description: 'run it' }, script: 'return args', args: { ok: true } })
    expect(parseDshWorkflow(valid, bounds, config)).toEqual({
      meta: { name: 'flow', description: 'run it' }, script: 'return args', args: { ok: true },
    })
    expect(parseDshWorkflow(`\`\`\`json\n${valid}\n\`\`\``, bounds, config))
      .toEqual(parseDshWorkflow(valid, bounds, config))
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: 'flow', description: 'run it' }, script: 'éé', args: null }), {
      ...bounds,
      maxWorkflowScriptBytes: 3,
    }, config)).toThrow()
    for (const text of [
      `before\n\`\`\`json\n${valid}\n\`\`\``,
      `${valid} trailing`,
      JSON.stringify({ meta: { name: 'flow', description: 'run it' }, script: 'return args', args: {}, extra: true }),
      '{not-json}',
    ]) expect(() => parseDshWorkflow(text, bounds, config)).toThrow()
    expect(() => parseDshWorkflow('1', bounds, config)).toThrow()
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: 'flow', description: 'run it' }, script: 'x', args: 'x'.repeat(200_000) }), bounds, config)).toThrow()
    expect(() => leaderText([{ type: 'reasoning', text: 'only reasoning' }], 100)).toThrow()
    expect(() => boundWorkflowResult({ x: 'x'.repeat(200_000) }, bounds)).toThrow()
    const cyclic: { self?: unknown } = {}
    cyclic.self = cyclic
    expect(() => boundedJsonSnapshot(cyclic, 100, 10, 'cycle')).toThrow()
    expect(boundedJsonSnapshot(null, 10, 2, 'null')).toBeNull()
    expect(boundedJsonSnapshot('text', 10, 2, 'text')).toBe('text')
    expect(boundedJsonSnapshot(true, 10, 2, 'bool')).toBe(true)
    expect(boundedJsonSnapshot(1, 10, 2, 'number')).toBe(1)
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, undefined, () => 1, Symbol('x')]) {
      expect(() => boundedJsonSnapshot(value, 100, 10, 'invalid')).toThrow()
    }
    expect(boundedJsonSnapshot([1, { x: 2 }], 100, 4, 'array')).toEqual([1, { x: 2 }])
    expect(() => boundedJsonSnapshot([{}], 100, 1, 'items')).toThrow()
    expect(() => boundedJsonSnapshot({ text: 'x'.repeat(100) }, 10, 10, 'bytes')).toThrow()
    expect(() => boundedJsonSnapshot(new Date(), 100, 10, 'date')).toThrow()
    const nullPrototype = Object.create(null) as { value?: number }
    nullPrototype.value = 1
    expect(boundedJsonSnapshot(nullPrototype, 100, 10, 'null-prototype')).toEqual({ value: 1 })
    const symbols = { value: 1, [Symbol('key')]: 2 }
    expect(() => boundedJsonSnapshot(symbols, 100, 10, 'symbol')).toThrow()
  })

  it('rejects a script naming a route option and accepts one that only reads the inherited route', () => {
    const config = resolveConfig({})
    const bounds = resolveRequest(request, config).bounds
    const workflow = (script: string): string => JSON.stringify({
      meta: { name: 'flow', description: 'run it' }, script, args: null,
    })
    const rejected = [
      "await agent('x', { provider: 'other' })",
      "await agent('x', { model: 'other' })",
      "await agent('x', { reasoningEffort: 'low' })",
      "await agent('x', { 'provider': 'other' })",
      'await agent(\'x\', { "model": \'other\' })',
      "const o = {}; o.provider = 'other'; await agent('x', o)",
      "const o = { label: 'l',\n  provider: 'other' }; await agent('x', o)",
    ]
    for (const script of rejected) {
      expect(() => parseDshWorkflow(workflow(script), bounds, config)).toThrow(/provider|model|reasoningEffort/u)
    }
    for (const script of rejected) {
      const error = (() => {
        try {
          parseDshWorkflow(workflow(script), bounds, config)
          return undefined
        } catch (cause: unknown) { return cause as { code?: string } }
      })()
      expect(error?.code).toBe('DIOR_PHASE_ROUTE_OVERRIDE')
    }
    const accepted = [
      "await agent('x', { label: 'plan' })",
      "// provider: 'other'\nawait agent('x', { label: 'l' })",
      "/* model: 'other' */ await agent('x', { label: 'l' })",
      "await agent('describe the provider selection', { label: 'l' })",
      "const providers = await agent('x'); return { providers }",
    ]
    for (const script of accepted) {
      expect(parseDshWorkflow(workflow(script), bounds, config).script).toBe(script)
    }
    expect(FORBIDDEN_AGENT_OPTIONS).toEqual(['provider', 'model', 'reasoningEffort'])
  })

  it('gives every node kind a contract and derives its worktree duty', () => {
    expect(nodeKinds()).toEqual([
      'plan', 'audit', 'execute', 'review', 'security_review', 'host_verify', 'research', 'synthesis',
    ])
    for (const kind of nodeKinds()) {
      expect(NODE_CONTRACTS[kind].leaderContract.length).toBeGreaterThan(0)
    }
    expect(isMutatingKind('execute')).toBe(true)
    for (const kind of nodeKinds().filter(candidate => candidate !== 'execute')) {
      expect(isMutatingKind(kind)).toBe(false)
    }
  })

  it('covers workflow meta phases, optional fields, and exact item/script boundaries', () => {
    const config = resolveConfig({ maxTextLength: 20 })
    const bounds = resolveRequest({ ...request, bounds: {
      maxLeaderOutputBytes: 10_000,
      maxWorkflowScriptBytes: 3,
      maxWorkflowArgsBytes: 100,
      maxWorkflowItems: 10,
      maxTotalAgents: 1,
    } }, config).bounds
    const valid = JSON.stringify({
      meta: {
        name: 'flow', description: 'run', whenToUse: 'now',
        phases: [{ title: 'A', detail: 'd', provider: 'p', model: 'm' }],
      },
      script: 'x', args: null,
    })
    expect(parseDshWorkflow(valid, bounds, config).meta.phases?.[0]?.title).toBe('A')
    const malformed: unknown[] = [
      { meta: { name: 'f', description: 'd', extra: true }, script: 'x', args: null },
      { meta: null, script: 'x', args: null },
      { meta: { name: 'f', description: 'd', phases: {} }, script: 'x', args: null },
      { meta: { name: 'f', description: 'd', phases: [{ title: 'a', extra: true }] }, script: 'x', args: null },
      { meta: { name: 'f', description: 'd', phases: [{ title: '' }] }, script: 'x', args: null },
      { meta: { name: 'f', description: 'd' }, script: 'xxxx', args: null },
      { meta: { name: 'f', description: 'd' }, script: 'x', args: new Array(11).fill({}) },
    ]
    for (const value of malformed) expect(() => parseDshWorkflow(JSON.stringify(value), bounds, config)).toThrow()
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: '', description: 'd' }, script: 'x', args: null }), bounds, config)).toThrow()
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: 'f', description: 'd' }, script: '', args: null }), bounds, config)).toThrow()
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: 'x'.repeat(config.maxTextLength + 1), description: 'd' }, script: 'x', args: null }), bounds, config)).toThrow()
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: 'f', description: '' }, script: 'x', args: null }), bounds, config)).toThrow()
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: 'f', description: 'd', whenToUse: 1 }, script: 'x', args: null }), bounds, config)).toThrow()
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: 'f', description: 'd', phases: [null] }, script: 'x', args: null }), bounds, config)).toThrow()
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: 'f', description: 'd', phases: [{ title: 'a', detail: 1 }] }, script: 'x', args: null }), bounds, config)).toThrow()
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: 'f', description: 'd', phases: [{ title: 'a', provider: 1 }] }, script: 'x', args: null }), bounds, config)).toThrow()
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: 'f', description: 'd', phases: [{ title: 'a', model: 1 }] }, script: 'x', args: null }), bounds, config)).toThrow()
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: 'f', description: 'd', phases: new Array(11).fill({ title: 'a' }) }, script: 'x', args: null }), bounds, config)).toThrow()
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: 'f', description: 'd' }, script: 'x', args: undefined }), bounds, config)).toThrow()
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: 'f', description: 'd' }, script: 'x', args: null }), { ...bounds, maxLeaderOutputBytes: 1 }, config)).toThrow()
    expect(() => parseDshWorkflow(JSON.stringify({ meta: { name: 'f', description: 'd' }, script: 'x', args: 'x'.repeat(10) }), { ...bounds, maxWorkflowArgsBytes: 1 }, config)).toThrow()
    expect(() => leaderText([{ type: 'text', text: 'xxxxxxxxxx' }], 1)).toThrow()
    for (const phase of [{ title: 'a' }, { title: 'a', detail: 'd' }, { title: 'a', provider: 'p' }, { title: 'a', model: 'm' }]) {
      expect(parseDshWorkflow(JSON.stringify({ meta: { name: 'f', description: 'd', phases: [phase] }, script: 'x', args: null }), { ...bounds, maxWorkflowItems: 20 }, config).meta.phases).toHaveLength(1)
    }
  })
})
