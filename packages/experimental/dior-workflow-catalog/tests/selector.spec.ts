import { describe, expect, it } from 'vitest'
import { MAX_TITLE_LENGTH } from '@deepseek-ai/dsh-experimental-dior-contracts'
import { WORKFLOW_IDS } from '../src/definitions.ts'
import { shippedWorkflowDefinitions } from './shipped-definitions.ts'
import { materializeWorkflow } from '../src/materialize.ts'
import {
  DiorObjectiveError,
  FALLBACK_WORKFLOW_ID,
  MAX_OBJECTIVE_LENGTH,
  selectWorkflow,
  selectableWorkflows,
} from '../src/selector.ts'
import { DiorWorkflowId } from '../src/types.ts'

const CASES: readonly (readonly [DiorWorkflowId, string])[] = [
  [DiorWorkflowId('bug-fix'), 'The parser crashes on an empty file; fix the defect.'],
  [DiorWorkflowId('new-feature'), 'Add a command that exports the session log.'],
  [DiorWorkflowId('behavior-change'), 'Change the retry limit from three attempts to five.'],
  [DiorWorkflowId('refactor'), 'Refactor the controller into smaller modules without changing behavior.'],
  [DiorWorkflowId('research'), 'Investigate how the session log is compacted today.'],
  [DiorWorkflowId('mvp'), 'Build an MVP of the artifact browser from scratch.'],
]

const definitions = shippedWorkflowDefinitions()

describe('deterministic selection', () => {
  it.each(CASES)('selects %s for its characteristic objective', (expected, objective) => {
    const selection = selectWorkflow(objective)
    expect(selection.id).toBe(expected)
    expect(selection.ambiguous).toBe(false)
    expect(selection.reason).toContain(expected)
  })

  it.each(CASES)('returns an identical selection for %s on every call', (_expected, objective) => {
    const first = selectWorkflow(objective)
    const second = selectWorkflow(objective)
    expect(second).toEqual(first)
  })

  it('ignores case and surrounding whitespace', () => {
    expect(selectWorkflow('   REFACTOR the loader   ').id).toBe('refactor')
  })

  it('matches whole words only, so a longer word never triggers a rule', () => {
    const selection = selectWorkflow('Reformatting the addendum notes for readability')
    expect(selection.id).not.toBe('refactor')
  })

  it('matches a multi-word phrase across word boundaries', () => {
    expect(selectWorkflow('Ship a proof of concept for the queue').id).toBe('mvp')
  })

  it('prefers research over a mutation shape when an objective asks a question about a change', () => {
    expect(selectWorkflow('Explain why the retry change broke the queue').id).toBe('research')
  })

  it('prefers refactor over behavior-change when both words appear', () => {
    expect(selectWorkflow('Refactor and update the loader module').id).toBe('refactor')
  })

  it('prefers bug-fix over new-feature when a defect report also asks for the correct behavior', () => {
    expect(selectWorkflow('The export is broken; add the missing header').id).toBe('bug-fix')
  })

  it('returns an explicit bounded fallback decision for an objective matching no rule', () => {
    const selection = selectWorkflow('Tuesday')
    expect(selection.id).toBe(FALLBACK_WORKFLOW_ID)
    expect(selection.ambiguous).toBe(true)
    expect(selection.reason).toContain('matched no classification rule')
  })

  it.each([...CASES, ['fallback', 'Tuesday'] as const])('keeps the %s reason inside the GraphSpec title bound', (_id, objective) => {
    expect(selectWorkflow(objective).reason.length).toBeLessThanOrEqual(MAX_TITLE_LENGTH)
  })

  it('keeps every reachable reason inside the title bound regardless of objective length', () => {
    const longObjective = `${'wordy '.repeat(500)}refactor`
    expect(selectWorkflow(longObjective).reason.length).toBeLessThanOrEqual(MAX_TITLE_LENGTH)
    expect(selectWorkflow(longObjective).reason).toBe(selectWorkflow('refactor it').reason)
  })

  it('rejects an empty or whitespace-only objective', () => {
    expect(() => selectWorkflow('   ')).toThrow(DiorObjectiveError)
  })

  it('rejects an objective beyond the read bound rather than truncating it', () => {
    expect(() => selectWorkflow('a'.repeat(MAX_OBJECTIVE_LENGTH + 1))).toThrow(DiorObjectiveError)
  })

  it('accepts an objective at exactly the read bound', () => {
    expect(selectWorkflow(`fix ${'a'.repeat(MAX_OBJECTIVE_LENGTH - 4)}`).id).toBe('bug-fix')
  })

  it('produces a reason every workflow accepts as its GraphSpec selectionReason', () => {
    for (const [id, objective] of CASES) {
      const selection = selectWorkflow(objective)
      const definition = definitions.get(id)
      if (definition === undefined) throw new Error(`no shipped definition for "${id}"`)
      expect(materializeWorkflow(definition, selection.reason).selectionReason).toBe(selection.reason)
    }
    const fallback = selectWorkflow('Tuesday')
    const fallbackDefinition = definitions.get(fallback.id)
    if (fallbackDefinition === undefined) throw new Error(`no shipped definition for "${fallback.id}"`)
    expect(materializeWorkflow(fallbackDefinition, fallback.reason).selectionReason).toBe(fallback.reason)
  })

  it('only ever returns a catalog identity', () => {
    expect([...selectableWorkflows()]).toEqual([...WORKFLOW_IDS])
    for (const [, objective] of CASES) expect(WORKFLOW_IDS).toContain(selectWorkflow(objective).id)
  })
})
