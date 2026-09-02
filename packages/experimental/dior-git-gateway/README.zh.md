---
description: "私有 Dior-agent git 网关：运行的自动提交、任务分支推送与拉取请求，每项都先探测后执行，另加独立的测试重推导与安全触发器评估。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-git-gateway

[English](README.md) | 中文

## 概述

这个私有实验包拥有 Dior-agent 对某次尝试工作树运行的每一条命令。它在 `subprocess` 能力之上注册 `ctx.diorGitGateway`，提供五个操作：`commit` 创建本次运行的自动提交，`push` 发布任务分支，`createPullRequest` 打开拉取请求，`verifyTests` 独立重推导节点的测试结果，`securityTriggers` 报告某次改动触发了哪些评审触发器。命令以显式 argv 启动，绝不经由 shell；本包不包含任何合并、发布或删除分支的操作。

其中贯穿两条规则。节点自身的声明永远不会成为证据：回执的判定来自本网关自己观察到的结果，提交信息中的 `Checks run:` 列表也只根据交给它的回执来构建。并且每一个对外可见的变更操作都先探测后执行，因此崩溃后的重启会观察实际发生了什么，而不是重复执行一遍。

## 目录

- [为何由本包承担测试重推导](#why-this-package-owns-test-re-derivation)
- [使用本包](#use-this-package)
- [矛盾规则](#the-contradiction-rule)
- [提交、推送与拉取请求](#commit-push-and-pull-request)
- [先探测后执行的恢复](#probe-then-act-recovery)
- [安全触发器](#security-triggers)
- [持久事件](#durable-events)
- [配置](#configuration)
- [失败码](#failure-codes)
- [源码索引](#source-map)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="why-this-package-owns-test-re-derivation"></a>
## 为何由本包承担测试重推导

HostVerify 独立重推导五项内容。`dior-worktree-verifier` 覆盖其中四项——git 状态、工作树状态、工件摘要与非预期路径——并且按契约保持只读，因此它永远不能运行命令。测试重推导是第五项，它需要执行命令，因此落在这里：本包是唯一被允许对尝试工作树运行命令的 Dior 包。

这一分离决定了回执的含义。声称“我的测试通过了”的节点只是给出了一个声明；本包给出的是证据，因为它自己运行命令并读取退出码。

<a id="use-this-package"></a>
## 使用本包

在挂载 subprocess provider 的同时挂载本地 provider，然后调用该服务：

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { DiorAttemptId } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type {} from '@deepseek-ai/dsh-experimental-dior-git-gateway'

declare const ctx: Context
declare const head: string
declare const attemptId: DiorAttemptId
const verified = await ctx.diorGitGateway.verifyTests({
  worktreePath: '/managed/worktrees/run-1-attempt-1',
  repoIdentity: '/repo/.git',
  branch: 'dior/task/run-1/attempt-1',
  head,
  command: ['/usr/local/bin/node', '--test'],
  attemptId,
  claim: { passed: true },
  timeoutMs: 300_000,
})
```

`command` 是 argv 数组，绝不是 shell 字符串。第 0 个元素是精确的绝对可执行文件路径，在启动前以及紧接启动之前都会检查其可执行位；不经由 `PATH` 解析，任何元素都不会被 shell 解释。

结果携带 `receipt`、网关所做的 `observation` 以及有界的 `failures`。`observation.stdout`/`stderr` 会经过与失败诊断相同的脱敏处理，因此测试命令打印出的凭据不会泄露。从未产生观察结果的请求返回 `receipt: null`，因此调用方绝不会把”无法验证”读成”验证为通过”。

<a id="the-contradiction-rule"></a>
## 矛盾规则

`receipt.outcome.passed` 只由一个输入推导而来：观察到的退出码。非零退出或死于信号的进程永远不会通过。

随后节点的 `claim` 会与该推导结果比对，分歧在**两个**方向上都失败关闭：

| 节点声明 | 网关观察 | 回执 | 失败码 |
|---|---|---|---|
| passed | exit 0 | `passed: true` | — |
| passed | non-zero | `passed: false` | `test-command-failed`、`test-claim-contradiction` |
| failed | non-zero | `passed: false` | `test-command-failed` |
| failed | exit 0 | `passed: false` | `test-claim-contradiction` |

声称通过但本次运行失败，属于夸大结果；声称失败但本次运行通过，说明节点报告了其自身工作树无法复现的情况。两种情况下节点的自述都不可信，因此回执不通过。

截断的记录方式不同，因为它描述的是所捕获的输出而非判定结果：`TestObservation.truncated` 始终报告该事实，而 `test-output-truncated` 只在结果本已失败时才加入回执。通过的回执不得携带任何失败码——`parseVerificationReceipt` 会拒绝该组合——因此在通过结果上记录截断会把有效的通过变成被拒绝的回执。

<a id="commit-push-and-pull-request"></a>
## 提交、推送与拉取请求

三个变更操作按此顺序运行，每一个都返回类型化结果而非抛出异常。任一步骤失败都会终止本次运行：controller 将其读作 `blocked{reason:'git-failure'}`，不存在“拉取请求失败但运行仍算完成”这种部分成功路径。

**`commit`** 在尝试工作树中创建本次运行的自动提交。提交信息遵循 Lore 协议：

```
feat(gateway): add the change

This change was produced by a Dior-agent node, with the prose
body wrapped to the configured column.

Checks run:
- test: passed
- typecheck: passed

Dior-Run: run-1/attempt-1
```

`Checks run:` 列表由 `gates` 构建，一个 gate 没有观察到它的 `VerificationReceipt` 就不能出现在其中——请求会把两者配对，校验会拒绝缺少回执或回执不带判定结果的 gate。没有任何路径能接受纯文本的 gate，因此提交信息永远不会断言一个未产生证据的检查项。

暂存采用允许列表机制。只暂存 `expectedPaths` 中恰好列出的路径，允许列表之外的脏路径会使操作以 `unexpected-paths` 失败，而不是被一并卷入提交。

**`push`** 将工作树自己的分支发布到配置的远端。请求同时给出分支与 head，使网关能够拒绝不匹配的情况，而不是让调用方借此重定向推送；这条通路上没有强制变体：远端停在不同提交上会被报告为 `remote-diverged`，绝不会被覆盖。

**`createPullRequest`** 打开一个从任务分支指向目标分支的请求，其正文以根据所提供回执构建的证据摘要结尾。传输层是一个可替换的接缝：测试使用替身，部署环境可以替换为另一个客户端；默认实现通过经过校验的配置中精确的绝对路径 `pullRequestClientPath` 来 shell out。任何实现都不得添加合并操作。

<a id="probe-then-act-recovery"></a>
## 先探测后执行的恢复

每个变更操作先写入一条 `dior/git` 意图，再询问该变更是否已经发生，只有答案为否时才会真正执行。这正是重启得以安全的原因：意图已落盘但尚未执行之间发生的崩溃，会让实际状态而非日志成为权威依据。

| 操作 | 探测 | 探测发现已存在时的恢复动作 |
|---|---|---|
| `commit` | 此分支上是否有解析出的 **trailer** 为 `Dior-Run: <runId>/<attemptId>` 的提交 | 报告该提交，不创建任何内容，`alreadyPresent: true` |
| `push` | 远端引用是否已停在本地 head | 不发送任何内容，`alreadyPresent: true` |
| `createPullRequest` | 通过传输层查询是否已有从该分支发出的开放请求 | 返回其 URL，不打开新请求 |

提交探测被有意放在允许列表检查*之前*运行。提交后发生的崩溃可能会在工作树中留下后续、无关的改动，而一次被恢复的提交必须仍被识别出来，不能因为一个它从未暂存过的脏路径而被拒绝。

提交探测按位置匹配 trailer，绝不按消息文本匹配。`--grep` 只用于收窄遍历范围，只有当 git 把 `Dior-Run: <runId>/<attemptId>` 解析为该提交的 trailer 时才算命中——因此仅仅在正文中写出该行，无法让某次 attempt 跳过一个它从未做过的提交。校验在写入端封住同一个缺口：包含 `Dior-Run:` 行的正文段落会被拒绝。

<a id="security-triggers"></a>
## 安全触发器

`securityTriggers` 是纯函数：它读取本次尝试改动的仓库相对路径以及其差异中**新增**的行，并报告七个 FR-VER-2 类别中哪些被触发——`auth`、`credentials`、`filesystem-boundary`、`external-api`、`database`、`user-input`、`cryptography`。

节点的目标文本不是输入项，严格键检查会拒绝传入该字段的调用方，而不是默默忽略它。一个声称自己只是在改文档的节点绝不能凭这段说辞绕过评审，一个从未提及凭据的节点在改动凭据时依然必须触发。

被删除的差异行不算证据：删除是改动停止做的事情，扫描它只会让评审因为它本该捕获的那次移除而被触发。

每一组模式都可以通过 `config.securityTriggers` 按部署调整。在其中命名的类别会整体替换该类别的默认值而非与之合并，因此某次部署可以收窄一个触发器，而不仅仅是放宽它。网关只负责报告命中；激活有条件的 `security_review` 节点属于 controller 的职责。

<a id="durable-events"></a>
## 持久事件

两类仅写日志的会话事件，在调用方传入 `Agent` 时追加：

- **`dior/git`** ——每个变更阶段一条记录。`intent` 记录在执行前写入，携带 `RecoveryIntent`，其中的 `idempotencyKey` 是重启探测所依据的对象；`outcome` 记录携带观察到的提交 id、已发布的引用或拉取请求 URL，失败时则携带失败码。失败的变更操作会记录其失败，而不是留下一条读者可能误认为成功的空意图。
- **`dior/worktree`** ——网关在工作树中观察到的内容：路径、分支、head、节点与尝试标识、脏路径，以及任何落在该操作允许列表之外的路径。

提交信息正文、差异内容与命令输出都不会被复制进这两类负载中的任何一个。

<a id="configuration"></a>
## 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `maxOutputBytes` | 65536 | 从 stdout 与 stderr 各自保留的字节数。 |
| `timeoutMs` | 300000 | 默认整体操作超时；单个请求可将其调低。 |
| `graceMs` | 3000 | 终止与静默的宽限时间。 |
| `maxCommandArgs` | 64 | 接受的 argv 元素数量。 |
| `maxCommandBytes` | 8192 | 接受的 argv 总字节长度。 |
| `gitPath` | — | 精确的绝对 Git 可执行文件路径。无默认值：部署环境运行哪个 Git 不是本包可以猜测的事。三个 Git 操作各自在其入口拒绝未配置的路径，这是该要求成为现实约束的最早时点；`verifyTests` 不需要它。 |
| `pullRequestClientPath` | — | 默认传输层使用的精确的绝对拉取请求客户端路径。当调用方提供自己的传输层时，留空是合法的。 |
| `commitBodyColumns` | 72 | 提交正文文本换行所依据的列宽。 |
| `maxStagedPaths` | 1024 | 一次提交可暂存的仓库相对路径数量。 |
| `securityTriggers` | 七组默认值 | 按类别划分的路径与内容模式来源；命名的类别会替换其默认值。 |
| `maxDiffScanBytes` | 1048576 | 用于内容匹配扫描的差异文本量。 |

<a id="failure-codes"></a>
## 失败码

`invalid-input`、`path-not-absolute`、`path-traversal`、`worktree-not-found`、`command-not-executable`、`verification-failed`、`spawn-failed`、`output-overflow`、`host-unavailable`、`cancelled`、`timeout`、`quiescence-timeout`、`git-executable-invalid`、`git-failed`、`git-output-invalid`、`unexpected-paths`、`nothing-to-commit`、`remote-diverged`、`transport-failed`、`transport-output-invalid`。

`verification-failed` 携带回执：命令已运行，其结果与声明不符或本身失败。其他每个失败码都意味着不存在回执。

对于三个变更操作，上述每个失败码在状态转换上都是终止性的——controller 会把其中任意一个都映射到 `blocked{reason:'git-failure'}`。这些区分对诊断运行的读者有意义，而不是影响状态转换本身：`unexpected-paths` 表示工作树中存在提交未被允许暂存的内容，`nothing-to-commit` 表示工作树中根本没有内容，`remote-diverged` 表示另一个写入方移动了远端分支，`git-output-invalid` 表示 Git 返回了本网关无法解释、因而不会据以行动的内容。

<a id="source-map"></a>
## 源码索引

| 路径 | 内容 |
|---|---|
| `src/index.ts` | `DiorGitGateway` Service Definition、`LocalGitGateway` provider、意图、事件、销毁逻辑。 |
| `src/operations.ts` | 先探测后执行的提交、推送与拉取请求创建。 |
| `src/commit-message.ts` | Lore 消息协议：主题行、换行后的正文、以回执为依据的检查列表、运行尾注。 |
| `src/security-triggers.ts` | 纯函数式触发器评估以及七组默认模式集合。 |
| `src/transport.ts` | 默认的、基于客户端的拉取请求传输层。 |
| `src/git.ts` | 有界的 Git 调用、经过清理的子进程环境，以及输出解析。 |
| `src/verify-tests.ts` | 命令执行、有界输出读取与回执推导。 |
| `src/validation.ts` | 失败关闭的配置与请求校验；argv 与可执行文件检查。 |
| `src/errors.ts` | 封闭的失败类与先限界后脱敏的诊断信息。 |
| `src/lifecycle.ts` | 取消分类与有界的进程树等待。 |
| `src/types.ts` | 公开的请求、结果、观察与失败词汇。 |

<a id="model-experience"></a>
## 模型体验

### 间接的 git 证据与验证

#### 模型看到什么

本包本身不注册任何 model-facing tool、prompt 或 provider request。Dior-agent controller 会调用这些操作，并将其返回结果记录到节点上；模型看到的是由 controller 组装的运行摘要——提交、已推送的分支、拉取请求 URL、验证结果——而永远不是本包的原始命令或诊断信息。提交信息与拉取请求正文是值得单独说明的例外：这两者都是本包渲染、并会被人后续阅读的文本，且两者的构建方式都保证一项检查只有在存在对应回执时才能出现在其中。

#### Token 影响

本包不新增任何 token。它的结果是体量小且固定的记录——一个提交 id、一个引用、一个 URL、一个回执的判定结果与有界的失败码列表。捕获的命令输出留在 `TestObservation` 中，差异内容留在触发器证据中；两者都不属于 controller 转发出去的结果，因此冗长的测试运行或庞大的差异都不会增大模型所读取的内容。

#### KV Cache 影响

无；本包既不组装也不发送 provider request，因此没有自己的 cache prefix 需要保留或失效。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **`verifyTests` 的结果不会被记录到日志中。** 三个变更操作会写入 `dior/git` 与 `dior/worktree` 记录，但验证回执是返回给调用方而非追加到这里；记录它所收到的回执、并将其与所属节点关联起来，属于 controller 的职责。
- **push 的探测只比较分支 head。** 它回答的是“远端是否已经停在这个提交上”，这正是恢复逻辑所需要的。它不比较对象内容，因此一个被重写指向不同提交的远端引用只会被报告为分叉，而不会得到更进一步的描述。
- **触发器证据按类别设有上限。** 一次改动如果命中数百个匹配路径，只会报告其中前 `MAX_TRIGGER_EVIDENCE` 条。`triggered` 判定结果不受影响，只有保留下来的证据列表会被截断。
- **所声明的命令被信任为正确的命令。** 本包验证的是某个命令确实运行过以及它返回了什么，而不是该命令确为项目真正的测试套件。命令的选择属于工作流定义。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>面向维护者的工作背景 —— 点击展开</summary>

provider 在启动进程前会再次校验可执行文件，而不仅仅在请求校验时校验一次：该文件可能在两个时刻之间被替换，而如此陈旧的检查只是装饰。

输出读取会拒绝这样的收集器：溢出到磁盘、报告非字符串值，或返回落后于自身文本的偏移量——如此不自洽的读取器不是可信的界限。而仅仅超出上限的读取则不同：它被记录为截断，因为真实的测试套件必然会产出超过任何上限的输出，而退出码仍然具有权威性。

</details>
