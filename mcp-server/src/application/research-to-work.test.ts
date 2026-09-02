import { strict as assert } from 'node:assert';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createResearchToWorkCoordinator,
  createResearchToWorkReceiptStore,
  deriveResearchToWorkFlowId,
  fingerprintResearchToWorkStartInput,
  type ResearchToWorkFlowReceipt,
  type ResearchToWorkStartInput,
} from './research-to-work.js';
import type { OperationCatalog } from './runtime.js';

function receipt(overrides: Partial<ResearchToWorkFlowReceipt> = {}): ResearchToWorkFlowReceipt {
  return {
    schemaVersion: 'research-to-work/v1',
    flowId: 'research-to-work/alpha/flow-1',
    projectId: 'project/alpha',
    stage: 'awaiting_decision',
    inputFingerprint: 'sha256:input',
    sourceId: 'source-1',
    citations: [],
    updatedAt: '2026-09-02T00:00:00.000Z',
    ...overrides,
  };
}

test('receipt store writes bounded flow metadata atomically and reloads after restart', () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-receipt-'));
  try {
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    const input = {
      ...receipt({
        ingestRunId: 'ingest-run-1',
        evidencePath: '00-Inbox/Evidence/source-1.md',
        queryFingerprint: 'sha256:query',
        citations: ['00-Inbox/Evidence/source-1.md#L1'],
      }),
      rawAnswer: 'the full provider answer must never persist',
      absolutePath: 'C:\\absolute\\local\\path',
    } as ResearchToWorkFlowReceipt;
    store.write(input);

    const flowPath = join(vault, '01-Projects/alpha/runs/research-to-work/flow-1.json');
    assert.equal(existsSync(flowPath), true);
    assert.deepEqual(
      createResearchToWorkReceiptStore(vault, 'alpha').read('research-to-work/alpha/flow-1'),
      receipt({
        ingestRunId: 'ingest-run-1',
        evidencePath: '00-Inbox/Evidence/source-1.md',
        queryFingerprint: 'sha256:query',
        citations: ['00-Inbox/Evidence/source-1.md#L1'],
      }),
    );
    const serialized = readFileSync(flowPath, 'utf8');
    assert.equal(serialized.includes('absolute\\\\local\\\\path'), false);
    assert.equal(serialized.includes('rawAnswer'), false);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('receipt transition rejects a stale expected stage before writing', () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-stage-'));
  try {
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    const initial = receipt();
    store.write(initial);
    assert.throws(
      () => store.update(initial.flowId, 'awaiting_work', (current) => ({
        ...current,
        stage: 'awaiting_verification',
      })),
      /expected stage/u,
    );
    assert.equal(store.read(initial.flowId)?.stage, 'awaiting_decision');
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('receipt transitions reject regressions and terminal promoted updates', () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-transition-'));
  try {
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    const initial = receipt({ stage: 'awaiting_verification' });
    store.write(initial);
    assert.throws(
      () => store.update(initial.flowId, initial.stage, (current) => ({
        ...current,
        stage: 'awaiting_decision',
      })),
      /transition/u,
    );

    const promoted = receipt({ flowId: 'research-to-work/alpha/flow-promoted', stage: 'promoted' });
    store.write(promoted);
    assert.throws(
      () => store.update(promoted.flowId, 'promoted', (current) => ({
        ...current,
        stage: 'failed',
      })),
      /transition/u,
    );
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('receipt store rejects unsafe identities and bounds persisted fields', () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-bounds-'));
  try {
    assert.throws(() => createResearchToWorkReceiptStore(vault, '../alpha'), /project/u);
    assert.throws(() => createResearchToWorkReceiptStore(vault, 'project/../alpha'), /project/u);

    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    assert.throws(() => store.write(receipt({ flowId: 'research-to-work/alpha/../escape' })), /flow/u);
    assert.throws(() => store.write(receipt({ projectId: 'project/beta' })), /project/u);
    assert.throws(() => store.write(receipt({ evidencePath: 'C:\\absolute\\local\\path' })), /path/u);

    const unsafeText = store.write(receipt({
      citations: ['/workspace/secret.txt', '/opt/app/file', '\\\\server\\share\\secret', '//server/share/secret', 'https://example.com/article', 'HTTP://EXAMPLE.COM/A', 'HTTPS://EXAMPLE.COM/A'],
      diagnostics: ['diagnostic /workspace/private', 'diagnostic /opt/app/private', 'diagnostic \\\\server\\share\\private', 'prefix[/workspace/secret]'],
      nextAction: 'inspect /workspace/private, /opt/app/private, \\\\server\\share\\private, file:///tmp/secret',
    }));
    const unsafeSerialized = readFileSync(
      join(vault, '01-Projects/alpha/runs/research-to-work/flow-1.json'),
      'utf8',
    );
    assert.equal(unsafeSerialized.includes('/workspace/secret.txt'), false);
    assert.equal(unsafeSerialized.includes('/opt/app/file'), false);
    assert.equal(unsafeSerialized.includes('\\\\server\\share\\secret'), false);
    assert.equal(unsafeSerialized.includes('//server/share/secret'), false);
    assert.equal(unsafeSerialized.includes('prefix[/workspace/secret]'), false);
    assert.equal(unsafeSerialized.includes('file:///tmp/secret'), false);
    assert.equal(unsafeSerialized.includes('https://example.com/article'), true);
    assert.equal(unsafeSerialized.includes('HTTP://EXAMPLE.COM/A'), true);
    assert.equal(unsafeSerialized.includes('HTTPS://EXAMPLE.COM/A'), true);
    assert.match(unsafeSerialized, /redacted-path/u);
    assert.equal(unsafeText.nextAction?.includes('/workspace/'), false);

    const bounded = store.write(receipt({
      citations: Array.from({ length: 100 }, (_, index) => `citation-${index}`),
      diagnostics: Array.from({ length: 100 }, (_, index) => `diagnostic-${index}`),
      nextAction: 'x'.repeat(5000),
    }));
    assert.ok(bounded.citations.length < 100);
    assert.ok((bounded.diagnostics?.length ?? 0) < 100);
    assert.ok((bounded.nextAction?.length ?? 0) < 5000);
    assert.equal(store.read(bounded.flowId)?.nextAction, bounded.nextAction);

    assert.throws(
      () => store.update(bounded.flowId, bounded.stage, (current) => ({
        ...current,
        inputFingerprint: 'sha256:changed',
      })),
      /fingerprint/u,
    );
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('start input fingerprints and flow IDs are deterministic after bounded canonicalization', () => {
  const first = {
    projectId: ' project/alpha ',
    sourceId: ' source-1 ',
    sourceRevision: ' rev-2 ',
    question: ' What does this support? ',
  };
  const second = {
    projectId: 'project/alpha',
    sourceId: 'source-1',
    sourceRevision: 'rev-2',
    question: 'What does this support?',
  };
  assert.equal(fingerprintResearchToWorkStartInput(first), fingerprintResearchToWorkStartInput(second));
  assert.equal(deriveResearchToWorkFlowId(first), deriveResearchToWorkFlowId(second));
  assert.match(deriveResearchToWorkFlowId(first), /^research-to-work\/alpha\/[a-f0-9]{24}$/u);
});

test('start input fingerprints require a real finite source revision', () => {
  const base = {
    projectId: 'project/alpha',
    sourceId: 'source-1',
    question: 'What does this support?',
  };
  for (const sourceRevision of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(
      () => fingerprintResearchToWorkStartInput({ ...base, sourceRevision } as ResearchToWorkStartInput),
      /source revision/u,
    );
  }
  assert.equal(
    fingerprintResearchToWorkStartInput({ ...base, sourceRevision: 2 }),
    fingerprintResearchToWorkStartInput({ ...base, sourceRevision: '2' }),
  );
});
type CatalogCall = { operation: string; params: Record<string, unknown> };

function fakeCatalog(
  handler: (operation: string, params: Record<string, unknown>, calls: CatalogCall[]) => unknown | Promise<unknown>,
): { calls: CatalogCall[] } & OperationCatalog {
  const calls: CatalogCall[] = [];
  const catalog = {
    calls,
    invoke(operation: string, params: Record<string, unknown> = {}) {
      calls.push({ operation, params });
      return Promise.resolve(handler(operation, params, calls));
    },
  };
  return catalog as unknown as { calls: CatalogCall[] } & OperationCatalog;
}

function startInput(overrides: Partial<ResearchToWorkStartInput> = {}): ResearchToWorkStartInput {
  return {
    projectId: 'project/alpha',
    sourceId: 'source-1',
    sourceRevision: 'rev-1',
    question: 'Which implementation path is supported?',
    ...overrides,
  };
}

test('coordinator start invokes the exact governed operation sequence and persists local provenance', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-coordinator-'));
  try {
    const calls: CatalogCall[] = [];
    const catalog = fakeCatalog((operation, params) => {
      if (operation === 'project.context.resolve') return { projectId: 'project/alpha', project: { projectId: 'project/alpha' } };
      if (operation === 'source.register') return { id: 'source-1', projectId: 'project/alpha', path: '00-Inbox/Sources/source-1.md' };
      if (operation === 'source.ingest.plan') return { planId: 'plan-1', sourceId: 'source-1', sourceVersion: 'rev-1', status: 'ready' };
      if (operation === 'source.ingest.run') return { run: { runId: 'run-1', sourceId: 'source-1', state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'source.ingest.verify') return { verified: true, run: { runId: 'run-1', sourceId: 'source-1', state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'query.answer') return {
        trace: { fingerprint: 'sha256:query' },
        citations: [{ path: '00-Inbox/Evidence/source-1.md#L1', snippet: 'supported' }],
      };
      throw new Error(`unexpected operation ${operation}`);
    });
    calls.push(...catalog.calls);
    const receiptStore = createResearchToWorkReceiptStore(vault, 'alpha');
    const result = await createResearchToWorkCoordinator(catalog, receiptStore).start({
      ...startInput(),
      source: { inputType: 'vaultPath', input: 'Notes/source-1.md', title: 'Source 1' },
    } as ResearchToWorkStartInput & { source: Record<string, unknown> });
    assert.deepEqual(catalog.calls.map((call) => call.operation), [
      'project.context.resolve',
      'source.register',
      'source.ingest.plan',
      'source.ingest.run',
      'source.ingest.verify',
      'query.answer',
    ]);
    assert.equal(result.stage, 'awaiting_decision');
    assert.deepEqual(result.receipt.citations, ['00-Inbox/Evidence/source-1.md#L1']);
    assert.equal(result.receipt.evidencePath, '00-Inbox/Evidence/source-1.md');
    assert.equal(result.receipt.ingestRunId, 'run-1');
    assert.equal(result.receipt.projectId, 'project/alpha');
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('coordinator preserves capture-before-issue and verifies output class before saving a draft', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-stages-'));
  try {
    const catalog = fakeCatalog((operation, params) => {
      if (operation === 'project.context.resolve') return { projectId: 'project/alpha' };
      if (operation === 'source.register') return { id: 'source-1', path: '00-Inbox/Sources/source-1.md' };
      if (operation === 'source.ingest.plan') return { planId: 'plan-1', sourceId: 'source-1', sourceVersion: 'rev-1', status: 'ready' };
      if (operation === 'source.ingest.run') return { run: { runId: 'run-1', sourceId: 'source-1', state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'source.ingest.verify') return { verified: true, run: { runId: 'run-1', state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'query.answer') return { trace: { fingerprint: 'sha256:query' }, citations: [{ path: '00-Inbox/Evidence/source-1.md#L1' }] };
      if (operation === 'conversation.decision.capture') return { path: '10-Projects/alpha/agents/codex/memory/decisions/decision.md' };
      if (operation === 'project.issue.create') return { entity: 'project/alpha/issue/implement', id: 'alpha/implement', path: '01-Projects/alpha/issues/implement.md' };
      if (operation === 'project.issue.get') return { issue: { entity: 'project/alpha/issue/implement', projectId: 'project/alpha' } };
      if (operation === 'workflow.agent.start') return { workRunId: 'work-run/run-1', workItemId: 'project/alpha/issue/implement', runPath: '01-Projects/alpha/runs/run-1', path: '10-Projects/alpha/agents/codex/lifetime.md' };
      if (operation === 'workflow.agent.leave') return { ok: true, outputRoute: { state: 'accepted' }, workRunId: 'work-run/run-1' };
      if (operation === 'memory.research.record.save') return { path: '10-Projects/alpha/agents/codex/research/records/flow.json', record: { contentHash: 'sha256:draft' } };
      throw new Error(`unexpected operation ${operation}: ${JSON.stringify(params)}`);
    });
    const coordinator = createResearchToWorkCoordinator(catalog, createResearchToWorkReceiptStore(vault, 'alpha'));
    const started = await coordinator.start(startInput());
    const decided = await coordinator.decide(started.flowId, {
      title: 'Choose path',
      summary: 'Evidence supports the local path.',
      decision: 'Use local path.',
      nextAction: 'Implement local path.',
    });
    assert.deepEqual(catalog.calls.slice(6, 8).map((call) => call.operation), [
      'conversation.decision.capture',
      'project.issue.create',
    ]);
    const work = await coordinator.startWork(decided.flowId, { agent: 'codex', role: 'worker', host: 'codex', objective: 'Implement local path' });
    const verified = await coordinator.verify(work.flowId, {
      agent: 'codex',
      summary: 'Focused acceptance passed.',
      evidence: ['test:research-to-work'],
      knowledge: { title: 'Acceptance result', summary: 'Verified.' },
    });
    const leave = catalog.calls.find((call) => call.operation === 'workflow.agent.leave');
    assert.equal(leave?.params.submission && (leave.params.submission as Record<string, unknown>).result, 'output');
    assert.equal(
      (leave?.params.submission as Record<string, unknown>).output
      && ((leave?.params.submission as Record<string, unknown>).output as Record<string, unknown>).outputClass,
      'work-state-transition',
    );
    assert.equal(catalog.calls.at(-1)?.operation, 'memory.research.record.save');
    assert.equal(verified.stage, 'awaiting_promotion');
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('coordinator promote rejects stale drafts and non-person reviewers before owner invocation', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-promote-'));
  try {
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    const flowId = deriveResearchToWorkFlowId(startInput());
    store.write(receipt({
      flowId,
      stage: 'awaiting_promotion',
      projectId: 'project/alpha',
      sourceId: 'source-1',
      evidencePath: '00-Inbox/Evidence/source-1.md',
      citations: ['00-Inbox/Evidence/source-1.md#L1'],
      decisionPath: '10-Projects/alpha/decision.md',
      workItemId: 'project/alpha/issue/implement',
      workRunId: 'work-run/run-1',
      researchDraftPath: '10-Projects/alpha/agents/codex/research/records/flow.json',
      draftContentHash: 'sha256:draft',
    } as ResearchToWorkFlowReceipt & { draftContentHash: string }));
    const catalog = fakeCatalog((operation) => {
      if (operation === 'memory.project.knowledge.promote') return {
        promoted: true,
        path: '10-Projects/alpha/knowledge/acceptance-result.md',
        receipt: { fingerprint: 'sha256:promotion' },
      };
      throw new Error('promotion owner must not be reached');
    });
    const coordinator = createResearchToWorkCoordinator(catalog, store);
    await assert.rejects(() => coordinator.promote(flowId, {
      reviewer: 'codex',
      title: 'Acceptance result',
      slug: 'acceptance-result',
      expectedContentHash: 'sha256:draft',
    }), /person/u);
    await assert.rejects(() => coordinator.promote(flowId, {
      reviewer: 'person:curry',
      title: 'Acceptance result',
      slug: 'acceptance-result',
      expectedContentHash: 'sha256:stale',
    }), /stale|hash|fingerprint/u);
    assert.equal(catalog.calls.length, 0);
    const promoted = await coordinator.promote(flowId, {
      reviewer: 'person:curry',
      title: 'Acceptance result',
      slug: 'acceptance-result',
      expectedContentHash: 'sha256:draft',
    });
    assert.equal(promoted.stage, 'promoted');
    assert.deepEqual(catalog.calls.map((call) => call.operation), ['memory.project.knowledge.promote']);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});
