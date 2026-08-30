---
description: "叠加在 dsh-base 与 Agent Teams 之上的私有 Dior-agent Host profile 层。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-dior-agent-profile

[English](README.md) | 中文

## 概述

这个私有 Host bundle 会为源码 checkout profile 添加 Dior-agent 提供方、有界 memory service、显式 worktree verifier、orchestration、phase runner、controller、presets 与 `/create-task` command。它应在 Web bundle 与 Host Agent Teams 层之后应用。本 patch 继承前置层的 Agent Teams 与 Workflow row，因此不会安装重复的协作或 workflow entry。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 安装到自定义 profile

在 repository checkout 中按以下顺序添加各层。第一条命令会以 base layer 与 Web surface 初始化 `dior-agent`；之后每条命令再追加一个有序 bundle。

```sh
pnpm dsh plugin --profile dior-agent add @deepseek-ai/dsh-web-app
pnpm dsh plugin --profile dior-agent add ./packages/experimental/agent-team-profile
pnpm dsh plugin --profile dior-agent add ./packages/experimental/dior-agent-profile
pnpm dsh plugin --profile dior-agent add ./packages/experimental/agent-team-web-profile
pnpm dsh plugin --profile dior-agent add ./packages/experimental/dior-agent-web-profile
```

启动前设置所需值。model 与 reasoning 值是 deployment-owned environment input，不是 package default。

| 变量 | 用途 |
|---|---|
| `DIOR_PLAN_MODEL`、`DIOR_PLAN_REASONING_EFFORT` | 通过 `dior-claude` 执行 `plan` |
| `DIOR_PLAN_AUDIT_MODEL`、`DIOR_PLAN_AUDIT_REASONING_EFFORT` | 通过只读的 `dior-codex-audit` 执行 `plan_audit` |
| `DIOR_EXECUTE_MODEL`、`DIOR_EXECUTE_REASONING_EFFORT` | 通过 `dior-codex` 执行 `execute` |
| `DIOR_REVIEW_MODEL`、`DIOR_REVIEW_REASONING_EFFORT` | 通过 `dior-claude` 执行 `review` |
| `DIOR_CODEX_HOME` | 专用 Codex home；包含身份验证，但不含个人 config 或 `AGENTS.md` |
| `DIOR_GIT_PATH` | `HostVerify` 使用的绝对 Git executable |

如果任一 phase 的 model 或 reasoning 值缺失，profile 会在 configuration 阶段失败。`HostVerify` 使用 deterministic host metadata，不读取 model setting。Dior memory root 是 `$DSH_HOME/dior-agent`。

不带 task argument 启动 profile：

```sh
pnpm dsh --profile dior-agent
```

打开 Web UI 后，在 command input 中输入 `/create-task <objective>`。该 command 会记录一个 Dior-agent run 与五个有序 phase task，但不会开启 model turn。

### 本层提供的功能

- 三个命名的 dormant native provider：只读审计 Codex（`dior-codex-audit`）、可写入 workspace 的执行 Codex（`dior-codex`），以及只开放只读工具的 Claude（`dior-claude`）；每个 provider 都接受 per-run model 与 reasoning override。
- `ctx.diorMemory`，root 为 `dshHomePath('dior-agent')`，支持有界的 `MEMORY.md`、`USER.md` recall 与显式接受的 learning candidate。
- `ctx.diorWorktreeVerifier`，通过必需的绝对 `DIOR_GIT_PATH` executable 独立执行只读 worktree、artifact 与 Host 检查。
- `ctx.diorOrchestration`、`ctx.diorPhaseRunner` 与 `ctx.diorController`，负责固定的 `plan`、`plan_audit`、`execute`、`review` 与 deterministic `host_verify` lifecycle。
- 私有 Dior preset tree，包含 planner、auditor、executor、reviewer、memory-curator 与 skill-evaluator agent。
- `/create-task` consumer；它会建立 Goal 与固定 Team DAG，但不会开启 model turn。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本包的运行时内容是 [`cordis.patch.yml`](cordis.patch.yml)。它只有一个 root insert，并且只添加 Dior-owned row。既有的 `agent-team-profile` 负责 Agent Teams row，base bundle 负责 Workflow row。

| 文件 | 职责 |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | 有序 Host patch 与 phase profile configuration |
| [`src/index.ts`](src/index.ts) | 空 module entry；patch 是运行时内容 |
| [`src/invariant.ts`](src/invariant.ts) | 静态 bundle 的 package-owned invariant companion |
| [`tests/profile.spec.ts`](tests/profile.spec.ts) | manifest、composition、expression、缺少 input 与 disposal 覆盖 |

每个 provider row 都明确声明 registry identity，并在 provider 建立时省略 model 与 reasoning，让 Dior phase snapshot 提供 per-run 值。两个 Codex provider 都使用专用的 `DIOR_CODEX_HOME`；Claude 明确不加载任何 settings tier，并禁用原生写入工具。command row 从 required environment expression 提供四个 model phase，并为 `host_verify` 记录 deterministic metadata；本层不包含 credential 或 endpoint 值。

</details>

-----

<a id="model-experience"></a>
## 模型体验

### Human command 与 phase metadata

#### 模型会看到什么

这个 bundle 不新增 model-facing tool 或 prompt。用户在 Web UI 中启动 `/create-task`；command consumer 将配置好的五个 phase profile 传给 Dior Host service。native provider row 在 execution consumer 开始 phase 前保持 dormant。

#### Token 影响

`/create-task` 不创建 model turn，也不消耗 model token。之后的 phase execution 会独立记录所选 provider 与 model。

#### KV Cache 影响

command 不创建 model request，也不会改变可重用 request prefix。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **私有源码 checkout**——这个 bundle 属于 experimental，正式 release payload 不包含它，也没有稳定的安装契约。
- **显式 environment**——四个 model phase 必须由 deployment 提供 model 与 reasoning 值；缺失时在 Loader evaluation 阶段失败，不会选用过期 default。
- **隔离 native settings**——Codex 需要一个具有有效身份验证、但不含个人指令的专用 home；Dior 的 Claude run 不加载 user、project 或 local settings tier。
- **显式 phase control**——`/create-task` 只负责建立 run；必须由用户或受信任 Client 通过 controller 显式 start、approve、retry、block 或 cancel phase。
- **显式 worktree**——Host verification 检查给定的 worktree，不会创建、切换、合并、删除或隔离 worktree。
- **共享 authority**——Agent Teams、Workflow、Session 与 Web UI 行为仍由前置 bundle 及其 component package 所有。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

这个 profile 有意保持 Host-only。在本层之后添加 Agent Teams 与 Dior Web profile layer，即可挂载对应的 browser presentation。

</details>
