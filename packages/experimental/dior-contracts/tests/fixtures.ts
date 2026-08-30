/** Shared valid-input builders for the Dior contract validator suites. */

/** One JSON-shaped GraphSpec node before validation. */
export interface NodeInput {
  id: string
  kind: string
  dependsOn: string[]
  profileId: string
  mutating: boolean
  conditional: boolean
  title: string
  instructions: string
}

/**
 * Build one valid node input, overriding any field.
 * @param overrides - fields replacing the accepted defaults.
 * @returns a node input record.
 */
export function nodeInput(overrides: Partial<NodeInput> = {}): NodeInput {
  return {
    id: 'plan',
    kind: 'plan',
    dependsOn: [],
    profileId: 'default',
    mutating: false,
    conditional: false,
    title: 'Plan the change',
    instructions: 'Describe the change.',
    ...overrides,
  }
}

/** A valid profile catalog with one `default` entry. */
export function profilesInput(): Record<string, unknown> {
  return { default: { provider: 'claude-code', model: 'opus', reasoningEffort: 'high' } }
}

/**
 * Build a valid GraphSpec input whose single mutating node is reviewed.
 * @param overrides - top-level fields replacing the accepted defaults.
 * @returns a GraphSpec input record.
 */
export function graphSpecInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    workflowDefinitionId: 'bug-fix',
    selectionReason: 'objective names a defect',
    profiles: profilesInput(),
    nodes: [
      nodeInput({ id: 'execute', kind: 'execute', mutating: true, title: 'Apply the fix', instructions: 'Edit the code.' }),
      nodeInput({ id: 'review', kind: 'review', dependsOn: ['execute'], title: 'Review the fix', instructions: 'Read the diff.' }),
    ],
    ...overrides,
  }
}

/** A 64-character lower-case hex SHA-256 digest. */
export const VALID_DIGEST = 'a'.repeat(64)

/**
 * Build a valid artifact-receipt input.
 * @param overrides - fields replacing the accepted defaults.
 * @returns an artifact-receipt input record.
 */
export function artifactReceiptInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    producerNodeId: 'execute',
    producerAttemptId: 'attempt-1',
    inputLineage: ['plan'],
    relativePath: 'src/index.ts',
    size: 1_024,
    sha256: VALID_DIGEST,
    ...overrides,
  }
}

/**
 * Build a valid verification-receipt input.
 * @param overrides - fields replacing the accepted defaults.
 * @returns a verification-receipt input record.
 */
export function verificationReceiptInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'test',
    target: {
      worktreePath: '/tmp/worktree',
      repoIdentity: 'git@example.com:owner/repo.git',
      branch: 'task/fix',
      head: 'f'.repeat(40),
    },
    outcome: { passed: true, failureCodes: [] },
    producingAttemptId: 'attempt-1',
    timestamp: '2026-08-30T00:00:00.000Z',
    ...overrides,
  }
}

/**
 * Build a valid attempt input.
 * @param overrides - fields replacing the accepted defaults.
 * @returns an attempt input record.
 */
export function attemptInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'attempt-1',
    nodeId: 'execute',
    ordinal: 1,
    supersedes: null,
    status: 'running',
    rejectionFeedback: null,
    ...overrides,
  }
}

/**
 * Build a valid recovery-intent input.
 * @param overrides - fields replacing the accepted defaults.
 * @returns a recovery-intent input record.
 */
export function recoveryIntentInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'git_commit',
    idempotencyKey: 'execute:attempt-1:git_commit',
    nodeId: 'execute',
    attemptId: 'attempt-1',
    ...overrides,
  }
}
