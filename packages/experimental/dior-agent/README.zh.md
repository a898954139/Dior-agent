---
description: "私有 Dior-agent package，透过既有 Goal 与 Agent Teams service 把一次 run 记录为可持久化的五阶段计划。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-agent

[English](README.md) | 中文

## 概述

这个私有实验性 package 把一次 Dior-agent run 记录为可持久化的五阶段计划：`plan`、`plan_audit`、`execute`、`review` 与 `host_verify`。它组合现有 Goal 与 Agent Teams service，以 root Session 作为 replay authority，并为每个 phase 保存本次 run 的 provider profile snapshot。

第一阶段只建立 durable state，不启动 model turn、不执行任务，也不进行 host verification。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [Model Experience](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

`DiorOrchestrationService` 通过 `ctx.diorOrchestration` 提供。`start(agent, request)` 要求传入 exact live Agent、非空 objective，以及每个固定 phase 各一份 provider profile。它会先追加并 flush 可恢复的 provisioning intent，再建立一个 Goal 与五个线性相依的 Team task，为每份 immutable reference 做 checkpoint，追加完整的 `ready` snapshot，flush root Session，然后返回 join 后的 view。

`view(agent)` 从 Agent 的 Session event fold 当前 run，并 join 当前 Goal/Team owner view，不复制它们的 mutable facts。Goal 与 Team ownership 由有界的 run-id marker 绑定，recovery 会验证 exact phase marker 与前置 dependency；它也会扫描包含 deleted tombstone 的历史 Team task event，因此不会重建尚未 checkpoint 就被删除的 task。不会采用无关 task 或相同 user objective 的 Goal。无效 request、重复 run、stale Agent object、缺少 service 与 provisioning failure 都会被拒绝。如果 Goal 或前面的 task 已提交后较后的 Team task 失败，呼叫拒绝前会先持久化经过清理的 failed snapshot。interrupted 或 failed run 只能用明确的 `{ id, revision }` compare-and-set reference resume；recovery 会重用已经提交的 task prefix，不建立第二个 run。

### Profile snapshot

每份 phase profile 记录 `providerName`、`model` 与 `reasoningEffort`。可选 `bounds` 接受正数的 `maxTurns`、`maxTokens` 或 `timeoutMs` 限制；可选 `approvalPolicy` 记录 manual、automatic、required 或 not-required policy。provisioning 前会标准化并脱离 input object 的 ownership。

Failure record 与 Remote error 只使用有界的稳定文字；raw provider 或 persistence cause 只保留在 Host diagnostics，不会复制进 durable run snapshot。

### 组合

这个 package 是 private，只能放在明确的实验性组合中。请在旁边挂载 Goal、Agent Teams、Session 与 Agent service。当 `ctx.sessionProjections` 存在时，package 会自动注册保留 root Session identity 的 Session projection，因此会忽略继承而来的 foreign event；没有这个 optional service 的 headless 组合仍然有效。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

`./invariant` companion 会针对已提交 prefix 验证每份 Dior event。

</details>

-----

<a id="model-experience"></a>
## Model Experience

### Run provisioning

#### What the model sees

本包本身不注册任何 model-facing tool 或 prompt。`start()` 与 `view()` 都是 Host-side service call，用来建立或读取 durable Goal/Team/Session state；这个阶段不会开启任何 model turn。透过 `providerName`、`model` 与 `reasoningEffort` 记录的 provider profile 会以 durable snapshot 形式保存，供之后的 phase-execution consumer 读取。

#### Token effect

无。本包只建立 durable state，不消耗 model token；provider resolution 与 phase execution 仍由之后的 consumer（例如 `ctx.diorPhaseRunner`）负责。

#### KV Cache effect

无；本包不组装任何 model request，因此没有自己的 cache prefix 需要保留或失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **实验性与私有**——本包不进入正式发布，也不承诺稳定性。
- **仅负责 provisioning**——目前只建立 durable Goal 与 Team state，不驱动任何 phase、不开启 model turn、不执行 task，也不进行 host verification。
- **每个 root Session 只有一个 current run**——除了明确的 compare-and-set resume 之外，retry 与 control 会在后续 slice 实作。
- **没有自动 worktree 管理**——worktree creation、merge、repair 与 cleanup 仍属于本包之外的未来 capability。
- **没有自动 retry**——interrupted 或 failed run 只能透过明确的 `{ id, revision }` compare-and-set reference resume，没有隐式 retry。
- **Provider profile 仅供 replay**——profile 仅供 replay 记录；provider resolution 与 model execution 留给后续 consumer。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
