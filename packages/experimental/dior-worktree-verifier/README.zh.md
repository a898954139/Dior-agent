---
description: "Dior-agent 的私有 Host 能力：独立检查显式 Git worktree、有界 diff 与 artifact bytes，不修改 checkout。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-worktree-verifier

[English](README.md) | 中文

## 概述

这个私有实验性 Host package 检查一个明确提供的绝对 workspace/worktree 路径。它验证 Git identity、detached HEAD 与 branch、clean/dirty 状态、artifact manifest allow-list，以及每个 artifact 的 regular-file 状态、size 与 SHA-256 digest。worktree、artifact 与 Host 结果分别返回。本包绝不创建、切换、merge、删除或 repair worktree。

## 目录

- [使用本包](#use-this-package)
- [配置](#configuration)
- [结果约定](#result-contract)
- [源码地图](#source-map)
- [Model Experience](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在 Host composition 中挂载 `@deepseek-ai/dsh-subprocess-local` 与本包。默认导出是 `LocalWorktreeVerifier`，它注册 `ctx.diorWorktreeVerifier`。composition 必须在 `gitPath` 提供精确绝对的 executable path；本包拒绝 PATH lookup。

```yaml
- name: '@deepseek-ai/dsh-subprocess-local'
- name: '@deepseek-ai/dsh-experimental-dior-worktree-verifier'
```

使用精确绝对的 `workspacePath`、其中的精确绝对 `worktreePath`、预期 repository facts 与有界 artifact manifest 调用 `ctx.diorWorktreeVerifier.verify(request)`。artifact path 必须是规范化的相对路径；relative、traversal、outside-root、symlink、missing 与 non-regular target 都会 fail closed，之后才接受 bytes。

Git 通过 `ctx.subprocess.spawn()` 接收 argv array 与固定 cwd。配置的 binary 会在 load 时以及每次 call 前检查为 canonical regular executable。subprocess seam 负责 ambient credential/`DSH_*` environment scrub，本包还会 tombstone Git redirect/helper variables，使用每个 process 的空 config home，禁用 system/global config、hook、fsmonitor、external diff、pager 与 optional lock，并提供有界 stdout/stderr collect。本包不会构造 shell string。

-----

<a id="configuration"></a>
## 配置

所有 limit 都是正的 safe integer，并在 service load 时验证。默认值如下：

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `gitPath` | 必填 | 每次 Git call 使用的 canonical absolute regular executable |
| `maxArtifacts` | `128` | 每个 request 的 manifest entry 数上限 |
| `maxArtifactBytes` | `16,777,216` | 单个 artifact 读取的 bytes 上限 |
| `maxOutputBytes` | `65,536` | 每条 command 保留的 Git stdout/stderr bytes 上限 |
| `maxStatusPaths` | `256` | Git status 接受的 changed path 数上限 |
| `timeoutMs` | `30,000` | 整个 verification 的 deadline |
| `graceMs` | `3,000` | Git termination 与 quiescence grace |

生成的 configuration catalog 是所有受支持字段及其 JSDoc 的穷尽来源。

-----

<a id="result-contract"></a>
## 结果约定

`verify()` 返回 `{ ok, readOnly: true, worktree, artifact, host }`。`worktree.identity` 包含 canonical `topLevel`、`repoIdentity`、`gitDir`、`head`、`branch` 与 `detached` facts。`worktree.clean` 报告观察到的 dirty 状态，`worktree.diff` 报告全部 changed paths、manifest 之外的 paths，以及独立的 `git diff --check --` result。`artifact.entries` 报告每个 relative path、observed byte size、observed SHA-256 与 pass/fail。每个 category 都拥有自己的 `failures` array 与 closed error code；Git failure 不会掩盖成功的 artifact read，artifact failure 也不会掩盖 worktree mismatch。

Local provider 只接受 local subprocess implementation，因此 Host filesystem read 与 Git 会在一个已证明的 execution world 中执行。所有 check 前后都会捕获 workspace/worktree 的 realpath 与 device/inode identity，artifact 以 `O_NOFOLLOW` 打开；Windows 或没有 no-follow support 的 provider 会 fail closed。取消与配置的 timeout 会中止拥有的 subprocess，并在 `graceMs` 内等待 process tree quiescence。service disposal 会关闭准入、中止 active request，并等待其 settlement。无法观察到 quiescence 时返回 `quiescence-timeout`。

-----

<a id="source-map"></a>
## 源码地图

| 文件 | 职责 |
|---|---|
| [`src/types.ts`](src/types.ts) | Request、result、config 与 failure vocabulary |
| [`src/validation.ts`](src/validation.ts) | Strict input/path validation 与 configuration defaults |
| [`src/index.ts`](src/index.ts) | Service definition、local-provider admission、lifecycle 与 result assembly |
| [`src/host.ts`](src/host.ts) | Workspace/worktree pre/post identity 与 containment check |
| [`src/git.ts`](src/git.ts) | Absolute Git executable validation、safe argv/environment 与 diff check |
| [`src/artifacts.ts`](src/artifacts.ts) | O_NOFOLLOW artifact fd identity、有界 read 与 hashing |
| [`src/errors.ts`](src/errors.ts) / [`src/lifecycle.ts`](src/lifecycle.ts) | Bounded diagnostics 与 cancellation/quiescence helper |
| [`src/invariant.ts`](src/invariant.ts) | Package invariant companion |
| [`tests/host-verify.spec.ts`](tests/host-verify.spec.ts) | Real Git、fail-closed、cancellation 与 bounds coverage |
| [`tests/loader-composition.spec.ts`](tests/loader-composition.spec.ts) | Real Loader composition 与 disposal coverage |

-----

<a id="model-experience"></a>
## 模型体验

### HostVerify 证据（间接）

#### 模型看到什么

本包本身不注册任何 model-facing tool、prompt 或 provider request。Dior-agent controller 会呼叫 `ctx.diorWorktreeVerifier.verify(request)`，并将回传的 `{ ok, readOnly: true, worktree, artifact, host }` result 作为其 phase outcome 的一部分呈现；模型不会直接从本包收到原始 Git 命令或 filesystem path。

#### Token 影响

本包不新增任何 token。任何面向模型的 verification result 摘要都由呼叫方 Dior-agent controller 组装并计入 accounting。

#### KV Cache 影响

无；本包既不组装也不发送 provider request，因此没有自己的 cache prefix 需要保留或失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **实验性与私有**——本包不进入正式发布，也不承诺稳定性。
- **只接受显式 worktree**——deployment 或其他 workflow 必须预先准备 worktree；本包只验证收到的路径，不隔离并发 writer。
- **Manifest allow-list**——diff check 将 `git status` paths 与提供的 artifact paths 比较；需要更大 allow set 的 caller 必须在未来约定中明确包含这些 paths。
- **Local subprocess provider**——参考实现只接受 `LocalSubprocessRuntime`；remote 或 unknown provider 会在读取 Host evidence 前被拒绝。
- **只读设计**——repair、merge、worktree creation 与 caller-owned path cleanup 需要独立 capability，明确不在本包范围内。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本包是 Dior-agent HostVerify 的 building block。其结果是对一个显式 worktree 的观察，并不证明 verification 之后外部 writer 不能修改该 worktree。

</details>
