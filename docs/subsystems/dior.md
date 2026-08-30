# Dior-agent

English | [中文](dior.zh.md)

Private experimental Dior-agent packages turn one root Session into a bounded five-phase software workflow: `plan`, `plan_audit`, `execute`, `review`, and `host_verify`. The subsystem deliberately splits provisioning, phase control, memory recall, phase execution, and Host verification so each durable fact has one owner.

## Service split

| Service | Package | Owns |
|---|---|---|
| `ctx.diorOrchestration` | [`packages/experimental/dior-agent`](../../packages/experimental/dior-agent/README.md) | One root-scoped run snapshot, provider profile snapshots, Goal reference, and five linear Team task references |
| `ctx.diorController` | [`packages/experimental/dior-controller`](../../packages/experimental/dior-controller/README.md) | Exact-revision phase controls, current phase attempts, handoffs, Host evidence, and Goal completion coordination |
| `ctx.diorMemory` | [`packages/experimental/dior-memory`](../../packages/experimental/dior-memory/README.md) | Bounded recall from fixed trusted memory files and explicitly accepted learning candidates |
| `ctx.diorPhaseRunner` | [`packages/experimental/dior-phase-runner`](../../packages/experimental/dior-phase-runner/README.md) | One already-authorized phase attempt through a bounded leader and workflow run |
| `ctx.diorWorkflowCatalog` | [`packages/experimental/dior-workflow-catalog`](../../packages/experimental/dior-workflow-catalog/README.md) | The six reusable workflow definitions, deterministic objective selection, and bounded `custom` composition into a validated GraphSpec |
| `ctx.diorWorktreeVerifier` | [`packages/experimental/dior-worktree-verifier`](../../packages/experimental/dior-worktree-verifier/README.md) | Read-only Git worktree, artifact, and Host evidence for an explicit HostVerify request |

## Current architecture

The core service provisions recoverable state only: it creates one Goal and five ordered Agent Teams tasks, then records a `ready` run snapshot. It never executes a phase, retries automatically, or adopts unrelated Goals or tasks. Current Goal and Team facts are joined by view calls from their owning services instead of being copied into the Dior run.

The controller is the mutation surface after provisioning. Every write uses an exact live Agent plus a root-Session compare-and-set revision. It claims and releases Team tasks, asks memory for source-attributed untrusted context, delegates one bounded attempt to the phase runner, records phase decisions, and completes the Goal only after all five Team tasks are complete and HostVerify has passed.

The phase runner owns execution mechanics for one phase attempt, not policy. It records bounded input metadata, starts a low-effort workflow-generating leader through the existing Subagent service, accepts raw strict JSON or one prose-free `json` fence, and starts the Workflow Engine with the phase-selected provider, model, and reasoning effort as child defaults. Team status, retries, approval, and phase readiness remain controller responsibilities.

Memory and Host verification are side capabilities. Memory recall is explicit untrusted model context and never authorization, task state, or evidence. Host verification reads one supplied local worktree and artifact manifest without creating, switching, merging, repairing, or deleting a checkout; worktree, artifact, and Host outcomes remain independently visible.

## Package map

| Package | Role |
|---|---|
| [`dior-agent`](../../packages/experimental/dior-agent/README.md) | Durable run provisioning and replay |
| [`command-dior-agent`](../../packages/experimental/command-dior-agent/README.md) | Human `/create-task` command consumer for provisioning |
| [`dior-controller`](../../packages/experimental/dior-controller/README.md) | Phase control plane and Remote surface |
| [`client-ui-dior-agent`](../../packages/experimental/client-ui-dior-agent/README.md) | Browser board, controls, trace, and Host evidence view |
| [`dior-memory`](../../packages/experimental/dior-memory/README.md) | Bounded memory recall and learning candidate lifecycle |
| [`dior-phase-runner`](../../packages/experimental/dior-phase-runner/README.md) | Authorized phase attempt execution |
| [`dior-workflow-catalog`](../../packages/experimental/dior-workflow-catalog/README.md) | The six workflow definitions, objective selection, and bounded composition |
| [`dior-worktree-verifier`](../../packages/experimental/dior-worktree-verifier/README.md) | Local read-only HostVerify evidence |
| [`dior-agent-presets`](../../packages/experimental/dior-agent-presets/README.md) | Static role-scoped preset tree for phase agents |
| [`dior-agent-profile`](../../packages/experimental/dior-agent-profile/README.md) | Ordered Host composition for providers, services, presets, and `/create-task` |
| [`dior-agent-web-profile`](../../packages/experimental/dior-agent-web-profile/README.md) | Static Web composition for the Dior Client UI |

## Live dispatch evidence

[`apps/cli/tests/dior-agent-live-dispatch.e2e.ts`](../../apps/cli/tests/dior-agent-live-dispatch.e2e.ts) is an explicit opt-in E2E guarded by `DSH_DIOR_LIVE_DISPATCH=1`. It composes the real Dior profile in an isolated temporary Git repository and dedicated Codex home, then drives native Claude Plan, native Codex PlanAudit, native Codex Execute, native Claude Review, and deterministic HostVerify to Goal completion. Assertions require real phase and workflow run identities, corrective rewind attempts when Review requests changes, independent Host evidence, and an artifact that appears only after Execute. The test skips without the opt-in environment variable and never prints authentication contents.

## Boundaries

- Dior-agent is private and experimental; package contracts can change and official releases must not depend on them.
- Provider profiles are durable snapshots, but provider resolution, model turns, token accounting, and child-agent accounting stay with the existing LLM, Subagent, Workflow, Agent, and Session services. Dior uses separate read-only audit and workspace-write execution Codex providers backed by a dedicated `DIOR_CODEX_HOME`; Claude loads no settings tiers and denies native write tools for Plan and Review.
- Worktree creation, merge, repair, cleanup, automatic retry, and promotion remain explicit future capabilities outside the current service split.
- The native desktop shell is deferred; the Web profile is the reusable Client surface for a later desktop host.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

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

Types: [Agent](core.md)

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

Types: [Agent](core.md)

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

Types: [Agent](core.md)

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

Types: [Agent](core.md)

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
