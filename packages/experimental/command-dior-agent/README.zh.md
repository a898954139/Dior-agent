---
description: "用于从人工斜杠命令启动已配置五阶段运行的私有实验性 Dior-agent command consumer。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-command-dior-agent

[English](README.md) | 中文

## 概述

`dsh-experimental-command-dior-agent` 恰好注册一个面向人工的命令 `/create-task`。它消费 `diorOrchestration` 服务，把完整且非空的命令输入作为运行目标，提供五个显式配置的阶段 profile，并启动一次 Dior-agent 运行而不打开模型轮次。本包是私有实验包；没有别名，也不提供面向模型的工具。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

在同一组合中挂载 Dior-agent 服务、人工命令注册表与本 consumer。命令包不会选择 provider 或 model 默认值：五个固定阶段都必须收到显式 profile。

### 最小组合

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

`diorOrchestration` 服务仍需要 Goals、Agent Teams 与 Session authority。本 command consumer 只注册入口，不添加这些服务，也不执行阶段。

### 配置

`profiles` 必须存在，并且必须恰好包含 `plan`、`plan_audit`、`execute`、`review` 与 `host_verify`。每个 profile 都要求非空的 `providerName`、`model` 与 `reasoningEffort`，还可以包含正的安全整数 `bounds`（`maxTurns`、`maxTokens` 或 `timeoutMs`）以及 `manual`、`automatic`、`required` 或 `not-required` 之一的 `approvalPolicy`。

### 命令行为

在支持命令的 UI 中输入 `/create-task <objective>`。目标送达服务前会移除两侧空白。`command/run` 刻意省略原始输入，避免未验证的目标或粘贴的 secret 被重复持久化；验证后的 Dior domain event 才是权威来源。成功结果会写出 `Dior-agent`、稳定的 run id 与 status，不包含 memory 或 artifact 内容。

空目标或仅含空白的目标返回 `Usage: /create-task <objective>`，不会调用服务。Dior business rejection 会根据 error code 返回有界且稳定的错误；raw message、路径、credential 与 control character 都不会复制到 command result。已经取消的命令会在 `command/run` 之前被拒绝，因此不会创建 command、Goal、Team 或 Dior 状态。调用方取消会通过 request signal 传达到 provisioning。HMR disposal 期间会停止新 admission，让 active handler 收到 lifecycle cancellation，并在其结算后才 unregister command。命令是直接 UI 工作：不会产生 model `turn`、`step` 或 `request` 事件。

唯一的命令名称是 `/create-task`。销毁 plugin fiber 会移除命令注册，支持 HMR 与 reload。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | Config schema、profile 解析、命令注册、lifecycle 取消与稳定结果映射 |
| [`src/invariant.ts`](src/invariant.ts) | 包自有 invariant companion；命令本身不拥有 durable event stream |
| [`package.json`](package.json) | 私有实验包 metadata 与 peer 边界 |

### 运行流程

注册表会在调用 handler 前记录不含原始 args 的 `command/run`。handler 解析完整原始输入，检查目标与 handler 前取消，然后调用 `ctx.diorOrchestration.start(agent, { objective, profiles, signal })`。Dior 服务拥有 Goal 与五个线性 Team task 的 commit，随后写入 `dior/run` snapshot。服务 promise 返回后，handler 只输出包含 run identity 与 status 的精简成功结果；注册表随后记录 `command/done`。预期的 `DiorError` 会根据 code 转为有界 command error，意外失败则继续交给 command runtime 作为 implementation failure。disposal 期间会停止 admission，并在 unregister 前等待 active handler 结算。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Dior-agent orchestration service](../dior-agent/README.zh.md)——durable 五阶段 run owner 与 provider-profile 约定。
- [人工命令注册表](../../interaction/commands/README.zh.md)——解析、生命周期事件、取消与 HMR 注册语义。
- [Agent Teams service](../agent-team/README.zh.md)——Dior-agent provisioning 使用的阶段 task authority。

-----

<a id="model-experience"></a>
## 模型体验

### 人工命令

#### 模型看到什么

本包不增加面向模型的工具或 prompt。人工 `/create-task` 命令直接启动 Dior-agent，UI 会收到写有 Dior-agent `id` 与 `status` 的简短结果。命令结果不包含 memory、artifact、provider credential 或阶段 payload。

#### Token 影响

命令不会打开模型轮次，也不会消耗模型 token。若后续 consumer 执行 Dior-agent 阶段，各阶段有自己的 provider 与 token accounting。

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
- **阶段配置静态**——五个 provider profile 在 plugin mount 时固定；调用方不能按次选择 profile。
- **只负责 provisioning**——consumer 启动 Dior provisioning，但不执行、监视、重试或取消单个阶段。
- **由验证后的目标负责持久化**——`command/run` 省略原始输入；Dior domain 在验证后拥有 normalized objective，并写入权威 run event。
- **依赖服务组合**——Goals、Agent Teams、Session persistence 及其 Dior orchestration service 必须另行组合；本包没有 fallback。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
