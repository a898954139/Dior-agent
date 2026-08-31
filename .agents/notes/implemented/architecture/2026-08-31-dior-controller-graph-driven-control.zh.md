# Agent Note: Dior controller 由 graph 驱动，而非固定五段 phase 序列

Status: implemented

[English](2026-08-31-dior-controller-graph-driven-control.md) | 中文

## 问题

`dior-controller` 以固定顺序驱动恰好五个 phase。三份硬编码 map 表达了该顺序：一份指明 rejection 会 reopen 哪个 phase 的 rewind map、同一文件稍后的重复副本，以及 `host_verify` 被 reject 时 reopen `review` 的特例。八处 dispatch 位置以 `'host_verify'` 字符串字面量比较，因此 graph 无法把 HostVerify 放在最后以外的位置，也无法放置两个。`attempts` 是整数计数器，所以 retry 会覆盖前一次 attempt 的 run ids 与 artifacts——被 reject 的 attempt 究竟产出了什么，其 durable evidence 会被下一次 attempt 销毁。Retry 上限存放在 `maxAttemptsPerPhase` config 中，其唯一结果是 per-node error；run 没有整体状态，因此无从区分「等待人工」「超出预算」与「verification 不一致」。Node profile 在任何时刻都可修改，包括 node 正在 running 时。

## 决策

**GraphSpec 是顺序的唯一来源。** Controller 读取 core run 已 materialize 的 immutable graph 的 `dependsOn` edges。Durable snapshot 中 `nodes` 全面取代 `phases`，每个 readiness、routing 与 dispatch 决策都由 graph 推导，而非来自列表中的位置。

**Rejection routing 由 graph edges 计算得出。** 三份硬编码 rewind map 全部删除。Review node 的 changes request 会沿反向 `dependsOn` edges 做 BFS，找到最近的 upstream `mutating` node，并把从该 producer 正向可达的每个 node 重置为 `pending`。`dior-contracts` 的 `assertRejectionRoutingIsUnambiguous` 已先行拒绝「两个 mutating ancestor 距离相等」的 graph，因此该 producer 唯一，controller 无需自行 tie-break。`host_verify` reopen `review` 的特例随之消失：HostVerify 本身是 review kind，因此走同一套计算；而 reopen producer 会重置其下游的一切——包括中间的 review——这是因为那些 node 位于 producer 下游，而不是因为某张 map 如此规定。

**`attempts` 是 append-only 的 `readonly Attempt[]`。** Rejection 会就地 settle 当前 attempt，此后不再改写它；retry 追加新的 attempt，并以 `supersedes` 指向其前驱。`beginAttempt` 不再从零重建 node，而是展开既有 attempt list 后追加一项，因此既有的 run ids 与 artifacts 保持 durable 且可读。Fold 在 replay 时强制此规则：后续 snapshot 可以追加、可以 settle 当前（最后一个）attempt，但绝不能缩短链条、改写已被 supersede 的条目，或修改任何 attempt 的 id、ordinal 与 `supersedes`。

**Dispatch 由 node kind 决定。** 所有位于 dispatch 位置的 `'host_verify'` 字面量都改为对 `DiorNodeKind` union 的 `node.kind` 比较。Graph 可以把 `host_verify` 放在任意位置并放置多个；每个此类 node 都会走 verifier seam，并以 `nodeId` 记录各自的 evidence。

**Run 带有 `runState` 与唯一的 `blockedReason`。** `runState` 为 `running`、`blocked` 或 `complete`。每次进入 `blocked` 都会记录 `blocker`、`budget-exhausted`、`question`、`git-failure` 或 `verification-failure` 之一；fold 会拒绝「有 reason 而无该 state」或「有该 state 而无 reason」的 snapshot。`maxAttemptsPerNode`、`maxWallClockMs` 与 `maxTotalTokens` 是带硬上限的、经过验证的 `Config` 字段；超出任一项会让整个 run 以 `budget-exhausted` 进入 blocked，而不是孤立地让单个 node 失败。

**Node 的 provider profile 仅在该 node 为 `pending` 时可修改。** `updateNodeProfile` 会以 typed `DIOR_CONTROLLER_CONFLICT` 拒绝 running 或 completed 的 node；fold 亦独立拒绝「profile 在非 pending 转换间发生变化」的 replay snapshot，因此该规则对伪造事件与实时调用同样成立。

**Readiness 只有一个 authority：Team board 的 `ready` flag**，其语意正是「所有 blocker 皆已 completed」（`task-board.ts`）。Controller 不从 graph 重新计算 readiness。`validateDag` 改为在 start 信任该 flag 前，先证明 board 仍与 GraphSpec edges 一致，因此 board drift 会 fail closed，而不是被第二种意见静默覆盖。

## 验证

`vitest run packages/experimental/dior-controller`：五个 spec 文件共 117 个测试通过（exit 0）。`tsc -b packages/experimental/dior-controller/tsconfig.json` exit 0。`types.ts`、`validation.ts`、`error.ts`、`fold.ts` 与 `invariant.ts` 达成 per-file 100%；`index.ts` 达成 98.91% lines 与 90.74% branches，残余部分集中于源码自身标注为「single-microtask-wide 防御性再检查」的 cancellation-race guard。

针对上述具体保证新增：一个 rejection 测试，断言前一次 attempt 的 run ids 与 artifacts 原样存留，且 retry 的 attempt 以 `supersedes` 指向它；一个 non-linear graph 的 graph-derived-producer 测试，其 mutating ancestor 位于更近的 non-mutating node 之后两条 edge 处；一个 converging-ancestry 测试，证明遍历会终止且仍解析出唯一 producer；一个在不同位置放置两个 `host_verify` node 的 graph，断言两者都经由 verifier dispatch 且都未触及 node runner；一个 diamond graph，断言 join 在两条分支都完成前被拒绝，且其 handoff 引用的是 mutating 分支；每个 `blockedReason` 各一个测试；三个 budget 测试（attempts、tokens、wall clock）；以及一个针对 durably `running` node 的 profile-edit 拒绝测试。

重新生成 `docs/persistence-catalog.md` 与 `packages/core/session/src/known-event-types.ts` 后，`verify-persistence-catalog` exit 0。`dior/control` event 保持单一 declaration、显式 payload type、description 散文，且无 `@mode` tag（C1）。

## 考虑过的替代方案

**保留 rewind map，但改为 graph 形状——用 `Record<DiorNodeKind, DiorNodeKind>` 指明每个 review reopen 哪个 kind。** 只要 graph 放置了两个该 producer kind 的 node，这仍会失败，因为 map 指明的是 kind 而非 node；而且它仍把 routing policy 与真正表达该 policy 的 edges 分开编码。计算最近的 mutating ancestor 使用的是 validator 已检查过的 graph，因此不存在第二份需要同步的结构。

**在 controller 内以 tie-break（按 node 顺序取最近者，或取首个列出的 dependency）解决 ambiguous rejection ancestry。** 任何此处的 tie-break 都会静默选出 graph 作者未曾选择的 producer，且该选择在 durable log 中不可见。改为由 `dior-contracts` 在 parse time 拒绝该 ambiguous graph，因此无法 route 的 graph 永不进入 materialization，而 controller 的解析是全函数。

**保留 `attempts` 计数器，并把既有 run ids 存入平行的 history 数组。** 用两个结构描述同一序列必然漂移：没有任何机制强制计数器与 history 一致，fold 也无法陈述单一的 append-only 不变式。让 `attempts` 本身成为该数组，使单一 replay 规则——append-only、identity 不可变、supersede 前驱——即可覆盖整个保证。

**从 GraphSpec 重新计算 readiness，而非读取 Team board 的 `ready` flag。** 同一事实的两个 authority 会在并发 Team 编辑下产生分歧，届时 controller 还须裁定谁胜出。读取 board 的 flag、另行断言 board 与 graph 一致，可保持单一 authority，并把 drift 转为显式的 `DIOR_CONTROLLER_CONFLICT`，而非静默的分歧。

**把 budget 持久化记录在 session log 中，而非内存。** Durable budget counter 需要为一个仅用于 gate admission 的值引入专属 event 与 CAS 纪律。把 `startedAt` 与 `totalTokens` 放在 per-service map 中，代价是 plugin reload 时重置（已记为 known limitation），并避免新增一个唯一读者是 admission check 的 session event。

## 后果

Workflow definition 现在可以在其 DAG 的任意位置放置任意 node kind，包括多个 `host_verify` 与多个 mutating node，controller 无需改码即可正确 route rejection。代价是 rejection routing 的正确性取决于 graph：若 workflow 作者漏标某个确实会 mutate 的 node 的 `mutating`，rejection 会绕过它。

Durable attempt history 随每次 retry 增长且从不压缩，仅受 `maxAttemptsPerNode`（硬上限 32）与 fold 对每个 node 强制的 128 attempt 上限约束。频繁 retry 的 run 会在其后每个 `dior/control` event 中携带该 history。

Budget 计量以 live service instance 为范围：`maxWallClockMs` 与 `maxTotalTokens` 会在 plugin reload 时重新起算，因此它们限制的是单一 process 对某个 run 的视角，而非其完整的 durable 历史。

`dior/control` 的 payload 形状已改变——`phases` 变为 `nodes`、attempts 计数器变为数组、新增 `runState`/`blockedReason`——因此本次变更之前记录的 session 不再能 fold。`SESSION_FORMAT_VERSION` 维持为 `0` 且不作兼容承诺，与 pre-release 立场一致。

仍使用 phase 词汇的跨 package consumer 无法编译：`packages/experimental/client-ui-dior-agent/src/client/controller-contract.ts` 引入了 `DiorBlockPhaseRequest`、`DiorControllerPhaseSnapshot`、`DiorControllerPhaseStatus`、`DiorPhaseControlRequest`、`DiorPhaseDecision`、`DiorPhaseId` 与 `DiorUpdatePhaseProfileRequest`；`apps/web/tests/dior-agent.e2e.ts` 引入 `DiorPhaseId` 并读取 `.phases`。两者都不在本任务范围内，预期随各自的任务迁移。
