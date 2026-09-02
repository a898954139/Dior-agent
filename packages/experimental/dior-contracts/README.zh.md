---
description: "Dior-agent 的私有 browser-safe 契约词汇：GraphSpec DAG、artifact 与 verification receipt、append-only attempt 以及 recovery intent，每种都配有 fail-closed validator。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-contracts

[English](README.md) | 中文

## 概述

这个私有实验性 package 拥有 Dior-agent Web UI、Controller、Materializer 与 node Runner 共同使用的类型，因此没有任何一方需要保留会漂移的私有副本。它导出描述一次 Outer Workflow run 的 `GraphSpec` DAG、`ArtifactReceipt` 与 `VerificationReceipt` 溯源记录、append-only 的 `Attempt` 链，以及 crash replay 用来 probe 的 `RecoveryIntent` 记录。每种类型都配有 `parse*` validator，对 unknown field、超出上限的输入与 policy violation 一律 fail closed。本包只 import `@deepseek-ai/dsh-brand`，因此浏览器 bundle 可以直接使用。

## 目录

- [使用本包](#use-this-package)
- [GraphSpec 校验](#graphspec-validation)
- [Receipt、attempt 与 recovery](#receipts-attempts-and-recovery)
- [失败码](#failure-codes)
- [源码地图](#source-map)
- [Model Experience](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

本包不注册 Cordis service。在不受信任的输入到达的 JSON 边界上 import 并调用所需的 validator——从磁盘读取的 workflow definition、从 session log 回放的 `dior/control` payload，或某个 node 返回的 receipt。

```ts
import { parseGraphSpec } from '@deepseek-ai/dsh-experimental-dior-contracts'

declare const untrustedInput: unknown
const spec = parseGraphSpec(untrustedInput)
```

每个 validator 都返回规范化且脱离输入的值：text field 被 trim，array 被复制，结果与输入不共享任何引用。被拒绝的输入抛出携带稳定 `code` 的 `DiorContractError`；不会返回任何部分校验过的内容。

-----

<a id="graphspec-validation"></a>
## GraphSpec 校验

`GraphSpec` 是带版本的有界 DAG。`parseGraphSpec` 先校验每个 node 自身的 field，再校验整个 graph，并在发现第一处违规时拒绝：

| 检查 | 拒绝条件 |
|---|---|
| Field set | spec 或任一 node 上出现 unknown field |
| Node identity | 重复的 node id |
| Dependencies | `dependsOn` 条目指向 spec 中不存在的 node |
| Acyclicity | 任何依赖 cycle，包括 self-edge |
| Profiles | node 的 `profileId` 无法解析到 catalog 条目 |
| 强制 review | `mutating` node 下游没有非 conditional 的 review-kind node |
| Rejection routing | review node 有两个等距的 mutating ancestor |

其中两条 graph 规则需要说明理由。**conditional** node 永远不能免除 mutating node 的 review 义务：它的 trigger 可能永不触发，因此仅由 conditional node review 的 mutation 可能在未经 review 的情况下走到完成。而两个最近 mutating ancestor 等距的 review node 会被拒绝而不是被任意打破平局，因为 Controller 完全依据 graph edge 推导要重新打开的 producer——在此处任意选择会重新打开错误的 node。

这些上限是固定常量而非配置：`MAX_NODES`（128）、`MAX_EDGES`（1,024）、`MAX_PROFILES`（64）、`MAX_ID_LENGTH`（128）、`MAX_TITLE_LENGTH`（512）与 `MAX_INSTRUCTIONS_LENGTH`（16,384）。`MAX_NODES` 保持低于 Agent Teams 的 task 上限，因此有效的 spec 总能完成 materialize。

-----

<a id="receipts-attempts-and-recovery"></a>
## Receipt、attempt 与 recovery

`parseArtifactReceipt` 把一个产出文件绑定到产出它的 node 与 attempt。它的 `relativePath` 在为绝对路径、任一 segment 为 `..`、或任一 segment 为空时被拒绝；backslash 会先规范化为 forward slash，因此 Windows 风格的 escape 无法混入。digest 必须恰好是 64 个小写 hex 字符。

`parseVerificationReceipt` 记录独立 verifier 针对指定 worktree 与 head 观察到的结果——而不是被验证 node 对自己的声称。`branch` 为 `null` 表示 detached head。报告 `passed: true` 同时携带 failure code 的 outcome 会因自相矛盾被拒绝。

`parseAttempt` 强制 append-only 链：ordinal 1 不 supersede 任何内容，之后的每个 ordinal 都 supersede 其前驱，且没有 attempt 能 supersede 自身。被 reject 的 attempt 保留自己的记录；retry 是指回它的新 attempt。

`parseRecoveryIntent` 校验在外部可见的 mutation 之前立即 flush 的记录。除 `provisioning` 外每种 kind 都要求 `nodeId`，因为没有它 replay probe 无法定位要检查的 mutation。

-----

<a id="failure-codes"></a>
## 失败码

`DiorContractError.code` 是调用方据以路由的封闭 union：

| Code | 触发条件 |
|---|---|
| `DIOR_CONTRACT_INVALID_INPUT` | field 类型错误、为空、超出长度上限或是 unknown field |
| `DIOR_CONTRACT_GRAPH_CYCLE` | 存在可达的依赖 cycle |
| `DIOR_CONTRACT_GRAPH_MISSING_NODE` | `dependsOn` 条目指向不存在的 node |
| `DIOR_CONTRACT_GRAPH_DUPLICATE_NODE` | 两个 node 共用一个 id |
| `DIOR_CONTRACT_GRAPH_UNKNOWN_PROFILE` | `profileId` 无法解析到 catalog 条目 |
| `DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED` | 数量或大小越过某个 `MAX_*` 上限 |
| `DIOR_CONTRACT_GRAPH_POLICY_VIOLATION` | 未经 review 的 mutation、有歧义的 rejection routing、断裂的 attempt 链、自相矛盾的 outcome，或缺少 node 的 node-scoped intent |
| `DIOR_CONTRACT_PATH_ESCAPE` | 相对路径为绝对路径、以 `..` 逃逸，或含空 segment |
| `DIOR_CONTRACT_DIGEST_INVALID` | digest 不是 64 个小写 hex 字符 |

-----

<a id="source-map"></a>
## 源码地图

| 文件 | 角色 |
|---|---|
| [`src/types.ts`](src/types.ts) | 完整类型词汇；不含运行时代码 |
| [`src/ids.ts`](src/ids.ts) | `DiorNodeId` 与 `DiorAttemptId` branded identity |
| [`src/error.ts`](src/error.ts) | `DiorContractError` 及其封闭 code union |
| [`src/parse-helpers.ts`](src/parse-helpers.ts) | 共享的有界 text、integer、array、digest 与相对路径 primitive |
| [`src/graph-spec.ts`](src/graph-spec.ts) | GraphSpec 校验：cycle、dependency、profile、review 与 routing policy |
| [`src/phase-profile.ts`](src/phase-profile.ts) | Provider profile 校验 |
| [`src/artifact-receipt.ts`](src/artifact-receipt.ts) | Artifact 溯源校验 |
| [`src/verification-receipt.ts`](src/verification-receipt.ts) | 独立 verification 证据校验 |
| [`src/attempt.ts`](src/attempt.ts) | Append-only attempt 链校验 |
| [`src/recovery.ts`](src/recovery.ts) | 持久 recovery intent 校验 |
| [`src/invariant.ts`](src/invariant.ts) | Package invariant companion |
| [`tests/graph-spec.spec.ts`](tests/graph-spec.spec.ts) | Graph 接受、结构性拒绝、上限与两条 policy 规则 |
| [`tests/receipts.spec.ts`](tests/receipts.spec.ts) | Artifact 与 verification receipt 的接受与拒绝 |
| [`tests/attempt-recovery.spec.ts`](tests/attempt-recovery.spec.ts) | Attempt 链与 recovery intent 的接受与拒绝 |
| [`tests/primitives.spec.ts`](tests/primitives.spec.ts) | 解析 primitive、profile 与导出面 |

-----

<a id="model-experience"></a>
## Model Experience

### 模型从不直接读取的词汇

#### 模型看到什么

本包没有任何内容进入 model request。它不注册 tool、prompt 或 provider call。node 的 `title` 与 `instructions` 确实会变成 model-visible，但只在 Runner 把它们组装进自己的 request 之后；本包校验这些文本及其上限，不贡献任何自己的措辞。

#### Token 影响

不增加 token。`MAX_INSTRUCTIONS_LENGTH` 限制 Runner 每个 node 可以转发多少文本，从而限定下游 request 的开销上界，但记账属于那个 Runner。

#### KV Cache 影响

无；本包不组装 provider request，因此没有需要保留或失效的 cache prefix。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **实验性且私有** —— 本包排除在正式发布之外，不提供稳定性承诺。
- **上限是常量而非配置** —— `MAX_NODES` 及其同类是固定的，因为它们是跨进程边界共享的安全上限；需要不同取值的部署需要的是一个决策，而不是一个 config field。
- **`GraphSpec.version` 只接受 `1`** —— 依照 pre-release 立场，目前没有迁移路径：格式变更会提升 version 并拒绝旧版本。
- **校验是结构性的而非语义性的** —— 本包证明 graph 良构且符合 policy；其 instruction 能否完成 objective 是 Controller 与 reviewer 的问题。
- **`conditional` 不携带 trigger** —— 该标志把 node 标记为可能被跳过，以便 review policy 排除它；决定的谓词位于 workflow catalog。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作背景 —— 点击展开</summary>

这里的每个 export 都至少跨越一个进程或 wire 边界，这正是校验放在类型侧而非各个 consumer 侧的原因。`@deepseek-ai/dsh-brand` 是唯一允许的 import，`src` 下任何位置都没有 `node:` import；加入其中任何一个都会让直接 import 本包的 Web UI 无法使用。

</details>
