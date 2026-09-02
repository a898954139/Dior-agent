# Dior-agent

English | [中文](dior.zh.md)

Private experimental Dior-agent packages turn one root Session into a bounded five-phase software workflow: `plan`, `plan_audit`, `execute`, `review`, and `host_verify`. The subsystem deliberately splits provisioning, phase control, memory recall, phase execution, and Host verification so each durable fact has one owner.

## Service split

| Service | Package | Owns |
|---|---|---|
| `ctx.diorOrchestration` | [`packages/experimental/dior-agent`](../../packages/experimental/dior-agent/README.md) | One root-scoped run snapshot, provider profile snapshots, Goal reference, and five linear Team task references |
| `ctx.diorController` | [`packages/experimental/dior-controller`](../../packages/experimental/dior-controller/README.md) | Exact-revision phase controls, current phase attempts, handoffs, Host evidence, and Goal completion coordination |
| `ctx.diorMemory` | [`packages/experimental/dior-memory`](../../packages/experimental/dior-memory/README.md) | Bounded recall from fixed trusted memory files and explicitly accepted learning candidates |
| `ctx.diorNodeRunner` | [`packages/experimental/dior-node-runner`](../../packages/experimental/dior-node-runner/README.md) | One already-authorized phase attempt through a bounded leader and workflow run |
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
| [`client-ui-dior-tasks`](../../packages/experimental/client-ui-dior-tasks/README.md) | Cross-session Tasks board, derived purely client-side from existing Session list projections |
| [`dior-memory`](../../packages/experimental/dior-memory/README.md) | Bounded memory recall and learning candidate lifecycle |
| [`dior-node-runner`](../../packages/experimental/dior-node-runner/README.md) | Authorized phase attempt execution |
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
 * @param input - bounded candidate input from a review-kind node.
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
 * Update one pending node's provider profile snapshot.
 * @param agent - exact live Agent used for root authorization.
 * @param request - node profile and expected controller revision.
 * @returns the updated live controller view.
 */
async updateNodeProfile(agent: Agent, request: DiorUpdateNodeProfileRequest): Promise<DiorControllerView>

/**
 * Configure the explicit HostVerify specification before any HostVerify node starts.
 * @param agent - exact live Agent used for root authorization.
 * @param request - bounded verification spec and expected revision.
 * @returns the updated live controller view.
 */
async configureVerification(agent: Agent, request: DiorConfigureVerificationRequest): Promise<DiorControllerView>

/**
 * Start one ready node attempt with the exact current Team task.
 * @param agent - exact live Agent used for root authorization.
 * @param request - node, expected revision, and optional Host cancellation signal.
 * @returns the settled controller view after the attempt or approval gate.
 */
async startNode(agent: Agent, request: DiorNodeControlRequest): Promise<DiorControllerView>

/**
 * Retry one failed, cancelled, blocked, or changes-requested node.
 * @param agent - exact live Agent used for root authorization.
 * @param request - node, expected revision, and optional cancellation signal.
 * @returns the settled controller view after the new attempt.
 */
async retryNode(agent: Agent, request: DiorNodeControlRequest): Promise<DiorControllerView>

/**
 * Approve a manual or required node and complete its Team task by CAS.
 * @param agent - exact live Agent used for root authorization.
 * @param request - awaiting node and expected revision.
 * @returns the updated live controller view.
 */
async approveNode(agent: Agent, request: DiorNodeControlRequest): Promise<DiorControllerView>

/**
 * Route a rewinding node's changes request to the producer the graph names.
 * @param agent - exact live Agent used for root authorization.
 * @param request - rewinding node (audit or review kind) and expected revision.
 * @returns the rewound live controller view.
 */
async requestChanges(agent: Agent, request: DiorNodeControlRequest): Promise<DiorControllerView>

/**
 * Block one node, optionally applying an exact Goal control action.
 * @param agent - exact live Agent used for root authorization.
 * @param request - node, bounded reason, expected revision, and optional Goal action.
 * @returns the blocked live controller view after holder drain.
 */
async blockNode(agent: Agent, request: DiorBlockNodeRequest): Promise<DiorControllerView>

/**
 * Cancel one node, releasing its Team task and holder-owned execution.
 * @param agent - exact live Agent used for root authorization.
 * @param request - node, expected revision, and optional Goal action.
 * @returns the cancelled live controller view after holder drain.
 */
async cancelNode(agent: Agent, request: DiorNodeControlRequest): Promise<DiorControllerView>

/**
 * Update one pending node profile through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - node profile CAS request.
 * @returns sanitized Remote result.
 */
@Remote('updateNodeProfile') remoteUpdateNodeProfile(agent: Agent, request: DiorUpdateNodeProfileRequest): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Configure HostVerify through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - verification CAS request.
 * @returns sanitized Remote result.
 */
@Remote('configureVerification') remoteConfigureVerification(agent: Agent, request: DiorConfigureVerificationRequest): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Start one node through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - remote-safe node start request.
 * @returns sanitized Remote result.
 */
@Remote('startNode') remoteStartNode(agent: Agent, request: Omit<DiorNodeControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Retry one node through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - remote-safe retry request.
 * @returns sanitized Remote result.
 */
@Remote('retryNode') remoteRetryNode(agent: Agent, request: Omit<DiorNodeControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Approve one node through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - remote-safe approval request.
 * @returns sanitized Remote result.
 */
@Remote('approveNode') remoteApproveNode(agent: Agent, request: Omit<DiorNodeControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Request upstream changes through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - remote-safe changes request.
 * @returns sanitized Remote result.
 */
@Remote('requestChanges') remoteRequestChanges(agent: Agent, request: Omit<DiorNodeControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Block one node through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - remote-safe block request.
 * @returns sanitized Remote result.
 */
@Remote('blockNode') remoteBlockNode(agent: Agent, request: Omit<DiorBlockNodeRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Cancel one node through the generated Remote face.
 * @param agent - exact live Agent used for authorization.
 * @param request - remote-safe cancellation request.
 * @returns sanitized Remote result.
 */
@Remote('cancelNode') remoteCancelNode(agent: Agent, request: Omit<DiorNodeControlRequest, 'signal'>): Promise<DiorControllerRemoteResult<DiorControllerView>>

/**
 * Start every node the graph has made ready, one settlement after another,
 * until the run has nothing dispatchable or stops. This is the product's
 * automatic execution (AC-006/AC-019): an enabled deployment runs a created
 * task to delivery without a human starting each node, and every stop cause
 * remains the durable blocked or failed state a human resumes through
 * retryNode, which continues the run again. A no-op when `autoContinue` is
 * disabled or a continuation for this root is already running; never
 * rejects — failures settle into durable run state.
 * @param agent - exact live Agent whose run should continue.
 */
continueRun(agent: Agent): void
```

Types: [Agent](core.md)

Source: [`packages/experimental/dior-controller/src/index.ts`](../../packages/experimental/dior-controller/src/index.ts)

<a id="ctxdiorgitgateway--diorgitgateway-abstract-seam"></a>

### `ctx.diorGitGateway` — `DiorGitGateway` (abstract seam)

Abstract git gateway seam. The local provider below is this package's only implementation. Every operation returns a fail-closed result rather than throwing, so a caller branches on `ok` and `failures` instead of distinguishing rejection classes.

```ts cordis-catalog
/**
 * Re-run one node's declared test command inside its attempt worktree and
 * emit a receipt derived from the observed exit code alone.
 * @param request - worktree identity, declared argv command, timeout, and the node's claim.
 * @returns the derived receipt and observation, or bounded failures.
 */
abstract verifyTests(request: VerifyTestsRequest): Promise<VerifyTestsResult>

/**
 * Create this run's auto-commit in an attempt worktree, staging exactly the
 * requested paths and probing first for a commit this run already made.
 * @param request - worktree, run and attempt identity, message parts, receipt-backed gates, and the staging allowlist.
 * @param agent - Agent whose Session records the intent and outcome; omitted when the caller logs them.
 * @returns the created or already-present commit, or bounded failures.
 */
abstract commit(request: GitCommitRequest, agent?: Agent): Promise<GitCommitResult>

/**
 * Publish the attempt's task branch to the configured remote, probing first
 * for a remote ref already standing at the local head.
 * @param request - worktree, remote, branch, and the head commit expected locally.
 * @param agent - Agent whose Session records the intent and outcome; omitted when the caller logs them.
 * @returns the published ref, or bounded failures.
 */
abstract push(request: GitPushRequest, agent?: Agent): Promise<GitPushResult>

/**
 * Open a pull request from the task branch to the target branch, probing
 * first for one already open from that branch. Never merges it.
 * @param request - worktree, branches, title, prose body, and the receipts summarized as evidence.
 * @param agent - Agent whose Session records the intent and outcome; omitted when the caller logs them.
 * @returns the opened or already-open request's URL, or bounded failures.
 */
abstract createPullRequest(request: PullRequestCreateRequest, agent?: Agent): Promise<PullRequestCreateResult>

/**
 * Evaluate which security triggers one mutating attempt's changes fire.
 *
 * Pure: it reads changed paths and diff content, never a node's objective
 * text, and reports hits for the controller to act on rather than acting.
 *
 * @param input - the attempt's changed repository-relative paths and unified diff text.
 * @returns which trigger classes fired, with bounded matching evidence.
 */
abstract securityTriggers(input: SecurityTriggerInput): SecurityTriggerResult
```

Types: [Agent](core.md)

Source: [`packages/experimental/dior-git-gateway/src/index.ts`](../../packages/experimental/dior-git-gateway/src/index.ts)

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

<a id="ctxdiornoderunner--diornoderunnerservice"></a>

### `ctx.diorNodeRunner` — `DiorNodeRunnerService`

Holder-owned node execution service.

```ts cordis-catalog
/**
 * Reconstruct current node attempts from the exact live Agent's root Session.
 * @param agent - Exact live root Agent whose attempts are requested.
 * @returns Detached attempts in durable event order.
 */
view(agent: Agent): readonly DiorNodeRunSnapshot[]

/**
 * Return the Remote-safe current attempt view.
 * @param agent - Exact live root Agent resolved by the Typert authority boundary.
 * @returns Detached attempts or a sanitized Remote rejection.
 */
@Remote('view') remoteView(agent: Agent): DiorNodeRunRemoteResult<readonly DiorNodeRunSnapshot[]>

/**
 * Validate, durably mark, and launch one node attempt.
 * @param agent - exact live Agent authority.
 * @param request - node identity and kind, task, profile, objective, input refs, and bounds.
 * @returns holder-owned handle whose result never rejects.
 */
async start(agent: Agent, request: DiorNodeRunRequest): Promise<DiorNodeRunHandle>
```

Types: [Agent](core.md)

Source: [`packages/experimental/dior-node-runner/src/index.ts`](../../packages/experimental/dior-node-runner/src/index.ts)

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
 * Begin one run after validating its GraphSpec and recording a durable
 * provisioning intent. An invalid GraphSpec creates no Goal and no task.
 * @param agent - exact live Agent authorizing the run.
 * @param request - objective, GraphSpec, repository, target branch, optional idempotency key, and cancellation.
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
 * @param request - Client-safe objective, GraphSpec, repository, target branch, and optional idempotency key.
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

<a id="ctxdiorworkflowcatalog--workflowcatalog-abstract-seam"></a>

### `ctx.diorWorkflowCatalog` — `WorkflowCatalog` (abstract seam)

Abstract workflow-catalog seam. A provider answers from whatever definition source it owns; the local provider below answers from this package's own pure data. Every method is synchronous and side-effect free, because a catalog answer never touches a repository, a session, or a model.

```ts cordis-catalog
/**
 * List every workflow identity this catalog can select or materialize.
 * @returns the identities in a stable order.
 */
abstract list(): readonly DiorWorkflowId[]

/**
 * Read one definition's pure data, for a UI that renders the shape before a
 * run exists.
 * @param id - a catalog workflow identity.
 * @returns the definition's revision, summary, profiles, and nodes.
 */
abstract definition(id: DiorWorkflowId): DiorWorkflowDefinition

/**
 * Classify one objective deterministically (AC-003).
 * @param objective - the objective text supplied to `/create-task`.
 * @returns the selected workflow, the reason recorded on the run, and
 * whether the selection fell back for want of a matching rule.
 * @throws DiorObjectiveError when the objective is empty or over its bound.
 */
abstract select(objective: string): DiorWorkflowSelection

/**
 * Build the validated GraphSpec for one workflow.
 * @param id - the catalog workflow to materialize.
 * @param selectionReason - bounded text recording why this workflow was chosen.
 * @param profiles - optional profile catalog binding role names to providers.
 * @returns a GraphSpec that has passed every contract validator.
 * @throws DiorContractError when the resulting spec fails a validator.
 */
abstract materialize( id: DiorWorkflowId, selectionReason: string, profiles?: { readonly [profileId: string]: PhaseProfile }, ): GraphSpec

/**
 * Complete a caller's bounded contribution into a validated `custom`
 * GraphSpec. The mandatory review, security-review, and Host-verification
 * nodes are appended by the catalog and cannot be supplied, replaced, or
 * omitted by the caller.
 * @param request - contributed profiles, work nodes, and selection reason.
 * @returns a GraphSpec that has passed every contract validator.
 * @throws DiorContractError when the contribution is not composable or the
 * completed graph violates a GraphSpec policy.
 */
abstract compose(request: DiorCompositionRequest): GraphSpec
```

Source: [`packages/experimental/dior-workflow-catalog/src/index.ts`](../../packages/experimental/dior-workflow-catalog/src/index.ts)

<a id="ctxdiorworktreemanager--diorworktreemanager-abstract-seam"></a>

### `ctx.diorWorktreeManager` — `DiorWorktreeManager` (abstract seam)

Abstract managed-worktree seam. The local provider below is this package's only implementation. Every operation returns a fail-closed result rather than throwing, so a caller branches on `ok` and `failures` instead of distinguishing rejection classes.

```ts cordis-catalog
/**
 * Create one isolated worktree and unique task branch for one run attempt.
 * @param request - expected repository, base ref, run identity, and attempt ordinal.
 * @returns the created worktree's detached identity, or bounded failures.
 */
abstract create(request: WorktreeCreateRequest): Promise<WorktreeCreateResult>

/**
 * Report independently observed status for one managed worktree.
 * @param request - expected repository, worktree path, and expected-path allowlist.
 * @returns identity, cleanliness, changed paths, and unexpected paths, or bounded failures.
 */
abstract status(request: WorktreeStatusRequest): Promise<WorktreeStatusResult>

/**
 * Remove exactly one managed worktree.
 * @param request - expected repository and the managed worktree path to remove.
 * @returns success, or bounded failures; the primary checkout is always refused.
 */
abstract cleanup(request: WorktreeCleanupRequest): Promise<WorktreeCleanupResult>
```

Source: [`packages/experimental/dior-worktree-manager/src/index.ts`](../../packages/experimental/dior-worktree-manager/src/index.ts)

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
