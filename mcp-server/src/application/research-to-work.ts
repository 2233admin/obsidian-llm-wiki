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
  ingestRunId?: string;
  evidencePath?: string;
  queryFingerprint?: string;
  citations: string[];
  decisionPath?: string;
  workItemId?: string;
  workRunId?: string;
  researchDraftPath?: string;
  promotedKnowledgePath?: string;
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
}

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
const MAX_FIELD_LENGTH = 512;
const MAX_PATH_LENGTH = 1024;
const MAX_CITATIONS = 64;
const MAX_DIAGNOSTICS = 32;
const MAX_START_QUESTION_LENGTH = 2048;

export function createResearchToWorkReceiptStore(
  vaultPath: string,
  projectId: string,
): ResearchToWorkFlowReceiptStore {
  const canonicalProjectId = normalizeProjectId(projectId);
  const projectSlug = canonicalProjectId.slice('project/'.length);

  return {
    read(flowId) {
      const path = receiptPath(vaultPath, projectSlug, flowId);
      if (!existsSync(path)) return undefined;
      return parseReceipt(JSON.parse(readFileSync(path, 'utf8')) as unknown, canonicalProjectId);
    },

    write(receipt) {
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
    },

    update(flowId, expectedStage, updater) {
      const current = this.read(flowId);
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
      const path = receiptPath(vaultPath, projectSlug, current.flowId);
      atomicJson(path, bounded);
      return bounded;
    },
  };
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

  for (const field of ['ingestRunId', 'workItemId', 'workRunId'] as const) {
    const item = value[field];
    if (item !== undefined) bounded[field] = boundedRequiredId(item, field);
  }
  for (const field of ['queryFingerprint', 'lastOperation', 'nextAction'] as const) {
    const item = value[field];
    if (item !== undefined) bounded[field] = boundedText(item, field, MAX_FIELD_LENGTH);
  }
  for (const field of ['evidencePath', 'decisionPath', 'researchDraftPath', 'promotedKnowledgePath'] as const) {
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
