import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MAX_INSTRUCTIONS_LENGTH } from '@deepseek-ai/dsh-experimental-dior-contracts'
import { WORKFLOW_IDS } from '../src/definitions.ts'
import { DiorWorkflowCatalogError, homeRoot, loadWorkflowFiles, shippedRoot } from '../src/files.ts'
import { shippedWorkflowDefinitions } from './shipped-definitions.ts'

const SHIPPED_WORKFLOWS = shippedRoot(new URL('../workflows/', import.meta.url).pathname)
const SHIPPED_ROLES = shippedRoot(new URL('../roles/', import.meta.url).pathname)

let dir: string | undefined

afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  dir = undefined
})

/** A fresh temp directory with `workflows/` and `roles/` subdirectories. */
async function tempHome(): Promise<{ workflows: string; roles: string }> {
  dir = await mkdtemp(join(tmpdir(), 'dsh-dior-workflow-files-'))
  const workflows = join(dir, 'workflows')
  const roles = join(dir, 'roles')
  await mkdir(workflows, { recursive: true })
  await mkdir(roles, { recursive: true })
  return { workflows, roles }
}

describe('shipped-only load', () => {
  it('produces exactly the six built-ins, byte-identical to the pre-file golden fixture', async () => {
    const fixture: unknown = JSON.parse(await readFile(new URL('./fixtures/builtin-definitions.json', import.meta.url), 'utf8'))
    const actual: Record<string, unknown> = {}
    for (const [id, definition] of shippedWorkflowDefinitions()) actual[id] = JSON.parse(JSON.stringify(definition))
    expect(Object.keys(actual).sort()).toEqual([...WORKFLOW_IDS].sort())
    expect(actual).toEqual(fixture)
  })
})

describe('home override and home-only workflows', () => {
  it('lets a home workflow of the same stem override the shipped one', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'plan.md'), '---\nkind: plan\nprofile: reasoning\ntitle: Overridden plan\n---\nOverridden instructions.\n')
    await writeFile(join(home.workflows, 'new-feature.yml'), [
      'summary: Overridden summary',
      'nodes:',
      '  - id: only',
      '    role: plan',
      '    dependsOn: []',
      '',
    ].join('\n'))

    const loaded = loadWorkflowFiles(
      [homeRoot(home.workflows), SHIPPED_WORKFLOWS],
      [homeRoot(home.roles), SHIPPED_ROLES],
    )
    const overridden = loaded.get('new-feature')
    expect(overridden?.summary).toBe('Overridden summary')
    expect(overridden?.nodes).toHaveLength(1)
    expect(overridden?.nodes[0]?.instructions).toBe('Overridden instructions.')

    // Every other shipped built-in still loads untouched.
    expect(loaded.size).toBe(WORKFLOW_IDS.length)
  })

  it('surfaces a home-only workflow the built-in six do not name', async () => {
    const home = await tempHome()
    // A mutating node needs a downstream review-kind node to pass
    // parseGraphSpec, so the home-only workflow ships one role per kind.
    await writeFile(join(home.roles, 'docs-writer.md'), '---\nkind: execute\nprofile: implementation\ntitle: Write docs\n---\nWrite the requested documentation.\n')
    await writeFile(join(home.roles, 'docs-review.md'), '---\nkind: review\nprofile: critique\ntitle: Review docs\n---\nReview the documentation change.\n')
    await writeFile(join(home.workflows, 'docs-only.yml'), [
      'summary: Write documentation only',
      'nodes:',
      '  - id: write',
      '    role: docs-writer',
      '    dependsOn: []',
      '    mutating: true',
      '  - id: review',
      '    role: docs-review',
      '    dependsOn: [write]',
      '',
    ].join('\n'))

    const loaded = loadWorkflowFiles(
      [homeRoot(home.workflows), SHIPPED_WORKFLOWS],
      [homeRoot(home.roles), SHIPPED_ROLES],
    )
    expect(loaded.size).toBe(WORKFLOW_IDS.length + 1)
    expect(loaded.get('docs-only')?.summary).toBe('Write documentation only')
  })
})

describe('fail-loud rejections, each naming the file', () => {
  it('throws on an unreadable workflow file (permission denied)', async () => {
    const home = await tempHome()
    const path = join(home.workflows, 'broken.yml')
    await writeFile(path, 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    await chmod(path, 0o000)
    try {
      let error: unknown
      try {
        loadWorkflowFiles([homeRoot(home.workflows)], [SHIPPED_ROLES])
      } catch (caught) {
        error = caught
      }
      // Root-like environments may still be able to read mode-000 files.
      if (error === undefined) return
      expect(error).toBeInstanceOf(DiorWorkflowCatalogError)
    } finally {
      await chmod(path, 0o644)
    }
  })

  it('throws on invalid workflow YAML', async () => {
    const home = await tempHome()
    await writeFile(join(home.workflows, 'broken.yml'), 'summary: [unterminated\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [SHIPPED_ROLES]))
      .toThrow(/not valid YAML/u)
  })

  it('throws on a workflow node naming an unknown role', async () => {
    const home = await tempHome()
    await writeFile(join(home.workflows, 'broken.yml'), 'summary: x\nnodes:\n  - id: a\n    role: nope\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [SHIPPED_ROLES]))
      .toThrow(/unknown role "nope"/u)
  })

  it('throws when a role file names an unknown kind', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---\nkind: bogus\nprofile: reasoning\ntitle: t\n---\nbody\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/role "kind" must be one of/u)
  })

  it('throws when a role file names an unknown profile', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---\nkind: plan\nprofile: bogus\ntitle: t\n---\nbody\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/role "profile" must be one of/u)
  })

  it('throws on a workflow node with an extra unknown key', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---\nkind: plan\nprofile: reasoning\ntitle: t\n---\nbody\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n    bogus: true\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/unknown field "bogus"/u)
  })

  it('throws on a role body that is empty', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---\nkind: plan\nprofile: reasoning\ntitle: t\n---\n   \n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/body must carry non-empty instructions/u)
  })

  it('throws when a role body exceeds MAX_INSTRUCTIONS_LENGTH', async () => {
    const home = await tempHome()
    const body = 'x'.repeat(MAX_INSTRUCTIONS_LENGTH + 1)
    await writeFile(join(home.roles, 'r.md'), `---\nkind: plan\nprofile: reasoning\ntitle: t\n---\n${body}\n`)
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/exceeds its bound/u)
  })

  it('throws when a workflow file\'s mutating node has no downstream review', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---\nkind: execute\nprofile: implementation\ntitle: t\n---\nbody\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n    mutating: true\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/no downstream review node/u)
  })

  it('parses a CRLF role file', async () => {
    const home = await tempHome()
    const crlf = '---\r\nkind: plan\r\nprofile: reasoning\r\ntitle: CRLF role\r\n---\r\nCRLF body.\r\n'
    await writeFile(join(home.roles, 'r.md'), crlf)
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    const loaded = loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)])
    expect(loaded.get('w')?.nodes[0]?.instructions).toBe('CRLF body.')
  })

  it('propagates a directory-scan error that is not ENOENT', async () => {
    const home = await tempHome()
    // A regular file in place of the workflows directory makes readdirSync
    // fail with ENOTDIR rather than ENOENT.
    const notADirectory = join(home.workflows, '..', 'workflows-file')
    await writeFile(notADirectory, 'not a directory\n')
    expect(() => loadWorkflowFiles([{ path: join(notADirectory, 'nested'), display: 'x' }], [SHIPPED_ROLES]))
      .toThrow(/ENOTDIR|ENOENT/u)
  })

  it('throws on an unreadable role file (permission denied)', async () => {
    const home = await tempHome()
    const path = join(home.roles, 'r.md')
    await writeFile(path, '---\nkind: plan\nprofile: reasoning\ntitle: t\n---\nbody\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    await chmod(path, 0o000)
    try {
      let error: unknown
      try {
        loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)])
      } catch (caught) {
        error = caught
      }
      // Root-like environments may still be able to read mode-000 files.
      if (error === undefined) return
      expect(error).toBeInstanceOf(DiorWorkflowCatalogError)
    } finally {
      await chmod(path, 0o644)
    }
  })

  it('throws on a role file with no opening frontmatter fence', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), 'no frontmatter here\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/must open with a closed "---" frontmatter block/u)
  })

  it('throws on a role file whose frontmatter fence never closes', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---\nkind: plan\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/must open with a closed "---" frontmatter block/u)
  })

  it('throws on a role file whose frontmatter is not a YAML record', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---\n- one\n- two\n---\nbody\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/must open with a closed "---" frontmatter block/u)
  })

  it('throws on a role file with an unknown frontmatter field', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---\nkind: plan\nprofile: reasoning\ntitle: t\nbogus: true\n---\nbody\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/role frontmatter has an unknown field "bogus"/u)
  })

  it('throws on a role file with a missing title', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---\nkind: plan\nprofile: reasoning\n---\nbody\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/role "title" must be non-empty text/u)
  })

  it('throws on a workflow file that is not a YAML record', async () => {
    const home = await tempHome()
    await writeFile(join(home.workflows, 'w.yml'), '- one\n- two\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [SHIPPED_ROLES]))
      .toThrow(/workflow file must be a YAML record/u)
  })

  it('throws on a workflow file with an unknown top-level field', async () => {
    const home = await tempHome()
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes: []\nbogus: true\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [SHIPPED_ROLES]))
      .toThrow(/workflow file has an unknown field "bogus"/u)
  })

  it('throws on a workflow file with an empty nodes list', async () => {
    const home = await tempHome()
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [SHIPPED_ROLES]))
      .toThrow(/workflow "nodes" must be a non-empty list/u)
  })

  it('throws on a workflow node that is not a record', async () => {
    const home = await tempHome()
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - just-a-string\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [SHIPPED_ROLES]))
      .toThrow(/every workflow node must be a record/u)
  })

  it('throws on a workflow node with no id', async () => {
    const home = await tempHome()
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - role: r\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [SHIPPED_ROLES]))
      .toThrow(/workflow node "id" must be non-empty text/u)
  })

  it('throws on a workflow node whose dependsOn is not a list of strings', async () => {
    const home = await tempHome()
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: not-a-list\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [SHIPPED_ROLES]))
      .toThrow(/"dependsOn" must be a list of node ids/u)
  })

  it('throws on a workflow node profile override naming an unknown profile', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---\nkind: plan\nprofile: reasoning\ntitle: t\n---\nbody\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n    profile: bogus\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/workflow node "a" "profile" must be one of/u)
  })

  it('throws on a workflow node title override that is empty', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---\nkind: plan\nprofile: reasoning\ntitle: t\n---\nbody\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n    title: "   "\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/workflow node "a" "title" must be non-empty text/u)
  })

  it('lets a workflow node override its role\'s profile and title', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---\nkind: plan\nprofile: reasoning\ntitle: Role title\n---\nbody\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n    profile: critique\n    title: Node title\n')
    const loaded = loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)])
    const node = loaded.get('w')?.nodes[0]
    expect(node?.profileId).toBe('critique')
    expect(node?.title).toBe('Node title')
  })

  it('lets a home role of the same stem override a shipped role', async () => {
    const home = await tempHome()
    // "security-review" is a shipped role stem shared by every mutating built-in.
    await writeFile(join(home.roles, 'security-review.md'), '---\nkind: security_review\nprofile: critique\ntitle: Overridden security review\n---\nOverridden security instructions.\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: security-review\n    dependsOn: []\n')
    const loaded = loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles), SHIPPED_ROLES])
    expect(loaded.get('w')?.nodes[0]?.instructions).toBe('Overridden security instructions.')
  })

  it('throws on a role file that is a single line with no trailing newline', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/must open with a closed "---" frontmatter block/u)
  })

  it('parses a role file whose closing fence is the last line with no trailing newline', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---\nkind: plan\nprofile: reasoning\ntitle: t\n---')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)]))
      .toThrow(/body must carry non-empty instructions/u)
  })

  it('throws on a workflow node with no role', async () => {
    const home = await tempHome()
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [SHIPPED_ROLES]))
      .toThrow(/workflow node "a" is missing "role"/u)
  })

  it('throws on a workflow node whose dependsOn list contains a non-string entry', async () => {
    const home = await tempHome()
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n    dependsOn: [1]\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [SHIPPED_ROLES]))
      .toThrow(/"dependsOn" must be a list of node ids/u)
  })

  it('defaults a workflow node\'s dependsOn to an empty list when the key is omitted', async () => {
    const home = await tempHome()
    await writeFile(join(home.roles, 'r.md'), '---\nkind: plan\nprofile: reasoning\ntitle: t\n---\nbody\n')
    await writeFile(join(home.workflows, 'w.yml'), 'summary: x\nnodes:\n  - id: a\n    role: r\n')
    const loaded = loadWorkflowFiles([homeRoot(home.workflows)], [homeRoot(home.roles)])
    expect(loaded.get('w')?.nodes[0]?.dependsOn).toEqual([])
  })

  it('throws on a workflow file with no summary', async () => {
    const home = await tempHome()
    await writeFile(join(home.workflows, 'w.yml'), 'nodes:\n  - id: a\n    role: r\n    dependsOn: []\n')
    expect(() => loadWorkflowFiles([homeRoot(home.workflows)], [SHIPPED_ROLES]))
      .toThrow(/workflow "summary" must be non-empty text/u)
  })
})
