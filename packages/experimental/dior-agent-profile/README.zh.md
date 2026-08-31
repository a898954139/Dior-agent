---
description: "叠加在 dsh-base 与 Agent Teams 之上的私有 Dior-agent Host profile 层。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-dior-agent-profile

[English](README.md) | 中文

## 概述

这个私有 Host bundle 会为源码 checkout profile 添加 Dior-agent 提供方、有界 memory service、显式 worktree verifier、managed-worktree provisioning、git gateway、orchestration、node runner、controller、workflow catalog、presets 与 `/create-task` command。它应在 Web bundle 与 Host Agent Teams 层之后应用。本 patch 继承前置层的 Agent Teams 与 Workflow row，因此不会安装重复的协作或 workflow entry。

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

启动前设置所需值。provider、model 与 reasoning 值是 deployment-owned environment input，不是 package default，并且以 workflow catalog 的 role 名称——`reasoning`、`critique`、`implementation`——为 key，而不是固定的 phase 列表，因为一次 run 所 materialize 的 graph 现在取决于 catalog 对 objective 的 deterministic selection。

| 变量 | 用途 |
|---|---|
| `DIOR_REASONING_PROVIDER`、`DIOR_REASONING_MODEL`、`DIOR_REASONING_REASONING_EFFORT` | `reasoning` role（planning、synthesis、research reading） |
| `DIOR_CRITIQUE_PROVIDER`、`DIOR_CRITIQUE_MODEL`、`DIOR_CRITIQUE_REASONING_EFFORT` | `critique` role（独立的 audit、review、security review） |
| `DIOR_IMPLEMENTATION_PROVIDER`、`DIOR_IMPLEMENTATION_MODEL`、`DIOR_IMPLEMENTATION_REASONING_EFFORT` | `implementation` role（代码变更工作） |
| `DIOR_CODEX_HOME` | 专用 Codex home；包含身份验证，但不含个人 config 或 `AGENTS.md` |
| `DIOR_GIT_PATH` | `HostVerify`、managed-worktree provisioner 与 git gateway 的 commit/push/PR 操作共用的绝对 Git executable |
| `DIOR_WORKTREE_ROOT` | managed worktree 创建所在的绝对目录 |
| `DIOR_GH_PATH` | 可选的绝对 pull-request client（例如 `gh`），供 git gateway 默认 PR transport 使用 |

如果任一 role 的 provider、model 或 reasoning 值缺失，或 `DIOR_GIT_PATH`、`DIOR_WORKTREE_ROOT` 缺失，profile 会在 configuration 阶段失败——每次 run 都需要 Git 与 worktree root，所以它们与上面带 model 的 role 值一样 fail-loud，而不是留到调用时才解析。`DIOR_GH_PATH` 是刻意的例外：它是一个没有 fail-loud 包装的 bare optional passthrough。git gateway 自身已经把未配置的 pull-request client 视为合法的部署状态——只有当调用方真正请求 pull request 时，`createPullRequest` 才会以 `git-executable-invalid` fail closed，而不是在 load 时——因此没有配置 PR automation 的部署依然能使用 commit 与 push。`host` role（deterministic Host verification）在本 patch 中是固定 metadata，不读取 environment 或 model setting。Dior memory root 是 `$DSH_HOME/dior-agent`。

不带 task argument 启动 profile：

```sh
pnpm dsh --profile dior-agent
```

打开 Web UI 后，在 command input 中输入 `/create-task <objective> --target-branch <branch>`；当 run 的 repository 不是当前 session workspace 时，追加 `--repository <path>`。该 command 会根据 objective 从 catalog 中选择 workflow、materialize 其 GraphSpec，并立即启动 run，不会出现 approval prompt。

### 本层提供的功能

- 三个命名的 dormant native provider：只读审计 Codex（`dior-codex-audit`）、可写入 workspace 的执行 Codex（`dior-codex`），以及只开放只读工具的 Claude（`dior-claude`）；每个 provider 都接受 per-run model 与 reasoning override。
- `ctx.diorMemory`，root 为 `dshHomePath('dior-agent')`，支持有界的 `MEMORY.md`、`USER.md` recall 与显式接受的 learning candidate。
- `ctx.diorWorktreeVerifier`，通过必需的绝对 `DIOR_GIT_PATH` executable 独立执行只读 worktree、artifact 与 Host 检查。
- `ctx.diorWorktreeManager`，使用同一个必需的 `DIOR_GIT_PATH` 与必需的 `DIOR_WORKTREE_ROOT`，为每个 run attempt 创建并移除一个隔离的 worktree 与 task branch。
- `ctx.diorGitGateway`，使用同一个必需的 `DIOR_GIT_PATH` 执行 commit/push mutation，以及可选的 `DIOR_GH_PATH` 用于创建 pull request。
- `ctx.diorOrchestration`、`ctx.diorNodeRunner` 与 `ctx.diorController`，负责 provision 并运行 catalog selection 所 materialize 出的 GraphSpec。
- `ctx.diorWorkflowCatalog`，`/create-task` 借以选择 workflow 并 materialize GraphSpec 的纯数据 catalog；它不需要任何 configuration。
- 私有 Dior preset tree，包含 planner、auditor、executor、reviewer、memory-curator 与 skill-evaluator agent。
- `/create-task` consumer；它会选择 workflow、materialize 其 GraphSpec，并立即启动 run。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本包的运行时内容是 [`cordis.patch.yml`](cordis.patch.yml)。它只有一个 root insert，并且只添加 Dior-owned row。既有的 `agent-team-profile` 负责 Agent Teams row，base bundle 负责 Workflow row。

| 文件 | 职责 |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | 有序 Host patch 与 catalog role profile configuration |
| [`src/index.ts`](src/index.ts) | 空 module entry；patch 是运行时内容 |
| [`src/invariant.ts`](src/invariant.ts) | 静态 bundle 的 package-owned invariant companion |
| [`tests/profile.spec.ts`](tests/profile.spec.ts) | manifest、composition、expression、缺少 input、disposal 与完整 boot 覆盖 |

每个 provider row 都明确声明 registry identity，并在 provider 建立时省略 model 与 reasoning，让 materialize 出的 GraphSpec node profile 提供 per-run 值。两个 Codex provider 都使用专用的 `DIOR_CODEX_HOME`；Claude 明确不加载任何 settings tier，并禁用原生写入工具。command row 从 required environment expression 提供三个带 model 的 catalog role（`reasoning`、`critique`、`implementation`），并为 `host` 记录 deterministic metadata；本层不包含 credential 或 endpoint 值。`dior-workflow-catalog` 会在 `command-dior-agent` 之前 mount，因为 command 直接 inject 它（`ctx.diorWorkflowCatalog`）；如果 patch 组合了 command 却没有组合它依赖的 catalog，command 的 fiber 会永远处于 pending，`tests/profile.spec.ts` 的完整 boot 测试正是为了捕捉这一情况而存在。

</details>

-----

<a id="model-experience"></a>
## 模型体验

### Human command 与 node profile metadata

#### 模型会看到什么

这个 bundle 不新增 model-facing tool 或 prompt。用户在 Web UI 中启动 `/create-task`；command consumer 会选择 catalog workflow、用配置好的 role profile materialize 其 GraphSpec，并传给 Dior Host service。native provider row 在 execution consumer 开始 node 前保持 dormant。

#### Token 影响

`/create-task` 不创建 model turn，也不消耗 model token。之后的 node execution 会独立记录所选 provider 与 model。

#### KV Cache 影响

command 不创建 model request，也不会改变可重用 request prefix。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **私有源码 checkout**——这个 bundle 属于 experimental，正式 release payload 不包含它，也没有稳定的安装契约。
- **显式 environment**——三个带 model 的 catalog role 必须由 deployment 提供 provider、model 与 reasoning 值；缺失时在 Loader evaluation 阶段失败，不会选用过期 default。
- **隔离 native settings**——Codex 需要一个具有有效身份验证、但不含个人指令的专用 home；Dior 的 Claude run 不加载 user、project 或 local settings tier。
- **可选的 PR automation**——`DIOR_GH_PATH` 没有 default，也没有 fail-loud 检查；省略它的部署依然能通过 gateway 执行 Git commit 与 push，但一旦有调用方请求 pull request，创建就会以 `git-executable-invalid` fail closed。
- **无 approval gate**——`/create-task` 会选择 workflow、materialize 并立即开始 provisioning；最先 ready 的 node 无需 human approval 步骤即可派发。
- **worktree 生命周期只负责 provisioning**——`ctx.diorWorktreeManager` 会在 `DIOR_WORKTREE_ROOT` 下为每个 run attempt 创建并移除一个隔离的 worktree 与 task branch；Host verification 会独立检查 provisioning 产生的 worktree，本身不会创建、切换、合并、删除或隔离 worktree。
- **共享 authority**——Agent Teams、Workflow、Session 与 Web UI 行为仍由前置 bundle 及其 component package 所有。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

这个 profile 有意保持 Host-only。在本层之后添加 Agent Teams 与 Dior Web profile layer，即可挂载对应的 browser presentation。

</details>
