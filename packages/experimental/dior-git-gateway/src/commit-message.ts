/**
 * Lore commit-message protocol for Dior-agent auto-commits.
 *
 * A message is a Conventional-Commit subject, wrapped prose body paragraphs,
 * a `Checks run:` list, and a `Dior-Run` trailer. The gate list is built only
 * from `VerificationReceipt` values supplied with the request, so a line can
 * appear there only when something observed that gate. Text describing a check
 * is never accepted, because a commit message is read later as a record of
 * what ran.
 *
 * The `Dior-Run` trailer is the deterministic idempotency key: a recovery
 * probe searches the branch for a commit carrying this run and attempt rather
 * than re-committing blindly.
 */

import { GitGatewayInputError } from './validation.ts'
import type { GateEvidence } from './types.ts'

/** Trailer key carrying the run and attempt identity a recovery probe matches. */
export const RUN_TRAILER_KEY = 'Dior-Run'

/** Heading the gate list is printed under. */
export const CHECKS_RUN_HEADING = 'Checks run:'

/**
 * Build the deterministic idempotency trailer for one run attempt.
 * @param runId - stable run identity.
 * @param attemptId - attempt identity within that run.
 * @returns the exact trailer line a recovery probe greps for.
 */
export function runTrailer(runId: string, attemptId: string): string {
  return `${RUN_TRAILER_KEY}: ${runId}/${attemptId}`
}

/**
 * Render one Conventional-Commit subject line.
 * @param type - Conventional-Commit type.
 * @param scope - Conventional-Commit scope, or `null` when unscoped.
 * @param description - subject description text.
 * @returns the rendered subject line.
 */
export function conventionalSubject(type: string, scope: string | null, description: string): string {
  return scope === null ? `${type}: ${description}` : `${type}(${scope}): ${description}`
}

/**
 * Render the `Checks run:` list from receipts alone.
 *
 * Each line prints the gate name and the verdict its receipt observed. A gate
 * without a receipt cannot reach this function: the request type pairs the two,
 * and validation rejects a gate whose receipt is missing.
 *
 * @param gates - gate results each backed by its own receipt.
 * @returns one line per gate, in request order.
 */
export function renderChecksRun(gates: readonly GateEvidence[]): readonly string[] {
  return gates.map(gate => `- ${gate.name}: ${gate.receipt.outcome.passed ? 'passed' : 'failed'}`)
}

/**
 * Assemble one complete Lore commit message.
 *
 * @param parts - subject, prose paragraphs, receipt-backed gates, and the run trailer.
 * @param columns - column the prose paragraphs are wrapped to.
 * @returns the complete message text with a single trailing newline.
 */
export function renderCommitMessage(parts: {
  readonly subject: string
  readonly bodyParagraphs: readonly string[]
  readonly gates: readonly GateEvidence[]
  readonly trailer: string
}, columns: number): string {
  const sections: string[] = [parts.subject]
  for (const paragraph of parts.bodyParagraphs) {
    sections.push(wrapProse(paragraph, columns))
  }
  const checks = renderChecksRun(parts.gates)
  sections.push(checks.length === 0
    ? `${CHECKS_RUN_HEADING}\n- none`
    : `${CHECKS_RUN_HEADING}\n${checks.join('\n')}`)
  sections.push(parts.trailer)
  return `${sections.join('\n\n')}\n`
}

/**
 * Wrap one prose paragraph to a column without breaking a word.
 *
 * A word longer than the column keeps its own line rather than being split,
 * because a split identifier or URL is worse to read than an over-long line.
 *
 * @param text - single-paragraph prose.
 * @param columns - target wrap column.
 * @returns the paragraph with newlines inserted between words.
 */
export function wrapProse(text: string, columns: number): string {
  const words = text.split(/\s+/).filter(word => word.length > 0)
  if (words.length === 0) return ''
  const lines: string[] = []
  let current = ''
  for (const word of words) {
    if (current.length === 0) current = word
    else if (current.length + 1 + word.length <= columns) current = `${current} ${word}`
    else {
      lines.push(current)
      current = word
    }
  }
  lines.push(current)
  return lines.join('\n')
}

/**
 * Render the evidence summary appended to a pull request body.
 * @param evidence - receipts summarized for a reader of the request.
 * @returns the rendered summary section.
 */
export function renderEvidenceSummary(evidence: readonly GateEvidence[]): string {
  if (evidence.length === 0) return `${CHECKS_RUN_HEADING}\n- none`
  const lines = evidence.map(gate =>
    `- ${gate.name} (${gate.receipt.kind}): ${gate.receipt.outcome.passed ? 'passed' : 'failed'}`
    + ` at ${gate.receipt.target.head}`
    + (gate.receipt.outcome.failureCodes.length === 0 ? '' : ` [${gate.receipt.outcome.failureCodes.join(', ')}]`))
  return `${CHECKS_RUN_HEADING}\n${lines.join('\n')}`
}

/**
 * Assemble one pull request body ending in its evidence summary.
 * @param bodyParagraphs - prose paragraphs preceding the summary.
 * @param evidence - receipts summarized at the end of the body.
 * @param columns - column the prose paragraphs are wrapped to.
 * @returns the rendered body text.
 */
export function renderPullRequestBody(
  bodyParagraphs: readonly string[],
  evidence: readonly GateEvidence[],
  columns: number,
): string {
  const sections = bodyParagraphs.map(paragraph => wrapProse(paragraph, columns))
  sections.push(renderEvidenceSummary(evidence))
  return `${sections.join('\n\n')}\n`
}

/**
 * Reject a commit-message component that would break the message's line structure.
 * @param value - single-line component such as a subject or trailer input.
 * @param name - field name used in the rejection diagnostic.
 * @returns the same value once it is proven single-line.
 */
export function singleLineComponent(value: string, name: string): string {
  if (value.includes('\n') || value.includes('\r')) {
    throw new GitGatewayInputError(`${name} must be a single line`)
  }
  return value
}
