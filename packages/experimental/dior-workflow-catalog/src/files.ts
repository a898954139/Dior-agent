/**
 * File-based workflow and role loading. A workflow is a YAML file naming its
 * nodes and, per node, the role file that supplies the node's kind, profile,
 * title, and instructions; a role is a Markdown file with YAML frontmatter.
 * Two roots are read in `[home, shipped]` order — home overrides shipped by
 * file stem — because a person's own workflow or role should take effect
 * over the built-in one it replaces without editing the package.
 *
 * Reads are synchronous: the catalog loads once at construction and every
 * method stays synchronous afterward (AC-002, AC-003, AC-004), and the files
 * involved are small local text on local disk, never a network or watched
 * path. Loading fails loud: an unreadable file, invalid YAML, an unknown or
 * extra key, an unresolved role reference, or a graph that fails
 * `parseGraphSpec` throws {@link DiorWorkflowCatalogError} naming the file,
 * rather than silently dropping the workflow the way `dsh-skill-filesystem`
 * warns and skips — a dropped workflow here would surface only as a
 * confusing "unknown workflow" from `--workflow <name>`.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { parseGraphSpec } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type { DiorNodeKind, GraphSpecNode } from '@deepseek-ai/dsh-experimental-dior-contracts/types'
import { dshHomeDisplay, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { PROFILE_IDS } from './definitions.ts'
import { DiorWorkflowId } from './types.ts'
import type { DiorWorkflowDefinition } from './types.ts'

/** Revision every file-loaded definition carries: files carry no revision of their own. */
const FILE_DEFINITION_REVISION = 1

/** Rejected when a workflow or role file cannot be loaded as written. */
export class DiorWorkflowCatalogError extends Error {
  /** @param message - diagnostic naming the rejected file and reason. */
  constructor(message: string) {
    super(message)
    this.name = 'DiorWorkflowCatalogError'
  }
}

/** One role file's parsed fields, before it is bound into a node. */
interface RoleFile {
  readonly kind: DiorNodeKind
  readonly profileId: string
  readonly title: string
  readonly instructions: string
}

/** One workflow file's parsed node entry, before its role is resolved. */
interface WorkflowFileNode {
  readonly id: string
  readonly role: string
  readonly dependsOn: readonly string[]
  readonly profileId: string | undefined
  readonly title: string | undefined
  readonly mutating: boolean
  readonly conditional: boolean
}

const NODE_KINDS: readonly DiorNodeKind[] = ['plan', 'audit', 'execute', 'review', 'security_review', 'host_verify', 'research', 'synthesis']
const PROFILE_ID_SET: ReadonlySet<string> = new Set(Object.values(PROFILE_IDS))

/** Narrow a string to {@link DiorNodeKind} against the closed kind list. */
function isNodeKind(value: string): value is DiorNodeKind {
  return (NODE_KINDS as readonly string[]).includes(value)
}

/**
 * One root to scan, paired with the label its files are reported under. A
 * home root displays as `~/.dsh/...` or `$DSH_HOME/...` ({@link dshHomeDisplay});
 * the shipped package root — never under the harness home — displays as its
 * absolute path.
 */
export interface FileRoot {
  readonly path: string
  readonly display: string
}

/**
 * Build a {@link FileRoot} for a directory under the resolved harness home.
 * `dshHomeDisplay` labels the bare home (`~/.dsh` or `$DSH_HOME`); the
 * directory's suffix past the home is appended verbatim.
 * @param path - the absolute directory, resolved from the harness home.
 */
export function homeRoot(path: string): FileRoot {
  const home = resolveDshHome()
  return { path, display: `${dshHomeDisplay(home)}${path.slice(home.length)}` }
}

/** Build a {@link FileRoot} for the package's own shipped directory. */
export function shippedRoot(path: string): FileRoot {
  return { path, display: path }
}

/** Display label for one file within a root, used in every rejection. */
function displayPath(root: FileRoot, file: string): string {
  return `${root.display}/${file}`
}

/**
 * Split frontmatter from a role file's body. Copied from
 * `skill-filesystem`'s `parseFrontmatter`/`findClosingFrontmatter` (CRLF-safe);
 * unlike that package, an unparseable result is fatal here rather than
 * treated as a bodyless file, so callers always report it through
 * {@link DiorWorkflowCatalogError}.
 * @param raw - the role file's exact text.
 * @returns the frontmatter data and the body, or undefined when no closed `---` block opens the file.
 */
function parseFrontmatter(raw: string): { data: Record<string, unknown>; body: string } | undefined {
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0) return undefined
  const firstLine = raw.slice(0, firstLineEnd).replace(/\r$/, '')
  if (firstLine !== '---') return undefined
  const start = firstLineEnd + 1
  const closing = findClosingFrontmatter(raw, start)
  if (closing === undefined) return undefined
  const yaml = raw.slice(start, closing.start)
  const parsed = parseYaml(yaml) as unknown
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  return { data: parsed as Record<string, unknown>, body: raw.slice(closing.bodyStart) }
}

/** @see parseFrontmatter */
function findClosingFrontmatter(raw: string, start: number): { start: number; bodyStart: number } | undefined {
  let lineStart = start
  while (lineStart <= raw.length) {
    const nextNewline = raw.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? raw.length : nextNewline
    const line = raw.slice(lineStart, lineEnd).replace(/\r$/, '')
    if (line === '---') {
      return { start: lineStart, bodyStart: nextNewline < 0 ? raw.length : nextNewline + 1 }
    }
    if (nextNewline < 0) return undefined
    lineStart = nextNewline + 1
  }
}

/**
 * Parse one role file's frontmatter and body into a {@link RoleFile}.
 * @param raw - the file's exact text.
 * @param label - the file's display path, used in every rejection.
 * @returns the role's kind, profile, title, and instructions.
 * @throws DiorWorkflowCatalogError when the frontmatter, its fields, or the body are invalid.
 */
function parseRoleFile(raw: string, label: string): RoleFile {
  const parsed = parseFrontmatter(raw)
  if (parsed === undefined) throw new DiorWorkflowCatalogError(`${label}: role file must open with a closed "---" frontmatter block`)
  const { data, body } = parsed
  const allowed = ['kind', 'profile', 'title']
  const unknown = Object.keys(data).find(key => !allowed.includes(key))
  if (unknown !== undefined) throw new DiorWorkflowCatalogError(`${label}: role frontmatter has an unknown field "${unknown}"`)

  const kind = data['kind']
  if (typeof kind !== 'string' || !isNodeKind(kind)) {
    throw new DiorWorkflowCatalogError(`${label}: role "kind" must be one of ${NODE_KINDS.join(', ')}`)
  }
  const profileId = data['profile']
  if (typeof profileId !== 'string' || !PROFILE_ID_SET.has(profileId)) {
    throw new DiorWorkflowCatalogError(`${label}: role "profile" must be one of ${[...PROFILE_ID_SET].join(', ')}`)
  }
  const title = data['title']
  if (typeof title !== 'string' || title.trim().length === 0) {
    throw new DiorWorkflowCatalogError(`${label}: role "title" must be non-empty text`)
  }
  const instructions = body.trim()
  if (instructions.length === 0) throw new DiorWorkflowCatalogError(`${label}: role body must carry non-empty instructions`)
  return { kind, profileId, title, instructions }
}

/**
 * Parse one workflow file's node list entry.
 * @param value - the node's raw YAML entry.
 * @param label - the workflow file's display path, used in every rejection.
 * @returns the node's id, role reference, dependencies, overrides, and policy flags.
 * @throws DiorWorkflowCatalogError when the node is not a record, carries an
 * unknown key, or is missing a required field.
 */
function parseWorkflowFileNode(value: unknown, label: string): WorkflowFileNode {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DiorWorkflowCatalogError(`${label}: every workflow node must be a record`)
  }
  const record = value as Record<string, unknown>
  const allowed = ['id', 'role', 'dependsOn', 'profile', 'title', 'mutating', 'conditional']
  const unknown = Object.keys(record).find(key => !allowed.includes(key))
  if (unknown !== undefined) throw new DiorWorkflowCatalogError(`${label}: workflow node has an unknown field "${unknown}"`)

  const id = record['id']
  if (typeof id !== 'string' || id.length === 0) throw new DiorWorkflowCatalogError(`${label}: workflow node "id" must be non-empty text`)
  const role = record['role']
  if (typeof role !== 'string' || role.length === 0) throw new DiorWorkflowCatalogError(`${label}: workflow node "${id}" is missing "role"`)
  const dependsOnRaw = record['dependsOn'] ?? []
  if (!Array.isArray(dependsOnRaw) || dependsOnRaw.some(dep => typeof dep !== 'string')) {
    throw new DiorWorkflowCatalogError(`${label}: workflow node "${id}" "dependsOn" must be a list of node ids`)
  }
  const profileId = record['profile']
  if (profileId !== undefined && (typeof profileId !== 'string' || !PROFILE_ID_SET.has(profileId))) {
    throw new DiorWorkflowCatalogError(`${label}: workflow node "${id}" "profile" must be one of ${[...PROFILE_ID_SET].join(', ')}`)
  }
  const title = record['title']
  if (title !== undefined && (typeof title !== 'string' || title.trim().length === 0)) {
    throw new DiorWorkflowCatalogError(`${label}: workflow node "${id}" "title" must be non-empty text`)
  }
  return {
    id,
    role,
    dependsOn: dependsOnRaw as readonly string[],
    profileId,
    title,
    mutating: record['mutating'] === true,
    conditional: record['conditional'] === true,
  }
}

/**
 * Parse one workflow file into its summary and node list.
 * @param raw - the file's exact text.
 * @param label - the file's display path, used in every rejection.
 * @returns the workflow's summary and parsed node entries.
 * @throws DiorWorkflowCatalogError when the YAML is invalid or the shape is wrong.
 */
function parseWorkflowFile(raw: string, label: string): { summary: string; nodes: readonly WorkflowFileNode[] } {
  let parsed: unknown
  try {
    parsed = parseYaml(raw)
  } catch (error) {
    /* v8 ignore next -- `yaml` always throws a YAMLParseError (an Error); the fallback keeps a hostile value readable */
    throw new DiorWorkflowCatalogError(`${label}: not valid YAML: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new DiorWorkflowCatalogError(`${label}: workflow file must be a YAML record`)
  }
  const record = parsed as Record<string, unknown>
  const allowed = ['summary', 'nodes']
  const unknown = Object.keys(record).find(key => !allowed.includes(key))
  if (unknown !== undefined) throw new DiorWorkflowCatalogError(`${label}: workflow file has an unknown field "${unknown}"`)

  const summary = record['summary']
  if (typeof summary !== 'string' || summary.trim().length === 0) {
    throw new DiorWorkflowCatalogError(`${label}: workflow "summary" must be non-empty text`)
  }
  const nodesRaw = record['nodes']
  if (!Array.isArray(nodesRaw) || nodesRaw.length === 0) {
    throw new DiorWorkflowCatalogError(`${label}: workflow "nodes" must be a non-empty list`)
  }
  return { summary, nodes: nodesRaw.map(node => parseWorkflowFileNode(node, label)) }
}

/**
 * List `*.md` (roles) or `*.yml` (workflows) file stems in one directory.
 * @param dir - the directory to scan.
 * @param extension - the required file extension, including its leading dot.
 * @returns file stems in directory order, or an empty list when the directory does not exist.
 */
function listStems(dir: string, extension: string): readonly string[] {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return entries
    .filter(entry => entry.isFile() && extname(entry.name) === extension)
    .map(entry => entry.name.slice(0, -extension.length))
}

/**
 * Load every role file across roots, home-first: a home role overrides a
 * shipped role of the same stem.
 * @param roots - `[home/roles, shipped/roles]`, in precedence order.
 * @returns role stem to parsed {@link RoleFile}.
 */
function loadRoleFiles(roots: readonly FileRoot[]): ReadonlyMap<string, RoleFile> {
  const roles = new Map<string, RoleFile>()
  for (const root of roots) {
    for (const stem of listStems(root.path, '.md')) {
      if (roles.has(stem)) continue
      const path = join(root.path, `${stem}.md`)
      const label = displayPath(root, `${stem}.md`)
      let raw: string
      try {
        raw = readFileSync(path, 'utf8')
      } catch (error) {
        /* v8 ignore next -- fs always throws an Error (ErrnoException); the fallback keeps a hostile value readable */
        throw new DiorWorkflowCatalogError(`${label}: cannot read role file: ${error instanceof Error ? error.message : String(error)}`)
      }
      roles.set(stem, parseRoleFile(raw, label))
    }
  }
  return roles
}

/**
 * Resolve one workflow file's parsed nodes against the loaded role map into
 * validated GraphSpec nodes, then require the completed graph to pass
 * {@link parseGraphSpec} so a policy violation — an unreviewed mutation, an
 * ambiguous rejection route — fails at load with the file named.
 * @param id - the workflow identity this file defines.
 * @param summary - the workflow's one-line summary.
 * @param nodes - the file's parsed node entries.
 * @param roles - every role file loaded across both roots.
 * @param label - the workflow file's display path, used in every rejection.
 * @returns the assembled definition.
 * @throws DiorWorkflowCatalogError when a node names an unknown role or the graph fails validation.
 */
function assembleDefinition(
  id: string,
  summary: string,
  nodes: readonly WorkflowFileNode[],
  roles: ReadonlyMap<string, RoleFile>,
  label: string,
): DiorWorkflowDefinition {
  const graphNodes: GraphSpecNode[] = nodes.map((node) => {
    const role = roles.get(node.role)
    if (role === undefined) throw new DiorWorkflowCatalogError(`${label}: workflow node "${node.id}" references unknown role "${node.role}"`)
    return {
      id: node.id as GraphSpecNode['id'],
      kind: role.kind,
      dependsOn: node.dependsOn as GraphSpecNode['dependsOn'],
      profileId: node.profileId ?? role.profileId,
      mutating: node.mutating,
      conditional: node.conditional,
      title: node.title ?? role.title,
      instructions: role.instructions,
    }
  })

  let spec
  try {
    spec = parseGraphSpec({
      version: 1,
      workflowDefinitionId: id,
      selectionReason: `selected ${id}: loaded from file`,
      profiles: {
        [PROFILE_IDS.reasoning]: { provider: 'claude-code', model: 'catalog-default', reasoningEffort: 'high' },
        [PROFILE_IDS.critique]: { provider: 'codex', model: 'catalog-default', reasoningEffort: 'high' },
        [PROFILE_IDS.implementation]: { provider: 'codex', model: 'catalog-default', reasoningEffort: 'medium' },
        [PROFILE_IDS.host]: { provider: 'deepseek', model: 'catalog-default', reasoningEffort: 'none' },
      },
      nodes: graphNodes,
    })
  } catch (error) {
    /* v8 ignore next -- parseGraphSpec always throws an Error (DiorContractError); the fallback keeps a hostile value readable */
    throw new DiorWorkflowCatalogError(`${label}: ${error instanceof Error ? error.message : String(error)}`)
  }

  return {
    id: DiorWorkflowId(id),
    revision: FILE_DEFINITION_REVISION,
    summary,
    profiles: spec.profiles,
    nodes: spec.nodes,
  }
}

/**
 * Load every workflow file across roots, home-first: a home workflow
 * overrides a shipped workflow of the same stem.
 * @param roots - `[home/workflows, shipped/workflows]`, in precedence order.
 * @param roleRoots - `[home/roles, shipped/roles]` the workflows' roles resolve against.
 * @returns workflow file stem (workflow id) to assembled {@link DiorWorkflowDefinition}.
 * @throws DiorWorkflowCatalogError when any workflow or role file is malformed.
 */
export function loadWorkflowFiles(
  roots: readonly FileRoot[],
  roleRoots: readonly FileRoot[],
): ReadonlyMap<string, DiorWorkflowDefinition> {
  const roles = loadRoleFiles(roleRoots)
  const definitions = new Map<string, DiorWorkflowDefinition>()
  for (const root of roots) {
    for (const stem of listStems(root.path, '.yml')) {
      if (definitions.has(stem)) continue
      const path = join(root.path, `${stem}.yml`)
      const label = displayPath(root, `${stem}.yml`)
      let raw: string
      try {
        raw = readFileSync(path, 'utf8')
      } catch (error) {
        /* v8 ignore next -- fs always throws an Error (ErrnoException); the fallback keeps a hostile value readable */
        throw new DiorWorkflowCatalogError(`${label}: cannot read workflow file: ${error instanceof Error ? error.message : String(error)}`)
      }
      const { summary, nodes } = parseWorkflowFile(raw, label)
      definitions.set(stem, assembleDefinition(stem, summary, nodes, roles, label))
    }
  }
  return definitions
}
