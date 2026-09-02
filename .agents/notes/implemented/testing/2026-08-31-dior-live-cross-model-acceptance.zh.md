# Agent Note: Dior live cross-model acceptance

Status: implemented

[English](2026-08-31-dior-live-cross-model-acceptance.md) | 中文

## Problem

每个 Dior-agent 端到端用例都是无密钥的：`DEEPSEEK_API_KEY` 为空，`llm-deepseek` 被禁用，profile 的节点 profile 指向 `deepseek` provider，而没有任何测试真正派发它。这让测试套件保持快速且可复现，这个默认值是正确的——但也意味着从未有测试证明过 Dior 节点能真正抵达一个模型。无密钥用例覆盖了派发周围的控制面，而派发本身正是它们唯一到不了的一步。

这个缺口不是理论上的。由于没有测试真正派发，从节点 profile 的 `provider` 字符串到已注册 subagent provider 的这条路径无人执行，于是路径上的一处名称不匹配一直未被发现：一次运行可以成功配置正确的图、认领 Team 任务、驱动完整控制面，却仍然启动不了任何一个模型。

此前的 live 用例确实会派发，但它是按已退休的五阶段词汇写的——`DIOR_PLAN_MODEL` 式环境变量、在 `plan → plan_audit → execute → review → host_verify` 上的 `startPhase`/`approvePhase` 循环，以及 `DiorPhaseId` 节点身份。迁移到工作流图之后这些都不复存在，因此它无法运行。

## Decision

一个带凭据的用例 `apps/cli/tests/dior-agent-live-dispatch.e2e.ts` 通过随附的私有 Dior-agent Host profile 派发真实的原生 Claude 与原生 Codex，并把一个完整的变更型工作流从 `/create-task` 一路驱动到已推送的提交。除非设置 `DSH_DIOR_LIVE_DISPATCH=1`，否则它自行跳过；一旦设置该变量而 Codex 凭据缺失，它失败而非跳过：操作者已经表明了实盘运行的意图，静默降级为不派发会把从未做过的工作报告为通过。

该用例除驱动插件外不自行组合任何东西。provider、git gateway、worktree manager、memory、node runner 和 controller 全部来自随附的 `dior-agent-profile` patch，因此这次运行证明的是操作者真正拿到的部署路径，而不是测试专用的装配。overlay 只提供该 patch 读取的环境、session 持久化根、`llm-deepseek` 禁用项以及驱动插入项。

provider 解析本身也是本次运行所证明的一部分。节点 profile 从封闭的 `claude-code` / `codex` / `deepseek` 联合中指定一个 provider 种类，而 profile 的 `providerDispatch` 映射把该种类连同执行节点的职责——由节点 kind 推导，而非由配置给出——解析为一个已注册的 provider 名称：只读 Claude 到 `dior-claude`，只读 Codex 到 `dior-codex-audit`，写入 Codex 到 `dior-codex`。该映射对未命名的组合响亮失败，因此一个映射了写入 Codex 却省略只读的部署，不可能悄悄以写权限运行审计。

角色跨 provider 拆分，使两者都真正派发、两者身份都落入持久的 attempt 链：只读的规划节点运行在 `claude-code` 上，批判与变更节点运行在 `codex` 上。`host` profile 保持 patch 固定的样子，因为 HostVerify 在 Host 内确定性执行，不触及任何模型。

拒绝循环是被驱动的，而不是被期待的。objective 要求第一次 build 尝试让产物少一行，并要求审阅者恰好因此拒绝，所以该循环出自模型自身的判断。由于模型的裁决并不确定，当审阅仍然通过时，驱动会通过 `requestChanges` 注入一次拒绝——无论哪种情况都有模型真正执行了审阅节点，而生产者的第二次 attempt 携带指向第一次的 `supersedes`。

pull request 走一个讲 `gh` argv 的 fixture 客户端而非真实 `gh`，因此随附 transport 在没有 forge 的情况下端到端运行。开真实 pull request 是单独的人工驱动运行；CI 不持有 forge 凭据。

驱动从 `ctx.diorOrchestration.view(agent)` 读取图，并在 revision 0 上 CAS 它的第一次 `startNode`，因为 controller 的持久状态由其第一次变更惰性创建，因此在配置完成后 `view()` 仍为 undefined。它依据图自身的 kind、边和 `mutating` 标记解析节点角色，而不是按位置，因此重排或新增节点的定义不会悄悄改变该用例断言的内容。

变更型 attempt 在它自己的托管 worktree、自己的任务分支上工作，因此驱动读取已接受 attempt 记录的 worktree，并把该工作树用于 HostVerify、提交和推送。仓库与托管 worktree 根并列位于同一个 workspace 目录下，因为 Host 校验器要求它所裁决的 worktree 解析在声明的 workspace 路径之内，而托管 worktree 永远不在它所切出的仓库内部。

断言读取记录下来的身份而非散文：每个已执行的模型节点都带有 leader 与 workflow run id，规划节点与变更节点带有各自声明的 provider 与 model，被重试的节点显示序号 1 未完成、序号 2 完成且 `supersedes` 指向第一次，HostVerify 记录通过的 worktree、artifact 与 host 证据以及一份通过的 `test` receipt，裸远端在该 attempt 任务分支下的 ref 等于该提交，该提交携带本次运行的 `Dior-Run` trailer 与一行 `Checks run:`，且发布的产物恰好持有所需文本。session 日志会针对凭据泄漏会携带的标记进行检查。

该用例设置 `retry: 0` 以覆盖套件级的 `retry: 2`。那份重试预算是为无密钥用例上共享密钥的瞬时配额抖动准备的；静默重跑三次真实的跨模型派发会烧掉操作者的配额，并淹没真正要紧的失败。

## Testing

`DSH_DIOR_LIVE_DISPATCH=1 pnpm run test:e2e -t live-dispatch` 运行该用例；不带该变量的同一命令跳过它。套件名称带有 `live-dispatch`，因为 vitest 的 `-t` 匹配测试名称而非文件路径。

一条声明的测试命令支撑 HostVerify 的再推导：`apps/cli/tests/fixtures/dior-live-proof-test.mjs` 检查证明产物是否恰好持有所需的最终行，否则以非零码退出，因此 gateway 观察到的是真实退出码而不是一个声称。

## Alternatives considered

**保持用例无密钥，用假 provider 断言派发。** 假 provider 证明控制面调用了某个东西，而现有无密钥用例已经证明了这一点。它无法证明节点抵达真实模型，而这正是其他用例都未覆盖的唯一一点——并且一个以规范名称注册的假 provider 会恰好掩盖促成本笔记的名称不匹配。

**让审阅模型自身的裁决成为唯一的拒绝路径。** 这是更诚实的版本，也是该用例首先尝试的做法，但一个认为故意残缺的产物可接受的模型会让运行变得不稳定而非有信息量。在模型确实执行了审阅节点之后再通过 `requestChanges` 注入，既覆盖了该循环，又不假装裁决是被强制的。

**在测试内以规范种类名称注册 provider。** 当 profile 只注册 `dior-` 前缀名称、而 node runner 把 profile 的种类原样传给 `subagents.start()` 时，没有任何节点能够派发，以种类名称重新注册这两个 provider 插件是执行该用例其余部分的唯一办法。它被短暂而有意地保留过，并带有引用每一处行号的注释，但它证明的是没有任何操作者拥有的组合。派发映射消除了这一需要，这些注册也随之移除。

**在主检出中驱动变更。** 用普通 Git 断言更简单，crash/replay 用例也确实出于自身理由这样做。但在这里它会与 controller 执行的隔离相矛盾，于是用例会断言一棵运行并未使用的树。

**硬编码图的节点 id。** 更短，但定义一被编辑，它就会悄悄停止测试它所声称的东西——此前的 live 用例正是这样变得无法运行的。

## Consequences

仓库获得了第一份 Dior 节点派发到真实模型的证明，并随之获得唯一一个能捕捉从节点 profile 到运行中 provider 这条路径上任何断裂的用例。这份覆盖消耗真实凭据与大约十到二十五分钟，因此该用例保持可选启用，并保持为本轮唯一的带凭据运行。

由于该用例只组合随附 profile，它为该 profile 把关：`dior-agent-profile` 中的 provider 派发、权限模式、git 路径、worktree 根或环境变量回归都会让它失败。这正是意图所在——它是唯一一个覆盖从节点 profile 的 provider 种类到运行中原生 provider 这条完整路径的测试。

真实 `gh` 的 pull request 创建仍在自动化之外。transport 由一个讲相同 argv 的 fixture 客户端证明，而由 forge 支撑的运行仍是人工步骤，其 URL 与脱敏 transcript 单独记录。
