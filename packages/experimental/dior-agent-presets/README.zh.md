---
description: "Dior-agent 私有 config tree：提供按角色划分的软件 workflow preset，供 discovery 与 Creator Mode 复制创作使用。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-agent-presets

[English](README.md) | 中文

## 概述

这个私有实验性 package 向既有 Agent Presets roster 提供六个 Dior-agent preset。它是 data package：每个 preset 都是一个目录，包含 `preset.yml` 显示 metadata 与 `agent.cordis.yml` composition。本包不新增 service、model provider、profile default，也不提供自动 promotion 路径。

这个 package 有意与 `@deepseek-ai/dsh-agent-presets` 分开。既有 shipped generic preset 保持不变；deployment 以额外的 `dsh.configTrees` source opt in 这棵 tree。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [Model Experience](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

把本包的 `presets/` 目录加入 Host composition 使用的 Agent Presets roots，或在构建 config-tree image 时使用 manifest declaration：

```json
{
  "dsh": {
    "configTrees": [
      { "mount": "config/dior-agent-presets", "path": "presets", "scanRoster": true }
    ]
  }
}
```

generic roster 仍然拥有 discovery、mount、metadata read，以及 Creator Mode copy/delete。每次 copy 都是完整的 directory snapshot，不会改写 source preset。

### Preset roster

| Preset | 能力 | 约束 |
|---|---|---|
| `software-planner` | repository/web research 与 plan-mode composition | 不写文件、不执行命令 |
| `plan-auditor` | 独立 review 提案 plan 的 repository/web 证据 | 不写文件、不执行命令 |
| `software-executor` | workspace file、shell、search 与 todo tools | 只执行已批准 scope；不 self-modify 或 promotion |
| `implementation-reviewer` | 只读 evidence 与 acceptance review | 不写文件、不执行命令 |
| `memory-curator` | 有界 memory evidence review | 只产生 review candidate；write-back 需要 explicit acceptance |
| `skill-evaluator` | skill catalog 与 evidence review | 只产生 review candidate；installation 或 promotion 需要 explicit acceptance |

各 composition 在 persona 中使用 `{{model}}`，让 active phase profile 提供 model 与 reasoning 选择。没有任何 composition 固定 model、provider、endpoint、credential 或 external executable。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本包没有 runtime state。`src/index.ts` 是空 package entry，`src/invariant.ts` 以标准 no-runtime-invariant registration 保留 package ownership。manifest 的 `dsh.configTrees` entry 为 image/config tooling 指出这棵 tree；`scanRoster: true` 让其 composition rows 进入 dependency closure discovery。

每个 composition 都从标准 `persona` 与 `agent-instructions` rows 开始，然后只添加该角色需要的 tools。只有 executor preset 挂载可修改 file 与 shell tools。memory 与 skill preset 有意不挂载这些 tools；它们的 persona contract 描述 candidate output，而任何后续 write 或 promotion 仍由 explicit acceptance 所有。

</details>

-----

<a id="model-experience"></a>
## Model Experience

### Request context and condition

#### 模型会看到什么

Host 将 agent 加入其中一个 preset（例如 `software-executor`）后，模型会看到该 Dior-agent persona 与按角色划分的 tool catalog。加载本包或 discovery 文件不会产生 model request。

#### Token 影响

preset discovery、metadata read、Loader composition check 与 Creator Mode copy 都不消耗 model token。之后的 phase execution 使用 deployment phase profile 选择的 model 与 reasoning。

#### KV Cache 影响

每个 preset 会在 joined agent 生命周期内建立稳定的角色 prompt/tool prefix。修改或复制文件只影响之后 generation 新组装的 session。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **私有且 opt-in**——本包不进入正式 release；profile 未加入本包 root 前，不会改变 generic shipped roster。
- **依赖 Host**——composition 预期 deployment 提供对应的 generic tool service；discovery 可以先报告缺失 package，而不是等到 session mount 才失败。
- **Persona constraint 不是 authority**——candidate-only 文字收窄角色 contract，但 acceptance 与 write/promotion control 必须继续由拥有它们的 Host service 执行。
- **Directory snapshot**——Creator Mode copy 保留 copy 当时的 source composition，不追踪之后的 source 改动。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

保持本包为 static config-tree carrier。只有在新的 Dior-agent fact 有明确 owner 且具备独立 lifecycle test 时才加入 runtime service；不要在此移动 generic roster behavior。

</details>
