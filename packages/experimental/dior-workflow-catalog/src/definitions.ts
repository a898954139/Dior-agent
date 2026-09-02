/**
 * Shared catalog constants: the six built-in workflow identities in their
 * stable selector order, the profile-role ids every definition draws from,
 * and the placeholder profile catalog a definition validates against
 * standalone. The definitions themselves are file-loaded — see
 * `files.ts` — rather than held here as TypeScript literals; this module
 * only carries the identities and vocabulary that files and code both need.
 */

import type { PhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import { DiorWorkflowId } from './types.ts'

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
export const CATALOG_PROFILES: { readonly [profileId: string]: PhaseProfile } = {
  [PROFILE_IDS.reasoning]: { provider: 'claude-code', model: 'catalog-default', reasoningEffort: 'high' },
  [PROFILE_IDS.critique]: { provider: 'codex', model: 'catalog-default', reasoningEffort: 'high' },
  [PROFILE_IDS.implementation]: { provider: 'codex', model: 'catalog-default', reasoningEffort: 'medium' },
  [PROFILE_IDS.host]: { provider: 'deepseek', model: 'catalog-default', reasoningEffort: 'none' },
}

/**
 * The six built-in workflow identities in their stable selector priority
 * order (AC-002). Each ships as `workflows/<id>.yml` inside this package; a
 * caller reads their definitions through the loaded catalog, not through
 * this module.
 */
export const WORKFLOW_IDS: readonly DiorWorkflowId[] =
  (['bug-fix', 'new-feature', 'behavior-change', 'refactor', 'research', 'mvp'] as const).map(DiorWorkflowId)
