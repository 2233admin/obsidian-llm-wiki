# Research-to-Work CLI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a resumable `llmwiki-workflow research-to-work` CLI that carries one source through cited research, decision capture, Work-OS execution, verification, and explicit project-knowledge promotion.

**Architecture:** Add one application-layer coordinator over the canonical `ApplicationRuntime`; keep Source, Query, Memory, Project, and Workflow as separate owners. Persist only a bounded flow receipt under the project run namespace, and route destination knowledge creation through a governed `memory.project.knowledge.promote` operation.

**Tech Stack:** TypeScript ES2022, Node 20+, existing `ApplicationRuntime`/`OperationCatalog`, Node filesystem APIs, `node:test`, esbuild package bundles, Markdown/JSON vault records.

**Spec:** `docs/superpowers/specs/2026-09-02-research-to-work-cli-design.md`

## Global Constraints

- The first deterministic acceptance source is an existing `vaultPath` note; URL capture remains behind existing provider/access gates.
- Source Registration accepts only `url` and `vaultPath`; reserved input types remain rejected.
- The CLI must use the canonical `ApplicationRuntime`, not a second partial operation graph.
- Source, Query, Conversation, Project, Workflow, and Memory retain their existing authority boundaries.
- Flow receipts contain only bounded, secret-safe replay metadata; never secrets, lease tokens, absolute paths, raw provider output, or unbounded Agent output.
- Knowledge claims never promote implicitly; `promote` requires an explicit `person:<name>` reviewer and apply action.
- Work Run issue completion and project-knowledge promotion are separate idempotent owner operations.
- External trackers, schedulers, browser automation, new Obsidian UI, and Work Driver replacement are out of scope.
- Every mutating stage must have an idempotency key or content fingerprint and a safe replay path.
- Run focused tests for each task; skip project-wide formatters, linters, and suites until the final verification task.

---

### Task 1: Define flow contract and durable receipt store

**Files:**
- Create: `mcp-server/src/application/research-to-work.ts`
- Create: `mcp-server/src/application/research-to-work.test.ts`
- Test: `mcp-server/src/application/research-to-work.test.ts`

**Interfaces:**
- Consumes: `OperationCatalog.invoke`, canonical project IDs, existing Source/Query/Decision/Project/Workflow operation result shapes.
- Produces: `ResearchToWorkCoordinator`, `ResearchToWorkFlowReceipt`, stage-specific input/result types, and an atomic receipt store with `read(flowId)`, `write(receipt)`, and `update(flowId, expectedStage, updater)` consumed by Tasks 3 and 4.

- [ ] **Step 1: Write failing receipt and state-machine tests**

```ts
import { strict as assert } from 'node:assert';
import test from 'node:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createResearchToWorkReceiptStore,
  type ResearchToWorkFlowReceipt,
} from './research-to-work.js';

test('receipt store writes bounded flow metadata atomically and reloads after restart', () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-receipt-'));
  const store = createResearchToWorkReceiptStore(vault, 'alpha');
  const receipt: ResearchToWorkFlowReceipt = {
    schemaVersion: 'research-to-work/v1',
    flowId: 'research-to-work/alpha/flow-1',
    projectId: 'project/alpha',
    stage: 'awaiting_decision',
    inputFingerprint: 'sha256:input',
    sourceId: 'source-1',
    ingestRunId: 'ingest-run-1',
    evidencePath: '00-Inbox/Evidence/source-1.md',
    queryFingerprint: 'sha256:query',
    citations: ['00-Inbox/Evidence/source-1.md#L1'],
    updatedAt: '2026-09-02T00:00:00.000Z',
  };
  store.write(receipt);
  assert.deepEqual(store.read(receipt.flowId), receipt);
  const serialized = readFileSync(join(vault, '01-Projects/alpha/runs/research-to-work/flow-1.json'), 'utf8');
  assert.equal(serialized.includes('absolute\\\\local\\\\path'), false);
});

test('receipt transition rejects a stale expected stage before writing', () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-stage-'));
  const store = createResearchToWorkReceiptStore(vault, 'alpha');
  const receipt: ResearchToWorkFlowReceipt = {
    schemaVersion: 'research-to-work/v1',
    flowId: 'research-to-work/alpha/flow-1',
    projectId: 'project/alpha',
    stage: 'awaiting_decision',
    inputFingerprint: 'sha256:input',
    sourceId: 'source-1',
    citations: [],
    updatedAt: '2026-09-02T00:00:00.000Z',
  };
  store.write(receipt);
  assert.throws(
    () => store.update(receipt.flowId, 'awaiting_work', current => ({ ...current, stage: 'awaiting_verification' })),
    /expected stage/u,
  );
  assert.equal(store.read(receipt.flowId)?.stage, 'awaiting_decision');
});
```

- [ ] **Step 2: Run the focused test and verify the missing contract fails**

Run: `npm --prefix mcp-server run build -- --pretty false` after the test file is staged in the TypeScript tree.
Expected: FAIL because the receipt store and coordinator types do not exist.

- [ ] **Step 3: Implement the receipt model and store**

Use exact paths and fields from the spec:

```ts
export type ResearchToWorkStage =
  | 'awaiting_decision'
  | 'awaiting_work'
  | 'awaiting_verification'
  | 'awaiting_promotion'
  | 'promoted'
  | 'failed';

export interface ResearchToWorkFlowReceipt {
  schemaVersion: 'research-to-work/v1';
  flowId: string;
  projectId: string;
  stage: ResearchToWorkStage;
  inputFingerprint: string;
  sourceId: string;
  ingestRunId?: string;
  evidencePath?: string;
  queryFingerprint?: string;
  citations: string[];
  decisionPath?: string;
  workItemId?: string;
  workRunId?: string;
  researchDraftPath?: string;
  promotedKnowledgePath?: string;
  lastOperation?: string;
  diagnostics?: string[];
  nextAction?: string;
  updatedAt: string;
}
```

Store JSON at `01-Projects/<project>/runs/research-to-work/<flow-id>.json`, validate safe relative IDs, cap lists and strings, write through a temporary sibling and rename, and expose `read`, `write`, and `update(expectedStage, updater)` methods. Reject stage regressions, mismatched project IDs, and changed input fingerprints. Do not store query answer bodies or raw input payloads.

- [ ] **Step 4: Implement input fingerprints and stage transitions**

Canonicalize only bounded semantic inputs. Derive a new start flow ID from Project ID, Source ID, current Source revision, and question. Define the allowed transition table:

```ts
const NEXT_STAGE: Record<ResearchToWorkStage, ResearchToWorkStage[]> = {
  awaiting_decision: ['awaiting_work', 'failed'],
  awaiting_work: ['awaiting_verification', 'failed'],
  awaiting_verification: ['awaiting_promotion', 'failed'],
  awaiting_promotion: ['promoted', 'failed'],
  failed: ['awaiting_decision', 'awaiting_work', 'awaiting_verification', 'awaiting_promotion'],
  promoted: [],
};
```

- [ ] **Step 5: Run the focused receipt tests**

Run: `npm --prefix mcp-server run build -- --pretty false` and `node --test mcp-server/dist/application/research-to-work.test.js`.
Expected: PASS for atomic reload, bounded serialization, stale-stage rejection, and terminal-stage protection.

- [ ] **Step 6: Commit the receipt contract**

```bash
git add mcp-server/src/application/research-to-work.ts mcp-server/src/application/research-to-work.test.ts
git commit -m "feat: add research-to-work flow receipt contract"
```

### Task 2: Add governed project-knowledge promotion owner

**Files:**
- Modify: `mcp-server/src/core/project-memory-operations.ts`
- Modify: `mcp-server/src/core/operations.ts` only where project-memory operations are assembled
- Modify: `mcp-server/src/core/write-policy.ts` if the new target needs an explicit allowlist
- Create: `mcp-server/src/core/project-knowledge-promotion.test.ts`
- Test: `mcp-server/src/core/project-knowledge-promotion.test.ts`

**Interfaces:**
- Consumes: a project-scoped research record ID, expected content hash, bounded citations, reviewer identity, and destination slug.
- Produces: `memory.project.knowledge.promote` with an atomic destination note, promoted draft status, promotion fingerprint, and replay receipt.

- [ ] **Step 1: Write failing promotion tests**

```ts
test('promotion requires a person reviewer and creates one project knowledge note', async () => {
  const draft = await call('memory.research.record.save', {
    project: 'project/alpha',
    recordId: 'research-to-work-1',
    question: 'What does the evidence support?',
    sources: ['00-Inbox/Evidence/source.md#L1'],
    decisions: ['Use the local path'],
    observations: ['Verification passed'],
    reviewStatus: 'draft',
  });
  const result = await call('memory.project.knowledge.promote', {
    project: 'project/alpha',
    recordId: 'research-to-work-1',
    expectedContentHash: draft.record.contentHash,
    reviewer: 'person:curry',
    title: 'Accepted local path',
    slug: 'accepted-local-path',
    citations: ['00-Inbox/Evidence/source.md#L1'],
    apply: true,
  });
  assert.equal(result.promoted, true);
  assert.match(result.path, /^10-Projects\/alpha\/knowledge\/accepted-local-path\.md$/);
  assert.equal((await call('memory.project.knowledge.promote', {
    project: 'project/alpha', recordId: 'research-to-work-1',
    expectedContentHash: result.draftContentHash, reviewer: 'person:curry',
    title: 'Accepted local path', slug: 'accepted-local-path',
    citations: ['00-Inbox/Evidence/source.md#L1'], apply: true,
  })).idempotentReplay, true);
});

test('promotion rejects agent self-promotion and stale draft hashes', async () => {
  await assert.rejects(() => call('memory.project.knowledge.promote', {
    project: 'project/alpha', recordId: 'draft', expectedContentHash: 'sha256:stale',
    reviewer: 'agent:codex', title: 'Blocked', slug: 'blocked', citations: [], apply: true,
  }), /person reviewer|stale/u);
});
```

- [ ] **Step 2: Run the focused tests and verify the operation is absent**

Run: `npm --prefix mcp-server run build -- --pretty false` and the compiled focused test.
Expected: FAIL because `memory.project.knowledge.promote` is not registered.

- [ ] **Step 3: Implement the owner operation**

Add the operation to the project-memory operation factory. Require `apply === true`, a `person:<name>` reviewer, safe project/record/slug segments, a matching current `contentHash`, and at least one valid citation target. Write the destination Markdown note under `10-Projects/<project>/knowledge/<slug>.md` with frontmatter containing `llmwiki_type: project_knowledge`, `project-id`, `reviewed-by`, `reviewed-at`, `source-record`, and `citations`. Update the source record to `reviewStatus: promoted` in the same rollback boundary. Persist a bounded receipt keyed by the promotion fingerprint. Exact semantic replay returns the original paths and receipt; a changed title, slug, reviewer, citations, or draft hash with the same fingerprint key fails closed.

Register a write policy allowing only the project knowledge path and the owning research-record path. Do not allow protected team paths or external targets. Reuse existing `writeJson`/vault store conventions and never serialize absolute paths or raw payloads into the receipt.

- [ ] **Step 4: Run the focused promotion tests**

Run: `npm --prefix mcp-server run build -- --pretty false` and `node --test mcp-server/dist/core/project-knowledge-promotion.test.js`.
Expected: PASS for creation, replay, reviewer rejection, stale hash rejection, rollback, and secret-safe receipt contents.

- [ ] **Step 5: Commit the promotion owner**

```bash
git add mcp-server/src/core/project-memory-operations.ts mcp-server/src/core/operations.ts mcp-server/src/core/write-policy.ts mcp-server/src/core/project-knowledge-promotion.test.ts
git commit -m "feat: add governed project knowledge promotion"
```

### Task 3: Implement coordinator stage handlers

**Files:**
- Modify: `mcp-server/src/application/research-to-work.ts`
- Modify: `mcp-server/src/application/research-to-work.test.ts`
- Test: `mcp-server/src/application/research-to-work.test.ts`

**Interfaces:**
- Consumes: Task 1 receipt store, Task 2 promotion operation, and `OperationCatalog.invoke(operation, params)`.
- Produces: `createResearchToWorkCoordinator(catalog, receiptStore)` with `start`, `decide`, `startWork`, `verify`, `promote`, `inspect`, and `resume`.

- [ ] **Step 1: Add failing coordinator tests for the full mocked operation sequence**

Use a fake catalog that records calls and returns the existing operation shapes. Assert the exact sequence:

```ts
const expected = [
  'project.context.resolve',
  'source.register',
  'source.ingest.plan',
  'source.ingest.run',
  'source.ingest.verify',
  'query.answer',
];
assert.deepEqual(calls.map(call => call.operation), expected);
```

Add separate tests proving `decide` calls `conversation.decision.capture` then `project.issue.create`, `startWork` calls `workflow.agent.start`, `verify` calls `workflow.agent.leave` with a `work-state-transition` payload then `memory.research.record.save`, and `promote` calls only `memory.project.knowledge.promote` after hash/reviewer checks. Assert all downstream params carry the canonical Project, Source/Evidence citation, decision path, work item, and Work Run IDs.

- [ ] **Step 2: Run the focused coordinator tests and verify missing handlers fail**

Run: `npm --prefix mcp-server run build -- --pretty false` and `node --test mcp-server/dist/application/research-to-work.test.js`.
Expected: FAIL on missing stage methods or incorrect call sequence.

- [ ] **Step 3: Implement `start`**

Resolve the Project first. Call `source.register`, `source.ingest.plan`, `source.ingest.run`, `source.ingest.verify`, and `query.answer` through the catalog. Require a successful ingest and a citation target that resolves to the local Evidence Note. Persist only IDs, paths, citations, and bounded fingerprints in the receipt. Return the query answer to the caller only as the normal operation result; do not copy it into the receipt.

- [ ] **Step 4: Implement `decide` and `startWork`**

`decide` must re-read the receipt, verify source/query fingerprints, capture the decision with references to Source Note, Evidence Note, and query citation targets, then create one canonical issue whose body contains the next action and references. `startWork` must verify the issue belongs to the Project, call restricted manual `workflow.agent.start`, persist the returned Work Run ID and lifetime path, and never claim a Work Driver lease.

- [ ] **Step 5: Implement `verify`**

Require non-empty explicit verification evidence. Call `workflow.agent.leave` with `outputClass: work-state-transition`, a bounded payload for `project.issue.update`, exact Project/Work Item identities, and `target_state: completed`. Then call `memory.research.record.save` with `reviewStatus: draft`, the verification observation, and the complete provenance chain. If the issue transition already has a matching receipt, do not repeat it; if the draft write is missing, resume only the draft stage. Advance to `awaiting_promotion`.

- [ ] **Step 6: Implement `promote`, `inspect`, and `resume`**

`promote` invokes `memory.project.knowledge.promote` with the expected draft hash and `person:<name>` reviewer. `inspect` reads owner records without mutating. `resume` dispatches only the first incomplete owner stage, using stored fingerprints and idempotency keys. All errors become bounded diagnostics while preserving `outcome-unknown` behavior.

- [ ] **Step 7: Run coordinator tests**

Run: `npm --prefix mcp-server run build -- --pretty false` and `node --test mcp-server/dist/application/research-to-work.test.js`.
Expected: PASS for stage sequence, provenance propagation, stage gates, replay, stale detection, and partial owner recovery.

- [ ] **Step 8: Commit the coordinator**

```bash
git add mcp-server/src/application/research-to-work.ts mcp-server/src/application/research-to-work.test.ts
git commit -m "feat: orchestrate research to work stages"
```

### Task 4: Add CLI adapter, runtime bootstrap, and package bundle

**Files:**
- Create: `mcp-server/src/scripts/research-to-work-cli.ts`
- Create: `mcp-server/src/scripts/research-to-work-cli.test.ts`
- Create or modify: `mcp-server/src/application/cli-runtime.ts`
- Modify: `mcp-server/package.json`
- Test: `mcp-server/src/scripts/research-to-work-cli.test.ts`

**Interfaces:**
- Consumes: Task 3 coordinator and canonical `ApplicationRuntime`.
- Produces: package binary `llmwiki-workflow`, command parsing for `research-to-work`, JSON stdout/stderr behavior, and a reusable CLI runtime bootstrap.

- [ ] **Step 1: Write failing CLI parser and output tests**

```ts
test('parses research-to-work start with vault and input file', () => {
  assert.deepEqual(parseArgs([
    'research-to-work', 'start', '--vault', 'vault', '--input-file', 'start.json',
  ]), { command: 'start', vaultPath: resolve('vault'), inputFile: resolve('start.json') });
});

test('redacts absolute paths and secret-like values in CLI errors', () => {
  const error = safeCliError(new Error('failed at C:\\vault with token=secret-value'));
  assert.equal(error.message.includes('C:\\vault'), false);
  assert.equal(error.message.includes('secret-value'), false);
});
```

- [ ] **Step 2: Run focused CLI tests and verify missing entrypoint behavior**

Run: `npm --prefix mcp-server run build -- --pretty false` and the compiled CLI test.
Expected: FAIL because parser, invoker, and package entrypoint are absent.

- [ ] **Step 3: Implement command parsing and safe JSON I/O**

Support exactly `start`, `inspect`, `decide`, `start-work`, `verify`, `promote`, and `resume`. Require `--vault`; require `--flow-id` for existing-flow commands; require `--input-file` for payload commands. Resolve paths only for local file access and never include resolved absolute paths in returned flow metadata. Print one JSON result on stdout; print `{code,message}` with redacted secrets/paths on stderr and set exit code 1 on failure.

- [ ] **Step 4: Implement the canonical CLI runtime bootstrap**

Create a helper that initializes `FileVaultStore`/`FilesystemAdapter`, compiler and agent ports using the same runtime dependency conventions as `mcp-server/src/index.ts`, constructs `createApplicationRuntime`, and disposes adapters/process resources on exit. The CLI must invoke the coordinator through `runtime.catalog`, not directly call domain handlers. Disable watchers and background scheduling for the CLI process while retaining all write policies and audit hooks.

- [ ] **Step 5: Add package binary and bundle script**

Update `mcp-server/package.json`:

```json
{
  "bin": {
    "llmwiki-workflow": "research-to-work-cli.js"
  },
  "scripts": {
    "bundle:research-to-work": "esbuild dist/scripts/research-to-work-cli.js --bundle --platform=node --target=node20 --format=esm --outfile=research-to-work-cli.js --log-level=warning"
  }
}
```

Include the new bundle in the aggregate `bundle` script and package `files` list. Preserve existing bins and add a smoke assertion that the package metadata points to the generated file.

- [ ] **Step 6: Run CLI tests and package smoke**

Run: `npm --prefix mcp-server run build -- --pretty false`, `node --test mcp-server/dist/scripts/research-to-work-cli.test.js`, and `npm --prefix mcp-server run bundle:research-to-work`.
Expected: PASS for parsing, JSON output, redacted errors, runtime disposal, and package entrypoint generation.

- [ ] **Step 7: Commit the CLI adapter**

```bash
git add mcp-server/src/scripts/research-to-work-cli.ts mcp-server/src/scripts/research-to-work-cli.test.ts mcp-server/src/application/cli-runtime.ts mcp-server/package.json
git commit -m "feat: add research-to-work CLI"
```

### Task 5: Add real filesystem end-to-end acceptance and security regression coverage

**Files:**
- Create: `mcp-server/src/application/research-to-work.e2e.test.ts`
- Modify: `docs/GUIDE.zh-CN.md` with the CLI invocation and review boundary
- Modify: `README.md` with the new binary and one complete example
- Test: `mcp-server/src/application/research-to-work.e2e.test.ts`

**Interfaces:**
- Consumes: Tasks 1–4 complete CLI/coordinator/operation contracts.
- Produces: one real temporary-vault proof of the entire loop and user-facing usage documentation.

- [ ] **Step 1: Write the full acceptance test before enabling it**

The fixture must create:

```text
Projects/alpha.md
01-Projects/alpha/_project.md
Notes/source.md
```

Invoke the CLI stages as fresh processes or fresh runtime instances. Assert the chain:

```ts
const start = await runCli('research-to-work', 'start', ...);
assert.equal(start.stage, 'awaiting_decision');
assert.ok(start.citations.some((path) => path.startsWith('00-Inbox/Evidence/')));

const decided = await runCli('research-to-work', 'decide', ...);
assert.ok(decided.decisionPath);
assert.ok(decided.workItemId);

const work = await runCli('research-to-work', 'start-work', ...);
assert.ok(work.workRunId);

const verified = await runCli('research-to-work', 'verify', ...);
assert.equal(verified.stage, 'awaiting_promotion');
assert.ok(verified.researchDraftPath);

const promoted = await runCli('research-to-work', 'promote', ...);
assert.equal(promoted.stage, 'promoted');
assert.ok(promoted.promotedKnowledgePath);
```

Check Source Registry, Ingest Run verification, Evidence Note searchability, decision references, issue state `done`, Work Run receipt, draft status, promoted Markdown provenance, exact replay behavior, stale hash rejection, agent self-promotion rejection, and secret/path canaries absent from all receipt files.

- [ ] **Step 2: Run the acceptance test and classify failures**

Run: `npm --prefix mcp-server run build -- --pretty false` and `node --test mcp-server/dist/application/research-to-work.e2e.test.js`.
Expected before implementation: FAIL at missing CLI/coordinator behavior; after Tasks 1–4: PASS or expose a concrete contract mismatch to fix.

- [ ] **Step 3: Add documentation for the supported workflow**

Document one filesystem-first example:

```bash
llmwiki-workflow research-to-work start --vault ./vault --input-file start.json
llmwiki-workflow research-to-work decide --vault ./vault --flow-id <flow-id> --input-file decision.json
llmwiki-workflow research-to-work start-work --vault ./vault --flow-id <flow-id> --input-file work.json
llmwiki-workflow research-to-work verify --vault ./vault --flow-id <flow-id> --input-file verification.json
llmwiki-workflow research-to-work promote --vault ./vault --flow-id <flow-id> --input-file promotion.json
```

State explicitly that the decision payload is human/Agent-supplied, citations come from local Evidence Notes, Work Run completion is governed, and promotion requires a human reviewer. Do not claim URL capture is guaranteed without provider/access configuration.

- [ ] **Step 4: Run focused and package verification**

Run: `npm --prefix mcp-server run rebuild`, `node --test mcp-server/dist/application/research-to-work.e2e.test.js`, `npm --prefix mcp-server run verify:bundle`, and the repository's existing source-test command.
Expected: all focused tests pass, the bundled `llmwiki-workflow` binary runs against the fixture, and no unrelated generated files are committed.

- [ ] **Step 5: Commit acceptance and docs**

```bash
git add mcp-server/src/application/research-to-work.e2e.test.ts mcp-server/scripts/run-source-tests.mjs docs/GUIDE.zh-CN.md README.md
git commit -m "test: prove research-to-work end-to-end loop"
```

## Final verification checklist

- [ ] `llmwiki-workflow research-to-work start` reaches cited local evidence.
- [ ] `decide` creates one decision note and one canonical issue.
- [ ] `start-work` creates one Work Run bound to the issue.
- [ ] `verify` completes the issue through Workflow and creates one review-required draft.
- [ ] `promote` requires `person:<name>` and creates one project-knowledge note.
- [ ] `inspect` reconstructs the chain after a fresh process.
- [ ] Replays do not repeat owner mutations.
- [ ] Stale source, query, Work Run, and draft identities fail closed.
- [ ] Receipts and errors contain no secrets, leases, absolute paths, or unbounded outputs.
- [ ] Focused tests, bundle verification, and source tests pass with fresh command output.
