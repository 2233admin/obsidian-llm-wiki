import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ModelInvocationRequest } from "../agent-runtime/model-runtime.js";
import {
  InMemoryLearningWorkflowReceiptStore,
  JsonFileLearningWorkflowReceiptStore,
  LearningReceiptError,
  LearningService,
  assertOpenAICompatibleLearningModelLock,
  stableDigest,
  type LearningServiceDependencies,
  type LearningWorkflowStep,
} from "./contracts.js";

function dependencies(): LearningServiceDependencies {
  return {
    context: { compile: async () => ({ envelope: {}, contextFingerprint: "sha256:" + "1".repeat(64), receipt: { type: "context", id: "context/1" } }) },
    query: { answer: async () => ({ answer: "", citations: [], receipt: { type: "evidence", id: "evidence/1" } }) },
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

test("canonical fingerprints treat absent and undefined fields identically", () => {
  assert.equal(stableDigest({ request: "x" }), stableDigest({ request: "x", optional: undefined }));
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
