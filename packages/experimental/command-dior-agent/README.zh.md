---
description: "用于选择 catalog workflow 并从人工斜杠命令启动一次运行的私有实验性 Dior-agent command consumer。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-command-dior-agent

[English](README.md) | 中文

## 概述

`dsh-experimental-command-dior-agent` 恰好注册一个面向人工的命令 `/create-task`。它消费 `diorOrchestration` 与 `diorWorkflowCatalog` 服务，从命令输入中解析出 objective 以及 `--repository`、`--target-branch` flag，根据 objective 确定性地选择 workflow，materialize 其 GraphSpec，并立即启动一次 Dior-agent run——不会出现 approval prompt。本包是私有实验包；没有别名，也不提供面向模型的工具。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

在同一组合中挂载 Dior-agent 服务、workflow catalog、人工命令注册表与本 consumer。本包自身不会选择 provider 或 model 默认值：`profiles` 是可选的，若提供，会覆盖所选 workflow 包含的每个 node 所使用的 catalog definition 自带 role profile。

### 最小组合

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

`diorOrchestration` 服务仍需要 Goals、Agent Teams 与 Session authority。本 command consumer 只注册入口，不添加这些服务，也不执行 node。

### 配置

`profiles` 是可选的。若提供，它是以 catalog profile id（`reasoning`、`critique`、`implementation`、`host`，或自定义 composition 自身的 role id）为 key 的 record；每一项都要求 `provider` 为 `claude-code`、`codex` 或 `deepseek` 之一，并附带非空的 `model` 与 `reasoningEffort`。当省略 `profiles` 时，每个 materialize 出的 GraphSpec 都使用所选 catalog definition 自带的 placeholder profile。

### 命令行为

在支持命令的 UI 中输入 `/create-task <objective> [--repository <path>] --target-branch <branch> [--workflow <name>]`。`--target-branch` 是必需的——Dior-agent 从不默认为 `main` 或 `master`。`--repository` 是可选的；省略时，repository 默认取调用 agent 当前 session workspace（`agent.session.header.cwd`），这一步在 command 边界显式读取，而不是在 orchestration service 内部默认。识别出的 flag 之外的全部内容会重新拼接为 objective，并移除两侧空白。`command/run` 刻意省略原始输入，避免未验证的 objective 或粘贴的 secret 被重复持久化；验证后的 Dior domain event 才是权威来源。

该 command 会根据 objective 确定性地选择 catalog workflow（`ctx.diorWorkflowCatalog.select`）、materialize 其 GraphSpec（`ctx.diorWorkflowCatalog.materialize`），并立即启动 run——selection 与 provisioning 之间没有 approval prompt。成功结果会写出 `Dior-agent`，并包含稳定的 run id、所选 workflow id、记录下来的 selection reason、node 数量与 run status。

`--workflow <name>` 会显式选择一个 catalog workflow，完全跳过 objective selector；记录下来的 selection reason 会写明该 workflow 是 `chosen explicitly by --workflow`。这是启动仅存在于 home 的 workflow 的唯一方式——即在 `$DSH_HOME/dior/workflows` 下撰写、objective selector 无法命名的 workflow，因为它永远只会返回 catalog 六个内置 workflow 之一。当 `--workflow` 的值不是 catalog 认识的名字时，请求会被拒绝，并返回列出已知 workflow 的有界错误，既不会调用 catalog 的 `materialize`，也不会调用 orchestration service。

空 objective、缺失 `--target-branch`、无法识别的 flag 缺少其值、重复的 flag、超长的 flag 值，或无法解析的 repository，都会在调用 catalog 或 orchestration service 之前返回有界的 usage 或校验错误。Dior business rejection 会根据 error code 返回有界且稳定的错误；raw message、路径、credential 与 control character 都不会复制到 command result。已经取消的命令会在 `command/run` 之前被拒绝，因此不会创建 command、Goal、Team 或 Dior 状态。调用方取消会通过 request signal 传达到 provisioning。HMR disposal 期间会停止新 admission，让 active handler 收到 lifecycle cancellation，并在其结算后才 unregister command。命令是直接 UI 工作：不会产生 model `turn`、`step` 或 `request` 事件。

唯一的命令名称是 `/create-task`。销毁 plugin fiber 会移除命令注册，支持 HMR 与 reload。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | Config schema、flag 解析、repository 解析、catalog selection 与 materialization、命令注册、lifecycle 取消与稳定结果映射 |
| [`src/invariant.ts`](src/invariant.ts) | 包自有 invariant companion；命令本身不拥有 durable event stream |
| [`package.json`](package.json) | 私有实验包 metadata 与 peer 边界 |

### 运行流程

注册表会在调用 handler 前记录不含原始 args 的 `command/run`。handler 将原始输入拆分为 objective 与 `--repository`/`--target-branch`/`--workflow` flag 值，在调用任何服务之前拒绝无法识别的 flag、缺少值的 flag、重复的 flag、超长的 flag 值或缺失的 `--target-branch`。它从显式 flag 或调用 agent 的 session `cwd` 解析 repository，检查 handler 前取消，然后要么调用 `ctx.diorWorkflowCatalog.select(objective)` 得到确定性的 workflow 选择，要么——当 `--workflow` 命名了一个 `ctx.diorWorkflowCatalog.list()` 报告的 workflow 时——直接以显式理由构造该 selection，若该名字未知则在调用任何服务之前拒绝。随后调用 `ctx.diorWorkflowCatalog.materialize(id, reason, profiles)` 得到已校验的 GraphSpec，以及 `ctx.diorOrchestration.start(agent, { objective, graphSpec, repository, targetBranch, signal })`。Dior 服务拥有 Goal 与逐 node 的 Team task commit，随后写入 `dior/run` snapshot；materialization 与 provisioning 之间没有 approval 步骤。服务 promise 返回后，handler 会输出包含 run id、所选 workflow id、selection reason、node 数量与 status 的精简成功结果；注册表随后记录 `command/done`。预期的 `DiorError` 会根据 code 转为有界 command error，意外失败则继续交给 command runtime 作为 implementation failure。disposal 期间会停止 admission，并在 unregister 前等待 active handler 结算。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Dior-agent orchestration service](../dior-agent/README.zh.md)——durable run owner 与其 GraphSpec/repository/target-branch 约定。
- [Dior-agent workflow catalog](../dior-workflow-catalog/README.zh.md)——六个 workflow definition、确定性 objective selector 与有界 custom composer。
- [人工命令注册表](../../interaction/commands/README.zh.md)——解析、生命周期事件、取消与 HMR 注册语义。
- [Agent Teams service](../agent-team/README.zh.md)——Dior-agent provisioning 使用的 node task authority。

-----

<a id="model-experience"></a>
## 模型体验

### 人工命令

#### 模型看到什么

本包不增加面向模型的工具或 prompt。人工 `/create-task` 命令会选择一个 workflow 并直接启动 Dior-agent，UI 会收到写有 Dior-agent `id`、所选 workflow、其 selection reason、node 数量与 run `status` 的简短结果。命令结果不包含 memory、artifact、provider credential 或 node payload。

#### Token 影响

命令不会打开模型轮次，也不会消耗模型 token。若后续 consumer 执行 Dior-agent node，各 node 有自己的 provider 与 token accounting。

#### KV Cache 影响

本命令不会创建 model request，因此不会读取或改变 model request cache。

### 父级调度与结果（间接）

#### 模型看到什么

命令注册表的直接结果由 dispatching UI 渲染。生命周期记录保持 log-only，不会插入 model history。

#### Token 影响

本命令本身不会产生可归因的 parent model input 或 output。

#### KV Cache 影响

命令不会改变 parent request prefix 或 cache。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **单一固定命令**——本包只注册 `/create-task`；别名、子命令和面向模型的 tool call 都刻意缺失。
- **不支持 custom composition**——`--workflow` 可以选择 catalog 列出的任意 workflow（内置或仅存在于 home），但不暴露 catalog 的有界 custom composer。
- **只负责 provisioning**——consumer 启动 Dior provisioning，但不执行、监视、重试或取消单个 node。
- **由验证后的目标负责持久化**——`command/run` 省略原始输入；Dior domain 在验证后拥有 normalized objective，并写入权威 run event。
- **依赖服务组合**——Goals、Agent Teams、Session persistence、Dior orchestration service 与 workflow catalog 必须另行组合；本包没有 fallback。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
