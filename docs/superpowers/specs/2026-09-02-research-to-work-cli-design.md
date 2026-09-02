# Research-to-Work CLI Design

## Status

Approved direction for implementation planning. This document defines the first vertical slice of the product loop:

```text
external/local source
  -> Source Registry and ingest
  -> cited research
  -> decision draft
  -> Work-OS issue
  -> Agent Work Run
  -> verification output
  -> review-required project knowledge draft
  -> reviewed project knowledge
```

The first executable source is an existing `vaultPath` note. URL capture remains supported through the existing provider and access gates, but is not required for the deterministic acceptance run.

## Problem

LLM Wiki already owns separately governed operations for Source Registration, ingest, citation-backed query, decision capture, Work-OS issues, Work Runs, and output governance. These operations are proven independently, but no application-layer flow carries their identities and provenance across the whole loop. Users and agents must manually reconnect:

- Source and ingest evidence
- Query citations and decision references
- Decisions and executable issues
- Issues and Work Runs
- Verification evidence and governed output/promotion

Adding more independent commands would increase the number of manual joins without proving the product promise. The missing capability is a resumable orchestration boundary, not another domain owner.

## Goals

1. Provide a CLI-first, JSON-producing workflow named `llmwiki-workflow`.
2. Execute the existing Source, Query, Conversation, Project, and Workflow operations in a governed sequence.
3. Carry canonical `projectId`, `sourceId`, `ingestRunId`, `evidencePath`, citation targets, `decisionPath`, `workItemId`, and `workRunId` through each stage.
4. Persist only bounded, secret-safe workflow receipts so an interrupted flow can be inspected and resumed.
5. Preserve existing authority boundaries: Source owns ingest, Query owns retrieval, Conversation owns decision notes, Project owns issue truth, and Workflow owns Work Run state/output routing.
6. Make the complete chain testable with a filesystem-only fixture and no network, provider login, model API, or external tracker.

## Non-goals for the first slice

- No automatic or implicit promotion of a knowledge claim. The explicit `promote` stage is in scope and requires a reviewer; it never promotes merely because execution succeeded.
- No automatic invention of a business decision from uncited prose. The decision payload is explicit CLI input, enriched with the research citations.
- No provider-specific scraper, browser automation, or login management.
- No external GitHub, Gitea, Linear, Plane, or forge mutation.
- No replacement of the existing Work Driver. The first slice uses the governed manual Work Run start path and exposes the resulting handoff; a future driver can claim the issue through its existing lease protocol.

## User-facing CLI

The binary is `llmwiki-workflow`.

The first command family is `research-to-work` with explicit resumable stages:

```text
llmwiki-workflow research-to-work start
llmwiki-workflow research-to-work inspect
llmwiki-workflow research-to-work decide
llmwiki-workflow research-to-work start-work
llmwiki-workflow research-to-work verify
llmwiki-workflow research-to-work promote
llmwiki-workflow research-to-work resume
```

Every command requires `--vault PATH`. Commands that address an existing flow require `--flow-id ID`. Structured payloads are supplied through `--input-file PATH` rather than shell-embedded JSON. Output is one JSON object on stdout; operational errors are one redacted JSON object on stderr with a non-zero exit code.

### `start`

Input:

```json
{
  "project": "project/example",
  "source": {
    "inputType": "vaultPath",
    "input": "Notes/source.md",
    "title": "Source title"
  },
  "question": "What implementation direction does this evidence support?",
  "selection": {
    "maxResults": 10,
    "adapters": ["filesystem"]
  }
}
```

Behavior:

1. Resolve and validate the canonical Project.
2. Register or upsert the Source using `source.register`.
3. Build the exact `source.ingest.plan`.
4. Execute `source.ingest.run` with the returned plan ID.
5. Verify the run with `source.ingest.verify`.
6. Run `query.answer` against the resulting local evidence and preserve its citations, gaps, contradictions, confidence, and trace fingerprint.
7. Derive the flow ID from the canonical Project, Source identity, current Source revision, and question unless the caller supplied one; persist a bounded flow receipt with state `awaiting_decision`.

`start` is idempotent for the same flow input fingerprint. It must not duplicate the Source, Ingest Run, evidence, or flow receipt on replay. A changed Source revision derives a new flow identity instead of reusing stale research.

### `decide`

Input:

```json
{
  "title": "Adopt the local evidence-first path",
  "summary": "The evidence supports a local filesystem-first implementation.",
  "decision": "Use the filesystem path for the first acceptance slice.",
  "why": "It is deterministic and does not depend on provider credentials.",
  "rejectedOptions": ["Require a remote provider in acceptance"],
  "constraints": ["Preserve source and ingest governance"],
  "risks": ["URL providers still need separate access verification"],
  "actions": ["Implement the CLI workflow"],
  "tags": ["research-to-work"],
  "excerpts": []
}
```

Behavior:

1. Load the flow receipt and assert it is at `awaiting_decision`.
2. Re-check the stored evidence/query fingerprint and source revision; stale flow input fails closed.
3. Invoke `conversation.decision.capture` with references to the Source Note, Evidence Note, and query citation targets.
4. Invoke `project.issue.create` with a bounded executable title/body and references to the decision and evidence. The issue is canonical Work-OS truth and is not created as a draft.
5. Persist the resulting `decisionPath` and `workItemId`; advance the flow to `awaiting_work`.

The decision note remains append-only Markdown under the existing memory policy. The issue body contains references and the executable next action, not a copied transcript.

### `start-work`

Input:

```json
{
  "agent": "codex",
  "role": "worker",
  "host": "codex",
  "objective": "Implement the accepted direction",
  "stage": "think"
}
```

Behavior:

1. Load the flow at `awaiting_work` and verify the issue still exists and belongs to the same Project.
2. Invoke the existing restricted `workflow.agent.start` manual path with the canonical issue and provenance refs.
3. Persist `workRunId` and the returned agent lifetime path.
4. Advance the flow to `awaiting_verification` and return the handoff contract needed by a worker.

This stage does not impersonate a Work Driver lease. It creates the governed manual Work Run already supported by the repository. A future external driver can use the same issue and Work Run identity through `workflow.agent.join`.

### `verify`

Input:

```json
{
  "summary": "The implementation passed the focused acceptance check.",
  "evidence": ["test:research-to-work", "artifact:verification-report"],
  "knowledge": {
    "title": "Research-to-work acceptance result",
    "summary": "The local evidence-first workflow is verified.",
    "body": "The workflow preserves citations across all governed stages."
  }
}
```

Behavior:

1. Load the flow at `awaiting_verification` and verify Project, Work Item, and Work Run identities.
2. Require explicit verification evidence. The CLI does not claim that a command ran merely because a payload was supplied; the actual acceptance command is responsible for producing the evidence reference.
3. Advance the Agent lifetime through the existing stage/evidence gates and submit a closed `workflow.agent.leave` output.
4. Use `work-state-transition` for the mechanical issue completion, targeting the exact Project/Work Item and expected `done` state.
5. Persist the supplied verification result as a review-required project research/knowledge draft through `memory.research.record.save` with `reviewStatus: draft`, carrying the Source/Evidence/query/decision/Work Run references.
6. Advance the flow to `awaiting_promotion` and return exact paths, citations, Work Run receipt, and the required human promotion action.

The Work Run completion and knowledge-draft write are separate idempotent owner operations. A failure between them is resumable and never causes a second issue transition.

### `promote`

Input:

```json
{
  "reviewer": "person:curry",
  "target": "project-knowledge",
  "title": "Research-to-work acceptance result",
  "slug": "research-to-work-acceptance-result"
}
```

Behavior:

1. Load the flow at `awaiting_promotion` and verify the exact draft record fingerprint and all upstream citations are still available.
2. Require a `person:<name>` reviewer and an explicit apply invocation. Agent actors cannot self-promote a knowledge claim.
3. Invoke the governed `memory.project.knowledge.promote` operation, which atomically writes the reviewed Markdown note under `10-Projects/<project>/knowledge/<slug>.md`, marks the source draft promoted, and records provenance links to the Source, Evidence Note, decision, issue, Work Run, and verification record.
4. Advance the flow to `promoted`. An exact replay returns the existing promotion receipt without writing another note.

The promoted note is project knowledge, not a replacement for Source, Work-OS, or Work Run truth. Promotion never mutates external trackers or protected team knowledge paths unless a later explicit target-specific operation is introduced.

### `inspect`

Returns the flow receipt, referenced Source/ingest/query/decision/issue/Work Run/research-draft records, and current stage diagnostics without executing providers or mutating files. It must disclose stale, missing, or unavailable prerequisites.

### `resume`

Re-enters the first incomplete stage after a bounded failure. It reuses idempotency keys and existing receipts, never repeats a successful mutating owner operation, and refuses to continue when the source, query, issue, Work Run, or knowledge-draft identity has drifted.

## Application architecture

Add the coordinator at `mcp-server/src/application/research-to-work.ts`, the CLI adapter at `mcp-server/src/scripts/research-to-work-cli.ts`, and focused tests beside each module. Domain owner modules remain unchanged except for the new, narrow `memory.project.knowledge.promote` operation and any exported types required by the coordinator.

The coordinator receives an `OperationCatalog`/invoker and a small flow-receipt persistence port:

```ts
interface ResearchToWorkCoordinator {
  start(input: ResearchToWorkStartInput): Promise<ResearchToWorkResult>;
  decide(flowId: string, input: DecisionInput): Promise<ResearchToWorkResult>;
  startWork(flowId: string, input: StartWorkInput): Promise<ResearchToWorkResult>;
  verify(flowId: string, input: VerificationInput): Promise<ResearchToWorkResult>;
  promote(flowId: string, input: PromotionInput): Promise<ResearchToWorkResult>;
  inspect(flowId: string): Promise<ResearchToWorkResult>;
  resume(flowId: string): Promise<ResearchToWorkResult>;
}
```

The coordinator owns sequencing and flow receipts only. `memory.project.knowledge.promote` owns the destination note and review metadata; the coordinator must not write that note directly.

The CLI adapter constructs the canonical `ApplicationRuntime` through a shared bootstrap helper rather than independently rebuilding a partial operation graph. The coordinator invokes operations through the runtime catalog so existing write policy, audit hooks, operation errors, and nested Workflow dispatch remain active.

The new `memory.project.knowledge.promote` operation accepts `project`, `recordId`, `expectedContentHash`, `reviewer`, `title`, `slug`, `citations`, and `apply=true`. It requires a `person:<name>` reviewer, rejects stale draft hashes, writes only the project knowledge and owning draft paths, and uses one deterministic promotion fingerprint for replay. The operation owns its atomic rollback and promotion receipt; the coordinator never performs either file write directly.

## Flow receipt

Flow receipts are execution metadata, not a second source of truth. Store them under:

```text
01-Projects/<project>/runs/research-to-work/<flow-id>.json
```

The receipt contains only bounded values:

- schema version and flow ID
- input fingerprint and current stage
- canonical Project, Source, Ingest Run, Evidence, query, decision, issue, and Work Run identifiers
- research-draft path, promoted-knowledge path, and citation target identifiers
- bounded fingerprints for the query, draft, owner operations, and promotion
- last operation, status, timestamps, diagnostics, and next action

It must not contain raw query text beyond bounded input metadata, full research answer bodies, raw provider output, access tokens, cookies, absolute local paths, lease tokens, Work Run secret capabilities, or unbounded Agent output. The flow receipt is replay metadata; the authoritative records remain in their owning domain paths.

## State machine

```text
start
  -> awaiting_decision
  -> awaiting_work
  -> awaiting_verification
  -> awaiting_promotion
  -> promoted

Any non-terminal stage
  -> failed (bounded diagnostic, resumable when safe)
```

`promoted` is terminal for this flow. The first slice must not silently skip stages. A stale or missing owner record produces a diagnostic and requires a new plan or explicit remediation.

## Provenance contract

The coordinator builds a chain of logical references:

```text
Source identity
  -> Ingest Run identity
  -> Evidence Note citation targets
  -> query.answer trace/citations
  -> decision references
  -> Work-OS issue references
  -> Work Run provenance/evidence
  -> verification research/knowledge draft
  -> promoted project knowledge
```

Every returned citation must resolve to a local, searchable target. URL provenance is retained as source metadata, but a URL registration or provider preflight alone never counts as evidence.

## Error and recovery behavior

- Provider unavailable or access required: return the existing ingest diagnostic and leave the flow resumable at the first safe incomplete stage.
- Stale Source revision, plan, or query basis: fail closed and require re-planning; never run an old plan.
- Duplicate request: return the existing owner receipt with `idempotentReplay: true`.
- Partial owner commit: inspect the owner record and reconcile against the exact operation fingerprint before retrying.
- Unknown Work Run output outcome: preserve `outcome-unknown`; do not create a second issue transition or knowledge draft.
- Invalid decision, issue, or verification payload: reject before any downstream write.
- Any unexpected error: emit a redacted CLI error and persist only a bounded failure diagnostic if the flow receipt can be written safely.

## Acceptance criteria

The focused end-to-end test uses a temporary vault containing a Project anchor and one source Markdown file. It proves all of the following in one flow:

1. `start` creates or reuses the Source Registry row and Source Note.
2. `start` creates and verifies a filesystem Ingest Run, immutable artifact, Evidence Note, and maintenance entry as required by existing ingest rules.
3. `start` returns a citation-backed query result whose citation target resolves to the Evidence Note.
4. `decide` creates exactly one append-only decision note whose references include the Source/Evidence/query citation chain.
5. `decide` creates exactly one canonical Work-OS issue with the Project identity and decision/evidence references.
6. `start-work` creates exactly one governed manual Work Run bound to that issue and Project.
7. `verify` records explicit verification evidence, completes the issue through the Workflow owner transition, and leaves the Work Run receipt inspectable.
8. `verify` creates exactly one review-required project knowledge draft and does not write the destination knowledge note.
9. `promote` requires a `person:<name>` reviewer, creates exactly one project knowledge note with the complete provenance chain, and marks the draft promoted.
10. Replaying each command is byte-stable or returns the existing receipt without repeating the owner mutation.
11. A stale source/query/Work Run/draft identity fails closed and leaves canonical owner state unchanged.
12. Serialized flow receipts and CLI errors contain no secrets, lease tokens, absolute paths, raw provider output, or unbounded payloads.
13. `inspect` can reconstruct the full chain from the flow receipt and owner records after a fresh process starts.

## Follow-up slices

After this acceptance slice is stable:

1. Add URL/provider execution fixtures and explicit `needs_access` resume UX.
2. Let an external Work Driver claim the created issue instead of manual `workflow.agent.start`.
3. Expose the same coordinator through Ask Mate without making UI state authoritative.
4. Add Project Hub summary links and a human review queue for pending knowledge claims.
