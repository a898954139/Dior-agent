---
description: "私有 Dior-agent package，把一份已验证的 GraphSpec materialize 成一个 durable Goal 与每个 node 一份 Agent Teams task。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-agent

[English](README.md) | 中文

## 概述

这个私有实验性 package 依据一份已验证的 `GraphSpec` materialize 一次 Dior-agent run：建立一个 Goal，并为图上每个 node 建立一份 Agent Teams task，其 `blockedBy` 就是该 node 的 `dependsOn` 前置集合。它组合现有 Goal 与 Agent Teams service，把本次 run 的 GraphSpec（含其 profile catalog）保存为 immutable snapshot，并以 root Session 作为 replay authority。

图的形状是 data 而不是 code：node kind、依赖关系与 profile 全部来自 GraphSpec，因此线性的五 node 链与并行的 diamond 走同一条 materialize 路径。

这个阶段只建立 durable state，不启动 model turn、不执行 node，也不进行 host verification。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [Model Experience](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

`DiorOrchestrationService` 通过 `ctx.diorOrchestration` 提供。`start(agent, request)` 要求传入 exact live Agent、非空 objective、一份 `graphSpec`、一个 `repository` 与一个 `targetBranch`。

GraphSpec 会先经过 `@deepseek-ai/dsh-experimental-dior-contracts` 的 `parseGraphSpec` 验证，**发生在任何 side effect 之前**，因此被拒绝的图不会建立 Goal、Team task 或 Session event。验证通过后，`start` 追加并 flush 可恢复的 provisioning intent，建立一个 Goal，再按 topological order 为每个 node 建立 Team task，并为每份 immutable reference 做 checkpoint。每个 node 的 `blockedBy` 是其 `dependsOn` 所解析到的 task id 集合，因此互相独立的分支之间没有任何顺序约束；run 进入 `ready` 时，每个零依赖 node 都立即可被 claim。materialization 与第一个可分派 node 之间没有审批 gate。

`view(agent)` 从 Agent 的 Session event fold 当前 run，并 join 当前 Goal/Team owner view，不复制它们的 mutable facts。每份 join 后的 task 会回报 `ready`，其定义由 Team board 决定：所有阻塞前置都已完成。

### 幂等 replay

Goal 与 Team ownership 由有界的 run-id marker 绑定。每个 node 的 Team task description 内嵌 node id，使其成为该 node 的 idempotency key：resume 后的 provisioning 无论建立顺序如何都能辨认自己已提交的 task，绝不会建立第二份。recovery 会验证 exact node marker 与其预期的 blocker 集合，并扫描包含 deleted tombstone 的历史 Team task event，因此不会重建尚未 checkpoint 就被删除的 task。不会采用无关 task 或相同 user objective 的 Goal。

无效 request、重复 run、stale Agent object、缺少 service 与 provisioning failure 都会被拒绝。如果 Goal 或前面的 task 已提交后较后的 Team task 失败，呼叫拒绝前会先持久化经过清理的 failed snapshot。interrupted 或 failed run 只能用明确的 `{ id, revision }` compare-and-set reference resume。

### Run snapshot 字段

durable `dior/run` snapshot 携带 `graphSpec`、`nodes`（每个图 node 一份 `{ nodeId, taskId? }`，按 materialization order 排列）、`repository`、`targetBranch` 与可选的 `worktree`。GraphSpec、repository 与 target branch 在 intent 之后 immutable；Goal 与 worktree reference 一旦记录即 immutable。node 的 profile 存放在 GraphSpec 自己的 profile catalog，由每个 node 的 `profileId` 解析。

Failure record 与 Remote error 只使用有界的稳定文字；raw provider 或 persistence cause 只保留在 Host diagnostics，不会复制进 durable run snapshot。

### 组合

这个 package 是 private，只能放在明确的实验性组合中。请在旁边挂载 Goal、Agent Teams、Session 与 Agent service。当 `ctx.sessionProjections` 存在时，package 会自动注册保留 root Session identity 的 Session projection，因此会忽略继承而来的 foreign event；没有这个 optional service 的 headless 组合仍然有效。

Session Controller 的註冊同样使用 `ctx.inject`，與上方投影註冊相同的宣告式、不受順序影響的模式——Cordis 跨 profile 的組合順序並不保證，因此建構函式不會假設 `ctx.sessionController` 已經掛載。`ctx.inject(['sessionController'], ...)` 会在 Session Controller 可用时，將 `dior/run` 註冊为列表摘要内容（`registerContentEvent`），因此一个唯一对话内容是已完成 Dior-agent run 的工作阶段，即使从未运行任何模型轮次，也会离开工作阶段列表的 `blank` 状态——这正是 Web hero 与「New Session」两者都依赖的产品规则。至於缺少 Session Controller 的部署是否算是設定錯誤，這由真實 profile 組合測試判斷，而非建構函式拋出錯誤。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

`./invariant` companion 会针对已提交 prefix 验证每份 Dior event。

replay fold 会对持久化的图重新执行 `parseGraphSpec`，因此一份携带了 live `start` 本会拒绝之图的 log 会 fold 失败，而不是 replay 成 validator 从未接受过的 state。

`MAX_NODES`（128）低于 Agent Teams 的默认 `maxTasks`（256），因此任何通过验证的图都不可能耗尽 team 的 task 预算。这个关系在 `tests/real-team.spec.ts` 中以两个真实常量断言，而不是假定。

</details>

-----

<a id="model-experience"></a>
## Model Experience

### Run provisioning

#### What the model sees

本包本身不注册任何 model-facing tool 或 prompt。`start()` 与 `view()` 都是 Host-side service call，用来建立或读取 durable Goal/Team/Session state；这个阶段不会开启任何 model turn。node 的 title 与 instructions 是 GraphSpec data，供之后的 node-execution consumer 读取；GraphSpec 的 profile catalog 记录每个 node 的 `provider`、`model` 与 `reasoningEffort`。

#### Token effect

无。本包只建立 durable state，不消耗 model token；provider resolution 与 node execution 仍由之后的 consumer（例如 `ctx.diorNodeRunner`）负责。

#### KV Cache effect

无；本包不组装任何 model request，因此没有自己的 cache prefix 需要保留或失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **实验性与私有**——本包不进入正式发布，也不承诺稳定性。
- **仅负责 provisioning**——目前只 materialize durable Goal 与 Team state，不驱动任何 node、不开启 model turn、不执行 task，也不进行 host verification。
- **每个 root Session 只有一个 current run**——除了明确的 compare-and-set resume 之外，retry 与 control 属于 controller。
- **worktree 字段由其他 owner 写入**——本包在 durable snapshot 中携带 `worktree` 并在写入后保持其 immutable，但自己不建立、修复或清理任何 worktree。
- **没有自动 retry**——interrupted 或 failed run 只能透过明确的 `{ id, revision }` compare-and-set reference resume，没有隐式 retry。
- **图的 immutability 不可重新协商**——GraphSpec 在 provisioning intent 时即固定；换一份图就是换一次 run。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
