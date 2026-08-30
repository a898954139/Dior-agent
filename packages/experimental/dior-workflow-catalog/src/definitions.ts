/**
 * The six reusable workflow definitions (AC-002). Each owns the graph shape its
 * work actually has: `research` never mutates and therefore carries no review
 * chain, `bug-fix` reproduces before it repairs, `mvp` fans out parallel
 * build branches, and `refactor` pins behavior before touching it.
 *
 * Every definition with a mutating node ships three things the policy
 * validators check: an unconditional `review` node downstream of the mutation,
 * a `conditional: true` `security_review` node that the git gateway's triggers
 * decide at run time (tech-spec §2h), and a `host_verify` node that reads the
 * result independently. Node ids are stable identities: the Controller routes a
 * rejection to a producing node by id, and the Web UI keys its trace on them.
 */

import { DiorNodeId } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { GraphSpecNode, PhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import type { DiorWorkflowDefinition, DiorWorkflowId } from './types.ts'

/** Identity of a composed definition, which never collides with a catalog identity. */
export const CUSTOM_WORKFLOW_ID = 'custom'

/**
 * Profile ids every definition draws from. A definition names the role it
 * needs; the deployment binds the role to a provider and model in its profile
 * catalog, so no provider or model choice is written into catalog data.
 */
export const PROFILE_IDS = {
  /** Planning, synthesis, and research reading. */
  reasoning: 'reasoning',
  /** Independent critique: audit, review, and security review. */
  critique: 'critique',
  /** Code-mutating work. */
  implementation: 'implementation',
  /** Deterministic Host verification; no model judgment. */
  host: 'host',
} as const

/** Placeholder profiles a definition ships so it validates standalone. */
const CATALOG_PROFILES: { readonly [profileId: string]: PhaseProfile } = {
  [PROFILE_IDS.reasoning]: { provider: 'claude-code', model: 'catalog-default', reasoningEffort: 'high' },
  [PROFILE_IDS.critique]: { provider: 'codex', model: 'catalog-default', reasoningEffort: 'high' },
  [PROFILE_IDS.implementation]: { provider: 'codex', model: 'catalog-default', reasoningEffort: 'medium' },
  [PROFILE_IDS.host]: { provider: 'deepseek', model: 'catalog-default', reasoningEffort: 'none' },
}

/** Fields a definition supplies for one node; the rest are derived per kind. */
interface NodeSeed {
  readonly id: string
  readonly kind: GraphSpecNode['kind']
  readonly dependsOn: readonly string[]
  readonly profileId: string
  readonly mutating?: boolean
  readonly conditional?: boolean
  readonly title: string
  readonly instructions: string
}

/**
 * Build one node, defaulting the two policy flags to their safe values.
 * @param seed - the node's declared fields.
 * @returns a complete {@link GraphSpecNode}.
 */
function node(seed: NodeSeed): GraphSpecNode {
  return {
    id: DiorNodeId(seed.id),
    kind: seed.kind,
    dependsOn: seed.dependsOn.map(DiorNodeId),
    profileId: seed.profileId,
    mutating: seed.mutating ?? false,
    conditional: seed.conditional ?? false,
    title: seed.title,
    instructions: seed.instructions,
  }
}

/**
 * Build the closing verification chain every mutating definition shares: a
 * conditional security review whose trigger the git gateway evaluates, and an
 * unconditional Host verification. Both hang off the same single review node,
 * which keeps each one's nearest mutating ancestor unique.
 * @param reviewId - the unconditional review node both nodes depend on.
 * @returns the security-review and Host-verification nodes.
 */
function verificationChain(reviewId: string): readonly GraphSpecNode[] {
  return [
    node({
      id: 'security-review',
      kind: 'security_review',
      dependsOn: [reviewId],
      profileId: PROFILE_IDS.critique,
      conditional: true,
      title: 'Security review',
      instructions: 'Runs only when a security trigger fires on the changed paths or diff. Report each finding with the file and line it appears on, and reject the change if any finding is unresolved.',
    }),
    node({
      id: 'host-verify',
      kind: 'host_verify',
      dependsOn: [reviewId],
      profileId: PROFILE_IDS.host,
      title: 'Host verification',
      instructions: 'Verify repository identity, branch, HEAD, worktree cleanliness, unexpected paths, and the declared artifact manifest against the Host. Report the observed facts; never accept a claim from the node that produced the change.',
    }),
  ]
}

/**
 * `bug-fix` — reproduce before repairing. The reproduction is itself a mutation
 * (it writes a failing test), so it carries its own review before the repair
 * builds on it. Two sequential mutations give each review one nearest mutating
 * ancestor, which is what makes rejection routing unambiguous.
 */
const BUG_FIX: DiorWorkflowDefinition = {
  id: 'bug-fix',
  revision: 1,
  summary: 'Reproduce a defect as a failing test, repair it, and prove the repair against the Host.',
  profiles: CATALOG_PROFILES,
  nodes: [
    node({
      id: 'diagnose',
      kind: 'plan',
      dependsOn: [],
      profileId: PROFILE_IDS.reasoning,
      title: 'Diagnose the defect',
      instructions: 'Locate the defect and state its root cause with the file and line evidence that supports it. Name the observable wrong behavior and the behavior that should replace it. Propose no repair yet.',
    }),
    node({
      id: 'reproduce',
      kind: 'execute',
      dependsOn: ['diagnose'],
      profileId: PROFILE_IDS.implementation,
      mutating: true,
      title: 'Write a failing regression test',
      instructions: 'Add a test that fails for exactly the diagnosed cause and passes once it is repaired. Change no production code in this node. Report the failing test output verbatim.',
    }),
    node({
      id: 'reproduction-review',
      kind: 'review',
      dependsOn: ['reproduce'],
      profileId: PROFILE_IDS.critique,
      title: 'Review the reproduction',
      instructions: 'Confirm the new test fails for the diagnosed cause rather than an unrelated one, and that it would pass under a correct repair. Reject a test that passes already or that asserts an incidental detail.',
    }),
    node({
      id: 'repair',
      kind: 'execute',
      dependsOn: ['reproduction-review'],
      profileId: PROFILE_IDS.implementation,
      mutating: true,
      title: 'Repair the defect',
      instructions: 'Change production code until the regression test passes and no existing test regresses. Touch only what the diagnosed cause requires. Report the full test result.',
    }),
    node({
      id: 'repair-review',
      kind: 'review',
      dependsOn: ['repair'],
      profileId: PROFILE_IDS.critique,
      title: 'Review the repair',
      instructions: 'Read the diff against the diagnosed root cause. Reject a repair that suppresses the symptom, weakens the test, or changes behavior the defect report did not name.',
    }),
    ...verificationChain('repair-review'),
  ],
}

/**
 * `new-feature` — plan, audit the plan, build, review. The audit precedes any
 * mutation, so a wrong plan is caught before code is written rather than after.
 */
const NEW_FEATURE: DiorWorkflowDefinition = {
  id: 'new-feature',
  revision: 1,
  summary: 'Plan new behavior, audit the plan before writing code, build it, and review the result.',
  profiles: CATALOG_PROFILES,
  nodes: [
    node({
      id: 'plan',
      kind: 'plan',
      dependsOn: [],
      profileId: PROFILE_IDS.reasoning,
      title: 'Plan the feature',
      instructions: 'State what the feature must do, which files carry it, and how it will be tested. Name the acceptance checks a reviewer will run. Write no code.',
    }),
    node({
      id: 'plan-audit',
      kind: 'audit',
      dependsOn: ['plan'],
      profileId: PROFILE_IDS.critique,
      title: 'Audit the plan',
      instructions: 'Challenge the plan on scope, missing cases, and test adequacy. Reject a plan whose acceptance checks would pass on a broken implementation.',
    }),
    node({
      id: 'build',
      kind: 'execute',
      dependsOn: ['plan-audit'],
      profileId: PROFILE_IDS.implementation,
      mutating: true,
      title: 'Build the feature',
      instructions: 'Implement the audited plan with its tests. Change nothing the plan did not call for. Report the full test result.',
    }),
    node({
      id: 'build-review',
      kind: 'review',
      dependsOn: ['build'],
      profileId: PROFILE_IDS.critique,
      title: 'Review the implementation',
      instructions: 'Read the diff against the audited plan. Reject unrequested scope, an untested path the plan promised, or a test that cannot fail.',
    }),
    ...verificationChain('build-review'),
  ],
}

/**
 * `behavior-change` — the existing behavior is captured before it is replaced,
 * so the change is provably intentional rather than incidental. The capture is
 * read-only, which keeps the graph to one mutation.
 */
const BEHAVIOR_CHANGE: DiorWorkflowDefinition = {
  id: 'behavior-change',
  revision: 1,
  summary: 'Record the behavior that exists, change it deliberately, and prove only the intended behavior moved.',
  profiles: CATALOG_PROFILES,
  nodes: [
    node({
      id: 'capture-current',
      kind: 'research',
      dependsOn: [],
      profileId: PROFILE_IDS.reasoning,
      title: 'Record the current behavior',
      instructions: 'Describe what the code does today with the file and line evidence, and list every test that pins it. Read only; change nothing.',
    }),
    node({
      id: 'plan-change',
      kind: 'plan',
      dependsOn: ['capture-current'],
      profileId: PROFILE_IDS.reasoning,
      title: 'Plan the behavior change',
      instructions: 'State the exact behavior difference and which recorded tests must change with it. Name every caller the difference reaches.',
    }),
    node({
      id: 'change-audit',
      kind: 'audit',
      dependsOn: ['plan-change'],
      profileId: PROFILE_IDS.critique,
      title: 'Audit the intended difference',
      instructions: 'Confirm the planned difference is the one requested and no wider. Reject a plan that leaves a named caller unaddressed or rewrites a test without saying why the old behavior is obsolete.',
    }),
    node({
      id: 'apply-change',
      kind: 'execute',
      dependsOn: ['change-audit'],
      profileId: PROFILE_IDS.implementation,
      mutating: true,
      title: 'Apply the behavior change',
      instructions: 'Update the tests to the new behavior first, then the implementation. Report which recorded tests changed and why each old expectation is obsolete.',
    }),
    node({
      id: 'change-review',
      kind: 'review',
      dependsOn: ['apply-change'],
      profileId: PROFILE_IDS.critique,
      title: 'Review the behavior change',
      instructions: 'Compare the diff against the recorded current behavior. Reject any behavior difference the plan did not name, and any test relaxed rather than retargeted.',
    }),
    ...verificationChain('change-review'),
  ],
}

/**
 * `refactor` — behavior must not move, so the graph pins it first and the
 * review's whole job is proving nothing changed. There is no planning audit:
 * the acceptance condition is fixed by definition and needs no negotiation.
 */
const REFACTOR: DiorWorkflowDefinition = {
  id: 'refactor',
  revision: 1,
  summary: 'Pin existing behavior with tests, restructure the code, and prove the behavior did not move.',
  profiles: CATALOG_PROFILES,
  nodes: [
    node({
      id: 'survey',
      kind: 'research',
      dependsOn: [],
      profileId: PROFILE_IDS.reasoning,
      title: 'Survey the code to restructure',
      instructions: 'Map the code in scope, its callers, and the tests that currently cover it. Name every behavior a caller depends on. Read only.',
    }),
    node({
      id: 'pin-behavior',
      kind: 'execute',
      dependsOn: ['survey'],
      profileId: PROFILE_IDS.implementation,
      mutating: true,
      title: 'Pin the current behavior',
      instructions: 'Add characterization tests for every surveyed behavior that lacks one. Restructure nothing in this node. Report the passing test output.',
    }),
    node({
      id: 'pin-review',
      kind: 'review',
      dependsOn: ['pin-behavior'],
      profileId: PROFILE_IDS.critique,
      title: 'Review the behavior pins',
      instructions: 'Confirm the new tests would fail if the surveyed behavior moved. Reject a test that passes regardless of the implementation.',
    }),
    node({
      id: 'restructure',
      kind: 'execute',
      dependsOn: ['pin-review'],
      profileId: PROFILE_IDS.implementation,
      mutating: true,
      title: 'Restructure the code',
      instructions: 'Change structure only. Every pinned test must pass unchanged; if one needs editing, stop and report it as a behavior change rather than editing it.',
    }),
    node({
      id: 'restructure-review',
      kind: 'review',
      dependsOn: ['restructure'],
      profileId: PROFILE_IDS.critique,
      title: 'Review the restructuring',
      instructions: 'Read the diff for any behavior difference. Reject an edited pinned test, a changed public signature the survey did not list, or a functional change carried along with the restructuring.',
    }),
    ...verificationChain('restructure-review'),
  ],
}

/**
 * `research` — read-only by construction. It has no `execute` node and no
 * review chain, because there is no mutation to review; its parallel
 * investigation branches converge on one synthesis. Nothing here can reach the
 * git gateway, so no security trigger surface exists.
 */
const RESEARCH: DiorWorkflowDefinition = {
  id: 'research',
  revision: 1,
  summary: 'Investigate a question from several angles in parallel and synthesize one answer. Changes no code.',
  profiles: CATALOG_PROFILES,
  nodes: [
    node({
      id: 'frame-question',
      kind: 'plan',
      dependsOn: [],
      profileId: PROFILE_IDS.reasoning,
      title: 'Frame the question',
      instructions: 'State the question precisely, name what an answer must contain, and split it into the independent lines of investigation below. Read only.',
    }),
    node({
      id: 'investigate-code',
      kind: 'research',
      dependsOn: ['frame-question'],
      profileId: PROFILE_IDS.reasoning,
      title: 'Investigate the code',
      instructions: 'Answer the framed question from the code itself, citing file and line for every claim. Read only.',
    }),
    node({
      id: 'investigate-history',
      kind: 'research',
      dependsOn: ['frame-question'],
      profileId: PROFILE_IDS.reasoning,
      title: 'Investigate the history and docs',
      instructions: 'Answer the framed question from commit history, notes, and documentation, citing each source. Read only.',
    }),
    node({
      id: 'synthesize',
      kind: 'synthesis',
      dependsOn: ['investigate-code', 'investigate-history'],
      profileId: PROFILE_IDS.reasoning,
      title: 'Synthesize the answer',
      instructions: 'Reconcile both investigations into one answer. State every disagreement between them explicitly and what evidence would settle it. Recommend no code change.',
    }),
  ],
}

/**
 * `mvp` — two build branches run in parallel from one audited plan. Each branch
 * gets its own review, so each review's nearest mutating ancestor is its own
 * branch and rejection routing stays unique; the integration node then depends
 * on both reviews and carries the final review of the joined result.
 */
const MVP: DiorWorkflowDefinition = {
  id: 'mvp',
  revision: 1,
  summary: 'Build a minimum product from a specification along parallel branches, then integrate and verify the whole.',
  profiles: CATALOG_PROFILES,
  nodes: [
    node({
      id: 'scope',
      kind: 'plan',
      dependsOn: [],
      profileId: PROFILE_IDS.reasoning,
      title: 'Scope the minimum product',
      instructions: 'Reduce the objective to the smallest product that demonstrates it. Split the build into the two independent branches below and state what each owns and how they meet.',
    }),
    node({
      id: 'scope-audit',
      kind: 'audit',
      dependsOn: ['scope'],
      profileId: PROFILE_IDS.critique,
      title: 'Audit the scope',
      instructions: 'Reject anything not required to demonstrate the objective, and any split whose two branches would conflict at the interface where they meet.',
    }),
    node({
      id: 'build-core',
      kind: 'execute',
      dependsOn: ['scope-audit'],
      profileId: PROFILE_IDS.implementation,
      mutating: true,
      title: 'Build the core',
      instructions: 'Implement the core branch and its tests. Stay inside the interface the audited scope assigned to this branch.',
    }),
    node({
      id: 'build-surface',
      kind: 'execute',
      dependsOn: ['scope-audit'],
      profileId: PROFILE_IDS.implementation,
      mutating: true,
      title: 'Build the surface',
      instructions: 'Implement the surface branch and its tests against the agreed interface. Do not reach into the core branch implementation.',
    }),
    node({
      id: 'core-review',
      kind: 'review',
      dependsOn: ['build-core'],
      profileId: PROFILE_IDS.critique,
      title: 'Review the core',
      instructions: 'Read the core diff against the audited scope. Reject scope beyond the branch, an unhonored interface, or an untested path.',
    }),
    node({
      id: 'surface-review',
      kind: 'review',
      dependsOn: ['build-surface'],
      profileId: PROFILE_IDS.critique,
      title: 'Review the surface',
      instructions: 'Read the surface diff against the audited scope. Reject scope beyond the branch, an unhonored interface, or an untested path.',
    }),
    node({
      id: 'integrate',
      kind: 'execute',
      dependsOn: ['core-review', 'surface-review'],
      profileId: PROFILE_IDS.implementation,
      mutating: true,
      title: 'Integrate the branches',
      instructions: 'Join both branches at the agreed interface and make the end-to-end path work. Report the full test result for the joined product.',
    }),
    node({
      id: 'integration-review',
      kind: 'review',
      dependsOn: ['integrate'],
      profileId: PROFILE_IDS.critique,
      title: 'Review the integration',
      instructions: 'Exercise the joined product against the audited scope. Reject a product that only works in pieces, and any branch behavior the integration silently altered.',
    }),
    ...verificationChain('integration-review'),
  ],
}

/** The six catalog definitions, keyed by identity and frozen against mutation. */
const DEFINITIONS: { readonly [id in DiorWorkflowId]: DiorWorkflowDefinition } = {
  'bug-fix': BUG_FIX,
  'new-feature': NEW_FEATURE,
  'behavior-change': BEHAVIOR_CHANGE,
  refactor: REFACTOR,
  research: RESEARCH,
  mvp: MVP,
}

/** Every catalog identity in a stable order, so listings never depend on key order. */
export const WORKFLOW_IDS: readonly DiorWorkflowId[] = ['bug-fix', 'new-feature', 'behavior-change', 'refactor', 'research', 'mvp']

/**
 * Look up one catalog definition.
 * @param id - a catalog workflow identity.
 * @returns the definition's pure data.
 */
export function definitionFor(id: DiorWorkflowId): DiorWorkflowDefinition {
  return DEFINITIONS[id]
}
