# Dior-agent

[English](dior.md) | 中文

私有实验性 Dior-agent 包会把一个 root Session 转成有界的五阶段软件工作流：`plan`、`plan_audit`、`execute`、`review` 与 `host_verify`。该子系统刻意拆分 provisioning、phase control、memory recall、phase execution 与 Host verification，确保每种持久事实只有一个 owner。

## 服务拆分

| 服务 | 包 | 负责内容 |
|---|---|---|
| `ctx.diorOrchestration` | [`packages/experimental/dior-agent`](../../packages/experimental/dior-agent/README.zh.md) | 一个 root-scoped run snapshot、provider profile snapshot、Goal reference，以及五个线性 Team task reference |
| `ctx.diorController` | [`packages/experimental/dior-controller`](../../packages/experimental/dior-controller/README.zh.md) | exact-revision phase control、当前 phase attempt、handoff、Host evidence 与 Goal completion 协调 |
| `ctx.diorMemory` | [`packages/experimental/dior-memory`](../../packages/experimental/dior-memory/README.zh.md) | 从固定 trusted memory file 进行 bounded recall，以及需要显式接受的 learning candidate |
| `ctx.diorPhaseRunner` | [`packages/experimental/dior-phase-runner`](../../packages/experimental/dior-phase-runner/README.zh.md) | 通过有界 leader 与 workflow run 执行一个已经授权的 phase attempt |
| `ctx.diorWorkflowCatalog` | [`packages/experimental/dior-workflow-catalog`](../../packages/experimental/dior-workflow-catalog/README.zh.md) | 六个可复用的 workflow definition、确定性 objective 选择，以及有界的 `custom` 组合到已校验的 GraphSpec |
| `ctx.diorWorktreeVerifier` | [`packages/experimental/dior-worktree-verifier`](../../packages/experimental/dior-worktree-verifier/README.zh.md) | 针对显式 HostVerify request 的只读 Git worktree、artifact 与 Host evidence |

## 当前架构

core service 只 provision 可恢复状态：它创建一个 Goal 和五个有序 Agent Teams task，然后记录一个 `ready` run snapshot。它不会执行 phase、自动 retry，也不会采用无关的 Goal 或 task。当前 Goal 与 Team facts 由 view call 从它们自己的 owner service join 进来，而不是复制到 Dior run。

controller 是 provisioning 之后的 mutation surface。每次写入都使用 exact live Agent 和 root-Session compare-and-set revision。它会 claim 与 release Team task，向 memory 请求带来源归因的 untrusted context，把一个有界 attempt 委托给 phase runner，记录 phase decision，并且只有在五个 Team task 都完成且 HostVerify 通过后才完成 Goal。

phase runner 负责一个 phase attempt 的 execution mechanics，而不是 policy。它记录有界输入 metadata，通过现有 Subagent service 启动 low-effort workflow-generating leader，接受 raw strict JSON 或单一且不含 prose 的 `json` fence，并使用 phase-selected provider、model 与 reasoning effort 作为 child default 启动 Workflow Engine。Team status、retry、approval 与 phase readiness 都仍由 controller 负责。

Memory 与 Host verification 是旁路能力。Memory recall 是显式 untrusted model context，绝不是 authorization、task state 或 evidence。Host verification 会读取一个调用方提供的 local worktree 与 artifact manifest，不创建、切换、合并、修复或删除 checkout；worktree、artifact 与 Host outcome 会保持独立可见。

## 包地图

| 包 | 角色 |
|---|---|
| [`dior-agent`](../../packages/experimental/dior-agent/README.zh.md) | 持久 run provisioning 与 replay |
| [`command-dior-agent`](../../packages/experimental/command-dior-agent/README.zh.md) | 用于 provisioning 的人工 `/create-task` command consumer |
| [`dior-controller`](../../packages/experimental/dior-controller/README.zh.md) | Phase control plane 与 Remote surface |
| [`client-ui-dior-agent`](../../packages/experimental/client-ui-dior-agent/README.zh.md) | Browser board、control、trace 与 Host evidence view |
| [`dior-memory`](../../packages/experimental/dior-memory/README.zh.md) | Bounded memory recall 与 learning candidate lifecycle |
| [`dior-phase-runner`](../../packages/experimental/dior-phase-runner/README.zh.md) | 已授权 phase attempt execution |
| [`dior-workflow-catalog`](../../packages/experimental/dior-workflow-catalog/README.zh.md) | 六个 workflow definition、objective 选择与有界组合 |
| [`dior-worktree-verifier`](../../packages/experimental/dior-worktree-verifier/README.zh.md) | 本地只读 HostVerify evidence |
| [`dior-agent-presets`](../../packages/experimental/dior-agent-presets/README.zh.md) | phase agent 使用的静态 role-scoped preset tree |
| [`dior-agent-profile`](../../packages/experimental/dior-agent-profile/README.zh.md) | providers、services、presets 与 `/create-task` 的有序 Host composition |
| [`dior-agent-web-profile`](../../packages/experimental/dior-agent-web-profile/README.zh.md) | Dior Client UI 的静态 Web composition |

## 真實 dispatch 證據

[`apps/cli/tests/dior-agent-live-dispatch.e2e.ts`](../../apps/cli/tests/dior-agent-live-dispatch.e2e.ts) 是由 `DSH_DIOR_LIVE_DISPATCH=1` 明確啟用的 opt-in E2E。它會在隔離的 temporary Git repository 與專用 Codex home 中組合真實 Dior profile，依序驅動 native Claude Plan、native Codex PlanAudit、native Codex Execute、native Claude Review，以及 deterministic HostVerify，直到 Goal complete。Assertions 要求真實 phase/workflow run identities、Review 要求修改時的 corrective rewind attempts、獨立 Host evidence，以及只在 Execute 後才出現的 artifact。未提供 opt-in environment variable 時測試會 skip，且不會輸出 authentication contents。

## 边界

- Dior-agent 是私有实验能力；package contract 可以变化，官方 release 不得依赖它们。
- Provider profile 是持久 snapshot，但 provider resolution、model turn、token accounting 与 child-agent accounting 仍属于现有 LLM、Subagent、Workflow、Agent 与 Session services。Dior 使用獨立的只讀 audit Codex provider 與 workspace-write execute Codex provider，兩者都由專用 `DIOR_CODEX_HOME` 提供；Plan 與 Review 的 Claude 不載入任何 settings tier，並禁用原生寫入工具。
- Worktree creation、merge、repair、cleanup、automatic retry 与 promotion 仍是当前服务拆分之外、需要显式引入的未来能力。
- Native desktop shell 仍属延期项目；Web profile 是未来 desktop host 可复用的 Client surface。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxdiorcontroller--diorcontrollerservice"></a>

### `ctx.diorController` — `DiorControllerService`

Controller service with one CAS-serialized root Session stream.

```ts cordis-catalog
/**
 * Reconstruct the root-scoped controller stream and join live owner facts.
 * @param agent - exact live Agent whose root Session is authoritative.
 * @returns the durable controller view, or undefined before initialization.
 */
view(agent: Agent): DiorControllerView | undefined

/**
 * Expose the current view through the generated Remote face.
 * @param agent - exact live Agent used as the Remote authority.
 * @returns a null-safe Remote result with a sanitized rejection envelope.
 */
@Remote('view') remoteView(agent: Agent): DiorControllerRemoteResult<DiorControllerView | null>

/**
 * Complete one owner mutation left behind by a crash after its durable intent.
 * @param agent - exact live Agent owning the root Session.
 * @param request - expected controller revision used for CAS.
 * @returns the reconciled live controller view.
 */
async reconcile(agent: Agent, request: { readonly expectedRevision: number }): Promise<DiorControllerView>

/**
 * Return only bounded, client-safe candidate values owned by Dior Memory.
 * @param agent - exact live Agent used for memory authorization.
 * @returns detached candidate snapshots without filesystem provenance.
 */
listMemoryCandidates(agent: Agent): readonly DiorControllerMemoryCandidate[]

/**
 * Create one reviewable memory candidate without writing a memory file.
 * @param agent - exact live Agent used for memory authorization.
 * @param input - bounded candidate text, destination, and review origin.
 * @returns the pending candidate after the memory owner commits it.
 */
async createMemoryCandidate(agent: Agent, input: DiorControllerMemoryCandidateInput): Promise<DiorControllerMemoryCandidate>

/**
 * Accept one pending candidate through the memory owner's CAS operation.
 * @param agent - exact live Agent used for memory authorization.
 * @param request - candidate identity and expected memory revision.
 * @returns the accepted candidate snapshot.
 */
async acceptMemoryCandidate(agent: Agent, request: DiorControllerMemoryCandidateControl): Promise<DiorControllerMemoryCandidate>

/**
 * Reject one pending candidate through the memory owner's CAS operation.
 * @param agent - exact live Agent used for memory authorization.
 * @param request - candidate identity and expected memory revision.
 * @returns the rejected candidate snapshot.
 */
async rejectMemoryCandidate(agent: Agent, request: DiorControllerMemoryCandidateControl): Promise<DiorControllerMemoryCandidate>

/**
 * Reconcile one durable owner intent through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - expected controller revision.
 * @returns a sanitized Remote result.
 */
@Remote('reconcile') remoteReconcile(agent: Agent, request: { readonly expectedRevision: number }): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * List reviewable memory candidates through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @returns bounded client-safe candidate values or a sanitized rejection.
 */
@Remote('listMemoryCandidates') remoteListMemoryCandidates(agent: Agent): DiorControllerRemoteResult<readonly DiorControllerMemoryCandidate[]>

/**
 * Create a reviewable memory candidate through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param input - bounded candidate input from review or HostVerify.
 * @returns the committed candidate or a sanitized rejection.
 */
@Remote('createMemoryCandidate') remoteCreateMemoryCandidate(agent: Agent, input: DiorControllerMemoryCandidateInput): Promise<DiorControllerRemoteResult<DiorControllerMemoryCandidate>>

/**
 * Accept a memory candidate through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - candidate CAS identity and revision.
 * @returns the accepted candidate or a sanitized rejection.
 */
@Remote('acceptMemoryCandidate') remoteAcceptMemoryCandidate(agent: Agent, request: DiorControllerMemoryCandidateControl): Promise<DiorControllerRemoteResult<DiorControllerMemoryCandidate>>

/**
 * Reject a memory candidate through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - candidate CAS identity and revision.
 * @returns the rejected candidate or a sanitized rejection.
 */
@Remote('rejectMemoryCandidate') remoteRejectMemoryCandidate(agent: Agent, request: DiorControllerMemoryCandidateControl): Promise<DiorControllerRemoteResult<DiorControllerMemoryCandidate>>

/**
 * Update one pending phase's immutable provider profile snapshot.
 * @param agent - exact live Agent used for root authorization.
 * @param request - phase profile and expected controller revision.
 * @returns the updated live controller view.
 */
async updatePhaseProfile(agent: Agent, request: DiorUpdatePhaseProfileRequest): Promise<DiorControllerView>

/**
 * Configure the explicit HostVerify specification before that phase starts.
 * @param agent - exact live Agent used for root authorization.
 * @param request - bounded verification spec and expected revision.
 * @returns the updated live controller view.
 */
async configureVerification(agent: Agent, request: DiorConfigureVerificationRequest): Promise<DiorControllerView>

/**
 * Start one ready phase attempt with the exact current Team task.
 * @param agent - exact live Agent used for root authorization.
 * @param request - phase, expected revision, and optional Host cancellation signal.
 * @returns the settled controller view after the attempt or approval gate.
 */
async startPhase(agent: Agent, request: DiorPhaseControlRequest): Promise<DiorControllerView>

/**
 * Retry one failed, cancelled, blocked, or changes-requested phase.
 * @param agent - exact live Agent used for root authorization.
 * @param request - phase, expected revision, and optional cancellation signal.
 * @returns the settled controller view after the new attempt.
 */
async retryPhase(agent: Agent, request: DiorPhaseControlRequest): Promise<DiorControllerView>

/**
 * Approve a manual or required phase and complete its Team task by CAS.
 * @param agent - exact live Agent used for root authorization.
 * @param request - awaiting phase and expected revision.
 * @returns the updated live controller view.
 */
async approvePhase(agent: Agent, request: DiorPhaseControlRequest): Promise<DiorControllerView>

/**
 * Route a review gate's changes request to its exact upstream producer.
 * @param agent - exact live Agent used for root authorization.
 * @param request - review phase and expected revision.
 * @returns the rewound live controller view.
 */
async requestChanges(agent: Agent, request: DiorPhaseControlRequest): Promise<DiorControllerView>

/**
 * Block one phase, optionally applying an exact Goal control action.
 * @param agent - exact live Agent used for root authorization.
 * @param request - phase, bounded reason, expected revision, and optional Goal action.
 * @returns the blocked live controller view after holder drain.
 */
async blockPhase(agent: Agent, request: DiorBlockPhaseRequest): Promise<DiorControllerView>

/**
 * Cancel one phase, releasing its Team task and holder-owned execution.
 * @param agent - exact live Agent used for root authorization.
 * @param request - phase, expected revision, and optional Goal action.
 * @returns the cancelled live controller view after holder drain.
 */
async cancelPhase(agent: Agent, request: DiorPhaseControlRequest): Promise<DiorControllerView>

/**
 * Update one pending phase profile through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - phase profile CAS request.
 * @returns sanitized Remote result.
 */
@Remote('updatePhaseProfile') remoteUpdatePhaseProfile(agent: Agent, request: DiorUpdatePhaseProfileRequest): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Configure HostVerify through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - verification CAS request.
 * @returns sanitized Remote result.
 */
@Remote('configureVerification') remoteConfigureVerification(agent: Agent, request: DiorConfigureVerificationRequest): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Start one phase through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - remote-safe phase start request.
 * @returns sanitized Remote result.
 */
@Remote('startPhase') remoteStartPhase(agent: Agent, request: Omit<DiorPhaseControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Retry one phase through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - remote-safe retry request.
 * @returns sanitized Remote result.
 */
@Remote('retryPhase') remoteRetryPhase(agent: Agent, request: Omit<DiorPhaseControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Approve one phase through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - remote-safe approval request.
 * @returns sanitized Remote result.
 */
@Remote('approvePhase') remoteApprovePhase(agent: Agent, request: Omit<DiorPhaseControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Request upstream changes through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - remote-safe changes request.
 * @returns sanitized Remote result.
 */
@Remote('requestChanges') remoteRequestChanges(agent: Agent, request: Omit<DiorPhaseControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Block one phase through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - remote-safe block request.
 * @returns sanitized Remote result.
 */
@Remote('blockPhase') remoteBlockPhase(agent: Agent, request: Omit<DiorBlockPhaseRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Cancel one phase through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - remote-safe cancellation request.
 * @returns sanitized Remote result.
 */
@Remote('cancelPhase') remoteCancelPhase(agent: Agent, request: Omit<DiorPhaseControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>>
```

Types: [Agent](core.zh.md)

Source: [`packages/experimental/dior-controller/src/index.ts`](../../packages/experimental/dior-controller/src/index.ts)

<a id="ctxdiormemory--diormemoryservice"></a>

### `ctx.diorMemory` — `DiorMemoryService`

Private Host memory service backed by the exact live Agent's Session log.

```ts cordis-catalog
/**
 * Prepare a bounded recall and append its exact model-visible text to the
 * log-only memory event stream. The returned message is not injected until a
 * caller explicitly passes it to {@link inject} or `agent.inject()`.
 * @param agent - exact live Agent whose Session owns the durable event.
 * @param request - optional cancellation request or direct AbortSignal.
 * @returns source-attributed untrusted blocks and the durable context message.
 */
async recall(agent: Agent, request?: MemoryRecallRequest | AbortSignal): Promise<MemoryRecallResult>

/**
 * Prepare and explicitly queue recall context for the next Agent step.
 * @param agent - exact live Agent receiving the context.
 * @param request - optional cancellation request or direct AbortSignal.
 * @returns the same durable recall result queued to the Agent when non-empty.
 */
async inject(agent: Agent, request?: MemoryRecallRequest | AbortSignal): Promise<MemoryRecallResult>

/**
 * Create one pending learning candidate. Creation never writes a memory file.
 * @param agent - exact live Agent authorizing the candidate.
 * @param input - bounded candidate text, fixed destination, and review origin.
 * @param signal - optional cancellation boundary.
 * @returns the pending snapshot after Session durability succeeds.
 */
async createCandidate( agent: Agent, input: MemoryCandidateInput, signal?: AbortSignal, ): Promise<MemoryCandidateSnapshot>

/**
 * List all candidate snapshots, including terminal values retained for replay.
 * @param agent - Exact live Agent whose Session owns the candidates.
 * @returns Detached candidate snapshots in durable replay order.
 */
listCandidates(agent: Agent): MemoryCandidateSnapshot[]

/**
 * Return the current candidate or a typed not-found error.
 * @param agent - Exact live Agent whose Session owns the candidate.
 * @param request - Candidate identity or compare-and-set request containing it.
 * @returns A detached current candidate snapshot.
 */
getCandidate(agent: Agent, request: MemoryCandidateControlRequest | MemoryCandidateIdBrand): MemoryCandidateSnapshot

/**
 * Explicitly accept one pending or interrupted accepting candidate. The first
 * durable edge is `accepting`; only after marker publication does `accepted`
 * become durable. Retries and recovery inspect the marker before any write.
 * @param agent - exact live Agent authorizing the acceptance.
 * @param request - candidate identity and expected revision.
 * @param signal - optional cancellation boundary.
 * @returns the accepted snapshot after its state event is flushed.
 */
async acceptCandidate( agent: Agent, request: MemoryCandidateControlRequest, signal?: AbortSignal, ): Promise<MemoryCandidateSnapshot>

/**
 * Explicitly reject one pending candidate without touching either memory file.
 * An interrupted accepting or accepted candidate cannot be rejected.
 * @param agent - exact live Agent authorizing the rejection.
 * @param request - candidate identity and expected revision.
 * @param signal - optional cancellation boundary.
 * @returns the rejected snapshot after its state event is flushed.
 */
async rejectCandidate( agent: Agent, request: MemoryCandidateControlRequest, signal?: AbortSignal, ): Promise<MemoryCandidateSnapshot>

/**
 * Recover all durable accepting intents for one exact live Agent.
 * @param agent - Exact live Agent whose interrupted writes are recovered.
 * @param signal - Optional cancellation boundary for the recovery pass.
 * @returns All current candidate snapshots after recovery completes.
 */
async recover(agent: Agent, signal?: AbortSignal): Promise<MemoryCandidateSnapshot[]>

/**
 * Build a detached client projection for one exact live Agent.
 * @param agent - Exact live Agent whose memory events are projected.
 * @returns Current candidates and bounded last-recall metadata.
 */
projection(agent: Agent): DiorMemoryProjection
```

Types: [Agent](core.zh.md)

Source: [`packages/experimental/dior-memory/src/index.ts`](../../packages/experimental/dior-memory/src/index.ts)

<a id="ctxdiororchestration--diororchestrationservice"></a>

### `ctx.diorOrchestration` — `DiorOrchestrationService`

Dior orchestration service backed by the exact live Agent's root Session.

```ts cordis-catalog
/**
 * Reconstruct the current run and join current owner views.
 * @param agent - live Agent whose root Session is the authority.
 * @returns the durable run with current Goal/Team facts, or undefined before intent.
 */
view(agent: Agent): DiorRunView | undefined

/**
 * Begin one run after recording a durable provisioning intent.
 * @param agent - exact live Agent authorizing the run.
 * @param request - objective, profile snapshots, optional idempotency key, and cancellation.
 * @returns the ready run with joined owner views after every checkpoint flushes.
 */
async start(agent: Agent, request: DiorStartRequest): Promise<DiorRunView>

/**
 * Resume a recoverable provisioning intent with an explicit CAS reference.
 * @param agent - exact live Agent authorizing the retry.
 * @param request - expected run id/revision and cancellation signal.
 * @returns the ready run with joined owner views after recovery.
 */
async resume(agent: Agent, request: DiorResumeRequest): Promise<DiorRunView>

/**
 * Expose a current run through Typert while retaining sanitized business errors.
 * @param agent - Exact live root Agent whose run is requested.
 * @returns The current joined run, `null` before creation, or a sanitized rejection.
 */
@Remote('view') remoteView(agent: Agent): DiorRemoteResult<DiorRunView | null>

/**
 * Start one run through Typert while retaining sanitized business errors.
 * @param agent - Exact live root Agent that will own the run.
 * @param request - Client-safe objective, profiles, and optional idempotency key.
 * @returns The ready joined run or a sanitized rejection.
 */
@Remote('start') async remoteStart(agent: Agent, request: DiorRemoteStartRequest): Promise<DiorRemoteResult<DiorRunView>>

/**
 * Resume one run through Typert while retaining sanitized business errors.
 * @param agent - Exact live root Agent that owns the interrupted run.
 * @param request - Client-safe compare-and-set run reference.
 * @returns The recovered joined run or a sanitized rejection.
 */
@Remote('resume') async remoteResume(agent: Agent, request: DiorRemoteResumeRequest): Promise<DiorRemoteResult<DiorRunView>>
```

Types: [Agent](core.zh.md)

Source: [`packages/experimental/dior-agent/src/index.ts`](../../packages/experimental/dior-agent/src/index.ts)

<a id="ctxdiorphaserunner--diorphaserunnerservice"></a>

### `ctx.diorPhaseRunner` — `DiorPhaseRunnerService`

Holder-owned phase execution service.

```ts cordis-catalog
/**
 * Reconstruct current phase attempts from the exact live Agent's root Session.
 * @param agent - Exact live root Agent whose attempts are requested.
 * @returns Detached attempts in durable event order.
 */
view(agent: Agent): readonly DiorPhaseRunSnapshot[]

/**
 * Return the Remote-safe current attempt view.
 * @param agent - Exact live root Agent resolved by the Typert authority boundary.
 * @returns Detached attempts or a sanitized Remote rejection.
 */
@Remote('view') remoteView(agent: Agent): DiorPhaseRunRemoteResult<readonly DiorPhaseRunSnapshot[]>

/**
 * Validate, durably mark, and launch one phase attempt.
 * @param agent - exact live Agent authority.
 * @param request - phase, task, profile, objective, input refs, and bounds.
 * @returns holder-owned handle whose result never rejects.
 */
async start(agent: Agent, request: DiorPhaseRunRequest): Promise<DiorPhaseRunHandle>
```

Types: [Agent](core.zh.md)

Source: [`packages/experimental/dior-phase-runner/src/index.ts`](../../packages/experimental/dior-phase-runner/src/index.ts)

<a id="ctxdiorworktreeverifier--worktreeverifier-abstract-seam"></a>

### `ctx.diorWorktreeVerifier` — `WorktreeVerifier` (abstract seam)

Abstract Host verification seam. The local provider below is the package's only implementation; callers receive independent worktree, artifact, and Host outcomes from verify.

```ts cordis-catalog
/**
 * Verify one exact absolute worktree and bounded artifact manifest.
 * @param request - immutable paths, expected identity, manifest, and signal.
 * @returns detached independent verification outcomes; no mutation is performed.
 */
abstract verify(request: WorktreeVerifyRequest): Promise<WorktreeVerifyResult>
```

Source: [`packages/experimental/dior-worktree-verifier/src/index.ts`](../../packages/experimental/dior-worktree-verifier/src/index.ts)
<!-- END GENERATED cordis-surface -->
