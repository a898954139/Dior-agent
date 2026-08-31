---
description: "Private Dior-agent Host profile layer over dsh-base and Agent Teams."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-dior-agent-profile

English | [中文](README.zh.md)

## Summary

This private Host bundle adds the Dior-agent providers, bounded memory service, explicit worktree verifier, managed-worktree provisioning, git gateway, orchestration, node runner, controller, workflow catalog, presets, and `/create-task` command to a source-checkout profile. Apply it after the Web bundle and the Host Agent Teams layer. The patch inherits Agent Teams and Workflow rows from those earlier layers, so it does not install duplicate coordination or workflow entries.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

### Install into a custom profile

From the repository checkout, add the layers in this order. The first command initializes `dior-agent` with the base layer and Web surface; each later command appends one ordered bundle.

```sh
pnpm dsh plugin --profile dior-agent add @deepseek-ai/dsh-web-app
pnpm dsh plugin --profile dior-agent add ./packages/experimental/agent-team-profile
pnpm dsh plugin --profile dior-agent add ./packages/experimental/dior-agent-profile
pnpm dsh plugin --profile dior-agent add ./packages/experimental/agent-team-web-profile
pnpm dsh plugin --profile dior-agent add ./packages/experimental/dior-agent-web-profile
```

Set the required values before launching. Provider, model, and reasoning values are deployment-owned environment inputs, not package defaults, and are keyed by the workflow catalog's role names — `reasoning`, `critique`, `implementation` — not by a fixed phase list, because the graph a run materializes now depends on the catalog's deterministic selection over the objective.

| Variable | Used by |
|---|---|
| `DIOR_REASONING_PROVIDER`, `DIOR_REASONING_MODEL`, `DIOR_REASONING_REASONING_EFFORT` | `reasoning` role (planning, synthesis, research reading) |
| `DIOR_CRITIQUE_PROVIDER`, `DIOR_CRITIQUE_MODEL`, `DIOR_CRITIQUE_REASONING_EFFORT` | `critique` role (independent audit, review, security review) |
| `DIOR_IMPLEMENTATION_PROVIDER`, `DIOR_IMPLEMENTATION_MODEL`, `DIOR_IMPLEMENTATION_REASONING_EFFORT` | `implementation` role (code-mutating work) |
| `DIOR_CODEX_HOME` | dedicated Codex home containing authentication but no personal config or `AGENTS.md` |
| `DIOR_GIT_PATH` | absolute Git executable used by `HostVerify`, the managed-worktree provisioner, and the git gateway's commit/push/PR operations |
| `DIOR_WORKTREE_ROOT` | absolute directory managed worktrees are created under |
| `DIOR_GH_PATH` | optional absolute pull-request client (for example `gh`) used by the git gateway's default PR transport |

The profile fails during configuration if any role's provider, model, or reasoning value is absent, or if `DIOR_GIT_PATH` or `DIOR_WORKTREE_ROOT` is absent — Git and a worktree root are required for every run, so they are fail-loud like the model-bearing role values above rather than resolved at call time. `DIOR_GH_PATH` is the one deliberate exception: it is a bare optional passthrough with no fail-loud wrapper. The git gateway itself already treats an unconfigured pull-request client as a legitimate deployment state — `createPullRequest` fails closed with `git-executable-invalid` only when a caller actually requests a pull request, never at load — so a deployment without PR automation still gets commit and push. The `host` role (deterministic Host verification) is fixed metadata in this patch and does not read an environment or model setting. The Dior memory root is `$DSH_HOME/dior-agent`.

Launch the profile without a task argument:

```sh
pnpm dsh --profile dior-agent
```

When the Web UI is open, type `/create-task <objective> --target-branch <branch>` into its command input, adding `--repository <path>` when the run's repository is not the current session workspace. The command selects a catalog workflow from the objective, materializes its GraphSpec, and immediately starts the run without an approval prompt.

### What this layer provides

- Named dormant native providers: read-only audit Codex (`dior-codex-audit`), workspace-write execution Codex (`dior-codex`), and read-only-tool Claude (`dior-claude`); each accepts per-run model and reasoning overrides.
- `ctx.diorMemory` rooted at `dshHomePath('dior-agent')` for bounded `MEMORY.md` and `USER.md` recall and explicitly accepted learning candidates.
- `ctx.diorWorktreeVerifier` using the required absolute `DIOR_GIT_PATH` executable for independent read-only worktree, artifact, and Host checks.
- `ctx.diorWorktreeManager` using the same required `DIOR_GIT_PATH` and the required `DIOR_WORKTREE_ROOT` to create and remove one isolated worktree and task branch per run attempt.
- `ctx.diorGitGateway` using the same required `DIOR_GIT_PATH` for commit/push mutations and the optional `DIOR_GH_PATH` for pull-request creation.
- `ctx.diorOrchestration`, `ctx.diorNodeRunner`, and `ctx.diorController` for provisioning and running the GraphSpec a catalog selection materializes.
- `ctx.diorWorkflowCatalog`, the pure-data catalog `/create-task` selects a workflow from and materializes a GraphSpec through; it takes no configuration.
- The private Dior preset tree for planner, auditor, executor, reviewer, memory-curator, and skill-evaluator agents.
- The `/create-task` consumer, which selects a workflow, materializes its GraphSpec, and starts the run immediately.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The package's runtime content is [`cordis.patch.yml`](cordis.patch.yml). Its single root insert adds only Dior-owned rows. The existing `agent-team-profile` remains responsible for Agent Teams rows and the base bundle remains responsible for Workflow rows.

| File | Role |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | Ordered Host patch and catalog role profile configuration |
| [`src/index.ts`](src/index.ts) | Empty module entry; the patch is the runtime content |
| [`src/invariant.ts`](src/invariant.ts) | Package-owned static-bundle invariant companion |
| [`tests/profile.spec.ts`](tests/profile.spec.ts) | Manifest, composition, expression, missing-input, disposal, and full-boot coverage |

Each provider row names its registry identity explicitly and leaves model and reasoning unset at provider construction, allowing the materialized GraphSpec's node profiles to supply per-run values. Both Codex providers use the dedicated `DIOR_CODEX_HOME`; Claude explicitly loads no settings tiers and denies native write tools. The command row supplies the three model-bearing catalog roles (`reasoning`, `critique`, `implementation`) from required environment expressions and records deterministic metadata for `host`; no credential or endpoint value is part of this layer. `dior-workflow-catalog` mounts before `command-dior-agent` because the command injects it directly (`ctx.diorWorkflowCatalog`); a patch that composes the command without the catalog it depends on leaves the command's fiber pending forever, which `tests/profile.spec.ts`'s full-boot test exists to catch.

</details>

-----

<a id="model-experience"></a>
## Model Experience

### Human command and node profile metadata

#### What the model sees

The bundle adds no model-facing tool or prompt of its own. A human starts `/create-task` in the Web UI; the command consumer selects a catalog workflow, materializes its GraphSpec with the configured role profiles, and passes it to the Dior Host service. Native provider rows stay dormant until an execution consumer starts a node.

#### Token effect

`/create-task` creates no model turn and consumes no model tokens. Later node execution accounts for its selected provider and model independently.

#### KV Cache effect

The command does not create a model request or alter a reusable request prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Private source checkout** — this bundle is experimental, excluded from official release payloads, and has no stable installation contract.
- **Explicit environment** — the three model-bearing catalog roles require deployment-provided provider, model, and reasoning values; missing values fail at Loader evaluation rather than selecting a stale default.
- **Isolated native settings** — Codex requires a dedicated home with valid authentication but without personal instructions, while Claude loads no user, project, or local setting tier for Dior runs.
- **Optional PR automation** — `DIOR_GH_PATH` has no default and no fail-loud check; a deployment that omits it still gets Git commit and push through the gateway, but pull-request creation fails closed with `git-executable-invalid` the first time a caller requests one.
- **No approval gate** — `/create-task` selects a workflow, materializes it, and starts provisioning immediately; the first ready nodes are dispatchable without a human approval step.
- **Provisioning-only worktree lifecycle** — `ctx.diorWorktreeManager` creates and removes one isolated worktree and task branch per run attempt under `DIOR_WORKTREE_ROOT`; Host verification independently checks whichever worktree provisioning produced and does not itself create, switch, merge, delete, or isolate one.
- **Shared authorities** — Agent Teams, Workflow, Session, and Web UI behavior remains owned by the earlier bundles and their component packages.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The profile is intentionally Host-only. Add the Agent Teams and Dior Web profile layers after it to mount the browser presentations.

</details>
