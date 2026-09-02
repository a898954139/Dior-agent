---
description: "The private experimental Dior-agent command consumer for selecting a catalog workflow and starting one run from a human slash command."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-command-dior-agent

English | [中文](README.zh.md)

## Summary

`dsh-experimental-command-dior-agent` registers exactly one human-facing command, `/create-task`. It consumes the `diorOrchestration` and `diorWorkflowCatalog` services, parses an objective plus `--repository` and `--target-branch` flags from the command input, selects a workflow deterministically from the objective, materializes its GraphSpec, and starts one Dior-agent run immediately — with no approval prompt. The package is private and experimental; it has no aliases or model-facing tools.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount the Dior-agent service, the workflow catalog, the human-command registry, and this consumer in the same composition. This package does not choose provider or model defaults on its own: `profiles` is optional and, when supplied, overrides the catalog definition's own role profiles for every node the selected workflow contains.

### Smallest composition

```yaml
- name: '@deepseek-ai/dsh-commands'
- name: '@deepseek-ai/dsh-experimental-dior-agent'
- name: '@deepseek-ai/dsh-experimental-dior-workflow-catalog'
- name: '@deepseek-ai/dsh-experimental-command-dior-agent'
  config:
    profiles:
      reasoning: { provider: deepseek, model: reasoner, reasoningEffort: high }
      critique: { provider: deepseek, model: reasoner, reasoningEffort: high }
      implementation: { provider: deepseek, model: reasoner, reasoningEffort: high }
      host: { provider: deepseek, model: reasoner, reasoningEffort: high }
```

The `diorOrchestration` service still needs its Goals, Agent Teams, and Session authorities. This command consumer only registers the entry point; it does not add those services or execute a node.

### Configuration

`profiles` is optional. When present, it is a record keyed by catalog profile id (`reasoning`, `critique`, `implementation`, `host`, or a custom composition's own role ids); each entry requires a `provider` of `claude-code`, `codex`, or `deepseek`, plus non-empty `model` and `reasoningEffort`. When `profiles` is omitted, every materialized GraphSpec uses the selected catalog definition's own placeholder profiles.

### Command behavior

Type `/create-task <objective> [--repository <path>] --target-branch <branch> [--workflow <name>]` in a command-capable UI. `--target-branch` is mandatory — Dior-agent never defaults to `main` or `master`. `--repository` is optional; when omitted, the repository defaults to the calling agent's current session workspace (`agent.session.header.cwd`), read explicitly at the command boundary rather than defaulted inside the orchestration service. Everything outside the recognized flags is joined back together as the objective, with surrounding whitespace removed. `command/run` deliberately omits the raw input so an unvalidated objective or pasted secret is not duplicated; the Dior domain event is the authority after validation.

The command selects a catalog workflow deterministically from the objective (`ctx.diorWorkflowCatalog.select`), materializes its GraphSpec (`ctx.diorWorkflowCatalog.materialize`), and starts the run immediately — there is no approval prompt between selection and provisioning. A successful result says `Dior-agent`, and includes the stable run id, the selected workflow id, the recorded selection reason, the node count, and the run status.

`--workflow <name>` selects a catalog workflow explicitly, skipping the objective selector entirely; the recorded selection reason states the workflow was `chosen explicitly by --workflow`. This is the only way to start a home-only workflow — one authored under `$DSH_HOME/dior/workflows` that the objective selector cannot name, since it only ever returns one of the catalog's six built-ins. A `--workflow` value the catalog does not know refuses the request with a bounded error listing the known workflows, without calling the catalog's `materialize` or the orchestration service.

An empty objective, a missing `--target-branch`, an unrecognized flag missing its value, a duplicate flag, an oversized flag value, or an unresolvable repository all return a bounded usage or validation error without calling the catalog or orchestration service. A Dior business rejection returns a bounded stable error selected from its error code; raw messages, paths, credentials, and control characters are never copied to the command result. An already-aborted command is rejected before `command/run`, so it creates no command, Goal, Team, or Dior state. Caller cancellation reaches provisioning through the request signal. During HMR disposal, new admissions stop, active handlers receive the lifecycle cancellation, and command unregister waits for them to settle. Command execution is direct UI work: it emits no model `turn`, `step`, or `request` events.

The only command is `/create-task`. Disposing the plugin's fiber removes the command registration for HMR and reloads.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Config schema, flag parsing, repository resolution, catalog selection and materialization, command registration, lifecycle cancellation and stable result mapping |
| [`src/invariant.ts`](src/invariant.ts) | Package-owned invariant companion; the command owns no durable event stream |
| [`package.json`](package.json) | Private experimental package metadata and peer boundaries |

### Run flow

The registry records `command/run` without raw arguments before invoking the handler. The handler splits the raw input into its objective and `--repository`/`--target-branch`/`--workflow` flag values, rejecting an unknown flag, a flag missing its value, a duplicate flag, an oversized flag value, or a missing `--target-branch` before any service call. It resolves the repository from the explicit flag or the calling agent's session `cwd`, checks pre-handler cancellation, then either calls `ctx.diorWorkflowCatalog.select(objective)` for a deterministic workflow choice or — when `--workflow` names a workflow `ctx.diorWorkflowCatalog.list()` reports — builds the selection directly with an explicit reason, refusing before any service call when the name is unknown. It then calls `ctx.diorWorkflowCatalog.materialize(id, reason, profiles)` for the validated GraphSpec, and `ctx.diorOrchestration.start(agent, { objective, graphSpec, repository, targetBranch, signal })`. The Dior service owns Goal and per-node Team task commits followed by the `dior/run` snapshot; there is no approval step between materialization and provisioning. After the service promise returns, the handler emits a compact success containing the run id, selected workflow id, selection reason, node count, and status; the registry then records `command/done`. Expected `DiorError` values become bounded code-based command errors, while unexpected failures remain visible to the command runtime as implementation failures. The plugin stops admissions and awaits active handlers before unregistering during disposal.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Dior-agent orchestration service](../dior-agent/README.md) — the durable run owner and its GraphSpec/repository/target-branch contract.
- [Dior-agent workflow catalog](../dior-workflow-catalog/README.md) — the six workflow definitions, the deterministic objective selector, and the bounded custom composer.
- [Human command registry](../../interaction/commands/README.md) — parsing, lifecycle events, cancellation, and HMR registration semantics.
- [Agent Teams service](../agent-team/README.md) — the node task authority used by Dior-agent provisioning.

-----

<a id="model-experience"></a>
## Model Experience

### Human command

#### What the model sees

This package adds no model-facing tool or prompt. A human `/create-task` command selects a workflow and starts Dior-agent directly, and the UI receives a short result naming the Dior-agent `id`, the selected workflow, its selection reason, the node count, and the run `status`. The command result does not include memory, artifacts, provider credentials, or node payloads.

#### Token effect

The command opens no model turn and consumes no model tokens. Dior-agent node execution, if added by a later consumer, has its own provider and token accounting.

#### KV Cache effect

No model request is created, so this command does not read or change a model request cache.

### Parent scheduling and results, indirectly

#### What the model sees

The command registry's direct result is rendered by the dispatching UI. The lifecycle records remain log-only and are not inserted into model history.

#### Token effect

There is no parent model input or output attributable to this command itself.

#### KV Cache effect

The command does not alter a parent request prefix or cache.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **One fixed command** — the package registers only `/create-task`; aliases, subcommands, and model-facing tool calls are intentionally absent.
- **No custom composition** — `--workflow` selects any workflow the catalog lists, built-in or home-only, but does not expose the catalog's bounded custom composer.
- **Provisioning only** — the consumer starts Dior provisioning but does not execute, monitor, retry, or cancel individual nodes.
- **Validated objective ownership** — `command/run` omits raw input; the Dior domain owns the normalized objective after validation and persists it in its authoritative run event.
- **Service dependency** — Goals, Agent Teams, Session persistence, the Dior orchestration service, and the workflow catalog must be composed separately; this package has no fallback.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
