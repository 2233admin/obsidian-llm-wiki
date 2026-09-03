import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';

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
  question?: string;
  querySelection?: Record<string, unknown>;
  queryFingerprint?: string;
  citationBasisFingerprint?: string;
  citations: string[];
  decisionPath?: string;
  decisionFingerprint?: string;
  decisionStagingPath?: string;
  workItemId?: string;
  workRunId?: string;
  workRunPath?: string;
  workStagingPath?: string;
  workInputFingerprint?: string;
  agentId?: string;
  researchDraftPath?: string;
  draftContentHash?: string;
  verificationStagingPath?: string;
  promotedKnowledgePath?: string;
  promotionStagingPath?: string;
  promotionFingerprint?: string;
  promotionReviewer?: string;
  promotionTitleFingerprint?: string;
  promotionSlug?: string;
  leaveReceiptFingerprint?: string;
  verificationFingerprint?: string;
  startStagingPath?: string;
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
const DECISION_INPUT_KEYS = new Set([
  'title',
  'summary',
  'decision',
  'why',
  'nextAction',
  'actions',
  'rejectedOptions',
  'constraints',
  'assumptions',
  'risks',
  'tags',
  'excerpts',
  'sourceRevision',
  'queryFingerprint',
]);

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
export interface ResearchToWorkStageInputStore {
  writeStageInput?: (flowId: string, stage: ResearchToWorkStage, value: Record<string, unknown>) => string;
  readStageInput?: (flowId: string, stage: ResearchToWorkStage) => Record<string, unknown> | undefined;
  clearStageInput?: (flowId: string, stage: ResearchToWorkStage) => void;
}
export interface ResearchToWorkFlowReceiptStore extends ResearchToWorkStageInputStore {
  read(flowId: string): ResearchToWorkFlowReceipt | undefined;
  write(receipt: ResearchToWorkFlowReceipt): ResearchToWorkFlowReceipt;
  update(
    flowId: string,
    expectedStage: ResearchToWorkStage,
    updater: (current: ResearchToWorkFlowReceipt) => ResearchToWorkFlowReceipt,
  ): ResearchToWorkFlowReceipt;
  remove?: (flowId: string, expectedInputFingerprint: string) => boolean;
  prepareAlias?: (flowId: string, expectedInputFingerprint: string, targetFlowId: string, targetInputFingerprint: string) => void;
  recoverAlias?: (flowId: string, expectedInputFingerprint: string) => ResearchToWorkFlowReceipt | undefined;
}

export const NEXT_STAGE: Record<ResearchToWorkStage, ResearchToWorkStage[]> = {
  awaiting_decision: ['awaiting_work', 'failed'],
  awaiting_work: ['awaiting_verification', 'failed'],
  awaiting_verification: ['awaiting_promotion', 'failed'],
  awaiting_promotion: ['promoted', 'failed'],
  failed: ['awaiting_decision', 'awaiting_work', 'awaiting_verification', 'awaiting_promotion'],
  promoted: [],
};
const RECOVERABLE_STAGES: ResearchToWorkStage[] = [
  'awaiting_decision',
  'awaiting_work',
  'awaiting_verification',
  'awaiting_promotion',
];

const RECEIPT_ROOT = '01-Projects';
const RECEIPT_NAMESPACE = 'research-to-work';
const SCHEMA_VERSION = 'research-to-work/v1' as const;
const SENSITIVE_SELECTION_KEY_RE = /(?:^|[-_.])(?:api[-_]?key|api[-_]?token|api[-_]?secret|access[-_]?key(?:id)?|access[-_]?token|refresh[-_]?token|auth(?:entication|orization)?[-_]?token|authorization[-_]?header|bearer[-_]?token|client[-_]?secret|aws[-_]?(?:secret[-_]?access[-_]?key|access[-_]?key[-_]?id)|session[-_]?token|oauth[-_]?token|secret(?:name|value|key)?|token(?:name|value)?|jwt|headers?|password|passwd|authorization|cookie|credentials?|private[-_]?key|db[-_]?password|github[-_]?token|openai[-_]?api[-_]?key|signing[-_]?key|encryption[-_]?key|npm[-_]?token|basic[-_]?auth)(?:$|[-_.])/iu;
const SENSITIVE_SELECTION_COMPOUND_RE = /(?:apikey|apitoken|apisecret|accesskey|accesstoken|refreshtoken|authtoken|authorizationheader|bearertoken|clientsecret|awssecretaccesskey|awsaccesskeyid|awssessiontoken|sessiontoken|oauthtoken|secret(?:name|value|key)?|token(?:name|value)?|jwt|headers?|password|passwd|authorization|cookie|credentials?|privatekey|dbpassword|githubtoken|openaikey|openaapikey|signingkey|encryptionkey|npmtoken|basicauth)/iu;
const PROJECT_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/u;
const SAFE_FLOW_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const PROMOTION_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const MAX_FIELD_LENGTH = 512;
const MAX_PATH_LENGTH = 1024;
const MAX_CITATIONS = 16;
const MAX_DIAGNOSTICS = 32;
const MAX_START_QUESTION_LENGTH = 2048;
const MAX_STAGE_INPUT_BYTES = 32 * 1024;
const LOCK_METADATA_NAME = 'owner.json';
const LOCK_WAIT_MS = 5000;
const LOCK_POLL_MS = 5;
const LOCK_TTL_MS = 30_000;

export function createResearchToWorkReceiptStore(
  vaultPath: string,
  projectId: string,
): ResearchToWorkFlowReceiptStore {
  const canonicalProjectId = normalizeProjectId(projectId);
  const projectSlug = canonicalProjectId.slice('project/'.length);

  const lock = <T>(flowId: string, fn: () => T): T => {
    const path = receiptPath(vaultPath, projectSlug, flowId);
    return withReceiptLock(vaultPath, `${path}.flow`, fn);
  };
  return {
    read(flowId) {
      const path = receiptPath(vaultPath, projectSlug, flowId);
      if (!existsSync(path)) return undefined;
      const current = parseReceipt(JSON.parse(readFileSync(path, 'utf8')) as unknown, canonicalProjectId);
      assertRequestedFlowIdentity(current, flowId);
      return current;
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
      return withReceiptLock(vaultPath, `${path}.flow`, () => {
        const current = existsSync(path)
          ? parseReceipt(JSON.parse(readFileSync(path, 'utf8')) as unknown, canonicalProjectId)
          : undefined;
        if (current) assertRequestedFlowIdentity(current, flowId);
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
    remove(flowId, expectedInputFingerprint) {
      const path = receiptPath(vaultPath, projectSlug, flowId);
      return withReceiptLock(vaultPath, `${path}.flow`, () => {
        if (!existsSync(path)) return false;
        const current = parseReceipt(JSON.parse(readFileSync(path, 'utf8')) as unknown, canonicalProjectId);
        assertRequestedFlowIdentity(current, flowId);
        if (current.inputFingerprint !== expectedInputFingerprint
          || (current.stage !== 'awaiting_decision' && !(current.stage === 'failed' && current.failedStage === 'awaiting_decision'))) return false;
        const failedInputPath = `${path}.failed.input.json`;
        assertReceiptPathSafe(vaultPath, failedInputPath);
        if (existsSync(failedInputPath)) {
          parseStageInputPayload(JSON.parse(readFileSync(failedInputPath, 'utf8')) as unknown, flowId, false);
        }
        rmSync(path, { force: true });
        rmSync(failedInputPath, { force: true });
        return true;
      });
    },
    prepareAlias(flowId, expectedInputFingerprint, targetFlowId, targetInputFingerprint) {
      if (flowId === targetFlowId) throw new Error('Research-to-Work alias cannot target its own flow ID');
      const targetSegment = flowFileSegment(targetFlowId, projectSlug);
      if (targetFlowId !== `${RECEIPT_NAMESPACE}/${projectSlug}/${targetSegment}`) {
        throw new Error('Research-to-Work alias target flow ID must be canonical');
      }
      const canonicalTargetInputFingerprint = boundedRequiredString(targetInputFingerprint, 'alias target fingerprint');
      const sourcePath = receiptPath(vaultPath, projectSlug, flowId);
      const markerPath = `${sourcePath}.alias.json`;
      assertReceiptPathSafe(vaultPath, markerPath);
      withReceiptLock(vaultPath, `${sourcePath}.flow`, () => {
        const current = existsSync(sourcePath)
          ? parseReceipt(JSON.parse(readFileSync(sourcePath, 'utf8')) as unknown, canonicalProjectId)
          : undefined;
        if (!current || current.flowId !== flowId || current.inputFingerprint !== expectedInputFingerprint || current.stage !== 'awaiting_decision') {
          throw new Error('Research-to-Work provisional receipt changed; alias reconciliation is rejected');
        }
        const targetPath = receiptPath(vaultPath, projectSlug, targetFlowId);
        if (existsSync(targetPath)) {
          const target = parseReceipt(JSON.parse(readFileSync(targetPath, 'utf8')) as unknown, canonicalProjectId);
          if (target.flowId !== targetFlowId || target.inputFingerprint !== canonicalTargetInputFingerprint) {
            throw new Error('Research-to-Work alias target identity is invalid');
          }
        }
        atomicJson(markerPath, { flowId, expectedInputFingerprint, targetFlowId, targetInputFingerprint: canonicalTargetInputFingerprint });
      });
    },
    recoverAlias(flowId, expectedInputFingerprint) {
      const sourcePath = receiptPath(vaultPath, projectSlug, flowId);
      const markerPath = `${sourcePath}.alias.json`;
      assertReceiptPathSafe(vaultPath, markerPath);
      return withReceiptLock(vaultPath, `${sourcePath}.flow`, () => {
        if (!existsSync(markerPath)) return undefined;
        let marker: { flowId?: unknown; expectedInputFingerprint?: unknown; targetFlowId?: unknown; targetInputFingerprint?: unknown };
        try {
          marker = JSON.parse(readFileSync(markerPath, 'utf8')) as typeof marker;
        } catch {
          throw new Error('Research-to-Work alias marker is malformed');
        }
        const canonicalTargetSegment = flowFileSegment(marker.targetFlowId, projectSlug);
        const canonicalTargetFlowId = `${RECEIPT_NAMESPACE}/${projectSlug}/${canonicalTargetSegment}`;
        const canonicalTargetInputFingerprint = boundedRequiredString(marker.targetInputFingerprint, 'alias target fingerprint');
        if (marker.flowId !== flowId || marker.expectedInputFingerprint !== expectedInputFingerprint
          || marker.targetFlowId === flowId || marker.targetFlowId !== canonicalTargetFlowId
          || marker.targetInputFingerprint !== canonicalTargetInputFingerprint) {
          throw new Error('Research-to-Work alias marker identity is invalid');
        }
        const targetPath = receiptPath(vaultPath, projectSlug, canonicalTargetFlowId);
        if (!existsSync(targetPath)) {
          const failedInputPath = `${sourcePath}.failed.input.json`;
          assertReceiptPathSafe(vaultPath, failedInputPath);
          if (existsSync(sourcePath)) {
            const source = parseReceipt(JSON.parse(readFileSync(sourcePath, 'utf8')) as unknown, canonicalProjectId);
            if (source.flowId !== flowId || source.inputFingerprint !== expectedInputFingerprint
              || (source.stage !== 'awaiting_decision' && !(source.stage === 'failed' && source.failedStage === 'awaiting_decision'))) {
              throw new Error('Research-to-Work provisional receipt changed; reconciliation is rejected');
            }
            if (existsSync(failedInputPath)) {
              parseStageInputPayload(JSON.parse(readFileSync(failedInputPath, 'utf8')) as unknown, flowId, false);
            }
            if (source.stage === 'awaiting_decision') {
              atomicJson(markerPath, { flowId, expectedInputFingerprint, targetFlowId: canonicalTargetFlowId, targetInputFingerprint: canonicalTargetInputFingerprint });
              atomicJson(sourcePath, {
                ...source,
                stage: 'failed',
                failedStage: 'awaiting_decision',
                lastOperation: 'alias-recovery-pending-target',
                updatedAt: new Date().toISOString(),
              });
            }
          } else {
            if (existsSync(failedInputPath)) {
              parseStageInputPayload(JSON.parse(readFileSync(failedInputPath, 'utf8')) as unknown, flowId, false);
            }
            rmSync(failedInputPath, { force: true });
            rmSync(markerPath, { force: true });
          }
          return undefined;
        }
        const target = parseReceipt(JSON.parse(readFileSync(targetPath, 'utf8')) as unknown, canonicalProjectId);
        if (target.flowId !== canonicalTargetFlowId || target.inputFingerprint !== canonicalTargetInputFingerprint) {
          throw new Error('Research-to-Work alias target changed; reconciliation is rejected');
        }
        const failedInputPath = `${sourcePath}.failed.input.json`;
        assertReceiptPathSafe(vaultPath, failedInputPath);
        if (existsSync(sourcePath)) {
          const source = parseReceipt(JSON.parse(readFileSync(sourcePath, 'utf8')) as unknown, canonicalProjectId);
          if (source.flowId !== flowId || source.inputFingerprint !== expectedInputFingerprint
            || (source.stage !== 'awaiting_decision' && !(source.stage === 'failed' && source.failedStage === 'awaiting_decision'))) {
            throw new Error('Research-to-Work provisional receipt changed; reconciliation is rejected');
          }
          if (existsSync(failedInputPath)) {
            parseStageInputPayload(JSON.parse(readFileSync(failedInputPath, 'utf8')) as unknown, flowId, false);
          }
          rmSync(sourcePath, { force: true });
          rmSync(failedInputPath, { force: true });
        } else {
          if (existsSync(failedInputPath)) {
            parseStageInputPayload(JSON.parse(readFileSync(failedInputPath, 'utf8')) as unknown, flowId, false);
          }
          rmSync(failedInputPath, { force: true });
        }
        rmSync(markerPath, { force: true });
        return target;
      });
    },
    writeStageInput(flowId, stage, value) {
      if (!isRecord(value)) throw new Error('Research-to-Work staged input must be an object');
      const rawPayload = { flowId, value };
      const rawSerialized = JSON.stringify(rawPayload);
      const rawPrettySerialized = JSON.stringify(rawPayload, null, 2);
      if (
        Buffer.byteLength(`${rawSerialized}\n`, 'utf8') > MAX_STAGE_INPUT_BYTES
        || Buffer.byteLength(`${rawPrettySerialized}\n`, 'utf8') > MAX_STAGE_INPUT_BYTES
      ) {
        throw new Error('Research-to-Work staged input exceeds its size limit');
      }
      assertSafeSelection(value);
      const safeValue = boundedRecoveryValue(value, 0);
      assertSafeSelection(safeValue);
      const payload = { flowId, value: safeValue };
      const serialized = JSON.stringify(payload, null, 2);
      if (Buffer.byteLength(`${serialized}\n`, 'utf8') > MAX_STAGE_INPUT_BYTES) {
        throw new Error('Research-to-Work staged input exceeds its size limit');
      }
      const path = `${receiptPath(vaultPath, projectSlug, flowId)}.${stage}.input.json`;
      assertReceiptPathSafe(vaultPath, path);
      const sourcePath = receiptPath(vaultPath, projectSlug, flowId);
      withReceiptLock(vaultPath, `${sourcePath}.flow`, () => {
        const sourceExists = existsSync(sourcePath);
        if (sourceExists) {
          const current = parseReceipt(JSON.parse(readFileSync(sourcePath, 'utf8')) as unknown, canonicalProjectId);
          assertRequestedFlowIdentity(current, flowId);
        } else {
          assertCanonicalStageFlowId(flowId, projectSlug);
        }
        if (existsSync(path)) {
          const existing = JSON.parse(readFileSync(path, 'utf8')) as unknown;
          parseStageInputPayload(existing, flowId, sourceExists);
        }
        assertReceiptPathSafe(vaultPath, `${sourcePath}.alias.json`);
        if (existsSync(`${sourcePath}.alias.json`)) throw new Error('Research-to-Work alias reconciliation is in progress');
        withReceiptLock(vaultPath, path, () => atomicJson(path, payload));
      });
      return relative(vaultPath, path).replaceAll('\\', '/');
    },
    readStageInput(flowId, stage) {
      const path = `${receiptPath(vaultPath, projectSlug, flowId)}.${stage}.input.json`;
      const sourcePath = receiptPath(vaultPath, projectSlug, flowId);
      assertReceiptPathSafe(vaultPath, path);
      const sourceExists = existsSync(sourcePath);
      if (sourceExists) {
        const current = parseReceipt(JSON.parse(readFileSync(sourcePath, 'utf8')) as unknown, canonicalProjectId);
        assertRequestedFlowIdentity(current, flowId);
      } else {
        assertCanonicalStageFlowId(flowId, projectSlug);
      }
      if (!existsSync(path)) return undefined;
      try {
        const persisted = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        return parseStageInputPayload(persisted, flowId, sourceExists);
      } catch (error) {
        if (error instanceof Error && /staged input (?:flow ID|identity|envelope|exceeds)|selection contains a sensitive key|selection contains a sensitive value/u.test(error.message)) throw error;
        return undefined;
      }
    },
    clearStageInput(flowId, stage) {
      const path = `${receiptPath(vaultPath, projectSlug, flowId)}.${stage}.input.json`;
      const sourcePath = receiptPath(vaultPath, projectSlug, flowId);
      assertReceiptPathSafe(vaultPath, path);
      withReceiptLock(vaultPath, `${sourcePath}.flow`, () => {
        const sourceExists = existsSync(sourcePath);
        if (sourceExists) {
          const current = parseReceipt(JSON.parse(readFileSync(sourcePath, 'utf8')) as unknown, canonicalProjectId);
          assertRequestedFlowIdentity(current, flowId);
        } else {
          assertCanonicalStageFlowId(flowId, projectSlug);
        }
        if (existsSync(path)) {
          parseStageInputPayload(JSON.parse(readFileSync(path, 'utf8')) as unknown, flowId, sourceExists);
        }
        rmSync(path, { force: true });
      });
    },
  };
}
function restoreDisplacedReceiptLock(displaced: string, lockPath: string): void {
  if (existsSync(lockPath)) return;
  try {
    mkdirSync(lockPath);
    linkSync(join(displaced, LOCK_METADATA_NAME), join(lockPath, LOCK_METADATA_NAME));
    rmSync(displaced, { recursive: true, force: true });
  } catch {
    // A successor owns the canonical lock or the displaced lock remains recoverable.
  }
}

function releaseReceiptLock(lockPath: string, ownerPayload: string): void {
  const displaced = `${lockPath}.release-${randomUUID()}`;
  try {
    renameSync(lockPath, displaced);
    const actual = readFileSync(join(displaced, LOCK_METADATA_NAME), 'utf8');
    if (actual === ownerPayload) rmSync(displaced, { recursive: true, force: true });
    else restoreDisplacedReceiptLock(displaced, lockPath);
  } catch {
    // A recovered or already-released lock is not ours to remove.
  }
}

function withReceiptLock<T>(vaultPath: string, path: string, fn: () => T): T {
  assertReceiptPathSafe(vaultPath, path);
  const lockPath = `${path}.lock`;
  assertReceiptPathSafe(vaultPath, lockPath);
  assertReceiptPathSafe(vaultPath, join(lockPath, LOCK_METADATA_NAME));
  mkdirSync(dirname(path), { recursive: true });
  const owner = `${process.pid}:${randomUUID()}`;
  const ownerPayload = JSON.stringify({ owner, pid: process.pid, acquiredAt: new Date().toISOString(), expiresAt: Date.now() + LOCK_TTL_MS });
  const started = Date.now();
  let ownerWritten = false;
  const recoverStaleLock = (): boolean => {
    const displaced = `${lockPath}.stale-${randomUUID()}`;
    try {
      const observed = readFileSync(join(lockPath, LOCK_METADATA_NAME), 'utf8');
      renameSync(lockPath, displaced);
      const actual = readFileSync(join(displaced, LOCK_METADATA_NAME), 'utf8');
      if (actual !== observed) {
        restoreDisplacedReceiptLock(displaced, lockPath);
        return false;
      }
      rmSync(displaced, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  };
  while (true) {
    try {
      mkdirSync(lockPath);
      writeFileSync(join(lockPath, LOCK_METADATA_NAME), ownerPayload, { encoding: 'utf8', flag: 'wx' });
      ownerWritten = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new Error(`Research-to-Work receipt lock unavailable: ${path}`, { cause: error });
      }
      try {
        const metadata = JSON.parse(readFileSync(join(lockPath, LOCK_METADATA_NAME), 'utf8')) as { expiresAt?: unknown };
        if (typeof metadata.expiresAt === 'number' && metadata.expiresAt <= Date.now() && recoverStaleLock()) continue;
      } catch {
        try {
          if (Date.now() - statSync(lockPath).mtimeMs >= LOCK_TTL_MS && recoverStaleLock()) continue;
        } catch {
          continue;
        }
      }
      if (Date.now() - started >= LOCK_WAIT_MS) {
        throw new Error(`Research-to-Work receipt lock unavailable: ${path}`, { cause: error });
      }
      const atomics = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(atomics, 0, 0, LOCK_POLL_MS);
    }
  }
  try {
    return fn();
  } finally {
    if (ownerWritten) releaseReceiptLock(lockPath, ownerPayload);
  }
}

export function canonicalizeResearchToWorkStartInput(
  input: ResearchToWorkStartInput,
): ResearchToWorkStartInput {
  const projectId = normalizeProjectId(input.projectId);
  const sourceId = boundedSourceId(input.sourceId, 'source ID');
  const sourceRevision = canonicalSourceRevision(input.sourceRevision);
  assertSafeSelection(input.question, 'question');
  const question = boundedText(input.question, 'question', MAX_START_QUESTION_LENGTH);
  if (!question) throw new Error('Research-to-Work question must not be empty');
  const selection = boundedSelection(input.selection);
  if (selection) assertSafeSelection(selection);
  return { projectId, sourceId, sourceRevision, question, ...(selection ? { selection } : {}) };
}
function boundedSelection(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error('Research-to-Work selection must be an object');
  assertSafeSelection(value);
  const bounded = boundedRecoveryValue(value, 0);
  if (!isRecord(bounded)) throw new Error('Research-to-Work selection must be an object');
  return bounded;
}
function boundedRecoveryValue(value: unknown, depth: number): unknown {
  if (depth > 4) throw new Error('Research-to-Work selection is too deeply nested');
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return boundedText(value, 'selection value', MAX_FIELD_LENGTH);
  if (Array.isArray(value)) {
    const items = value.map((item) => boundedRecoveryValue(item, depth + 1));
    return items.slice(0, 32);
  }
  if (!isRecord(value)) throw new Error('Research-to-Work selection contains an unsupported value');
  const entries = Object.entries(value).map(([key, item]) => [
    boundedText(key, 'selection key', 128),
    boundedRecoveryValue(item, depth + 1),
  ] as const).sort(([left], [right]) => left.localeCompare(right));
  for (let index = 1; index < entries.length; index += 1) {
    if (entries[index - 1]![0] === entries[index]![0]) throw new Error('Research-to-Work selection contains duplicate normalized keys');
  }
  return Object.fromEntries(entries.slice(0, 64));
}
function assertSafeSelection(value: unknown, path = 'selection'): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSafeSelection(item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(value)) {
    if (typeof value === 'string' && containsSensitiveSelectionValue(value)) {
      throw new Error(`Research-to-Work selection contains a sensitive value at ${path}`);
    }
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    const normalizedKey = key.normalize('NFKC').trim();
    const compactKey = normalizedKey.replace(/[^A-Za-z0-9]/gu, '');
    if (SENSITIVE_SELECTION_KEY_RE.test(normalizedKey) || SENSITIVE_SELECTION_COMPOUND_RE.test(compactKey)) {
      throw new Error(`Research-to-Work selection contains a sensitive key: ${normalizedKey}`);
    }
    assertSafeSelection(item, `${path}.${normalizedKey}`);
  }
}
function containsSensitiveSelectionValue(value: string): boolean {
  return /(?:^|\s)(?:bearer|basic)\s+\S+/iu.test(value)
    || /(?:^|[?&\s{,])(?:api[-_]?(?:key|token|secret)|access[-_]?(?:key|token)|refresh[-_]?token|client[-_]?secret|aws[-_]?(?:secret[-_]?access[-_]?key|access[-_]?key[-_]?id|session[-_]?token)|session[-_]?token|oauth[-_]?token|password|passwd|secret|token|authorization|cookie|credentials?|private[-_]?key|github[-_]?token|openai[-_]?api[-_]?key|jwt|basic[-_]?auth)[:=][^&\s,}]+/iu.test(value)
    || /-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(value)
    || /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u.test(value)
    || /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/u.test(value)
    || /\b(?:sk|gh[pousr]|github_pat|npm|pypi)[-_][A-Za-z0-9_-]{8,}\b/u.test(value)
    || /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/u.test(value)
    || /\bAIza[0-9A-Za-z_-]{20,}\b/u.test(value)
    || /(?:apikey|apitoken|apisecret|accesskey(?:id)?|accesstoken|refreshtoken|clientsecret|aws(?:secretaccesskey|accesskeyid|sessiontoken)|sessiontoken|oauthtoken|password|passwd|secret|token|authorization|cookie|credentials?|privatekey|githubtoken|openaapikey|jwt|basicauth)[:=][A-Za-z0-9._~+/-]+/iu.test(value.replace(/[^A-Za-z0-9:=]/gu, ''));
}
function canonicalSelectionJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalSelectionJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalSelectionJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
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
    selection: canonicalSelectionJson(canonical.selection ?? {}),
  }));
}
function canonicalSourceRevision(value: unknown): string {
  if (typeof value === 'string') return boundedRequiredString(value, 'source revision');
  if (typeof value === 'number' && Number.isFinite(value)) return boundedRequiredString(String(value), 'source revision');
  throw new Error('Research-to-Work source revision must be a non-empty string or finite number');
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
function isContainedPath(root: string, target: string): boolean {
  const relation = relative(root, target).replaceAll('\\', '/');
  return relation === '' || (relation !== '..' && !relation.startsWith('../') && !/^[A-Za-z]:/u.test(relation));
}

function assertReceiptPathSafe(vaultPath: string, path: string): void {
  let root: string;
  try {
    root = realpathSync(vaultPath);
  } catch {
    throw new Error('Research-to-Work receipt vault root is unavailable');
  }
  let probe = path;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) throw new Error('Research-to-Work receipt path is unavailable');
    probe = parent;
  }
  if (!isContainedPath(root, realpathSync(probe))) {
    throw new Error('Research-to-Work receipt path escapes the vault');
  }
  if (existsSync(path) && !isContainedPath(root, realpathSync(path))) {
    throw new Error('Research-to-Work receipt path escapes the vault');
  }
}


function receiptPath(vaultPath: string, projectSlug: string, flowId: string): string {
  const flowSegment = flowFileSegment(flowId, projectSlug);
  const path = join(vaultPath, RECEIPT_ROOT, projectSlug, 'runs', RECEIPT_NAMESPACE, `${flowSegment}.json`);
  assertReceiptPathSafe(vaultPath, path);
  return path;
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
  if (value.projectId !== canonicalProjectId) throw new Error('Research-to-Work receipt project ID does not match the store project');
  if (!Object.keys(NEXT_STAGE).includes(value.stage)) throw new Error(`Invalid Research-to-Work stage: ${String(value.stage)}`);
  const bounded: ResearchToWorkFlowReceipt = {
    schemaVersion: SCHEMA_VERSION,
    flowId,
    projectId: canonicalProjectId,
    stage: value.stage,
    inputFingerprint: boundedRequiredString(value.inputFingerprint, 'input fingerprint'),
    sourceId: boundedSourceId(value.sourceId, 'source ID'),
    citations: boundedList(value.citations, MAX_CITATIONS, 'citations'),
    updatedAt: boundedRequiredString(value.updatedAt, 'updatedAt'),
  };
  for (const field of ['sourceRevision', 'ingestRunId', 'workItemId', 'workRunId', 'agentId'] as const) {
    const item = value[field];
    if (item !== undefined) bounded[field] = field === 'sourceRevision'
      ? boundedRequiredString(item, field)
      : boundedRequiredId(item, field);
  }
  if (value.querySelection !== undefined) {
    const querySelection = boundedSelection(value.querySelection);
    if (querySelection) {
      assertSafeSelection(querySelection);
      bounded.querySelection = querySelection;
    }
  }
  for (const field of ['queryFingerprint', 'citationBasisFingerprint', 'decisionFingerprint', 'draftContentHash', 'workInputFingerprint', 'promotionFingerprint', 'promotionReviewer', 'promotionTitleFingerprint', 'promotionSlug', 'leaveReceiptFingerprint', 'verificationFingerprint', 'lastOperation', 'nextAction'] as const) {
    const item = value[field];
    if (item !== undefined) bounded[field] = boundedText(item, field, MAX_FIELD_LENGTH);
  }
  if (value.question !== undefined) {
    assertSafeSelection(value.question, 'question');
    bounded.question = boundedText(value.question, 'question', MAX_START_QUESTION_LENGTH);
  }
  if (value.failedStage !== undefined) {
    if (!RECOVERABLE_STAGES.includes(value.failedStage)) throw new Error('Invalid Research-to-Work failed stage');
    bounded.failedStage = value.failedStage;
  }
  for (const field of ['sourcePath', 'evidencePath', 'decisionPath', 'workRunPath', 'researchDraftPath', 'promotedKnowledgePath', 'decisionStagingPath', 'workStagingPath', 'verificationStagingPath', 'promotionStagingPath', 'startStagingPath'] as const) {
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
function assertRequestedFlowIdentity(current: ResearchToWorkFlowReceipt, requestedFlowId: string): void {
  if (current.flowId !== requestedFlowId) {
    throw new Error('Research-to-Work requested flow ID does not match the receipt identity');
  }
}
function parseStageInputPayload(value: unknown, flowId: string, allowLegacy: boolean): Record<string, unknown> | undefined {
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_STAGE_INPUT_BYTES) {
    throw new Error('Research-to-Work staged input exceeds its size limit');
  }
  if (isRecord(value) && 'flowId' in value) {
    if (typeof value.flowId !== 'string' || !('value' in value) || !isRecord(value.value)) {
      throw new Error('Research-to-Work staged input envelope is malformed');
    }
    if (value.flowId !== flowId) throw new Error('Research-to-Work staged input flow ID does not match the requested flow');
    assertSafeSelection(value.value);
    const safeValue = boundedRecoveryValue(value.value, 0);
    if (!isRecord(safeValue)) throw new Error('Research-to-Work staged input envelope is malformed');
    assertSafeSelection(safeValue);
    return safeValue;
  }
  if (!allowLegacy) throw new Error('Research-to-Work staged input identity is missing');
  if (!isRecord(value)) return undefined;
  assertSafeSelection(value);
  const safeValue = boundedRecoveryValue(value, 0);
  if (!isRecord(safeValue)) return undefined;
  assertSafeSelection(safeValue);
  return safeValue;
}
function assertCanonicalStageFlowId(flowId: string, projectSlug: string): void {
  const canonical = `${RECEIPT_NAMESPACE}/${projectSlug}/${flowFileSegment(flowId, projectSlug)}`;
  if (flowId !== canonical) {
    throw new Error('Research-to-Work staged input requires a canonical flow ID when its receipt is absent');
  }
}

function assertSameIdentity(current: ResearchToWorkFlowReceipt, next: ResearchToWorkFlowReceipt): void {
  if (current.flowId !== next.flowId) throw new Error('Research-to-Work flow ID cannot change');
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
function boundedSourceId(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`Research-to-Work ${label} must be a string`);
  const normalized = value.trim();
  if (/^https?:\/\//iu.test(normalized)) {
    let parsed: URL;
    try {
      parsed = new URL(normalized);
    } catch {
      throw new Error(`Research-to-Work ${label} must be a valid HTTP(S) URL`);
    }
    const fragment = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : '';
    const params = [...decodeUriParams(parsed.search.slice(1)), ...decodeUriParams(fragment)];
    const decodedFragment = decodeUriComponentBounded(fragment);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      || parsed.username
      || parsed.password
      || params.some(([key, entryValue]) => isSensitiveUrlQueryKey(key) || containsSensitiveSelectionValue(entryValue) || containsSensitiveSelectionValue(`${key}=${entryValue}`))
      || containsSensitiveSelectionValue(decodedFragment)
    ) {
      throw new Error(`Research-to-Work ${label} must be a credential-free HTTP(S) URL`);
    }
    const canonical = parsed.toString();
    if (!canonical || canonical.length > MAX_FIELD_LENGTH) {
      throw new Error(`Research-to-Work ${label} exceeds its limit or is empty`);
    }
    return canonical;
  }
  return boundedRequiredId(normalized, label);
}

function isSensitiveUrlQueryKey(value: string): boolean {
  const compact = value.normalize('NFKC').trim().toLowerCase().replace(/[^a-z0-9]/gu, '');
  return /^(?:apikey|apitoken|apisecret|accesskey(?:id)?|accesstoken|refreshtoken|clientsecret|aws(?:secretaccesskey|accesskeyid|sessiontoken)|session(?:id|token)?|oauth(?:token|code)?|auth(?:entication|orization)?|bearer|password|passwd|secret|token|jwt|cookie|credential|privatekey|signature|sig)$/u.test(compact);
}
function decodeUriComponentBounded(value: string): string {
  let current = value;
  for (let depth = 0; depth < 3; depth += 1) {
    if (!current.includes('%')) return current;
    if (/%(?![0-9a-f]{2})/iu.test(current)) {
      throw new Error('Research-to-Work source URL contains malformed percent encoding');
    }
    const decoded = decodeURIComponent(current);
    if (decoded === current) return current;
    current = decoded;
  }
  if (current.includes('%')) throw new Error('Research-to-Work source URL percent encoding is too deeply nested');
  return current;
}
function decodeUriParams(raw: string): Array<readonly [string, string]> {
  if (!raw) return [];
  return raw.split('&').map((part) => {
    const separator = part.indexOf('=');
    const rawKey = separator < 0 ? part : part.slice(0, separator);
    const rawValue = separator < 0 ? '' : part.slice(separator + 1);
    return [
      decodeUriComponentBounded(rawKey.replaceAll('+', ' ')),
      decodeUriComponentBounded(rawValue.replaceAll('+', ' ')),
    ] as const;
  });
}

function assertSourceDescriptor(
  canonicalSourceId: string,
  source: Record<string, unknown>,
  inputType: 'url' | 'vaultPath',
): void {
  if (source.id !== undefined && (typeof source.id !== 'string' || source.id.trim() !== canonicalSourceId)) {
    throw new Error('Research-to-Work source descriptor id conflicts with source ID');
  }
  if (source.inputType !== undefined && (typeof source.inputType !== 'string' || source.inputType.trim() !== inputType)) {
    throw new Error('Research-to-Work source descriptor inputType conflicts with source ID');
  }
  if (source.input === undefined) return;
  if (typeof source.input !== 'string' || !source.input.trim()) {
    throw new Error('Research-to-Work source descriptor input must be a non-empty string');
  }
  const descriptorInput = source.input.trim();
  const descriptorType = /^https?:\/\//iu.test(descriptorInput) ? 'url' : 'vaultPath';
  if (descriptorType !== inputType) {
    throw new Error('Research-to-Work source descriptor input conflicts with source ID');
  }
  if (inputType === 'url' && boundedSourceId(descriptorInput, 'source descriptor input') !== canonicalSourceId) {
    throw new Error('Research-to-Work source descriptor input conflicts with source ID');
  }
  if (inputType === 'vaultPath') {
    const normalizedDescriptor = normalizeVaultPath(descriptorInput);
    const canonicalLooksLikeVaultPath = canonicalSourceId.includes('/') || /\.[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(canonicalSourceId);
    if (!canonicalLooksLikeVaultPath && source.id === undefined) {
      throw new Error('Research-to-Work opaque source descriptor requires matching source id');
    }
    if (canonicalLooksLikeVaultPath && normalizedDescriptor !== normalizeVaultPath(canonicalSourceId)) {
      throw new Error('Research-to-Work source descriptor input conflicts with source ID');
    }
  }
}

function normalizeVaultPath(value: string): string {
  const normalized = value.replaceAll('\\', '/');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized) || /[\u0000-\u001F\u007F]/u.test(normalized)) {
    throw new Error('Research-to-Work source descriptor input must be a safe relative vault path');
  }
  const segments: string[] = [];
  for (const segment of normalized.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length <= 1) {
        throw new Error('Research-to-Work source descriptor input must not traverse outside the vault');
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  const result = segments.join('/');
  if (!result) {
    throw new Error('Research-to-Work source descriptor input must be a non-empty relative vault path');
  }
  return result;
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

type ResearchToWorkPromotionAuth = {
  actor?: string;
  role?: string;
};

export function createResearchToWorkCoordinator(
  catalog: OperationCatalog,
  receiptStore: ResearchToWorkFlowReceiptStore,
  promotionAuth?: ResearchToWorkPromotionAuth,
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
    const sourceInputType = /^https?:\/\//u.test(canonical.sourceId) ? 'url' : 'vaultPath';
    const sourceInput = input.source ? asRecord(input.source) : {};
    assertSourceDescriptor(canonical.sourceId, sourceInput, sourceInputType);
    const provisionalFlowId = deriveResearchToWorkFlowId(canonical);
    const startFingerprint = fingerprintResearchToWorkStartInput(canonical);
    const recoveredAlias = receiptStore.recoverAlias?.(provisionalFlowId, startFingerprint);
    if (recoveredAlias) return replay(recoveredAlias);
    const existing = receiptStore.read(provisionalFlowId);
    let recoveringStart = false;
    if (existing) {
      if (existing.inputFingerprint !== startFingerprint) throw new Error('Research-to-Work start input fingerprint is stale');
      if (existing.stage === 'failed' && existing.failedStage === 'awaiting_decision' && existing.startStagingPath) {
        receiptStore.update(provisionalFlowId, 'failed', (item) => ({
          ...item,
          stage: 'awaiting_decision',
          failedStage: undefined,
          updatedAt: new Date().toISOString(),
        }));
        recoveringStart = true;
      } else {
        return replay(existing);
      }
    }
    let resolved: Record<string, unknown>;
    try {
      const canonicalSourceId = sourceInputType === 'url' ? canonical.sourceId : canonical.sourceId.startsWith('vault:') ? canonical.sourceId : `vault:${canonical.sourceId}`;
      const deterministicSourceId = `src_${createHash('sha256').update(canonicalSourceId, 'utf8').digest('hex').slice(0, 12)}`;
      let knownSource: Record<string, unknown> | undefined;
      try {
        knownSource = asRecord(await invoke('source.get', { id: deterministicSourceId }));
      } catch {
        try {
          const listed = asRecord(await invoke('source.list', { project: canonical.projectId, inputType: sourceInputType }));
          const sources = Array.isArray(listed.sources) ? listed.sources : [];
          knownSource = sources.map((item) => item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : undefined)
            .find((item) => item?.input === canonical.sourceId || item?.canonical === canonicalSourceId);
        } catch {
          knownSource = undefined;
        }
      }
      if (knownSource) {
        const knownSourceId = textId(knownSource.id ?? knownSource.sourceId, 'source ID');
        const planned = asRecord(await invoke('source.ingest.plan', { ...(canonical.selection ?? {}), id: knownSourceId }));
        const planRevision = canonicalSourceRevision(planned.sourceVersion ?? planned.sourceRevision ?? canonical.sourceRevision);
        const canonicalFlowId = deriveResearchToWorkFlowId({ ...canonical, sourceId: knownSourceId, sourceRevision: planRevision });
        const prior = receiptStore.read(canonicalFlowId);
        if (prior && !(recoveringStart && prior.flowId === provisionalFlowId)) {
          if (recoveringStart && canonicalFlowId !== provisionalFlowId) receiptStore.remove?.(provisionalFlowId, startFingerprint);
          return replay(prior);
        }
      }
      resolved = asRecord(await invoke('project.context.resolve', { project: canonical.projectId }));
      const projectId = canonicalProjectId(resolved, canonical.projectId);
      const sourceParams: Record<string, unknown> = {
        ...sourceInput,
        inputType: sourceInputType,
        ...(sourceInput.input !== undefined && sourceInputType === 'vaultPath' ? { input: normalizeVaultPath(String(sourceInput.input)) } : {}),
        project: projectId,
        ...(sourceInput.input === undefined && sourceInput.id === undefined ? { input: canonical.sourceId, inputType: sourceInputType } : {}),
      };
      const registered = asRecord(await invoke('source.register', sourceParams));
      const sourceId = textId(registered.id ?? registered.sourceId ?? canonical.sourceId, 'source ID');
      const planned = asRecord(await invoke('source.ingest.plan', {
        ...(canonical.selection ?? {}),
        id: sourceId,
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
        ...(canonical.selection ?? {}),
        query: canonical.question,
      }));
      const rawCitations = citationPaths(query.citations);
      await validateQueryCitations(catalog, rawCitations, evidencePath);
      if (!hasEvidenceCitation(rawCitations, evidencePath)) throw new QueryCitationValidationError('Query must cite the local Evidence Note');
      const citations = boundedCitationPaths(rawCitations, evidencePath);
      const currentInput = { ...canonical, sourceId, sourceRevision: planRevision };
      const flowId = deriveResearchToWorkFlowId(currentInput);
      const prior = receiptStore.read(flowId);
      if (prior && !(recoveringStart && prior.flowId === provisionalFlowId)) {
        if (recoveringStart && flowId !== provisionalFlowId) receiptStore.remove?.(provisionalFlowId, startFingerprint);
        return replay(prior);
      }
      const targetInputFingerprint = fingerprintResearchToWorkInput(currentInput);
      if (recoveringStart && flowId !== provisionalFlowId) {
        receiptStore.prepareAlias?.(provisionalFlowId, startFingerprint, flowId, targetInputFingerprint);
      }
      const persisted = receiptStore.write({
        schemaVersion: SCHEMA_VERSION,
        flowId,
        projectId,
        stage: 'awaiting_decision',
        inputFingerprint: targetInputFingerprint,
        sourceId,
        sourceRevision: planRevision,
        sourcePath: relativePath(registered.path ?? registered.notePath, 'source path'),
        question: canonical.question,
        querySelection: canonical.selection,
        ingestRunId: runId,
        evidencePath,
        queryFingerprint: queryFingerprint(query, canonical.question, citations, canonical.selection),
        citationBasisFingerprint: citationBasisFingerprint(citations),
        citations,
        lastOperation: 'query.answer',
        nextAction: 'Capture an explicit decision with decide.',
        updatedAt: new Date().toISOString(),
      });
      if (flowId !== provisionalFlowId) receiptStore.remove?.(provisionalFlowId, startFingerprint);
      receiptStore.clearStageInput?.(provisionalFlowId, 'failed');
      return result(persisted, {
        projectId,
        sourceId,
        ingestRunId: runId,
        ...query,
      });
    } catch (error) {
      if (error instanceof QueryCitationValidationError) throw error;
      let startStagingPath = receiptStore.read(provisionalFlowId)?.startStagingPath;
      if (!startStagingPath) {
        try {
          startStagingPath = receiptStore.writeStageInput?.(provisionalFlowId, 'failed', {
            kind: 'start',
            input: canonical,
          });
        } catch {
          startStagingPath = undefined;
        }
      }
      const failedReceipt = receiptStore.read(provisionalFlowId);
      if (!failedReceipt) {
        try {
          receiptStore.write({
            schemaVersion: SCHEMA_VERSION,
            flowId: provisionalFlowId,
            projectId: canonical.projectId,
            stage: 'awaiting_decision',
            inputFingerprint: startFingerprint,
            sourceId: canonical.sourceId,
            sourceRevision: String(canonical.sourceRevision),
            ...(startStagingPath ? { startStagingPath } : {}),
            citations: [],
            updatedAt: new Date().toISOString(),
          });
        } catch {
          // Preserve the original operation failure if a failure receipt cannot be created.
        }
      } else if (startStagingPath && !failedReceipt.startStagingPath && failedReceipt.stage === 'awaiting_decision') {
        try {
          receiptStore.update(provisionalFlowId, 'awaiting_decision', (item) => ({ ...item, startStagingPath, updatedAt: new Date().toISOString() }));
        } catch {
          // Preserve the original operation failure if staging metadata cannot be attached.
        }
      }
      return fail(provisionalFlowId, 'awaiting_decision', error);
    }
  };

  const decide = async (flowId: string, input: ResearchToWorkDecisionInput): Promise<ResearchToWorkResult> => {
    let current = receiptStore.read(flowId);
    if (!current) throw new Error(`Research-to-Work receipt not found: ${flowId}`);
    assertSafeSelection(input, 'decision input');
    for (const key of Object.keys(input)) {
      if (!DECISION_INPUT_KEYS.has(key)) throw new Error(`Research-to-Work decision input contains unknown field: ${key}`);
    }
    if (current.stage === 'failed' && current.failedStage === 'awaiting_decision') {
      if (current.startStagingPath) throw new Error('Research-to-Work start recovery is pending; retry start before decision capture');
      receiptStore.update(flowId, 'failed', (item) => ({ ...item, stage: 'awaiting_decision', failedStage: undefined, updatedAt: new Date().toISOString() }));
      current = receiptStore.read(flowId)!;
    }
    const rawNextAction = requiredInputText(input.nextAction ?? firstListItem(input.actions), 'next action');
    const rawTitle = requiredInputText(input.title, 'decision title');
    const canonicalInput = asRecord(boundedRecoveryValue(stageDecisionInput(input, rawTitle, rawNextAction), 0)) as unknown as ResearchToWorkDecisionInput;
    const nextAction = requiredInputText(canonicalInput.nextAction, 'next action');
    const suppliedRevision = canonicalInput.sourceRevision;
    const title = requiredInputText(canonicalInput.title, 'decision title');
    const decisionFingerprint = fingerprintRecoveryValue({
      flowId,
      projectId: current.projectId,
      sourceId: current.sourceId,
      sourceRevision: current.sourceRevision,
      queryFingerprint: current.queryFingerprint,
      input: canonicalInput,
      title,
      nextAction,
    });
    if (current.stage === 'awaiting_work') {
      if (!current.decisionFingerprint || !current.decisionPath || !current.workItemId) {
        throw new Error('Decision identity is incomplete; owner effects cannot be reconciled');
      }
      if (current.decisionFingerprint !== decisionFingerprint) throw new Error('Decision replay input changed');
      return replay(current);
    }
    if (current.decisionPath) {
      if (!current.decisionFingerprint) throw new Error('Decision identity is incomplete; owner effects cannot be reconciled');
      if (current.decisionFingerprint !== decisionFingerprint) throw new Error('Decision replay input changed');
    }
    if (current.stage !== 'awaiting_decision') throw new Error(`Research-to-Work flow expected stage awaiting_decision, found ${current.stage}`);
    if (suppliedRevision !== undefined && canonicalSourceRevision(suppliedRevision) !== current.sourceRevision) throw new Error('Source revision is stale');
    if (input.queryFingerprint !== undefined && input.queryFingerprint !== current.queryFingerprint) throw new Error('Query fingerprint is stale');
    if (!current.evidencePath || !current.ingestRunId) throw new Error('Research-to-Work evidence provenance is incomplete');
    try {
      const plan = asRecord(await invoke('source.ingest.plan', { ...(current.querySelection ?? {}), id: current.sourceId }));
      const plannedRevision = canonicalSourceRevision(plan.sourceVersion ?? plan.sourceRevision ?? current.sourceRevision);
      if (plannedRevision !== current.sourceRevision) throw new Error('Source revision changed since research; decision capture is rejected');
      if (!current.question) throw new Error('Query basis is unavailable; re-run start before decision capture');
      const refreshed = asRecord(await invoke('query.answer', { ...(current.querySelection ?? {}), query: current.question }));
      const rawRefreshedCitations = citationPaths(refreshed.citations);
      await validateQueryCitations(catalog, rawRefreshedCitations, current.evidencePath);
      if (!hasEvidenceCitation(rawRefreshedCitations, current.evidencePath)) throw new Error('Current query no longer cites the local Evidence Note');
      const refreshedCitations = boundedCitationPaths(rawRefreshedCitations, current.evidencePath);
      const expectedCitationBasis = current.citationBasisFingerprint ?? citationBasisFingerprint(current.citations);
      if (
        queryFingerprint(refreshed, current.question, refreshedCitations, current.querySelection) !== current.queryFingerprint
        || citationBasisFingerprint(refreshedCitations) !== expectedCitationBasis
      ) throw new Error('Query evidence changed since research; decision capture is rejected');
      const stagingPath = receiptStore.writeStageInput?.(flowId, 'awaiting_decision', stageDecisionInput(canonicalInput, title, nextAction));
      if (stagingPath) {
        receiptStore.update(flowId, 'awaiting_decision', (item) => ({ ...item, decisionStagingPath: stagingPath, updatedAt: new Date().toISOString() }));
        current = receiptStore.read(flowId)!;
      }
      let decisionPath = current.decisionPath;
      if (!decisionPath) {
        const refs = provenanceRefs(current);
        const captured = asRecord(await invoke('conversation.decision.capture', {
          project: current.projectId,
          idempotencyKey: decisionFingerprint,
          title,
          summary: canonicalInput.summary,
          decision: canonicalInput.decision,
          why: canonicalInput.why,
          rejectedOptions: canonicalInput.rejectedOptions,
          constraints: canonicalInput.constraints,
          assumptions: canonicalInput.assumptions,
          risks: canonicalInput.risks,
          actions: canonicalInput.actions,
          tags: canonicalInput.tags,
          excerpts: canonicalInput.excerpts,
          references: refs,
        }));
        decisionPath = relativePath(captured.path, 'decision path');
        receiptStore.update(flowId, 'awaiting_decision', (item) => ({
          ...item,
          decisionPath,
          decisionFingerprint,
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
          summary: canonicalInput.summary,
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
        decisionPath,
        decisionFingerprint,
        workItemId,
        decisionStagingPath: undefined,
        lastOperation: 'project.issue.create',
        nextAction: 'Start the manual Work Run with startWork.',
        stage: 'awaiting_work',
        updatedAt: new Date().toISOString(),
      }));
      receiptStore.clearStageInput?.(flowId, 'awaiting_decision');
      return result(updated, issueResult ? { issue: issueResult } : {});
    } catch (error) {
      const latest = receiptStore.read(flowId);
      if (latest?.stage === 'awaiting_work') {
        if (latest.decisionFingerprint === decisionFingerprint && latest.decisionPath && latest.workItemId) return replay(latest);
        throw new Error('Decision replay input changed; owner effects were not reconciled');
      }
      return fail(flowId, 'awaiting_decision', error);
    }
  };

  const startWork = async (flowId: string, input: ResearchToWorkStartWorkInput): Promise<ResearchToWorkResult> => {
    const current = receiptStore.read(flowId);
    if (!current) throw new Error(`Research-to-Work receipt not found: ${flowId}`);
    const workInputFingerprint = fingerprintRecoveryValue(input);
    if (current.stage === 'awaiting_verification') {
      if (!current.workInputFingerprint) throw new Error('Research-to-Work startWork input fingerprint is unavailable');
      if (current.workInputFingerprint !== workInputFingerprint) throw new Error('Research-to-Work startWork input changed');
      return replay(current);
    }
    if (current.stage === 'awaiting_work' && current.workInputFingerprint && current.workInputFingerprint !== workInputFingerprint) {
      throw new Error('Research-to-Work startWork input changed');
    }
    try {
      const awaiting = requireReceipt(flowId, 'awaiting_work');
      if (!awaiting.workItemId) throw new Error('Research-to-Work Work Item identity is missing');
      if (awaiting.workInputFingerprint && awaiting.workInputFingerprint !== workInputFingerprint) {
        throw new Error('Research-to-Work startWork input changed');
      }
      const slug = awaiting.workItemId.split('/').at(-1)!;
      const issue = asRecord(await invoke('project.issue.get', { project: awaiting.projectId, slug }));
      const issueView = asRecord(issue.issue ?? issue);
      const issueIdentity = issueView.entity ?? issueView.id ?? issueView.workItemId;
      if (issueView.projectId !== undefined && issueView.projectId !== awaiting.projectId) throw new Error('Work Item does not belong to the Project');
      if (issueIdentity !== undefined && issueIdentity !== awaiting.workItemId) throw new Error('Work Item identity does not belong to the Project');
      const agent = textId(input.agent ?? 'agent', 'agent');
      const staged = receiptStore.readStageInput?.(flowId, 'awaiting_work');
      const stagedOwnerFields = staged && [
        staged.workRunId,
        staged.agentId,
        staged.workRunPath,
      ].some((value) => value !== undefined);
      if (stagedOwnerFields) {
        if (staged.workInputFingerprint !== workInputFingerprint) {
          throw new Error('Research-to-Work startWork input changed');
        }
        if (typeof staged.workRunId !== 'string' || typeof staged.agentId !== 'string' || typeof staged.workRunPath !== 'string') {
          throw new Error('Research-to-Work staged owner identity is incomplete');
        }
        const resumed = receiptStore.update(flowId, 'awaiting_work', (item) => ({
          ...item,
          agentId: textId(staged.agentId, 'agent'),
          workRunId: textId(staged.workRunId, 'Work Run ID'),
          workRunPath: relativePath(staged.workRunPath, 'Work Run path'),
          workInputFingerprint,
          workStagingPath: undefined,
          lastOperation: 'workflow.agent.start',
          nextAction: 'Submit explicit verification evidence with verify.',
          stage: 'awaiting_verification',
          updatedAt: new Date().toISOString(),
        }));
        receiptStore.clearStageInput?.(flowId, 'awaiting_work');
        return result(resumed);
      }
      if (staged?.workInputFingerprint !== undefined) {
        if (staged.workInputFingerprint !== workInputFingerprint) {
          throw new Error('Research-to-Work startWork input changed');
        }
        throw new Error('Research-to-Work staged owner identity is incomplete');
      }
      if (!awaiting.workInputFingerprint) {
        receiptStore.update(flowId, 'awaiting_work', (item) => ({
          ...item,
          workInputFingerprint,
          lastOperation: 'workflow.agent.start.claimed',
          updatedAt: new Date().toISOString(),
        }));
      }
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
      const agentId = textId(started.agent ?? agent, 'agent');
      const workRunPath = relativePath(started.runPath ?? started.path, 'Work Run path');
      const workStagingPath = receiptStore.writeStageInput?.(flowId, 'awaiting_work', {
        workInputFingerprint,
        agentId,
        workRunId,
        workRunPath,
      });
      const updated = receiptStore.update(flowId, 'awaiting_work', (item) => ({
        ...item,
        agentId,
        workRunId,
        workRunPath,
        workInputFingerprint,
        workStagingPath,
        lastOperation: 'workflow.agent.start',
        nextAction: 'Submit explicit verification evidence with verify.',
        stage: 'awaiting_verification',
        updatedAt: new Date().toISOString(),
      }));
      receiptStore.clearStageInput?.(flowId, 'awaiting_work');
      return result(updated, { handoff: started });
    } catch (error) {
      const staged = receiptStore.readStageInput?.(flowId, 'awaiting_work');
      if (staged?.workInputFingerprint === workInputFingerprint && typeof staged.workRunId === 'string') {
        throw error;
      }
      return fail(flowId, 'awaiting_work', error);
    }
  };

  const verify = async (flowId: string, input: ResearchToWorkVerificationInput): Promise<ResearchToWorkResult> => {
    const current = receiptStore.read(flowId);
    if (!current) throw new Error(`Research-to-Work receipt not found: ${flowId}`);
    if (current.stage === 'awaiting_promotion' || current.stage === 'promoted') {
      const summary = requiredInputText(input.summary, 'verification summary');
      const evidence = explicitEvidence(input.evidence);
      const knowledge = boundedKnowledge(input.knowledge ? asRecord(input.knowledge) : {});
      const verificationFingerprint = fingerprintRecoveryValue({ summary, evidence, knowledge });
      if (!current.verificationFingerprint || current.verificationFingerprint !== verificationFingerprint) {
        throw new Error('Verification fingerprint is stale');
      }
      return replay(current);
    }
    try {
      const awaiting = requireReceipt(flowId, 'awaiting_verification');
      const resumeMode = input.resume === true;
      const pending = resumeMode
        ? pendingVerifications.get(flowId) ?? (() => {
          const staged = receiptStore.readStageInput?.(flowId, 'awaiting_verification');
          if (!staged || typeof staged.summary !== 'string' || !Array.isArray(staged.evidence)) return undefined;
          return {
            summary: staged.summary,
            evidence: staged.evidence.filter((item): item is string => typeof item === 'string'),
            knowledge: isRecord(staged.knowledge) ? staged.knowledge : {},
          };
        })()
        : undefined;
      if (resumeMode && !pending) throw new Error('Original verification input is unavailable; provide verify summary and evidence again');
      const evidence = pending ? [...pending.evidence] : explicitEvidence(input.evidence);
      const summary = pending ? pending.summary : requiredInputText(input.summary, 'verification summary');
      const knowledge = boundedKnowledge(pending?.knowledge ?? (input.knowledge ? asRecord(input.knowledge) : {}));
      const verificationFingerprint = fingerprintRecoveryValue({ summary, evidence, knowledge });
      if (!resumeMode && awaiting.verificationFingerprint && awaiting.verificationFingerprint !== verificationFingerprint) {
        throw new Error('Verification fingerprint is stale');
      }
      if (!resumeMode) {
        if (pendingVerifications.size >= 64) {
          const oldest = pendingVerifications.keys().next().value;
          if (typeof oldest === 'string') pendingVerifications.delete(oldest);
        }
        pendingVerifications.set(flowId, { summary, evidence: [...evidence], knowledge });
      }
      if (!resumeMode) {
        const stagingPath = receiptStore.writeStageInput?.(flowId, 'awaiting_verification', { summary, evidence, knowledge });
        if (stagingPath) receiptStore.update(flowId, 'awaiting_verification', (item) => ({ ...item, verificationStagingPath: stagingPath, updatedAt: new Date().toISOString() }));
      }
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
        if (route.state !== 'accepted') {
          throw new Error('Work Run leave did not produce an accepted completion');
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
      const sources = boundedReferences(provenanceChain(latest), evidence);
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
        verificationStagingPath: undefined,
        lastOperation: 'memory.research.record.save',
        nextAction: 'A person reviewer must call promote.',
        stage: 'awaiting_promotion',
        updatedAt: new Date().toISOString(),
      }));
      receiptStore.clearStageInput?.(flowId, 'awaiting_verification');
      pendingVerifications.delete(flowId);
      return result(updated, leaveResult ? { leave: leaveResult, draft: saved } : { draft: saved });
    } catch (error) {
      return fail(flowId, 'awaiting_verification', error);
    }
  };

  const promote = async (flowId: string, input: ResearchToWorkPromotionInput): Promise<ResearchToWorkResult> => {
    const current = receiptStore.read(flowId);
    if (!current) throw new Error(`Research-to-Work receipt not found: ${flowId}`);
    const title = requiredInputText(input.title, 'promotion title');
    const slug = requiredInputText(input.slug, 'promotion slug');
    if (!PROMOTION_SLUG_RE.test(slug) || slug.length > 128) throw new Error('Promotion slug must be a safe lowercase kebab-case segment');
    if (!promotionAuth) {
      throw new Error('Project knowledge promotion requires an authenticated human, approver, or admin');
    }
    if (current.stage === 'promoted') {
      if (current.draftContentHash !== input.expectedContentHash || current.promotionReviewer !== input.reviewer || current.promotionSlug !== slug || current.promotionTitleFingerprint !== sha256(title)) {
        throw new Error('Promotion replay input changed');
      }
      return replay(current);
    }
    const awaiting = requireReceipt(flowId, 'awaiting_promotion');
    if (!awaiting.draftContentHash || input.expectedContentHash !== awaiting.draftContentHash) throw new Error('Research draft content hash is stale');
    if (!/^person:[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(input.reviewer)) throw new Error('Promotion reviewer must be person:<name>');
    if (awaiting.promotionReviewer && awaiting.promotionReviewer !== input.reviewer) throw new Error('Promotion reviewer replay input changed');
    if (awaiting.promotionTitleFingerprint && awaiting.promotionTitleFingerprint !== sha256(title)) throw new Error('Promotion title replay input changed');
    if (awaiting.promotionSlug && awaiting.promotionSlug !== slug) throw new Error('Promotion slug replay input changed');
    if (promotionAuth) {
      const role = promotionAuth.role;
      const actor = promotionAuth.actor?.trim();
      if (!role || !new Set(['human', 'approver', 'admin']).has(role)) {
        throw new Error('Project knowledge promotion requires an authenticated human, approver, or admin');
      }
      if (!actor || input.reviewer.trim() !== `person:${actor}`) {
        throw new Error('Promotion reviewer must match the authenticated actor');
      }
    }
    try {
      const stagingPath = receiptStore.writeStageInput?.(flowId, 'awaiting_promotion', { ...input, title, slug });
      const prepared = receiptStore.update(flowId, 'awaiting_promotion', (item) => ({
        ...item,
        promotionReviewer: input.reviewer,
        promotionTitleFingerprint: sha256(title),
        promotionSlug: slug,
        ...(stagingPath ? { promotionStagingPath: stagingPath } : {}),
        updatedAt: new Date().toISOString(),
      }));
      const promoted = asRecord(await invoke('memory.project.knowledge.promote', {
        project: prepared.projectId,
        recordId: prepared.researchDraftPath?.split('/').at(-1)?.replace(/\.json$/u, '') ?? '',
        expectedContentHash: prepared.draftContentHash,
        reviewer: prepared.promotionReviewer,
        title,
        slug,
        citations: promotionRefs(prepared),
        apply: true,
      }));
      const promotion = asRecord(promoted.receipt);
      const updated = receiptStore.update(flowId, 'awaiting_promotion', (item) => ({
        ...item,
        promotedKnowledgePath: relativePath(promoted.path, 'promoted knowledge path'),
        promotionFingerprint: boundedRequiredString(promotion.fingerprint ?? promoted.fingerprint ?? sha256(JSON.stringify(promoted)), 'promotion fingerprint'),
        promotionStagingPath: undefined,
        lastOperation: 'memory.project.knowledge.promote',
        nextAction: 'Flow promoted; inspect for the replay receipt.',
        stage: 'promoted',
        updatedAt: new Date().toISOString(),
      }));
      receiptStore.clearStageInput?.(flowId, 'awaiting_promotion');
      return result(updated, { promotion: promoted });
    } catch (error) {
      const latest = receiptStore.read(flowId);
      if (latest?.stage === 'promoted') {
        const samePromotion = latest.draftContentHash === awaiting.draftContentHash
          && latest.promotionReviewer === input.reviewer
          && latest.promotionSlug === slug
          && latest.promotionTitleFingerprint === sha256(title)
          && latest.promotedKnowledgePath;
        if (samePromotion) return replay(latest);
        throw new Error('Promotion replay input changed; owner effects were not reconciled');
      }
      if (error instanceof Error && /authenticated human|authenticated actor/u.test(error.message)) throw error;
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
      } catch (error) {
        diagnostics.push(`missing_${key}_record`);
        diagnostics.push(boundedDiagnostic(error));
      }
    };
    await read('source', 'source.get', { id: current.sourceId });
    if (current.question) {
      const inspectedCitations = boundedCitationPaths(current.citations, current.evidencePath);
      const queryRecord: Record<string, unknown> = {
        query: current.question,
        trace: current.queryFingerprint ? { fingerprint: current.queryFingerprint } : {},
        citations: inspectedCitations.map((path) => ({ path })),
      };
      records.query = queryRecord;
      if (!current.queryFingerprint) diagnostics.push('missing_query_trace');
      const expectedBasis = current.citationBasisFingerprint ?? citationBasisFingerprint(current.citations);
      if (citationBasisFingerprint(inspectedCitations) !== expectedBasis) diagnostics.push('stale_citation_basis');
    } else diagnostics.push('missing_query_basis');
    if (current.ingestRunId) await read('ingest', 'source.ingest.inspect', { runId: current.ingestRunId });
    if (current.evidencePath) await read('evidence', 'vault.read', { path: current.evidencePath });
    if (current.decisionPath) await read('decision', 'conversation.decision.get', { path: current.decisionPath });
    if (current.workItemId) await read('issue', 'project.issue.get', { project: current.projectId, slug: current.workItemId.split('/').at(-1) });
    if (current.workRunId && current.agentId) await read('workRun', 'workflow.agent.doctor', { project: current.projectId, agent: current.agentId, work_run_id: current.workRunId });
    if (current.researchDraftPath) await read('draft', 'vault.read', { path: current.researchDraftPath });
    if (current.promotedKnowledgePath) await read('promotedKnowledge', 'vault.read', { path: current.promotedKnowledgePath });
    const diagnosticStage = current.stage === 'failed' ? current.failedStage ?? 'awaiting_decision' : current.stage;
    const requiredByStage: Partial<Record<ResearchToWorkStage, Array<[keyof ResearchToWorkFlowReceipt, string]>>> = {
      awaiting_decision: [['evidencePath', 'missing_evidence_path'], ['ingestRunId', 'missing_ingest_run_id'], ['question', 'missing_query_basis'], ['queryFingerprint', 'missing_query_fingerprint']],
      awaiting_work: [['decisionPath', 'missing_decision_path'], ['workItemId', 'missing_work_item_id']],
      awaiting_verification: [['decisionPath', 'missing_decision_path'], ['workItemId', 'missing_work_item_id'], ['agentId', 'missing_agent_id'], ['workRunId', 'missing_work_run_id']],
      awaiting_promotion: [['workItemId', 'missing_work_item_id'], ['workRunId', 'missing_work_run_id'], ['researchDraftPath', 'missing_research_draft_path'], ['draftContentHash', 'missing_draft_content_hash']],
      promoted: [['decisionPath', 'missing_decision_path'], ['workItemId', 'missing_work_item_id'], ['agentId', 'missing_agent_id'], ['workRunId', 'missing_work_run_id'], ['researchDraftPath', 'missing_research_draft_path'], ['promotedKnowledgePath', 'missing_promoted_knowledge_path']],
    };
    for (const [field, diagnostic] of requiredByStage[diagnosticStage] ?? []) {
      if (!current[field]) diagnostics.push(diagnostic);
    }
    if (current.workRunId && !current.agentId) diagnostics.push('missing_agent_id');
    records.diagnostics = { flowId: current.flowId, items: diagnostics.slice(-MAX_DIAGNOSTICS) };
    records.nextAction = { flowId: current.flowId, value: current.nextAction };
    return result({ ...current, diagnostics: diagnostics.slice(-MAX_DIAGNOSTICS) }, { records, diagnostics: diagnostics.slice(-MAX_DIAGNOSTICS) });
  };
  const resume = async (flowId: string): Promise<ResearchToWorkResult> => {
    const current = receiptStore.read(flowId);
    if (!current) throw new Error(`Research-to-Work receipt not found: ${flowId}`);
    if (current.stage === 'promoted') return inspect(flowId);
    if (current.stage === 'failed' && current.startStagingPath) {
      const stagedStart = receiptStore.readStageInput?.(flowId, 'failed');
      if (stagedStart && stagedStart.kind === 'start' && isRecord(stagedStart.input)) {
        return start(stagedStart.input as unknown as ResearchToWorkStartInput);
      }
      return recoveryResult(current, 'awaiting_decision', ['projectId', 'sourceId', 'sourceRevision', 'question'], 'Original start input is unavailable; provide start inputs again.');
    }
    const failedStage = current.stage === 'failed' ? current.failedStage ?? 'awaiting_decision' : current.stage;
    const staged = RECOVERABLE_STAGES.includes(failedStage)
      ? receiptStore.readStageInput?.(flowId, failedStage)
      : undefined;
    const hasRecoveryInput = Boolean(staged) || (failedStage === 'awaiting_verification' && pendingVerifications.has(flowId));
    if (current.stage === 'failed' && !hasRecoveryInput) {
      return recoveryResult(
        current,
        failedStage,
        failedStage === 'awaiting_decision'
          ? ['title', 'nextAction']
          : failedStage === 'awaiting_work'
            ? ['agent', 'objective']
            : failedStage === 'awaiting_verification'
              ? ['summary', 'evidence']
              : ['expectedContentHash', 'reviewer', 'title', 'slug'],
        `Original ${failedStage} input is unavailable; provide the required bounded inputs again.`,
      );
    }
    if (current.stage === 'failed') {
      receiptStore.update(flowId, 'failed', (item) => ({ ...item, stage: failedStage, failedStage: undefined, updatedAt: new Date().toISOString() }));
    }
    if (failedStage === 'awaiting_decision') {
      if (!staged) return recoveryResult(current, failedStage, ['title', 'nextAction'], 'Original decision input is unavailable; provide decide title and nextAction again.');
      return decide(flowId, staged as ResearchToWorkDecisionInput);
    }
    if (failedStage === 'awaiting_work') {
      if (!staged) return recoveryResult(current, failedStage, ['agent', 'objective'], 'Original work input is unavailable; provide startWork agent and objective again.');
      return startWork(flowId, staged as ResearchToWorkStartWorkInput);
    }
    if (failedStage === 'awaiting_verification') {
      if (!staged && !pendingVerifications.has(flowId)) return recoveryResult(current, failedStage, ['summary', 'evidence'], 'Original verification input is unavailable; provide verify summary and evidence again.');
      return verify(flowId, { agent: current.agentId, summary: '', evidence: [], resume: true });
    }
    if (failedStage === 'awaiting_promotion') {
      if (!staged) return recoveryResult(current, failedStage, ['expectedContentHash', 'reviewer', 'title', 'slug'], 'Original promotion input is unavailable; provide promote inputs again.');
      return promote(flowId, staged as ResearchToWorkPromotionInput);
    }
    return inspect(flowId);
  };

  return { start, decide, startWork, verify, promote, inspect, resume };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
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
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('Research-to-Work query citations must be an array');
  return value.map((item, index) => {
    const path = typeof item === 'string'
      ? item.trim()
      : item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>).path === 'string'
        ? ((item as Record<string, unknown>).path as string).trim()
        : '';
    if (!path) throw new Error(`Research-to-Work query citation at index ${index} must contain a non-empty path`);
    return path;
  });
}
function boundedCitationPaths(citations: string[], evidencePath?: string): string[] {
  const bounded = citations.slice(0, MAX_CITATIONS);
  if (evidencePath && !hasEvidenceCitation(bounded, evidencePath)) {
    const evidenceCitation = citations.find((citation) => hasEvidenceCitation([citation], evidencePath));
    if (evidenceCitation && bounded.length > 0) bounded[bounded.length - 1] = evidenceCitation;
  }
  return bounded;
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
function boundedReferences(reserved: string[], extras: string[] = []): string[] {
  const unique: string[] = [];
  for (const reference of [...reserved, ...extras]) {
    if (!reference || unique.includes(reference)) continue;
    unique.push(reference);
    if (unique.length >= MAX_CITATIONS) break;
  }
  return unique;
}
function provenanceRefs(receipt: ResearchToWorkFlowReceipt): string[] {
  return boundedReferences([
    `source:${receipt.sourceId}`,
    ...(receipt.sourcePath ? [`source-path:${receipt.sourcePath}`] : []),
    ...(receipt.ingestRunId ? [`ingest:${receipt.ingestRunId}`] : []),
    ...(receipt.evidencePath ? [`evidence:${receipt.evidencePath}`] : []),
    ...(receipt.queryFingerprint ? [`query-fingerprint:${receipt.queryFingerprint}`] : []),
    ...(receipt.verificationFingerprint ? [`verification-fingerprint:${receipt.verificationFingerprint}`] : []),
    ...(receipt.decisionPath ? [`decision-path:${receipt.decisionPath}`] : []),
    ...(receipt.workItemId ? [`work-item-id:${receipt.workItemId}`] : []),
    ...(receipt.workRunId ? [`work-run-id:${receipt.workRunId}`] : []),
  ], receipt.citations);
}
function provenanceChain(receipt: ResearchToWorkFlowReceipt): string[] {
  return provenanceRefs(receipt);
}
function promotionRefs(receipt: ResearchToWorkFlowReceipt): string[] {
  return boundedReferences([], receipt.citations);
}
function citationBasis(citations: string[]): string[] {
  return [...new Set(citations.filter((citation) => !citation.startsWith('01-Projects/') || !citation.includes('/runs/research-to-work/')))].sort();
}
function citationBasisFingerprint(citations: string[]): string {
  return sha256(JSON.stringify(citationBasis(citations)));
}
function recoveryResult(receipt: ResearchToWorkFlowReceipt, failedStage: string, required: string[], message: string): ResearchToWorkResult {
  return {
    flowId: receipt.flowId,
    stage: receipt.stage,
    receipt,
    recovery: { status: 'input_required', failedStage, required, message },
  };
}
function stageDecisionInput(input: ResearchToWorkDecisionInput, title: string, nextAction: string): Record<string, unknown> {
  return { ...input, title, nextAction };
}
function queryFingerprint(query: Record<string, unknown>, question: string, citations: string[], selection: Record<string, unknown> = {}): string {
  const explicit = explicitQueryFingerprint(query);
  return explicit ?? sha256(JSON.stringify({ question, selection: canonicalSelectionJson(selection), citations: citationBasis(citations) }));
}

function fingerprintResearchToWorkInput(input: ResearchToWorkStartInput): string {
  return fingerprintResearchToWorkStartInput(input);
}
function boundedDiagnostic(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const redacted = redactDiagnosticSecrets(redactAbsolutePaths(message));
  return redacted.slice(0, MAX_FIELD_LENGTH) || 'Research-to-Work operation failed';
}
function redactDiagnosticSecrets(value: string): string {
  const assignmentKey = '(?:[A-Za-z0-9][A-Za-z0-9_.-]*[_-])?(?:token|secret|password|passwd|api[_-]?key|authorization|bearer|credential|private[_-]?key|access[_-]?key|jwt)(?:[A-Za-z0-9_.-]*)';
  const schemesRedacted = value.replace(
    /\b(?:bearer|basic)\s+[^\s,;)}\]]+/giu,
    (match) => `${match.split(/\s+/u)[0]} [REDACTED]`,
  );
  const redactedAssignments = schemesRedacted.replace(
    new RegExp(`(["']?${assignmentKey}["']?\\s*[=:]\\s*)(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s,;)}\\]]+)`, 'giu'),
    '$1[REDACTED]',
  );
  return redactedAssignments.replace(
    /(^|[^\p{L}\p{N}_-])(eyJ[A-Za-z0-9_-]{1,512}\.[A-Za-z0-9_-]{0,512}\.[A-Za-z0-9_-]{0,1024})(?=$|[^\p{L}\p{N}_-])/gu,
    '$1[REDACTED]',
  );
}
function atomicJson(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  try {
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}
function explicitQueryFingerprint(query: Record<string, unknown>): string | undefined {
  const trace = isRecord(query.trace) ? query.trace : undefined;
  const candidate = trace?.fingerprint ?? query.traceFingerprint;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
}
class QueryCitationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueryCitationValidationError';
  }
}

async function validateQueryCitations(catalog: OperationCatalog, citations: string[], evidencePath?: string): Promise<void> {
  if (citations.length === 0) throw new QueryCitationValidationError('query.answer returned no citation targets');
  const readOperation = typeof catalog.get === 'function' ? catalog.get('vault.read') : undefined;
  for (const citation of citations) {
    const fragmentIndex = citation.indexOf('#');
    const target = fragmentIndex < 0 ? citation : citation.slice(0, fragmentIndex);
    const fragment = fragmentIndex < 0 ? '' : citation.slice(fragmentIndex + 1);
    let params: Array<readonly [string, string]>;
    let decodedFragment: string;
    try {
      params = decodeUriParams(fragment);
      decodedFragment = decodeUriComponentBounded(fragment);
    } catch {
      throw new QueryCitationValidationError('query.answer citation fragment encoding is invalid');
    }
    if (
      params.some(([key, entryValue]) => isSensitiveUrlQueryKey(key)
        || containsSensitiveSelectionValue(entryValue)
        || containsSensitiveSelectionValue(`${key}=${entryValue}`))
      || containsSensitiveSelectionValue(decodedFragment)
    ) {
      throw new QueryCitationValidationError('query.answer citation fragment must not contain credentials');
    }
    if (
      target.includes('\\')
      || target.includes('\0')
      || target.split('/').some((part) => part === '' || part === '.' || part === '..')
      || /^https?:\/\//iu.test(target)
      || /^file:/iu.test(target)
      || /^[A-Za-z]:/u.test(target)
      || (!readOperation && evidencePath !== undefined && target !== evidencePath)
    ) throw new QueryCitationValidationError(`query.answer citation target is not a local searchable Evidence Note: ${target}`);
    if (readOperation) {
      const value = asRecord(await catalog.invoke('vault.read', { path: target }));
      if (typeof value.content !== 'string' || !value.content.trim()) throw new QueryCitationValidationError(`query.answer citation target is missing or not searchable: ${target}`);
    }
  }
}
function hasEvidenceCitation(citations: string[], evidencePath: string): boolean {
  return citations.some((citation) => citation === evidencePath || citation.startsWith(`${evidencePath}#`));
}
