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
  resolveDispatchProvider,
  resolveProviderDispatch,
  resolveRequest,
  resolveWorktreePath,
} from '../src/index.ts'
import { DiorNodeAttemptId, DiorNodeRunId } from '../src/runtime.ts'
import type { DiorNodeRunRequest } from '../src/types.ts'

const profile = { provider: 'claude-code', model: 'm', reasoningEffort: 'high' } as const
const request: DiorNodeRunRequest = {
  nodeId: 'node-1' as never,
  kind: 'plan',
  taskId: 'task-1' as never,
  attemptId: 'attempt-1',
  objective: 'objective',
  profile,
  artifactRefs: [],
}

describe('Dior provider dispatch', () => {
  it('separates a kind\'s read-only and write duties into different registered providers', () => {
    const dispatch = resolveProviderDispatch([
      { kind: 'claude-code', duty: 'read-only', provider: 'dior-claude' },
      { kind: 'codex', duty: 'read-only', provider: 'dior-codex-audit' },
      { kind: 'codex', duty: 'write', provider: 'dior-codex' },
    ])
    expect(resolveDispatchProvider(dispatch, 'codex', 'read-only')).toBe('dior-codex-audit')
    expect(resolveDispatchProvider(dispatch, 'codex', 'write')).toBe('dior-codex')
    expect(resolveDispatchProvider(dispatch, 'claude-code', 'read-only')).toBe('dior-claude')
  })

  it('fails closed on a pair no configured rule names rather than falling back to the kind name', () => {
    const dispatch = resolveProviderDispatch([{ kind: 'codex', duty: 'write', provider: 'dior-codex' }])
    expect(() => resolveDispatchProvider(dispatch, 'codex', 'read-only')).toThrow('no read-only provider for codex')
    expect(() => resolveDispatchProvider(dispatch, 'claude-code', 'write')).toThrow('no write provider for claude-code')
  })

  it('uses the kind name as the provider name when no rule is configured', () => {
    expect(resolveDispatchProvider(undefined, 'deepseek', 'write')).toBe('deepseek')
    expect(resolveDispatchProvider(undefined, 'claude-code', 'read-only')).toBe('claude-code')
    // schemastery defaults an omitted array field to `[]`, which states no
    // routing decision and so must mean the same as an absent field.
    const empty = resolveProviderDispatch([])
    expect(empty).toBeUndefined()
    expect(resolveDispatchProvider(empty, 'codex', 'write')).toBe('codex')
  })

  it('rejects an unknown kind, unknown duty, duplicate pair, or unusable provider name at load', () => {
    expect(resolveProviderDispatch(undefined)).toBeUndefined()
    for (const invalid of [null, {}, 'rules', 1]) {
      expect(() => resolveProviderDispatch(invalid)).toThrow('must be an array of rules')
    }
    expect(() => resolveProviderDispatch(['rule'])).toThrow('providerDispatch[0] must be a record')
    expect(() => resolveProviderDispatch([{ kind: 'codex', duty: 'write', provider: 'x', extra: 1 }])).toThrow('unknown field')
    expect(() => resolveProviderDispatch([{ kind: 'gemini', duty: 'write', provider: 'x' }])).toThrow('not a known provider kind')
    expect(() => resolveProviderDispatch([{ kind: 'codex', duty: 'audit', provider: 'x' }])).toThrow('not a known node duty')
    for (const provider of ['', ' ', ' padded', 1, null, 'x'.repeat(257)]) {
      expect(() => resolveProviderDispatch([{ kind: 'codex', duty: 'write', provider }])).toThrow('non-empty normalized provider name')
    }
    // A repeated pair is a deployment stating two answers for one question;
    // silently keeping either one would hide the contradiction.
    expect(() => resolveProviderDispatch([
      { kind: 'codex', duty: 'write', provider: 'first' },
      { kind: 'codex', duty: 'write', provider: 'second' },
    ])).toThrow('names codex write more than once')
  })

  it('carries the rules through config resolution alongside the numeric limits', () => {
    const config = resolveConfig({ providerDispatch: [{ kind: 'codex', duty: 'write', provider: 'dior-codex' }] })
    expect(config.maxTotalAgents).toBe(64)
    expect(resolveDispatchProvider(config.providerDispatch, 'codex', 'write')).toBe('dior-codex')
    expect(resolveConfig({}).providerDispatch).toBeUndefined()
  })
})

describe('Dior attempt worktree confinement', () => {
  it('accepts an absolute path and rejects a relative or unnormalized one', () => {
    expect(resolveWorktreePath('/tmp/dior-worktree')).toBe('/tmp/dior-worktree')
    expect(resolveWorktreePath(undefined)).toBeUndefined()
    for (const invalid of ['', '  ', ' /tmp/x', 'relative/worktree', 42, null]) {
      expect(() => resolveWorktreePath(invalid)).toThrow()
    }
  })

  it('threads a request worktree onto the resolved request and omits it otherwise', () => {
    const config = resolveConfig({})
    expect(resolveRequest({ ...request, worktreePath: '/tmp/dior-attempt' }, config).worktreePath).toBe('/tmp/dior-attempt')
    expect(resolveRequest(request, config).worktreePath).toBeUndefined()
    expect(() => resolveRequest({ ...request, worktreePath: 'relative' } as never, config)).toThrow()
  })
})

describe('Dior node-run boundaries', () => {
  it('brands node and attempt identities without changing their runtime strings', () => {
    expect(DiorNodeAttemptId('attempt')).toBe('attempt')
    expect(DiorNodeRunId('run')).toBe('run')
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
    for (const invalid of invalids) expect(() => resolveRequest(invalid as DiorNodeRunRequest, config)).toThrow()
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
    expect(() => resolveRequest({ ...request, profile: { ...profile, provider: 'invalid' } } as never, config)).toThrow()
    expect(resolveRequest({ ...request, profile: { ...profile, provider: 'codex' } }, config).profile)
      .toMatchObject({ provider: 'codex' })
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
