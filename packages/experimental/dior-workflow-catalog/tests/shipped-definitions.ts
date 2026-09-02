/** Test-only helper: load the package's own shipped workflow/role files, no home root. */

import { fileURLToPath } from 'node:url'
import { loadWorkflowFiles, shippedRoot } from '../src/files.ts'
import type { DiorWorkflowDefinition } from '../src/types.ts'

const SHIPPED_WORKFLOWS_ROOT = fileURLToPath(new URL('../workflows/', import.meta.url))
const SHIPPED_ROLES_ROOT = fileURLToPath(new URL('../roles/', import.meta.url))

/**
 * Load every shipped built-in definition, exactly as `LocalWorkflowCatalog`
 * would with no `$DSH_HOME` overrides present.
 * @returns workflow id to assembled definition.
 */
export function shippedWorkflowDefinitions(): ReadonlyMap<string, DiorWorkflowDefinition> {
  return loadWorkflowFiles([shippedRoot(SHIPPED_WORKFLOWS_ROOT)], [shippedRoot(SHIPPED_ROLES_ROOT)])
}
