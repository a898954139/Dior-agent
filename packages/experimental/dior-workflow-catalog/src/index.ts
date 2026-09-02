/**
 * Dior-agent workflow catalog: the abstract `ctx.diorWorkflowCatalog` seam and
 * its local pure-data provider. The catalog answers three questions — which
 * workflows exist, which one an objective selects, and what validated GraphSpec
 * a choice produces — and owns no run, attempt, or worktree state, so the same
 * instance serves every concurrent run (AC-002, AC-003, AC-004).
 *
 * @module @deepseek-ai/dsh-experimental-dior-workflow-catalog
 */

import { fileURLToPath } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { GraphSpec, PhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import { WORKFLOW_IDS } from './definitions.ts'
import { composeCustomWorkflow } from './composer.ts'
import { homeRoot, loadWorkflowFiles, shippedRoot } from './files.ts'
import { materializeWorkflow } from './materialize.ts'
import { selectWorkflow } from './selector.ts'
import { DiorWorkflowId } from './types.ts'
import type { DiorCompositionRequest, DiorWorkflowDefinition, DiorWorkflowSelection } from './types.ts'

export { CUSTOM_WORKFLOW_ID, PROFILE_IDS, WORKFLOW_IDS } from './definitions.ts'
export { MAX_COMPOSED_NODES, composeCustomWorkflow } from './composer.ts'
export { DiorWorkflowCatalogError } from './files.ts'
export { materializeWorkflow } from './materialize.ts'
export { DiorObjectiveError, FALLBACK_WORKFLOW_ID, MAX_OBJECTIVE_LENGTH, selectWorkflow, selectableWorkflows } from './selector.ts'
export { DiorWorkflowId } from './types.ts'
export type {
  DiorCompositionNode,
  DiorCompositionRequest,
  DiorMaterializedWorkflow,
  DiorWorkflowDefinition,
  DiorWorkflowSelection,
} from './types.ts'

/** The package's own shipped `workflows/` and `roles/` directories, resolved relative to this module. */
const SHIPPED_WORKFLOWS_ROOT = fileURLToPath(new URL('../workflows/', import.meta.url))
const SHIPPED_ROLES_ROOT = fileURLToPath(new URL('../roles/', import.meta.url))

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The Dior-agent workflow catalog mounted by this package. */
    diorWorkflowCatalog: WorkflowCatalog
  }
}

/**
 * Abstract workflow-catalog seam. A provider answers from whatever definition
 * source it owns; the local provider below answers from this package's own
 * pure data. Every method is synchronous and side-effect free, because a
 * catalog answer never touches a repository, a session, or a model.
 */
export abstract class WorkflowCatalog extends Service {
  constructor(ctx: Context) {
    super(ctx, 'diorWorkflowCatalog')
  }

  /**
   * List every workflow identity this catalog can select or materialize.
   * @returns the identities in a stable order.
   */
  abstract list(): readonly DiorWorkflowId[]

  /**
   * Read one definition's pure data, for a UI that renders the shape before a
   * run exists.
   * @param id - a catalog workflow identity.
   * @returns the definition's revision, summary, profiles, and nodes.
   */
  abstract definition(id: DiorWorkflowId): DiorWorkflowDefinition

  /**
   * Classify one objective deterministically (AC-003).
   * @param objective - the objective text supplied to `/create-task`.
   * @returns the selected workflow, the reason recorded on the run, and
   * whether the selection fell back for want of a matching rule.
   * @throws DiorObjectiveError when the objective is empty or over its bound.
   */
  abstract select(objective: string): DiorWorkflowSelection

  /**
   * Build the validated GraphSpec for one workflow.
   * @param id - the catalog workflow to materialize.
   * @param selectionReason - bounded text recording why this workflow was chosen.
   * @param profiles - optional profile catalog binding role names to providers.
   * @returns a GraphSpec that has passed every contract validator.
   * @throws DiorContractError when the resulting spec fails a validator.
   */
  abstract materialize(
    id: DiorWorkflowId,
    selectionReason: string,
    profiles?: { readonly [profileId: string]: PhaseProfile },
  ): GraphSpec

  /**
   * Complete a caller's bounded contribution into a validated `custom`
   * GraphSpec. The mandatory review, security-review, and Host-verification
   * nodes are appended by the catalog and cannot be supplied, replaced, or
   * omitted by the caller.
   * @param request - contributed profiles, work nodes, and selection reason.
   * @returns a GraphSpec that has passed every contract validator.
   * @throws DiorContractError when the contribution is not composable or the
   * completed graph violates a GraphSpec policy.
   */
  abstract compose(request: DiorCompositionRequest): GraphSpec
}

/**
 * The catalog's definitions, loaded once from workflow and role files:
 * `$DSH_HOME/dior/{workflows,roles}` first, then this package's own shipped
 * `workflows/`/`roles/` directories, home-first-wins by file stem — the
 * reverse of `dsh-agent-presets`' shipped-first order, because a person's own
 * workflow or role should take effect over the built-in one it replaces.
 * Loaded synchronously at construction so every method stays synchronous
 * afterward; a malformed file fails loud at load, naming the file, rather
 * than surfacing later as a confusing "unknown workflow".
 */
export class LocalWorkflowCatalog extends WorkflowCatalog {
  /** Every loaded definition, keyed by workflow id; built-ins plus any home-only workflow. */
  private readonly definitions: ReadonlyMap<string, DiorWorkflowDefinition>

  /** @param ctx - the Cordis context this catalog is mounted under. */
  constructor(ctx: Context) {
    super(ctx)
    this.definitions = loadWorkflowFiles(
      [homeRoot(dshHomePath('dior', 'workflows')), shippedRoot(SHIPPED_WORKFLOWS_ROOT)],
      [homeRoot(dshHomePath('dior', 'roles')), shippedRoot(SHIPPED_ROLES_ROOT)],
    )
  }

  /**
   * List every workflow identity this catalog can select or materialize.
   * @returns the six built-in identities in their selector order, followed by
   * any home-only workflow, sorted by id.
   */
  list(): readonly DiorWorkflowId[] {
    const builtins = WORKFLOW_IDS.filter(id => this.definitions.has(id))
    const homeOnly = [...this.definitions.keys()]
      .filter(id => !(WORKFLOW_IDS as readonly string[]).includes(id))
      .sort()
      .map(DiorWorkflowId)
    return [...builtins, ...homeOnly]
  }

  /**
   * Read one definition's pure data.
   * @param id - a catalog workflow identity.
   * @returns the definition's revision, summary, profiles, and nodes.
   * @throws when no loaded definition carries this id.
   */
  definition(id: DiorWorkflowId): DiorWorkflowDefinition {
    const found = this.definitions.get(id)
    if (found === undefined) throw new Error(`unknown Dior workflow "${id}"`)
    return found
  }

  /**
   * Classify one objective deterministically. Only the six built-in
   * workflows are selectable; a home-only workflow is reachable through
   * `--workflow <name>` instead (AC-003 covers built-ins only).
   * @param objective - the objective text supplied to `/create-task`.
   * @returns the selected workflow and its recorded reason.
   */
  select(objective: string): DiorWorkflowSelection {
    return selectWorkflow(objective)
  }

  /**
   * Build the validated GraphSpec for one workflow.
   * @param id - the catalog workflow to materialize.
   * @param selectionReason - bounded text recording why this workflow was chosen.
   * @param profiles - optional profile catalog binding role names to providers.
   * @returns a GraphSpec that has passed every contract validator.
   * @throws when no loaded definition carries this id.
   */
  materialize(
    id: DiorWorkflowId,
    selectionReason: string,
    profiles?: { readonly [profileId: string]: PhaseProfile },
  ): GraphSpec {
    return materializeWorkflow(this.definition(id), selectionReason, profiles)
  }

  /**
   * Complete a caller's contribution into a validated `custom` GraphSpec.
   * @param request - contributed profiles, work nodes, and selection reason.
   * @returns a GraphSpec that has passed every contract validator.
   */
  compose(request: DiorCompositionRequest): GraphSpec {
    return composeCustomWorkflow(request)
  }
}

/** Default Loader target: the local pure-data catalog. */
export default LocalWorkflowCatalog
