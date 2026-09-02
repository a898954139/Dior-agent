---
description: "Mount the private Dior-agent Kanban and controls in a source-checkout Web profile."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-dior-agent-web-profile

English | [中文](README.zh.md)

## Summary

This private Web layer mounts the Dior-agent node board, dependency DAG view, node controls, calling trace, per-node settings, and the cross-session Tasks board. Add it after the base Web bundle, Host Agent Teams profile, and Host Dior-agent profile. It contains no scheduler or persistent state; the Client renders controller, Goal, Team, and Session-owned facts through the generated Remote boundary.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

From the repository checkout, compose the experimental layers in this order:

```sh
pnpm dsh plugin --profile dior-agent add @deepseek-ai/dsh-web-app
pnpm dsh plugin --profile dior-agent add ./packages/experimental/agent-team-profile
pnpm dsh plugin --profile dior-agent add ./packages/experimental/dior-agent-profile
pnpm dsh plugin --profile dior-agent add ./packages/experimental/agent-team-web-profile
pnpm dsh plugin --profile dior-agent add ./packages/experimental/dior-agent-web-profile
```

The inserted `ui-dior-agent` row mounts `@deepseek-ai/dsh-experimental-client-ui-dior-agent`. The inserted `ui-dior-tasks` row mounts `@deepseek-ai/dsh-experimental-client-ui-dior-tasks`, the sidebar-toggled central board listing every Dior-agent run across every session.

Two replacements come with it. `workflow-worker-thread` is re-enabled: the base Web bundle disables the host workflow engine in favour of preset-owned copies, and Dior node execution needs that singleton. `dior-controller` is configured with `autoContinue: true`, which is what makes this the automatic surface — a run created from the browser advances through its whole graph and then commits, pushes, and opens its pull request without a person starting each node. The Host layer leaves that off so keyless deterministic suites can drive one node at a time. Removing this layer therefore removes both the Dior browser presentation and automatic execution.

-----

<a id="model-experience"></a>
## Model Experience

### Client Kanban and controls, indirectly

#### What the model sees

This static Web bundle adds no model prompt, request, or token usage. It mounts `@deepseek-ai/dsh-experimental-client-ui-dior-agent`, whose board and controls only call the Host controller's generated Remote, and `@deepseek-ai/dsh-experimental-client-ui-dior-tasks`, whose cross-session board derives entirely from existing Session Controller state; the model's own view of a Dior-agent run is composed entirely by the Host `dior-agent-profile` layer this bundle depends on.

#### Token effect

None. Node execution and its token accounting remain owned by the Host controller and the selected native provider.

#### KV Cache effect

None; this Client-only bundle assembles no model request and therefore has no cache prefix to preserve or invalidate.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Source-checkout only** — official release payloads exclude this experimental package.
- **Ordered composition** — the Host controller and generated Remote must exist before this Client row mounts.
- **Worker preview presets** — the repository WebWorker preview currently packs only the CLI-declared stable preset tree; Dior presets remain source-profile data until that packer accepts profile-owned config trees.
- **Web surface** — a future native desktop shell may host the same Client package; this bundle does not add Electron or Tauri.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
