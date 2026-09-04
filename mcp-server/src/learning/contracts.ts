import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import type {
  ModelInvocationRequest,
  ModelInvocationResult,
  ModelLock,
} from "../agent-runtime/model-runtime.js";
import type { UsageEvent } from "../usage/contracts.js";

export const LEARNING_WORKFLOW_RECEIPT_SCHEMA = "llmwiki.learning-workflow-receipt" as const;
export const LEARNING_WORKFLOW_RECEIPT_SCHEMA_VERSION = 1 as const;

export type LearningWorkflowKind = "primary-turn" | "probe" | "writeback";
export type LearningWorkflowStatus = "running" | "completed" | "failed";
export type LearningStepStatus = "pending" | "running" | "completed" | "failed" | "skipped";
export type LearningReceiptReferenceType =
  | "artifact"
  | "context"
  | "evidence"
  | "model"
  | "thread"
  | "usage"
  | "writeback";

export interface LearningReceiptReference {
  type: LearningReceiptReferenceType;
  id: string;
  fingerprint?: string;
}

export interface LearningWorkflowStep {
  name: string;
  status: LearningStepStatus;
  receiptRefs: readonly LearningReceiptReference[];
  error?: string;
}

export interface LearningWorkflowReplay {
  count: number;
  lastReplayedAt: string;
}

export interface LearningWorkflowReceipt {
  schema: typeof LEARNING_WORKFLOW_RECEIPT_SCHEMA;
  schemaVersion: typeof LEARNING_WORKFLOW_RECEIPT_SCHEMA_VERSION;
  kind: LearningWorkflowKind;
  idempotencyKey: string;
  requestFingerprint: string;
  revision: number;
  status: LearningWorkflowStatus;
  steps: readonly LearningWorkflowStep[];
  recoveryCursor: string | null;
  replay: LearningWorkflowReplay | null;
  createdAt: string;
  updatedAt: string;
  fingerprint: string;
}

export interface LearningWorkflowStartInput {
  kind: LearningWorkflowKind;
  idempotencyKey: string;
  request: unknown;
  initialSteps?: readonly LearningWorkflowStep[];
  now?: string;
}

export interface LearningWorkflowStartResult {
  receipt: LearningWorkflowReceipt;
  replayed: boolean;
}

export interface LearningWorkflowPatch {
  status?: LearningWorkflowStatus;
  steps?: readonly LearningWorkflowStep[];
  recoveryCursor?: string | null;
}
export interface LearningWorkflowStepExecution<T> {
  value: T;
  receiptRefs: readonly LearningReceiptReference[];
  recoveryCursor?: string | null;
}

export interface LearningWorkflowStepResult<T> {
  value?: T;
  receipt: LearningWorkflowReceipt;
  replayed: boolean;
}

export interface LearningWorkflowReceiptStore {
  start(input: LearningWorkflowStartInput): Promise<LearningWorkflowStartResult>;
  read(idempotencyKey: string): Promise<LearningWorkflowReceipt | undefined>;
  update(
    idempotencyKey: string,
    expectedRevision: number,
    patch: LearningWorkflowPatch,
    now?: string,
  ): Promise<LearningWorkflowReceipt>;
  list(): Promise<readonly LearningWorkflowReceipt[]>;
}

export type LearningReceiptErrorCode =
  | "CONFLICT"
  | "CORRUPT"
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "UNSUPPORTED_MODEL_PROVIDER";

export class LearningReceiptError extends Error {
  constructor(
    readonly code: LearningReceiptErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LearningReceiptError";
  }
}

export interface LearningContextRequest {
  projectId: string;
  profileId: string;
  profileRevision: number;
  bindingId: string;
  bindingRevision: number;
  threadId: string;
  memoryRevisionId: string;
}

export interface LearningContextResult {
  envelope: Readonly<Record<string, unknown>>;
  contextFingerprint: string;
  receipt: LearningReceiptReference;
}

export interface LearningContextGateway {
  compile(request: LearningContextRequest): Promise<LearningContextResult>;
}

export interface LearningQueryRequest {
  projectId: string;
  query: string;
  contextFingerprint: string;
}

export interface LearningQueryResult {
  answer: string;
  citations: readonly LearningReceiptReference[];
  receipt: LearningReceiptReference;
}

export interface LearningQueryGateway {
  answer(request: LearningQueryRequest): Promise<LearningQueryResult>;
}

export interface LearningAgentDomainGateway {
  appendArtifactReference(input: {
    threadId: string;
    artifact: LearningReceiptReference;
    expectedRevision: number;
  }): Promise<{ threadRevision: number; receipt: LearningReceiptReference }>;
}

export interface LearningUsageGateway {
  record(event: UsageEvent): Promise<{ receipt: LearningReceiptReference }>;
}

export interface LearningProjectMemoryGateway {
  read(input: { projectId: string; memoryRevisionId: string }): Promise<Readonly<Record<string, unknown>>>;
}

export interface LearningDraftGateway {
  create(input: {
    artifact: LearningReceiptReference;
    projectId: string;
    title: string;
    body: string;
  }): Promise<{ draft: LearningReceiptReference }>;
}

export interface LearningModelGateway {
  invoke(request: ModelInvocationRequest): Promise<ModelInvocationResult>;
}

export interface LearningServiceDependencies {
  context: LearningContextGateway;
  query: LearningQueryGateway;
  agentDomain: LearningAgentDomainGateway;
  usage: LearningUsageGateway;
  projectMemory: LearningProjectMemoryGateway;
  drafts: LearningDraftGateway;
  model: LearningModelGateway;
}

export function stableDigest(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new LearningReceiptError("INVALID_INPUT", "Receipt material contains a non-finite number");
    return value;
  }
  if (typeof value === "bigint" || typeof value === "symbol" || typeof value === "function") {
    throw new LearningReceiptError("INVALID_INPUT", "Receipt material contains an unsupported value");
  }
  if (Array.isArray(value)) return value.map((item) => canonicalize(item) ?? null);
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const child = canonicalize((value as Record<string, unknown>)[key]);
      if (child !== undefined) output[key] = child;
    }
    return output;
  }
  throw new LearningReceiptError("INVALID_INPUT", "Receipt material contains an unsupported value");
}

function validateIdempotencyKey(idempotencyKey: string): void {
  if (!/^[a-z][a-z0-9.-]*:[A-Za-z0-9][A-Za-z0-9._:@/-]{0,190}$/.test(idempotencyKey)) {
    throw new LearningReceiptError("INVALID_INPUT", "Invalid learning workflow idempotency key");
  }
}

function validateFingerprint(fingerprint: string, field: string): void {
  if (!/^sha256:[0-9a-f]{64}$/.test(fingerprint)) {
    throw new LearningReceiptError("CORRUPT", `${field} must be a sha256 digest`);
  }
}

function validateStep(step: LearningWorkflowStep): void {
  if (!step.name || !step.status || !Array.isArray(step.receiptRefs)) {
    throw new LearningReceiptError("CORRUPT", "Learning workflow step is invalid");
  }
  for (const reference of step.receiptRefs) {
    if (!reference.id || !reference.type) throw new LearningReceiptError("CORRUPT", "Learning receipt reference is invalid");
    if (reference.fingerprint !== undefined) validateFingerprint(reference.fingerprint, "receipt reference fingerprint");
  }
}

function receiptFingerprint(receipt: Omit<LearningWorkflowReceipt, "fingerprint">): string {
  return stableDigest(receipt);
}

function assertReceipt(receipt: LearningWorkflowReceipt): void {
  if (receipt.schema !== LEARNING_WORKFLOW_RECEIPT_SCHEMA || receipt.schemaVersion !== LEARNING_WORKFLOW_RECEIPT_SCHEMA_VERSION) {
    throw new LearningReceiptError("CORRUPT", "Unsupported learning workflow receipt schema");
  }
  validateIdempotencyKey(receipt.idempotencyKey);
  validateFingerprint(receipt.requestFingerprint, "requestFingerprint");
  validateFingerprint(receipt.fingerprint, "fingerprint");
  if (!Number.isInteger(receipt.revision) || receipt.revision < 1) throw new LearningReceiptError("CORRUPT", "Receipt revision is invalid");
  if (!Array.isArray(receipt.steps)) throw new LearningReceiptError("CORRUPT", "Receipt steps are invalid");
  for (const step of receipt.steps) validateStep(step);
  if (receipt.replay !== null && (!Number.isInteger(receipt.replay.count) || receipt.replay.count < 1)) {
    throw new LearningReceiptError("CORRUPT", "Receipt replay metadata is invalid");
  }
  const { fingerprint: ignored, ...withoutFingerprint } = receipt;
  if (receiptFingerprint(withoutFingerprint) !== receipt.fingerprint) {
    throw new LearningReceiptError("CORRUPT", "Learning workflow receipt fingerprint mismatch");
  }
}

function makeReceipt(input: LearningWorkflowStartInput, now: string): LearningWorkflowReceipt {
  validateIdempotencyKey(input.idempotencyKey);
  const requestFingerprint = stableDigest(input.request);
  const base: Omit<LearningWorkflowReceipt, "fingerprint"> = {
    schema: LEARNING_WORKFLOW_RECEIPT_SCHEMA,
    schemaVersion: LEARNING_WORKFLOW_RECEIPT_SCHEMA_VERSION,
    kind: input.kind,
    idempotencyKey: input.idempotencyKey,
    requestFingerprint,
    revision: 1,
    status: "running",
    steps: input.initialSteps ?? [],
    recoveryCursor: null,
    replay: null,
    createdAt: now,
    updatedAt: now,
  };
  const receipt = { ...base, fingerprint: receiptFingerprint(base) };
  assertReceipt(receipt);
  return receipt;
}

function replayReceipt(receipt: LearningWorkflowReceipt, now: string): LearningWorkflowReceipt {
  const { fingerprint: ignored, ...base } = receipt;
  const nextBase: Omit<LearningWorkflowReceipt, "fingerprint"> = {
    ...base,
    replay: { count: (receipt.replay?.count ?? 0) + 1, lastReplayedAt: now },
    revision: receipt.revision + 1,
    updatedAt: now,
  };
  const next = { ...nextBase, fingerprint: receiptFingerprint(nextBase) };
  assertReceipt(next);
  return next;
}

function updateReceipt(
  receipt: LearningWorkflowReceipt,
  expectedRevision: number,
  patch: LearningWorkflowPatch,
  now: string,
): LearningWorkflowReceipt {
  if (receipt.revision !== expectedRevision) {
    throw new LearningReceiptError("CONFLICT", `Learning workflow revision ${receipt.revision} does not match expected ${expectedRevision}`);
  }
  const { fingerprint: ignored, ...base } = receipt;
  const nextBase: Omit<LearningWorkflowReceipt, "fingerprint"> = {
    ...base,
    revision: receipt.revision + 1,
    status: patch.status ?? receipt.status,
    steps: patch.steps ?? receipt.steps,
    recoveryCursor: patch.recoveryCursor === undefined ? receipt.recoveryCursor : patch.recoveryCursor,
    updatedAt: now,
  };
  const next = { ...nextBase, fingerprint: receiptFingerprint(nextBase) };
  assertReceipt(next);
  return next;
}
function replaceWorkflowStep(steps: readonly LearningWorkflowStep[], stepName: string, replacement: LearningWorkflowStep): readonly LearningWorkflowStep[] {
  let replaced = false;
  const next = steps.map((step) => {
    if (step.name !== stepName) return step;
    replaced = true;
    return replacement;
  });
  return replaced ? next : [...next, replacement];
}

function receiptFileName(idempotencyKey: string): string {
  return `${stableDigest(idempotencyKey).slice("sha256:".length)}.json`;
}

function canonicalReceipt(receipt: LearningWorkflowReceipt): string {
  return `${JSON.stringify(JSON.parse(canonicalJson(receipt)), null, 2)}\n`;
}

function atomicReplace(path: string, content: string): void {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, content, { encoding: "utf8", flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function withLock<T>(root: string, fn: () => T): T {
  mkdirSync(root, { recursive: true });
  const lock = join(root, ".learning-workflow.lock");
  try {
    writeFileSync(lock, JSON.stringify({ pid: process.pid }), { encoding: "utf8", flag: "wx" });
  } catch {
    throw new LearningReceiptError("CONFLICT", "Learning workflow receipt store is locked");
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

export class InMemoryLearningWorkflowReceiptStore implements LearningWorkflowReceiptStore {
  private readonly receipts = new Map<string, LearningWorkflowReceipt>();

  async start(input: LearningWorkflowStartInput): Promise<LearningWorkflowStartResult> {
    const now = input.now ?? new Date().toISOString();
    const requestFingerprint = stableDigest(input.request);
    const existing = this.receipts.get(input.idempotencyKey);
    if (existing) {
      if (existing.kind !== input.kind || existing.requestFingerprint !== requestFingerprint) {
        throw new LearningReceiptError("CONFLICT", "Learning workflow idempotency key conflicts with existing material");
      }
      const replayed = replayReceipt(existing, now);
      this.receipts.set(input.idempotencyKey, replayed);
      return { receipt: replayed, replayed: true };
    }
    const receipt = makeReceipt(input, now);
    this.receipts.set(input.idempotencyKey, receipt);
    return { receipt, replayed: false };
  }

  async read(idempotencyKey: string): Promise<LearningWorkflowReceipt | undefined> {
    validateIdempotencyKey(idempotencyKey);
    return this.receipts.get(idempotencyKey);
  }

  async update(idempotencyKey: string, expectedRevision: number, patch: LearningWorkflowPatch, now = new Date().toISOString()): Promise<LearningWorkflowReceipt> {
    validateIdempotencyKey(idempotencyKey);
    const existing = this.receipts.get(idempotencyKey);
    if (!existing) throw new LearningReceiptError("NOT_FOUND", "Learning workflow receipt was not found");
    const updated = updateReceipt(existing, expectedRevision, patch, now);
    this.receipts.set(idempotencyKey, updated);
    return updated;
  }

  async list(): Promise<readonly LearningWorkflowReceipt[]> {
    return [...this.receipts.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }
}

export class JsonFileLearningWorkflowReceiptStore implements LearningWorkflowReceiptStore {
  private readonly root: string;

  constructor(rootPath: string) {
    const root = resolve(rootPath);
    if (!isAbsolute(root)) throw new LearningReceiptError("INVALID_INPUT", "Receipt root must be absolute");
    this.root = root;
  }

  private pathFor(idempotencyKey: string): string {
    validateIdempotencyKey(idempotencyKey);
    const path = resolve(this.root, receiptFileName(idempotencyKey));
    const rel = relative(this.root, path);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new LearningReceiptError("INVALID_INPUT", "Receipt path escapes its configured root");
    return path;
  }

  private readPath(path: string): LearningWorkflowReceipt {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as LearningWorkflowReceipt;
      assertReceipt(parsed);
      return parsed;
    } catch (error) {
      if (error instanceof LearningReceiptError) throw error;
      throw new LearningReceiptError("CORRUPT", `Unable to read learning workflow receipt ${path}`);
    }
  }

  async start(input: LearningWorkflowStartInput): Promise<LearningWorkflowStartResult> {
    return withLock(this.root, () => {
      const path = this.pathFor(input.idempotencyKey);
      if (existsSync(path)) {
        const existing = this.readPath(path);
        const requestFingerprint = stableDigest(input.request);
        if (existing.kind !== input.kind || existing.requestFingerprint !== requestFingerprint) {
          throw new LearningReceiptError("CONFLICT", "Learning workflow idempotency key conflicts with existing material");
        }
        const replayed = replayReceipt(existing, input.now ?? new Date().toISOString());
        atomicReplace(path, canonicalReceipt(replayed));
        return { receipt: replayed, replayed: true };
      }
      const receipt = makeReceipt(input, input.now ?? new Date().toISOString());
      atomicReplace(path, canonicalReceipt(receipt));
      return { receipt, replayed: false };
    });
  }

  async read(idempotencyKey: string): Promise<LearningWorkflowReceipt | undefined> {
    const path = this.pathFor(idempotencyKey);
    return existsSync(path) ? this.readPath(path) : undefined;
  }

  async update(idempotencyKey: string, expectedRevision: number, patch: LearningWorkflowPatch, now = new Date().toISOString()): Promise<LearningWorkflowReceipt> {
    return withLock(this.root, () => {
      const path = this.pathFor(idempotencyKey);
      if (!existsSync(path)) throw new LearningReceiptError("NOT_FOUND", "Learning workflow receipt was not found");
      const updated = updateReceipt(this.readPath(path), expectedRevision, patch, now);
      atomicReplace(path, canonicalReceipt(updated));
      return updated;
    });
  }

  async list(): Promise<readonly LearningWorkflowReceipt[]> {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root)
      .filter((entry) => entry.endsWith(".json"))
      .map((entry) => this.readPath(join(this.root, entry)))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }
}

export class LearningService {
  constructor(
    readonly dependencies: LearningServiceDependencies,
    readonly workflows: LearningWorkflowReceiptStore,
  ) {}

  async beginWorkflow(input: LearningWorkflowStartInput): Promise<LearningWorkflowStartResult> {
    return this.workflows.start(input);
  }

  async updateWorkflow(
    idempotencyKey: string,
    expectedRevision: number,
    patch: LearningWorkflowPatch,
    now?: string,
  ): Promise<LearningWorkflowReceipt> {
    return this.workflows.update(idempotencyKey, expectedRevision, patch, now);
  }

  async invokeModel(request: ModelInvocationRequest): Promise<ModelInvocationResult> {
    assertOpenAICompatibleLearningModelLock(request.modelLock);
    return this.dependencies.model.invoke(request);
  }
  async executeWorkflowStep<T>(
    idempotencyKey: string,
    expectedRevision: number,
    stepName: string,
    execute: () => Promise<LearningWorkflowStepExecution<T>>,
  ): Promise<LearningWorkflowStepResult<T>> {
    if (!stepName.trim()) throw new LearningReceiptError("INVALID_INPUT", "Workflow step name is required");
    const current = await this.workflows.read(idempotencyKey);
    if (!current) throw new LearningReceiptError("NOT_FOUND", "Learning workflow receipt was not found");
    if (current.revision !== expectedRevision) throw new LearningReceiptError("CONFLICT", "Learning workflow revision does not match expected revision");
    const existing = current.steps.find((step) => step.name === stepName);
    if (existing?.status === "completed") return { receipt: current, replayed: true };
    const runningReceipt = await this.workflows.update(idempotencyKey, current.revision, {
      status: "running",
      steps: replaceWorkflowStep(current.steps, stepName, { name: stepName, status: "running", receiptRefs: existing?.receiptRefs ?? [] }),
    });
    try {
      const result = await execute();
      const completed = await this.workflows.update(idempotencyKey, runningReceipt.revision, {
        status: "running",
        steps: replaceWorkflowStep(runningReceipt.steps, stepName, { name: stepName, status: "completed", receiptRefs: result.receiptRefs }),
        recoveryCursor: result.recoveryCursor === undefined ? runningReceipt.recoveryCursor : result.recoveryCursor,
      });
      return { value: result.value, receipt: completed, replayed: false };
    } catch (error) {
      await this.workflows.update(idempotencyKey, runningReceipt.revision, {
        status: "failed",
        steps: replaceWorkflowStep(runningReceipt.steps, stepName, { name: stepName, status: "failed", receiptRefs: runningReceipt.steps.find((step) => step.name === stepName)?.receiptRefs ?? [], error: error instanceof Error ? error.name : "WorkflowStepError" }),
      });
      throw error;
    }
  }
  async readWorkflow(idempotencyKey: string): Promise<LearningWorkflowReceipt | undefined> {
    return this.workflows.read(idempotencyKey);
  }
}

export function assertOpenAICompatibleLearningModelLock(lock: ModelLock): void {
  if (lock.provider !== "openai-compatible") {
    throw new LearningReceiptError("UNSUPPORTED_MODEL_PROVIDER", "Learning model runtime only supports OpenAI-compatible HTTP in v1");
  }
  let parsed: URL;
  try {
    parsed = new URL(lock.baseUrl);
  } catch {
    throw new LearningReceiptError("INVALID_INPUT", "Learning model baseUrl must be an absolute HTTP URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new LearningReceiptError("INVALID_INPUT", "Learning model baseUrl must use HTTP or HTTPS");
  }
}
