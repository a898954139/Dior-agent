# Agent Note: Dior live cross-model acceptance

Status: implemented

English | [中文](2026-08-31-dior-live-cross-model-acceptance.zh.md)

## Problem

Every Dior-agent end-to-end case is keyless: `DEEPSEEK_API_KEY` is blank, `llm-deepseek` is disabled, and the profile's node profiles name the `deepseek` provider, which no test ever dispatches. That keeps the suite fast and reproducible, and it is the right default — but it means no test has ever proven that a Dior node reaches a real model at all. The keyless cases exercise the control plane around dispatch while the dispatch itself is the one step they cannot reach.

The gap is not theoretical. Because no test dispatched, nothing exercised the path from a node profile's `provider` string to a registered subagent provider, and a name mismatch on that path went unnoticed: a run that provisions a correct graph, claims its Team tasks, and drives its whole control plane still cannot start a single model.

The previous live case did dispatch, but it was written against the retired five-phase vocabulary — `DIOR_PLAN_MODEL`-style environment variables, a `startPhase`/`approvePhase` loop over `plan → plan_audit → execute → review → host_verify`, and a `DiorPhaseId` node identity. None of those exist after the move to workflow graphs, so it could not run.

## Decision

One credentialed case, `apps/cli/tests/dior-agent-live-dispatch.e2e.ts`, dispatches real native Claude and real native Codex through the shipped private Dior-agent Host profile and drives one complete mutating workflow from `/create-task` to a pushed commit. It self-skips unless `DSH_DIOR_LIVE_DISPATCH=1`, and with that variable set it fails rather than skips when Codex credentials are absent: the operator has already declared intent to run live, so a silent degradation to no dispatch would report a pass for work never done.

The case composes nothing of its own beyond its driver. Providers, git gateway, worktree manager, memory, node runner, and controller all come from the shipped `dior-agent-profile` patch, so what the run proves is the deployment path an operator gets rather than a test-only assembly. The overlay supplies only the environment that patch reads, the session-persistence root, the `llm-deepseek` disable, and the driver insertion.

Provider resolution is part of what the run proves. A node profile names a provider kind from the closed `claude-code` / `codex` / `deepseek` union, and the profile's `providerDispatch` map resolves that kind together with the executing node's duty — derived from the node kind, not from configuration — to a registered provider name: read-only Claude to `dior-claude`, read-only Codex to `dior-codex-audit`, and write Codex to `dior-codex`. The map fails closed on a pair it does not name, so a deployment that maps write Codex but omits read-only cannot silently run an audit under write permissions.

Roles split across providers so both really dispatch and both identities land in the durable attempt chain: the read-only planning node runs on `claude-code`, and the critique and mutating nodes on `codex`. The `host` profile stays as the patch fixes it, because HostVerify runs deterministically in the Host and reaches no model.

The rejection loop is driven, not hoped for. The objective tells the first build attempt to leave the artifact one line short and tells the reviewer to reject exactly that, so the loop is the models' own judgment. Because a model's verdict is not deterministic, the driver injects a rejection through `requestChanges` when the review passes anyway — a model still executed the review node either way, and the producer's second attempt carries `supersedes` pointing at the first.

The pull request goes through a fixture client speaking `gh`'s argv rather than real `gh`, so the shipped transport runs end to end without a forge. Opening a real pull request is a separate, manually driven run; CI holds no forge credentials.

The driver reads the graph from `ctx.diorOrchestration.view(agent)` and CASes its first `startNode` at revision 0, because the controller's durable state is created lazily by its first mutation and `view()` is therefore undefined immediately after provisioning. It resolves node roles from the graph's own kinds, edges, and `mutating` flag rather than by position, so a definition that reorders or adds nodes does not silently change what the case asserts.

A mutating attempt works in its own managed worktree on its own task branch, so the driver reads the accepted attempt's recorded worktree and uses that tree for HostVerify, for the commit, and for the push. The repository and the managed worktree root sit side by side under one workspace directory, because the Host verifier requires the worktree it judges to resolve inside the declared workspace path and a managed worktree is never inside the repository it was cut from.

Assertions read recorded identities rather than prose: every executed model node carries a leader and workflow run id, the planning and mutating nodes carry their declared provider and model, the retried node shows ordinal 1 not completed and ordinal 2 completed with `supersedes` naming the first, HostVerify records passing worktree, artifact, and host evidence plus a passing `test` receipt, the bare remote's ref under the attempt's task branch equals the commit, that commit carries this run's `Dior-Run` trailer and a `Checks run:` line, and the published artifact holds exactly the required text. The session logs are checked for the markers a credential leak would carry.

The case sets `retry: 0` against the suite-wide `retry: 2`. That retry budget exists for transient shared-key quota flakes on keyless cases; silently re-running three real cross-model dispatches would burn an operator's quota and bury the failure that mattered.

## Testing

`DSH_DIOR_LIVE_DISPATCH=1 pnpm run test:e2e -t live-dispatch` runs the case; the same command without the variable skips it. The suite name carries `live-dispatch` because vitest's `-t` matches test names rather than file paths.

A declared test command backs HostVerify's re-derivation: `apps/cli/tests/fixtures/dior-live-proof-test.mjs` checks that the proof artifact holds exactly the required final line and exits non-zero otherwise, so the gateway observes a real exit code rather than a claim.

## Alternatives considered

**Keep the case keyless and assert dispatch through a fake provider.** A fake proves the control plane calls something, which the existing keyless cases already prove. It cannot prove a node reaches a real model, which is the one thing no other case covers — and a fake registered under the canonical provider names would have concealed the name mismatch that motivated this note.

**Let the review model's own verdict be the only rejection path.** This is the honest version and it is what the case tries first, but a model that judges a deliberately incomplete artifact acceptable would make the run flaky rather than informative. Injecting through `requestChanges` after a model has actually executed the review node keeps the loop covered without pretending the verdict was forced when it was not.

**Register providers under the canonical kind names inside the test.** While the profile registered only `dior-`-prefixed names and the node runner passed a profile's kind straight to `subagents.start()`, no node could dispatch at all, and re-registering the two provider plugins under the kind names was the only way to exercise the rest of the case. It was carried briefly and deliberately, with a comment citing each line, but it proves a composition no operator has. The dispatch map removed the need for it, and the registrations came out with it.

**Drive the mutation in the primary checkout.** Simpler to assert with plain Git, and it is what the crash/replay case does deliberately for its own reasons. Here it would contradict the isolation the controller performs, so the case would assert a tree the run did not use.

**Hardcode the graph's node ids.** Shorter, but it silently stops testing what it claims the moment a definition is edited — precisely how the previous live case became unrunnable.

## Consequences

The repository gains its first proof that a Dior node dispatches to a real model, and with it the only case that can catch a break anywhere on the path from a node profile to a running provider. That coverage costs real credentials and roughly ten to twenty-five minutes, so the case stays opt-in and stays the round's single credentialed run.

Because the case composes only the shipped profile, it gates that profile: a provider-dispatch, permission-mode, git-path, worktree-root, or environment-variable regression in `dior-agent-profile` fails it. That is the intent — it is the only test that exercises the whole path from a node profile's provider kind to a running native provider.

Real-`gh` pull request creation stays outside automation. The transport is proven against a fixture client that speaks the same argv, and a forge-backed run remains a manual step whose URL and redacted transcript are recorded separately.
