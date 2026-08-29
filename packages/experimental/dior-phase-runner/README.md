---
description: "Private Dior-agent Host capability for executing one already-authorized phase through a bounded leader turn and the workflow engine."
kind: "package-reference"
---

# Dior-agent phase runner

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-dior-phase-runner` is a private experimental Host capability for executing one already-authorized Dior-agent phase. The core coordinator supplies the exact live `Agent`, Team task id, phase, objective, immutable `DiorProviderProfileSnapshot`, input artifact references, and explicit bounds.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The service exposes `ctx.diorPhaseRunner`. A start validates every field before touching the Session or provider registry, appends a log-only `dior/phase-run` start event, and requires a successful Session flush. It starts one bounded leader through `ctx.subagents.start(profile.providerName, ...)`, forwarding only the per-run model and reasoning effort, then parses the leader's final text as strict JSON with exactly `{ meta, script, args }`. Markdown fences, trailing prose, unknown workflow keys, cycles, and byte/item-limit violations are rejected before `ctx.workflowEngine.start`.

The workflow receives the same provider, parent Agent, cancellation signal, and `maxTotalAgents` bound. Leader and workflow handles are always disposed to quiescence. The returned holder-owned handle exposes `result`, `cancel()`, and `dispose()`; no Team task mutation, retry, or second scheduler is introduced.

Durable events retain bounded phase/task/attempt identities, the exact bounded objective/context text used in the leader prompt (and therefore must not carry secrets), provider profile snapshots, stop reasons, artifact digest/size metadata, and result digest/size metadata. Workflow scripts, arguments, and result values are not copied into the Session log. `view()` strictly replays the root-scoped event stream, and the optional `diorPhaseRuns` Session projection applies the same transition/CAS rules and ignores foreign or malformed events.

-----

<a id="model-experience"></a>
## Model Experience

### Leader turn

#### What the model sees

The leader receives one model turn using the selected provider, model, reasoning effort, and the bounded objective/context text `start()` composed into its prompt. Its final text must parse as strict JSON `{ meta, script, args }`; anything else is rejected before `ctx.workflowEngine.start`.

#### Token effect

The leader's one bounded turn consumes tokens accounted by the selected provider and Session under `profile.providerName`. The runner does not add a cache or token store of its own.

#### KV Cache effect

No runner-managed KV-cache behavior; provider and Session authorities own request-prefix reuse for the leader turn.

### Workflow child agents

#### What the model sees

Provider-owned child agents started by `ctx.workflowEngine.start` use the workflow engine's normal `agent()` semantics and the requested `maxTotalAgents` cap; each child's model-visible request is composed by the workflow engine and its provider.

#### Token effect

Workflow accounting remains owned by the existing Session and LLM authorities; the phase runner adds no separate token store.

#### KV Cache effect

No runner-managed KV-cache behavior for workflow children.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The core coordinator must enforce Team task readiness, attempt policy, and authorization before calling this service; the runner deliberately performs no Team mutation or automatic retry.
- Artifact refs are metadata only. Independent Host artifact verification and worktree policy remain separate Dior capabilities.
- A failed Session flush is surfaced as a failed phase result; the caller must inspect the durable stream before attempting an explicit recovery.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
