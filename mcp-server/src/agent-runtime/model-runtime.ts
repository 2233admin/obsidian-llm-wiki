import { createHash } from "node:crypto";
import type { SecretReference } from "../../../packages/settings-platform/dist/src/index.js";
import { createUsageEvent, known, unknown as unknownFact, type UsageEvent } from "../usage/contracts.js";

export const MODEL_RUNTIME_SCHEMA = "llmwiki.model-receipt" as const;
export const MODEL_RUNTIME_SCHEMA_VERSION = 1 as const;

export type ModelProvider =
  | "openai-compatible"
  | "openai"
  | "ollama"
  | "qwen"
  | "doubao"
  | "minimax";

export type ModelInvocationStatus =
  | "succeeded"
  | "failed"
  | "canceled"
  | "timed_out"
  | "unknown";

export type ModelMessageRole = "system" | "user" | "assistant";

export interface ModelMessage {
  role: ModelMessageRole;
  content: string;
}

export interface ModelLock {
  provider: ModelProvider;
  model: string;
  baseUrl: string;
  mode: "local" | "cloud";
  credentialRef?: SecretReference;
  contextWindow?: number;
  tokenizer?: string;
  policyFingerprint: string;
}

export interface ModelInvocationRequest {
  invocationId: string;
  idempotencyKey: string;
  modelLock: ModelLock;
  messages: readonly ModelMessage[];
  maxOutputTokens?: number;
  temperature?: number;
  stream?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ModelUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  providerReportedCost: number | null;
  currency: string | null;
}

export interface ModelReceiptError {
  code:
    | "INVALID_REQUEST"
    | "UNSUPPORTED_PROVIDER"
    | "MISSING_CREDENTIAL"
    | "PROVIDER_HTTP_ERROR"
    | "PROVIDER_RESPONSE_INVALID"
    | "PROVIDER_OUTCOME_UNKNOWN"
    | "CANCELED"
    | "TIMED_OUT";
  message: string;
  transient: boolean;
}

export interface ModelReceipt {
  schema: typeof MODEL_RUNTIME_SCHEMA;
  schemaVersion: typeof MODEL_RUNTIME_SCHEMA_VERSION;
  invocationId: string;
  idempotencyKey: string;
  status: ModelInvocationStatus;
  provider: ModelProvider;
  model: string;
  requestFingerprint: string;
  responseFingerprint?: string;
  attempts: number;
  usage: ModelUsage;
  startedAt: string;
  finishedAt: string;
  error?: ModelReceiptError;
}

export interface ModelInvocationResult {
  receipt: ModelReceipt;
  outputText?: string;
}

export interface ModelUsageContext {
  project: string;
  operation: string;
  agent?: string;
  thread?: string;
  workRun?: string;
  device?: string;
}

export type ModelUsageRecorder = (event: UsageEvent) => Promise<void> | void;

export interface ModelReceiptStore {
  get(idempotencyKey: string): Promise<ModelReceipt | undefined>;
  put(receipt: ModelReceipt): Promise<void>;
}

export class InMemoryModelReceiptStore implements ModelReceiptStore {
  private readonly receipts = new Map<string, ModelReceipt>();

  async get(idempotencyKey: string): Promise<ModelReceipt | undefined> {
    return this.receipts.get(idempotencyKey);
  }

  async put(receipt: ModelReceipt): Promise<void> {
    const existing = this.receipts.get(receipt.idempotencyKey);
    if (existing && JSON.stringify(existing) !== JSON.stringify(receipt)) {
      throw new Error("Model receipt idempotency conflict");
    }
    this.receipts.set(receipt.idempotencyKey, receipt);
  }
}

export interface ModelRuntimeOptions {
  fetchImpl?: typeof globalThis.fetch;
  receiptStore?: ModelReceiptStore;
  secretResolver?: (reference: SecretReference) => Promise<string | undefined> | string | undefined;
  usageRecorder?: ModelUsageRecorder;
  usageContext?: ModelUsageContext;
  now?: () => Date;
  defaultTimeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

export class ModelRuntimeValidationError extends Error {
  readonly code = "INVALID_REQUEST" as const;

  constructor(message: string) {
    super(message);
    this.name = "ModelRuntimeValidationError";
  }
}

class ModelProviderResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelProviderResponseError";
  }
}

class ModelCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelCredentialError";
  }
}

class ModelTransportError extends Error {
  readonly attempts: number;

  constructor(attempts: number) {
    super("Model provider transport failed after " + attempts + " attempt(s)");
    this.name = "ModelTransportError";
    this.attempts = attempts;
  }
}

const OPENAI_COMPATIBLE_PROVIDERS: Record<ModelProvider, true> = {
  "openai-compatible": true,
  openai: true,
  ollama: true,
  qwen: true,
  doubao: true,
  minimax: true,
};

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_RETRY_DELAY_MS = 50;
const MAX_RETRIES = 3;
const MAX_RETRY_DELAY_MS = 5_000;
const MAX_MESSAGES = 256;
const MAX_MESSAGE_CHARS = 200_000;
const MAX_OUTPUT_TOKENS = 32_768;
const IDEMPOTENCY_KEY = /^[a-z][a-z0-9.-]*:[A-Za-z0-9][A-Za-z0-9._:@/-]{0,190}$/;
const INVOCATION_ID = /^[A-Za-z][A-Za-z0-9._:/-]{0,159}$/;
export class AgentModelRuntime {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly receiptStore: ModelReceiptStore;
  private readonly secretResolver?: ModelRuntimeOptions["secretResolver"];
  private readonly usageRecorder?: ModelUsageRecorder;
  private readonly usageContext?: ModelUsageContext;
  private readonly now: () => Date;
  private readonly defaultTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly inFlight = new Map<string, Promise<ModelInvocationResult>>();

  constructor(options: ModelRuntimeOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.receiptStore = options.receiptStore ?? new InMemoryModelReceiptStore();
    this.secretResolver = options.secretResolver;
    this.usageRecorder = options.usageRecorder;
    this.usageContext = options.usageContext;
    if ((options.usageRecorder === undefined) !== (options.usageContext === undefined)) {
      throw new ModelRuntimeValidationError("usageRecorder and usageContext must be configured together");
    }
    this.now = options.now ?? (() => new Date());
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? 0;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    if (!Number.isInteger(this.defaultTimeoutMs) || this.defaultTimeoutMs < 1 || this.defaultTimeoutMs > MAX_TIMEOUT_MS) {
      throw new ModelRuntimeValidationError("defaultTimeoutMs must be an integer between 1 and " + MAX_TIMEOUT_MS);
    }
    if (!Number.isInteger(this.maxRetries) || this.maxRetries < 0 || this.maxRetries > MAX_RETRIES) {
      throw new ModelRuntimeValidationError("maxRetries must be an integer between 0 and " + MAX_RETRIES);
    }
    if (!Number.isInteger(this.retryDelayMs) || this.retryDelayMs < 0 || this.retryDelayMs > MAX_RETRY_DELAY_MS) {
      throw new ModelRuntimeValidationError("retryDelayMs must be an integer between 0 and " + MAX_RETRY_DELAY_MS);
    }
  }

  async invoke(request: ModelInvocationRequest): Promise<ModelInvocationResult> {
    validateRequest(request);
    const existing = await this.receiptStore.get(request.idempotencyKey);
    if (existing) {
      await this.recordUsage(existing);
      return { receipt: existing };
    }

    const running = this.inFlight.get(request.idempotencyKey);
    if (running) return running;

    const execution = this.execute(request);
    this.inFlight.set(request.idempotencyKey, execution);
    try {
      const result = await execution;
      await this.recordUsage(result.receipt);
      return result;
    } finally {
      this.inFlight.delete(request.idempotencyKey);
    }
  }

  private async recordUsage(receipt: ModelReceipt): Promise<void> {
    if (!this.usageRecorder || !this.usageContext) return;
    await this.usageRecorder(createModelUsageEvent(receipt, this.usageContext));
  }

  private async execute(request: ModelInvocationRequest): Promise<ModelInvocationResult> {
    const started = this.now();
    const requestFingerprint = digest({
      invocationId: request.invocationId,
      idempotencyKey: request.idempotencyKey,
      modelLock: request.modelLock,
      messages: request.messages,
      maxOutputTokens: request.maxOutputTokens ?? null,
      temperature: request.temperature ?? null,
      stream: request.stream === true,
    });
    const endpoint = chatCompletionsEndpoint(request.modelLock.baseUrl);
    const controller = new AbortController();
    let timedOut = false;
    let canceled = request.signal?.aborted === true;
    let attempts = 0;
    const onAbort = () => {
      canceled = true;
      controller.abort();
    };
    if (request.signal) {
      if (request.signal.aborted) onAbort();
      else request.signal.addEventListener("abort", onAbort, { once: true });
    }
    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const secret = await resolveSecret(request.modelLock, this.secretResolver);
      if (controller.signal.aborted) throw new Error("provider request aborted");
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: request.stream === true ? "text/event-stream" : "application/json",
      };
      if (secret) headers.authorization = "Bearer " + secret;
      const fetched = await fetchWithRetry(this.fetchImpl, endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: request.modelLock.model,
          messages: request.messages,
          ...(request.maxOutputTokens === undefined ? {} : { max_tokens: request.maxOutputTokens }),
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          ...(request.stream === true ? { stream: true } : {}),
        }),
        signal: controller.signal,
      }, this.maxRetries, this.retryDelayMs);
      attempts = fetched.attempts;
      const response = fetched.response;
      if (!response.ok) {
        const receipt = await this.finish(request, started, requestFingerprint, {
          status: "failed",
          attempts,
          error: {
            code: "PROVIDER_HTTP_ERROR",
            message: "Model provider returned HTTP " + response.status,
            transient: response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500,
          },
        });
        return { receipt };
      }

      const body = await response.text();
      const parsed = request.stream === true
        ? parseStreamingResponse(body)
        : parseJsonResponse(body);
      const receipt = await this.finish(request, started, requestFingerprint, {
        status: "succeeded",
        attempts,
        responseFingerprint: digest(body),
        usage: parsed.usage,
      });
      return { receipt, outputText: parsed.outputText };
    } catch (error) {
      const errorInfo = canceled
        ? { status: "canceled" as const, error: { code: "CANCELED" as const, message: "Model invocation was canceled", transient: false } }
        : timedOut
          ? { status: "timed_out" as const, error: { code: "TIMED_OUT" as const, message: "Model invocation timed out", transient: true } }
          : error instanceof ModelCredentialError
            ? { status: "failed" as const, error: { code: "MISSING_CREDENTIAL" as const, message: error.message, transient: false } }
            : error instanceof ModelProviderResponseError
              ? { status: "failed" as const, error: { code: "PROVIDER_RESPONSE_INVALID" as const, message: error.message, transient: false } }
              : { status: "unknown" as const, error: { code: "PROVIDER_OUTCOME_UNKNOWN" as const, message: "Model provider outcome is unknown after a transport failure", transient: true } };
      const attemptCount = error instanceof ModelTransportError ? error.attempts : Math.max(1, attempts);
      return { receipt: await this.finish(request, started, requestFingerprint, { ...errorInfo, attempts: attemptCount }) };
    } finally {
      clearTimeout(timeout);
      request.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async finish(
    request: ModelInvocationRequest,
    started: Date,
    requestFingerprint: string,
    result: Partial<Pick<ModelReceipt, "status" | "responseFingerprint" | "attempts" | "usage" | "error">>,
  ): Promise<ModelReceipt> {
    const finishedAt = this.now();
    const receipt: ModelReceipt = {
      schema: MODEL_RUNTIME_SCHEMA,
      schemaVersion: MODEL_RUNTIME_SCHEMA_VERSION,
      invocationId: request.invocationId,
      idempotencyKey: request.idempotencyKey,
      status: result.status ?? "failed",
      provider: request.modelLock.provider,
      model: request.modelLock.model,
      requestFingerprint,
      ...(result.responseFingerprint ? { responseFingerprint: result.responseFingerprint } : {}),
      attempts: result.attempts ?? 1,
      usage: result.usage ?? emptyUsage(),
      startedAt: started.toISOString(),
      finishedAt: finishedAt.toISOString(),
      ...(result.error ? { error: result.error } : {}),
    };
    await this.receiptStore.put(receipt);
    return receipt;
  }
}

function validateRequest(request: ModelInvocationRequest): void {
  const value = request as unknown;
  if (!value || typeof value !== "object") throw new ModelRuntimeValidationError("request must be an object");
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.invocationId !== "string" || !INVOCATION_ID.test(candidate.invocationId)) {
    throw new ModelRuntimeValidationError("invocationId is invalid");
  }
  if (typeof candidate.idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(candidate.idempotencyKey)) {
    throw new ModelRuntimeValidationError("idempotencyKey is invalid");
  }
  const lockValue = candidate.modelLock;
  if (!lockValue || typeof lockValue !== "object" || Array.isArray(lockValue)) {
    throw new ModelRuntimeValidationError("modelLock must be an object");
  }
  const lock = lockValue as Record<string, unknown>;
  const provider = lock.provider as ModelProvider;
  if (typeof lock.provider !== "string" || OPENAI_COMPATIBLE_PROVIDERS[provider] !== true) {
    throw new ModelRuntimeValidationError("Unsupported model provider: " + String(lock.provider));
  }
  if (typeof lock.model !== "string" || !lock.model.trim()) {
    throw new ModelRuntimeValidationError("model is required");
  }
  if (lock.mode !== "local" && lock.mode !== "cloud") {
    throw new ModelRuntimeValidationError("modelLock mode must be local or cloud");
  }
  if (typeof lock.baseUrl !== "string") throw new ModelRuntimeValidationError("baseUrl is required");
  chatCompletionsEndpoint(lock.baseUrl);
  if (typeof lock.policyFingerprint !== "string" || !lock.policyFingerprint.trim()) throw new ModelRuntimeValidationError("policyFingerprint is required");
  if (!Array.isArray(candidate.messages) || candidate.messages.length === 0 || candidate.messages.length > MAX_MESSAGES) {
    throw new ModelRuntimeValidationError("messages must contain between 1 and " + MAX_MESSAGES + " items");
  }
  for (const message of candidate.messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      throw new ModelRuntimeValidationError("messages contain an invalid role or content");
    }
    const item = message as Record<string, unknown>;
    if (!["system", "user", "assistant"].includes(item.role as string) || typeof item.content !== "string") {
      throw new ModelRuntimeValidationError("messages contain an invalid role or content");
    }
    if (item.content.length > MAX_MESSAGE_CHARS) throw new ModelRuntimeValidationError("message content is too large");
  }
  if (candidate.maxOutputTokens !== undefined && (!Number.isInteger(candidate.maxOutputTokens) || (candidate.maxOutputTokens as number) < 1 || (candidate.maxOutputTokens as number) > MAX_OUTPUT_TOKENS)) {
    throw new ModelRuntimeValidationError("maxOutputTokens must be an integer between 1 and " + MAX_OUTPUT_TOKENS);
  }
  if (candidate.temperature !== undefined && (typeof candidate.temperature !== "number" || !Number.isFinite(candidate.temperature) || candidate.temperature < 0 || candidate.temperature > 2)) {
    throw new ModelRuntimeValidationError("temperature must be between 0 and 2");
  }
  if (candidate.timeoutMs !== undefined && (!Number.isInteger(candidate.timeoutMs) || (candidate.timeoutMs as number) < 1 || (candidate.timeoutMs as number) > MAX_TIMEOUT_MS)) {
    throw new ModelRuntimeValidationError("timeoutMs must be an integer between 1 and " + MAX_TIMEOUT_MS);
  }
  if (candidate.stream !== undefined && typeof candidate.stream !== "boolean") throw new ModelRuntimeValidationError("stream must be a boolean");
}

function chatCompletionsEndpoint(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ModelRuntimeValidationError("baseUrl must be a valid HTTP(S) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ModelRuntimeValidationError("baseUrl must use HTTP or HTTPS");
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new ModelRuntimeValidationError("baseUrl must not contain credentials or a fragment");
  }
  return `${baseUrl.replace(/\/+$/u, "")}/chat/completions`;
}

interface FetchWithRetryResult {
  response: Response;
  attempts: number;
}

async function fetchWithRetry(
  fetchImpl: typeof globalThis.fetch,
  endpoint: string,
  init: RequestInit,
  maxRetries: number,
  retryDelayMs: number,
): Promise<FetchWithRetryResult> {
  let attempts = 0;
  while (true) {
    attempts += 1;
    try {
      const response = await fetchImpl(endpoint, init);
      if (response.ok || !isRetryableStatus(response.status) || attempts > maxRetries) {
        return { response, attempts };
      }
      void response.body?.cancel().catch(() => undefined);
    } catch (error) {
      if (init.signal?.aborted || attempts > maxRetries) throw new ModelTransportError(attempts);
    }
    await delay(retryDelayMs);
    if (init.signal?.aborted) throw new ModelTransportError(attempts);
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

async function delay(milliseconds: number): Promise<void> {
  if (milliseconds === 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

function createModelUsageEvent(receipt: ModelReceipt, context: ModelUsageContext): UsageEvent {
  const costKnown = receipt.usage.providerReportedCost !== null && receipt.usage.currency !== null;
  return createUsageEvent({
    idempotencyKey: "model:" + receipt.idempotencyKey,
    kind: "model",
    occurredAt: receipt.finishedAt,
    dimensions: {
      project: known(context.project),
      agent: optionalFact(context.agent),
      thread: optionalFact(context.thread),
      workRun: optionalFact(context.workRun),
      provider: known(receipt.provider),
      model: known(receipt.model),
      device: optionalFact(context.device),
      operation: known(context.operation),
    },
    providerFacts: {
      inputTokens: numericFact(receipt.usage.inputTokens),
      outputTokens: numericFact(receipt.usage.outputTokens),
      providerReportedCost: costKnown ? known(receipt.usage.providerReportedCost as number) : unknownFact("not-reported"),
      currency: costKnown ? known(receipt.usage.currency as string) : unknownFact("not-reported"),
    },
    provenance: ["invocation:" + receipt.invocationId, "provider-call:" + receipt.idempotencyKey],
  });
}

function optionalFact(value: string | undefined) {
  return value === undefined ? unknownFact("unattributed") : known(value);
}

function numericFact(value: number | null) {
  return value === null ? unknownFact("not-reported") : known(value);
}
async function resolveSecret(
  modelLock: ModelLock,
  resolver: ModelRuntimeOptions["secretResolver"],
): Promise<string | undefined> {
  if (modelLock.mode === "local") return undefined;
  if (typeof modelLock.credentialRef?.locator !== "string" || !modelLock.credentialRef.locator.trim()) throw new ModelCredentialError("cloud model credential reference is missing");
  if (!resolver) throw new ModelCredentialError("cloud model invocation requires a Secret Reference resolver");
  const secret = await resolver(modelLock.credentialRef);
  if (!secret) throw new ModelCredentialError("cloud model credential is missing");
  return secret;
}

function parseJsonResponse(body: string): { outputText: string; usage: ModelUsage } {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new ModelProviderResponseError("Model provider returned invalid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ModelProviderResponseError("Model provider returned an invalid response object");
  const record = value as Record<string, unknown>;
  const choices = record.choices;
  if (!Array.isArray(choices) || !choices[0] || typeof choices[0] !== "object") throw new ModelProviderResponseError("Model provider response has no choices");
  const message = (choices[0] as Record<string, unknown>).message;
  if (!message || typeof message !== "object" || typeof (message as Record<string, unknown>).content !== "string") {
    throw new ModelProviderResponseError("Model provider response has no assistant content");
  }
  return { outputText: (message as Record<string, unknown>).content as string, usage: parseUsage(record.usage) };
}

function parseStreamingResponse(body: string): { outputText: string; usage: ModelUsage } {
  const parts: string[] = [];
  let usage = emptyUsage();
  for (const line of body.split(/\r?\n/u)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice("data:".length).trim();
    if (payload === "[DONE]") continue;
    let value: unknown;
    try {
      value = JSON.parse(payload);
    } catch {
      throw new ModelProviderResponseError("Model provider returned an invalid streaming event");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new ModelProviderResponseError("Model provider returned an invalid streaming event");
    const record = value as Record<string, unknown>;
    const choices = record.choices;
    if (Array.isArray(choices) && choices[0] && typeof choices[0] === "object") {
      const delta = (choices[0] as Record<string, unknown>).delta;
      if (delta && typeof delta === "object" && typeof (delta as Record<string, unknown>).content === "string") {
        parts.push((delta as Record<string, unknown>).content as string);
      }
    }
    usage = parseUsage(record.usage, usage);
  }
  if (parts.length === 0) throw new ModelProviderResponseError("Model provider returned no streamed assistant content");
  return { outputText: parts.join(""), usage };
}

function parseUsage(value: unknown, fallback = emptyUsage()): ModelUsage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fallback;
  const record = value as Record<string, unknown>;
  return {
    inputTokens: integerOrNull(record.prompt_tokens),
    outputTokens: integerOrNull(record.completion_tokens),
    providerReportedCost: numberOrNull(record.cost),
    currency: typeof record.currency === "string" && /^[A-Z]{3}$/u.test(record.currency) ? record.currency : null,
  };
}

function integerOrNull(value: unknown): number | null {
  return Number.isInteger(value) && (value as number) >= 0 ? value as number : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function emptyUsage(): ModelUsage {
  return { inputTokens: null, outputTokens: null, providerReportedCost: null, currency: null };
}

function digest(value: unknown): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}
