/**
 * Security-trigger evaluation for a mutating attempt (AC-014, FR-VER-2).
 *
 * The detection surface is what the change actually touched: the attempt's
 * changed repository-relative paths and the added lines of its diff. A node's
 * objective text is deliberately not an input — a node that says it is only
 * editing documentation must not be able to talk its way past the review, and
 * a node that never mentions credentials must still trigger when it edits one.
 *
 * Every pattern set is deployment-tunable `Config`, because which paths hold
 * authentication or database access varies per repository. The defaults below
 * are the starting set, not a fixed policy.
 */

import type {
  SecurityTriggerClass,
  SecurityTriggerHit,
  SecurityTriggerInput,
  SecurityTriggerResult,
} from './types.ts'

/** Compiled pattern sets for every trigger class, resolved from config once at load. */
export type ResolvedSecurityTriggers = {
  readonly [K in SecurityTriggerClass]: {
    /** Compiled path matchers for this class. */
    readonly paths: readonly RegExp[]
    /** Compiled added-content matchers for this class. */
    readonly content: readonly RegExp[]
  }
}

/** Trigger classes in the fixed order hits are reported in. */
export const SECURITY_TRIGGER_CLASSES: readonly SecurityTriggerClass[] = [
  'auth',
  'credentials',
  'filesystem-boundary',
  'external-api',
  'database',
  'user-input',
  'cryptography',
]

/** Maximum bytes of one matched diff line retained as evidence. */
export const MAX_TRIGGER_EXCERPT_BYTES = 240

/** Maximum matched paths and content excerpts retained per trigger class. */
export const MAX_TRIGGER_EVIDENCE = 32

/**
 * Starting pattern sets covering the seven FR-VER-2 classes.
 *
 * These are defaults a deployment overrides through `Config.securityTriggers`,
 * not constants: the paths that hold authentication in one repository hold
 * something else in the next.
 */
export const DEFAULT_SECURITY_TRIGGERS: {
  readonly [K in SecurityTriggerClass]: {
    readonly paths: readonly string[]
    readonly content: readonly string[]
  }
} = {
  'auth': {
    paths: ['(^|/)(auth|authn|authz|login|session|permission|identity|acl|rbac)[^/]*(/|\\.)'],
    content: ['\\b(authenticate|authorize|isAdmin|hasPermission|checkAccess|bypassAuth)\\b'],
  },
  'credentials': {
    paths: ['(^|/)(credential|secret|token|keystore|\\.env)[^/]*(/|\\.|$)'],
    content: ['\\b(apiKey|api_key|accessToken|access_token|clientSecret|client_secret|privateKey|private_key|password)\\b'],
  },
  'filesystem-boundary': {
    paths: ['(^|/)(fs|storage|upload|download|path|sandbox)[^/]*(/|\\.)'],
    content: ['\\b(readFileSync|writeFileSync|createReadStream|createWriteStream|rmSync|realpath|\\.\\./)'],
  },
  'external-api': {
    paths: ['(^|/)(api|client|webhook|provider|integration)[^/]*(/|\\.)'],
    content: ['\\b(fetch|axios|XMLHttpRequest|request)\\s*\\(|https?://'],
  },
  'database': {
    paths: ['(^|/)(db|database|sql|migration|repository|schema)[^/]*(/|\\.)'],
    content: ['\\b(SELECT|INSERT|UPDATE|DELETE|DROP|ALTER)\\s+\\w|\\b(query|execute|prepare)\\s*\\('],
  },
  'user-input': {
    paths: ['(^|/)(input|form|parser|validation|route|handler|controller)[^/]*(/|\\.)'],
    content: ['\\b(req\\.(body|query|params)|JSON\\.parse|innerHTML|eval|new\\s+Function)\\b'],
  },
  'cryptography': {
    paths: ['(^|/)(crypto|cipher|hash|signature|tls|ssl)[^/]*(/|\\.)'],
    content: ['\\b(createCipheriv|createDecipheriv|createHash|createHmac|randomBytes|pbkdf2|md5|sha1)\\b'],
  },
}

/**
 * Evaluate which security triggers one mutating attempt fires.
 *
 * Only added diff lines are scanned for content: a removed line is what the
 * change stopped doing, so treating it as evidence would fire the review on
 * every deletion of the pattern it is meant to catch.
 *
 * @param input - the attempt's changed paths and unified diff text.
 * @param triggers - compiled, deployment-resolved pattern sets.
 * @param maxDiffScanBytes - inclusive cap on the diff text scanned.
 * @returns which classes fired, with bounded matching evidence.
 */
export function evaluateSecurityTriggers(
  input: SecurityTriggerInput,
  triggers: ResolvedSecurityTriggers,
  maxDiffScanBytes: number,
): SecurityTriggerResult {
  const addedLines = addedDiffLines(input.diffText, maxDiffScanBytes)
  const hits: SecurityTriggerHit[] = []
  for (const trigger of SECURITY_TRIGGER_CLASSES) {
    const compiled = triggers[trigger]
    const matchedPaths = bounded(input.changedPaths.filter(
      path => compiled.paths.some(pattern => matches(pattern, path)),
    ))
    const matchedContent = bounded(addedLines.filter(
      line => compiled.content.some(pattern => matches(pattern, line)),
    ))
    if (matchedPaths.length > 0 || matchedContent.length > 0) {
      hits.push({ trigger, matchedPaths, matchedContent })
    }
  }
  return { hits, triggered: hits.length > 0 }
}

/** Run one compiled pattern without carrying lastIndex between calls. */
function matches(pattern: RegExp, value: string): boolean {
  pattern.lastIndex = 0
  return pattern.test(value)
}

/** Keep per-class evidence bounded so a large change cannot produce an unbounded result. */
function bounded(values: readonly string[]): readonly string[] {
  return values.slice(0, MAX_TRIGGER_EVIDENCE).map(value => excerpt(value))
}

/** Bound one evidence line by UTF-8 bytes. */
function excerpt(value: string): string {
  const candidate = value.length > MAX_TRIGGER_EXCERPT_BYTES ? value.slice(0, MAX_TRIGGER_EXCERPT_BYTES) : value
  const bytes = Buffer.from(candidate, 'utf8')
  if (bytes.length <= MAX_TRIGGER_EXCERPT_BYTES) return candidate
  return bytes.subarray(0, MAX_TRIGGER_EXCERPT_BYTES).toString('utf8')
}

/**
 * Extract the added content lines of a unified diff, without its file headers.
 *
 * `+++ b/path` is a header rather than added content, so it is skipped: leaving
 * it in would make every diff match any path pattern through its own header.
 */
function addedDiffLines(diffText: string, maxDiffScanBytes: number): readonly string[] {
  const scanned = diffText.length > maxDiffScanBytes ? diffText.slice(0, maxDiffScanBytes) : diffText
  const lines: string[] = []
  for (const line of scanned.split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue
    lines.push(line.slice(1))
  }
  return lines
}
