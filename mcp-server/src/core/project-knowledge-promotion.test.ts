import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FileVaultStore } from '../vault/store.js';
import { makeProjectMemoryOps } from './project-memory-operations.js';
import type { OperationContext } from './types.js';

const basePromotion = {
  project: 'project/alpha',
  reviewer: 'person:curry',
  title: 'Evidence-first result',
  slug: 'evidence-first-result',
  citations: ['00-Inbox/Evidence/result.md#L1'],
  apply: true,
};

test('person reviewer promotes exactly one project knowledge note and marks the draft promoted', async () => {
  const vault = fixture();
  try {
    const { recordId, contentHash } = await saveDraft(vault);
    const operation = promotionOperation(vault);
    const result = await operation.handler(context(vault), { ...basePromotion, recordId, expectedContentHash: contentHash }) as {
      promoted: boolean;
      path: string;
      draftContentHash: string;
      receipt: Record<string, unknown>;
    };
    assert.equal(result.promoted, true);
    assert.equal(result.path, '10-Projects/alpha/knowledge/evidence-first-result.md');
    assert.equal(result.draftContentHash, contentHash);
    assert.equal(result.receipt.promoted, true);
    const notes = readdirSync(join(vault, '10-Projects', 'alpha', 'knowledge')).filter((name) => name.endsWith('.md'));
    assert.deepEqual(notes, ['evidence-first-result.md']);
    const note = readFileSync(join(vault, result.path), 'utf8');
    assert.match(note, /project-id: project\/alpha/u);
    assert.match(note, /reviewed-by: person:curry/u);
    assert.match(note, /source-record: 10-Projects\/alpha\/agents\/agent\/research\/records\/draft-1\.json/u);
    assert.match(note, /decision-path: 10-Projects\/alpha\/decision\.md/u);
    assert.match(note, /work-item-id: project\/alpha\/issue\/implement/u);
    assert.match(note, /work-run-id: work-run\/run-1/u);
    assert.match(note, /verification-fingerprint: sha256:verification/u);
    const draft = JSON.parse(readFileSync(join(vault, '10-Projects', 'alpha', 'agents', 'agent', 'research', 'records', 'draft-1.json'), 'utf8')) as { reviewStatus: string; promotionReceipt: Record<string, unknown> };
    assert.equal(draft.reviewStatus, 'promoted');
    assert.equal(draft.promotionReceipt.fingerprint, result.receipt.fingerprint);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('exact semantic replay returns the original receipt without duplicating content', async () => {
  const vault = fixture();
  try {
    const { recordId, contentHash } = await saveDraft(vault);
    const operation = promotionOperation(vault);
    const input = { ...basePromotion, recordId, expectedContentHash: contentHash };
    const first = await operation.handler(context(vault), input) as Record<string, unknown>;
    const notePath = join(vault, '10-Projects', 'alpha', 'knowledge', 'evidence-first-result.md');
    const firstContent = readFileSync(notePath, 'utf8');
    const firstNoteCount = readdirSync(join(vault, '10-Projects', 'alpha', 'knowledge')).filter((name) => name.endsWith('.md')).length;
    const second = await operation.handler(context(vault), input) as Record<string, unknown>;
    assert.equal(second.idempotentReplay, true);
    assert.deepEqual(second.receipt, first.receipt);
    assert.equal(readFileSync(notePath, 'utf8'), firstContent);
    assert.equal(readdirSync(join(vault, '10-Projects', 'alpha', 'knowledge')).filter((name) => name.endsWith('.md')).length, firstNoteCount);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});
test('different records targeting one knowledge slug cannot overwrite the destination', async () => {
  const vault = fixture();
  try {
    const first = await saveDraft(vault, 'draft-1');
    const second = await saveDraft(vault, 'draft-2');
    const operation = promotionOperation(vault);
    await operation.handler(context(vault), { ...basePromotion, recordId: first.recordId, expectedContentHash: first.contentHash });
    await assert.rejects(
      () => operation.handler(context(vault), { ...basePromotion, recordId: second.recordId, expectedContentHash: second.contentHash }),
      /destination already exists|different promotion/u,
    );
    const note = readFileSync(join(vault, '10-Projects', 'alpha', 'knowledge', 'evidence-first-result.md'), 'utf8');
    assert.match(note, /source-record: .*draft-1\.json/u);
    assert.doesNotMatch(note, /draft-2\.json/u);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('promotion rejects agent reviewers, stale hashes, missing apply, invalid citations, unsafe IDs, and changed replay inputs', async () => {
  const vault = fixture();
  try {
    const { recordId, contentHash } = await saveDraft(vault);
    const operation = promotionOperation(vault);
    const invoke = (patch: Record<string, unknown> = {}) => operation.handler(context(vault), { ...basePromotion, recordId, expectedContentHash: contentHash, ...patch });
    await assert.rejects(() => invoke({ reviewer: 'agent:worker' }), /person/u);
    await assert.rejects(() => invoke({ expectedContentHash: `sha256:${'0'.repeat(64)}` }), /stale/u);
    await assert.rejects(() => invoke({ apply: false }), /apply/u);
    await assert.rejects(() => invoke({ citations: ['../private'] }), /citation/u);
    await assert.rejects(() => invoke({ citations: ['https://example.com/evidence'] }), /citation/u);
    await assert.rejects(() => invoke({ citations: ['00-Inbox//Evidence/result.md'] }), /citation/u);
    await assert.rejects(() => invoke({ citations: ['00-Inbox/Evidence/result.md#token=SECRET'] }), /citation/u);
    await assert.rejects(() => invoke({ recordId: '../escape' }), /safe path segment/u);
    await assert.rejects(() => invoke({ slug: '../escape' }), /slug/u);
    await operation.handler(context(vault), { ...basePromotion, recordId, expectedContentHash: contentHash });
    await assert.rejects(() => invoke({ title: 'Changed title' }), /changed replay/u);
    await assert.rejects(() => invoke({ reviewer: 'person:other' }), /(?:changed replay|authenticated actor)/u);
    await assert.rejects(() => invoke({ citations: ['00-Inbox/Evidence/other.md'] }), /changed replay/u);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});
test('promotion rechecks the draft hash after acquiring the shared draft lock', async () => {
  const vault = fixture();
  try {
    const { recordId, contentHash } = await saveDraft(vault);
    const raceStore = new MutatingDraftReadStore(vault);
    const operation = makeProjectMemoryOps(vault, { store: raceStore }).find((item) => item.name === 'memory.project.knowledge.promote')!;
    await assert.rejects(
      () => operation.handler(context(vault), { ...basePromotion, recordId, expectedContentHash: contentHash }),
      /draft content hash is stale/u,
    );
    assert.equal(existsSync(join(vault, '10-Projects', 'alpha', 'knowledge', 'evidence-first-result.md')), false);
    const mutated = JSON.parse(readFileSync(join(vault, '10-Projects', 'alpha', 'agents', 'agent', 'research', 'records', 'draft-1.json'), 'utf8')) as { contentHash: string };
    assert.equal(mutated.contentHash, 'sha256:concurrent');
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});
test('promotion locks the resolved cross-actor draft before its CAS reread', async () => {
  const vault = fixture();
  try {
    const { recordId, contentHash } = await saveDraft(vault, 'draft-1', 'other-agent');
    const raceStore = new CrossActorDraftMutationStore(vault);
    const operation = makeProjectMemoryOps(vault, { store: raceStore }).find((item) => item.name === 'memory.project.knowledge.promote')!;
    await assert.rejects(
      () => operation.handler(context(vault), { ...basePromotion, recordId, expectedContentHash: contentHash }),
      /draft content hash is stale/u,
    );
    await assert.rejects(
      () => operation.handler(context(vault, 'curry', 'agent'), { ...basePromotion, recordId, expectedContentHash: contentHash }),
      /authenticated human/u,
    );
    assert.equal(existsSync(join(vault, '10-Projects', 'alpha', 'knowledge', 'evidence-first-result.md')), false);
    const mutated = JSON.parse(readFileSync(join(vault, '10-Projects', 'alpha', 'agents', 'other-agent', 'research', 'records', 'draft-1.json'), 'utf8')) as { contentHash: string };
    assert.equal(mutated.contentHash, 'sha256:cross-actor-concurrent');
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});


test('a destination/draft write failure rolls back both mutations and retains only bounded safe receipt data', async () => {
  const vault = fixture();
  try {
    const { recordId, contentHash } = await saveDraft(vault);
    const draftPath = join(vault, '10-Projects', 'alpha', 'agents', 'agent', 'research', 'records', 'draft-1.json');
    const before = readFileSync(draftPath, 'utf8');
    const failingStore = new FailDraftStore(vault);
    const operation = makeProjectMemoryOps(vault, { store: failingStore }).find((item) => item.name === 'memory.project.knowledge.promote')!;
    await assert.rejects(() => operation.handler(context(vault), { ...basePromotion, recordId, expectedContentHash: contentHash }), /simulated draft write failure/u);
    assert.equal(existsSync(join(vault, '10-Projects', 'alpha', 'knowledge', 'evidence-first-result.md')), false);
    assert.equal(readFileSync(draftPath, 'utf8'), before);
    assert.equal(JSON.stringify(failingStore.writes).includes(vault), false);
    assert.equal(JSON.stringify(failingStore.writes).includes('C:\\'), false);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('promotion restores draft bytes when a mutating draft write throws', async () => {
  const vault = fixture();
  try {
    const { recordId, contentHash } = await saveDraft(vault);
    const draftPath = join(vault, '10-Projects', 'alpha', 'agents', 'agent', 'research', 'records', 'draft-1.json');
    const before = readFileSync(draftPath, 'utf8');
    const failingStore = new MutatingFailDraftStore(vault);
    const operation = makeProjectMemoryOps(vault, { store: failingStore }).find((item) => item.name === 'memory.project.knowledge.promote')!;
    await assert.rejects(
      () => operation.handler(context(vault), { ...basePromotion, recordId, expectedContentHash: contentHash }),
      /simulated mutating draft write failure/u,
    );
    assert.equal(existsSync(join(vault, '10-Projects', 'alpha', 'knowledge', 'evidence-first-result.md')), false);
    assert.equal(readFileSync(draftPath, 'utf8'), before);
    assert.equal(failingStore.mutationCount, 1);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('promotion receipts redact non-URI absolute paths in titles', async () => {
  for (const [title, expectedTitle, leaked] of [
    ['Result C:\\Users\\secret', 'Result [redacted-path]', 'Users\\\\secret'],
    ['Result C:/', 'Result [redacted-path]', 'C:/'],
    ['Result C:\\', 'Result [redacted-path]', 'C:\\\\'],
    ['Result /', 'Result [redacted-path]', 'Result /'],
    ['Result file:///', 'Result [redacted-path]', 'file:///'],
    ['Result //server/share/secret', 'Result [redacted-path]', '//server/share/secret'],
  ] as const) {
    const vault = fixture();
    try {
      const { recordId, contentHash } = await saveDraft(vault);
      const result = await promotionOperation(vault).handler(context(vault), {
        ...basePromotion,
        recordId,
        expectedContentHash: contentHash,
        title,
      }) as { receipt: { title: string } };
      const serializedDraft = readFileSync(join(vault, '10-Projects', 'alpha', 'agents', 'agent', 'research', 'records', 'draft-1.json'), 'utf8');
      const note = readFileSync(join(vault, '10-Projects', 'alpha', 'knowledge', 'evidence-first-result.md'), 'utf8');
      assert.equal(result.receipt.title, expectedTitle);
      assert.equal(serializedDraft.includes(leaked), false);
      assert.equal(note.includes(leaked), false);
    } finally {
      rmSync(vault, { recursive: true, force: true });
    }
  }
});

test('promotion receipts preserve HTTP and HTTPS URI titles', async () => {
  for (const title of [
    'Result https://example.com/article',
    'Result HTTP://example.com/article',
    'Result https://[::1]/article',
    'Result https://foo-/path',
  ]) {
    const vault = fixture();
    try {
      const { recordId, contentHash } = await saveDraft(vault);
      const result = await promotionOperation(vault).handler(context(vault), {
        ...basePromotion,
        recordId,
        expectedContentHash: contentHash,
        title,
      }) as { receipt: { title: string } };
      assert.equal(result.receipt.title, title);
    } finally {
      rmSync(vault, { recursive: true, force: true });
    }
  }
});
test('promotion rejects credential-bearing URI query and fragment values in titles', async () => {
  const vault = fixture();
  try {
    const { recordId, contentHash } = await saveDraft(vault);
    for (const title of [
      'Result https://example.com/a?api_key=super-secret-token',
      'Result https://example.com/callback?next=Bearer%20super-secret-token',
      'Result https://example.com/callback#access_token=super-secret-token',
      'Result https://example.com/callback#state=eyJabcdefgh.ijklmnop.qrstuvwx',
      'Result https://example.com/callback#state=Bearer%2520abc123',
      'Result https://example.com/callback#state=token%253Dsecret',
      'Result https://example.com/callback#state=eyJabcdefgh%252Eijklmnop%252Eqrstuvwx',
      'Result https://example.com/callback?state=hello%25252520world',
    ]) {
      await assert.rejects(
        () => promotionOperation(vault).handler(context(vault), {
          ...basePromotion,
          recordId,
          expectedContentHash: contentHash,
          title,
        }),
        /credential-bearing URLs|too deeply nested|malformed URI/u,
      );
    }
    assert.equal(existsSync(join(vault, '10-Projects', 'alpha', 'knowledge', 'evidence-first-result.md')), false);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});


test('promotion rejects NUL and control characters in titles before URI redaction', async () => {
  const vault = fixture();
  try {
    const { recordId, contentHash } = await saveDraft(vault);
    const operation = promotionOperation(vault);
    for (const title of ['Result \0PROMOTION_URI_99\0', 'Result \u0001']) {
      await assert.rejects(
        () => operation.handler(context(vault), { ...basePromotion, recordId, expectedContentHash: contentHash, title }),
        /control characters/u,
      );
    }
    assert.equal(existsSync(join(vault, '10-Projects', 'alpha', 'knowledge', 'evidence-first-result.md')), false);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('fallback promotion writes reject a symlinked project destination outside the vault', async () => {
  const vault = fixture();
  const outside = mkdtempSync(join(tmpdir(), 'llmwiki-project-knowledge-outside-'));
  try {
    const { recordId, contentHash } = await saveDraft(vault);
    const knowledgePath = join(vault, '10-Projects', 'alpha', 'knowledge');
    symlinkSync(outside, knowledgePath, 'junction');
    await assert.rejects(
      () => promotionOperation(vault).handler(context(vault), { ...basePromotion, recordId, expectedContentHash: contentHash }),
      /path escapes vault/u,
    );
    assert.equal(existsSync(join(outside, 'evidence-first-result.md')), false);
    const draft = JSON.parse(readFileSync(join(vault, '10-Projects', 'alpha', 'agents', 'agent', 'research', 'records', 'draft-1.json'), 'utf8')) as { reviewStatus: string };
    assert.equal(draft.reviewStatus, 'reviewed');
  } finally {
    rmSync(vault, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

function fixture(): string {
  const vault = mkdtempSync(join(tmpdir(), 'llmwiki-project-knowledge-'));
  mkdirSync(join(vault, 'Projects'), { recursive: true });
  mkdirSync(join(vault, '00-Inbox', 'Evidence'), { recursive: true });
  writeFileSync(join(vault, '00-Inbox', 'Evidence', 'result.md'), '# Evidence\nThe local path is deterministic.\n', 'utf8');
  writeFileSync(join(vault, 'Projects', 'alpha.md'), '---\ntype: project\nentity: project/alpha\nstatus: active\n---\n', 'utf8');
  return vault;
}

async function saveDraft(vault: string, recordId = 'draft-1', actor = 'agent'): Promise<{ recordId: string; contentHash: string }> {
  const operation = makeProjectMemoryOps(vault).find((item) => item.name === 'memory.research.record.save')!;
  const result = await operation.handler(context(vault, actor), {
    project: 'project/alpha',
    recordId,
    question: 'What did the evidence establish?',
    observations: ['The local path is deterministic.'],
    decisions: ['Promote only after human review.'],
    sources: [
      'source:src-source',
      'source-path:Notes/source.md',
      'ingest:run-1',
      'evidence:00-Inbox/Evidence/result.md',
      'query-fingerprint:sha256:query',
      'verification-fingerprint:sha256:verification',
      'decision-path:10-Projects/alpha/decision.md',
      'work-item-id:project/alpha/issue/implement',
      'work-run-id:work-run/run-1',
    ],
    reviewStatus: 'reviewed',
  });
  if (!result || typeof result !== 'object' || Array.isArray(result) || !('record' in result)) throw new Error('draft save returned no record');
  const saved = result.record;
  if (!saved || typeof saved !== 'object' || Array.isArray(saved) || !('contentHash' in saved) || typeof saved.contentHash !== 'string') {
    throw new Error('draft save returned no content hash');
  }
  return { recordId, contentHash: saved.contentHash };
}

function promotionOperation(vault: string) {
  return makeProjectMemoryOps(vault).find((item) => item.name === 'memory.project.knowledge.promote')!;
}

function context(vaultPath: string, actor = 'curry', role: 'human' | 'agent' = 'human'): OperationContext {
  return {
    vault: { execute: async () => ({}) },
    adapters: null,
    config: { vault_path: vaultPath, collaboration: { actor, role } },
    logger: { info() {}, warn() {}, error() {} },
    dryRun: false,
  };
}

class FailDraftStore extends FileVaultStore {
  readonly writes: string[] = [];

  override writeText(path: string, content: string, options?: { lock?: boolean }): void {
    this.writes.push(path);
    if (path.endsWith('/research/records/draft-1.json')) throw new Error('simulated draft write failure');
    super.writeText(path, content, options);
  }
}
class MutatingFailDraftStore extends FileVaultStore {
  mutationCount = 0;

  override writeText(path: string, content: string, options?: { lock?: boolean }): void {
    if (path.endsWith('/research/records/draft-1.json') && options?.lock === false && this.mutationCount === 0) {
      this.mutationCount += 1;
      super.writeText(path, content, options);
      throw new Error('simulated mutating draft write failure');
    }
    super.writeText(path, content, options);
  }
}
class MutatingDraftReadStore extends FileVaultStore {
  private mutated = false;

  override readText(path: string): string | null {
    const content = super.readText(path);
    if (!this.mutated && content !== null && path.endsWith('/research/records/draft-1.json')) {
      this.mutated = true;
      const draft = JSON.parse(content) as Record<string, unknown>;
      draft.contentHash = 'sha256:concurrent';
      writeFileSync(this.resolvePath(path), `${JSON.stringify(draft, null, 2)}\n`, 'utf8');
    }
    return content;
  }
}
class CrossActorDraftMutationStore extends FileVaultStore {
  private mutated = false;

  override readText(path: string): string | null {
    const content = super.readText(path);
    const lockPath = `${this.resolvePath(path)}.lock`;
    if (!this.mutated && content !== null && path.endsWith('/research/records/draft-1.json') && existsSync(lockPath)) {
      this.mutated = true;
      const draft = JSON.parse(content) as Record<string, unknown>;
      draft.contentHash = 'sha256:cross-actor-concurrent';
      writeFileSync(this.resolvePath(path), `${JSON.stringify(draft, null, 2)}\n`, 'utf8');
    }
    return content;
  }
}
