import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  makeSocratesOps,
  socratesEvidenceFingerprint,
  socratesWritebackApprovalToken,
  type DeepProbeJob,
  type DeepQuestion,
  type LearningSession,
  type LearningTurnArtifact,
  type LearningWriteback,
  type SocratesMode,
} from './socrates.js';
import type { Operation, OperationContext } from '../core/types.js';
import type { LearningService } from './contracts.js';
import { UsageLedger } from '../usage/ledger.js';
const settings = {
  agentModelInvocationProfile: async () => ({ provider: 'openai-compatible', model: 'test-model', baseUrl: 'http://127.0.0.1:1/v1', mode: 'local' }),
} as never;
function testRequest(value: unknown): { invocationId: string; systemPrompt: string } {
  if (!value || typeof value !== 'object' || !('invocationId' in value) || !('messages' in value) || !Array.isArray(value.messages)) throw new Error('test model received an invalid request');
  const invocationId = value.invocationId;
  const firstMessage = value.messages[0];
  if (typeof invocationId !== 'string' || !firstMessage || typeof firstMessage !== 'object' || !('content' in firstMessage) || typeof firstMessage.content !== 'string') throw new Error('test model request is incomplete');
  return { invocationId, systemPrompt: firstMessage.content };
}

function evidence(contextFingerprint = 'context/1') {
  const base = {
    snapshotId: 'snapshot/1',
    contextFingerprint,
    sourceIdentities: ['source/1'],
    citations: [{ id: 'citation/1', source: '30-Architecture/example.md', locator: 'L1-L4' }],
    capturedAt: '2026-01-01T00:00:00.000Z',
  };
  return { ...base, fingerprint: socratesEvidenceFingerprint(base) };
}

function receipt(invocationId: string) {
  return {
    schema: 'llmwiki.model-receipt',
    schemaVersion: 1,
    invocationId,
    idempotencyKey: invocationId,
    provider: 'test',
    model: 'deterministic',
    status: 'succeeded',
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:01.000Z',
  };
}

function context(vaultPath: string): OperationContext {
  return {
    vault: { execute: async () => ({ path: '00-Inbox/AI-Output/vault-socrates/draft.md' }) },
    adapters: null,
    config: { vault_path: vaultPath, collaboration: { actor: 'reviewer', role: 'human' } },
    logger: { info() {}, warn() {}, error() {} },
    dryRun: false,
  };
}

function operation(operations: Operation[], name: string): Operation {
  const found = operations.find((candidate) => candidate.name === name);
  assert.ok(found, `missing operation ${name}`);
  return found;
}
type LearningTurnResult = { status: string; reason: string; artifact: LearningTurnArtifact; session: LearningSession };
type ProbeResult = { status: string; job: DeepProbeJob; questions: DeepQuestion[] };
type LearningOperationResult = {
  'learning.session.open': LearningSession;
  'learning.session.read': LearningSession;
  'learning.session.inspect': LearningSession;
  'learning.session.resume': LearningSession;
  'learning.session.close': LearningSession;
  'learning.turn.run': LearningTurnResult;
  'learning.question.list': DeepQuestion[];
  'learning.question.release': DeepQuestion[];
  'learning.probe.create': DeepProbeJob;
  'learning.probe.run': ProbeResult;
  'learning.writeback.create': LearningWriteback;
  'learning.writeback.review': LearningWriteback;
  'learning.writeback.apply': LearningWriteback;
  'learning.writeback.promote': LearningWriteback;
};

async function invoke<Name extends keyof LearningOperationResult>(operations: Operation[], ctx: OperationContext, name: Name, params: Record<string, unknown>): Promise<LearningOperationResult[Name]> {
  const value = await operation(operations, name).handler(ctx, params);
  return value as LearningOperationResult[Name];
}

function outputFor(mode: SocratesMode, invocationId: string): string {
  if (invocationId.includes('/probe/')) {
    return JSON.stringify({ questions: [
      { text: 'What evidence would falsify this?', why: 'Tests the claim boundary.', axis: 'falsification', grounding: 'citation/1', anchors: ['citation/1'], timing: 'next-turn', target: 'claim', depth: 2 },
      { text: 'What is the smallest example?', why: 'Tests transfer.', axis: 'transfer', grounding: 'citation/1', anchors: ['citation/1'], timing: 'later', target: 'example', depth: 1 },
    ] });
  }
  if (mode === 'socratic') return JSON.stringify({ hint: 'Start from the cited definition.', counterQuestion: 'Which premise is doing the work?' });
  if (mode === 'explain_zero') return JSON.stringify({ explanation: 'The cited concept is a bounded relation.', assumptions: ['The citation is current.'] });
  if (mode === 'examples') return JSON.stringify({ explanation: 'The rule maps input to output.', examples: ['Example one.', 'Example two.'] });
  if (mode === 'free') return JSON.stringify({ answer: 'The answer follows from the cited evidence.' });
  if (mode === 'custom') return JSON.stringify({ result: 'The custom template was applied.' });
  return JSON.stringify({ title: 'Reviewed learning draft', draft: 'A cited draft suitable for review.' });
}

test('Socrates persists evidence-bound turns, probes, usage, and all response modes', async () => {
  const vaultPath = await mkdtemp(join(tmpdir(), 'socrates-'));
  try {
    const operations = makeSocratesOps({
      vaultPath,
      settingsService: settings,
      modelFactory: ({ thread }) => ({
        invoke: async (request: unknown) => {
          const parsed = testRequest(request);
          return {
            receipt: receipt(parsed.invocationId),
            outputText: outputFor(thread === 'thread/writeback' ? 'writeback' : (parsed.systemPrompt.match(/Return JSON with exactly (hint|explanation|answer|draft|result)/u)?.[1] === 'hint' ? 'socratic' : 'free') as SocratesMode, parsed.invocationId),
          };
        },
      } as never),
    });
    const ctx = context(vaultPath);
    const open = await invoke(operations, ctx, 'learning.session.open', {
      project: 'project/learning', sessionId: 'learning/main', agentId: 'agent/tester', profileId: 'agent/tester', profileRevision: 1,
      bindingId: 'binding/learning/tester', bindingRevision: 1, threadId: 'thread/main', mode: 'socratic', contextFingerprint: 'context/1',
    });
    const turn = await invoke(operations, ctx, 'learning.turn.run', { sessionId: open.sessionId, userInput: 'Teach me the cited idea.', evidenceSnapshot: evidence() });
    assert.equal(turn.status, 'succeeded');
    assert.equal(turn.artifact.evidenceFingerprint, evidence().fingerprint);
    assert.equal(turn.artifact.citations[0].id, 'citation/1');
    const storedSession = await invoke(operations, ctx, 'learning.session.read', { sessionId: open.sessionId });
    assert.equal(storedSession.budget.turnsUsed, 1);
    const usage = new UsageLedger(join(vaultPath, '_llmwiki', 'usage', 'v1')).list();
    assert.ok(usage.some((event) => event.idempotencyKey === 'learning.turn:learning/main:1'));

    const stale = await invoke(operations, ctx, 'learning.turn.run', { sessionId: open.sessionId, userInput: 'Continue.', evidenceSnapshot: evidence('context/changed') });
    assert.equal(stale.status, 'stale');
    assert.match(stale.reason, /stale/u);

    const probeSession = await invoke(operations, ctx, 'learning.session.open', {
      project: 'project/learning', sessionId: 'learning/probe', agentId: 'agent/tester', profileId: 'agent/tester', profileRevision: 1,
      bindingId: 'binding/learning/tester', bindingRevision: 1, threadId: 'thread/probe', mode: 'free', contextFingerprint: 'context/1',
    });
    const probeInput = {
      sessionId: probeSession.sessionId, sourceSnapshot: { source: 'source/1' }, evidenceSnapshot: evidence(), anchor: 'anchor/1', atom: 'atom/1', chip: 'chip/1',
      userText: 'Why?', latestReply: 'Because.', configSnapshot: { depth: 2 }, budgetSnapshot: { maxQuestions: 2 },
    };
    const firstProbe = await invoke(operations, ctx, 'learning.probe.create', probeInput);
    const duplicateProbe = await invoke(operations, ctx, 'learning.probe.create', probeInput);
    assert.equal(duplicateProbe.jobId, firstProbe.jobId);
    const probe = await invoke(operations, ctx, 'learning.probe.run', { jobId: firstProbe.jobId, owner: 'worker/a' });
    assert.equal(probe.status, 'validated');
    assert.equal(probe.questions.length, 2);
    const pending = await invoke(operations, ctx, 'learning.question.list', { sessionId: probeSession.sessionId, since: 0 });
    assert.equal(pending[0].state, 'pending');
    const released = await invoke(operations, ctx, 'learning.question.release', { sessionId: probeSession.sessionId, since: 0 });
    assert.equal(released[0].state, 'shown');
  } finally {
    await rm(vaultPath, { recursive: true, force: true });
  }
});

test('Socrates writeback follows draft, review, governed apply, and promotion', async () => {
  const vaultPath = await mkdtemp(join(tmpdir(), 'socrates-writeback-'));
  try {
    const operations = makeSocratesOps({
      vaultPath,
      settingsService: settings,
      modelFactory: () => ({ invoke: async (request: unknown) => { const parsed = testRequest(request); return { receipt: receipt(parsed.invocationId), outputText: outputFor('writeback', parsed.invocationId) }; } } as never),
      projectMemorySave: async () => ({ record: { contentHash: 'sha256:' + 'a'.repeat(64) } }),
      promotion: async (_ctx, writeback, approvedBy) => ({ promoted: true, writebackId: writeback.writebackId, approvedBy }),
    });
    const ctx = context(vaultPath);
    const session = await invoke(operations, ctx, 'learning.session.open', {
      project: 'project/learning', sessionId: 'learning/writeback', agentId: 'agent/tester', profileId: 'agent/tester', profileRevision: 1,
      bindingId: 'binding/learning/tester', bindingRevision: 1, threadId: 'thread/writeback', mode: 'writeback', contextFingerprint: 'context/1',
    });
    const turn = await invoke(operations, ctx, 'learning.turn.run', { sessionId: session.sessionId, userInput: 'Draft a durable explanation.', evidenceSnapshot: evidence() });
    const draft = await invoke(operations, ctx, 'learning.writeback.create', {
      sessionId: session.sessionId, artifactId: turn.artifact.artifactId, title: 'Reviewed learning draft', content: 'A cited draft suitable for review.', sourceNodes: ['citation/1'], actor: 'agent:tester',
    });
    assert.equal(draft.status, 'draft');
    const reviewed = await invoke(operations, ctx, 'learning.writeback.review', { writebackId: draft.writebackId, expectedRevision: 1 });
    assert.equal(reviewed.status, 'review_required');
    const applied = await invoke(operations, ctx, 'learning.writeback.apply', {
      writebackId: draft.writebackId, expectedRevision: reviewed.revision, approvedBy: 'person:reviewer', approvalToken: socratesWritebackApprovalToken(draft.writebackId, reviewed.revision),
    });
    assert.equal(applied.status, 'governed_apply');
    const promoted = await invoke(operations, ctx, 'learning.writeback.promote', { writebackId: draft.writebackId, expectedRevision: applied.revision, approvedBy: 'person:reviewer' });
    assert.equal(promoted.status, 'promoted');
    assert.equal(promoted.promotionReceipt?.promoted, true);
  } finally {
    await rm(vaultPath, { recursive: true, force: true });
  }
});

test('Socrates normalizes every supported response mode', async () => {
  const modes: Array<{ mode: SocratesMode; customTemplate?: string }> = [
    { mode: 'socratic' }, { mode: 'explain_zero' }, { mode: 'examples' }, { mode: 'free' }, { mode: 'custom', customTemplate: 'v1' }, { mode: 'writeback' },
  ];
  const vaultPath = await mkdtemp(join(tmpdir(), 'socrates-modes-'));
  try {
    const operations = makeSocratesOps({
      vaultPath,
      settingsService: settings,
      modelFactory: () => ({ invoke: async (request: unknown) => { const parsed = testRequest(request); return { receipt: receipt(parsed.invocationId), outputText: outputFor(parsed.systemPrompt.includes('exactly two examples') ? 'examples' : parsed.systemPrompt.includes('versioned template') ? 'custom' : parsed.systemPrompt.includes('from zero') ? 'explain_zero' : parsed.systemPrompt.includes('draft and optional') ? 'writeback' : parsed.systemPrompt.includes('exactly hint') ? 'socratic' : 'free', parsed.invocationId) }; } } as never),
    });
    const ctx = context(vaultPath);
    for (const [index, item] of modes.entries()) {
      const session = await invoke(operations, ctx, 'learning.session.open', {
        project: 'project/modes', sessionId: 'learning/mode-' + index, agentId: 'agent/tester', profileId: 'agent/tester', profileRevision: 1,
        bindingId: 'binding/modes/tester', bindingRevision: 1, threadId: 'thread/mode-' + index, mode: item.mode, contextFingerprint: 'context/1', ...(item.customTemplate ? { customTemplate: item.customTemplate } : {}),
      });
      const result = await invoke(operations, ctx, 'learning.turn.run', { sessionId: session.sessionId, userInput: 'Respond.', evidenceSnapshot: evidence() });
      assert.equal(result.status, 'succeeded', `${item.mode}: ${String(result.reason ?? '')}`);
    }
  } finally {
    await rm(vaultPath, { recursive: true, force: true });
  }
});
test('Socrates routes governed primary turns through LearningService with explicit turn identity', async () => {
  const vaultPath = await mkdtemp(join(tmpdir(), 'llmwiki-socrates-governed-'));
  const calls: string[] = [];
  const governed = {
    prepareEvidence: async () => ({ context: { contextFingerprint: 'context/governed' }, envelope: {}, contextFingerprint: 'context/governed', snapshot: { contextFingerprint: 'context/governed' } }),
    runPrimaryTurn: async (input: { idempotencyKey: string }) => {
      calls.push(input.idempotencyKey);
      return { status: 'succeeded', replayed: false, workflow: {}, threadReferences: [], usageReferences: [] };
    },
  } as unknown as LearningService;
  const agentDomain = {
    profiles: { readRevision: async () => ({ revision: 1 }) },
    bindings: { read: async () => ({ projectId: 'project/governed', profileId: 'agent/tester', revision: 1, enabled: true }) },
    threads: { read: async () => ({ projectId: 'project/governed', bindingId: 'binding/governed/tester', bindingRevision: 1, profileId: 'agent/tester', profileRevision: 1, lifecycle: 'open', revision: 1 }) },
  } as never;
  try {
    const operations = makeSocratesOps({ vaultPath, settingsService: settings, learningService: governed, agentDomain });
    const ctx = context(vaultPath);
    const session = await invoke(operations, ctx, 'learning.session.open', {
      project: 'project/governed', sessionId: 'learning/governed', agentId: 'agent/tester', profileId: 'agent/tester', profileRevision: 1,
      bindingId: 'binding/governed/tester', bindingRevision: 1, threadId: 'thread/governed', mode: 'socratic', memoryRevisionId: 'memory/1', query: 'Teach me.',
    });
    assert.equal(session.status, 'evidence-bound');
    const turn = await invoke(operations, ctx, 'learning.turn.run', {
      sessionId: session.sessionId, turnId: 'turn-explicit', userInput: 'Teach me.', query: 'Teach me.',
    });
    assert.equal(turn.session.status, 'turn-recorded');
    assert.deepEqual(calls, ['learning.turn:learning/governed:turn-explicit']);
    const closed = await invoke(operations, ctx, 'learning.session.close', { sessionId: session.sessionId });
    assert.equal(closed.status, 'closed');
    await assert.rejects(invoke(operations, ctx, 'learning.session.resume', { sessionId: session.sessionId }), /closed/u);
  } finally {
    await rm(vaultPath, { recursive: true, force: true });
  }
});
