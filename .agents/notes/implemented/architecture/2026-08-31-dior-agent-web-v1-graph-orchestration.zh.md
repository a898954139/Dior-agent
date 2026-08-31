# Agent Note：Dior Agent Web V1 —— 目录驱动的图编排与自动 Git 交付

状态：implemented

[English](2026-08-31-dior-agent-web-v1-graph-orchestration.md) | 中文

## Problem

Dior-agent MVP 只运行一种工作流：五个有序阶段以线性 Agent Teams 链供给，由 `dior-agent`、`dior-controller`、`dior-phase-runner`、`command-dior-agent` 与客户端 UI 中的阶段字面量分发控制，配有硬编码的 review-回卷-execute 映射与人工提交闸门。产品规格（`.omc/autopilot/spec.md`，AC-001–AC-024）要求六种可复用工作流定义加受限自定义组合、任意线性/并行 DAG 物化、只追加的尝试历史、每次运行隔离的工作树、含测试重推导的独立 HostVerify、图驱动的 Web UI，以及向用户指定目标分支的自动 commit、push 与 pull request —— 绝不合并，也绝不在 Git 失败后伪装完成。

## Decision

**一个规范词汇包，供所有平面消费。** `dior-contracts` 以浏览器安全类型与失败即拒的解析器拥有 `GraphSpec`、`PhaseProfile`、`ArtifactReceipt`、`VerificationReceipt`、`Attempt` 与恢复意图词汇；UI、控制器、物化器、运行器、目录与网关都导入它而不是复制形状。图策略住在解析器里：环、未知 profile、越界、路径逃逸、无无条件下游 review 的变更节点、歧义的拒绝路由祖先，全部在任何副作用之前拒绝。

**原地泛化；五阶段路径不保留。** `dior-agent` 把任何已验证的 GraphSpec 物化为一个 Goal 加每节点一个 Agent Teams 任务并带精确的 `blockedBy` 前驱集合，在首个副作用之前验证，并按节点身份幂等恢复。`dior-controller` 按 `DiorNodeKind` 分发，记录 `supersedes` 链在拒绝后仍存续的只追加 `Attempt` 链，从图边把拒绝生产者算作最近的上游变更节点，并暴露一台判别式 `runState`/`blockedReason` 机器，其仅有的停止原因是阻塞、预算耗尽、提问、git 失败与验证失败。

**工作流选择是确定性数据，不是模型调用。** `dior-workflow-catalog` 交付六个图形各异的纯数据定义，加一个结构上不可能剥除 review、HostVerify 或安全节点的受限组合器；选择器记录受限的 `selectionReason`，无匹配的目标显式回退而非猜测。每个变更定义携带一个 `conditional: true` 的 `security_review` 节点，每次运行都在场，路径/差异触发器未命中时给出未触发回执 —— 运行中禁止改图，因此条件性住在定义里。

**Git 交付是带回执背书诚实性的网关能力。** `dior-git-gateway` 以 Conventional-Commit 主题提交，`Checks run:` 列表只能列出有真实 `VerificationReceipt` 背书的闸门，推送任务分支，并经抽象传输开 PR；它绝不合并（仓库闸门 `verify-dior-no-merge` 在整个 Dior 树上拒绝 merge/deploy/force-push 操作与退役命名）。每次变更先记录持久意图再行动，恢复先探测再补做 —— 提交尾注、远端引用比对、开启 PR 查询 —— 因此意图与行动之间的崩溃重放后恰好一个效果。提交探测按位置而非文本匹配：校验会拒绝携带 `Dior-Run:` 行的提交正文段落，而探测只有在 git 把尾注解析在真正的尾注位置时才算命中，因此模型撰写的正文无法写出某次 attempt 的 key，让它跳过一个自己从未做过的提交。独立测试重推导也住在这里，因为只读的工作树校验器不得获得命令执行：声明了测试命令的 HostVerify 在尝试工作树里重跑它，与生产节点的声称有任何矛盾即失败关闭。

**UI 渲染图，而不是固定看板。** Kanban 泳道由节点状态派生、成员动态，DAG 视图渲染 `dependsOn` 边并高亮执行前沿，尝试渲染其 supersedes 链，git 证据与按类回执从控制器投影渲染（git 事实在读取时从 `dior/git`/`dior/worktree` 事件联接；回执由控制器记录，因为网关不落日志），缺失的供应商指标渲染显式不可用态，绝不是零。

**一个刻意的延期。** `/create-task` 的 `snapshots/session` 录制用例在架构上不可达：ACP 是仅自动化表面且没有命令执行方法，而快照语料禁止场景驱动插件。该命令的用户可见行为由 CLI headless E2E、六工作流矩阵与 Web 车道覆盖；两条正当解锁路径是作为产品决策的 ACP 命令 RPC，或 Web 车道快照挂具。

## Verification

仓库级 `typecheck` 与 `lint` 退出 0；experimental 树聚焦 vitest 通过 2322 个测试，每个新建与泛化包的 src 保持逐文件 100% 覆盖。四窗口崩溃/重放 E2E 在 `git_commit`、`git_push`、`pr_create` 意图落盘后及持久运行节点周围对真实 `dsh` 子进程 SIGKILL，以仓库与裸远端状态而非进程声称断言单一效果恢复、新的 superseding 尝试与拒绝不复用的工作树。工作流矩阵 E2E 无密钥驱动全部六个定义加一个自定义组合，断言选择原因、精确 `blockedBy` 集合、终态、变更路径 git 证据与 AC-015 矛盾（声称通过、推导失败、记录 `test-claim-contradiction`、HostVerify 不通过）。`verify-persistence-catalog`、`verify-cordis-catalog`、`verify-cordis-api`、`verify-cordis-config`、`verify-package-invariants`、`verify-export-jsdoc`、`verify-client-ui-i18n`、`verify-client-packages`、`verify-dior-no-merge`、翻译配对（1092 对）与 `test:docs` 在第 6 波检查点全部退出 0。

跨模型 live E2E（`DSH_DIOR_LIVE_DISPATCH=1`）在真实 provider 上驱动 shipped `new-feature` 图 — plan 在 Claude（`claude-code`/sonnet），audit、build、review 在 Codex — 走完拒绝循环（模型自发拒绝为 organic，未拒绝时经 `requestChanges` 注入）、带声明测试命令的 HostVerify、以及对 bare remote 与 transport double 的完整 commit/push/PR 交付，最终 `runState: complete`。收敛过程暴露并修复了六个确定性 fake 从未捕获的产品缺陷，均带回归钉死：controller 曾把只读节点的 summary 交付物在句中静默截断（保留默认与 fold 读取上界现为 4096，leader prompt 声明 1800 字符预算并由生成脚本中的压缩 child 强制执行）；audit 合约曾把提案中的未来工作当作无证据主张并发明 objective 之外的要求（现在对已完成工作核证据、对提案核当前仓库状态，且 objective 自身验收标准全部满足时必须 pass）；review 合约获得同样的 pass 判据并只审当前状态而非要求不可验证的历史；只读节点曾在主 checkout 运行、看不到它们所把关的变更（controller 现在把最近上游 mutating attempt 的 worktree 作为其 cwd 传入 — 缺了它 AC-013 的评审毫无意义）；controller 曾把声明的 `tests` 字段散布进严格校验的 worktree verifier，导致整个 HostVerify 以 `invalid-input` 被拒（调用点剥离该字段，fake verifier 现在强制执行真实键集）；未触发的 conditional 节点曾让 `runState` 永远停在 `running`（从未启动的 conditional 不再阻塞 goal 完成）。

## Alternatives considered

**在五阶段服务旁建平行的图原生服务。** 拒绝：CAS/恢复/Team 认领机制本就与阶段无关，固定形状只是少数声明位点，而五阶段孪生将是与替代品并行维护的死控制平面 —— 违背预发布的基础优先立场。

**触发器命中时运行期插入安全评审节点。** 拒绝：规格禁止向运行中的 DAG 增删节点或边。随每个变更定义交付的条件节点保持图不可变，同时让安全结果 —— 触发的评审或未触发回执 —— 在每次运行中可见。

**把测试重推导放进 `dior-worktree-verifier`。** 拒绝：校验器的契约是只读观察，给它子进程执行会瓦解使其证据独立的那道边界。网关本就拥有对工作树的受限命令执行。

**沿用 MVP 的人工提交闸门。** 被产品规格拒绝：所有闸门通过后交付经 commit、push 与 PR 自动进行，任何 Git 失败产生持久的 `blocked` 态而非完成声称；merge 与 deploy 在结构上不存在。

## Consequences

新增一个工作流如今是一个目录定义加测试 —— 无需改控制器、物化器、运行器或 UI；新增一个节点类是 contracts 联合成员加一个 `NODE_CONTRACTS` 条目，每个不完整位点都是编译错误。持久事件词汇改变了形状（`dior/run`、`dior/control`）并新增 `dior/git` 与 `dior/worktree`；本轮之前的会话日志不再可折叠，预发布立场接受这一点。每个外部可见的 Git 效果在重放下幂等，因此崩溃恢复与重试靠构造而非靠运维小心即安全。`Checks run:` 提交行的诚实性只及喂给它的回执；一个从不产生 `VerificationReceipt` 的闸门无法出现在 Dior 提交信息里。
