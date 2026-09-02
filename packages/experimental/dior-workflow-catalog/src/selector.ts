/**
 * Deterministic objective classification (AC-003). The selector reads the
 * objective text only — it never calls a model, consults run state, or reads
 * the clock — so the same objective always selects the same workflow and
 * records the same reason.
 *
 * Ambiguity is an explicit outcome, not a guess. When no rule matches, the
 * selector returns the declared fallback with `ambiguous: true` and a reason
 * saying so, which is what lets the Controller and the Web UI show the user
 * that classification did not find a signal (tech-spec §1, AC-003).
 */

import { WORKFLOW_IDS } from './definitions.ts'
import { DiorWorkflowId } from './types.ts'
import type { DiorWorkflowSelection } from './types.ts'

/** Longest objective the selector reads; longer input is rejected, never truncated. */
export const MAX_OBJECTIVE_LENGTH = 4_096

/**
 * The workflow chosen when no rule matches. `new-feature` is the fallback
 * because it is the only shape whose plan is audited before any mutation: an
 * unclassified objective gets the most scrutiny before code is written, not
 * the least.
 */
export const FALLBACK_WORKFLOW_ID: DiorWorkflowId = DiorWorkflowId('new-feature')

/**
 * One classification rule. Rules are evaluated in array order and the first
 * match wins, so the order below is the priority order and is part of the
 * behavior rather than an implementation detail.
 */
interface ClassificationRule {
  readonly id: DiorWorkflowId
  /** Words whose presence selects this rule; matched on whole words only. */
  readonly keywords: readonly string[]
  /** The evidence phrase recorded in the selection reason. */
  readonly evidence: string
}

/**
 * Rules in priority order.
 *
 * `research` leads because a question about existing code must never be
 * answered by mutating it, and a question can easily also contain a word like
 * "change". `refactor` precedes `behavior-change` because "refactor" is the
 * narrower claim: it promises behavior does not move, and a request naming it
 * should get the shape that proves that. `bug-fix` precedes `new-feature`
 * because a defect report frequently also asks for the corrected behavior.
 */
const RULES: readonly ClassificationRule[] = [
  {
    id: DiorWorkflowId('research'),
    keywords: ['research', 'investigate', 'investigation', 'explain', 'understand', 'compare', 'evaluate', 'why', 'how', 'audit', 'analyze', 'analyse', 'survey'],
    evidence: 'asks a question about existing code rather than for a change',
  },
  {
    id: DiorWorkflowId('refactor'),
    keywords: ['refactor', 'restructure', 'reorganize', 'reorganise', 'rename', 'extract', 'simplify', 'tidy', 'cleanup', 'deduplicate'],
    evidence: 'asks to restructure code without changing behavior',
  },
  {
    id: DiorWorkflowId('bug-fix'),
    keywords: ['bug', 'defect', 'fix', 'broken', 'crash', 'regression', 'fails', 'failing', 'error', 'incorrect', 'wrong', 'repair'],
    evidence: 'reports a defect to reproduce and repair',
  },
  {
    id: DiorWorkflowId('mvp'),
    keywords: ['mvp', 'prototype', 'from scratch', 'greenfield', 'minimum viable', 'proof of concept', 'bootstrap', 'scaffold'],
    evidence: 'asks for a new minimum product built from nothing',
  },
  {
    id: DiorWorkflowId('behavior-change'),
    keywords: ['change', 'modify', 'update', 'adjust', 'replace', 'migrate', 'convert', 'switch'],
    evidence: 'asks to alter behavior that already exists',
  },
  {
    id: DiorWorkflowId('new-feature'),
    keywords: ['add', 'new', 'feature', 'implement', 'build', 'create', 'support', 'introduce'],
    evidence: 'asks for behavior that does not exist yet',
  },
]

/** Word characters for tokenization: letters, digits, and the intra-word hyphen. */
const NON_WORD = /[^\p{L}\p{N}-]+/u

/**
 * Reduce an objective to lower-cased whole words plus its lower-cased whole
 * text, so a rule can match either a single word or a multi-word phrase.
 * @param objective - the validated objective text.
 * @returns the word set and the normalized full text.
 */
function normalize(objective: string): { readonly words: ReadonlySet<string>; readonly text: string } {
  const text = objective.toLowerCase()
  const words = new Set(text.split(NON_WORD).filter(word => word.length > 0))
  return { words, text }
}

/**
 * Test whether one keyword appears in the objective. A single word must match a
 * whole word, so "reformat" never matches "refactor"; a multi-word phrase is
 * matched against the full text instead, since it spans word boundaries.
 * @param keyword - the rule's keyword or phrase.
 * @param normalized - the objective's word set and full text.
 * @returns true when the keyword is present.
 */
function matches(keyword: string, normalized: { readonly words: ReadonlySet<string>; readonly text: string }): boolean {
  return keyword.includes(' ') ? normalized.text.includes(keyword) : normalized.words.has(keyword)
}

/**
 * Compose the bounded reason recorded as `GraphSpec.selectionReason`. The text
 * names the workflow, the evidence, and the matched word, so a reader can
 * reconstruct the decision from the run alone.
 *
 * Every part is fixed source text — an identity, a rule's evidence phrase, and
 * one of its keywords — so the result cannot vary with the objective and stays
 * far inside `MAX_TITLE_LENGTH`. The suite asserts that bound across every rule
 * rather than truncating here, which would hide a rule whose wording outgrew
 * what a GraphSpec accepts.
 *
 * @param id - the selected workflow.
 * @param detail - the evidence phrase and matched keyword, or the ambiguity note.
 * @returns reason text within `MAX_TITLE_LENGTH`.
 */
function reasonText(id: DiorWorkflowId, detail: string): string {
  return `selected ${id}: ${detail}`
}

/** Rejected when an objective is empty, not text, or beyond the read bound. */
export class DiorObjectiveError extends Error {
  /** @param message - diagnostic naming the rejected objective property. */
  constructor(message: string) {
    super(message)
    this.name = 'DiorObjectiveError'
  }
}

/**
 * Classify one objective into a catalog workflow (AC-003).
 * @param objective - the user's objective text from `/create-task`.
 * @returns the selected workflow, its recorded reason, and whether the
 * selection fell back for want of any matching rule.
 * @throws DiorObjectiveError when the objective is empty or over its bound.
 */
export function selectWorkflow(objective: string): DiorWorkflowSelection {
  const trimmed = objective.trim()
  if (trimmed.length === 0) throw new DiorObjectiveError('objective must be non-empty text')
  if (trimmed.length > MAX_OBJECTIVE_LENGTH) throw new DiorObjectiveError('objective exceeds its length bound')

  const normalized = normalize(trimmed)
  for (const rule of RULES) {
    const matched = rule.keywords.find(keyword => matches(keyword, normalized))
    if (matched !== undefined) {
      return { id: rule.id, reason: reasonText(rule.id, `objective ${rule.evidence} ("${matched}")`), ambiguous: false }
    }
  }
  return {
    id: FALLBACK_WORKFLOW_ID,
    reason: reasonText(FALLBACK_WORKFLOW_ID, 'objective matched no classification rule; fell back to the plan-audited shape'),
    ambiguous: true,
  }
}

/**
 * List every workflow the selector can return.
 * @returns the catalog identities in their stable order.
 */
export function selectableWorkflows(): readonly DiorWorkflowId[] {
  return WORKFLOW_IDS
}
