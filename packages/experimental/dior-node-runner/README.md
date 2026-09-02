---
description: "Private Dior-agent Host capability for executing one already-authorized graph node through a bounded leader turn."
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

The service exposes `ctx.diorNodeRunner`. A start validates every field before touching the Session or provider registry, appends a log-only `dior/node-run` start event, and requires a successful Session flush. It starts one bounded leader through `ctx.subagents.start`, using the node profile's model and reasoning effort. The leader is an ordinary agent on the node's fixed provider/model/reasoning profile: it does the work itself, may delegate independent sub-tasks to its own CLI's native sub-agents (Claude Code's Agent tool, Codex's `multi_agent`) and read their results, and answers directly. The harness never generates or runs a workflow script for a node; the leader's own final text is the node result.

A profile names a provider **kind** — `claude-code`, `codex`, or `deepseek` — which is contract vocabulary, not a registry name. The `providerDispatch` config is a list of `{ kind, duty, provider }` rules, where the duty is the executing node kind's own `NODE_CONTRACTS` duty. That split is what lets one kind serve a read-only audit under one set of permissions and a writing `execute` under another. Configured rules fail closed: a pair none of them names raises `DIOR_PHASE_PROVIDER_UNMAPPED` before any provider start, never falling back to the kind name. Two rules for one pair are rejected at load rather than resolved by order. When no rule is configured — the field omitted, or an empty list — the kind name is used as the provider name, which is what direct-construction tests and a deployment that registers under the kind vocabulary rely on. `NODE_CONTRACTS` supplies the leader's duties per `DiorNodeKind`: `execute` is the one kind whose contract permits editing files, and every other kind is read-only.

An optional `worktreePath` on the request confines one attempt: the leader starts with that absolute directory as its `cwd`, so it (and any sub-agent it delegates to) works only inside that checkout. A caller that isolates a mutating node passes its attempt worktree; omitting the field leaves the leader in the root session's ambient workspace, which is the read-only stance. The path must be absolute, because it becomes a child process working directory and a relative one would be re-anchored to the harness launch directory. The chosen provider must advertise the `cwd` capability, or the start is refused rather than silently ignoring the confinement.

The returned holder-owned handle exposes `result`, `cancel()`, and `dispose()`; no Team task mutation, retry, or second scheduler is introduced, and the leader is always disposed to quiescence.

Durable events retain bounded node/kind/task/attempt identities, the exact bounded objective/context text used in the leader prompt (and therefore must not carry secrets), provider profile snapshots, stop reasons, artifact digest/size metadata, and result digest/size metadata. The one exception is `leaderText` on the terminal event: the leader's exact final answer text, retained verbatim (bounded by the run's own `maxLeaderOutputBytes`), present whenever the leader completed. `view()` strictly replays the root-scoped event stream, and the optional `diorNodeRuns` Session projection applies the same transition/CAS rules and ignores foreign or malformed events.

The node result is derived from the leader's own final text: `nodeValue()` takes the leader's answer verbatim as `summary`, and reads `decision` from the last non-empty line matching `decision: pass | changes_requested | blocked` (the same rule `dior-controller` shares from `@deepseek-ai/dsh-experimental-dior-contracts`). For a **verdict-kind** node (`audit`, `review`, `security_review`, `host_verify`), the leader prompt requires that trailing line, stating the leader's own verdict — `blocked` means it could not judge at all, and a rejection is `changes_requested`. A missing or unparseable verdict line on a verdict-kind node is this node's own fault, not a verdict on the work under review, so it fails as a leader fault (`DIOR_PHASE_LEADER_FAILED`) that the controller retries, rather than resolving a guessed decision. A non-verdict-kind node performs new work rather than judging it, so a missing verdict line simply resolves to `pass`.

-----

<a id="model-experience"></a>
## Model Experience

### Leader turn

#### What the model sees

The leader receives one model turn using the node profile's provider, model, and reasoning effort, plus the bounded objective/context text and the complete node-kind contract composed by `start()`. It answers directly as plain text; it is never asked to emit a script or structured output. A verdict-kind node additionally requires the leader's last line to state its verdict.

#### Token effect

The leader's turn consumes tokens accounted by the selected provider and Session under the dispatched provider name, including any sub-agent the leader delegates to through its own CLI's native mechanism. The runner does not add a cache or token store of its own.

#### KV Cache effect

No runner-managed KV-cache behavior; provider and Session authorities own request-prefix reuse for the leader turn.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The core coordinator must enforce Team task readiness, attempt policy, and authorization before calling this service; the runner deliberately performs no Team mutation or automatic retry.
- Artifact refs are metadata only. Independent Host artifact verification and worktree policy remain separate Dior capabilities.
- A failed Session flush is surfaced as a failed node result; the caller must inspect the durable stream before attempting an explicit recovery.
- Sub-agent delegation is entirely the leader CLI's own mechanism; the runner has no visibility into it beyond the leader's own reported usage and its final text, and `maxTotalAgents` is a retained bound not enforced against that delegation.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
