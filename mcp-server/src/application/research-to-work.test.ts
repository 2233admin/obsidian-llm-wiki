import { strict as assert } from 'node:assert';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  canonicalizeResearchToWorkStartInput,
  createResearchToWorkCoordinator,
  createResearchToWorkReceiptStore,
  deriveResearchToWorkFlowId,
  fingerprintResearchToWorkStartInput,
  type ResearchToWorkFlowReceipt,
  type ResearchToWorkFlowReceiptStore,
  type ResearchToWorkStartInput,
} from './research-to-work.js';
import { validateWorkflowAgentLeaveRequestV2 } from '../workflow/output-governance.js';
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
test('receipt store recovers an expired owned lock after a process crash', () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-lock-'));
  try {
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    const flowPath = join(vault, '01-Projects/alpha/runs/research-to-work/lock-flow.json');
    const lockPath = `${flowPath}.flow.lock`;
    mkdirSync(lockPath, { recursive: true });
    writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({
      owner: 'crashed-process:old-owner',
      pid: 1,
      acquiredAt: '2020-01-01T00:00:00.000Z',
      expiresAt: 1,
    }), 'utf8');
    const saved = store.write(receipt({ flowId: 'research-to-work/alpha/lock-flow' }));
    assert.equal(saved.flowId, 'research-to-work/alpha/lock-flow');
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('receipt release preserves a successor lock installed during the critical section', () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-release-race-'));
  try {
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    const flow = receipt({ flowId: 'research-to-work/alpha/release-race' });
    store.write(flow);
    const flowPath = join(vault, '01-Projects/alpha/runs/research-to-work/release-race.json');
    const lockPath = `${flowPath}.flow.lock`;
    const successor = JSON.stringify({
      owner: 'successor:C',
      pid: 2,
      acquiredAt: new Date().toISOString(),
      expiresAt: Date.now() + 60_000,
    });
    store.update(flow.flowId, flow.stage, (current) => {
      writeFileSync(join(lockPath, 'owner.json'), successor, 'utf8');
      return { ...current, stage: 'awaiting_work' };
    });
    assert.equal(readFileSync(join(lockPath, 'owner.json'), 'utf8'), successor);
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
test('receipt store rejects canonical and fallback flow IDs sharing one path', () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-flow-collision-'));
  try {
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    const canonical = receipt({ flowId: 'research-to-work/alpha/collision' });
    store.write(canonical);
    assert.throws(
      () => store.write({ ...canonical, flowId: 'collision' }),
      /flow ID cannot change/u,
    );
    assert.throws(
      () => store.read('collision'),
      /requested flow ID/u,
    );
    assert.throws(
      () => store.update('collision', canonical.stage, (current) => current),
      /requested flow ID/u,
    );
    assert.throws(
      () => store.remove?.('collision', canonical.inputFingerprint),
      /requested flow ID/u,
    );
    assert.equal(store.read(canonical.flowId)?.flowId, canonical.flowId);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});
test('receipt store rejects symlinked receipt roots outside the vault', () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-receipt-symlink-'));
  const outside = mkdtempSync(join(tmpdir(), 'research-to-work-receipt-outside-'));
  try {
    const receiptRoot = join(vault, '01-Projects', 'alpha', 'runs');
    mkdirSync(receiptRoot, { recursive: true });
    symlinkSync(outside, join(receiptRoot, 'research-to-work'), 'junction');
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    assert.throws(() => store.write(receipt()), /escapes the vault/u);
    assert.equal(readdirSync(outside).length, 0);
  } finally {
    rmSync(vault, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
test('receipt store rejects symlinked staged sidecars outside the vault', () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-sidecar-symlink-'));
  const outside = join(mkdtempSync(join(tmpdir(), 'research-to-work-sidecar-outside-')), 'stage.json');
  try {
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    store.write(receipt());
    writeFileSync(outside, JSON.stringify({ flowId: receipt().flowId, value: { kind: 'outside' } }), 'utf8');
    const sidecar = join(vault, '01-Projects', 'alpha', 'runs', 'research-to-work', 'flow-1.json.failed.input.json');
    symlinkSync(outside, sidecar, 'file');
    assert.throws(() => store.readStageInput?.(receipt().flowId, 'failed'), /escapes the vault/u);
    assert.throws(() => store.writeStageInput?.(receipt().flowId, 'failed', { kind: 'replacement' }), /escapes the vault/u);
    assert.throws(() => store.clearStageInput?.(receipt().flowId, 'failed'), /escapes the vault/u);
    assert.equal(readFileSync(outside, 'utf8').includes('outside'), true);
  } finally {
    rmSync(vault, { recursive: true, force: true });
    rmSync(outside, { force: true });
  }
});
test('receipt store rejects symlinked receipt locks outside the vault', () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-lock-symlink-'));
  const outside = mkdtempSync(join(tmpdir(), 'research-to-work-lock-outside-'));
  try {
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    store.write(receipt());
    const receiptPath = join(vault, '01-Projects', 'alpha', 'runs', 'research-to-work', 'flow-1.json');
    symlinkSync(outside, `${receiptPath}.flow.lock`, 'junction');
    assert.throws(
      () => store.update(receipt().flowId, receipt().stage, (current) => current),
      /escapes the vault/u,
    );
    assert.equal(readdirSync(outside).length, 0);
  } finally {
    rmSync(vault, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
test('staged sidecars retain exact flow identity after receipt deletion', () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-sidecar-identity-'));
  try {
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    const canonicalFlowId = 'research-to-work/alpha/orphaned';
    const sidecarPath = join(vault, '01-Projects/alpha/runs/research-to-work/orphaned.json.failed.input.json');
    store.write(receipt({ flowId: canonicalFlowId }));
    store.writeStageInput?.(canonicalFlowId, 'failed', { kind: 'recovery' });
    rmSync(join(vault, '01-Projects/alpha/runs/research-to-work/orphaned.json'), { force: true });
    assert.deepEqual(store.readStageInput?.(canonicalFlowId, 'failed'), { kind: 'recovery' });
    for (const operation of [
      () => store.readStageInput?.('orphaned', 'failed'),
      () => store.writeStageInput?.('orphaned', 'failed', { kind: 'wrong-flow' }),
      () => store.clearStageInput?.('orphaned', 'failed'),
    ]) {
      assert.throws(operation, /(?:staged input flow ID|canonical flow ID)/u);
    }
    assert.equal(existsSync(sidecarPath), true);
    for (const invalidValue of [null, 'scalar', []]) {
      writeFileSync(sidecarPath, JSON.stringify({ flowId: canonicalFlowId, value: invalidValue }), 'utf8');
      assert.throws(
        () => store.readStageInput?.(canonicalFlowId, 'failed'),
        /staged input envelope/u,
      );
      assert.equal(existsSync(sidecarPath), true);
    }
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});
test('receipt alias markers recover an interrupted provisional-to-canonical rename', () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-alias-recovery-'));
  try {
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    const provisional = receipt({ flowId: 'research-to-work/alpha/provisional' });
    const canonical = receipt({
      flowId: 'research-to-work/alpha/canonical',
      inputFingerprint: 'sha256:canonical',
      stage: 'awaiting_decision',
    });
    store.write(provisional);
    assert.throws(
      () => store.prepareAlias?.(provisional.flowId, provisional.inputFingerprint, provisional.flowId, provisional.inputFingerprint),
      /own flow ID/u,
    );
    assert.throws(
      () => store.prepareAlias?.(provisional.flowId, provisional.inputFingerprint, 'canonical', canonical.inputFingerprint),
      /target flow ID must be canonical/u,
    );
    assert.equal(store.read(provisional.flowId)?.flowId, provisional.flowId);
    store.prepareAlias?.(provisional.flowId, provisional.inputFingerprint, canonical.flowId, canonical.inputFingerprint);
    const markerPath = join(vault, '01-Projects/alpha/runs/research-to-work/provisional.json.alias.json');
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as Record<string, unknown>;
    marker.targetInputFingerprint = ` ${canonical.inputFingerprint} `;
    writeFileSync(markerPath, JSON.stringify(marker), 'utf8');
    assert.throws(
      () => store.recoverAlias?.(provisional.flowId, provisional.inputFingerprint),
      /marker identity/u,
    );
    assert.equal(store.read(provisional.flowId)?.stage, 'awaiting_decision');
    assert.equal((JSON.parse(readFileSync(markerPath, 'utf8')) as Record<string, unknown>).targetInputFingerprint, ` ${canonical.inputFingerprint} `);
    marker.targetFlowId = 'canonical';
    writeFileSync(markerPath, JSON.stringify(marker), 'utf8');
    assert.throws(
      () => store.recoverAlias?.(provisional.flowId, provisional.inputFingerprint),
      /marker identity/u,
    );
    assert.equal(store.read(provisional.flowId)?.stage, 'awaiting_decision');
    store.prepareAlias?.(provisional.flowId, provisional.inputFingerprint, canonical.flowId, canonical.inputFingerprint);
    assert.equal(store.recoverAlias?.(provisional.flowId, provisional.inputFingerprint), undefined);
    assert.equal(store.read(provisional.flowId)?.stage, 'failed');
    store.update(provisional.flowId, 'failed', (current) => ({
      ...current,
      stage: 'awaiting_decision',
      failedStage: undefined,
    }));
    store.prepareAlias?.(provisional.flowId, provisional.inputFingerprint, canonical.flowId, canonical.inputFingerprint);
    const failedInputPath = join(vault, '01-Projects/alpha/runs/research-to-work/provisional.json.failed.input.json');
    writeFileSync(failedInputPath, JSON.stringify({ flowId: provisional.flowId }), 'utf8');
    assert.throws(
      () => store.recoverAlias?.(provisional.flowId, provisional.inputFingerprint),
      /staged input envelope/u,
    );
    assert.equal(store.read(provisional.flowId)?.stage, 'awaiting_decision');
    assert.equal(existsSync(markerPath), true);
    assert.equal(existsSync(failedInputPath), true);
    rmSync(failedInputPath, { force: true });
    store.write(canonical);
    const recovered = store.recoverAlias?.(provisional.flowId, provisional.inputFingerprint);
    assert.equal(recovered?.flowId, canonical.flowId);
    assert.equal(store.read(provisional.flowId), undefined);
    assert.equal(store.recoverAlias?.(provisional.flowId, provisional.inputFingerprint), undefined);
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
    assert.throws(
      () => store.write(receipt({
        flowId: 'research-to-work/alpha/secret-selection',
        querySelection: Object.fromEntries([
          ...Array.from({ length: 64 }, (_, index) => [`option-${index}`, index]),
          ['apiToken', 'secret'],
        ]),
      })),
      /sensitive key/u,
    );
    assert.throws(
      () => store.writeStageInput?.('research-to-work/alpha/staged', 'failed', { token: 'secret' }),
      /sensitive key/u,
    );
    assert.throws(
      () => store.writeStageInput?.('fallback-staged', 'failed', { kind: 'safe' }),
      /canonical flow ID/u,
    );
    for (const invalidValue of [null, 'scalar', []]) {
      assert.throws(
        () => store.writeStageInput?.('research-to-work/alpha/invalid-staged', 'failed', invalidValue as unknown as Record<string, unknown>),
        /staged input must be an object/u,
      );
    }
    const oversizedFlowId = 'research-to-work/alpha/oversized-staged';
    assert.throws(
      () => store.writeStageInput?.(oversizedFlowId, 'failed', { body: 'x'.repeat(40_000) }),
      /staged input exceeds/u,
    );
    assert.equal(
      existsSync(join(vault, '01-Projects/alpha/runs/research-to-work/oversized-staged.json.failed.input.json')),
      false,
    );
    const prettyBoundaryFlowId = 'research-to-work/alpha/pretty-boundary';
    const prettyBoundaryValue = { body: 'x'.repeat(32_690) };
    const prettyBoundaryPayload = { flowId: prettyBoundaryFlowId, value: prettyBoundaryValue };
    assert.ok(Buffer.byteLength(JSON.stringify(prettyBoundaryPayload), 'utf8') <= 32 * 1024);
    assert.ok(Buffer.byteLength(`${JSON.stringify(prettyBoundaryPayload, null, 2)}\n`, 'utf8') > 32 * 1024);
    assert.throws(
      () => store.writeStageInput?.(prettyBoundaryFlowId, 'failed', prettyBoundaryValue),
      /staged input exceeds/u,
    );
    assert.throws(() => store.write(receipt({ evidencePath: 'C:\\absolute\\local\\path' })), /path/u);
    const privateStageFlowId = 'research-to-work/alpha/private-stage';
    store.writeStageInput?.(privateStageFlowId, 'failed', { note: '/workspace/private/note.md' });
    const privateStage = readFileSync(
      join(vault, '01-Projects/alpha/runs/research-to-work/private-stage.json.failed.input.json'),
      'utf8',
    );
    assert.equal(privateStage.includes('/workspace/private'), false);
    assert.match(privateStage, /redacted-path/u);
    writeFileSync(
      join(vault, '01-Projects/alpha/runs/research-to-work/private-stage.json.failed.input.json'),
      JSON.stringify({ flowId: privateStageFlowId, value: { note: '/tampered/private/note.md' } }),
      'utf8',
    );
    const tamperedStage = store.readStageInput?.(privateStageFlowId, 'failed');
    assert.equal(tamperedStage?.note, '[redacted-path]');
    writeFileSync(
      join(vault, '01-Projects/alpha/runs/research-to-work/private-stage.json.failed.input.json'),
      JSON.stringify({ flowId: privateStageFlowId, value: { body: 'x'.repeat(100_000) } }),
      'utf8',
    );
    assert.throws(
      () => store.readStageInput?.(privateStageFlowId, 'failed'),
      /staged input exceeds/u,
    );
    const lateSensitiveValue = Object.fromEntries([
      ...Array.from({ length: 64 }, (_, index) => [`safe-${index}`, `value-${index}`]),
      ['zz_apiToken', 'secret'],
    ]);
    assert.throws(
      () => store.writeStageInput?.('research-to-work/alpha/late-sensitive', 'failed', lateSensitiveValue),
      /sensitive key/u,
    );
    const lateSensitivePath = join(vault, '01-Projects/alpha/runs/research-to-work/private-stage.json.failed.input.json');
    writeFileSync(lateSensitivePath, JSON.stringify({ flowId: privateStageFlowId, value: lateSensitiveValue }), 'utf8');
    assert.throws(() => store.readStageInput?.(privateStageFlowId, 'failed'), /sensitive key/u);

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
    selection: { maxResults: 10, adapters: ['filesystem'], includeRemote: false },
  };
  const second = {
    projectId: 'project/alpha',
    sourceId: 'source-1',
    sourceRevision: 'rev-2',
    question: 'What does this support?',
    selection: { includeRemote: false, adapters: ['filesystem'], maxResults: 10 },
  };
  assert.equal(fingerprintResearchToWorkStartInput(first), fingerprintResearchToWorkStartInput(second));
  assert.equal(deriveResearchToWorkFlowId(first), deriveResearchToWorkFlowId(second));
  assert.match(deriveResearchToWorkFlowId(first), /^research-to-work\/alpha\/[a-f0-9]{24}$/u);
  const entries = Array.from({ length: 65 }, (_, index) => [`key-${String(index).padStart(3, '0')}`, index] as const);
  const manyFirst = { ...first, selection: Object.fromEntries(entries) };
  const manyReversed = { ...second, selection: Object.fromEntries([...entries].reverse()) };
  assert.equal(fingerprintResearchToWorkStartInput(manyFirst), fingerprintResearchToWorkStartInput(manyReversed));
  assert.throws(
    () => fingerprintResearchToWorkStartInput({ ...first, selection: { 'duplicate ': true, duplicate: false } }),
    /duplicate normalized keys/u,
  );
  const urlInput = {
    ...first,
    sourceId: ' HTTPS://Example.com/article ',
  };
  assert.equal(
    canonicalizeResearchToWorkStartInput(urlInput).sourceId,
    'https://example.com/article',
  );
  assert.throws(
    () => canonicalizeResearchToWorkStartInput({ ...first, sourceId: 'https://user:password@example.com/article' }),
    /credential-free/u,
  );
});
test('start rejects credential-bearing URL queries and conflicting source descriptors before registration', async () => {
  const credentialVault = mkdtempSync(join(tmpdir(), 'research-to-work-url-secret-'));
  try {
    const catalog = fakeCatalog(() => {
      throw new Error('catalog should not be invoked for credential-bearing URL');
    });
    const coordinator = createResearchToWorkCoordinator(catalog, createResearchToWorkReceiptStore(credentialVault, 'alpha'));
    await assert.rejects(
      () => coordinator.start(startInput({ sourceId: 'https://example.com/a?api_key=super-secret-token' })),
      /credential-free/u,
    );
    await assert.rejects(
      () => coordinator.start(startInput({ sourceId: 'https://example.com/callback#access_token=super-secret-token' })),
      /credential-free/u,
    );
    for (const sourceId of [
      'https://example.com/callback#state=Bearer%2520abc123',
      'https://example.com/callback#state=token%253Dsecret',
      'https://example.com/callback#state=eyJabcdefgh%252Eijklmnop%252Eqrstuvwx',
      'https://example.com/callback?state=hello%25252520world',
    ]) {
      await assert.rejects(
        () => coordinator.start(startInput({ sourceId })),
        /credential-free|too deeply nested|malformed percent/u,
      );
    }
    assert.equal(catalog.calls.length, 0);
    assert.equal(readdirSync(credentialVault).length, 0);
  } finally {
    rmSync(credentialVault, { recursive: true, force: true });
  }

  const descriptorVault = mkdtempSync(join(tmpdir(), 'research-to-work-source-descriptor-'));
  try {
    let omittedTypeRegistration: Record<string, unknown> | undefined;
    const catalog = fakeCatalog((operation, params) => {
      if (operation === 'source.get') throw new Error('not registered');
      if (operation === 'source.list') return { sources: [] };
      if (operation === 'project.context.resolve') return { projectId: 'project/alpha' };
      if (operation === 'source.register') {
        omittedTypeRegistration = params;
        return { id: 'source-1' };
      }
      throw new Error(`unexpected operation ${operation}`);
    });
    const coordinator = createResearchToWorkCoordinator(catalog, createResearchToWorkReceiptStore(descriptorVault, 'alpha'));
    await assert.rejects(
      () => coordinator.start(startInput({
        sourceId: 'https://intended.example/x',
        source: { inputType: 'vaultPath', input: 'Notes/other.md' },
      })),
      /source descriptor inputType conflicts|source descriptor input conflicts/u,
    );
    assert.equal(catalog.calls.some(({ operation }) => operation === 'source.register'), false);
    await assert.rejects(
      () => coordinator.start(startInput({
        sourceId: 'Notes/source.md',
        source: { input: 'Notes/source.md' },
      })),
      /unexpected operation/u,
    );
    assert.equal(omittedTypeRegistration?.inputType, 'vaultPath');
    await assert.rejects(
      () => coordinator.start(startInput({
        sourceId: 'Notes/intended.md',
        source: { inputType: 'vaultPath', input: 'Notes/other.md' },
      })),
      /source descriptor input conflicts/u,
    );
    await assert.rejects(
      () => coordinator.start(startInput({
        sourceId: 'source-1',
        source: { inputType: 'vaultPath', input: 'Notes/source-1.md' },
      })),
      /opaque source descriptor requires matching source id/u,
    );
    await assert.rejects(
      () => coordinator.start(startInput({
        sourceId: 'source.md',
        source: { id: 'source.md', inputType: 'vaultPath', input: 'other.md' },
      })),
      /source descriptor input conflicts/u,
    );
    const callsBeforeUnsafeRegistryDescriptors = catalog.calls.length;
    for (const unsafeInput of ['/Notes/intended.md', 'Notes/archive/../../Notes/intended.md', 'C:/Notes/intended.md', 'C:Notes/intended.md', '.', './', 'Notes/bad\u0000.md']) {
      await assert.rejects(
        () => coordinator.start(startInput({
          sourceId: 'source-1',
          source: { inputType: 'vaultPath', input: unsafeInput },
        })),
        /safe relative vault path|outside the vault|non-empty relative vault path/u,
      );
    }
    assert.equal(catalog.calls.length, callsBeforeUnsafeRegistryDescriptors);
  } finally {
    rmSync(descriptorVault, { recursive: true, force: true });
  }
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
      if (operation === 'source.ingest.plan') return { planId: 'plan-1', sourceId: 'source-1', sourceVersion: 'sha256:source-version', status: 'ready' };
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
      source: { id: 'source-1', inputType: 'vaultPath', input: 'Notes/source-1.md', title: 'Source 1' },
    } as ResearchToWorkStartInput & { source: Record<string, unknown> });
    assert.deepEqual(catalog.calls.map((call) => call.operation), [
      'source.get',
      'source.list',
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
    assert.equal(result.receipt.sourceRevision, 'sha256:source-version');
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
      if (operation === 'workflow.agent.leave') {
        validateWorkflowAgentLeaveRequestV2(params);
        return { ok: true, outputRoute: { state: 'accepted', fingerprint: 'sha256:leave-route' }, workRunId: 'work-run/run-1' };
      }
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
    assert.deepEqual(catalog.calls.slice(10, 12).map((call) => call.operation), [
      'conversation.decision.capture',
      'project.issue.create',
    ]);
    const work = await coordinator.startWork(decided.flowId, { agent: 'codex', role: 'worker', host: 'codex', objective: 'Implement local path' });
    const workInput = { agent: 'codex', role: 'worker', host: 'codex', objective: 'Implement local path' };
    const replayWork = await coordinator.startWork(decided.flowId, workInput);
    assert.equal(replayWork.idempotentReplay, true);
    await assert.rejects(
      () => coordinator.startWork(decided.flowId, { ...workInput, objective: 'Changed objective' }),
      /startWork input changed/u,
    );
    const verificationSummary = 'verification-summary-secret-canary';
    const verificationEvidence = ['test:verification-evidence-secret-canary'];
    const verified = await coordinator.verify(work.flowId, {
      agent: 'codex',
      summary: verificationSummary,
      evidence: verificationEvidence,
      knowledge: { title: 'Acceptance result', summary: 'Verified.' },
    });
    const serializedReceipt = JSON.stringify(createResearchToWorkReceiptStore(vault, 'alpha').read(work.flowId));
    assert.equal(serializedReceipt.includes(verificationSummary), false);
    assert.equal(serializedReceipt.includes(verificationEvidence[0]), false);
    const leave = catalog.calls.find((call) => call.operation === 'workflow.agent.leave');
    assert.equal(leave?.params.submission && (leave.params.submission as Record<string, unknown>).result, 'output');
    assert.equal(
      (leave?.params.submission as Record<string, unknown>).output
      && ((leave?.params.submission as Record<string, unknown>).output as Record<string, unknown>).outputClass,
      'work-state-transition',
    );
    assert.equal(catalog.calls.at(-1)?.operation, 'memory.research.record.save');
    assert.equal(verified.receipt.leaveReceiptFingerprint, 'sha256:leave-route');
    assert.equal(verified.stage, 'awaiting_promotion');
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('startWork replays a staged owner result after receipt finalization is interrupted', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-startwork-interrupted-'));
  try {
    let starts = 0;
    let interruptFinalization = true;
    const catalog = fakeCatalog((operation, params) => {
      if (operation === 'project.context.resolve') return { projectId: 'project/alpha' };
      if (operation === 'source.register') return { id: 'source-actual', path: '00-Inbox/Sources/source-1.md' };
      if (operation === 'source.ingest.plan') return { planId: 'plan-1', sourceVersion: 'rev-1', status: 'ready' };
      if (operation === 'source.ingest.run') return { run: { runId: 'run-1', state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'source.ingest.verify') return { verified: true, run: { state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'query.answer') return { trace: { fingerprint: 'sha256:query' }, citations: [{ path: '00-Inbox/Evidence/source-1.md#L1' }] };
      if (operation === 'conversation.decision.capture') return { path: '10-Projects/alpha/decision.md' };
      if (operation === 'project.issue.create') return { entity: 'project/alpha/issue/implement', id: 'alpha/implement', path: '01-Projects/alpha/issues/implement.md' };
      if (operation === 'project.issue.get') return { issue: { entity: 'project/alpha/issue/implement', projectId: 'project/alpha' } };
      if (operation === 'workflow.agent.start') {
        starts += 1;
        return { workRunId: 'work-run/interrupted', agent: 'codex', runPath: '01-Projects/alpha/runs/interrupted' };
      }
      throw new Error(`unexpected operation ${operation} ${JSON.stringify(params)}`);
    });
    const base = createResearchToWorkReceiptStore(vault, 'alpha');
    const store: ResearchToWorkFlowReceiptStore = {
      ...base,
      update(flowId, expectedStage, updater) {
        const current = base.read(flowId);
        if (interruptFinalization && current) {
          const candidate = updater(current);
          if (candidate.stage === 'awaiting_verification' && candidate.workRunId) {
            interruptFinalization = false;
            throw new Error('receipt finalization interrupted');
          }
        }
        return base.update(flowId, expectedStage, updater);
      },
    };
    const coordinator = createResearchToWorkCoordinator(catalog, store);
    const started = await coordinator.start(startInput());
    const decided = await coordinator.decide(started.flowId, { title: 'Implement', nextAction: 'Implement' });
    await assert.rejects(
      () => coordinator.startWork(decided.flowId, { agent: 'codex', role: 'worker', host: 'codex', objective: 'Implement' }),
      /receipt finalization interrupted/u,
    );
    const workInput = { agent: 'codex', role: 'worker', host: 'codex', objective: 'Implement' };
    await assert.rejects(() => coordinator.startWork(decided.flowId, { ...workInput, objective: 'Changed' }), /startWork input changed/u);
    const replayed = await coordinator.startWork(decided.flowId, workInput);
    assert.equal(replayed.idempotentReplay, undefined);
    assert.equal(replayed.stage, 'awaiting_verification');
    assert.equal(starts, 1);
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
    let promotionParams: Record<string, unknown> | undefined;
    const catalog = fakeCatalog((operation, params) => {
      if (operation === 'memory.project.knowledge.promote') {
        promotionParams = params;
        return {
          promoted: true,
          path: '10-Projects/alpha/knowledge/acceptance-result.md',
          receipt: { fingerprint: 'sha256:promotion' },
        };
      }
      throw new Error('promotion owner must not be reached');
    });
    const unauthenticatedCoordinator = createResearchToWorkCoordinator(catalog, store);
    const beforeUnauthenticated = JSON.stringify(store.read(flowId));
    const beforeUnauthenticatedSidecar = join(vault, '01-Projects/alpha/runs/research-to-work/flow-1.json.awaiting_promotion.input.json');
    assert.equal(existsSync(beforeUnauthenticatedSidecar), false);
    await assert.rejects(() => unauthenticatedCoordinator.promote(flowId, {
      reviewer: 'person:curry',
      title: 'Acceptance result',
      slug: 'acceptance-result',
      expectedContentHash: 'sha256:draft',
    }), /authenticated human/u);
    assert.equal(JSON.stringify(store.read(flowId)), beforeUnauthenticated);
    assert.equal(existsSync(beforeUnauthenticatedSidecar), false);
    const coordinator = createResearchToWorkCoordinator(catalog, store, { actor: 'curry', role: 'human' });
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
    const beforeInvalidSlug = store.read(flowId);
    await assert.rejects(() => coordinator.promote(flowId, {
      reviewer: 'person:curry',
      title: 'Acceptance result',
      slug: 'Foo_Bar',
      expectedContentHash: 'sha256:draft',
    }), /lowercase kebab/u);
    assert.deepEqual(store.read(flowId), beforeInvalidSlug);
    await assert.rejects(() => coordinator.promote(flowId, {
      reviewer: 'person:curry',
      title: 'Acceptance result',
      slug: '../escape',
      expectedContentHash: 'sha256:draft',
    }), /lowercase kebab/u);
    assert.deepEqual(store.read(flowId), beforeInvalidSlug);
    const promoted = await coordinator.promote(flowId, {
      reviewer: 'person:curry',
      title: 'Acceptance result',
      slug: 'acceptance-result',
      expectedContentHash: 'sha256:draft',
    });
    assert.equal(promoted.stage, 'promoted');
    assert.deepEqual(catalog.calls.map((call) => call.operation), ['memory.project.knowledge.promote']);
    assert.deepEqual(promotionParams?.citations, ['00-Inbox/Evidence/source-1.md#L1']);
    const serializedReceipt = JSON.stringify(store.read(flowId));
    assert.equal(serializedReceipt.includes('Acceptance result'), false);
    assert.equal(typeof store.read(flowId)?.promotionTitleFingerprint, 'string');
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('resume dispatches the first incomplete manual-work stage and inspects promotion awaiting title input', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-resume-'));
  try {
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    const workFlow = 'research-to-work/alpha/resume-work';
    store.write(receipt({
      flowId: workFlow,
      stage: 'awaiting_work',
      workItemId: 'project/alpha/issue/implement',
      agentId: 'codex',
      evidencePath: '00-Inbox/Evidence/source-1.md',
      citations: ['00-Inbox/Evidence/source-1.md#L1'],
    }));
    store.writeStageInput?.(workFlow, 'awaiting_work', { agent: 'codex', objective: 'Resume objective' });
    const catalog = fakeCatalog((operation) => {
      if (operation === 'project.issue.get') return { issue: { entity: 'project/alpha/issue/implement', projectId: 'project/alpha' } };
      if (operation === 'workflow.agent.start') return { workRunId: 'work-run/resume', agent: 'codex', runPath: '01-Projects/alpha/runs/resume' };
      if (operation === 'memory.project.knowledge.promote') return {
        promoted: true,
        path: '10-Projects/alpha/knowledge/acceptance-result.md',
        receipt: { fingerprint: 'sha256:promotion' },
      };
      throw new Error(`unexpected operation ${operation}`);
    });
    const coordinator = createResearchToWorkCoordinator(catalog, store);
    const resumedWork = await coordinator.resume(workFlow);
    assert.equal(resumedWork.stage, 'awaiting_verification');
    assert.deepEqual(catalog.calls.map((call) => call.operation), ['project.issue.get', 'workflow.agent.start']);

    const promotionFlow = 'research-to-work/alpha/resume-promotion';
    store.write(receipt({
      flowId: promotionFlow,
      stage: 'awaiting_promotion',
      researchDraftPath: '10-Projects/alpha/agents/codex/research/records/draft.json',
      draftContentHash: 'sha256:draft',
      promotionReviewer: 'person:curry',
      promotionSlug: 'acceptance-result',
      citations: ['00-Inbox/Evidence/source-1.md#L1'],
    }));
    const promotion = await coordinator.resume(promotionFlow);
    assert.equal(promotion.stage, 'awaiting_promotion');
    assert.equal(catalog.calls.some((call) => call.operation === 'memory.project.knowledge.promote'), false);
    assert.equal(JSON.stringify(promotion.receipt).includes('Acceptance result'), false);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('verify resume preserves staged input when leave was already receipted', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-partial-'));
  try {
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    const flowId = 'research-to-work/alpha/partial-draft';
    store.write(receipt({
      flowId,
      stage: 'awaiting_verification',
      workItemId: 'project/alpha/issue/implement',
      workRunId: 'work-run/run-1',
      agentId: 'codex',
      evidencePath: '00-Inbox/Evidence/source-1.md',
      citations: ['00-Inbox/Evidence/source-1.md#L1'],
      leaveReceiptFingerprint: 'sha256:leave-existing',
    }));
    const saveParams: Record<string, unknown>[] = [];
    let saves = 0;
    const catalog = fakeCatalog((operation, params) => {
      if (operation === 'workflow.agent.leave') return { ok: true, outputRoute: { state: 'accepted' } };
      if (operation === 'memory.research.record.save') {
        saveParams.push(params);
        saves += 1;
        if (saves === 1) throw new Error('draft persistence interrupted');
        return { path: '10-Projects/alpha/agents/codex/research/records/draft.json', record: { contentHash: 'sha256:draft' } };
      }
      throw new Error(`unexpected operation ${operation}`);
    });
    const coordinator = createResearchToWorkCoordinator(catalog, store);
    await assert.rejects(() => coordinator.verify(flowId, {
      agent: 'codex',
      summary: 'secret verification summary',
      evidence: ['test:secret verification evidence'],
    }), /draft persistence interrupted/u);
    assert.equal(store.read(flowId)?.leaveReceiptFingerprint?.startsWith('sha256:'), true);
    const resumed = await coordinator.resume(flowId);
    assert.equal(resumed.stage, 'awaiting_promotion');
    assert.deepEqual(saveParams[0]?.observations, saveParams[1]?.observations);
    assert.equal(catalog.calls.filter((call) => call.operation === 'workflow.agent.leave').length, 0);
    assert.equal(saves, 2);
    const serialized = JSON.stringify(store.read(flowId));
    assert.equal(serialized.includes('secret verification summary'), false);
    assert.equal(serialized.includes('secret verification evidence'), false);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('start derives Evidence provenance from replay receipts and returns an exact idempotent replay', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-replay-'));
  try {
    const calls: CatalogCall[] = [];
    const catalog = fakeCatalog((operation) => {
      if (operation === 'project.context.resolve') return { projectId: 'project/alpha' };
      if (operation === 'source.register') return { id: 'source-1', path: '00-Inbox/Sources/source-1.md' };
      if (operation === 'source.ingest.plan') return { planId: 'plan-1', sourceId: 'source-1', sourceVersion: 'sha256:source-version', status: 'ready' };
      if (operation === 'source.ingest.run') return {
        run: { runId: 'run-1', sourceId: 'source-1', state: 'succeeded' },
        receipts: [
          { operation: 'capture', outputDigests: ['sha256:capture000000'] },
          { operation: 'derive', outputDigests: ['sha256:derive000000'] },
          { operation: 'materialize', outputDigests: ['sha256:feedface123456789'] },
        ],
      };
      if (operation === 'source.ingest.verify') return {
        verified: true,
        run: { runId: 'run-1', sourceId: 'source-1', state: 'succeeded' },
        receipts: [
          { operation: 'capture', outputDigests: ['sha256:capture000000'] },
          { operation: 'derive', outputDigests: ['sha256:derive000000'] },
          { operation: 'materialize', outputDigests: ['sha256:feedface123456789'] },
        ],
      };
      if (operation === 'query.answer') return {
        trace: { fingerprint: 'sha256:query' },
        citations: [{ path: '00-Inbox/Evidence/source-1-feedface1234.md#L1' }],
      };
      throw new Error(`unexpected operation ${operation}`);
    });
    const receiptStore = createResearchToWorkReceiptStore(vault, 'alpha');
    const input = startInput({ sourceRevision: 'sha256:source-version' });
    const first = await createResearchToWorkCoordinator(catalog, receiptStore).start(input);
    calls.push(...catalog.calls);
    assert.equal(first.receipt.evidencePath, '00-Inbox/Evidence/source-1-feedface1234.md');
    const second = await createResearchToWorkCoordinator(catalog, receiptStore).start(input);
    assert.equal(second.idempotentReplay, true);
    assert.deepEqual(catalog.calls, calls);
    const pathInput = startInput({
      sourceId: 'Notes/intended.md',
      sourceRevision: 'sha256:source-version',
      source: { inputType: 'vaultPath', input: 'Notes/./intended.md' },
    });
    await createResearchToWorkCoordinator(catalog, receiptStore).start(pathInput);
    const normalizedRegistration = catalog.calls.filter((call) => call.operation === 'source.register').at(-1);
    assert.equal(normalizedRegistration?.params.input, 'Notes/intended.md');
    await assert.rejects(
      () => createResearchToWorkCoordinator(catalog, receiptStore).start({
        ...pathInput,
        source: { inputType: 'vaultPath', input: 'Notes/other.md' },
      }),
      /source descriptor input conflicts/u,
    );
    const callsBeforeUnsafeDescriptors = catalog.calls.length;
    for (const unsafeInput of ['/Notes/intended.md', 'Notes/archive/../../Notes/intended.md']) {
      await assert.rejects(
        () => createResearchToWorkCoordinator(catalog, receiptStore).start({
          ...pathInput,
          source: { inputType: 'vaultPath', input: unsafeInput },
        }),
        /safe relative vault path|outside the vault/u,
      );
    }
    assert.equal(catalog.calls.length, callsBeforeUnsafeDescriptors);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('identical start retries a failed ingest plan instead of replaying a dead-end receipt', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-start-retry-'));
  let plans = 0;
  try {
    const catalog = fakeCatalog((operation) => {
      if (operation === 'project.context.resolve') return { projectId: 'project/alpha' };
      if (operation === 'source.register') return { id: 'source-actual', path: '00-Inbox/Sources/source-1.md' };
      if (operation === 'source.ingest.plan') {
        plans += 1;
        if (plans === 1) throw new Error('provider unavailable authorization=super-secret AWS_ACCESS_KEY_ID=AKIA123 githubToken=gh-secret client_secret=oauth-secret Authorization: Bearer jwt-secret Basic basic-secret jwt=eyJ.raw.jwt standalone eyJheader.payload.signature compact eyJhbGciOiJub25lIn0.e30. hs256 eyJhbGciOiJIUzI1NiJ9.e30.sig client_secret="escaped-secret\\"suffix" payload={"nested":{"private_key":"pem-secret"}}');
        return { planId: 'plan-1', sourceVersion: 'rev-1', status: 'ready' };
      }
      if (operation === 'source.ingest.run') return { run: { runId: 'run-1', state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'source.ingest.verify') return { verified: true, run: { state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'query.answer') return { trace: { fingerprint: 'sha256:query' }, citations: [{ path: '00-Inbox/Evidence/source-1.md#L1' }] };
      throw new Error(`unexpected operation ${operation}`);
    });
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    const coordinator = createResearchToWorkCoordinator(catalog, store);
    await assert.rejects(() => coordinator.start(startInput()), /provider unavailable/u);
    const failed = store.read(deriveResearchToWorkFlowId(startInput()));
    assert.ok(failed);
    const serialized = JSON.stringify(failed);
    for (const secret of ['super-secret', 'AKIA123', 'gh-secret', 'oauth-secret', 'jwt-secret', 'basic-secret', 'eyJ.raw.jwt', 'eyJheader.payload.signature', 'eyJhbGciOiJub25lIn0.e30.', 'eyJhbGciOiJIUzI1NiJ9.e30.sig', 'escaped-secret', 'suffix', 'pem-secret']) {
      assert.equal(serialized.includes(secret), false);
    }
    assert.match(serialized, /REDACTED/u);
    const retried = await coordinator.start(startInput());
    assert.equal(retried.stage, 'awaiting_decision');
    assert.equal(plans, 2);
    assert.equal(store.read(deriveResearchToWorkFlowId(startInput())), undefined);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('startWork rejects an owner sidecar without an exact input fingerprint', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-startwork-incomplete-'));
  try {
    let starts = 0;
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    const flowId = 'research-to-work/alpha/incomplete-owner-sidecar';
    store.write(receipt({
      flowId,
      stage: 'awaiting_work',
      projectId: 'project/alpha',
      workItemId: 'project/alpha/issue/implement',
    }));
    store.writeStageInput?.(flowId, 'awaiting_work', {
      workRunId: 'work-run/stale',
      agentId: 'codex',
      workRunPath: '01-Projects/alpha/runs/stale',
    });
    const catalog = fakeCatalog((operation) => {
      if (operation === 'project.issue.get') return { issue: { entity: 'project/alpha/issue/implement', projectId: 'project/alpha' } };
      if (operation === 'workflow.agent.start') {
        starts += 1;
        return { workRunId: 'work-run/new', agent: 'codex', runPath: '01-Projects/alpha/runs/new' };
      }
      throw new Error(`unexpected operation ${operation}`);
    });
    const coordinator = createResearchToWorkCoordinator(catalog, store);
    await assert.rejects(
      () => coordinator.startWork(flowId, { agent: 'codex', objective: 'Implement' }),
      /startWork input changed/u,
    );
    assert.equal(starts, 0);
    assert.equal(store.read(flowId)?.stage, 'failed');
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('decide freshness probes reuse the complete start query selection', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-selection-'));
  try {
    const selection = { maxResults: 10, adapters: ['filesystem'], includeRemote: false, id: 'attacker-source', query: 'attacker-query' };
    const catalog = fakeCatalog((operation, params) => {
      if (operation === 'project.context.resolve') return { projectId: 'project/alpha' };
      if (operation === 'source.register') return { id: 'source-1', path: '00-Inbox/Sources/source-1.md' };
      if (operation === 'source.ingest.plan') return { planId: 'plan-1', sourceVersion: 'rev-1', status: 'ready' };
      if (operation === 'source.ingest.run') return { run: { runId: 'run-1', state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'source.ingest.verify') return { verified: true, run: { state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'query.answer') return { citations: [{ path: '00-Inbox/Evidence/source-1.md#L1' }] };
      if (operation === 'conversation.decision.capture') return { path: '10-Projects/alpha/decision.md' };
      if (operation === 'project.issue.create') return { entity: 'project/alpha/issue/implement', slug: 'implement' };
      throw new Error(`unexpected operation ${operation}: ${JSON.stringify(params)}`);
    });
    const coordinator = createResearchToWorkCoordinator(catalog, createResearchToWorkReceiptStore(vault, 'alpha'));
    const started = await coordinator.start({ ...startInput(), selection });
    const lateSecret = {
      title: 'Implement',
      nextAction: 'Implement',
      ...Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`field${index}`, `value-${index}`])),
      zzz_apiToken: 'late-secret',
    };
    await assert.rejects(() => coordinator.decide(started.flowId, lateSecret), /sensitive key/u);
    await assert.rejects(() => coordinator.decide(started.flowId, { title: 'Implement', nextAction: 'Implement', unknownField: 'ignored' }), /unknown field/u);
    await coordinator.decide(started.flowId, { title: 'Implement', nextAction: 'Implement' });
    const probes = catalog.calls.filter(({ operation }) => operation === 'query.answer' || operation === 'source.ingest.plan');
    const plans = catalog.calls.filter(({ operation }) => operation === 'source.ingest.plan');
    const queries = catalog.calls.filter(({ operation }) => operation === 'query.answer');
    assert.ok(plans.length >= 2);
    assert.ok(plans.every(({ params }) => params.id === 'source-1'));
    assert.ok(queries.length >= 2);
    assert.ok(queries.every(({ params }) => params.query === startInput().question));
    assert.deepEqual(probes.at(-2)?.params, { ...selection, id: 'source-1' });
    assert.deepEqual(probes.at(-1)?.params, { ...selection, query: startInput().question });
    const inspected = await coordinator.inspect(started.flowId);
    assert.equal(inspected.diagnostics?.includes('missing_query_trace'), false);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('decide rejects late sensitive input before failed-state recovery mutates the receipt', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-decision-validation-'));
  try {
    const flow = receipt({ stage: 'failed', failedStage: 'awaiting_decision' });
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    store.write(flow);
    const before = JSON.stringify(store.read(flow.flowId));
    const catalog = fakeCatalog(() => {
      throw new Error('owner should not run for rejected decision input');
    });
    const coordinator = createResearchToWorkCoordinator(catalog, store);
    const lateSecret = {
      title: 'Implement',
      nextAction: 'Implement',
      ...Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`field${index}`, `value-${index}`])),
      zzz_apiToken: 'late-secret',
    };
    await assert.rejects(() => coordinator.decide(flow.flowId, lateSecret), /sensitive key/u);
    assert.equal(JSON.stringify(store.read(flow.flowId)), before);
    assert.equal(catalog.calls.length, 0);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('start rejects sensitive query selection before receipt or staged-input persistence', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-selection-secret-'));
  try {
    const catalog = fakeCatalog(() => {
      throw new Error('operation should not run for rejected selection');
    });
    const coordinator = createResearchToWorkCoordinator(catalog, createResearchToWorkReceiptStore(vault, 'alpha'));
    const dangerousSelections = [
      { 'apiToken ': 'secret' },
      { ' apiToken': 'secret' },
      { 'zz.apiToken ': 'secret' },
      { apiKey: 'super-secret-canary' },
      { apiToken: 'secret' },
      { accessKey: 'AKIA1234567890ABCD' },
      { access_key: 'secret' },
      { accessKeyId: 'secret' },
      { awsSecretAccessKey: 'secret' },
      { sessionToken: 'secret' },
      { oauthToken: 'secret' },
      { apiSecret: 'secret' },
      { secretKey: 'secret' },
      { dbPassword: 'secret' },
      { githubToken: 'secret' },
      { openaiApiKey: 'secret' },
      { signingKey: 'secret' },
      { encryptionKey: 'secret' },
      { mode: 'apiToken=secret' },
      { mode: 'token:secret' },
      { mode: 'authorization:secret' },
      { mode: 'AWS_SESSION_TOKEN=secret' },
      { mode: 'ASIA1234567890ABCDEF' },
      { mode: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature12345' },
      { mode: 'githubToken=secret' },
      { mode: 'openaiApiKey=secret' },
      { mode: 'providerApiKey=secret' },
      { mode: 'provider_token=secret' },
      { mode: 'foo.apiToken=secret' },
      { mode: '"apiToken":"secret"' },
      { mode: '--api-key=secret' },
      { mode: 'privateKey=secret' },
      { mode: 'AWS_ACCESS_KEY_ID=secret' },
      { mode: 'jwt=secret' },
      { npmToken: 'secret' },
      { basicAuth: 'secret' },
      { credentials: 'secret' },
      { authorizationHeader: 'Bearer secret' },
      { jwt: 'secret' },
      { headers: { authorization: 'secret' } },
      { mode: '-----BEGIN PRIVATE KEY-----' },
    ];
    for (const question of ['authorization=super-secret', 'Bearer super-secret-token', 'token=secret']) {
      await assert.rejects(
        () => coordinator.start(startInput({ question })),
        /sensitive/u,
      );
    }
    for (const selection of dangerousSelections) {
      await assert.rejects(
        () => coordinator.start({ ...startInput(), selection }),
        /sensitive (?:key|value)/u,
      );
    }
    assert.equal(existsSync(join(vault, '01-Projects')), false);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('start rejects malformed query citation entries instead of dropping them', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-malformed-citation-'));
  try {
    const catalog = fakeCatalog((operation) => {
      if (operation === 'project.context.resolve') return { projectId: 'project/alpha' };
      if (operation === 'source.register') return { id: 'source-1', path: '00-Inbox/Sources/source-1.md' };
      if (operation === 'source.ingest.plan') return { planId: 'plan-1', sourceVersion: 'rev-1', status: 'ready' };
      if (operation === 'source.ingest.run') return { run: { runId: 'run-1', state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'source.ingest.verify') return { verified: true, run: { state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'query.answer') {
        const citations: unknown[] = Array.from({ length: 16 }, (_, index) => ({ path: `00-Inbox/Evidence/source-1.md#L${index + 1}` }));
        citations.push({ bogus: 'not-a-target' });
        return { citations };
      }
      throw new Error(`unexpected operation ${operation}`);
    });
    await assert.rejects(
      () => createResearchToWorkCoordinator(catalog, createResearchToWorkReceiptStore(vault, 'alpha')).start(startInput()),
      /citation at index 16/u,
    );
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});
test('start rejects credential-bearing citation fragments before receipt staging', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-citation-fragment-secret-'));
  try {
    const catalog = fakeCatalog((operation) => {
      if (operation === 'project.context.resolve') return { projectId: 'project/alpha' };
      if (operation === 'source.register') return { id: 'source-1', path: '00-Inbox/Sources/source-1.md' };
      if (operation === 'source.ingest.plan') return { planId: 'plan-1', sourceVersion: 'rev-1', status: 'ready' };
      if (operation === 'source.ingest.run') return { run: { runId: 'run-1', state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'source.ingest.verify') return { verified: true, run: { state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'query.answer') {
        return { citations: [{ path: '00-Inbox/Evidence/source-1.md#%2574oken%253dSECRET' }] };
      }
      throw new Error(`unexpected operation ${operation}`);
    });
    await assert.rejects(
      () => createResearchToWorkCoordinator(catalog, createResearchToWorkReceiptStore(vault, 'alpha')).start(startInput()),
      /citation fragment must not contain credentials/u,
    );
    const flowId = deriveResearchToWorkFlowId(startInput());
    const receiptPath = join(vault, '01-Projects', 'alpha', 'runs', 'research-to-work', `${flowId.split('/').at(-1)}.json`);
    assert.equal(existsSync(receiptPath), false);
    assert.equal(existsSync(`${receiptPath}.failed.input.json`), false);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('start rejects every remote or missing citation target', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-citations-'));
  try {
    const catalog = fakeCatalog((operation) => {
      if (operation === 'project.context.resolve') return { projectId: 'project/alpha' };
      if (operation === 'source.register') return { id: 'source-1', path: '00-Inbox/Sources/source-1.md' };
      if (operation === 'source.ingest.plan') return { planId: 'plan-1', sourceVersion: 'rev-1', status: 'ready' };
      if (operation === 'source.ingest.run') return { run: { runId: 'run-1', state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'source.ingest.verify') return { verified: true, run: { state: 'succeeded' }, evidencePath: '00-Inbox/Evidence/source-1.md' };
      if (operation === 'query.answer') return { trace: { fingerprint: 'sha256:query' }, citations: [{ path: '00-Inbox/Evidence/source-1.md#L1' }, { path: 'https://remote.invalid/a' }] };
      throw new Error(`unexpected operation ${operation}`);
    });
    const coordinator = createResearchToWorkCoordinator(catalog, createResearchToWorkReceiptStore(vault, 'alpha'));
    await assert.rejects(() => coordinator.start(startInput()), /local searchable Evidence/u);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});
test('inspect reconstructs the query trace without invoking query.answer providers', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'research-to-work-inspect-'));
  try {
    const store = createResearchToWorkReceiptStore(vault, 'alpha');
    const flowId = 'research-to-work/alpha/inspect-missing';
    store.write(receipt({ flowId, stage: 'awaiting_verification', question: 'Question?', queryFingerprint: 'sha256:expected' }));
    const calls: string[] = [];
    const catalog = fakeCatalog((operation) => {
      calls.push(operation);
      if (operation === 'source.get') return { id: 'source-1' };
      throw new Error('record unavailable');
    });
    const inspected = await createResearchToWorkCoordinator(catalog, store).inspect(flowId);
    assert.equal(calls.includes('query.answer'), false);
    assert.equal(inspected.diagnostics?.includes('stale_query_fingerprint'), false);
    assert.ok(inspected.diagnostics?.includes('missing_work_item_id'));
    assert.ok(inspected.diagnostics?.includes('missing_agent_id'));
    assert.ok(inspected.diagnostics?.includes('missing_work_run_id'));
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});
