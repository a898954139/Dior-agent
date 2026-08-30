---
description: "Private Dior-agent Host profile layer over dsh-base and Agent Teams."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-dior-agent-profile

English | [中文](README.zh.md)

## Summary

This private Host bundle adds the Dior-agent providers, bounded memory service, explicit worktree verifier, orchestration, phase runner, controller, presets, and `/create-task` command to a source-checkout profile. Apply it after the Web bundle and the Host Agent Teams layer. The patch inherits Agent Teams and Workflow rows from those earlier layers, so it does not install duplicate coordination or workflow entries.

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

Set the required values before launching. Model and reasoning values are deployment-owned environment inputs, not package defaults.

| Variable | Used by |
|---|---|
| `DIOR_PLAN_MODEL`, `DIOR_PLAN_REASONING_EFFORT` | `plan` through `dior-claude` |
| `DIOR_PLAN_AUDIT_MODEL`, `DIOR_PLAN_AUDIT_REASONING_EFFORT` | `plan_audit` through read-only `dior-codex-audit` |
| `DIOR_EXECUTE_MODEL`, `DIOR_EXECUTE_REASONING_EFFORT` | `execute` through `dior-codex` |
| `DIOR_REVIEW_MODEL`, `DIOR_REVIEW_REASONING_EFFORT` | `review` through `dior-claude` |
| `DIOR_CODEX_HOME` | dedicated Codex home containing authentication but no personal config or `AGENTS.md` |
| `DIOR_GIT_PATH` | absolute Git executable used by `HostVerify` |

The profile fails during configuration if any phase model or reasoning value is absent. `HostVerify` uses deterministic host metadata and does not read a model setting. The Dior memory root is `$DSH_HOME/dior-agent`.

Launch the profile without a task argument:

```sh
pnpm dsh --profile dior-agent
```

When the Web UI is open, type `/create-task <objective>` into its command input. The command records one Dior-agent run and five ordered phase tasks without opening a model turn.

### What this layer provides

- Named dormant native providers: read-only audit Codex (`dior-codex-audit`), workspace-write execution Codex (`dior-codex`), and read-only-tool Claude (`dior-claude`); each accepts per-run model and reasoning overrides.
- `ctx.diorMemory` rooted at `dshHomePath('dior-agent')` for bounded `MEMORY.md` and `USER.md` recall and explicitly accepted learning candidates.
- `ctx.diorWorktreeVerifier` using the required absolute `DIOR_GIT_PATH` executable for independent read-only worktree, artifact, and Host checks.
- `ctx.diorOrchestration`, `ctx.diorPhaseRunner`, and `ctx.diorController` for the fixed `plan`, `plan_audit`, `execute`, `review`, and deterministic `host_verify` lifecycle.
- The private Dior preset tree for planner, auditor, executor, reviewer, memory-curator, and skill-evaluator agents.
- The `/create-task` consumer, which provisions the Goal and fixed Team DAG without opening a model turn.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The package's runtime content is [`cordis.patch.yml`](cordis.patch.yml). Its single root insert adds only Dior-owned rows. The existing `agent-team-profile` remains responsible for Agent Teams rows and the base bundle remains responsible for Workflow rows.

| File | Role |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | Ordered Host patch and phase profile configuration |
| [`src/index.ts`](src/index.ts) | Empty module entry; the patch is the runtime content |
| [`src/invariant.ts`](src/invariant.ts) | Package-owned static-bundle invariant companion |
| [`tests/profile.spec.ts`](tests/profile.spec.ts) | Manifest, composition, expression, missing-input, and disposal coverage |

Each provider row names its registry identity explicitly and leaves model and reasoning unset at provider construction, allowing the Dior phase snapshot to supply per-run values. Both Codex providers use the dedicated `DIOR_CODEX_HOME`; Claude explicitly loads no settings tiers and denies native write tools. The command row supplies the four model phases from required environment expressions and records deterministic metadata for `host_verify`; no credential or endpoint value is part of this layer.

</details>

-----

<a id="model-experience"></a>
## Model Experience

### Human command and phase metadata

#### What the model sees

The bundle adds no model-facing tool or prompt of its own. A human starts `/create-task` in the Web UI; the command consumer passes the configured five phase profiles to the Dior Host service. Native provider rows stay dormant until an execution consumer starts a phase.

#### Token effect

`/create-task` creates no model turn and consumes no model tokens. Any later phase execution accounts for its selected provider and model independently.

#### KV Cache effect

The command does not create a model request or alter a reusable request prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Private source checkout** — this bundle is experimental, excluded from official release payloads, and has no stable installation contract.
- **Explicit environment** — the four model phases require deployment-provided model and reasoning values; missing values fail at Loader evaluation rather than selecting a stale default.
- **Isolated native settings** — Codex requires a dedicated home with valid authentication but without personal instructions, while Claude loads no user, project, or local setting tier for Dior runs.
- **Explicit phase control** — `/create-task` provisions the run; a human or trusted Client must explicitly start, approve, retry, block, or cancel phases through the controller.
- **Explicit worktree** — Host verification checks the supplied worktree and does not create, switch, merge, delete, or isolate one.
- **Shared authorities** — Agent Teams, Workflow, Session, and Web UI behavior remains owned by the earlier bundles and their component packages.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The profile is intentionally Host-only. Add the Agent Teams and Dior Web profile layers after it to mount the browser presentations.

</details>
