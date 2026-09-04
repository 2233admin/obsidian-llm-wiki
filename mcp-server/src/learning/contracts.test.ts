import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ModelInvocationRequest, ModelInvocationResult } from "../agent-runtime/model-runtime.js";
import {
  InMemoryLearningWorkflowReceiptStore,
  JsonFileLearningWorkflowReceiptStore,
  LearningReceiptError,
  LearningService,
  assertOpenAICompatibleLearningModelLock,
  stableDigest,
  type LearningEvidenceSnapshot,
  validateEvidenceSnapshot,
  type LearningPrimaryTurnInput,
  type LearningReceiptReference,
  type LearningServiceDependencies,
  type LearningWorkflowStep,
} from "./contracts.js";

const CONTEXT_FINGERPRINT = "sha256:" + "1".repeat(64);

function queryFixture() {
  const source = {
    receiptId: "source-receipt/1",
    sourceId: "source/1",
    sourceFingerprint: stableDigest({ sourceId: "source/1", version: 1 }),
    anchors: [{ locator: "L1-L4", anchor: "anchor/1" }],
  };
  const citation = { citationId: "citation/1", sourceReceiptId: source.receiptId, locator: "L1-L4", quote: "A cited fact." };
  const queryMaterial = {
    receiptId: "query-receipt/1",
    requestFingerprint: stableDigest({ query: "teach me", contextFingerprint: CONTEXT_FINGERPRINT }),
    sourceReceiptIds: [source.receiptId],
    citationIds: [citation.citationId],
  };
  return {
    answer: "A cited answer.",
    sourceReceipts: [source],
    citations: [citation],
    receipt: { ...queryMaterial, fingerprint: stableDigest(queryMaterial) },
  };
}

function dependencies(): LearningServiceDependencies {
  return {
    context: { compile: async () => ({ envelope: {}, contextFingerprint: CONTEXT_FINGERPRINT, receipt: { type: "context", id: "context/1" } }) },
    query: { answer: async () => queryFixture() },
    agentDomain: { appendArtifactReference: async () => ({ threadRevision: 2, receipt: { type: "thread", id: "thread/1" } }) },
    usage: { record: async () => ({ receipt: { type: "usage", id: "usage/1" } }) },
    projectMemory: { read: async () => ({}) },
    drafts: { create: async () => ({ draft: { type: "writeback", id: "draft/1" } }) },
    model: { invoke: async (_request: ModelInvocationRequest) => { throw new Error("unused"); } },
  };
}

function step(status: LearningWorkflowStep["status"] = "pending"): LearningWorkflowStep {
  return { name: "context", status, receiptRefs: [] };
}

function startInput(request: unknown = { prompt: "teach me" }) {
  return {
    kind: "primary-turn" as const,
    idempotencyKey: "learning.turn:session-1:turn-1",
    request,
    initialSteps: [step()],
    now: "2026-09-04T00:00:00.000Z",
  };
}

test("LearningService prepares a typed source-bound evidence snapshot", async () => {
  const service = new LearningService(dependencies(), new InMemoryLearningWorkflowReceiptStore());
  const prepared = await service.prepareEvidence({
    context: {
      projectId: "project/learning",
      profileId: "agent/tester",
      profileRevision: 1,
      bindingId: "binding/learning/tester",
      bindingRevision: 1,
      threadId: "thread/main",
      memoryRevisionId: "memory-revision/1",
    },
    query: "teach me",
    snapshotId: "evidence/turn-1",
    capturedAt: "2026-09-04T00:00:00.000Z",
  });

  assert.equal(prepared.snapshot.contextFingerprint, CONTEXT_FINGERPRINT);
  assert.equal(prepared.snapshot.sourceReceipts[0]?.sourceId, "source/1");
  assert.equal(prepared.snapshot.citations[0]?.sourceReceiptId, "source-receipt/1");
  assert.equal(prepared.snapshot.queryReceipt.receiptId, "query-receipt/1");
});

test("evidence validation fails closed on stale context, foreign locators, and tampered digests", () => {
  const result = queryFixture();
  const base: Omit<LearningEvidenceSnapshot, "fingerprint"> = {
    snapshotId: "evidence/turn-1",
    contextFingerprint: CONTEXT_FINGERPRINT,
    sourceReceipts: result.sourceReceipts,
    queryReceipt: result.receipt,
    citations: result.citations,
    capturedAt: "2026-09-04T00:00:00.000Z",
  };
  const valid = { ...base, fingerprint: stableDigest(base) };
  assert.doesNotThrow(() => validateEvidenceSnapshot(valid, CONTEXT_FINGERPRINT));
  const foreignMaterial = { ...base, citations: [{ ...base.citations[0], locator: "L99-L100" }] };
  const foreign = { ...foreignMaterial, fingerprint: stableDigest(foreignMaterial) };
  assert.throws(() => validateEvidenceSnapshot(foreign, CONTEXT_FINGERPRINT), (error: unknown) => error instanceof LearningReceiptError && error.code === "CORRUPT");
  const staleMaterial = { ...base, contextFingerprint: "sha256:" + "2".repeat(64) };
  const stale = { ...staleMaterial, fingerprint: stableDigest(staleMaterial) };
  assert.throws(() => validateEvidenceSnapshot(stale, CONTEXT_FINGERPRINT), (error: unknown) => error instanceof LearningReceiptError && error.code === "CONFLICT");
  const tampered = { ...valid, fingerprint: "sha256:" + "0".repeat(64) };
  assert.throws(() => validateEvidenceSnapshot(tampered, CONTEXT_FINGERPRINT), (error: unknown) => error instanceof LearningReceiptError && error.code === "CORRUPT");
});

test("LearningService creates and replays a deterministic workflow receipt", async () => {
  const store = new InMemoryLearningWorkflowReceiptStore();
  const service = new LearningService(dependencies(), store);
  const first = await service.beginWorkflow(startInput());
  const replay = await service.beginWorkflow({ ...startInput(), now: "2026-09-04T00:01:00.000Z" });

  assert.equal(first.replayed, false);
  assert.equal(replay.replayed, true);
  assert.equal(replay.receipt.idempotencyKey, first.receipt.idempotencyKey);
  assert.equal(replay.receipt.requestFingerprint, first.receipt.requestFingerprint);
  assert.equal(replay.receipt.replay?.count, 1);
  assert.equal(replay.receipt.fingerprint, stableDigest({ ...replay.receipt, fingerprint: undefined }));
});

test("receipt replay rejects conflicting material", async () => {
  const store = new InMemoryLearningWorkflowReceiptStore();
  const service = new LearningService(dependencies(), store);
  await service.beginWorkflow(startInput());

  await assert.rejects(
    service.beginWorkflow(startInput({ prompt: "different" })),
    (error: unknown) => error instanceof LearningReceiptError && error.code === "CONFLICT",
  );
});

test("workflow updates enforce optimistic revision and persist recovery state", async () => {
  const root = await mkdtemp(join(tmpdir(), "llmwiki-learning-receipts-"));
  try {
    const service = new LearningService(dependencies(), new JsonFileLearningWorkflowReceiptStore(root));
    const first = await service.beginWorkflow(startInput());
    const updated = await service.updateWorkflow(first.receipt.idempotencyKey, 1, {
      status: "completed",
      steps: [step("completed")],
      recoveryCursor: "artifact/1",
    }, "2026-09-04T00:02:00.000Z");

    assert.equal(updated.revision, 2);
    assert.equal(updated.status, "completed");
    assert.equal(updated.recoveryCursor, "artifact/1");
    await assert.rejects(
      service.updateWorkflow(first.receipt.idempotencyKey, 1, { recoveryCursor: "stale" }),
      (error: unknown) => error instanceof LearningReceiptError && error.code === "CONFLICT",
    );

    const reloaded = new JsonFileLearningWorkflowReceiptStore(root);
    const persisted = await reloaded.read(first.receipt.idempotencyKey);
    assert.deepEqual(persisted, updated);
    assert.equal((await reloaded.list()).length, 1);
    const files = await readdir(root);
    const receiptFile = files.find((file) => file.endsWith(".json"));
    assert.ok(receiptFile);
    assert.match(await readFile(join(root, receiptFile), "utf8"), /"recoveryCursor": "artifact\/1"/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("completed workflow steps are not executed twice and failed steps resume", async () => {
  const service = new LearningService(dependencies(), new InMemoryLearningWorkflowReceiptStore());
  const first = await service.beginWorkflow(startInput());
  let executions = 0;
  const firstRun = await service.executeWorkflowStep(first.receipt.idempotencyKey, first.receipt.revision, "model", async () => {
    executions += 1;
    return { value: "answer", receiptRefs: [{ type: "model", id: "model/1" }] };
  });
  assert.deepEqual(firstRun.receipt.steps.find((item) => item.name === "model")?.receiptRefs, [{ type: "model", id: "model/1" }]);
  const replay = await service.executeWorkflowStep(first.receipt.idempotencyKey, firstRun.receipt.revision, "model", async () => {
    executions += 1;
    return { value: "unexpected", receiptRefs: [] };
  });
  assert.equal(firstRun.value, "answer");
  assert.equal(replay.replayed, true);
  assert.equal(executions, 1);

  const retryInput = { ...startInput(), idempotencyKey: "learning.turn:session-1:turn-2" };
  const retryStart = await service.beginWorkflow(retryInput);
  await assert.rejects(service.executeWorkflowStep(retryStart.receipt.idempotencyKey, retryStart.receipt.revision, "model", async () => {
    throw new Error("provider unavailable");
  }));
  const failed = await service.readWorkflow(retryStart.receipt.idempotencyKey);
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.steps.find((item) => item.name === "model")?.status, "failed");
  const recovered = await service.executeWorkflowStep(retryStart.receipt.idempotencyKey, failed?.revision ?? 0, "model", async () => ({
    value: "recovered", receiptRefs: [{ type: "model", id: "model/2" }], recoveryCursor: "model/2",
  }));
  assert.equal(recovered.value, "recovered");
  assert.equal(recovered.receipt.steps.find((item) => item.name === "model")?.status, "completed");
});

test("canonical fingerprints treat absent and undefined fields identically", () => {
  assert.equal(stableDigest({ request: "x" }), stableDigest({ request: "x", optional: undefined }));
});

test("learning runtime boundary accepts only OpenAI-compatible HTTP", () => {
  assert.doesNotThrow(() => assertOpenAICompatibleLearningModelLock({
    provider: "openai-compatible",
    model: "test-model",
    baseUrl: "https://example.test/v1",
    mode: "cloud",
    policyFingerprint: "policy/1",
  }));
  assert.throws(
    () => assertOpenAICompatibleLearningModelLock({
      provider: "ollama",
      model: "test-model",
      baseUrl: "http://localhost:11434/v1",
      mode: "local",
      policyFingerprint: "policy/1",
    }),
    (error: unknown) => error instanceof LearningReceiptError && error.code === "UNSUPPORTED_MODEL_PROVIDER",
  );
});

test("LearningService gates model invocation through the OpenAI-compatible boundary", async () => {
  const service = new LearningService(dependencies(), new InMemoryLearningWorkflowReceiptStore());
  await assert.rejects(
    service.invokeModel({
      invocationId: "learning/test/1",
      idempotencyKey: "learning.test:invocation-1",
      modelLock: {
        provider: "ollama",
        model: "test-model",
        baseUrl: "http://localhost:11434/v1",
        mode: "local",
        policyFingerprint: "policy/1",
      },
      messages: [{ role: "user", content: "test" }],
    }),
    (error: unknown) => error instanceof LearningReceiptError && error.code === "UNSUPPORTED_MODEL_PROVIDER",
  );
});
test("LearningService runs an evidence-bound primary turn and replays durable references", async () => {
  const order: string[] = [];
  let modelCalls = 0;
  let artifactCalls = 0;
  let threadCalls = 0;
  let usageCalls = 0;
  const base = dependencies();
  const service = new LearningService({
    ...base,
    context: { compile: async (request) => { order.push("context"); return base.context.compile(request); } },
    query: { answer: async (request) => { order.push("query"); return base.query.answer(request); } },
    model: { invoke: async (request: ModelInvocationRequest): Promise<ModelInvocationResult> => {
      order.push("model");
      modelCalls += 1;
      return {
        receipt: {
          schema: "llmwiki.model-receipt",
          schemaVersion: 1,
          invocationId: request.invocationId,
          idempotencyKey: request.idempotencyKey,
          status: "succeeded",
          provider: "openai-compatible",
          model: request.modelLock.model,
          requestFingerprint: stableDigest(request),
          responseFingerprint: stableDigest({ outputText: "answer" }),
          attempts: 1,
          usage: { inputTokens: null, outputTokens: null, providerReportedCost: null, currency: null },
          startedAt: "2026-09-04T00:00:00.000Z",
          finishedAt: "2026-09-04T00:00:01.000Z",
        },
        outputText: "answer",
      };
    }},
  }, new InMemoryLearningWorkflowReceiptStore());
  const input: LearningPrimaryTurnInput<{ artifact: string }> = {
    idempotencyKey: "learning.turn:session-1:turn-1",
    request: { sessionId: "session-1", turnId: "turn-1", userInput: "teach me" },
    context: {
      projectId: "project/learning",
      profileId: "profile/1",
      profileRevision: 1,
      bindingId: "binding/1",
      bindingRevision: 1,
      threadId: "thread/1",
      memoryRevisionId: "memory/1",
    },
    query: "teach me",
    snapshotId: "evidence/session-1/turn-1",
    capturedAt: "2026-09-04T00:00:00.000Z",
    modelRequest: () => ({
      invocationId: "learning/turn/session-1/turn-1",
      idempotencyKey: "learning.turn:session-1:turn-1",
      modelLock: { provider: "openai-compatible", model: "test-model", baseUrl: "https://example.test/v1", mode: "cloud", policyFingerprint: "sha256:" + "2".repeat(64) },
      messages: [{ role: "user", content: "teach me" }],
    } as ModelInvocationRequest),
    persistArtifact: async () => { artifactCalls += 1; order.push("artifact"); return { value: { artifact: "artifact/1" }, receiptRefs: [{ type: "artifact", id: "artifact/1" }] }; },
    recoverArtifact: async (reference: LearningReceiptReference) => ({ artifact: reference.id }),
    appendThread: async () => { threadCalls += 1; order.push("thread"); return { receiptRefs: [{ type: "thread", id: "thread-ref/1" }] }; },
    recordUsage: async () => { usageCalls += 1; order.push("usage"); return { receiptRefs: [{ type: "usage", id: "usage/1" }] }; },
  };
  const first = await service.runPrimaryTurn(input);
  assert.equal(first.status, "succeeded");
  assert.equal(first.replayed, false);
  assert.deepEqual(order, ["context", "query", "model", "artifact", "thread", "usage"]);
  assert.equal(modelCalls, 1);
  assert.equal(artifactCalls, 1);
  assert.equal(threadCalls, 1);
  assert.equal(usageCalls, 1);

  const replay = await service.runPrimaryTurn(input);
  assert.equal(replay.status, "succeeded");
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.artifact, { artifact: "artifact/1" });
  assert.deepEqual(replay.threadReferences, first.threadReferences);
  assert.deepEqual(replay.usageReferences, first.usageReferences);
  assert.equal(modelCalls, 1);
  assert.equal(artifactCalls, 1);
  assert.equal(threadCalls, 1);
  assert.equal(usageCalls, 1);
  await assert.rejects(service.runPrimaryTurn({ ...input, request: { ...input.request, userInput: "conflict" } }), LearningReceiptError);
});

test("LearningService fails closed before model invocation when evidence is unverifiable", async () => {
  let modelCalls = 0;
  const base = dependencies();
  const invalid = queryFixture();
  const service = new LearningService({
    ...base,
    query: { answer: async () => ({ ...invalid, citations: [{ ...invalid.citations[0], locator: "FOREIGN" }] }) },
    model: { invoke: async () => { modelCalls += 1; throw new Error("model must not run"); } },
  }, new InMemoryLearningWorkflowReceiptStore());
  const result = await service.runPrimaryTurn({
    idempotencyKey: "learning.turn:session-2:turn-1",
    request: { sessionId: "session-2", turnId: "turn-1" },
    context: { projectId: "project/learning", profileId: "profile/1", profileRevision: 1, bindingId: "binding/1", bindingRevision: 1, threadId: "thread/1", memoryRevisionId: "memory/1" },
    query: "teach me",
    snapshotId: "evidence/session-2/turn-1",
    capturedAt: "2026-09-04T00:00:00.000Z",
    modelRequest: () => ({}) as ModelInvocationRequest,
    persistArtifact: async () => ({ value: {}, receiptRefs: [] }),
    appendThread: async () => ({ receiptRefs: [] }),
    recordUsage: async () => ({ receiptRefs: [] }),
  } as LearningPrimaryTurnInput);
  assert.equal(result.status, "unverifiable");
  assert.equal(modelCalls, 0);
  assert.equal(result.workflow.status, "failed");
});
