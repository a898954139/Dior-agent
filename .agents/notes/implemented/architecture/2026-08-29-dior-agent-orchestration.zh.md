# Agent Note: Dior-agent orchestration MVP

Status: implemented

[English](2026-08-29-dior-agent-orchestration.md) | 中文

## Problem

Dior-agent 需要一条可审阅的用户任务执行路径，但固定的 DSH 分发已经拥有实现它所需的独立能力。Goal 负责长期目标，Agent Teams 负责持久化任务 DAG，Workflow Engine 与 `ctx.subagents` 负责委派执行，Agent Presets 与 Creator Mode 负责按 Session 组合，Session log 负责持久历史，Session Query 负责关系追踪。当时缺少的是一层精简的产品策略，把这些能力连接起来，同时不把它们的所有权移到另一个运行时。

这一产品层还需要一个由人启动的任务命令、明确的阶段控制、可选择的 provider 与模型设置、对 worktree 和产出 artifact 的独立验证、有界的 memory recall，以及让用户检查进度与因果调用的浏览器投影。没有一套策略时，每个界面都可能自行创建第二套生命周期、第二个任务存储，或为 approve、retry 和完成赋予不同含义。

产品必须保持 Dior-agent 的身份。面向用户的标签、命令、文案和 UI 标题不得暴露 `jarvis-orchestration` 或 `/dev` 等内部编排名称。第一版分发必须通过现有 DSH Web UI 达到可用于桌面环境的状态，不引入 Electron 或 Tauri 原生 shell。

## Decision

Dior-agent 以十个私有 `packages/experimental/dior-*` package 的形式发布，把 provisioning、phase control、memory recall、phase execution 与 Host verification 拆分为五个服务，每个服务只拥有一类持久事实。[`docs/subsystems/dior.md`](../../../../docs/subsystems/dior.zh.md) 是当前 service 拆分与 package map 的权威来源；本笔记保留该文档未承载的产品 rationale。

### Distribution and ownership

Dior-agent 是一个私有、固定版本的 DSH 分发。其基线以仓库中固定的 DSH release 和 lockfile 为准；MVP 不 fork 或重写 DSH kernel，不改变 Agent loop，也不改变现有 core service 的含义。产品策略 package 位于 `packages/experimental/` 下，使用仓库要求的 `@deepseek-ai/dsh-experimental-*` 前缀、`private: true`，并省略 `publishConfig`。

MVP 复用以下现有所有者：

- [Goal](../../../../packages/goal/goal/README.zh.md) 与 [Goal command](../../../../packages/goal/command-goal/README.zh.md) 提供长期目标生命周期和 completion 协调。
- [Agent Teams](../../../../packages/experimental/agent-team/README.zh.md) 提供持久化任务 DAG、compare-and-set revision、任务所有权和派生任务视图。
- [Workflow Engine](../../../../packages/workflow/workflow/README.zh.md)、[Workflow tools](../../../../packages/workflow/tool-workflow/README.zh.md) 和 `ctx.subagents` 提供阶段执行与 child-agent 生命周期。
- [Agent Presets](../../../../packages/preset/agent-presets/README.zh.md) 与 Creator Mode 提供按 Session 的 composition；[`dior-agent-presets`](../../../../packages/experimental/dior-agent-presets/README.zh.md) 以纯数据形式向现有 roster 贡献六个 role-scoped preset。
- [Session](../../../../docs/subsystems/session.zh.md) 仍是 model-visible 与生命周期记录的 append-only source。
- [Session Query](../../../../packages/session-query/session-query/README.zh.md) 和 [Session Query tools](../../../../packages/session-query/tool-session-query/README.zh.md) 提供 event、lineage 和 calling trace。
- 现有 [Agent Teams Web UI](../../../../packages/experimental/client-ui-agent-team/README.zh.md) 的 task-board 与 teammate navigation 是 Dior-agent Kanban projection 的起点。

Dior policy code 通过这些 service 的 public face 调用它们，不引入第二个 task database、重复的 workflow scheduler 或并行的 trace authority。

### Fixed Dior task lifecycle

`/create-task <objective>` 是人类入口，由 [`command-dior-agent`](../../../../packages/experimental/command-dior-agent/README.zh.md) 通过 generic command registry 注册。它验证 objective，提供五个显式配置的 phase profile，并通过 `ctx.diorOrchestration` 启动一个 Dior-agent run，不开启 model turn：

```text
Plan → PlanAudit → Execute → Review → HostVerify
```

每个阶段拥有一个 Team task、一个不可变的图中位置，以及对前一阶段的显式依赖。Team task status 仍然是持久化任务状态；`ctx.diorOrchestration` provision run、Goal 和五个线性 Team task reference，`ctx.diorController` 增加解释这些状态所需的 phase-attempt、approval、block 和 verification facts。阶段只有在依赖完成且所需 approval 已记录后才能启动。retry 会在同一个 run 下创建新的 phase attempt，绝不会静默复用此前 attempt 的结果。block 必须带有原因，并会阻止下游执行，直到新的显式 control 改变状态。

Command registry 负责解析和 command 生命周期记录。`ctx.diorOrchestration` 负责 run/Goal/Team provisioning；`ctx.diorController` 负责每次 phase mutation，每次写入都使用 exact live Agent 和 durable root-Session compare-and-set revision。直接 service caller 必须得到与 command 和 UI 相同的拒绝结果；prompt 文案和 client affordance 不是 enforcement。

### Provider profiles and per-run configuration

Dior run 为每个阶段记录命名的 provider profile，以及该 attempt 实际使用的 provider、model 和 reasoning setting。默认值是由 Dior composition 所有的、经过验证的 configuration fields，而不是 execution 内部隐藏的 fallback。`ctx.diorController.updatePhaseProfile` 通过 CAS 编辑一个 pending phase 的不可变 provider profile snapshot；现有 DSH Web settings 和 model-selection surface 提供可用于桌面环境的配置路径。

每个 phase profile 记录 `providerName`、`model` 和 `reasoningEffort`，并可选携带 `bounds`（`maxTurns`、`maxTokens`、`timeoutMs`）与 `approvalPolicy`。profile snapshot 是一次 run 的 observation，不是第二个持久化 task store，也不授予重新执行旧副作用的权限。

### Safe controls and verification

面向用户的 controls 是 `start`、`retry`、`approve`、`requestChanges`、`block` 和 `cancel`，由 `ctx.diorController` 及其生成的 Remote face 暴露。它们是针对界面显示的 controller revision 的显式 CAS operations；过期 control 返回 conflict，权威状态保持不变。provider、workflow 或 verification 失败后，任何阶段都不会自动 retry。`requestChanges` 会把 review gate 的拒绝路由到其精确的上游 producer task，而不只是阻塞当前 task；`cancel` 会释放当前 Team task 并 drain holder-owned execution。

Host verification 是由 [`dior-worktree-verifier`](../../../../packages/experimental/dior-worktree-verifier/README.zh.md) 的抽象 `ctx.diorWorktreeVerifier` seam 执行的独立 read-only 检查，在 `host_verify` 阶段由 controller 携带显式配置的 workspace、worktree、repository identity、head/branch 与 artifact manifest 调用。它验证预期的 worktree identity、branch 或 revision、允许的 diff/artifact 集合、artifact 存在性与 digest，以及 run 所需的 Host readiness，并分别报告 worktree、artifact 和 Host 结果，因此 process 即使成功退出，也不能掩盖验证失败。MVP 不会隐式创建、切换、合并、修复或删除 worktree；部署会预先准备显式 worktree，而 Dior 只验证收到的那个 worktree。

Verification 通过真实 Host path 执行，并独立读取 world，而不接受 model prose 作为证据。path traversal、symlink 或 junction 替换、无所有者路径、缺失 artifact、过期 digest 和不可用 Host state 都会在不修改被检查 world 的前提下 fail closed。

### Memory recall and learning candidates

[`dior-memory`](../../../../packages/experimental/dior-memory/README.zh.md) 的 `ctx.diorMemory` 通过现有 Host filesystem 和 instruction mechanisms，从显式配置的 source 读取有界的 `MEMORY.md` 与 `USER.md`。`recall` 会把其精确的 model-visible text 追加到 log-only memory event stream，并且直到调用方显式传给 `inject` 前都不会被注入；controller 会把这段带来源归因的 untrusted text 组合进交给 phase runner 的 phase objective。Memory text 是 context，不是授权、task status 或 verification 的替代物。

在 Review 和 HostVerify 期间，controller 可以通过 `ctx.diorMemory` 的 client-safe wrapper（`createMemoryCandidate`、`listMemoryCandidates`、`acceptMemoryCandidate`、`rejectMemoryCandidate`）创建一个有界 learning candidate，每次调用都需要 `ctx.diorMemory` 自己的 CAS revision。创建过程绝不写入 memory file。只有显式的 `acceptCandidate` 才会通过现有 file capability 写回已配置 memory source；MVP 不会静默编辑 `MEMORY.md` 或 `USER.md`，不提升任意 model prose，也不把 secret 存成 learning candidate。

### Kanban and calling trace

[`client-ui-dior-agent`](../../../../packages/experimental/client-ui-dior-agent/README.zh.md) 向现有 DSH Web composition 增加 Dior-agent Kanban board、phase control、calling trace 和 Host evidence view。Kanban 从 Team task DAG 与 `ctx.diorOrchestration`/`ctx.diorController` records 派生 column、dependency state、owner、attempt、approval、block 和 verification indicators。Calling trace 从 Session log 与 Session Query 派生 stage-to-workflow-to-subagent-to-tool 以及 verification relationships，不维护并行 event graph。

UI 使用现有 Client Remote、store、slot、locale 和 settings 模式。它以 Host result 为权威，忽略过期 refresh，显示 conflict 与失败的 reload，并释放每个 registration。产品文案、accessibility name、status、formatter 和 tooltip 均由 locale 所有。所有面向用户的字符串使用 `Dior-agent`；UI、command 和用户文档不得出现 `jarvis-orchestration` 或 `/dev`。

### Package boundaries

十个已发布私有 package 的角色记录在 [`docs/subsystems/dior.md`](../../../../docs/subsystems/dior.zh.md) 中：[`dior-agent`](../../../../packages/experimental/dior-agent/README.zh.md)（run/Goal/Team provisioning）、[`command-dior-agent`](../../../../packages/experimental/command-dior-agent/README.zh.md)（`/create-task`）、[`dior-controller`](../../../../packages/experimental/dior-controller/README.zh.md)（phase control plane 与 Remote surface）、[`client-ui-dior-agent`](../../../../packages/experimental/client-ui-dior-agent/README.zh.md)（browser board、control、trace、Host evidence）、[`dior-memory`](../../../../packages/experimental/dior-memory/README.zh.md)（recall 与 learning candidate）、[`dior-phase-runner`](../../../../packages/experimental/dior-phase-runner/README.zh.md)（已授权 phase attempt execution）、[`dior-worktree-verifier`](../../../../packages/experimental/dior-worktree-verifier/README.zh.md)（本地只读 HostVerify evidence）、[`dior-agent-presets`](../../../../packages/experimental/dior-agent-presets/README.zh.md)（静态 role-scoped preset tree）、[`dior-agent-profile`](../../../../packages/experimental/dior-agent-profile/README.zh.md)（有序 Host composition）以及 [`dior-agent-web-profile`](../../../../packages/experimental/dior-agent-web-profile/README.zh.md)（Dior Client UI 的静态 Web composition）。

这些名称是仓库 experimental namespace 要求的 implementation package name。面向产品的文字和 entrypoint 使用 Dior-agent。Release package 和 app 不依赖 experimental package；显式 Dior profile 会按 opt-in composition 加载它们。

### Durable records and replay

Dior services 只增加重建 run、phase attempt、control decision、verification result 和 accepted learning candidate 所需的 typed Session event vocabulary。现有 `team/task`、`command/run`、`command/done`、workflow 和 Session Query records 继续拥有它们已经负责的事实。任何新的 model-visible input 在进入 model request 前都必须记录，任何变更的 `SessionEventMap` member 都必须 required-on-read。

Keyless replay 拥有产品场景。场景记录五阶段 task graph、安全 control paths、provider/profile 选择、per-run profile snapshot metadata、memory recall provenance、verification results、Kanban projection 输入和 calling trace。Web rendering 引用该 canonical session，而 UI-only ARIA expected output 仍放在 `apps/web/tests/expected/` 的 owner-local 目录。

## Alternatives considered

**重写 DSH kernel 或 Agent loop。** 拒绝，因为 Goal、Team task DAG、Workflow Engine、Agent Presets、Session 和 Session Query 已经提供所需的 ownership boundary。重写 kernel 会扩大 blast radius，也会让 Dior 行为无法与新的 DSH contract 区分。

**创建第二个 Kanban database。** 拒绝，因为 Team task events 与 Dior run/controller records 已经提供持久事实，而第二个 database 会引入 reconciliation、recovery 和 stale-read race。Kanban 保持为派生的 Client projection。

**现在就发布 Electron 或 Tauri shell。** 拒绝，因为现有 DSH Web UI 已经提供 desktop-ready MVP 所需的 browser、settings、Remote 和 slot surface。原生 shell 会在产品 workflow 稳定前增加 packaging、permission、update 和 platform verification 工作；Web profile 仍是未来 desktop host 可复用的 Client surface。

**大范围 upstream rebrand。** 拒绝，因为 DSH package 及其 public contract 是共享 infrastructure。Dior-agent 使用 thin policy 和 private composition，不在自身 surface 之外重命名 upstream package API 或 DSH user-facing contract。

**为每次 run 自动创建和管理 Git worktree。** 拒绝，因为 worktree 创建、branch 命名、ignored files、merge policy 和 cleanup 都是 deployment 选择，而且现有 Agent Teams decision 明确保持 shared-checkout 行为真实。Dior 验证显式 worktree 并报告不匹配，不把验证伪装成隔离；worktree creation、merge、repair、cleanup、automatic retry 与 promotion 仍是当前服务拆分之外、需要显式引入的未来能力。

**让 prompt policy enforcement phase permission。** 拒绝，因为 command、Remote caller 和 Host service 可以绕过 prompt text。`ctx.diorController` 在每次 mutation 上负责 authorization、revision、dependency、approval 和 block rule；prompt 只解释 workflow。

**自动写入每个 recall 到的 memory 或 model lesson。** 拒绝，因为 memory file 可能包含过期 instruction、private data 或恶意 text，自动写入会把 learning 变成未经审阅的副作用。Recall 有界且带 attribution；learning candidate 需要显式调用 `acceptCandidate`。

**把 control 折叠进 `ctx.diorOrchestration`，而不是独立 controller。** 在实现期间被拒绝，因为 provisioning 与 mutation 的 CAS 生命周期与失败模式不同：`ctx.diorOrchestration` 每个 run 只运行一次以建立 Goal/Team state，而 `ctx.diorController` 在 run 的整个生命周期内执行多次 CAS-serialized mutation，还包括在 crash 后恢复 owner 侧未完成的 mutation。拆分二者能让每个服务的 `view` 都能从一段精确的 event prefix 重建。

## Consequences

Dior-agent 最终以五个服务、十个 package 的形式发布，而不是最初设想的两个（`dior-agent`、`command-dior-agent`）加上泛化命名的 UI/profile package：`dior-controller` 与 `dior-memory` 成为独立 package，因为它们的 CAS revision 与 recovery 语义不同于 `ctx.diorOrchestration` 一次性的 provisioning；`dior-agent-presets` 也以独立数据 package 发布，而不是折叠进 `dior-agent`。control surface 从最初设想的四个（`start`、`retry`、`approve`、`block`）增加到六个（`start`、`retry`、`approve`、`requestChanges`、`block`、`cancel`），因为 review 拒绝需要路由到其精确的上游 producer，而不只是停止当前阶段，而且 holder-owned execution 需要一条与带原因的 block 不同的显式释放路径。

已发布 controller 上的每次 mutation 都使用 exact live Agent 和 durable root-Session CAS revision，包括在 crash 后恢复精确已提交 owner 侧 intent 的 `reconcile` operation，而不是留下含糊状态。这带来了 crash recovery 能力，代价是每次 phase control 调用都要求调用方携带当前 revision。

服务拆分让 Goal/Team ownership、phase mutation、memory recall、phase execution mechanics 与 Host verification 成为五个可独立测试、可独立演进的服务，与 [`docs/subsystems/dior.md`](../../../../docs/subsystems/dior.zh.md) 当前的架构描述一致。MVP 仍然推迟 worktree creation/merge/repair、automatic retry 与原生 desktop shell，让已发布 surface 保持可审阅，不假装这些能力已经存在。
