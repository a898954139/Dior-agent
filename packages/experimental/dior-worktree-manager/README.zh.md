---
description: "私有 Dior-agent 托管 Git 工作树置备：每次运行尝试获得一个隔离工作树与唯一任务分支，全部经由 subprocess seam 创建、检查与移除，不使用 shell。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-worktree-manager

[English](README.md) | 中文

## 概述

这个私有实验包为每一次 Dior-agent 运行尝试提供独立的 Git 工作树与独立的任务分支，使某个节点的工作与主检出以及其他每一次尝试相互隔离。它注册 `ctx.diorWorktreeManager`，提供 `create`、`status`、`cleanup` 三个操作，基于 `subprocess` 能力实现。Git 以显式 argv 和经过清理的环境调用，绝不经由 shell；本包不包含任何合并、发布或删除分支的操作。

## 目录

- [使用本包](#use-this-package)
- [创建](#create)
- [状态](#status)
- [清理](#cleanup)
- [配置](#configuration)
- [失败代码](#failure-codes)
- [源码索引](#source-map)
- [Model Experience](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)
- [开发者说明](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

将本地 Provider 与一个 subprocess Provider 一同挂载，然后调用该服务：

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { DiorWorktreeRunId } from '@deepseek-ai/dsh-experimental-dior-worktree-manager'

declare const ctx: Context
declare const repositoryPath: string
declare const repoIdentity: string
declare const runId: DiorWorktreeRunId
const created = await ctx.diorWorktreeManager.create({
  repo: { repositoryPath, repoIdentity },
  baseRef: 'main',
  runId,
  attemptOrdinal: 1,
})
```

任何操作都不会为预期内的失败抛出异常。每个操作返回携带 `ok` 与 `failures` 数组的结果，数组元素是封闭的 `{ code, message }` 对，因此调用方基于数据分支，而不必区分异常类别。无效输入在任何文件系统或子进程工作之前即被拒绝，因此被拒绝的请求不会留下任何残留。

每个请求都声明它期望的仓库：`repositoryPath` 是主检出，`repoIdentity` 是该检出的规范 Git 公共目录。每个操作都会从 Git 重新读取二者，并在不一致时拒绝继续，因此指向另一个克隆、嵌套仓库或指向无关目录树的符号链接的调用方会被拒绝，而不是被执行。

-----

<a id="create"></a>
## 创建

`create` 从运行标识与尝试序号推导出分支与目录：

| 推导项 | 值 |
|---|---|
| 分支 | `<branchPrefix>/<runId>/attempt-<n>` |
| 目录 | `<worktreeRoot>/<runId 中 "/" 替换为 "-">-attempt-<n>` |

由于二者都携带尝试序号，**第 N+1 次尝试总是获得全新的工作树**。重试绝不会继承前一次尝试的工作目录，因此失败尝试遗留的半成品编辑或散落的构建产物不会被误认为新尝试的工作成果。

**重新创建同一次尝试会被拒绝，而不是重新打开。** 这是在两种可选语义之间的刻意选择。幂等的重新打开会把一个内容未经任何调用方验证的目录交给节点——上一次尝试可能在写入中途死亡，而静默地接管它的目录树会让未验证状态看起来像是全新开始。改为拒绝，则迫使调用方显式做出恢复决策：用 `status` 检查幸存者、用 `cleanup` 移除它，或者推进到下一个尝试序号。因此崩溃的运行通过读取来恢复，绝不通过假设。

在下列情况下创建会失败关闭：分支已存在、目标目录已以任何形式存在、base ref 未解析为提交、仓库身份不匹配，以及推导出的路径会包含主检出。`git worktree add` 返回之后，管理器会从 Git 回读新工作树的分支与 HEAD，若二者中任何一项与其请求不符则拒绝该结果。

-----

<a id="status"></a>
## 状态

`status` 报告 Git 在一个托管工作树中观察到的事实：它的身份、目录树是否干净、发生变更与未跟踪的路径，以及最为关键的部分——其中哪些路径是调用方**未**声明的。

调用方提供 `expectedPaths`，即一份相对路径允许清单。任何在其之外的变更或未跟踪路径都会进入 `unexpectedPaths`，并使结果成为带 `unexpected-paths` 失败的 `ok: false`。目录树不干净本身并非错误：声明了自己将改动什么、并且只改动了这些内容的节点会通过。失败的是未声明的变更，因为那正是工作树中发生了声明工作之外的事情的信号。

`status` 会拒绝托管根之外的路径、Git 未登记为本仓库链接工作树的路径、主检出，以及停留在游离 HEAD 上的工作树。

-----

<a id="cleanup"></a>
## 清理

`cleanup` 通过 `git worktree remove` 恰好移除一个托管工作树，随后执行 `git worktree prune`。它自身不执行任何递归文件系统删除，因此被误判的路径无法摧毁无关的目录树——Git 本身会拒绝它不认识为链接工作树的路径，也会拒绝主检出。

主检出被三重拒绝：托管根包含性检查、对任何包含该检出的目标的显式拒绝，以及 Git 自身的移除规则。

**`deleteBranch: true` 会被校验，然后被拒绝。** 这个请求字段的存在是为了让该意图可被表达并得到回应，而不是被静默丢弃，但本包不删除任何分支。`verify-dior-no-merge` 禁止在整个 Dior 产品树中出现删除分支的 Git 调用（[该门禁](../../../scripts/verify-dior-no-merge.ts)），而这条禁令在此处是正确的：任务分支是一次尝试工作成果的唯一持久记录，而创建它的那次运行并不是决定它可被丢弃的恰当行动者。分支生命周期属于集成这些工作成果的一方。

-----

<a id="configuration"></a>
## 配置

| 字段 | 含义 |
|---|---|
| `gitPath` | Git 可执行文件的精确绝对路径；必填。绝不使用 PATH 查找 |
| `worktreeRoot` | 托管工作树的创建目录的精确绝对路径；必填 |
| `branchPrefix` | 任务分支前缀，默认 `dior/task` |
| `maxOutputBytes` | 每个流的 Git 输出上限，默认 65,536 |
| `maxStatusPaths` | 单次 status 响应的变更路径上限，默认 256 |
| `timeoutMs` | 整体操作超时，默认 60,000 |
| `graceMs` | 终止与静默的宽限时间，默认 3,000 |

`gitPath` 必须是指向常规可执行文件的绝对、规范化、规范路径，并且在每次调用前重新校验——相对路径、符号链接、目录，以及加载后消失的文件，都会在挂载时或调用时明确失败。要求精确路径彻底把 `PATH` 移出了信任集合。

Git 运行时通过固定的 argv 保护项禁用了 hooks、fsmonitor、外部 diff 与分页器，并且其环境为每一个能够重定向 Git、调用辅助程序或注入配置的变量设置了墓碑值——其中包括开放式的 `GIT_CONFIG*` 变量族，按前缀清扫，因为仅 `GIT_CONFIG_PARAMETERS` 一项就能设置 `core.hooksPath`。

-----

<a id="failure-codes"></a>
## 失败代码

`WorktreeManagerFailure.code` 是一个封闭联合。诊断信息在任何脱敏模式运行**之前**先被限制到 `maxOutputBytes`，因此恶意 Provider 无法在脱敏正则内部强制触发无界分配；随后凭据与绝对主机路径会从剩余内容中被移除。

| 分组 | 代码 |
|---|---|
| 输入 | `invalid-input`、`path-not-absolute`、`path-traversal`、`path-outside-root` |
| 仓库 | `git-executable-invalid`、`not-repository`、`repo-identity-mismatch` |
| Base ref | `base-ref-unavailable`、`base-ref-mismatch` |
| 工作树 | `branch-already-exists`、`worktree-already-exists`、`worktree-path-occupied`、`worktree-not-found`、`worktree-unmanaged`、`worktree-dirty`、`unexpected-paths` |
| 执行 | `git-failed`、`git-spawn-failed`、`output-overflow`、`git-output-invalid`、`host-unavailable` |
| 生命周期 | `cancelled`、`timeout`、`quiescence-timeout` |

-----

<a id="source-map"></a>
## 源码索引

| 文件 | 职责 |
|---|---|
| [`src/types.ts`](src/types.ts) | 请求、结果与失败词汇；不含运行时代码 |
| [`src/errors.ts`](src/errors.ts) | 失败类，以及先限长后脱敏的诊断处理 |
| [`src/validation.ts`](src/validation.ts) | 失败关闭的配置与请求校验，以及名称推导 |
| [`src/git.ts`](src/git.ts) | 有界 Git 调用、环境清理与输出解析 |
| [`src/operations.ts`](src/operations.ts) | 针对真实仓库的创建、状态与清理 |
| [`src/lifecycle.ts`](src/lifecycle.ts) | 取消与子进程树静默辅助函数 |
| [`src/index.ts`](src/index.ts) | `DiorWorktreeManager` Service Definition 与 `LocalWorktreeManager` Provider |
| [`src/invariant.ts`](src/invariant.ts) | 包不变量伴生插件 |
| [`tests/worktree-manager.spec.ts`](tests/worktree-manager.spec.ts) | 针对真实临时仓库的创建、状态与清理 |
| [`tests/helpers.spec.ts`](tests/helpers.spec.ts) | 校验、诊断、输出解析、环境与生命周期 |
| [`tests/provider-faults.spec.ts`](tests/provider-faults.spec.ts) | 面对异常 Provider 或畸形 Git 输出时的失败关闭行为 |

-----

<a id="model-experience"></a>
## Model Experience

### 模型在其中工作、却从不阅读其说明的工作区

#### 模型看到什么

本包没有任何内容进入模型请求。它不注册工具，也不注册提示词。它对模型的影响是间接但真实的：它创建的工作树正是节点的文件与 shell 工具所操作的目录，因此它决定了模型能够触及的范围。这里发生的失败由 Controller 以该组件自己的措辞呈现为被阻塞的节点，而非本包的措辞。

#### Token 影响

不增加 token。诊断信息在离开本包之前已被 `maxOutputBytes` 限长，因此调用方选择转发的失败信息，若不先越过该调用方自身的上限，就无法让请求增长。

#### KV Cache 影响

无；本包不组装任何 Provider 请求，因此不持有需要保留或失效的缓存前缀。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **实验性且私有** —— 本包被排除在正式发布之外，不提供稳定性承诺。
- **删除分支不在职责范围内** —— `deleteBranch: true` 会被拒绝而非执行；原因见[清理](#cleanup)，并且分支生命周期预期由集成这些工作成果的一方负责。
- **`create` 拒绝而非重新打开** —— 从崩溃中恢复的调用方必须显式检查并移除幸存的工作树。这是刻意的；幂等的重新打开会接管未经验证的磁盘状态。
- **不提供工作树枚举** —— 已经无法追踪某次运行创建了哪些工作树的调用方，不能要求本包列出它们。这些操作按设计以单个工作树为单位；运行级别的记账属于拥有尝试链的 Controller。
- **`status` 比较路径而非内容** —— 它报告哪些路径相对允许清单发生了变更。摘要级别的产物验证是 `dior-worktree-verifier` 的职责，并且保留在那里，因为该包是只读的。
- **词法包含性检查会放行符号链接** —— 位于托管根内部却指向外部的链接可以通过路径检查，随后被规范工作树登记检查拒绝。这一拒绝是成立的，但它来自 Git 而非路径校验器。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>面向维护者的工作背景 —— 点击展开</summary>

`errors.ts` 中的顺序是承重的：`failureFor` 在把诊断信息交给脱敏正则**之前**先对其限长，因为那些模式容易发生回溯，而由 Provider 控制的兆字节级消息抵达它们是一条拒绝服务路径。如果你要改动该函数，请保持限长在先。

`git.ts` 刻意重复了 `dior-worktree-verifier` 中的 argv 保护项、环境清理与收集器校验。这两个包位于只读边界的两侧——验证器绝不能获得可变操作，而本包也绝不能成为验证器所依赖的对象——因此共享这些代码会在架构所禁止的那个方向上把它们耦合起来。

</details>
