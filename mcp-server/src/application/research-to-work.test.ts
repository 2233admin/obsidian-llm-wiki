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
  createResearchToWorkReceiptStore,
  deriveResearchToWorkFlowId,
  fingerprintResearchToWorkStartInput,
  type ResearchToWorkFlowReceipt,
  type ResearchToWorkStartInput,
} from './research-to-work.js';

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
