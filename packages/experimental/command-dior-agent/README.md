---
description: "The private experimental Dior-agent command consumer for starting a configured five-phase run from a human slash command."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-command-dior-agent

English | [中文](README.zh.md)

## Summary

`dsh-experimental-command-dior-agent` registers exactly one human-facing command, `/create-task`. It consumes the `diorOrchestration` service, treats the complete non-empty command input as the run objective, supplies five explicitly configured phase profiles, and starts one Dior-agent run without opening a model turn. The package is private and experimental; it has no aliases or model-facing tools.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount the Dior-agent service, the human-command registry, and this consumer in the same composition. The command package does not choose provider or model defaults: every one of the five fixed phases must receive an explicit profile.

### Smallest composition

```yaml
- name: '@deepseek-ai/dsh-commands'
- name: '@deepseek-ai/dsh-experimental-dior-agent'
- name: '@deepseek-ai/dsh-experimental-command-dior-agent'
  config:
    profiles:
      plan: { providerName: deepseek, model: reasoner, reasoningEffort: high }
      plan_audit: { providerName: deepseek, model: reasoner, reasoningEffort: high }
      execute: { providerName: deepseek, model: reasoner, reasoningEffort: high }
      review: { providerName: deepseek, model: reasoner, reasoningEffort: high }
      host_verify: { providerName: deepseek, model: reasoner, reasoningEffort: high }
```

The `diorOrchestration` service still needs its Goals, Agent Teams, and Session authorities. This command consumer only registers the entry point; it does not add those services or execute a phase.

### Configuration

`profiles` is required and must contain exactly `plan`, `plan_audit`, `execute`, `review`, and `host_verify`. Each profile requires non-empty `providerName`, `model`, and `reasoningEffort`. It may also contain positive safe-integer `bounds` (`maxTurns`, `maxTokens`, or `timeoutMs`) and an `approvalPolicy` of `manual`, `automatic`, `required`, or `not-required`.

### Command behavior

Type `/create-task <objective>` in a command-capable UI. Surrounding whitespace is removed before the objective reaches the service. `command/run` deliberately omits the raw input so an unvalidated objective or pasted secret is not duplicated; the Dior domain event is the authority after validation. A successful result says `Dior-agent`, includes the stable run id and status, and contains no memory or artifact payload.

An empty or whitespace-only objective returns `Usage: /create-task <objective>` without calling the service. A Dior business rejection returns a bounded stable error selected from its error code; raw messages, paths, credentials, and control characters are never copied to the command result. An already-aborted command is rejected before `command/run`, so it creates no command, Goal, Team, or Dior state. Caller cancellation reaches provisioning through the request signal. During HMR disposal, new admissions stop, active handlers receive the lifecycle cancellation, and command unregister waits for them to settle. Command execution is direct UI work: it emits no model `turn`, `step`, or `request` events.

The only command is `/create-task`. Disposing the plugin's fiber removes the command registration for HMR and reloads.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Config schema, profile resolution, command registration, lifecycle cancellation and stable result mapping |
| [`src/invariant.ts`](src/invariant.ts) | Package-owned invariant companion; the command owns no durable event stream |
| [`package.json`](package.json) | Private experimental package metadata and peer boundaries |

### Run flow

The registry records `command/run` without raw arguments before invoking the handler. The handler parses the complete raw input, checks for an objective and pre-handler cancellation, then calls `ctx.diorOrchestration.start(agent, { objective, profiles, signal })`. The Dior service owns Goal and five linear Team task commits followed by the `dior/run` snapshot. After the service promise returns, the handler emits a compact success containing only run identity and status; the registry then records `command/done`. Expected `DiorError` values become bounded code-based command errors, while unexpected failures remain visible to the command runtime as implementation failures. The plugin stops admissions and awaits active handlers before unregistering during disposal.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Dior-agent orchestration service](../dior-agent/README.md) — the durable five-phase run owner and its provider-profile contract.
- [Human command registry](../../interaction/commands/README.md) — parsing, lifecycle events, cancellation, and HMR registration semantics.
- [Agent Teams service](../agent-team/README.md) — the phase task authority used by Dior-agent provisioning.

-----

<a id="model-experience"></a>
## Model Experience

### Human command

#### What the model sees

This package adds no model-facing tool or prompt. A human `/create-task` command starts Dior-agent directly, and the UI receives a short result naming the Dior-agent `id` and `status`. The command result does not include memory, artifacts, provider credentials, or phase payloads.

#### Token effect

The command opens no model turn and consumes no model tokens. Dior-agent phase execution, if added by a later consumer, has its own provider and token accounting.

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
- **Static phase configuration** — all five provider profiles are fixed when the plugin is mounted; callers cannot select profiles per invocation.
- **Provisioning only** — the consumer starts Dior provisioning but does not execute, monitor, retry, or cancel individual phases.
- **Validated objective ownership** — `command/run` omits raw input; the Dior domain owns the normalized objective after validation and persists it in its authoritative run event.
- **Service dependency** — Goals, Agent Teams, Session persistence, and their Dior orchestration service must be composed separately; this package has no fallback.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
