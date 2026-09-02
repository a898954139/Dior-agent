import { describe, expect, it } from 'vitest'
import {
  isMutatingKind,
  leaderText,
  NODE_CONTRACTS,
  nodeKinds,
  nodeValue,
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
    expect(() => resolveRequest({ ...request, worktreePath: 'relative' }, config)).toThrow()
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
    for (const key of ['maxObjectiveLength', 'maxTextLength', 'maxArtifactRefs', 'maxArtifactIdLength', 'maxArtifactDigestLength', 'maxFailureMessageLength', 'maxLeaderOutputBytes', 'maxTotalAgents', 'disposalTimeoutMs'] as const) {
      expect(() => resolveConfig({ [key]: 0 })).toThrow()
    }
  })

  it('bounds leader output text by its configured byte limit', () => {
    expect(leaderText([{ type: 'text', text: 'hello' }], 100)).toBe('hello')
    expect(() => leaderText([{ type: 'reasoning', text: 'only reasoning' }], 100)).toThrow()
    expect(() => leaderText([{ type: 'text', text: 'xxxxxxxxxx' }], 1)).toThrow()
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

  it('derives the node result decision from the leader\'s own last-line verdict', () => {
    expect(nodeValue('Everything checks out.\ndecision: pass', 'review')).toEqual({
      decision: 'pass', summary: 'Everything checks out.\ndecision: pass',
    })
    expect(nodeValue('Found a real defect.\n\ndecision: changes_requested', 'audit')).toEqual({
      decision: 'changes_requested', summary: 'Found a real defect.\n\ndecision: changes_requested',
    })
    expect(nodeValue('Cannot judge this at all.\ndecision: blocked', 'security_review')).toEqual({
      decision: 'blocked', summary: 'Cannot judge this at all.\ndecision: blocked',
    })
    // A verdict-kind node whose leader gave no verdict line is this node's own
    // fault, not a verdict on the work under review: it fails as a leader fault.
    expect(() => nodeValue('No verdict line here.', 'review')).toThrow()
    expect(() => nodeValue('No verdict line here.', 'host_verify')).toThrow()
    // A non-verdict-kind node performs new work rather than judging it, so a
    // missing verdict line simply means pass.
    expect(nodeValue('Implemented the change.', 'execute')).toEqual({
      decision: 'pass', summary: 'Implemented the change.',
    })
    expect(nodeValue('Gathered the requested evidence.', 'research')).toEqual({
      decision: 'pass', summary: 'Gathered the requested evidence.',
    })
  })
})
