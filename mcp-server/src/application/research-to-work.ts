import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { fingerprintRecoveryValue } from '../project-hub/contract-support.js';
import type { OperationCatalog } from './runtime.js';

export type ResearchToWorkStage =
  | 'awaiting_decision'
  | 'awaiting_work'
  | 'awaiting_verification'
  | 'awaiting_promotion'
  | 'promoted'
  | 'failed';

export interface ResearchToWorkFlowReceipt {
  schemaVersion: 'research-to-work/v1';
  flowId: string;
  projectId: string;
  stage: ResearchToWorkStage;
  inputFingerprint: string;
  sourceId: string;
  sourceRevision?: string;
  sourcePath?: string;
  ingestRunId?: string;
  evidencePath?: string;
  queryFingerprint?: string;
  citations: string[];
  decisionPath?: string;
  workItemId?: string;
  workRunId?: string;
  workRunPath?: string;
  agentId?: string;
  researchDraftPath?: string;
  draftContentHash?: string;
  promotedKnowledgePath?: string;
  promotionFingerprint?: string;
  promotionReviewer?: string;
  promotionTitleFingerprint?: string;
  promotionSlug?: string;
  leaveReceiptFingerprint?: string;
  verificationFingerprint?: string;
  failedStage?: ResearchToWorkStage;
  lastOperation?: string;
  diagnostics?: string[];
  nextAction?: string;
  updatedAt: string;
}

export interface ResearchToWorkStartInput {
  projectId: string;
  sourceId: string;
  sourceRevision: string | number;
  question: string;
  source?: Record<string, unknown>;
  selection?: Record<string, unknown>;
}

export interface ResearchToWorkDecisionInput {
  title: string;
  summary?: string;
  decision?: string;
  why?: string;
  nextAction?: string;
  [key: string]: unknown;
}

export interface ResearchToWorkStartWorkInput {
  agent?: string;
  role?: string;
  host?: string;
  objective?: string;
  stage?: string;
  [key: string]: unknown;
}

export interface ResearchToWorkVerificationInput {
  agent?: string;
  summary: string;
  evidence: string[];
  knowledge?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ResearchToWorkPromotionInput {
  reviewer: string;
  expectedContentHash: string;
  title: string;
  slug: string;
  target?: string;
  [key: string]: unknown;
}

export interface ResearchToWorkResult {
  flowId: string;
  stage: ResearchToWorkStage;
  receipt: ResearchToWorkFlowReceipt;
  idempotentReplay?: true;
  diagnostics?: string[];
  [key: string]: unknown;
}

export interface ResearchToWorkCoordinator {
  start(input: ResearchToWorkStartInput): Promise<ResearchToWorkResult>;
  decide(flowId: string, input: ResearchToWorkDecisionInput): Promise<ResearchToWorkResult>;
  startWork(flowId: string, input: ResearchToWorkStartWorkInput): Promise<ResearchToWorkResult>;
  verify(flowId: string, input: ResearchToWorkVerificationInput): Promise<ResearchToWorkResult>;
  promote(flowId: string, input: ResearchToWorkPromotionInput): Promise<ResearchToWorkResult>;
  inspect(flowId: string): Promise<ResearchToWorkResult>;
  resume(flowId: string): Promise<ResearchToWorkResult>;
}

export type DecisionInput = ResearchToWorkDecisionInput;
export type StartWorkInput = ResearchToWorkStartWorkInput;
export type VerificationInput = ResearchToWorkVerificationInput;
export type PromotionInput = ResearchToWorkPromotionInput;
export interface ResearchToWorkFlowReceiptStore {
  read(flowId: string): ResearchToWorkFlowReceipt | undefined;
  write(receipt: ResearchToWorkFlowReceipt): ResearchToWorkFlowReceipt;
  update(
    flowId: string,
    expectedStage: ResearchToWorkStage,
    updater: (current: ResearchToWorkFlowReceipt) => ResearchToWorkFlowReceipt,
  ): ResearchToWorkFlowReceipt;
}

export const NEXT_STAGE: Record<ResearchToWorkStage, ResearchToWorkStage[]> = {
  awaiting_decision: ['awaiting_work', 'failed'],
  awaiting_work: ['awaiting_verification', 'failed'],
  awaiting_verification: ['awaiting_promotion', 'failed'],
  awaiting_promotion: ['promoted', 'failed'],
  failed: ['awaiting_decision', 'awaiting_work', 'awaiting_verification', 'awaiting_promotion'],
  promoted: [],
};

const RECEIPT_ROOT = '01-Projects';
const RECEIPT_NAMESPACE = 'research-to-work';
const SCHEMA_VERSION = 'research-to-work/v1' as const;
const PROJECT_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/u;
const SAFE_FLOW_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const PROMOTION_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const MAX_FIELD_LENGTH = 512;
const MAX_PATH_LENGTH = 1024;
const MAX_CITATIONS = 16;
const MAX_DIAGNOSTICS = 32;
const MAX_START_QUESTION_LENGTH = 2048;
const LOCK_WAIT_MS = 5000;
const LOCK_POLL_MS = 5;

export function createResearchToWorkReceiptStore(
  vaultPath: string,
  projectId: string,
): ResearchToWorkFlowReceiptStore {
  const canonicalProjectId = normalizeProjectId(projectId);
  const projectSlug = canonicalProjectId.slice('project/'.length);

  const lock = <T>(flowId: string, fn: () => T): T => {
    const path = receiptPath(vaultPath, projectSlug, flowId);
    return withReceiptLock(path, fn);
  };
  return {
    read(flowId) {
      const path = receiptPath(vaultPath, projectSlug, flowId);
      if (!existsSync(path)) return undefined;
      return parseReceipt(JSON.parse(readFileSync(path, 'utf8')) as unknown, canonicalProjectId);
    },

    write(receipt) {
      return lock(receipt.flowId, () => {
        const bounded = normalizeReceipt(receipt, canonicalProjectId, projectSlug);
        const path = receiptPath(vaultPath, projectSlug, bounded.flowId);
        const current = existsSync(path)
          ? parseReceipt(JSON.parse(readFileSync(path, 'utf8')) as unknown, canonicalProjectId)
          : undefined;
        if (current) {
          assertSameIdentity(current, bounded);
          assertStageTransition(current.stage, bounded.stage);
        }
        atomicJson(path, bounded);
        return bounded;
      });
    },

    update(flowId, expectedStage, updater) {
      const path = receiptPath(vaultPath, projectSlug, flowId);
      return withReceiptLock(path, () => {
        const current = existsSync(path)
          ? parseReceipt(JSON.parse(readFileSync(path, 'utf8')) as unknown, canonicalProjectId)
          : undefined;
        if (!current) throw new Error(`Research-to-Work receipt not found: ${flowId}`);
        if (current.stage !== expectedStage) {
          throw new Error(
            `Research-to-Work receipt expected stage ${expectedStage}, found ${current.stage}`,
          );
        }
        const proposed = updater({ ...current, citations: [...current.citations], diagnostics: current.diagnostics ? [...current.diagnostics] : undefined });
        const bounded = normalizeReceipt(proposed, canonicalProjectId, projectSlug);
        if (bounded.flowId !== current.flowId) throw new Error('Research-to-Work flow ID cannot change');
        assertSameIdentity(current, bounded);
        assertStageTransition(current.stage, bounded.stage);
        atomicJson(path, bounded);
        return bounded;
      });
    },
  };
}
function withReceiptLock<T>(path: string, fn: () => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  const started = Date.now();
  while (true) {
    try {
      mkdirSync(lockPath);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || Date.now() - started >= LOCK_WAIT_MS) {
        throw new Error(`Research-to-Work receipt lock unavailable: ${path}`, { cause: error });
      }
      const atomics = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(atomics, 0, 0, LOCK_POLL_MS);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockPath, { recursive: true, force: true });
  }
}

export function canonicalizeResearchToWorkStartInput(
  input: ResearchToWorkStartInput,
): ResearchToWorkStartInput {
  const projectId = normalizeProjectId(input.projectId);
  const sourceId = boundedRequiredId(input.sourceId, 'source ID');
  const sourceRevision = canonicalSourceRevision(input.sourceRevision);
  const question = boundedText(input.question, 'question', MAX_START_QUESTION_LENGTH);
  if (!question) throw new Error('Research-to-Work question must not be empty');
  return { projectId, sourceId, sourceRevision, question };
}
function canonicalSourceRevision(value: unknown): string {
  if (typeof value === 'string') {
    return boundedRequiredString(value, 'source revision');
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return boundedRequiredString(String(value), 'source revision');
  }
  throw new Error('Research-to-Work source revision must be a non-empty string or finite number');
}

export function fingerprintResearchToWorkStartInput(
  input: ResearchToWorkStartInput,
): string {
  const canonical = canonicalizeResearchToWorkStartInput(input);
  return sha256(JSON.stringify({
    projectId: canonical.projectId,
    sourceId: canonical.sourceId,
    sourceRevision: canonical.sourceRevision,
    question: canonical.question,
  }));
}

export function deriveResearchToWorkFlowId(input: ResearchToWorkStartInput): string {
  const canonical = canonicalizeResearchToWorkStartInput(input);
  const digest = fingerprintResearchToWorkStartInput(canonical).slice('sha256:'.length, 'sha256:'.length + 24);
  return `${RECEIPT_NAMESPACE}/${canonical.projectId.slice('project/'.length)}/${digest}`;
}

function normalizeProjectId(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Research-to-Work project ID must be a string');
  const trimmed = value.trim();
  const slug = trimmed.startsWith('project/') ? trimmed.slice('project/'.length) : trimmed;
  if (!PROJECT_SLUG_RE.test(slug)) {
    throw new Error('Research-to-Work project ID must be a safe project slug');
  }
  return `project/${slug}`;
}

function receiptPath(vaultPath: string, projectSlug: string, flowId: string): string {
  const flowSegment = flowFileSegment(flowId, projectSlug);
  return join(vaultPath, RECEIPT_ROOT, projectSlug, 'runs', RECEIPT_NAMESPACE, `${flowSegment}.json`);
}

function flowFileSegment(flowId: unknown, projectSlug: string): string {
  if (typeof flowId !== 'string' || flowId.length > MAX_FIELD_LENGTH) {
    throw new Error('Research-to-Work flow ID must be a safe relative ID');
  }
  const fullMatch = /^research-to-work\/([a-z0-9]+(?:-[a-z0-9]+)*)\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/u.exec(flowId);
  if (fullMatch) {
    if (fullMatch[1] !== projectSlug) throw new Error('Research-to-Work flow ID project does not match the store project');
    return fullMatch[2]!;
  }
  if (SAFE_FLOW_SEGMENT_RE.test(flowId)) return flowId;
  throw new Error('Research-to-Work flow ID must be a safe relative ID');
}

function normalizeReceipt(
  value: ResearchToWorkFlowReceipt,
  canonicalProjectId: string,
  projectSlug: string,
): ResearchToWorkFlowReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Research-to-Work receipt must be an object');
  }
  if (value.schemaVersion !== SCHEMA_VERSION) throw new Error('Unsupported Research-to-Work receipt version');
  const flowId = typeof value.flowId === 'string' ? value.flowId : '';
  flowFileSegment(flowId, projectSlug);
  if (value.projectId !== canonicalProjectId) throw new Error('Research-to-Work receipt project ID does not match the store project');
  if (!Object.keys(NEXT_STAGE).includes(value.stage)) throw new Error(`Invalid Research-to-Work stage: ${String(value.stage)}`);

  const bounded: ResearchToWorkFlowReceipt = {
    schemaVersion: SCHEMA_VERSION,
    flowId,
    projectId: canonicalProjectId,
    stage: value.stage,
    inputFingerprint: boundedRequiredString(value.inputFingerprint, 'input fingerprint'),
    sourceId: boundedRequiredId(value.sourceId, 'source ID'),
    citations: boundedList(value.citations, MAX_CITATIONS, 'citations'),
    updatedAt: boundedRequiredString(value.updatedAt, 'updatedAt'),
  };

  for (const field of ['sourceRevision', 'ingestRunId', 'workItemId', 'workRunId', 'agentId'] as const) {
    const item = value[field];
    if (item !== undefined) bounded[field] = field === 'sourceRevision'
      ? boundedRequiredString(item, field)
      : boundedRequiredId(item, field);
  }
  for (const field of ['queryFingerprint', 'draftContentHash', 'promotionFingerprint', 'promotionReviewer', 'promotionTitleFingerprint', 'promotionSlug', 'leaveReceiptFingerprint', 'verificationFingerprint', 'lastOperation', 'nextAction'] as const) {
    const item = value[field];
    if (item !== undefined) bounded[field] = boundedText(item, field, MAX_FIELD_LENGTH);
  }
  if (value.failedStage !== undefined) {
    if (!Object.keys(NEXT_STAGE).includes(value.failedStage)) throw new Error('Invalid Research-to-Work failed stage');
    bounded.failedStage = value.failedStage;
  }
  for (const field of ['sourcePath', 'evidencePath', 'decisionPath', 'workRunPath', 'researchDraftPath', 'promotedKnowledgePath'] as const) {
    const item = value[field];
    if (item !== undefined) bounded[field] = safeRelativePath(item, field);
  }
  if (value.diagnostics !== undefined) {
    bounded.diagnostics = boundedList(value.diagnostics, MAX_DIAGNOSTICS, 'diagnostics');
  }
  return bounded;
}

function parseReceipt(value: unknown, canonicalProjectId: string): ResearchToWorkFlowReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Research-to-Work receipt');
  const candidate = value as ResearchToWorkFlowReceipt;
  const projectSlug = canonicalProjectId.slice('project/'.length);
  return normalizeReceipt(candidate, canonicalProjectId, projectSlug);
}

function assertSameIdentity(current: ResearchToWorkFlowReceipt, next: ResearchToWorkFlowReceipt): void {
  if (current.projectId !== next.projectId) throw new Error('Research-to-Work receipt project ID cannot change');
  if (current.inputFingerprint !== next.inputFingerprint) throw new Error('Research-to-Work input fingerprint cannot change');
}

function assertStageTransition(current: ResearchToWorkStage, next: ResearchToWorkStage): void {
  if (current === next) return;
  if (!NEXT_STAGE[current].includes(next)) {
    throw new Error(`Invalid Research-to-Work stage transition: ${current} -> ${next}`);
  }
}

function boundedRequiredId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value.trim()) || value.includes('..')) {
    throw new Error(`Research-to-Work ${label} must be a safe relative ID`);
  }
  return value.trim();
}

function boundedRequiredString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`Research-to-Work ${label} must be a string`);
  const normalized = redactAbsolutePaths(value.trim());
  if (!normalized || normalized.length > MAX_FIELD_LENGTH) throw new Error(`Research-to-Work ${label} exceeds its limit or is empty`);
  return normalized;
}

function boundedText(value: unknown, label: string, limit: number): string {
  if (typeof value !== 'string') throw new Error(`Research-to-Work ${label} must be a string`);
  return redactAbsolutePaths(value.trim()).slice(0, limit);
}

function boundedList(value: unknown, limit: number, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`Research-to-Work ${label} must be a list`);
  return value.slice(0, limit).map((item, index) => {
    if (typeof item !== 'string') throw new Error(`Research-to-Work ${label}[${index}] must be a string`);
    return redactAbsolutePaths(item.trim()).slice(0, MAX_FIELD_LENGTH);
  });
}

function safeRelativePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_LENGTH) {
    throw new Error(`Research-to-Work ${label} must be a bounded relative path`);
  }
  const normalized = value.trim();
  if (
    !normalized
    || normalized.includes('\\')
    || normalized.includes('\0')
    || normalized.startsWith('/')
    || /^[A-Za-z]:/u.test(normalized)
    || normalized.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new Error(`Research-to-Work ${label} must be a safe relative path`);
  }
  return normalized;
}

function redactAbsolutePaths(value: string): string {
  let sanitized = value.replace(
    /(^|[^\p{L}\p{N}_])file:\/\/[^\s"'`),\]}]+/gu,
    '$1[redacted-path]',
  );
  sanitized = sanitized.replace(
    /(^|[^\p{L}\p{N}_])[A-Za-z]:[\\/][^\s"'`),\]}]+/gu,
    '$1[redacted-path]',
  );
  sanitized = sanitized.replace(
    /(^|[^\p{L}\p{N}_])\\\\[^\\/\s"'`),\]}]+[\\/][^\s"'`),\]}]+/gu,
    '$1[redacted-path]',
  );
  sanitized = sanitized.replace(
    /(^|[^\p{L}\p{N}_])\/\/[^\s"'`),\]}]+/gu,
    (match: string, prefix: string, offset: number, source: string) => (
      /https?:$/iu.test(source.slice(0, offset + prefix.length))
        ? match
        : `${prefix}[redacted-path]`
    ),
  );
  return sanitized.replace(
    /(^|[^\p{L}\p{N}_/])\/(?!\/)[^\s"'`),\]}]+/gu,
    '$1[redacted-path]',
  );
}

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

export function createResearchToWorkCoordinator(
  catalog: OperationCatalog,
  receiptStore: ResearchToWorkFlowReceiptStore,
): ResearchToWorkCoordinator {
  const invoke = (operation: string, params: Record<string, unknown>) => catalog.invoke(operation, params);
  type PendingVerification = {
    summary: string;
    evidence: string[];
    knowledge: Record<string, unknown>;
  };
  const pendingVerifications = new Map<string, PendingVerification>();
  const replay = (receipt: ResearchToWorkFlowReceipt): ResearchToWorkResult => ({
    flowId: receipt.flowId,
    stage: receipt.stage,
    receipt,
    idempotentReplay: true,
  });
  const result = (receipt: ResearchToWorkFlowReceipt, extra: Record<string, unknown> = {}): ResearchToWorkResult => ({
    flowId: receipt.flowId,
    stage: receipt.stage,
    receipt,
    ...extra,
  });
  const fail = (flowId: string, stage: ResearchToWorkStage, error: unknown): never => {
    const message = boundedDiagnostic(error);
    try {
      const current = receiptStore.read(flowId);
      if (current && current.stage === stage && stage !== 'promoted') {
        receiptStore.update(flowId, stage, (item) => ({
          ...item,
          failedStage: stage,
          stage: 'failed',
          diagnostics: [...(item.diagnostics ?? []), message].slice(-MAX_DIAGNOSTICS),
          lastOperation: 'failed',
          nextAction: `Recovery required: retry ${stage} with the original bounded inputs; inspect before replaying owner effects.`,
          updatedAt: new Date().toISOString(),
        }));
      }
    } catch {
      // The original operation error is more useful than a receipt-write error.
    }
    throw new Error(message, { cause: error });
  };
  const requireReceipt = (flowId: string, stage: ResearchToWorkStage): ResearchToWorkFlowReceipt => {
    const receipt = receiptStore.read(flowId);
    if (!receipt) throw new Error(`Research-to-Work receipt not found: ${flowId}`);
    if (receipt.stage !== stage) {
      if (receipt.stage === 'promoted' || receipt.stage === 'awaiting_work' || receipt.stage === 'awaiting_verification' || receipt.stage === 'awaiting_promotion') {
        throw new Error(`Research-to-Work flow is already at ${receipt.stage}`);
      }
      throw new Error(`Research-to-Work flow expected stage ${stage}, found ${receipt.stage}`);
    }
    return receipt;
  };

  const start = async (input: ResearchToWorkStartInput): Promise<ResearchToWorkResult> => {
    const canonical = canonicalizeResearchToWorkStartInput(input);
    const provisionalFlowId = deriveResearchToWorkFlowId(canonical);
    const existing = receiptStore.read(provisionalFlowId);
    if (existing) {
      if (existing.inputFingerprint !== fingerprintResearchToWorkStartInput(canonical)) throw new Error('Research-to-Work start input fingerprint is stale');
      return replay(existing);
    }
    const sourceInputType = /^https?:\/\//u.test(canonical.sourceId) ? 'url' : 'vaultPath';
    if (sourceInputType === 'url' || canonical.sourceId.includes('/') || canonical.sourceId.endsWith('.md')) {
    const canonicalSourceId = sourceInputType === 'url'
      ? canonical.sourceId
      : canonical.sourceId.startsWith('vault:') ? canonical.sourceId : `vault:${canonical.sourceId}`;
    const deterministicSourceId = `src_${createHash('sha256').update(canonicalSourceId, 'utf8').digest('hex').slice(0, 12)}`;
    let knownSource: Record<string, unknown> | undefined;
    try {
      knownSource = asRecord(await invoke('source.get', { id: deterministicSourceId }));
    } catch {
      try {
        const listed = asRecord(await invoke('source.list', { project: canonical.projectId, inputType: sourceInputType }));
        const sources = Array.isArray(listed.sources) ? listed.sources : [];
        knownSource = sources
          .map((item) => item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : undefined)
          .find((item) => item?.input === canonical.sourceId || item?.canonical === canonicalSourceId);
      } catch {
        knownSource = undefined;
      }
    }
    if (knownSource) {
      const knownSourceId = textId(knownSource.id ?? knownSource.sourceId, 'source ID');
      const planned = asRecord(await invoke('source.ingest.plan', {
        id: knownSourceId,
        ...(input.selection ?? {}),
      }));
      const planRevision = canonicalSourceRevision(planned.sourceVersion ?? planned.sourceRevision ?? canonical.sourceRevision);
      const prior = receiptStore.read(deriveResearchToWorkFlowId({ ...canonical, sourceId: knownSourceId, sourceRevision: planRevision }));
      if (prior) return replay(prior);
    }
    }
    let resolved: Record<string, unknown>;
    try {
      resolved = asRecord(await invoke('project.context.resolve', { project: canonical.projectId }));
      const projectId = canonicalProjectId(resolved, canonical.projectId);
      const sourceInput = input.source ? asRecord(input.source) : {};
      const sourceParams: Record<string, unknown> = {
        ...sourceInput,
        project: projectId,
        ...(sourceInput.input === undefined && sourceInput.id === undefined ? { input: canonical.sourceId, inputType: sourceInputType } : {}),
      };
      const registered = asRecord(await invoke('source.register', sourceParams));
      const sourceId = textId(registered.id ?? registered.sourceId ?? canonical.sourceId, 'source ID');
      const planned = asRecord(await invoke('source.ingest.plan', {
        id: sourceId,
        ...(input.selection ?? {}),
      }));
      if (planned.status !== undefined && planned.status !== 'ready') throw new Error(`Ingest plan is not executable: ${String(planned.status)}`);
      const planRevision = canonicalSourceRevision(planned.sourceVersion ?? planned.sourceRevision ?? canonical.sourceRevision);
      const run = asRecord(await invoke('source.ingest.run', { id: sourceId, planId: textId(planned.planId, 'plan ID') }));
      const runRecord = asRecord(run.run ?? run);
      const runId = textId(runRecord.runId ?? run.runId, 'ingest run ID');
      const verified = asRecord(await invoke('source.ingest.verify', { runId }));
      const verifyRun = asRecord(verified.run ?? {});
      if (verified.verified !== true || (verifyRun.state !== undefined && verifyRun.state !== 'succeeded')) {
        throw new Error('Ingest Run did not pass verification');
      }
      const evidenceCandidate = verified.evidencePath
        ?? run.evidencePath
        ?? runRecord.evidencePath
        ?? evidencePathFromReceipts(sourceId, verified.receipts ?? run.receipts);
      const evidencePath = relativePath(evidenceCandidate, 'evidence path');
      const query = asRecord(await invoke('query.answer', {
        query: canonical.question,
        ...(input.selection ?? {}),
      }));
      const citations = citationPaths(query.citations);
      if (!hasEvidenceCitation(citations, evidencePath)) throw new Error('query.answer did not cite the local Evidence Note');
      const currentInput = { ...canonical, sourceId, sourceRevision: planRevision };
      const flowId = deriveResearchToWorkFlowId(currentInput);
      const prior = receiptStore.read(flowId);
      if (prior) return replay(prior);
      const persisted = receiptStore.write({
        schemaVersion: SCHEMA_VERSION,
        flowId,
        projectId,
        stage: 'awaiting_decision',
        inputFingerprint: fingerprintResearchToWorkInput(currentInput),
        sourceId,
        sourceRevision: planRevision,
        sourcePath: relativePath(registered.path ?? registered.notePath, 'source path'),
        ingestRunId: runId,
        evidencePath,
        queryFingerprint: queryFingerprint(query, canonical.question, citations),
        citations,
        lastOperation: 'query.answer',
        nextAction: 'Capture an explicit decision with decide.',
        updatedAt: new Date().toISOString(),
      });
      return result(persisted, {
        projectId,
        sourceId,
        ingestRunId: runId,
        ...query,
      });
    } catch (error) {
      if (!receiptStore.read(provisionalFlowId)) {
        try {
          receiptStore.write({
            schemaVersion: SCHEMA_VERSION,
            flowId: provisionalFlowId,
            projectId: canonical.projectId,
            stage: 'awaiting_decision',
            inputFingerprint: fingerprintResearchToWorkInput(canonical),
            sourceId: canonical.sourceId,
            sourceRevision: String(canonical.sourceRevision),
            citations: [],
            updatedAt: new Date().toISOString(),
          });
        } catch {
          // Preserve the original operation failure if a failure receipt cannot be created.
        }
      }
      return fail(provisionalFlowId, 'awaiting_decision', error);
    }
  };

  const decide = async (flowId: string, input: ResearchToWorkDecisionInput): Promise<ResearchToWorkResult> => {
    let current = receiptStore.read(flowId);
    if (!current) throw new Error(`Research-to-Work receipt not found: ${flowId}`);
    if (current.stage === 'failed' && current.failedStage === 'awaiting_decision') {
      receiptStore.update(flowId, 'failed', (item) => ({ ...item, stage: 'awaiting_decision', failedStage: undefined, updatedAt: new Date().toISOString() }));
      current = receiptStore.read(flowId)!;
    }
    if (current.stage === 'awaiting_work') return replay(current);
    const suppliedRevision = input.sourceRevision;
    if (current.stage !== 'awaiting_decision') throw new Error(`Research-to-Work flow expected stage awaiting_decision, found ${current.stage}`);
    if (suppliedRevision !== undefined && canonicalSourceRevision(suppliedRevision) !== current.sourceRevision) throw new Error('Source revision is stale');
    if (input.queryFingerprint !== undefined && input.queryFingerprint !== current.queryFingerprint) throw new Error('Query fingerprint is stale');
    if (!current.evidencePath || !current.ingestRunId) throw new Error('Research-to-Work evidence provenance is incomplete');
    const nextAction = requiredInputText(input.nextAction ?? firstListItem(input.actions), 'next action');
    const title = requiredInputText(input.title, 'decision title');
    const decisionFingerprint = fingerprintRecoveryValue({
      flowId,
      projectId: current.projectId,
      sourceId: current.sourceId,
      sourceRevision: current.sourceRevision,
      queryFingerprint: current.queryFingerprint,
      title,
      summary: input.summary,
      decision: input.decision,
      why: input.why,
      nextAction,
    });
    try {
      if (suppliedRevision !== undefined || input.queryFingerprint !== undefined) {
        const source = asRecord(await invoke('source.get', { id: current.sourceId }));
        const ownerRevision = canonicalSourceRevision(source.sourceRevision ?? source.sourceVersion ?? source.revision);
        if (ownerRevision !== current.sourceRevision) throw new Error('Source revision changed since research; decision capture is rejected');
        const refreshed = asRecord(await invoke('query.answer', {
          query: typeof input.question === 'string' ? input.question : current.sourceId,
        }));
        const refreshedCitations = citationPaths(refreshed.citations);
        if (queryFingerprint(refreshed, current.sourceId, refreshedCitations) !== current.queryFingerprint) {
          throw new Error('Query evidence changed since research; decision capture is rejected');
        }
        if (!hasEvidenceCitation(refreshedCitations, current.evidencePath)) throw new Error('Current query no longer cites the local Evidence Note');
      }
      let decisionPath = current.decisionPath;
      if (!decisionPath) {
        const refs = provenanceRefs(current);
        const captured = asRecord(await invoke('conversation.decision.capture', {
          project: current.projectId,
          idempotencyKey: decisionFingerprint,
          title,
          summary: input.summary,
          decision: input.decision,
          why: input.why,
          rejectedOptions: input.rejectedOptions,
          constraints: input.constraints,
          assumptions: input.assumptions,
          risks: input.risks,
          actions: input.actions,
          tags: input.tags,
          excerpts: input.excerpts,
          references: refs,
        }));
        decisionPath = relativePath(captured.path, 'decision path');
        receiptStore.update(flowId, 'awaiting_decision', (item) => ({
          ...item,
          decisionPath,
          nextAction,
          lastOperation: 'conversation.decision.capture',
          updatedAt: new Date().toISOString(),
        }));
      }
      const latest = receiptStore.read(flowId)!;
      let workItemId = latest.workItemId;
      let issueResult: Record<string, unknown> | undefined;
      if (!workItemId) {
        const refs = provenanceRefs(latest);
        issueResult = asRecord(await invoke('project.issue.create', {
          project: latest.projectId,
          idempotencyKey: decisionFingerprint,
          title,
          summary: input.summary,
          body: `${nextAction}\n\nProvenance: ${refs.join(', ')}`,
          state: 'todo',
          references: refs,
        }));
        workItemId = textId(issueResult.entity ?? issueResult.workItemId ?? issueResult.id, 'work item ID');
        if (!workItemId.startsWith(`${latest.projectId}/issue/`)) {
          const slug = textId(issueResult.slug, 'issue slug');
          workItemId = `${latest.projectId}/issue/${slug}`;
        }
      }
      const updated = receiptStore.update(flowId, 'awaiting_decision', (item) => ({
        ...item,
        decisionPath: latest.decisionPath,
        workItemId,
        lastOperation: 'project.issue.create',
        nextAction: 'Start the manual Work Run with startWork.',
        stage: 'awaiting_work',
        updatedAt: new Date().toISOString(),
      }));
      return result(updated, issueResult ? { issue: issueResult } : {});
    } catch (error) {
      return fail(flowId, 'awaiting_decision', error);
    }
  };

  const startWork = async (flowId: string, input: ResearchToWorkStartWorkInput): Promise<ResearchToWorkResult> => {
    const current = receiptStore.read(flowId);
    if (!current) throw new Error(`Research-to-Work receipt not found: ${flowId}`);
    if (current.stage === 'awaiting_verification') return replay(current);
    const awaiting = requireReceipt(flowId, 'awaiting_work');
    if (!awaiting.workItemId) throw new Error('Research-to-Work Work Item identity is missing');
    try {
      const slug = awaiting.workItemId.split('/').at(-1)!;
      const issue = asRecord(await invoke('project.issue.get', { project: awaiting.projectId, slug }));
      const issueView = asRecord(issue.issue ?? issue);
      const issueIdentity = issueView.entity ?? issueView.id ?? issueView.workItemId;
      if (issueView.projectId !== undefined && issueView.projectId !== awaiting.projectId) throw new Error('Work Item does not belong to the Project');
      if (issueIdentity !== undefined && issueIdentity !== awaiting.workItemId) throw new Error('Work Item identity does not belong to the Project');
      const agent = textId(input.agent ?? 'agent', 'agent');
      const started = asRecord(await invoke('workflow.agent.start', {
        project: awaiting.projectId,
        agent,
        role: input.role,
        host: input.host,
        objective: input.objective,
        issue: slug,
        transition_token: transitionToken(flowId, 'start'),
        provenance: provenanceRefs(awaiting),
        stage: input.stage ?? 'think',
        evidence: awaiting.citations,
        notes: input.notes,
      }));
      const workRunId = textId(started.workRunId, 'Work Run ID');
      const updated = receiptStore.update(flowId, 'awaiting_work', (item) => ({
        ...item,
        agentId: textId(started.agent ?? agent, 'agent'),
        workRunId,
        workRunPath: relativePath(started.runPath ?? started.path, 'Work Run path'),
        lastOperation: 'workflow.agent.start',
        nextAction: 'Submit explicit verification evidence with verify.',
        stage: 'awaiting_verification',
        updatedAt: new Date().toISOString(),
      }));
      return result(updated, { handoff: started });
    } catch (error) {
      return fail(flowId, 'awaiting_work', error);
    }
  };

  const verify = async (flowId: string, input: ResearchToWorkVerificationInput): Promise<ResearchToWorkResult> => {
    const current = receiptStore.read(flowId);
    if (!current) throw new Error(`Research-to-Work receipt not found: ${flowId}`);
    if (current.stage === 'awaiting_promotion') return replay(current);
    const awaiting = requireReceipt(flowId, 'awaiting_verification');
    if (!awaiting.workItemId || !awaiting.workRunId || !awaiting.agentId) throw new Error('Research-to-Work Work Run provenance is incomplete');
    const resumeMode = input.resume === true;
    const pending = resumeMode ? pendingVerifications.get(flowId) : undefined;
    if (resumeMode && !pending) {
      throw new Error('Original verification input is unavailable; provide verify summary and evidence again');
    }
    const evidence = pending ? [...pending.evidence] : explicitEvidence(input.evidence);
    const summary = pending ? pending.summary : requiredInputText(input.summary, 'verification summary');
    const verificationFingerprint = fingerprintRecoveryValue({ summary, evidence });
    if (!resumeMode && awaiting.verificationFingerprint && awaiting.verificationFingerprint !== verificationFingerprint) {
      throw new Error('Verification fingerprint is stale');
    }
    let knowledge = pending?.knowledge ?? (input.knowledge ? asRecord(input.knowledge) : {});
    if (!resumeMode) {
      if (pendingVerifications.size >= 64) {
        const oldest = pendingVerifications.keys().next().value;
        if (typeof oldest === 'string') pendingVerifications.delete(oldest);
      }
      knowledge = boundedKnowledge(knowledge);
      pendingVerifications.set(flowId, { summary, evidence: [...evidence], knowledge });
    }
    try {
      const stored = receiptStore.update(flowId, 'awaiting_verification', (item) => ({
        ...item,
        ...(item.verificationFingerprint ? {} : { verificationFingerprint }),
        lastOperation: item.lastOperation,
        updatedAt: new Date().toISOString(),
      }));
      let leaveResult: Record<string, unknown> | undefined;
      if (stored.leaveReceiptFingerprint === 'outcome-unknown') {
        throw new Error('Work Run leave outcome-unknown; inspect before retrying');
      }
      if (!stored.leaveReceiptFingerprint) {
        const material = {
          schemaVersion: 'work-run-output/v1',
          projectId: stored.projectId,
          workItemId: stored.workItemId,
          workRunId: stored.workRunId,
          outputClass: 'work-state-transition',
          payload: { operation: 'project.issue.update', params: { project: stored.projectId, slug: stored.workItemId!.split('/').at(-1), state: 'done' } },
          citations: [...new Set([...stored.citations, ...evidence])].slice(0, MAX_CITATIONS),
          provenance: provenanceChain(stored),
          producedAt: new Date().toISOString(),
        };
        const output = { ...material, fingerprint: fingerprintRecoveryValue(material) };
        leaveResult = asRecord(await invoke('workflow.agent.leave', {
          project: stored.projectId,
          mode: 'complete',
          agent: stored.agentId,
          summary,
          work_run_id: stored.workRunId,
          target_state: 'completed',
          transition_token: transitionToken(flowId, 'verify'),
          submission: { schemaVersion: 'work-run-output-submission/v1', result: 'output', output, quarantine: null },
        }));
        const route = asRecord(leaveResult.outputRoute);
        if (route.state === 'outcome-unknown') {
          receiptStore.update(flowId, 'awaiting_verification', (item) => ({
            ...item,
            leaveReceiptFingerprint: 'outcome-unknown',
            lastOperation: 'workflow.agent.leave',
            nextAction: 'Inspect the Work Run outcome before any retry.',
            updatedAt: new Date().toISOString(),
          }));
          throw new Error('Work Run leave outcome-unknown; inspect before retrying');
        }
        const leaveReceipt = leaveResult.receipt === undefined ? {} : asRecord(leaveResult.receipt);
        const leaveReceiptFingerprint = typeof route.fingerprint === 'string'
          ? boundedText(route.fingerprint, 'leave receipt fingerprint', 256)
          : typeof leaveReceipt.fingerprint === 'string'
            ? boundedText(leaveReceipt.fingerprint, 'leave receipt fingerprint', 256)
            : output.fingerprint;
        receiptStore.update(flowId, 'awaiting_verification', (item) => ({
          ...item,
          leaveReceiptFingerprint,
          lastOperation: 'workflow.agent.leave',
          updatedAt: new Date().toISOString(),
        }));
      }
      const latest = receiptStore.read(flowId)!;
      const recordId = `research-to-work-${latest.flowId.split('/').at(-1)!}`;
      const provenance = provenanceChain(latest);
      const sources = [
        ...provenance,
        `source:${latest.sourcePath ?? latest.sourceId}`,
        `evidence:${latest.evidencePath}`,
        `query-fingerprint:${latest.queryFingerprint ?? ''}`,
        `decision-path:${latest.decisionPath ?? ''}`,
        `work-item-id:${latest.workItemId ?? ''}`,
        `work-run-id:${latest.workRunId ?? ''}`,
      ].filter((item) => item.endsWith(':') === false).slice(0, MAX_CITATIONS + 8);
      const saved = asRecord(await invoke('memory.research.record.save', {
        project: latest.projectId,
        recordId,
        sources,
        observations: [summary, ...evidence, knowledge.summary, knowledge.body].filter((item): item is string => typeof item === 'string' && item.trim().length > 0),
        decisions: knowledge.decision ? [knowledge.decision] : undefined,
        uncertainties: knowledge.uncertainties,
        nextHandoff: 'A person reviewer must explicitly promote this draft.',
        reviewStatus: 'draft',
      }));
      const record = asRecord(saved.record);
      const draftContentHash = boundedRequiredString(record.contentHash ?? saved.contentHash, 'draft content hash');
      const updated = receiptStore.update(flowId, 'awaiting_verification', (item) => ({
        ...item,
        researchDraftPath: relativePath(saved.path, 'research draft path'),
        draftContentHash,
        lastOperation: 'memory.research.record.save',
        nextAction: 'A person reviewer must call promote.',
        stage: 'awaiting_promotion',
        updatedAt: new Date().toISOString(),
      }));
      pendingVerifications.delete(flowId);
      return result(updated, leaveResult ? { leave: leaveResult, draft: saved } : { draft: saved });
    } catch (error) {
      return fail(flowId, 'awaiting_verification', error);
    }
  };

  const promote = async (flowId: string, input: ResearchToWorkPromotionInput): Promise<ResearchToWorkResult> => {
    const current = receiptStore.read(flowId);
    if (!current) throw new Error(`Research-to-Work receipt not found: ${flowId}`);
    if (current.stage === 'promoted') return replay(current);
    const awaiting = requireReceipt(flowId, 'awaiting_promotion');
    if (!awaiting.draftContentHash || input.expectedContentHash !== awaiting.draftContentHash) throw new Error('Research draft content hash is stale');
    if (!/^person:[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(input.reviewer)) throw new Error('Promotion reviewer must be person:<name>');
    const title = requiredInputText(input.title, 'promotion title');
    const slug = requiredInputText(input.slug, 'promotion slug');
    if (!PROMOTION_SLUG_RE.test(slug) || slug.length > 128) throw new Error('Promotion slug must be a safe lowercase kebab-case segment');
    if (awaiting.promotionReviewer && awaiting.promotionReviewer !== input.reviewer) throw new Error('Promotion reviewer replay input changed');
    if (awaiting.promotionTitleFingerprint && awaiting.promotionTitleFingerprint !== sha256(title)) throw new Error('Promotion title replay input changed');
    if (awaiting.promotionSlug && awaiting.promotionSlug !== slug) throw new Error('Promotion slug replay input changed');
    try {
      const prepared = receiptStore.update(flowId, 'awaiting_promotion', (item) => ({
        ...item,
        promotionReviewer: input.reviewer,
        promotionTitleFingerprint: sha256(title),
        promotionSlug: slug,
        updatedAt: new Date().toISOString(),
      }));
      const promoted = asRecord(await invoke('memory.project.knowledge.promote', {
        project: prepared.projectId,
        recordId: prepared.researchDraftPath?.split('/').at(-1)?.replace(/\.json$/u, '') ?? '',
        expectedContentHash: prepared.draftContentHash,
        reviewer: prepared.promotionReviewer,
        title,
        slug,
        citations: prepared.citations,
        apply: true,
      }));
      const promotion = asRecord(promoted.receipt);
      const updated = receiptStore.update(flowId, 'awaiting_promotion', (item) => ({
        ...item,
        promotedKnowledgePath: relativePath(promoted.path, 'promoted knowledge path'),
        promotionFingerprint: boundedRequiredString(promotion.fingerprint ?? promoted.fingerprint ?? sha256(JSON.stringify(promoted)), 'promotion fingerprint'),
        lastOperation: 'memory.project.knowledge.promote',
        nextAction: 'Flow promoted; inspect for the replay receipt.',
        stage: 'promoted',
        updatedAt: new Date().toISOString(),
      }));
      return result(updated, { promotion: promoted });
    } catch (error) {
      return fail(flowId, 'awaiting_promotion', error);
    }
  };
  const inspect = async (flowId: string): Promise<ResearchToWorkResult> => {
    const current = receiptStore.read(flowId);
    if (!current) throw new Error(`Research-to-Work receipt not found: ${flowId}`);
    const records: Record<string, unknown> = {};
    const diagnostics: string[] = [...(current.diagnostics ?? [])];
    const read = async (key: string, operation: string, params: Record<string, unknown>) => {
      try {
        const value = await invoke(operation, params);
        records[key] = value && typeof value === 'object' && !Array.isArray(value) && typeof params.path === 'string' && (value as Record<string, unknown>).path === undefined
          ? { ...(value as Record<string, unknown>), path: params.path }
          : value;
      } catch (error) { diagnostics.push(boundedDiagnostic(error)); }
    };
    await read('source', 'source.get', { id: current.sourceId });
    if (current.ingestRunId) await read('ingest', 'source.ingest.inspect', { runId: current.ingestRunId });
    if (current.evidencePath) await read('evidence', 'vault.read', { path: current.evidencePath });
    if (current.decisionPath) await read('decision', 'conversation.decision.get', { path: current.decisionPath });
    if (current.workItemId) await read('issue', 'project.issue.get', { project: current.projectId, slug: current.workItemId.split('/').at(-1) });
    if (current.workRunId && current.agentId) await read('workRun', 'workflow.agent.doctor', { project: current.projectId, agent: current.agentId, work_run_id: current.workRunId });
    if (current.researchDraftPath) await read('draft', 'vault.read', { path: current.researchDraftPath });
    if (current.promotedKnowledgePath) await read('promotedKnowledge', 'vault.read', { path: current.promotedKnowledgePath });
    for (const [key, path] of [
      ['decision', current.decisionPath],
      ['draft', current.researchDraftPath],
      ['promotedKnowledge', current.promotedKnowledgePath],
    ] as const) {
      if (!path) diagnostics.push(`missing_${key}_path`);
    }
    if (!current.evidencePath) diagnostics.push('missing_evidence_path');
    if (!current.queryFingerprint) diagnostics.push('missing_query_fingerprint');
    records.diagnostics = { flowId: current.flowId, items: diagnostics.slice(-MAX_DIAGNOSTICS) };
    records.nextAction = { flowId: current.flowId, value: current.nextAction };
    return result({ ...current, diagnostics: diagnostics.slice(-MAX_DIAGNOSTICS) }, { records, diagnostics: diagnostics.slice(-MAX_DIAGNOSTICS) });
  };
  const resume = async (flowId: string): Promise<ResearchToWorkResult> => {
    const current = receiptStore.read(flowId);
    if (!current) throw new Error(`Research-to-Work receipt not found: ${flowId}`);
    if (current.stage === 'promoted') return inspect(flowId);
    if (current.stage === 'failed') {
      const failedStage = current.failedStage ?? 'awaiting_decision';
      if (failedStage === 'awaiting_verification' && pendingVerifications.has(flowId)) {
        receiptStore.update(flowId, 'failed', (item) => ({ ...item, stage: 'awaiting_verification', failedStage: undefined, updatedAt: new Date().toISOString() }));
        return verify(flowId, { agent: current.agentId, summary: '', evidence: [], resume: true });
      }
      return result(current, {
        recovery: {
          status: failedStage === 'awaiting_promotion' ? 'inspect_required' : 'input_required',
          failedStage,
          required: failedStage === 'awaiting_decision' ? ['title', 'nextAction'] : failedStage === 'awaiting_verification' ? ['summary', 'evidence'] : [],
          message: current.nextAction ?? `Previous ${failedStage} attempt failed; inspect diagnostics before retrying.`,
        },
      });
    }
    if (current.stage === 'awaiting_decision' && current.decisionPath && current.nextAction) {
      return decide(flowId, { title: current.nextAction, nextAction: current.nextAction });
    }
    if (current.stage === 'awaiting_work' && current.workItemId && current.agentId) {
      return startWork(flowId, { agent: current.agentId, objective: current.nextAction });
    }
    if (
      current.stage === 'awaiting_verification'
      && current.leaveReceiptFingerprint
      && current.leaveReceiptFingerprint !== 'outcome-unknown'
      && current.verificationFingerprint
    ) {
      if (!pendingVerifications.has(flowId)) {
        return result(current, {
          recovery: {
            status: 'input_required',
            required: ['summary', 'evidence'],
            message: 'Leave succeeded but verification draft input is unavailable in this process; provide verify summary and evidence again.',
          },
        });
      }
      return verify(flowId, { agent: current.agentId, summary: '', evidence: [], resume: true });
    }
    if (current.stage === 'awaiting_promotion') return inspect(flowId);
    return inspect(flowId);
  };

  return { start, decide, startWork, verify, promote, inspect, resume };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Research-to-Work operation returned an invalid object');
  return value as Record<string, unknown>;
}

function canonicalProjectId(value: Record<string, unknown>, fallback: string): string {
  const project = value.project;
  const candidate = value.projectId ?? (
    project && typeof project === 'object' && !Array.isArray(project)
      ? (project as Record<string, unknown>).projectId
      : undefined
  );
  return normalizeProjectId(typeof candidate === 'string' ? candidate : fallback);
}
function transitionToken(flowId: string, stage: string): string {
  const digest = sha256(flowId).slice('sha256:'.length, 'sha256:'.length + 32);
  return `research-to-work:${stage}:${digest}`;
}

function textId(value: unknown, label: string): string {
  return boundedRequiredId(value, label);
}

function relativePath(value: unknown, label: string): string {
  return safeRelativePath(value, label);
}

function requiredInputText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Research-to-Work ${label} must not be empty`);
  return value.trim().slice(0, MAX_FIELD_LENGTH);
}

function firstListItem(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : undefined;
}

function explicitEvidence(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error('Research-to-Work verification evidence must be non-empty');
  }
  return value.map((item) => item.trim()).slice(0, MAX_CITATIONS);
}

function boundedKnowledge(value: Record<string, unknown>): Record<string, unknown> {
  const bounded: Record<string, unknown> = {};
  for (const field of ['title', 'summary', 'body', 'decision'] as const) {
    if (typeof value[field] === 'string') bounded[field] = boundedText(value[field], `knowledge ${field}`, MAX_FIELD_LENGTH);
  }
  if (Array.isArray(value.uncertainties)) bounded.uncertainties = boundedList(value.uncertainties, MAX_CITATIONS, 'knowledge uncertainties');
  return bounded;
}

function citationPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (typeof item === 'string') return item.trim();
    if (item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>).path === 'string') return ((item as Record<string, unknown>).path as string).trim();
    return '';
  }).filter(Boolean).slice(0, MAX_CITATIONS);
}
function evidencePathFromReceipts(sourceId: string, value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const eligible: Array<{ operation: string; digest: string }> = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const receipt = item as Record<string, unknown>;
    const operation = typeof receipt.operation === 'string' ? receipt.operation : '';
    if (operation !== 'materialize' && operation !== 'derive') continue;
    const digests = Array.isArray(receipt.outputDigests) ? receipt.outputDigests : [];
    const digest = digests.find((candidate): candidate is string => typeof candidate === 'string' && candidate.startsWith('sha256:'));
    if (digest) eligible.push({ operation, digest });
  }
  const selected = eligible.find((item) => item.operation === 'materialize') ?? eligible.find((item) => item.operation === 'derive');
  if (!selected) return undefined;
  const safeSource = sourceId.replace(/[^A-Za-z0-9._-]/gu, '-');
  return `00-Inbox/Evidence/${safeSource}-${selected.digest.slice('sha256:'.length, 'sha256:'.length + 12)}.md`;
}

function hasEvidenceCitation(citations: string[], evidencePath: string): boolean {
  return citations.some((citation) => citation === evidencePath || citation.startsWith(`${evidencePath}#`));
}

function provenanceRefs(receipt: ResearchToWorkFlowReceipt): string[] {
  return [...new Set([
    `source:${receipt.sourceId}`,
    ...(receipt.ingestRunId ? [`ingest:${receipt.ingestRunId}`] : []),
    ...(receipt.sourcePath ? [receipt.sourcePath] : []),
    ...(receipt.evidencePath ? [receipt.evidencePath] : []),
    ...receipt.citations,
    ...(receipt.decisionPath ? [receipt.decisionPath] : []),
    ...(receipt.workItemId ? [receipt.workItemId] : []),
    ...(receipt.workRunId ? [receipt.workRunId] : []),
  ])].slice(0, MAX_CITATIONS);
}
function provenanceChain(receipt: ResearchToWorkFlowReceipt): string[] {
  return [...new Set([
    `source:${receipt.sourceId}`,
    ...(receipt.sourcePath ? [`source-path:${receipt.sourcePath}`] : []),
    ...(receipt.ingestRunId ? [`ingest:${receipt.ingestRunId}`] : []),
    ...(receipt.evidencePath ? [`evidence:${receipt.evidencePath}`] : []),
    ...(receipt.queryFingerprint ? [`query-fingerprint:${receipt.queryFingerprint}`] : []),
    ...receipt.citations,
    ...(receipt.decisionPath ? [`decision-path:${receipt.decisionPath}`] : []),
    ...(receipt.workItemId ? [`work-item-id:${receipt.workItemId}`] : []),
    ...(receipt.workRunId ? [`work-run-id:${receipt.workRunId}`] : []),
  ])].slice(0, MAX_CITATIONS);
}
function queryFingerprint(query: Record<string, unknown>, question: string, citations: string[]): string {
  const trace = query.trace && typeof query.trace === 'object' && !Array.isArray(query.trace)
    ? query.trace as Record<string, unknown>
    : {};
  return typeof trace.fingerprint === 'string'
    ? trace.fingerprint
    : typeof query.traceFingerprint === 'string'
      ? query.traceFingerprint
      : sha256(JSON.stringify({ question, citations }));
}

function fingerprintResearchToWorkInput(input: ResearchToWorkStartInput): string {
  return fingerprintResearchToWorkStartInput(input);
}

function boundedDiagnostic(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactAbsolutePaths(message).slice(0, MAX_FIELD_LENGTH) || 'Research-to-Work operation failed';
}
function atomicJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  try {
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}
