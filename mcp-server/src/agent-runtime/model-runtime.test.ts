import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  AgentModelRuntime,
  InMemoryModelReceiptStore,
  ModelRuntimeValidationError,
  type ModelInvocationRequest,
} from "./model-runtime.js";

const localLock = {
  provider: "ollama" as const,
  model: "qwen3:8b",
  baseUrl: "http://127.0.0.1:11434/v1",
  mode: "local" as const,
  policyFingerprint: "sha256:policy",
};

function request(overrides: Partial<ModelInvocationRequest> = {}): ModelInvocationRequest {
  return {
    invocationId: "learning/chat-1",
    idempotencyKey: "learning.chat:attempt-1",
    modelLock: localLock,
    messages: [{ role: "user", content: "Explain this note." }],
    ...overrides,
  };
}

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("AgentModelRuntime", () => {
  test("posts an OpenAI-compatible request and records usage", async () => {
    let endpoint = "";
    let body: Record<string, unknown> | undefined;
    const runtime = new AgentModelRuntime({
      fetchImpl: async (input, init) => {
        endpoint = String(input);
        body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return response({
          choices: [{ message: { role: "assistant", content: "A concise answer." } }],
          usage: { prompt_tokens: 12, completion_tokens: 5 },
        });
      },
      now: () => new Date("2026-09-03T22:00:00.000Z"),
    });

    const result = await runtime.invoke(request({ maxOutputTokens: 64, temperature: 0.2 }));

    assert.equal(endpoint, "http://127.0.0.1:11434/v1/chat/completions");
    assert.deepEqual(body, {
      model: "qwen3:8b",
      messages: [{ role: "user", content: "Explain this note." }],
      max_tokens: 64,
      temperature: 0.2,
    });
    assert.equal(result.outputText, "A concise answer.");
    assert.equal(result.receipt.status, "succeeded");
    assert.deepEqual(result.receipt.usage, {
      inputTokens: 12,
      outputTokens: 5,
      providerReportedCost: null,
      currency: null,
    });
    assert.match(result.receipt.requestFingerprint, /^sha256:/);
    assert.match(result.receipt.responseFingerprint ?? "", /^sha256:/);
  });

  test("parses streamed deltas and final usage", async () => {
    const runtime = new AgentModelRuntime({
      fetchImpl: async () => new Response([
        'data: {"choices":[{"delta":{"content":"first "}}]}',
        'data: {"choices":[{"delta":{"content":"second"}}]}',
        'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}',
        "data: [DONE]",
        "",
      ].join("\n"), { status: 200 }),
    });

    const result = await runtime.invoke(request({
      idempotencyKey: "learning.chat:stream-1",
      stream: true,
    }));

    assert.equal(result.outputText, "first second");
    assert.equal(result.receipt.status, "succeeded");
    assert.equal(result.receipt.usage.inputTokens, 3);
    assert.equal(result.receipt.usage.outputTokens, 2);
  });

  test("resolves a cloud Secret Reference without persisting the secret", async () => {
    const secret = "super-secret-token";
    let resolvedReference: unknown;
    let authorization = "";
    const runtime = new AgentModelRuntime({
      secretResolver: (reference) => {
        resolvedReference = reference;
        return secret;
      },
      fetchImpl: async (_input, init) => {
        authorization = new Headers(init?.headers).get("authorization") ?? "";
        return response({ choices: [{ message: { content: "cloud answer" } }] });
      },
    });

    const result = await runtime.invoke(request({
      idempotencyKey: "learning.chat:cloud-1",
      modelLock: {
        provider: "openai-compatible",
        model: "gpt-test",
        baseUrl: "https://provider.example/v1",
        mode: "cloud",
        policyFingerprint: "sha256:policy",
        credentialRef: { provider: "environment", locator: "OPENAI_API_KEY" },
      },
    }));

    assert.deepEqual(resolvedReference, { provider: "environment", locator: "OPENAI_API_KEY" });
    assert.equal(authorization, "Bearer " + secret);
    assert.equal(result.outputText, "cloud answer");
    assert.equal(JSON.stringify(result.receipt).includes(secret), false);
  });

  test("returns an explicit missing-credential receipt", async () => {
    let fetchCalls = 0;
    const runtime = new AgentModelRuntime({
      fetchImpl: async () => {
        fetchCalls += 1;
        return response({ choices: [] });
      },
    });

    const result = await runtime.invoke(request({
      idempotencyKey: "learning.chat:missing-credential",
      modelLock: {
        provider: "openai-compatible",
        model: "gpt-test",
        baseUrl: "https://provider.example/v1",
        mode: "cloud",
        policyFingerprint: "sha256:policy",
        credentialRef: { provider: "environment", locator: "OPENAI_API_KEY" },
      },
    }));

    assert.equal(fetchCalls, 0);
    assert.equal(result.receipt.status, "failed");
    assert.equal(result.receipt.error?.code, "MISSING_CREDENTIAL");
  });

  test("does not expose provider error bodies and classifies HTTP failures", async () => {
    const secretLeak = "provider-body-secret";
    const runtime = new AgentModelRuntime({
      fetchImpl: async () => new Response(secretLeak, { status: 429 }),
    });

    const result = await runtime.invoke(request({ idempotencyKey: "learning.chat:http-429" }));

    assert.equal(result.receipt.status, "failed");
    assert.equal(result.receipt.error?.code, "PROVIDER_HTTP_ERROR");
    assert.equal(result.receipt.error?.transient, true);
    assert.equal(JSON.stringify(result.receipt).includes(secretLeak), false);
  });

  test("classifies malformed provider output as a failed receipt", async () => {
    const runtime = new AgentModelRuntime({
      fetchImpl: async () => new Response("not-json", { status: 200 }),
    });

    const result = await runtime.invoke(request({ idempotencyKey: "learning.chat:invalid-response" }));

    assert.equal(result.receipt.status, "failed");
    assert.equal(result.receipt.error?.code, "PROVIDER_RESPONSE_INVALID");
  });

  test("records unknown transport failures, timeout, and cancellation distinctly", async () => {
    const unknown = new AgentModelRuntime({
      fetchImpl: async () => { throw new Error("socket closed"); },
    });
    const unknownResult = await unknown.invoke(request({ idempotencyKey: "learning.chat:unknown" }));
    assert.equal(unknownResult.receipt.status, "unknown");
    assert.equal(unknownResult.receipt.error?.code, "PROVIDER_OUTCOME_UNKNOWN");

    const timeout = new AgentModelRuntime({
      defaultTimeoutMs: 10,
      fetchImpl: async (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    });
    const timeoutResult = await timeout.invoke(request({ idempotencyKey: "learning.chat:timeout" }));
    assert.equal(timeoutResult.receipt.status, "timed_out");
    assert.equal(timeoutResult.receipt.error?.code, "TIMED_OUT");

    const controller = new AbortController();
    const canceled = new AgentModelRuntime({
      fetchImpl: async (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    });
    const pending = canceled.invoke(request({ idempotencyKey: "learning.chat:canceled", signal: controller.signal }));
    controller.abort();
    const canceledResult = await pending;
    assert.equal(canceledResult.receipt.status, "canceled");
    assert.equal(canceledResult.receipt.error?.code, "CANCELED");
  });

  test("deduplicates concurrent and completed idempotent invocations", async () => {
    let fetchCalls = 0;
    const store = new InMemoryModelReceiptStore();
    const runtime = new AgentModelRuntime({
      receiptStore: store,
      fetchImpl: async () => {
        fetchCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return response({ choices: [{ message: { content: "once" } }] });
      },
    });

    const first = runtime.invoke(request({ idempotencyKey: "learning.chat:dedupe" }));
    const second = runtime.invoke(request({ idempotencyKey: "learning.chat:dedupe" }));
    const [one, two] = await Promise.all([first, second]);
    const replay = await runtime.invoke(request({ idempotencyKey: "learning.chat:dedupe" }));

    assert.equal(fetchCalls, 1);
    assert.equal(one.receipt.status, "succeeded");
    assert.equal(two.receipt.invocationId, one.receipt.invocationId);
    assert.equal(replay.receipt.requestFingerprint, one.receipt.requestFingerprint);
  });

  test("retries transient provider responses within the configured bound", async () => {
    let fetchCalls = 0;
    const runtime = new AgentModelRuntime({
      maxRetries: 1,
      retryDelayMs: 0,
      fetchImpl: async () => {
        fetchCalls += 1;
        return fetchCalls === 1
          ? response({ error: "temporary" }, 503)
          : response({ choices: [{ message: { content: "recovered" } }] });
      },
    });

    const result = await runtime.invoke(request({ idempotencyKey: "learning.chat:retry" }));

    assert.equal(fetchCalls, 2);
    assert.equal(result.outputText, "recovered");
    assert.equal(result.receipt.status, "succeeded");
    assert.equal(result.receipt.attempts, 2);
  });

  test("emits one idempotent Usage Event linked to the receipt", async () => {
    const events = new Map<string, { eventId: string; provenance: string[] }>();
    const runtime = new AgentModelRuntime({
      usageContext: {
        project: "project/alpha",
        operation: "learning.chat",
        agent: "agent-profile/codex",
        thread: "thread/one",
      },
      usageRecorder: (event) => {
        events.set(event.idempotencyKey, { eventId: event.eventId, provenance: event.provenance });
      },
      fetchImpl: async () => response({
        choices: [{ message: { content: "audited" } }],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      }),
    });

    const first = await runtime.invoke(request({ idempotencyKey: "learning.chat:usage" }));
    await runtime.invoke(request({ idempotencyKey: "learning.chat:usage" }));
    const event = events.get("model:learning.chat:usage");

    assert.equal(events.size, 1);
    assert.ok(event);
    assert.match(event.eventId, /^usage\//);
    assert.deepEqual(event.provenance, [
      "invocation:learning/chat-1",
      "provider-call:learning.chat:usage",
    ]);
    assert.equal(first.receipt.attempts, 1);
  });

  test("rejects malformed invocation input before calling the provider", async () => {
    let fetchCalls = 0;
    const runtime = new AgentModelRuntime({
      fetchImpl: async () => {
        fetchCalls += 1;
        return response({ choices: [] });
      },
    });

    await assert.rejects(
      runtime.invoke(request({ idempotencyKey: "bad key" })),
      (error: unknown) => error instanceof ModelRuntimeValidationError && error.code === "INVALID_REQUEST",
    );
    assert.equal(fetchCalls, 0);
  });
});
