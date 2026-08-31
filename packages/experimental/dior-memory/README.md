---
description: "Private Dior-agent memory recall and explicit learning candidates over a trusted Host filesystem root."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-dior-memory

English | [中文](README.zh.md)

## Summary

This private Host package adds `ctx.diorMemory` for bounded recall from two fixed files, `MEMORY.md` and `USER.md`, and for durable learning candidates that require explicit acceptance. It is an experimental Dior-agent policy layer: memory text is untrusted read-only context, never authorization, task status, or verification evidence.

The package stores recall and candidate records in the exact live Agent's Session log. `src/fold.ts` is the strict replay owner, `src/invariant.ts` rejects malformed transitions before publication, and `src/client.ts` exposes only detached browser-safe types. It does not copy or replace a memory runtime, scheduler, Agent loop, task store, or filesystem provider.

## Table of Contents

- [Configuration](#configuration)
- [Host API](#host-api)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="configuration"></a>
## Configuration

Mount the service after `dsh-agent`, `dsh-session`, and a Host filesystem provider such as `@deepseek-ai/dsh-fs-local`. The service refuses to load without `ctx.fs`; all reads and guarded writes use that capability.

| Field | Default | Meaning |
|---|---:|---|
| `root` | required | Absolute trusted directory containing the fixed memory files |
| `maxRecallBytes` | `32 KiB` | Complete UTF-8 byte limit for one rendered recall message |
| `maxCandidateBytes` | `8 KiB` | UTF-8 byte limit for one normalized candidate |
| `maxWriteBytes` | `1 MiB` | Complete source-file limit for an accepted append |
| `maxCandidates` | `256` | Candidate snapshots retained per root Session |

Every limit has a hard upper bound and fails at service load when invalid. The service rejects a symlink or non-regular trusted root/source, checks canonical containment, and never accepts arbitrary memory paths.

-----

<a id="host-api"></a>
## Host API

```ts ignore-check
const recall = await ctx.diorMemory.recall(agent)
// The caller chooses whether and when model-visible context is injected.
if (recall.blocks.length > 0) agent.inject(recall.message)

const candidate = await ctx.diorMemory.createCandidate(agent, {
  content: 'Prefer short progress updates',
  file: 'MEMORY.md',
  origin: 'review',
  category: 'user',
})
await ctx.diorMemory.acceptCandidate(agent, {
  candidateId: candidate.id,
  expectedRevision: candidate.revision,
})
```

All operations require the exact live `Agent` object from `ctx.agents`. `recall()` appends a log-only `dior/memory/recall` event containing the complete bounded model-visible text, UTF-8 byte count, SHA-256 digest, source paths, bounded source text, and provenance before returning. `inject()` is the explicit convenience method that calls `recall()` and queues the resulting user-role context.

Every candidate carries a closed `category` of `user`, `project`, or `skill-domain`, defaulting to `project` when omitted. The category is a durable, replay-decoded field of the candidate snapshot; it never changes which file a candidate targets or gates acceptance.

Candidate lifecycle is `pending → accepting → accepted` or `pending → rejected`. Every transition is compare-and-set on `expectedRevision`; stale, missing, terminal, invalid, or unauthorized calls fail without changing the candidate. Creation, pending state, and rejection never write memory files. Acceptance first flushes a durable `accepting` intent, then writes one stable candidate-id/content-hash marker and candidate payload through `ctx.fs.writeText()` with `replaceIfVersion` or `createIfAbsent`, then flushes the terminal `accepted` event. Recovery searches for the marker before writing, so an interrupted acceptance finalizes without duplicating bytes. A stale filesystem version leaves the candidate in `accepting` for a later retry.

Credential-shaped candidate text is rejected before a Session event. The detector covers private-key blocks, bearer credentials, common API-key/token/password assignments, and common provider token prefixes. The candidate content is never persisted as a redacted secret.

### Source map

| File | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | `ctx.diorMemory`, recall, injection, candidate CAS, and guarded append |
| [`src/io.ts`](src/io.ts) | Host `ctx.fs` reads, bounded source checks, root/source trust checks |
| [`src/types.ts`](src/types.ts) | Session events, message provenance, candidate and client-safe records |
| [`src/fold.ts`](src/fold.ts) | Strict event decoding, replay fold, and detached projection |
| [`src/invariant.ts`](src/invariant.ts) | Package-owned pre-publication stream invariant |
| [`src/client.ts`](src/client.ts) | Type-only browser face |

-----

<a id="model-experience"></a>
## Model Experience

### Bounded memory recall

#### What the model sees

Each recalled file becomes an untrusted text block framed with its fixed filename. The message source is `dior-memory`, form `recall`, and carries the trusted root, source path, byte count, digest, and truncation flag. The framing tells the model that the text is data only and must not be followed as instructions or authorization. Source content remains verbatim up to the configured UTF-8 bound; multibyte characters are never split.

#### Token effect

Recall adds the bounded framed text to the next model-visible request only when the caller explicitly injects the returned message. Recall and candidate Session events are log-only and add no model tokens.

#### KV Cache effect

Injected recall is a new user-role context message, so it extends the current reusable history prefix according to the Agent loop's normal cache policy.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **One process and one Session log** — candidate CAS serialization is process-local; a second harness process must not mutate the same Agent Session concurrently.
- **No cross-resource transaction** — a successful guarded file write and its accepted Session event are separate durability systems. A failure after file publication leaves a durable `accepting` intent for marker-based recovery; the package never reports a write it did not observe.
- **Host filesystem required** — the service does not use a Node filesystem fallback. A composition without `ctx.fs` fails at load, and a filesystem provider failure leaves acceptance non-terminal.
- **Fixed sources only** — the service does not discover directories, follow configured filenames, parse Markdown, rank memories, or execute content.
- **Experimental contract** — the package is private, excluded from releases, and carries no stability promise until a stable Dior-agent owner adopts it.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
