---
description: "Private Dior-agent Host capability for executing one already-authorized graph node through a bounded leader turn and the workflow engine."
kind: "package-reference"
---

# Dior-agent node runner

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-dior-node-runner` is a private experimental Host capability for executing one already-authorized Dior-agent GraphSpec node. The core coordinator supplies the exact live `Agent`, Team task id, node id and `DiorNodeKind`, objective, optional node instructions, immutable `DiorProviderProfileSnapshot`, input artifact references, and explicit bounds. The runner accepts any node kind at any graph position, more than once; nothing here is a fixed phase sequence.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The service exposes `ctx.diorNodeRunner`. A start validates every field before touching the Session or provider registry, appends a log-only `dior/node-run` start event, and requires a successful Session flush. It starts one bounded leader through `ctx.subagents.start`, using the node profile's model and reasoning effort to generate the workflow.

A profile names a provider **kind** — `claude-code`, `codex`, or `deepseek` — which is contract vocabulary, not a registry name. The `providerDispatch` config is a list of `{ kind, duty, provider }` rules, where the duty is the executing node kind's own `NODE_CONTRACTS` duty. That split is what lets one kind serve a read-only audit under one set of permissions and a writing `execute` under another. Configured rules fail closed: a pair none of them names raises `DIOR_PHASE_PROVIDER_UNMAPPED` before any provider start, never falling back to the kind name. Two rules for one pair are rejected at load rather than resolved by order. When no rule is configured — the field omitted, or an empty list — the kind name is used as the provider name, which is what direct-construction tests and a deployment that registers under the kind vocabulary rely on. `NODE_CONTRACTS` supplies the leader's duties per `DiorNodeKind`: `execute` is the one kind whose contract permits editing files, and every other kind is read-only. The leader's final text must contain exactly `{ meta, script, args }`; one `json` fence is tolerated, while surrounding prose, unknown workflow keys, cycles, and byte/item-limit violations are rejected before `ctx.workflowEngine.start`.

Every child inherits the node's single route, enforced in two places. A generated script whose source text names `provider`, `model`, or `reasoningEffort` is rejected at parse time with `DIOR_PHASE_ROUTE_OVERRIDE`, and no workflow starts. That check reads source text, so it cannot see a key the script builds at runtime; the runner therefore starts every workflow with `childRouteLocked`, under which the engine rejects a route option found in the resolved `agent()` options object — computed key, unicode escape, or spread alike — failing that call and the run. Neither path is a silent strip. The script may still start several children and synthesize their outputs.

An optional `worktreePath` on the request confines one attempt: the leader starts with that absolute directory as its `cwd`, and the workflow inherits it as `subagentCwd` so every child starts there too. A caller that isolates a mutating node passes its attempt worktree; omitting the field leaves the children in the root session's ambient workspace, which is the read-only stance. The path must be absolute, because it becomes a child process working directory and a relative one would be re-anchored to the harness launch directory. The chosen provider must advertise the `cwd` capability, or the start is refused rather than silently ignoring the confinement.

The workflow receives the same resolved provider, the node-selected model and reasoning effort as child defaults, the parent Agent, cancellation signal, and `maxTotalAgents` bound. The generated workflow and every child are constrained to the node's kind contract and its optional instructions, and the workflow returns only a decision plus a concise bounded summary. Leader and workflow handles are always disposed to quiescence. The returned holder-owned handle exposes `result`, `cancel()`, and `dispose()`; no Team task mutation, retry, or second scheduler is introduced.

Durable events retain bounded node/kind/task/attempt identities, the exact bounded objective/context text used in the leader prompt (and therefore must not carry secrets), provider profile snapshots, stop reasons, artifact digest/size metadata, and result digest/size metadata. Workflow arguments and result values are not copied into the Session log. The one exception is `leaderOutput` on the terminal event: the leader's exact parsed `{ meta, script, args }` workflow request — the workflow that actually ran — retained verbatim (bounded by the run's own script/args byte limits) plus a digest/size pair, present whenever the leader's output parsed successfully; a leader failure that never produces parseable output leaves it absent. `view()` strictly replays the root-scoped event stream, and the optional `diorNodeRuns` Session projection applies the same transition/CAS rules and ignores foreign or malformed events.

The leader's contract requires every child of a **verdict-kind** node (`audit`, `review`, `security_review`, `host_verify`) to end its reply with exactly one `decision: pass | changes_requested | blocked` line stating that child's own verdict, and the generated workflow to return that verdict unchanged, with the child's full reply text as `summary` unchanged apart from the 1800-character condensation — never a sentence the workflow writes describing what the child said, never downgrading `changes_requested` to `blocked`, and never returning `blocked` unless the child itself said so, returned null, or the review could not run at all. When the child's reply carries no `decision:` line or an unparseable one, the prompt instructs the script to `throw` rather than invent any verdict — a script observed inventing `blocked` on unmatched input, discarding the child's entire review, is exactly the fault this instruction and `dior-controller`'s matching validation rule out. `leaderOutput` is durable evidence for this whole contract: since the workflow is plumbing that can mis-map or discard a child's stated verdict, `dior-controller`'s `resolveDecision` independently checks the summary's LAST non-empty line first for a stated verdict, falling back to the first line only when the last carries none, trusts a stated verdict over a disagreeing `result.decision`, and rejects a verdict-kind node's `blocked` outright when the summary states no verdict at all.

-----

<a id="model-experience"></a>
## Model Experience

### Leader turn

#### What the model sees

The leader receives one model turn using the node profile's provider, model, and reasoning effort, plus the bounded objective/context text and the complete node-kind and workflow contract composed by `start()`. Its final text must be raw strict JSON `{ meta, script, args }` or one `json` fence containing only that object; prose is rejected before `ctx.workflowEngine.start`.

#### Token effect

The leader's one bounded turn consumes tokens accounted by the selected provider and Session under the dispatched provider name. The runner does not add a cache or token store of its own.

#### KV Cache effect

No runner-managed KV-cache behavior; provider and Session authorities own request-prefix reuse for the leader turn.

### Workflow child agents

#### What the model sees

Provider-owned child agents started by `ctx.workflowEngine.start` use the workflow engine's normal `agent()` semantics, the node-selected provider/model/reasoning defaults, and the requested `maxTotalAgents` cap. The prompt confines them to the node's kind contract and requires a self-contained summary of at most 1800 characters as the node's entire downstream deliverable, kept well under the controller's 4096-character summary retention default so compliant deliverables are never truncated.

#### Token effect

Workflow accounting remains owned by the existing Session and LLM authorities; the node runner adds no separate token store.

#### KV Cache effect

No runner-managed KV-cache behavior for workflow children.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The core coordinator must enforce Team task readiness, attempt policy, and authorization before calling this service; the runner deliberately performs no Team mutation or automatic retry.
- Artifact refs are metadata only. Independent Host artifact verification and worktree policy remain separate Dior capabilities.
- A failed Session flush is surfaced as a failed node result; the caller must inspect the durable stream before attempting an explicit recovery.
- The `DIOR_PHASE_ROUTE_OVERRIDE` check over the script's source text is a fast path, not the route guarantee: it rejects a script that writes `provider`, `model`, or `reasoningEffort` as an object key even where that would not in fact reroute a child, and it cannot see a key built at runtime. The guarantee is the `childRouteLocked` workflow start request, under which the engine rejects a route option in the resolved `agent()` options object however the key was written.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
