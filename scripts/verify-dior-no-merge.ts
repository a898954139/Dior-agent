/**
 * Reject merge, deploy, and branch-destroying Git operations in Dior product code,
 * and reject retired product copy.
 *
 * Dior-agent orchestrates worktrees read-only: it never integrates branches and
 * never publishes. The forbidden operations are therefore absent from the
 * product tree rather than guarded at runtime, so this scan is the enforcement.
 *
 * Operation patterns (matched as invocations, never as prose):
 * - `git merge` / `gh pr merge`, as adjacent argv string literals
 *   (`['gh', 'pr', 'merge']`) or as a command string (`git merge …`).
 *   A word such as "merged view" or `const merged = { … }` never matches,
 *   because a match requires the executable or subcommand context.
 * - `git branch -d` / `-D`, which delete a branch. Bare `['branch', …]` stays
 *   legal: `git branch --show-current` is a read.
 * - `git push --force` / `--force-with-lease`.
 * - A `deploy` command: `gh …  deploy`, `npm/pnpm/yarn run deploy`, or a
 *   `deploy`/`deployment` argv literal. `deployment config` in prose and a
 *   `deploymentLimits` identifier never match, because a match requires the
 *   literal or run-script context.
 *
 * Copy patterns (matched anywhere in the tree, READMEs and locale files
 * included, because product copy ships in all three):
 * - `/dev` as a command name — the Dior command is `/create-task`.
 *   `/dev/null` and `/development` are excluded by the trailing-boundary rule.
 * - `jarvis-orchestration`, a retired name.
 *
 * Test files are excluded: their fixtures name the forbidden operations
 * deliberately so the product's own validation can reject them.
 */

import { globSync, readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Dior product package directories under `packages/experimental`. */
const DIOR_PACKAGE_GLOBS = [
  'packages/experimental/dior-*/**/*.{ts,tsx,js,mjs,cjs,md,yml,yaml,json}',
  'packages/experimental/command-dior-agent/**/*.{ts,tsx,js,mjs,cjs,md,yml,yaml,json}',
  'packages/experimental/client-ui-dior-agent/**/*.{ts,tsx,js,mjs,cjs,md,yml,yaml,json}',
]

/**
 * Build outputs, dependencies, and tests are not product source. Test fixtures
 * name forbidden operations on purpose to prove the product rejects them.
 */
const EXCLUDES = [
  '**/node_modules/**',
  '**/lib/**',
  '**/dist/**',
  '**/coverage/**',
  '**/tests/**',
  '**/*.spec.ts',
  '**/*.test.ts',
]

/** Discovery must never silently narrow to nothing after a rename. */
const MINIMUM_DIOR_SOURCES = 20

/** One forbidden pattern and the rule it enforces. */
interface ForbiddenPattern {
  /** Rule name printed with every hit. */
  readonly rule: string
  /** Line-level matcher; global so every hit on one line is reported. */
  readonly pattern: RegExp
}

/** An executable position: start of a command string, or an argv string literal. */
const GIT = String.raw`(?:^|[\s'"\`(\[;&|])(?:[\w./\\-]*\bgit)`
const GH = String.raw`(?:^|[\s'"\`(\[;&|])(?:[\w./\\-]*\bgh)`

/**
 * Adjacent argv string literals, e.g. `'gh', 'pr', 'merge'`.
 * @param words - literal argv values in order.
 * @returns source fragment matching that argv sequence.
 */
function argvLiterals(...words: readonly string[]): string {
  return words.map(word => String.raw`(['"\`])${word}\1`).join(String.raw`\s*,\s*`)
}

const FORBIDDEN_OPERATIONS: readonly ForbiddenPattern[] = [
  {
    rule: 'git merge',
    pattern: new RegExp(
      [
        String.raw`${GIT}(?:\s+-[^\s'"\`]+)*\s+merge\b`,
        argvLiterals('git', 'merge'),
        argvLiterals('merge'),
      ].join('|'),
      'g',
    ),
  },
  {
    rule: 'gh pr merge',
    pattern: new RegExp(
      [
        String.raw`${GH}\s+pr\s+merge\b`,
        argvLiterals('gh', 'pr', 'merge'),
        argvLiterals('pr', 'merge'),
      ].join('|'),
      'g',
    ),
  },
  {
    rule: 'git branch delete',
    pattern: new RegExp(
      [
        String.raw`${GIT}(?:\s+-[^\s'"\`]+)*\s+branch\s+(?:[^\s'"\`]+\s+)*-[dD]\b`,
        String.raw`${argvLiterals('branch')}\s*,\s*(['"\`])-[dD]\1`,
      ].join('|'),
      'g',
    ),
  },
  {
    rule: 'git push --force',
    pattern: new RegExp(
      [
        String.raw`${GIT}(?:\s+-[^\s'"\`]+)*\s+push\s+(?:[^\s'"\`]+\s+)*--force(?:-with-lease)?\b`,
        String.raw`${argvLiterals('push')}[\s\S]{0,80}?(['"\`])--force(?:-with-lease)?\1`,
      ].join('|'),
      'g',
    ),
  },
  {
    rule: 'deploy operation',
    pattern: new RegExp(
      [
        String.raw`${GH}\s+(?:[a-z-]+\s+)*deploy\b`,
        String.raw`\b(?:npm|pnpm|yarn)\s+(?:run\s+)?deploy\b`,
        argvLiterals('deploy'),
        argvLiterals('deployment'),
      ].join('|'),
      'g',
    ),
  },
]

const FORBIDDEN_COPY: readonly ForbiddenPattern[] = [
  // `/dev` as a whole command token; `/dev/null` and `/development` keep their meaning.
  { rule: 'retired `/dev` command name', pattern: /(?<![\w/-])\/dev(?![\w/-])/g },
  { rule: 'retired `jarvis-orchestration` name', pattern: /jarvis-orchestration/gi },
]

/** One forbidden occurrence in the Dior product tree. */
export interface NoMergeViolation {
  /** Repository-relative source path. */
  readonly file: string
  /** One-based source line. */
  readonly line: number
  /** Rule the occurrence violates. */
  readonly rule: string
  /** Trimmed source line for the diagnostic. */
  readonly text: string
}

/** Convert a host path from glob output to the repository's slash form. */
function repositoryPath(path: string): string {
  return path.split(sep).join('/')
}

function compactLine(text: string): string {
  const normalized = text.trim()
  return normalized.length <= 120 ? normalized : `${normalized.slice(0, 117)}...`
}

/**
 * Find forbidden operations and retired copy in one Dior source file.
 * @param file - repository-relative path used in diagnostics.
 * @param sourceText - full file contents.
 * @returns violations in source order.
 */
export function findNoMergeViolations(file: string, sourceText: string): NoMergeViolation[] {
  const violations: NoMergeViolation[] = []
  const lines = sourceText.split(/\r?\n/)
  for (const [index, line] of lines.entries()) {
    for (const { rule, pattern } of [...FORBIDDEN_OPERATIONS, ...FORBIDDEN_COPY]) {
      pattern.lastIndex = 0
      if (pattern.test(line)) {
        violations.push({ file, line: index + 1, rule, text: compactLine(line) })
      }
    }
  }
  return violations
}

/**
 * List the Dior product source files this gate scans.
 * @param root - repository root.
 * @returns sorted repository-relative paths.
 */
export function diorSourceFiles(root: string): string[] {
  return [...new Set(globSync(DIOR_PACKAGE_GLOBS, { cwd: root, exclude: EXCLUDES }))]
    .map(repositoryPath)
    .sort()
}

/**
 * Find every forbidden operation and retired name below a repository root.
 * @param root - repository or test-fixture root.
 * @returns deterministic path-qualified violations.
 */
export function diorNoMergeViolations(root: string): NoMergeViolation[] {
  const files = diorSourceFiles(root)
  if (files.length < MINIMUM_DIOR_SOURCES) {
    throw new Error(
      `verify-dior-no-merge: discovery narrowed to ${files.length} Dior source file(s); expected at least ${MINIMUM_DIOR_SOURCES}.`,
    )
  }
  return files.flatMap(file => findNoMergeViolations(file, readFileSync(resolve(root, file), 'utf8')))
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(import.meta.dirname, '..')
  const violations = diorNoMergeViolations(root)
  if (violations.length > 0) {
    console.error(`verify-dior-no-merge: ${violations.length} forbidden occurrence(s) in Dior product code:`)
    for (const violation of violations) {
      console.error(`  ${violation.file}:${violation.line} ${violation.rule}: ${violation.text}`)
    }
    process.exitCode = 1
  } else {
    console.log(
      `verify-dior-no-merge: ${diorSourceFiles(root).length} Dior source file(s) free of merge, deploy, branch-delete, force-push operations and retired copy.`,
    )
  }
}
