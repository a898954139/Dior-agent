---
description: "Dior-agent 的私有 workflow catalog：六个带版本的 graph definition、一个确定性 objective selector，以及一个无法丢弃强制 review 的有界 composer。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-workflow-catalog

[English](README.md) | 中文

## 概述

这个私有实验性 package 拥有一次 Dior-agent run 可以采用的形状。它以纯数据形式提供六个可复用的 workflow definition、一个把 objective 映射到其中之一并记录选择理由的确定性 selector，以及一个把调用方自己的 node 集合补全为 `custom` workflow 的 composer。它返回的每个结果都已经通过 `parseGraphSpec`，因此到达 materialize 的 graph 一定是无环、引用完整且符合 policy 的。catalog 不持有任何 run、attempt 或 worktree 状态：一个实例服务所有并发的 run。

## 目录

- [使用本包](#use-this-package)
- [六个 definition](#the-six-definitions)
- [基于文件的 workflow 与 role](#file-based-workflows-and-roles)
- [选择 workflow](#selecting-a-workflow)
- [组合 custom workflow](#composing-a-custom-workflow)
- [源码地图](#source-map)
- [Model Experience](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

本包 mount `ctx.diorWorkflowCatalog`，这是一个抽象 seam，其 local provider 从本包自己的 definition 作答。每个方法都是同步且无副作用的，因为一次 catalog 应答不接触任何 repository、session 或 model。

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { PhaseProfile } from '@deepseek-ai/dsh-experimental-dior-contracts'
import type {} from '@deepseek-ai/dsh-experimental-dior-workflow-catalog'

declare const ctx: Context
declare const objective: string
declare const profiles: Readonly<Record<string, PhaseProfile>> | undefined
const selection = ctx.diorWorkflowCatalog.select(objective)
const spec = ctx.diorWorkflowCatalog.materialize(selection.id, selection.reason, profiles)
```

`materialize` 接受一个可选的 profile catalog。部署正是通过它把 definition 的四个角色名——`reasoning`、`critique`、`implementation` 与 `host`——绑定到真实的 provider 与 model。替换 catalog 从不改变 graph 形状；缺少某个 node 所命名角色的 catalog 会被拒绝。

-----

<a id="the-six-definitions"></a>
## 六个 definition

没有哪个 definition 必须运行 `Plan → Audit → Execute → Review`。每个都拥有其工作实际具有的形状：

| Definition | 形状 |
|---|---|
| `bug-fix` | 诊断、写出失败的 regression test、review 该复现、修复、review 修复 |
| `new-feature` | 制定 plan、在写任何代码前 audit 该 plan、构建、review |
| `behavior-change` | 只读地记录当前行为、规划差异、audit 差异、应用、review |
| `refactor` | 勘察、用 characterization test 钉住行为、review 这些钉子、重构、review |
| `research` | 界定问题、并行调查代码与历史、综合——完全没有 mutation |
| `mvp` | 界定范围、audit、并行构建两条分支、分别 review、集成、review 整体 |

每个包含 mutation 的 definition 都以三个 node 收尾：一个非 conditional 的 `review`、一个 `conditional: true` 的 `security_review`（其 trigger 由 git gateway 依据改动路径与 diff 评估），以及一个非 conditional 的 `host_verify`。`research` 三者皆无，因为它没有需要 review 的 mutation，也从不到达 git gateway。

有两条 graph 规则塑造了这些 definition，而不只是校验它们。conditional node 永远不能免除 mutating node 的 review 义务，因此强制的 `review` 始终是非 conditional 的。而 review node 的最近 mutating ancestor 必须唯一，这正是 `bug-fix` 与 `refactor` 分别 review 各自两次 mutation 的原因，也是 `mvp` 为每条并行分支各配一个 review 而不是在下游共用一个 review 的原因。

-----

<a id="file-based-workflows-and-roles"></a>
## 基于文件的 workflow 与 role

上面这六个 definition 并非 TypeScript 字面量：每一个都以 `workflows/<id>.yml` 的形式随本包发布，而每个 node 的 kind、profile、title 与 instructions 来自该 workflow 按名字引用的 `roles/<name>.md` 文件。这仿照了 OMC 的 `agents/*.md` role 文件加 workflow 配置，因此一个 Dior workflow 的编辑与撰写方式与之相同。

一个 role 文件是带 YAML frontmatter 的 Markdown：

```md
---
kind: plan              # one of the 8 DiorNodeKind values
profile: reasoning      # reasoning | critique | implementation | host
title: Plan the feature
---
The node's instructions, as Markdown body text.
```

一个 workflow 文件是 YAML，命名其 node，并为每个 node 指定提供其默认值的 role：

```yaml
summary: One-line summary shown as the definition's summary.
nodes:
  - id: plan
    role: plan-feature
    dependsOn: []
  - id: build
    role: build-feature
    dependsOn: [plan]
    mutating: true
    profile: implementation   # optional: overrides the role's own profile
    title: Build it now       # optional: overrides the role's own title
```

加载时，先读取 `$DSH_HOME/dior/workflows` 与 `$DSH_HOME/dior/roles`，再读取本包自带的 `workflows/`/`roles/` 目录——**按文件 stem 名 home 优先**，这与 `dsh-agent-presets` 的 shipped 优先顺序相反（原因见 [Agent Note](../../../.agents/notes/implemented/architecture/2026-09-03-dior-file-based-workflows-and-roles.zh.md)）。因此，一个名为 `bug-fix.yml` 的 home 文件会完全取代内置的 `bug-fix` definition；一个名字不同的 home 文件则会新增一个仅存在于 home 的 workflow。

加载会 fail loud：无法读取的文件、无效的 YAML、未知或多余的 key、任何文件都未提供的 role 引用，或校验失败的完整 graph（未 review 的 mutation、有歧义的 rejection 路由）都会在 catalog 构造时抛出并指名该文件——绝不会被静默丢弃。仅存在于 home 的 workflow 无法通过 `/create-task` 的 objective selector 到达（AC-003 只覆盖六个内置 workflow）；请改用 `--workflow <name>` 启动它。

-----

<a id="selecting-a-workflow"></a>
## 选择 workflow

`select` 只读取 objective 文本，别无其他——没有 model call、没有 run 状态、没有时钟——因此同一个 objective 总是得到同一个 workflow 与同一条记录的理由。规则按固定优先级顺序求值，首个匹配者胜出：

1. `research`，因为关于既有代码的问题绝不能靠改动代码来回答。
2. `refactor`，它比 behavior change 主张更窄：它承诺行为不移动。
3. `bug-fix`，因为缺陷报告常常同时说出它希望恢复的行为。
4. `mvp`、`behavior-change`，然后是 `new-feature`。

单词关键词只做整词匹配，因此 "reformat" 绝不会选中 `refactor`；多词关键词则针对全文匹配。

不匹配任何规则的 objective 是一个显式结果而非猜测：该 selection 携带 `ambiguous: true`，回退到 `new-feature`，并在理由中明说这一点。选择 `new-feature` 作为回退，是因为它是唯一在任何 mutation 之前 audit 其 plan 的形状——未能分类的 objective 应当在写代码前得到更多而不是更少的审视。空 objective 或超过 `MAX_OBJECTIVE_LENGTH` 的 objective 会被拒绝而不是截断。

-----

<a id="composing-a-custom-workflow"></a>
## 组合 custom workflow

`compose` 只接受工作 node——`plan`、`audit`、`execute`、`research` 与 `synthesis`。强制的 review、security review 与 Host verification 在贡献通过校验之后由 catalog 追加。这正是它们无法被丢弃的原因：没有任何输入 field 承载它们，而 kind 为 review kind 的贡献 node 会被直接拒绝，不会被当作替代品接受。这三个追加的 id 是保留的，因此贡献无法通过复用某个 id 来顶替它。

追加的 review 依赖每一个贡献的终端 node，因此即使调用方遗忘的某条分支上有 mutation，它仍会被 review。若某个贡献的两条 mutating 分支会汇聚到这一个 review 上，该贡献会被拒绝：Controller 完全依据 graph edge 推导 rejection 要重新打开哪个 node，两个等距的 producer 无法给出答案。

-----

<a id="source-map"></a>
## 源码地图

| 文件 | 角色 |
|---|---|
| [`src/types.ts`](src/types.ts) | Definition、selection 与 composition 类型；不含运行时代码 |
| [`src/definitions.ts`](src/definitions.ts) | 六个内置身份、共享的 profile 角色名，以及占位 profile |
| [`src/files.ts`](src/files.ts) | 加载 `workflows/*.yml` + `roles/*.md`，home 优先，fail loud |
| [`workflows/*.yml`](workflows/) | 六个随包发布的 workflow 文件 |
| [`roles/*.md`](roles/) | workflow 文件引用的 33 个随包发布的 role 文件 |
| [`src/selector.ts`](src/selector.ts) | 确定性 objective 分类及其记录的理由 |
| [`src/materialize.ts`](src/materialize.ts) | 从 definition 加 selection reason 到已校验的 GraphSpec |
| [`src/composer.ts`](src/composer.ts) | 有界的 `custom` 组合及其拒绝规则 |
| [`src/index.ts`](src/index.ts) | `ctx.diorWorkflowCatalog` seam 及其 local provider |
| [`src/invariant.ts`](src/invariant.ts) | Package invariant companion |
| [`tests/files.spec.ts`](tests/files.spec.ts) | 仅 shipped 的加载、home 覆盖、仅 home 的 workflow，以及每种畸形文件的拒绝 |
| [`tests/definitions.spec.ts`](tests/definitions.spec.ts) | 逐 definition 的接受、review 与 security policy、确定性 |
| [`tests/selector.spec.ts`](tests/selector.spec.ts) | 逐 workflow 的选择、优先级顺序、歧义与边界 |
| [`tests/composer.spec.ts`](tests/composer.spec.ts) | 组合的接受与每条强制 node 的拒绝路径 |
| [`tests/catalog-service.spec.ts`](tests/catalog-service.spec.ts) | 真实 Loader composition、`$DSH_HOME` 覆盖、service 应答与 disposal |
| [`tests/invariant.spec.ts`](tests/invariant.spec.ts) | Invariant companion 注册 |

-----

<a id="model-experience"></a>
## Model Experience

### catalog 写下、node 稍后读取的文本

#### 模型看到什么

没有 request 起源于此。每个 node 的 `title` 与 `instructions` 是 catalog 撰写的文本，只有当 node Runner 把它组装进自己的 request 时才变成 model-visible，因此 catalog 的措辞决定了一个 node 被要求做什么。这些文本描述任务及其验收条件，绝不涉及 provider、model 或 UI 概念。

#### Token 影响

catalog 本身不增加 token。一个 definition 的逐 node instruction 限定了单个 node 的 request 能从本包携带多少内容——每个 node 大约 40 到 60 个 token——而一次 run 的总量由所选 definition 的 node 数量决定，从 `research` 的四个到 `mvp` 的十二个。

#### KV Cache 影响

Definition 文本是固定的源数据，在同一 workflow 的每次 run 中都相同，因此 node 的 prompt prefix 在不同 run 之间以及同一 node 的多次 attempt 之间保持稳定。替换 profile catalog 不改变任何 node 文本，因此不会使任何 prefix 失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **实验性且私有** —— 本包排除在正式发布之外，不提供稳定性承诺。
- **选择基于关键词而非语义** —— 措辞未使用任何规则词汇的 objective 会回退而不是被理解。该回退是显式且可见的，这正是设计中的失败方式，但更丰富的分类器能更常做出正确选择。
- **只有英文关键词** —— selector 的规则是英文单词，因此非英文 objective 会走到回退。记录的理由仍会明白地说明这一点。
- **部署通过 profile catalog 改变 provider 与 model，绝不改变 graph 形状** —— 新的 graph 形状意味着新的 workflow 文件。
- **每个文件加载的 definition 的 `revision` 固定为 1** —— 文件本身不携带任何 revision；目前还没有 consumer 在重新部署之间比较 definition 版本。
- **composer 只接受一种贡献形状** —— 调用方提供工作 node，并在末尾收到追加的强制链。需要把 verification 穿插在 graph 中段的组合无法表达，应改为新的 workflow 文件。
- **仅存在于 home 的 workflow 需要 `--workflow <name>`** —— objective selector 永远只会返回六个内置 workflow 之一；selector 无法命名的 workflow 无法仅凭 objective 到达。
- **没有浏览 workflow 或 role 的 UI** —— Web client 已经把 `workflowDefinitionId` 渲染为开放字符串，但目前还没有任何东西能列出一次部署所撰写的文件。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作背景 —— 点击展开</summary>

那两条 `parseGraphSpec` policy 规则对 definition 的撰写约束比表面看起来更强。给某个 definition 增加第二个 mutating node，意味着也要为它增加一个 review；而把 security review 与 Host verification 挂在同一个 review node 之下，才能让它们各自的最近 mutating ancestor 保持唯一——直接挂在 mutation 上则做不到。当新 definition 因 `equally near mutating ancestors` 校验失败时，正确的修法是再加一个 review node，而绝不是打破平局。

composer 的安全性依赖于 `DiorCompositionNode.kind` 排除了每一种 review kind。如果那个 union 将来被放宽，追加 node 的保证就不复存在，而拒绝测试正是会抓住这一点的东西。

</details>
