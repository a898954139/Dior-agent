---
description: "Private Dior-agent workflow catalog: six versioned graph definitions, a deterministic objective selector, and a bounded composer that cannot drop a mandatory review."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-workflow-catalog

English | [中文](README.zh.md)

## Summary

This private experimental package owns the shapes a Dior-agent run can take. It ships six reusable workflow definitions as pure data, a deterministic selector that maps one objective to one of them and records why, and a composer that completes a caller's own node set into a `custom` workflow. Every answer it returns has already passed `parseGraphSpec`, so a graph that reaches materialization is known to be acyclic, fully resolved, and policy-compliant. The catalog holds no run, attempt, or worktree state: one instance serves every concurrent run.

## Table of Contents

- [Use this package](#use-this-package)
- [The six definitions](#the-six-definitions)
- [File-based workflows and roles](#file-based-workflows-and-roles)
- [Selecting a workflow](#selecting-a-workflow)
- [Composing a custom workflow](#composing-a-custom-workflow)
- [Source map](#source-map)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The package mounts `ctx.diorWorkflowCatalog`, an abstract seam whose local provider answers from this package's own definitions. Every method is synchronous and free of side effects, because a catalog answer touches no repository, session, or model.

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { PhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type {} from '@deepseek-ai/dsh-experimental-dior-workflow-catalog'

declare const ctx: Context
declare const objective: string
declare const profiles: Readonly<Record<string, PhaseProfile>> | undefined
const selection = ctx.diorWorkflowCatalog.select(objective)
const spec = ctx.diorWorkflowCatalog.materialize(selection.id, selection.reason, profiles)
```

`materialize` takes an optional profile catalog. That is how a deployment binds the definitions' four role names — `reasoning`, `critique`, `implementation`, and `host` — to real providers and models. Substituting the catalog never changes graph shape; a substituted catalog missing a role some node names is rejected.

-----

<a id="the-six-definitions"></a>
## The six definitions

No definition is required to run `Plan → Audit → Execute → Review`. Each owns the shape its work actually has:

| Definition | Shape |
|---|---|
| `bug-fix` | Diagnose, write a failing regression test, review that reproduction, repair, review the repair |
| `new-feature` | Plan, audit the plan before any code exists, build, review |
| `behavior-change` | Record the current behavior read-only, plan the difference, audit it, apply, review |
| `refactor` | Survey, pin the behavior with characterization tests, review those pins, restructure, review |
| `research` | Frame the question, investigate code and history in parallel, synthesize — no mutation at all |
| `mvp` | Scope, audit, build two branches in parallel, review each, integrate, review the whole |

Every definition containing a mutation closes with three nodes: an unconditional `review`, a `conditional: true` `security_review` whose trigger the git gateway evaluates against the changed paths and diff, and an unconditional `host_verify`. `research` has none of them because it has no mutation to review and never reaches the git gateway.

Two graph rules shape these definitions rather than merely validating them. A conditional node never discharges a mutating node's review obligation, so the mandatory `review` is always unconditional. And a review node's nearest mutating ancestor must be unique, which is why `bug-fix` and `refactor` review each of their two mutations separately and why `mvp` gives each parallel branch its own review instead of one shared review downstream.

-----

<a id="file-based-workflows-and-roles"></a>
## File-based workflows and roles

The six definitions above are not TypeScript literals: each ships as `workflows/<id>.yml` inside this package, and each node's kind, profile, title, and instructions come from a `roles/<name>.md` file the workflow references by name. This mirrors OMC's `agents/*.md` role files plus workflow config, so a Dior workflow is edited and authored the same way.

A role file is Markdown with YAML frontmatter:

```md
---
kind: plan              # one of the 8 DiorNodeKind values
profile: reasoning      # reasoning | critique | implementation | host
title: Plan the feature
---
The node's instructions, as Markdown body text.
```

A workflow file is YAML naming its nodes and, per node, the role that supplies its defaults:

```yaml
summary: One-line summary shown as the definition's summary.
nodes:
  - id: plan
    role: plan-feature
    dependsOn: []
  - id: build
    role: build-feature
    dependsOn: [plan]
    mutating: true
    profile: implementation   # optional: overrides the role's own profile
    title: Build it now       # optional: overrides the role's own title
```

At load, `$DSH_HOME/dior/workflows` and `$DSH_HOME/dior/roles` are read first, then this package's own shipped `workflows/`/`roles/` directories — **home-first-wins by file stem**, the reverse of `dsh-agent-presets`' shipped-first order (see the [Agent Note](../../../.agents/notes/implemented/architecture/2026-09-03-dior-file-based-workflows-and-roles.md) for why). A home file named `bug-fix.yml` therefore replaces the shipped `bug-fix` definition entirely; a home file named anything else adds a new, home-only workflow.

Loading fails loud: an unreadable file, invalid YAML, an unknown or extra key, a role reference no file supplies, or a completed graph that fails `parseGraphSpec` (an unreviewed mutation, an ambiguous rejection route) throws naming the file, at catalog construction — never silently dropped. A home-only workflow is not reachable through `/create-task`'s objective selector (AC-003 covers the six built-ins only); start it with `--workflow <name>` instead.

-----

<a id="selecting-a-workflow"></a>
## Selecting a workflow

`select` reads the objective text and nothing else — no model call, no run state, no clock — so the same objective always yields the same workflow and the same recorded reason. Rules are evaluated in a fixed priority order and the first match wins:

1. `research`, because a question about existing code must never be answered by mutating it.
2. `refactor`, the narrower claim than a behavior change: it promises behavior does not move.
3. `bug-fix`, because a defect report often also names the behavior it wants restored.
4. `mvp`, `behavior-change`, then `new-feature`.

A single-word keyword matches whole words only, so "reformat" never selects `refactor`; a multi-word keyword is matched against the full text.

An objective matching no rule is an explicit outcome, not a guess: the selection carries `ambiguous: true`, falls back to `new-feature`, and says so in its reason. `new-feature` is the fallback because it is the only shape whose plan is audited before any mutation — an unclassified objective gets more scrutiny before code is written, not less. An empty objective or one beyond `MAX_OBJECTIVE_LENGTH` is rejected rather than truncated.

-----

<a id="composing-a-custom-workflow"></a>
## Composing a custom workflow

`compose` accepts work nodes only — `plan`, `audit`, `execute`, `research`, and `synthesis`. The mandatory review, security review, and Host verification are appended by the catalog after the contribution validates. That is what makes them undroppable: there is no input field that carries them, and a contributed node whose kind is a review kind is rejected outright rather than accepted as a substitute. The three appended ids are reserved, so a contribution cannot displace one by reusing its id.

The appended review depends on every contributed terminal node, so a mutation on a branch the caller forgot about is still reviewed. A contribution whose two mutating branches would converge on that one review is rejected: the Controller derives the node a rejection reopens from graph edges alone, and two equally near producers give it no answer.

-----

<a id="source-map"></a>
## Source map

| File | Role |
|---|---|
| [`src/types.ts`](src/types.ts) | Definition, selection, and composition types; no runtime code |
| [`src/definitions.ts`](src/definitions.ts) | The six built-in identities, the shared profile role names, and placeholder profiles |
| [`src/files.ts`](src/files.ts) | Loads `workflows/*.yml` + `roles/*.md`, home-first-wins, fail-loud |
| [`workflows/*.yml`](workflows/) | The six shipped workflow files |
| [`roles/*.md`](roles/) | The 33 shipped role files the workflow files reference |
| [`src/selector.ts`](src/selector.ts) | Deterministic objective classification and its recorded reason |
| [`src/materialize.ts`](src/materialize.ts) | Definition plus selection reason to validated GraphSpec |
| [`src/composer.ts`](src/composer.ts) | Bounded `custom` composition and its rejection rules |
| [`src/index.ts`](src/index.ts) | The `ctx.diorWorkflowCatalog` seam and its local provider |
| [`src/invariant.ts`](src/invariant.ts) | Package invariant companion |
| [`tests/files.spec.ts`](tests/files.spec.ts) | Shipped-only load, home override, home-only workflows, every malformed-file rejection |
| [`tests/definitions.spec.ts`](tests/definitions.spec.ts) | Per-definition acceptance, review and security policy, determinism |
| [`tests/selector.spec.ts`](tests/selector.spec.ts) | Selection per workflow, priority order, ambiguity, and bounds |
| [`tests/composer.spec.ts`](tests/composer.spec.ts) | Composition acceptance and every mandatory-node rejection path |
| [`tests/catalog-service.spec.ts`](tests/catalog-service.spec.ts) | Real Loader composition, `$DSH_HOME` overrides, service answers, and disposal |
| [`tests/invariant.spec.ts`](tests/invariant.spec.ts) | Invariant companion registration |

-----

<a id="model-experience"></a>
## Model Experience

### Text the catalog writes and a node later reads

#### What the model sees

No request originates here. Each node's `title` and `instructions` are catalog-authored text that becomes model-visible only when the node Runner composes it into its own request, so the catalog's wording sets what a node is asked to do. That text names the task and its acceptance condition, never a provider, a model, or a UI concept.

#### Token effect

The catalog adds no tokens of its own. A definition's per-node instructions bound what one node's request can carry from this package — roughly 40 to 60 tokens per node — and the run's total is set by how many nodes the selected definition has, from four for `research` to twelve for `mvp`.

#### KV Cache effect

Definition text is fixed source data and identical across every run of the same workflow, so a node's prompt prefix is stable between runs and across attempts of the same node. Substituting the profile catalog changes no node text and therefore invalidates no prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Experimental and private** — the package is excluded from official releases and carries no stability promise.
- **Selection is keyword-based, not semantic** — an objective phrased without any rule's vocabulary falls back rather than being understood. The fallback is explicit and visible, which is the intended failure, but a richer classifier would select correctly more often.
- **English keywords only** — the selector's rules are English words, so a non-English objective reaches the fallback. The recorded reason still states that plainly.
- **A deployment varies providers and models through the profile catalog, never graph shape** — a new graph shape is a new workflow file.
- **`revision` is fixed at 1 for every file-loaded definition** — files carry no revision of their own; no consumer compares a definition version across a redeploy yet.
- **The composer accepts one contribution shape** — callers supply work nodes and receive the mandatory chain appended at the end. A composition needing verification interleaved mid-graph is not expressible and would need a new workflow file instead.
- **A home-only workflow needs `--workflow <name>`** — the objective selector only ever returns one of the six built-ins; a workflow the selector cannot name is unreachable from an objective alone.
- **No UI for browsing workflows or roles** — the Web client renders `workflowDefinitionId` as an open string already, but nothing yet lists the files a deployment has authored.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The two `parseGraphSpec` policy rules constrain definition authoring more than they appear to. Adding a second mutating node to a definition means adding a review for it too, and hanging both the security review and Host verification off the same single review node keeps each one's nearest mutating ancestor unique — hanging them off the mutation directly would not. When a new definition fails validation with `equally near mutating ancestors`, the fix is another review node, never a tie-break.

The composer's safety rests on `DiorCompositionNode.kind` excluding every review kind. If that union ever widens, the appended-node guarantee is gone and the rejection tests are what will catch it.

</details>
