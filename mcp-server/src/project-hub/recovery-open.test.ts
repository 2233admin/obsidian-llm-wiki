import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { composeRecoveryOpenStage, type RecoveryOpenOwners } from './recovery-open.js';
import { fingerprintRecoveryValue } from './contract-support.js';

function owners(overrides: Partial<RecoveryOpenOwners> = {}): RecoveryOpenOwners {
  const run = {
    projectId: 'project/alpha', workItemId: 'project/alpha/issue/build', workRunId: 'work-run/current', agentId: 'codex', state: 'running', observedAt: '2026-08-28T00:00:00.000Z', leaseExpiresAt: null,
    recordFingerprint: fingerprintRecoveryValue({ run: 'current' }), malformed: false,
  };
  return {
    workflow: {
      readRun: () => run,
      listRuns: () => [run],
      listCheckpoints: () => [{ checkpointId: 'checkpoint/one', stage: 'build', status: 'passed', summary: 'build is resumable', recordedAt: '2026-08-28T00:01:00.000Z', citationTargets: ['test:build'] }],
      checkpointSetFingerprint: () => fingerprintRecoveryValue({ checkpoint: 'one' }),
    },
    loadWorkItems: () => [{ entity: 'project/alpha/issue/build', label: 'Build recovery', state: 'in-progress', blockedBy: [], citationTargets: ['issue:build'], currentStage: 'build' }],
    loadProjectMemory: async () => ({ revision: 2, fingerprint: fingerprintRecoveryValue({ memory: 2 }), freshness: 'current', reviewedDecisions: [{ decisionId: 'decision/one', text: 'Keep recovery read-only', citationTargets: ['decision:one'], reviewStatus: 'reviewed' }, { decisionId: 'decision/draft', text: 'Do not expose this', citationTargets: [], reviewStatus: 'draft' }] }),
    listSessions: async () => [{ sessionId: 'session/old', projectId: 'project/alpha', workItemId: 'project/alpha/issue/build', capturedAt: '2026-08-27T00:00:00.000Z', status: 'captured', citationTargets: ['session:old'] }],
    loadCapabilities: async () => [{ capability: 'repository.read', state: 'available', citationTargets: ['capability:read'] }],
    loadSourceEvidence: async () => ({ revision: 1, fingerprint: fingerprintRecoveryValue('source-evidence'), citationTargets: ['source:read'] }),
    loadAgentDomain: async () => ({ revision: 2, fingerprint: fingerprintRecoveryValue('agent-domain'), citationTargets: ['agent:read'] }),
    loadSettings: async () => ({ revision: 3, fingerprint: fingerprintRecoveryValue('settings'), citationTargets: ['settings:read'] }),
    ...overrides,
  };
}

test('open composes V1-equivalent work facts with Work Run context before Session fallback', async () => {
  const response = await composeRecoveryOpenStage('project/alpha', owners(), '2026-08-28T02:00:00.000Z');
  assert.equal(response.stage, 'open');
  assert.equal(response.payload.contextSource, 'work-run');
  assert.equal(response.payload.workRunId, 'work-run/current');
  assert.equal(response.payload.workItemId, 'project/alpha/issue/build');
  assert.equal(response.payload.currentStage?.value, 'build');
  assert.deepEqual(response.payload.workGroups?.inProgress.map((item) => item.entity), ['project/alpha/issue/build']);
  assert.deepEqual(response.payload.context?.decisions.map((item) => item.decisionId), ['decision/one']);
  assert.equal(response.payload.context?.checkpoints[0]?.checkpointId, 'checkpoint/one');
  assert.ok(response.nextRequests[0]?.openFlowFingerprint === response.flowFingerprint);
  assert.deepEqual(response.ownerLocks.map((lock) => lock.owner), ['project', 'work-os', 'workflow', 'project-memory', 'session-record', 'source-evidence', 'agent-domain', 'settings']);
  assert.doesNotMatch(JSON.stringify(response), /Do not expose|transcript|prompt|C:\\|must-never/u);
});

test('open keeps source evidence, Agent Domain, and Settings locks independent', async () => {
  const response = await composeRecoveryOpenStage('project/alpha', owners(), '2026-08-28T02:00:00.000Z');
  if (response.stage !== 'open') throw new Error('expected open response');
  const locks = Object.fromEntries(response.ownerLocks.map((entry) => [entry.owner, entry]));
  assert.deepEqual(
    ['source-evidence', 'agent-domain', 'settings'].map((owner) => locks[owner]),
    [
      { owner: 'source-evidence', revision: 1, fingerprint: fingerprintRecoveryValue('source-evidence'), state: 'current' },
      { owner: 'agent-domain', revision: 2, fingerprint: fingerprintRecoveryValue('agent-domain'), state: 'current' },
      { owner: 'settings', revision: 3, fingerprint: fingerprintRecoveryValue('settings'), state: 'current' },
    ],
  );
  assert.equal(new Set(['source-evidence', 'agent-domain', 'settings'].map((owner) => locks[owner]?.fingerprint)).size, 3);
  assert.deepEqual(
    response.payload.context?.citations.filter((citation) => ['agent:read', 'settings:read', 'source:read'].includes(citation)),
    ['agent:read', 'settings:read', 'source:read'],
  );
});

test('open bounds and sanitizes independent owner payloads before locking', async () => {
  const canary = 'RAW_OWNER_PAYLOAD_CANARY';
  const response = await composeRecoveryOpenStage('project/alpha', owners({
    loadSourceEvidence: async () => ({
      revision: `  source-revision  `,
      fingerprint: null,
      citationTargets: [
        ...Array.from({ length: 80 }, (_, index) => `source:${index}`),
        'C:\\private\\vault.md',
      ],
      extra: canary,
    } as never),
  }), '2026-08-28T02:00:00.000Z');
  if (response.stage !== 'open') throw new Error('expected open response');
  const sourceLock = response.ownerLocks.find((entry) => entry.owner === 'source-evidence');
  assert.deepEqual(sourceLock, {
    owner: 'source-evidence',
    revision: 'source-revision',
    fingerprint: sourceLock?.fingerprint,
    state: 'current',
  });
  assert.equal(
    sourceLock?.fingerprint,
    fingerprintRecoveryValue({
      owner: 'source-evidence',
      revision: 'source-revision',
      citationTargets: Array.from({ length: 80 }, (_, index) => `source:${index}`).sort((left, right) => left.localeCompare(right)).slice(0, 64),
    }),
  );
  assert.match(sourceLock?.fingerprint ?? '', /^sha256:[a-f0-9]{64}$/u);
  assert.ok((response.payload.context?.citations.length ?? 0) <= 64);
  assert.doesNotMatch(JSON.stringify(response), new RegExp(canary, 'u'));
  assert.doesNotMatch(JSON.stringify(response), /C:\\private/u);
});

test('open safely falls back to current Session metadata and never returns reviewed-out memory', async () => {
  const base = owners();
  const response = await composeRecoveryOpenStage('project/alpha', {
    ...base,
    workflow: { ...base.workflow, listRuns: () => [] },
  }, '2026-08-28T02:00:00.000Z');
  assert.equal(response.stage, 'open');
  assert.equal(response.payload.contextSource, 'session-record');
  assert.equal(response.payload.workRunId, null);
  assert.equal(response.payload.context?.workRunId, null);
  assert.equal(response.payload.context?.decisions.length, 1);
});

test('open truncates optional decisions/checkpoints under the explicit bounds', async () => {
  const base = owners();
  const decisions = Array.from({ length: 40 }, (_, index) => ({ decisionId: `decision/${String(index).padStart(2, '0')}`, text: `Decision ${index}`, citationTargets: [`decision:${index}`], reviewStatus: 'reviewed' }));
  const checkpoints = Array.from({ length: 40 }, (_, index) => ({ checkpointId: `checkpoint/${String(index).padStart(2, '0')}`, stage: 'build', status: 'passed', summary: `Checkpoint ${index}`, recordedAt: `2026-08-28T00:${String(index).padStart(2, '0')}:00.000Z`, citationTargets: [`test:${index}`] }));
  const response = await composeRecoveryOpenStage('project/alpha', {
    ...base,
    loadProjectMemory: async () => ({ freshness: 'current', decisions }),
    workflow: { ...base.workflow, listCheckpoints: () => checkpoints },
  }, '2026-08-28T02:00:00.000Z');
  assert.equal(response.stage, 'open');
  assert.ok((response.payload.context?.decisions.length ?? 0) <= 32);
  assert.ok((response.payload.context?.checkpoints.length ?? 0) <= 32);
  assert.ok(response.omitted.items >= 16);
});

test('unavailable size fallback preserves normalized independent owner locks', async () => {
  const base = owners();
  const items = Array.from({ length: 180 }, (_, index) => ({
    entity: `project/alpha/issue/item-${String(index).padStart(3, '0')}`,
    label: `Recovery item ${index} ${'x'.repeat(480)}`,
    state: 'in-progress',
    blockedBy: [],
    citationTargets: [`issue:${index}`],
  }));
  const response = await composeRecoveryOpenStage('project/alpha', { ...base, loadWorkItems: () => items }, '2026-08-28T02:00:00.000Z');
  assert.equal(response.stage, 'unavailable');
  assert.equal(response.payload.reason, 'mandatory_context_too_large');
  const locks = Object.fromEntries(response.ownerLocks.map((entry) => [entry.owner, entry]));
  assert.deepEqual(locks['source-evidence'], {
    owner: 'source-evidence',
    revision: 1,
    fingerprint: fingerprintRecoveryValue('source-evidence'),
    state: 'current',
  });
  assert.deepEqual(locks['agent-domain'], {
    owner: 'agent-domain',
    revision: 2,
    fingerprint: fingerprintRecoveryValue('agent-domain'),
    state: 'current',
  });
  assert.deepEqual(locks.settings, {
    owner: 'settings',
    revision: 3,
    fingerprint: fingerprintRecoveryValue('settings'),
    state: 'current',
  });
  assert.equal(locks.workflow?.state, 'current');
});

test('open returns unavailable when a mandatory owner cannot be read', async () => {
  const response = await composeRecoveryOpenStage('project/alpha', { ...owners(), loadWorkItems: () => { throw new Error('broken'); } }, '2026-08-28T02:00:00.000Z');
  assert.equal(response.stage, 'unavailable');
  assert.equal(response.payload.kind, 'unavailable');
  assert.equal(response.payload.reason, 'mandatory_owner_unavailable');
});

test('open preserves independent unavailable locks for each new owner reader', async () => {
  const cases: Array<{
    owner: 'source-evidence' | 'agent-domain' | 'settings';
    override: Partial<RecoveryOpenOwners>;
  }> = [
    { owner: 'source-evidence', override: { loadSourceEvidence: async () => { throw new Error('private source failure'); } } },
    { owner: 'agent-domain', override: { loadAgentDomain: async () => { throw new Error('private agent failure'); } } },
    { owner: 'settings', override: { loadSettings: async () => { throw new Error('private settings failure'); } } },
  ];

  for (const { owner, override } of cases) {
    const response = await composeRecoveryOpenStage('project/alpha', { ...owners(), ...override }, '2026-08-28T02:00:00.000Z');
    assert.equal(response.stage, 'unavailable');
    const locks = Object.fromEntries(response.ownerLocks.map((entry) => [entry.owner, entry]));
    assert.equal(locks[owner]?.state, 'unavailable');
    assert.equal(locks[owner]?.revision, null);
    assert.equal(locks[owner]?.fingerprint, null);
    assert.equal(response.diagnostics.some((item) => item.owner === owner && item.code === 'owner_unavailable'), true);
    assert.equal(locks.workflow?.state, 'unavailable');
    assert.equal(locks['work-os']?.state, 'current');
    assert.doesNotMatch(JSON.stringify(response), /private .* failure/u);
  }
});

test('open binds the selected Work Run to its exact Work Item and rejects unsafe session/memory records', async () => {
  const base = owners();
  const runB = {
    ...base.workflow.listRuns('project/alpha')[0]!,
    workItemId: 'project/alpha/issue/review',
    workRunId: 'work-run/review',
    observedAt: '2026-08-28T01:00:00.000Z',
  };
  const response = await composeRecoveryOpenStage('project/alpha', {
    ...base,
    workflow: { ...base.workflow, listRuns: () => [base.workflow.listRuns('project/alpha')[0]!, runB] },
    loadWorkItems: () => [
      { entity: 'project/alpha/issue/build', label: 'Build', state: 'in-progress', blockedBy: [], citationTargets: ['issue:build'] },
      { entity: 'project/alpha/issue/review', label: 'Review', state: 'todo', blockedBy: [], citationTargets: ['issue:review'] },
    ],
    listSessions: async () => [
      { sessionId: 'session/foreign', projectId: 'project/beta', workItemId: 'project/alpha/issue/build', status: 'captured', citationTargets: ['foreign'] },
      { sessionId: 'session/unknown', projectId: 'project/alpha', workItemId: 'project/alpha/issue/build', status: 'draft', citationTargets: ['unknown'] },
    ],
    loadProjectMemory: async () => ({ decisions: [
      { decisionId: 'decision/reviewed', text: 'safe', citationTargets: ['decision:safe'], reviewStatus: 'reviewed' },
      { decisionId: 'decision/unknown', text: 'unsafe to trust', citationTargets: ['decision:unknown'], reviewStatus: 'unknown' },
    ] }),
  }, '2026-08-28T02:00:00.000Z');
  assert.equal(response.stage, 'open');
  assert.equal(response.payload.workItemId, 'project/alpha/issue/review');
  assert.equal(response.payload.workRunId, 'work-run/review');
  assert.deepEqual(response.payload.context?.decisions.map((item) => item.decisionId), ['decision/reviewed']);
});

test('open omits malformed owner arrays instead of throwing', async () => {
  const base = owners();
  const response = await composeRecoveryOpenStage('project/alpha', {
    ...base,
    loadWorkItems: () => undefined as never,
    loadProjectMemory: async () => ({ decisions: {} as never }),
  }, '2026-08-28T02:00:00.000Z');
  assert.equal(response.stage, 'open');
  assert.equal(response.payload.workItemId, null);
  assert.ok(response.diagnostics.some((item) => item.code === 'work_items_unavailable'));
});
