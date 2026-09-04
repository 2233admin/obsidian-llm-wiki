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
export interface LearningEvidenceAnchor {
  locator: string;
  anchor: string;
}

export interface LearningSourceReceipt {
  receiptId: string;
  sourceId: string;
  sourceFingerprint: string;
  anchors: readonly LearningEvidenceAnchor[];
}

export interface LearningEvidenceCitation {
  citationId: string;
  sourceReceiptId: string;
  locator: string;
  quote?: string;
}

export interface LearningQueryReceipt {
  receiptId: string;
  requestFingerprint: string;
  sourceReceiptIds: readonly string[];
  citationIds: readonly string[];
  fingerprint: string;
}

export interface LearningEvidenceSnapshot {
  snapshotId: string;
  contextFingerprint: string;
  sourceReceipts: readonly LearningSourceReceipt[];
  queryReceipt: LearningQueryReceipt;
  citations: readonly LearningEvidenceCitation[];
  capturedAt: string;
  fingerprint: string;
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
  sourceReceipts: readonly LearningSourceReceipt[];
  citations: readonly LearningEvidenceCitation[];
  receipt: LearningQueryReceipt;
}

export interface LearningQueryGateway {
  answer(request: LearningQueryRequest): Promise<LearningQueryResult>;
}

export interface LearningEvidencePreparationInput {
  context: LearningContextRequest;
  query: string;
  snapshotId: string;
  capturedAt: string;
}

export interface LearningEvidencePreparationResult {
  context: LearningContextResult;
  snapshot: LearningEvidenceSnapshot;
}
export interface LearningPrimaryTurnInput<TArtifact = unknown> {
  idempotencyKey: string;
  request: Readonly<Record<string, unknown>>;
  context: LearningContextRequest;
  query: string;
  snapshotId: string;
  capturedAt: string;
  modelRequest: (prepared: LearningEvidencePreparationResult) => ModelInvocationRequest;
  persistArtifact: (input: { model: ModelInvocationResult; evidence: LearningEvidenceSnapshot }) => Promise<{ value: TArtifact; receiptRefs: readonly LearningReceiptReference[] }>;
  recoverModel?: (reference: LearningReceiptReference) => Promise<ModelInvocationResult>;
  recoverArtifact?: (reference: LearningReceiptReference) => Promise<TArtifact>;
  appendThread: (input: { artifact: LearningReceiptReference; expectedRevision: number }) => Promise<{ receiptRefs: readonly LearningReceiptReference[] }>;
  recordUsage: (input: { model: ModelInvocationResult; artifact: LearningReceiptReference }) => Promise<{ receiptRefs: readonly LearningReceiptReference[] }>;
}

export interface LearningPrimaryTurnResult<TArtifact = unknown> {
  status: "succeeded" | "failed" | "unverifiable";
  replayed: boolean;
  workflow: LearningWorkflowReceipt;
  evidence?: LearningEvidenceSnapshot;
  model?: ModelInvocationResult;
  artifact?: TArtifact;
  artifactReference?: LearningReceiptReference;
  threadReferences: readonly LearningReceiptReference[];
  usageReferences: readonly LearningReceiptReference[];
  reason?: string;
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

export function validateEvidenceSnapshot(snapshot: LearningEvidenceSnapshot, expectedContextFingerprint?: string): void {
  if (expectedContextFingerprint !== undefined && snapshot.contextFingerprint !== expectedContextFingerprint) {
    throw new LearningReceiptError("CONFLICT", "Evidence Snapshot context fingerprint is stale");
  }
  validateFingerprint(snapshot.fingerprint, "evidence snapshot fingerprint");
  if (!snapshot.snapshotId || !snapshot.contextFingerprint || !Array.isArray(snapshot.sourceReceipts) || !Array.isArray(snapshot.citations)) {
    throw new LearningReceiptError("CORRUPT", "Evidence Snapshot is invalid");
  }
  const sourceIds = new Set<string>();
  const sourceReceiptIds = new Set<string>();
  for (const source of snapshot.sourceReceipts as readonly LearningSourceReceipt[]) {
    if (!source.receiptId || !source.sourceId || sourceIds.has(source.sourceId) || sourceReceiptIds.has(source.receiptId) || !Array.isArray(source.anchors) || source.anchors.length === 0) {
      throw new LearningReceiptError("CORRUPT", "Evidence Snapshot source identity is invalid");
    }
    validateFingerprint(source.sourceFingerprint, "source receipt fingerprint");
    sourceIds.add(source.sourceId);
    sourceReceiptIds.add(source.receiptId);
    for (const anchor of source.anchors) {
      if (!anchor.anchor || !anchor.locator) throw new LearningReceiptError("CORRUPT", "Evidence Snapshot anchor is invalid");
    }
  }
  const query = snapshot.queryReceipt;
  if (!query || !query.receiptId || !Array.isArray(query.sourceReceiptIds) || !Array.isArray(query.citationIds)) {
    throw new LearningReceiptError("CORRUPT", "Query receipt is invalid");
  }
  validateFingerprint(query.requestFingerprint, "query receipt requestFingerprint");
  validateFingerprint(query.fingerprint, "query receipt fingerprint");
  const { fingerprint: ignoredQueryFingerprint, ...queryMaterial } = query;
  if (stableDigest(queryMaterial) !== query.fingerprint) throw new LearningReceiptError("CORRUPT", "Query receipt fingerprint mismatch");
  if (query.sourceReceiptIds.length !== sourceReceiptIds.size || query.sourceReceiptIds.some((id) => !sourceReceiptIds.has(id))) {
    throw new LearningReceiptError("CORRUPT", "Query receipt source identities do not match the Evidence Snapshot");
  }
  const citationIds = new Set<string>();
  for (const citation of snapshot.citations) {
    if (!citation.citationId || citationIds.has(citation.citationId) || !sourceReceiptIds.has(citation.sourceReceiptId) || !citation.locator) {
      throw new LearningReceiptError("CORRUPT", "Evidence Snapshot citation is invalid");
    }
    const source = snapshot.sourceReceipts.find((item) => item.receiptId === citation.sourceReceiptId);
    if (!source?.anchors.some((anchor: LearningEvidenceAnchor) => anchor.locator === citation.locator)) {
      throw new LearningReceiptError("CORRUPT", "Evidence Snapshot citation locator is not owned by its source");
    }
    citationIds.add(citation.citationId);
  }
  if (query.citationIds.length !== citationIds.size || query.citationIds.some((id) => !citationIds.has(id))) {
    throw new LearningReceiptError("CORRUPT", "Query receipt citations do not match the Evidence Snapshot");
  }
  const { fingerprint: ignoredSnapshotFingerprint, ...snapshotMaterial } = snapshot;
  if (stableDigest(snapshotMaterial) !== snapshot.fingerprint) throw new LearningReceiptError("CORRUPT", "Evidence Snapshot fingerprint mismatch");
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
  async prepareEvidence(input: LearningEvidencePreparationInput): Promise<LearningEvidencePreparationResult> {
    const context = await this.dependencies.context.compile(input.context);
    const query = await this.dependencies.query.answer({
      projectId: input.context.projectId,
      query: input.query,
      contextFingerprint: context.contextFingerprint,
    });
    const material: Omit<LearningEvidenceSnapshot, "fingerprint"> = {
      snapshotId: input.snapshotId,
      contextFingerprint: context.contextFingerprint,
      sourceReceipts: query.sourceReceipts,
      queryReceipt: query.receipt,
      citations: query.citations,
      capturedAt: input.capturedAt,
    };
    const snapshot = { ...material, fingerprint: stableDigest(material) };
    validateEvidenceSnapshot(snapshot, context.contextFingerprint);
    return { context, snapshot };
  }

  async runPrimaryTurn<TArtifact = unknown>(input: LearningPrimaryTurnInput<TArtifact>): Promise<LearningPrimaryTurnResult<TArtifact>> {
    const started = await this.beginWorkflow({
      kind: "primary-turn",
      idempotencyKey: input.idempotencyKey,
      request: input.request,
      initialSteps: [
        { name: "context", status: "pending", receiptRefs: [] },
        { name: "evidence", status: "pending", receiptRefs: [] },
        { name: "model", status: "pending", receiptRefs: [] },
        { name: "artifact", status: "pending", receiptRefs: [] },
        { name: "thread", status: "pending", receiptRefs: [] },
        { name: "usage", status: "pending", receiptRefs: [] },
      ],
    });
    let workflow = started.receipt;
    const referencesFor = (name: string): readonly LearningReceiptReference[] => workflow.steps.find((step) => step.name === name)?.receiptRefs ?? [];
    const artifactReference = (): LearningReceiptReference | undefined => referencesFor("artifact").find((reference) => reference.type === "artifact");
    const replayResult = async (): Promise<LearningPrimaryTurnResult<TArtifact>> => {
      const reference = artifactReference();
      if (!reference || !input.recoverArtifact) throw new LearningReceiptError("CORRUPT", "Completed primary turn has no recoverable artifact");
      return {
        status: "succeeded",
        replayed: true,
        workflow,
        artifact: await input.recoverArtifact(reference),
        artifactReference: reference,
        threadReferences: referencesFor("thread"),
        usageReferences: referencesFor("usage"),
      };
    };
    if (started.replayed && workflow.status === "completed") return replayResult();

    try {
      const prepared = await this.prepareEvidence({
        context: input.context,
        query: input.query,
        snapshotId: input.snapshotId,
        capturedAt: input.capturedAt,
      });
      workflow = await this.updateWorkflow(workflow.idempotencyKey, workflow.revision, {
        status: "running",
        steps: workflow.steps.map((step) => {
          if (step.name === "context") return { ...step, status: "completed", receiptRefs: [prepared.context.receipt] };
          if (step.name === "evidence") return { ...step, status: "completed", receiptRefs: [{ type: "evidence", id: prepared.snapshot.snapshotId, fingerprint: prepared.snapshot.fingerprint }] };
          return step;
        }),
      });
      const modelStep = await this.executeWorkflowStep(workflow.idempotencyKey, workflow.revision, "model", async () => {
        const model = await this.invokeModel(input.modelRequest(prepared));
        if (model.receipt.status !== "succeeded" || !model.outputText) throw new LearningReceiptError("INVALID_INPUT", "Model did not produce a successful primary turn");
        return { value: model, receiptRefs: [{ type: "model", id: model.receipt.invocationId, fingerprint: model.receipt.requestFingerprint }] };
      });
      workflow = modelStep.receipt;
      const model = modelStep.value ?? (modelStep.replayed && input.recoverModel && referencesFor("model")[0] ? await input.recoverModel(referencesFor("model")[0] as LearningReceiptReference) : undefined);
      if (!model) throw new LearningReceiptError("CONFLICT", "Primary turn model result is unavailable during recovery");

      const artifactStep = await this.executeWorkflowStep(workflow.idempotencyKey, workflow.revision, "artifact", () => input.persistArtifact({ model, evidence: prepared.snapshot }));
      workflow = artifactStep.receipt;
      const artifact = artifactStep.value ?? (artifactStep.replayed && input.recoverArtifact && referencesFor("artifact")[0] ? await input.recoverArtifact(referencesFor("artifact")[0] as LearningReceiptReference) : undefined);
      if (!artifact) throw new LearningReceiptError("CONFLICT", "Primary turn artifact is unavailable during recovery");
      const reference = artifactStep.receipt.steps.find((step) => step.name === "artifact")?.receiptRefs.find((item) => item.type === "artifact");
      if (!reference) throw new LearningReceiptError("CORRUPT", "Primary turn artifact reference is missing");

      const threadStep = await this.executeWorkflowStep(workflow.idempotencyKey, workflow.revision, "thread", async () => ({ ...(await input.appendThread({ artifact: reference, expectedRevision: workflow.revision })), value: undefined }));
      workflow = threadStep.receipt;
      const usageStep = await this.executeWorkflowStep(workflow.idempotencyKey, workflow.revision, "usage", async () => ({ ...(await input.recordUsage({ model, artifact: reference })), value: undefined }));
      workflow = await this.updateWorkflow(workflow.idempotencyKey, usageStep.receipt.revision, { status: "completed" });
      return {
        status: "succeeded",
        replayed: started.replayed || modelStep.replayed || artifactStep.replayed || threadStep.replayed || usageStep.replayed,
        workflow,
        evidence: prepared.snapshot,
        model,
        artifact,
        artifactReference: reference,
        threadReferences: workflow.steps.find((step) => step.name === "thread")?.receiptRefs ?? [],
        usageReferences: workflow.steps.find((step) => step.name === "usage")?.receiptRefs ?? [],
      };
    } catch (error) {
      const latest = await this.readWorkflow(input.idempotencyKey);
      workflow = latest ?? workflow;
      if (workflow.status === "running") {
        try {
          workflow = await this.updateWorkflow(workflow.idempotencyKey, workflow.revision, { status: "failed" });
        } catch {
          workflow = (await this.readWorkflow(input.idempotencyKey)) ?? workflow;
        }
      }
      return {
        status: error instanceof LearningReceiptError && (error.code === "CORRUPT" || error.code === "CONFLICT") ? "unverifiable" : "failed",
        replayed: started.replayed,
        workflow,
        evidence: undefined,
        threadReferences: referencesFor("thread"),
        usageReferences: referencesFor("usage"),
        reason: error instanceof Error ? error.message : "primary learning turn failed",
      };
    }
  }
  async appendArtifactReference(input: {
    threadId: string;
    artifact: LearningReceiptReference;
    expectedRevision: number;
  }): Promise<{ threadRevision: number; receipt: LearningReceiptReference }> {
    return this.dependencies.agentDomain.appendArtifactReference(input);
  }

  async recordUsage(event: UsageEvent): Promise<{ receipt: LearningReceiptReference }> {
    return this.dependencies.usage.record(event);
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
