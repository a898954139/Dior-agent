---
description: "Private Dior-agent config tree containing role-scoped software workflow presets for discovery and Creator Mode copy authoring."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-agent-presets

English | [中文](README.zh.md)

## Summary

This private experimental package contributes six Dior-agent presets to the existing Agent Presets roster. It is a data package: each preset is a directory with `preset.yml` display metadata and an `agent.cordis.yml` composition. The package adds no service, model provider, profile default, or automatic promotion path.

The package is intentionally separate from `@deepseek-ai/dsh-agent-presets`. The shipped generic presets remain unchanged; a deployment opts into this tree as an additional `dsh.configTrees` source.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Add the package's `presets/` directory to the Agent Presets roots used by the Host composition, or use the manifest declaration when building a config-tree image:

```json
{
  "dsh": {
    "configTrees": [
      { "mount": "config/dior-agent-presets", "path": "presets", "scanRoster": true }
    ]
  }
}
```

The generic roster remains the owner of discovery, mounting, metadata reads, and Creator Mode copy/delete. Every copy is a complete directory snapshot; it does not rewrite the source preset.

### Preset roster

| Preset | Capability | Guardrail |
|---|---|---|
| `software-planner` | Repository/web research and plan-mode composition | No file writes or command execution |
| `plan-auditor` | Independent repository/web review of a proposed plan | No file writes or command execution |
| `software-executor` | Workspace file, shell, search, and todo tools | Only an already approved scope; no self-modification or promotion |
| `implementation-reviewer` | Read-only evidence and acceptance review | No file writes or command execution |
| `memory-curator` | Bounded memory evidence review | Emits review candidates only; write-back needs explicit acceptance |
| `skill-evaluator` | Skill catalog and evidence review | Emits review candidates only; installation or promotion needs explicit acceptance |

The compositions use `{{model}}` in their personas so the active phase profile supplies model and reasoning choices. No composition pins a model, provider, endpoint, credential, or external executable.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The package has no runtime state. `src/index.ts` is the empty package entry and `src/invariant.ts` reserves package ownership with the standard no-runtime-invariant registration. The manifest's `dsh.configTrees` entry identifies the tree for image/config tooling; `scanRoster: true` makes its composition rows part of dependency closure discovery.

Each composition starts with the standard `persona` and `agent-instructions` rows, then adds only the tools required by that role. The executor is the only preset with mutating file and shell tools. The memory and skill presets deliberately do not mount those tools; their persona contracts describe candidate output, while explicit acceptance remains the owner of any later write or promotion.

</details>

-----

<a id="model-experience"></a>
## Model Experience

### Request context and condition

#### What the model sees

After a Host joins an agent to one of these presets — for example `software-executor` — the model sees that preset's Dior-agent persona and role-scoped tool catalog. Loading the package or discovering its files makes no model request.

#### Token effect

Preset discovery, metadata reads, Loader composition checks, and Creator Mode copies consume no model tokens. Later phase execution uses the model and reasoning selected by the deployment's phase profile.

#### KV Cache effect

Each preset establishes a stable role-specific prompt/tool prefix for the lifetime of the joined agent. Changing or copying files affects only sessions composed from a later generation.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Private and opt-in** — the package is excluded from official releases and does not alter the generic shipped roster until a profile adds its root.
- **Host dependencies** — compositions expect the deployment to provide the corresponding generic tool services; discovery can report a missing package before a session attempts to mount it.
- **Persona guardrails are not an authority** — candidate-only language narrows the role contract, while acceptance and write/promotion controls must remain in the owning Host services.
- **Directory snapshots** — Creator Mode copies preserve the source composition at copy time and do not track later source changes.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Keep this package as a static config-tree carrier. Add a runtime service only when a new Dior-agent fact has a named owner and an independently tested lifecycle; do not move generic roster behavior here.

</details>
