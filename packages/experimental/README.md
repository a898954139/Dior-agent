---
description: "The experimental group map: private prototypes and internal-only plugins excluded from official releases, for users and maintainers navigating the group."
kind: "package-group"
---

# packages/experimental

English | [中文](README.zh.md)

## Summary

The experimental group contains prototype capabilities that are not part of any official release: they run on the real harness, but their contracts can change and they carry no support promise. The group holds Agent Teams, the cross-realm Inspector, and the browser-worker runtime and image packer used by preview deployments. Use these packages to try an unreleased capability; they carry no stability promise, and released products must not depend on them.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

-----

<a id="packages"></a>
## Packages

| Package | Role | ctx key |
|---|---|---|
| [`agent-team-profile`](agent-team-profile/README.md) | Explicit source-checkout profile layer for Agent Teams | — |
| [`agent-team`](agent-team/README.md) | Named teammates with durable messages and a shared task board | `ctx.agentTeams` |
| [`agent-team-web-profile`](agent-team-web-profile/README.md) | Explicit source-checkout Web layer for Agent Teams | — |
| [`client-ui-agent-team`](client-ui-agent-team/README.md) | Team roster, task board, and teammate navigation for Web | — |
| [`client-ui-dior-agent`](client-ui-dior-agent/README.md) | Session-scoped Dior-agent board, controls, trace, and Host evidence for Web | — |
| [`client-ui-dior-tasks`](client-ui-dior-tasks/README.md) | Cross-session Dior-agent Tasks board for Web | — |
| [`command-dior-agent`](command-dior-agent/README.md) | Human `/create-task` entry point for provisioning one Dior-agent run | consumes `ctx.diorOrchestration` |
| [`dior-agent`](dior-agent/README.md) | Five-phase Dior-agent run provisioning over Goal and Agent Teams | `ctx.diorOrchestration` |
| [`dior-agent-presets`](dior-agent-presets/README.md) | Static role-scoped preset tree for Dior-agent phase agents | config tree — no ctx key |
| [`dior-agent-profile`](dior-agent-profile/README.md) | Ordered private Host layer for the complete Dior-agent runtime | — |
| [`dior-agent-web-profile`](dior-agent-web-profile/README.md) | Ordered private Web layer for the Dior-agent Client UI | — |
| [`dior-controller`](dior-controller/README.md) | Dior-agent phase control plane and Goal/Team/HostVerify coordination | `ctx.diorController` |
| [`dior-memory`](dior-memory/README.md) | Bounded untrusted memory recall and explicit learning candidates | `ctx.diorMemory` |
| [`dior-node-runner`](dior-node-runner/README.md) | Bounded leader plus workflow execution for one authorized Dior phase | `ctx.diorNodeRunner` |
| [`dior-workflow-catalog`](dior-workflow-catalog/README.md) | Six Dior-agent workflow definitions, objective selection, and bounded composition | `ctx.diorWorkflowCatalog` |
| [`dior-worktree-verifier`](dior-worktree-verifier/README.md) | Read-only Git worktree and artifact verification for HostVerify | `ctx.diorWorktreeVerifier` |
| [`inspector`](inspector/README.md) | Cross-realm CDP hub for Host debugging, Client Runtime inspection, network capture, and Cordis trees | `ctx.inspector` |
| [`tool-agent-team`](tool-agent-team/README.md) | Ten tools that let the model create, message, and coordinate teammates | registers scoped tools on `ctx.tools` |
| [`webworker-packer`](webworker-packer/README.md) | Builds the gzip-compressed VFS image consumed by the browser worker preview | library and CLI — no ctx key |
| [`webworker-runtime`](webworker-runtime/README.md) | Runs the harness plugin tree inside a dedicated browser worker | library and worker entry — no ctx key |

-----

<a id="related-documentation"></a>
## Related documentation

- [Experimental package decision](../../.agents/notes/implemented/architecture/2026-08-18-experimental-agent-teams-packages.md) — placement, release exclusion, and dependency isolation.
- [Agent Teams subsystem](../../docs/subsystems/agent-team.md) — durable Team types and the `ctx.agentTeams` service API.
- [Dior-agent subsystem](../../docs/subsystems/dior.md) — current Dior-agent service split and five-phase architecture.
- [Experimental subtree rules](AGENTS.md) — what experimental status does and does not relax.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
