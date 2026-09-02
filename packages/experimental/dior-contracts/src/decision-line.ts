/** Shared `decision:` verdict-line vocabulary for a node leader's final text. */

/** Closed verdict a node result or a judging child's reply may state. */
export type DiorNodeDecision = 'pass' | 'changes_requested' | 'blocked'

/**
 * Matches a `decision: pass|changes_requested|blocked` line stating a
 * leader's or child's own verdict, tolerating light markdown emphasis around
 * `decision:` and the verdict word (`**decision: blocked**`, `_decision:
 * pass_`) and trailing punctuation/emphasis/whitespace after the verdict word
 * — never a partial word match (`blockedxyz`, `passing` do not match).
 */
export const DECISION_LINE = /^[*_\s]*decision:\s*[*_\s]*(pass|changes_requested|blocked)[*_.!\s]*$/iu

/**
 * Find the stated verdict in one leader's or child's reply text: the LAST
 * non-empty line first (a compliant reply ends with the verdict line, so a
 * `decision:`-shaped line earlier in the text is not it).
 * @param trimmedText - already-trimmed, non-empty reply text.
 * @returns the stated verdict, or undefined when the last line carries none.
 */
export function lastLineDecision(trimmedText: string): DiorNodeDecision | undefined {
  const lines = trimmedText.split('\n').map(line => line.trim()).filter(line => line.length > 0)
  /* v8 ignore next -- trimmedText is documented non-empty, so split always yields at least one non-empty line. */
  const lastLine = lines.at(-1) ?? ''
  return DECISION_LINE.exec(lastLine)?.[1]?.toLowerCase() as DiorNodeDecision | undefined
}
