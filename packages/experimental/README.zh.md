---
description: "实验组地图：不进入正式发布的私有原型与内部专用插件，供浏览本组的用户与维护者阅读。"
kind: "package-group"
---

# packages/experimental

[English](README.md) | 中文

## 概述

实验组包含不属于任何正式发布的原型能力：它们运行在真实 harness 上，但约定可能变更，也不提供支持承诺。本组包含 Agent Teams、跨 realm Inspector，以及预览部署使用的浏览器 worker 运行时与镜像打包器。用这些包来尝试未发布的能力；它们没有稳定性承诺，已发布产品不得依赖它们。

## 目录

- [包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

-----

<a id="packages"></a>
## 包

| 包 | 职责 | ctx 键 |
|---|---|---|
| [`agent-team-profile`](agent-team-profile/README.zh.md) | Agent Teams 的显式源码 checkout profile 层 | — |
| [`agent-team`](agent-team/README.zh.md) | 具名 teammate，成员之间持久消息与共享任务板 | `ctx.agentTeams` |
| [`agent-team-web-profile`](agent-team-web-profile/README.zh.md) | Agent Teams 的显式源码 checkout Web 层 | — |
| [`client-ui-agent-team`](client-ui-agent-team/README.zh.md) | Web Team roster、任务板与 teammate 导航 | — |
| [`client-ui-dior-agent`](client-ui-dior-agent/README.zh.md) | Web 中按 Session 作用域显示 Dior-agent board、control、trace 与 Host evidence | — |
| [`client-ui-dior-tasks`](client-ui-dior-tasks/README.zh.md) | Web 中跨 session 的 Dior-agent 任务看板 | — |
| [`command-dior-agent`](command-dior-agent/README.zh.md) | 用于 provisioning 一个 Dior-agent run 的人工 `/create-task` 入口 | 消费 `ctx.diorOrchestration` |
| [`dior-agent`](dior-agent/README.zh.md) | 基于 Goal 与 Agent Teams 的五阶段 Dior-agent run provisioning | `ctx.diorOrchestration` |
| [`dior-agent-presets`](dior-agent-presets/README.zh.md) | Dior-agent phase agent 的静态 role-scoped preset tree | config tree，不使用 ctx key |
| [`dior-agent-profile`](dior-agent-profile/README.zh.md) | 完整 Dior-agent runtime 的有序私有 Host layer | — |
| [`dior-agent-web-profile`](dior-agent-web-profile/README.zh.md) | Dior-agent Client UI 的有序私有 Web layer | — |
| [`dior-controller`](dior-controller/README.zh.md) | Dior-agent phase control plane 以及 Goal/Team/HostVerify 协调 | `ctx.diorController` |
| [`dior-memory`](dior-memory/README.zh.md) | 有界 untrusted memory recall 与显式 learning candidate | `ctx.diorMemory` |
| [`dior-node-runner`](dior-node-runner/README.zh.md) | 对一个已授权 Dior phase 执行有界 leader 加 workflow | `ctx.diorNodeRunner` |
| [`dior-workflow-catalog`](dior-workflow-catalog/README.zh.md) | 六个 Dior-agent workflow definition、objective 选择与有界组合 | `ctx.diorWorkflowCatalog` |
| [`dior-worktree-verifier`](dior-worktree-verifier/README.zh.md) | HostVerify 使用的只读 Git worktree 与 artifact verification | `ctx.diorWorktreeVerifier` |
| [`inspector`](inspector/README.zh.md) | 用于 Host 调试、Client Runtime 检查、网络采集与 Cordis 树的跨 realm CDP hub | `ctx.inspector` |
| [`tool-agent-team`](tool-agent-team/README.zh.md) | 让模型创建、发消息与协调 teammate 的十个工具 | 按作用域注册工具到 `ctx.tools` |
| [`webworker-packer`](webworker-packer/README.zh.md) | 构建浏览器 worker 预览所消费的 gzip 压缩 VFS 镜像 | 库与 CLI，不使用 ctx key |
| [`webworker-runtime`](webworker-runtime/README.zh.md) | 在专用浏览器 worker 中运行 harness 插件树 | 库与 worker 入口，不使用 ctx key |

-----

<a id="related-documentation"></a>
## 相关文档

- [实验包决策](../../.agents/notes/implemented/architecture/2026-08-18-experimental-agent-teams-packages.zh.md)——位置、发布排除与依赖隔离。
- [Agent Teams 子系统](../../docs/subsystems/agent-team.zh.md)——持久 Team 类型与 `ctx.agentTeams` 服务 API。
- [Dior-agent 子系统](../../docs/subsystems/dior.zh.md)——当前 Dior-agent 服务拆分与五阶段架构。
- [实验子树规则](AGENTS.md)——实验状态放宽了什么、不放宽什么。

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
