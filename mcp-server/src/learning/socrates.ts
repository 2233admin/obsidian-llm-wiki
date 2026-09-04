import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import type { SettingsService } from '../../../packages/settings-platform/dist/src/index.js';
import {
  AgentDomainService,
  type AgentProfileId,
  type ProjectAgentBindingId,
  type ThreadId,
  type ThreadReferenceCreate,
} from '../../../packages/agent-domain/dist/src/index.js';
import {
  AgentModelRuntime,
  InMemoryModelReceiptStore,
  type ModelInvocationRequest,
  type ModelLock,
  type ModelProvider,
  type ModelRuntimeOptions,
} from '../agent-runtime/model-runtime.js';
import { appendGovernedUsage } from '../agent-domain/operations.js';
import type { Operation, OperationContext, OperationWritePolicy } from '../core/types.js';
import {
  LearningService,
  type LearningEvidenceSnapshot,
  type LearningReceiptReference,
} from "./contracts.js";

export const SOCRATES_SCHEMA = 'llmwiki.socrates-learning' as const;
export const SOCRATES_SCHEMA_VERSION = 1 as const;
export const SOCRATES_MODES = ['socratic', 'explain_zero', 'examples', 'free', 'custom', 'writeback'] as const;
export type SocratesMode = (typeof SOCRATES_MODES)[number];
export type LearningSessionStatus = 'open' | 'evidence-bound' | 'turn_running' | 'turn-running' | 'turn-recorded' | 'failed' | 'stale' | 'closed';
export type ProbeStatus = 'eligible' | 'claimed' | 'running' | 'validated' | 'failed' | 'dropped';
export type QuestionState = 'pending' | 'shown' | 'clicked' | 'dropped' | 'expired';
export type WritebackStatus = 'draft' | 'review_required' | 'governed_apply' | 'promoted' | 'denied';

export interface Citation {
  id: string;
  source: string;
  locator?: string;
  quote?: string;
}

export interface EvidenceSnapshot {
  snapshotId: string;
  contextFingerprint: string;
  sourceIdentities: string[];
  citations: Citation[];
  capturedAt: string;
  fingerprint: string;
}

export interface LearningSession {
  schema: typeof SOCRATES_SCHEMA;
  schemaVersion: typeof SOCRATES_SCHEMA_VERSION;
  sessionId: string;
  projectId: string;
  agentId: string;
  profileId: string;
  profileRevision: number;
  bindingId: string;
  bindingRevision: number;
  threadId: string;
  threadRevision: number;
  mode: SocratesMode;
  customTemplate?: string;
  status: LearningSessionStatus;
  contextFingerprint: string;
  modelLock: ModelLock;
  budget: { maxTurns: number; turnsUsed: number; maxProbes: number; probesUsed: number };
  memoryRevisionId?: string;
  evidenceSnapshot?: LearningEvidenceSnapshot;
  revision: number;
  createdAt: string;
  lastActivityAt: string;
  fingerprint: string;
}

export interface LearningTurnArtifact {
  schema: typeof SOCRATES_SCHEMA;
  schemaVersion: typeof SOCRATES_SCHEMA_VERSION;
  artifactId: string;
  sessionId: string;
  ordinal: number;
  userInput: string;
  userPacket: string;
  mode: SocratesMode;
  assistantOutput: Record<string, unknown>;
  citations: Citation[];
  evidenceFingerprint: string;
  modelReceipt: Record<string, unknown>;
  usageEventId: string;
  outputClass: 'view' | 'knowledge-claim';
  provenance: string[];
  createdAt: string;
  fingerprint: string;
}

export interface DeepProbeJob {
  schema: typeof SOCRATES_SCHEMA;
  schemaVersion: typeof SOCRATES_SCHEMA_VERSION;
  jobId: string;
  sessionId: string;
  sourceSnapshot: Record<string, unknown>;
  evidenceSnapshot: EvidenceSnapshot;
  anchor: string;
  atom: string;
  chip: string;
  userText: string;
  latestReply: string;
  configSnapshot: Record<string, unknown>;
  budgetSnapshot: Record<string, unknown>;
  cursor: number;
  lease: { owner: string; expiresAt: string } | null;
  status: ProbeStatus;
  resultArtifactId?: string;
  createdAt: string;
  expiresAt: string;
  revision: number;
  fingerprint: string;
}

export interface DeepQuestion {
  schema: typeof SOCRATES_SCHEMA;
  schemaVersion: typeof SOCRATES_SCHEMA_VERSION;
  questionId: string;
  sessionId: string;
  text: string;
  why: string;
  axis: string;
  grounding: string;
  anchors: string[];
  timing: 'next-turn' | 'later';
  target: string;
  depth: number;
  atom: string;
  bornRound: number;
  seq: number;
  state: QuestionState;
  published: boolean;
  createdAt: string;
  expiresAt: string;
  fingerprint: string;
}

export interface LearningWriteback {
  schema: typeof SOCRATES_SCHEMA;
  schemaVersion: typeof SOCRATES_SCHEMA_VERSION;
  writebackId: string;
  projectId: string;
  recordId: string;
  sessionId: string;
  artifactId: string;
  title: string;
  content: string;
  sourceNodes: string[];
  draftPath: string;
  status: WritebackStatus;
  revision: number;
  actor: string;
  createdAt: string;
  updatedAt: string;
  fingerprint: string;
  researchContentHash?: string;
  promotionReceipt?: Record<string, unknown>;
}

export interface SocratesModelFactory {
  (context: { project: string; agent: string; thread: string }): Pick<AgentModelRuntime, 'invoke'>;
}

export interface SocratesOperationsOptions {
  vaultPath: string;
  settingsService: SettingsService;
  environment?: NodeJS.ProcessEnv;
  modelFactory?: SocratesModelFactory;
  agentDomain?: AgentDomainService;
  learningService?: LearningService;
  projectMemorySave?: (ctx: OperationContext, params: Record<string, unknown>) => Promise<unknown>;
  promotion?: (ctx: OperationContext, writeback: LearningWriteback, approvedBy: string) => Promise<Record<string, unknown>>;
}
const MODES: Record<SocratesMode, true> = { socratic: true, explain_zero: true, examples: true, free: true, custom: true, writeback: true };
const SAFE_ID = /^[A-Za-z][A-Za-z0-9._:/-]{0,159}$/u;
const SAFE_DIGEST = /^sha256:[a-f0-9]{64}$/u;
const MAX_TEXT = 200_000;
const DEFAULT_MODEL: ModelLock = {
  provider: 'ollama',
  model: 'qwen3:8b',
  baseUrl: 'http://127.0.0.1:11434/v1',
  mode: 'local',
  policyFingerprint: 'sha256:llmwiki-socrates-default',
};

function stable(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}`;
}

function digest(value: unknown): string {
  return `sha256:${createHash('sha256').update(stable(value), 'utf8').digest('hex')}`;
}

function text(value: unknown, field: string, max = MAX_TEXT): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${field} must be a non-empty bounded string`);
  return value.trim();
}

function id(value: unknown, field: string): string {
  const result = text(value, field, 200);
  if (!SAFE_ID.test(result)) throw new Error(`${field} must be a canonical identifier`);
  return result;
}

function revision(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`${field} must be a positive integer`);
  return value as number;
}

function cursor(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(field + ' must be a non-negative integer');
  return value as number;
}

function mode(value: unknown, field = 'mode'): SocratesMode {
  if (typeof value !== 'string' || !(value in MODES)) throw new Error(field + ' must be one of ' + SOCRATES_MODES.join(', '));
  return value as SocratesMode;
}

function parseJsonOutput(value: string): Record<string, unknown> {
  const candidate = value.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/u, '');
  let parsed: unknown;
  try { parsed = JSON.parse(candidate); } catch { throw new Error('Model output must be valid JSON for the selected learning mode'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Model output must be a JSON object');
  return parsed as Record<string, unknown>;
}

function nonEmpty(value: unknown, field: string, max = 20_000): string {
  return text(value, field, max);
}

function normalizedModeOutput(selected: SocratesMode, raw: string, customTemplate?: string): Record<string, unknown> {
  const parsed = parseJsonOutput(raw);
  if (selected === 'socratic') return { hint: nonEmpty(parsed.hint, 'hint'), counterQuestion: nonEmpty(parsed.counterQuestion, 'counterQuestion') };
  if (selected === 'explain_zero') return { explanation: nonEmpty(parsed.explanation, 'explanation'), assumptions: Array.isArray(parsed.assumptions) ? parsed.assumptions.filter((v): v is string => typeof v === 'string').slice(0, 20) : [] };
  if (selected === 'examples') {
    if (!Array.isArray(parsed.examples) || parsed.examples.length !== 2) throw new Error('examples mode requires exactly two examples');
    return { explanation: nonEmpty(parsed.explanation, 'explanation'), examples: parsed.examples.map((v, i) => nonEmpty(v, `examples[${i}]`)) };
  }
  if (selected === 'free') return { answer: nonEmpty(parsed.answer, 'answer') };
  if (selected === 'custom') {
    if (!customTemplate) throw new Error('custom mode requires a versioned customTemplate');
    return { template: customTemplate, result: nonEmpty(parsed.result, 'result') };
  }
  return { draft: nonEmpty(parsed.draft, 'draft'), title: nonEmpty(parsed.title ?? 'Socrates learning draft', 'title', 300) };
}

function validateCitation(value: unknown, index: number): Citation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`citations[${index}] must be an object`);
  const record = value as Record<string, unknown>;
  return {
    id: id(record.id, `citations[${index}].id`),
    source: text(record.source, `citations[${index}].source`, 1000),
    ...(record.locator === undefined ? {} : { locator: text(record.locator, `citations[${index}].locator`, 1000) }),
    ...(record.quote === undefined ? {} : { quote: text(record.quote, `citations[${index}].quote`, 20_000) }),
  };
}

function evidenceSnapshot(value: unknown): EvidenceSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('evidenceSnapshot must be an object');
  const record = value as Record<string, unknown>;
  const snapshot = {
    snapshotId: id(record.snapshotId, 'evidenceSnapshot.snapshotId'),
    contextFingerprint: text(record.contextFingerprint, 'evidenceSnapshot.contextFingerprint', 200),
    sourceIdentities: Array.isArray(record.sourceIdentities) ? record.sourceIdentities.map((v, i) => text(v, `sourceIdentities[${i}]`, 1000)) : [],
    citations: Array.isArray(record.citations) ? record.citations.map(validateCitation) : [],
    capturedAt: text(record.capturedAt, 'evidenceSnapshot.capturedAt', 100),
  };
  if (!snapshot.citations.length) throw new Error('evidenceSnapshot must contain at least one citation');
  const expected = digest(snapshot);
  if (record.fingerprint !== expected) throw new Error('evidenceSnapshot fingerprint mismatch');
  return { ...snapshot, fingerprint: expected };
}

function policy(targets: (params: Record<string, unknown>) => string[]): OperationWritePolicy {
  return { realWrite: 'always', targets: (_ctx, params) => targets(params), audit: 'required' };
}

class SocratesStore {
  readonly root: string;
  constructor(vaultPath: string) {
    this.root = join(vaultPath, '_llmwiki', 'learning', 'v1');
    mkdirSync(this.root, { recursive: true });
  }
  private path(kind: string, recordId: string): string { return join(this.root, kind, `${encodeURIComponent(recordId)}.json`); }
  read<T>(kind: string, recordId: string): T | null {
    const path = this.path(kind, recordId);
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  }
  list<T>(kind: string): T[] {
    const directory = join(this.root, kind);
    if (!existsSync(directory)) return [];
    return readdirSync(directory).filter((name) => name.endsWith('.json')).flatMap((name) => {
      try { return [JSON.parse(readFileSync(join(directory, name), 'utf8')) as T]; } catch { return []; }
    });
  }
  write(kind: string, recordId: string, value: unknown): void {
    const path = this.path(kind, recordId);
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value)}\n`, 'utf8');
    renameSync(temporary, path);
  }
}

function actorFrom(ctx: OperationContext, requested?: unknown): string {
  const actor = requested ?? ctx.config.collaboration?.actor ?? process.env.VAULT_MIND_ACTOR ?? 'agent';
  return text(actor, 'actor', 200);
}

function approverFrom(ctx: OperationContext, requested: unknown): string {
  const approvedBy = text(requested, 'approvedBy', 200);
  const role = ctx.config.collaboration?.role;
  if (role !== 'human' && role !== 'approver' && role !== 'admin') throw new Error('governed apply requires an authenticated approver role');
  return approvedBy;
}

async function modelFor(options: SocratesOperationsOptions, context: { project: string; agent: string; thread: string }): Promise<Pick<AgentModelRuntime, 'invoke'>> {
  if (options.modelFactory) return options.modelFactory(context);
  const profile = await options.settingsService.agentModelInvocationProfile();
  const provider = (profile.provider || DEFAULT_MODEL.provider) as ModelProvider;
  const modelLock: ModelLock = {
    provider,
    model: profile.model || DEFAULT_MODEL.model,
    baseUrl: profile.baseUrl || DEFAULT_MODEL.baseUrl,
    mode: profile.mode === 'cloud' ? 'cloud' : 'local',
    policyFingerprint: digest({ profile }),
    ...(profile.credential?.secretRef ? { credentialRef: profile.credential.secretRef } : {}),
  };
  const environment = options.environment ?? process.env;
  const runtimeOptions: ModelRuntimeOptions = {
    receiptStore: new InMemoryModelReceiptStore(),
    ...(modelLock.mode === 'cloud' ? { secretResolver: (reference) => reference.provider === 'environment' ? environment[reference.locator] : undefined } : {}),
  };
  return new AgentModelRuntime(runtimeOptions);
}

function defaultSystemPrompt(selected: SocratesMode, customTemplate?: string): string {
  const constraints = {
    socratic: 'Return JSON with exactly hint and counterQuestion. Give one concise hint and one counter-question.',
    explain_zero: 'Return JSON with explanation and optional assumptions. Explain from zero and assume no background.',
    examples: 'Return JSON with explanation and exactly two examples.',
    free: 'Return JSON with answer.',
    custom: `Return JSON with result matching this versioned template: ${customTemplate ?? ''}`,
    writeback: 'Return JSON with draft and optional title. Produce reviewable draft content only; never claim promotion.',
  }[selected];
  return `You are the Socrates learning tutor. ${constraints} Evidence is authoritative; if it is insufficient, say so. Never invent citations.`;
}

function buildRequest(session: LearningSession, input: string, evidence: EvidenceSnapshot, turnId = String(session.budget.turnsUsed + 1)): ModelInvocationRequest {
  return {
    invocationId: `learning/turn/${session.sessionId}/${turnId}`,
    idempotencyKey: `learning.turn:${session.sessionId}:${turnId}`,
    modelLock: session.modelLock,
    messages: [
      { role: 'system', content: defaultSystemPrompt(session.mode, session.customTemplate) },
      { role: 'user', content: JSON.stringify({ input, evidence }) },
    ],
    maxOutputTokens: 4096,
    temperature: 0.2,
  };
}

function currentSession(store: SocratesStore, sessionId: unknown): LearningSession {
  const session = store.read<LearningSession>('sessions', id(sessionId, 'sessionId'));
  if (!session) throw new Error('learning session not found');
  return session;
}

function assertSessionFresh(session: LearningSession, evidence: EvidenceSnapshot): void {
  if (session.contextFingerprint !== evidence.contextFingerprint) throw new Error('stale context fingerprint; recompile evidence before continuing');
  if (session.status === 'closed') throw new Error('learning session is closed');
  if (session.budget.turnsUsed >= session.budget.maxTurns) throw new Error('learning session turn budget exhausted');
}

async function openSession(options: SocratesOperationsOptions, store: SocratesStore, params: Record<string, unknown>): Promise<LearningSession> {
  const projectId = id(params.project, 'project');
  const profileId = id(params.profileId, 'profileId');
  const bindingId = id(params.bindingId, 'bindingId');
  const threadId = id(params.threadId, 'threadId');
  const sessionId = params.sessionId === undefined ? `learning/${randomUUID()}` : id(params.sessionId, 'sessionId');
  const selected = mode(params.mode);
  let contextFingerprint = options.learningService ? undefined : text(params.contextFingerprint, 'contextFingerprint', 200);
  const memoryRevisionId = options.learningService ? id(params.memoryRevisionId, 'memoryRevisionId') : undefined;
  const profileRevision = revision(params.profileRevision, 'profileRevision');
  const bindingRevision = revision(params.bindingRevision, 'bindingRevision');
  let threadRevision = 1;
  if (options.agentDomain) {
    const profile = await options.agentDomain.profiles.readRevision(profileId as AgentProfileId, profileRevision);
    const binding = await options.agentDomain.bindings.read(bindingId as ProjectAgentBindingId);
    const thread = await options.agentDomain.threads.read(threadId as ThreadId);
    if (!profile || profile.revision !== profileRevision) throw new Error('agent profile revision is unavailable');
    if (!binding || binding.projectId !== projectId || binding.profileId !== profileId || binding.revision !== bindingRevision || !binding.enabled) throw new Error('project agent binding is unavailable or stale');
    if (!thread || thread.projectId !== projectId || thread.bindingId !== bindingId || thread.bindingRevision !== bindingRevision || thread.profileId !== profileId || thread.profileRevision !== profileRevision || thread.lifecycle !== 'open') throw new Error('durable thread is unavailable or stale');
    threadRevision = thread.revision;
  }
  const now = new Date().toISOString();
  const existing = store.read<LearningSession>('sessions', sessionId);
  if (existing) {
    if (existing.fingerprint !== digest({ ...existing, fingerprint: undefined })) throw new Error('learning session is corrupted');
    return existing;
  }
  let evidenceSnapshot: LearningEvidenceSnapshot | undefined;
  if (options.learningService) {
    const query = text(params.query ?? params.userInput, 'query');
    const prepared = await options.learningService.prepareEvidence({
      context: { projectId, profileId, profileRevision, bindingId, bindingRevision, threadId, memoryRevisionId: memoryRevisionId as string },
      query,
      snapshotId: `evidence/${sessionId}/open`,
      capturedAt: now,
    });
    contextFingerprint = prepared.context.contextFingerprint;
    evidenceSnapshot = prepared.snapshot;
  }
  if (!contextFingerprint) throw new Error('learning context fingerprint is unavailable');
  const profile = await options.settingsService.agentModelInvocationProfile();
  const modelLock: ModelLock = {
    provider: ((profile.provider || DEFAULT_MODEL.provider) as ModelProvider),
    model: profile.model || DEFAULT_MODEL.model,
    baseUrl: profile.baseUrl || DEFAULT_MODEL.baseUrl,
    mode: profile.mode === 'cloud' ? 'cloud' : 'local',
    policyFingerprint: digest({ profile }),
    ...(profile.credential?.secretRef ? { credentialRef: profile.credential.secretRef } : {}),
  };
  const sessionBase = {
    schema: SOCRATES_SCHEMA,
    schemaVersion: SOCRATES_SCHEMA_VERSION,
    sessionId,
    projectId,
    agentId: id(params.agentId, 'agentId'),
    profileId,
    profileRevision,
    bindingId,
    bindingRevision,
    threadId,
    threadRevision,
    mode: selected,
    ...(selected === 'custom' ? { customTemplate: text(params.customTemplate, 'customTemplate', 2000) } : {}),
    status: (options.learningService ? 'evidence-bound' : 'open') as LearningSessionStatus,
    contextFingerprint,
    ...(memoryRevisionId ? { memoryRevisionId } : {}),
    ...(evidenceSnapshot ? { evidenceSnapshot } : {}),
    modelLock,
    budget: {
      maxTurns: params.maxTurns === undefined ? 20 : revision(params.maxTurns, 'maxTurns'),
      turnsUsed: 0,
      maxProbes: params.maxProbes === undefined ? 5 : revision(params.maxProbes, 'maxProbes'),
      probesUsed: 0,
    },
    revision: 1,
    createdAt: now,
    lastActivityAt: now,
  };
  const session = { ...sessionBase, fingerprint: digest(sessionBase) };
  store.write('sessions', sessionId, session);
  return session;
}
function legacyEvidence(snapshot: LearningEvidenceSnapshot): EvidenceSnapshot {
  const citations = snapshot.citations.map((citation) => {
    const source = snapshot.sourceReceipts.find((item) => item.receiptId === citation.sourceReceiptId);
    return {
      id: citation.citationId,
      source: source?.sourceId ?? citation.sourceReceiptId,
      path: citation.locator,
      snippet: citation.quote ?? '',
    };
  });
  return {
    snapshotId: snapshot.snapshotId,
    contextFingerprint: snapshot.contextFingerprint,
    sourceIdentities: snapshot.sourceReceipts.map((source) => source.sourceId),
    citations,
    capturedAt: snapshot.capturedAt,
    fingerprint: snapshot.fingerprint,
  };
}

async function runPrimaryTurn(options: SocratesOperationsOptions, store: SocratesStore, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const learning = options.learningService;
  if (!learning) throw new Error('governed learning service is unavailable');
  const session = currentSession(store, params.sessionId);
  const turnId = id(params.turnId, 'turnId');
  const input = text(params.userInput, 'userInput');
  if (!session.memoryRevisionId) throw new Error('learning session memory revision is unavailable');
  if (!options.agentDomain) throw new Error('agent domain is required for governed primary turns');
  const agentDomain = options.agentDomain;
  if (session.status === 'closed') throw new Error('learning session is closed');
  if (session.budget.turnsUsed >= session.budget.maxTurns) throw new Error('learning session turn budget exhausted');
  const profile = await options.settingsService.agentModelInvocationProfile();
  const currentModelLock: ModelLock = {
    provider: ((profile.provider || DEFAULT_MODEL.provider) as ModelProvider),
    model: profile.model || DEFAULT_MODEL.model,
    baseUrl: profile.baseUrl || DEFAULT_MODEL.baseUrl,
    mode: profile.mode === 'cloud' ? 'cloud' : 'local',
    policyFingerprint: digest({ profile }),
    ...(profile.credential?.secretRef ? { credentialRef: profile.credential.secretRef } : {}),
  };
  if (digest(currentModelLock) !== digest(session.modelLock)) throw new Error('learning model lock drift detected');

  const running = { ...session, status: 'turn-running' as const, revision: session.revision + 1, lastActivityAt: new Date().toISOString() };
  store.write('sessions', session.sessionId, { ...running, fingerprint: digest({ ...running, fingerprint: undefined }) });
  const query = text(params.query ?? input, 'query');
  const result = await learning.runPrimaryTurn<LearningTurnArtifact>({
    idempotencyKey: `learning.turn:${session.sessionId}:${turnId}`,
    request: { sessionId: session.sessionId, turnId, input, query, modelLock: session.modelLock },
    context: {
      projectId: session.projectId,
      profileId: session.profileId,
      profileRevision: session.profileRevision,
      bindingId: session.bindingId,
      bindingRevision: session.bindingRevision,
      threadId: session.threadId,
      memoryRevisionId: session.memoryRevisionId,
    },
    query,
    snapshotId: `evidence/${session.sessionId}/${turnId}`,
    capturedAt: new Date().toISOString(),
    modelRequest: (prepared) => buildRequest(session, input, legacyEvidence(prepared.snapshot), turnId),
    persistArtifact: async ({ model, evidence }) => {
      let assistantOutput: Record<string, unknown>;
      try {
        assistantOutput = normalizedModeOutput(session.mode, model.outputText ?? '', session.customTemplate);
      } catch (error) {
        throw new Error(error instanceof Error ? error.message : 'invalid model output');
      }
      const legacy = legacyEvidence(evidence);
      const artifactBase = {
        schema: SOCRATES_SCHEMA,
        schemaVersion: SOCRATES_SCHEMA_VERSION,
        artifactId: `artifact/${session.sessionId}/${turnId}`,
        sessionId: session.sessionId,
        ordinal: session.budget.turnsUsed + 1,
        userInput: input,
        userPacket: JSON.stringify({ input, evidence }),
        mode: session.mode,
        assistantOutput,
        citations: legacy.citations,
        evidenceFingerprint: evidence.fingerprint,
        modelReceipt: model.receipt as unknown as Record<string, unknown>,
        usageEventId: `usage/${digest(`model:${session.sessionId}:${turnId}`).slice(7)}`,
        outputClass: session.mode === 'writeback' ? 'knowledge-claim' as const : 'view' as const,
        provenance: [`session:${session.sessionId}`, `evidence:${evidence.fingerprint}`, `invocation:${model.receipt.invocationId}`],
        createdAt: new Date().toISOString(),
      };
      const artifact = { ...artifactBase, fingerprint: digest(artifactBase) };
      store.write('artifacts', artifact.artifactId, artifact);
      return { value: artifact, receiptRefs: [{ type: 'artifact', id: artifact.artifactId, fingerprint: artifact.fingerprint }] };
    },
    recoverArtifact: async (reference) => {
      const artifact = store.read<LearningTurnArtifact>('artifacts', reference.id);
      if (!artifact || artifact.sessionId !== session.sessionId) throw new Error('primary turn artifact is unavailable');
      return artifact;
    },
    appendThread: async ({ artifact }) => {
      const reference: ThreadReferenceCreate = {
        kind: 'artifact',
        referenceId: artifact.id,
        contentHash: artifact.fingerprint ?? digest(artifact.id),
        citations: (session.evidenceSnapshot?.citations ?? []).map((citation) => citation.citationId),
      };
      const appended = await agentDomain.appendThreadReference(socratesThreadId(session.threadId), session.threadRevision, reference, 'agent:' + session.agentId);
      if (appended.status !== 'committed') throw new Error('thread revision conflict while recording learning artifact');
      return { receiptRefs: [{ type: 'thread', id: `thread/${session.threadId}/${appended.record.revision}` }] };
    },
    recordUsage: async ({ model, artifact }) => {
      appendGovernedUsage(options.vaultPath, {
        kind: 'model',
        idempotencyKey: `learning.turn:${session.sessionId}:${turnId}`,
        occurredAt: new Date().toISOString(),
        projectId: session.projectId as `project/${string}`,
        profileId: session.profileId as `agent/${string}`,
        threadId: session.threadId as `thread/${string}`,
        provider: model.receipt.provider,
        model: model.receipt.model,
        operation: 'learning.turn.run',
        provenance: [`agent-turn:${artifact.id}`],
      });
      return { receiptRefs: [{ type: 'usage', id: `usage/${digest(`model:${session.sessionId}:${turnId}`).slice(7)}` }] };
    },
  });
  const finalStatus = result.status === 'succeeded' ? 'turn-recorded' as const : result.status === 'unverifiable' ? 'stale' as const : 'failed' as const;
  const finalSession = { ...running, status: finalStatus, ...(result.status === 'succeeded' && !result.replayed ? { budget: { ...running.budget, turnsUsed: running.budget.turnsUsed + 1 } } : {}), revision: running.revision + 1, lastActivityAt: new Date().toISOString() };
  store.write('sessions', session.sessionId, { ...finalSession, fingerprint: digest({ ...finalSession, fingerprint: undefined }) });
  return { ...result, session: finalSession };
}
function resumeSession(options: SocratesOperationsOptions, store: SocratesStore, params: Record<string, unknown>): LearningSession {
  const session = currentSession(store, params.sessionId);
  if (session.status === 'closed') throw new Error('learning session is closed');
  if (session.status !== 'turn-running' && session.status !== 'turn_running' && session.status !== 'failed' && session.status !== 'stale') return session;
  const resumed = { ...session, status: (options.learningService ? 'evidence-bound' : 'open') as LearningSessionStatus, revision: session.revision + 1, lastActivityAt: new Date().toISOString() };
  store.write('sessions', session.sessionId, { ...resumed, fingerprint: digest({ ...resumed, fingerprint: undefined }) });
  return resumed;
}

function closeSession(store: SocratesStore, params: Record<string, unknown>): LearningSession {
  const session = currentSession(store, params.sessionId);
  if (session.status === 'closed') return session;
  const closed = { ...session, status: 'closed' as const, revision: session.revision + 1, lastActivityAt: new Date().toISOString() };
  store.write('sessions', session.sessionId, { ...closed, fingerprint: digest({ ...closed, fingerprint: undefined }) });
  return closed;
}
async function runTurn(options: SocratesOperationsOptions, store: SocratesStore, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (options.learningService) return runPrimaryTurn(options, store, params);
  const session = currentSession(store, params.sessionId);
  let evidence: EvidenceSnapshot;
  try {
    evidence = evidenceSnapshot(params.evidenceSnapshot);
  } catch (error) {
    return { status: 'unverifiable', reason: error instanceof Error ? error.message : 'invalid evidence snapshot' };
  }
  try {
    assertSessionFresh(session, evidence);
  } catch (error) {
    const stale = { ...session, status: 'stale' as const, revision: session.revision + 1, lastActivityAt: new Date().toISOString() };
    store.write('sessions', session.sessionId, { ...stale, fingerprint: digest({ ...stale, fingerprint: undefined }) });
    return { status: 'stale', reason: error instanceof Error ? error.message : 'session context is stale' };
  }
  const input = text(params.userInput, 'userInput');
  const turn = session.budget.turnsUsed + 1;
  const running = { ...session, status: 'turn_running' as const, revision: session.revision + 1, lastActivityAt: new Date().toISOString() };
  store.write('sessions', session.sessionId, { ...running, fingerprint: digest({ ...running, fingerprint: undefined }) });
  const runtime = await modelFor(options, { project: session.projectId, agent: session.agentId, thread: session.threadId });
  const result = await runtime.invoke(buildRequest(session, input, evidence));
  if (result.receipt.status !== 'succeeded' || !result.outputText) {
    const failed = { ...running, status: 'failed' as const, revision: running.revision + 1, lastActivityAt: new Date().toISOString() };
    store.write('sessions', session.sessionId, { ...failed, fingerprint: digest({ ...failed, fingerprint: undefined }) });
    return { status: 'failed', receipt: result.receipt };
  }
  let assistantOutput: Record<string, unknown>;
  try { assistantOutput = normalizedModeOutput(session.mode, result.outputText, session.customTemplate); } catch (error) {
    const failed = { ...running, status: 'failed' as const, revision: running.revision + 1, lastActivityAt: new Date().toISOString() };
    store.write('sessions', session.sessionId, { ...failed, fingerprint: digest({ ...failed, fingerprint: undefined }) });
    return { status: 'unverifiable', reason: error instanceof Error ? error.message : 'invalid model output', receipt: result.receipt };
  }
  const artifactBase = {
    schema: SOCRATES_SCHEMA,
    schemaVersion: SOCRATES_SCHEMA_VERSION,
    artifactId: `artifact/${randomUUID()}`,
    sessionId: session.sessionId,
    ordinal: turn,
    userInput: input,
    userPacket: JSON.stringify({ input, evidence }),
    mode: session.mode,
    assistantOutput,
    citations: evidence.citations,
    evidenceFingerprint: evidence.fingerprint,
    modelReceipt: result.receipt,
    usageEventId: `usage/${digest(`model:${session.sessionId}:${turn}`).slice(7)}`,
    outputClass: session.mode === 'writeback' ? 'knowledge-claim' as const : 'view' as const,
    provenance: [`session:${session.sessionId}`, `evidence:${evidence.fingerprint}`, `invocation:${result.receipt.invocationId}`],
    createdAt: new Date().toISOString(),
  };
  const artifact = { ...artifactBase, fingerprint: digest(artifactBase) };
  store.write('artifacts', artifact.artifactId, artifact);
  let threadReference: Record<string, unknown> | undefined;
  let threadRevision = session.threadRevision;
  if (options.agentDomain) {
    const reference: ThreadReferenceCreate = {
      kind: 'artifact',
      referenceId: artifact.artifactId,
      recordedAt: artifact.createdAt,
      contentHash: artifact.fingerprint,
      citations: evidence.citations.map((citation) => citation.id),
    };
    const appended = await options.agentDomain.appendThreadReference(socratesThreadId(session.threadId), session.threadRevision, reference, 'agent:' + session.agentId);
    if (appended.status !== 'committed') throw new Error('thread revision conflict while recording learning artifact');
    threadRevision = appended.record.revision;
    threadReference = { threadId: session.threadId, revision: threadRevision, artifactId: artifact.artifactId };
  }
  const updated = {
    ...running,
    status: 'open' as const,
    budget: { ...running.budget, turnsUsed: turn },
    threadRevision,
    revision: running.revision + 1,
    lastActivityAt: artifact.createdAt,
  };
  store.write('sessions', session.sessionId, { ...updated, fingerprint: digest({ ...updated, fingerprint: undefined }) });
  appendGovernedUsage(options.vaultPath, {
    kind: 'model',
    idempotencyKey: `learning.turn:${session.sessionId}:${turn}`,
    occurredAt: artifact.createdAt,
    projectId: session.projectId as `project/${string}`,
    profileId: session.profileId as `agent/${string}`,
    threadId: session.threadId as `thread/${string}`,
    provider: result.receipt.provider,
    model: result.receipt.model,
    operation: 'learning.turn.run',
    provenance: [`agent-turn:${artifact.artifactId}`],
  });
  return { status: 'succeeded', artifact, session: updated, ...(threadReference ? { threadReference } : {}) };
}

function probePrompt(job: DeepProbeJob): string {
  return JSON.stringify({ task: 'Generate bounded deep-learning questions grounded only in the frozen snapshots.', anchor: job.anchor, atom: job.atom, chip: job.chip, userText: job.userText, latestReply: job.latestReply, evidence: job.evidenceSnapshot, output: 'JSON object {questions:[{text,why,axis,grounding,anchors,timing,target,depth}]}; max 5 questions' });
}

function claimProbe(store: SocratesStore, jobId: string, owner: string, now = Date.now()): DeepProbeJob {
  const job = store.read<DeepProbeJob>('probes', jobId);
  if (!job) throw new Error('probe job not found');
  if (job.status === 'dropped' || job.status === 'validated') return job;
  if (job.lease && Date.parse(job.lease.expiresAt) > now && job.lease.owner !== owner) throw new Error('probe lease is held by another worker');
  if (Date.parse(job.expiresAt) <= now) throw new Error('probe job expired');
  const claimed = { ...job, status: 'claimed' as const, lease: { owner, expiresAt: new Date(now + 60_000).toISOString() }, revision: job.revision + 1 };
  store.write('probes', jobId, { ...claimed, fingerprint: digest({ ...claimed, fingerprint: undefined }) });
  return claimed;
}

async function createProbe(store: SocratesStore, params: Record<string, unknown>): Promise<DeepProbeJob> {
  const sessionId = id(params.sessionId, 'sessionId');
  const evidence = evidenceSnapshot(params.evidenceSnapshot);
  const base = {
    schema: SOCRATES_SCHEMA, schemaVersion: SOCRATES_SCHEMA_VERSION,
    jobId: params.jobId === undefined ? `probe/${randomUUID()}` : id(params.jobId, 'jobId'), sessionId,
    sourceSnapshot: typeof params.sourceSnapshot === 'object' && params.sourceSnapshot !== null ? params.sourceSnapshot as Record<string, unknown> : {},
    evidenceSnapshot: evidence, anchor: text(params.anchor, 'anchor', 2000), atom: text(params.atom, 'atom', 2000), chip: text(params.chip, 'chip', 2000),
    userText: text(params.userText, 'userText', 20_000), latestReply: text(params.latestReply, 'latestReply', 20_000),
    configSnapshot: typeof params.configSnapshot === 'object' && params.configSnapshot !== null ? params.configSnapshot as Record<string, unknown> : {},
    budgetSnapshot: typeof params.budgetSnapshot === 'object' && params.budgetSnapshot !== null ? params.budgetSnapshot as Record<string, unknown> : {},
    cursor: 0, lease: null, status: 'eligible' as const, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), revision: 1,
  };
  const fingerprint = digest({ schema: base.schema, schemaVersion: base.schemaVersion, sessionId: base.sessionId, sourceSnapshot: base.sourceSnapshot, evidenceSnapshot: base.evidenceSnapshot, anchor: base.anchor, atom: base.atom, chip: base.chip, userText: base.userText, latestReply: base.latestReply, configSnapshot: base.configSnapshot, budgetSnapshot: base.budgetSnapshot });
  const duplicate = store.list<DeepProbeJob>('probes').find((job) => job.fingerprint === fingerprint);
  if (duplicate) return duplicate;
  const job = { ...base, fingerprint };
  store.write('probes', job.jobId, job);
  return job;
}

async function runProbe(options: SocratesOperationsOptions, store: SocratesStore, params: Record<string, unknown>): Promise<unknown> {
  const owner = text(params.owner ?? 'worker', 'owner', 200);
  let job = claimProbe(store, id(params.jobId, 'jobId'), owner);
  if (job.status === 'validated') return job;
  const session = currentSession(store, job.sessionId);
  if (session.budget.probesUsed >= session.budget.maxProbes) throw new Error('learning session probe budget exhausted');
  job = { ...job, status: 'running' as const, revision: job.revision + 1 };
  store.write('probes', job.jobId, { ...job, fingerprint: digest({ ...job, fingerprint: undefined }) });
  const runtime = await modelFor(options, { project: session.projectId, agent: session.agentId, thread: session.threadId });
  const result = await runtime.invoke({
    invocationId: `learning/probe/${job.jobId}`,
    idempotencyKey: `learning.probe:${job.jobId}`,
    modelLock: session.modelLock,
    messages: [{ role: 'system', content: 'Return only the requested JSON question pool.' }, { role: 'user', content: probePrompt(job) }],
    maxOutputTokens: 2048,
    temperature: 0.2,
  });
  if (result.receipt.status !== 'succeeded' || !result.outputText) {
    const failed = { ...job, status: 'failed' as const, lease: null, revision: job.revision + 1 };
    store.write('probes', job.jobId, { ...failed, fingerprint: digest({ ...failed, fingerprint: undefined }) });
    return { status: 'failed', receipt: result.receipt };
  }
  try {
    const parsed = parseJsonOutput(result.outputText);
    if (!Array.isArray(parsed.questions) || parsed.questions.length > 5) throw new Error('question pool must contain 1-5 questions');
    const questions: DeepQuestion[] = [];
    for (let index = 0; index < parsed.questions.length; index += 1) {
      const raw = parsed.questions[index];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`questions[${index}] must be an object`);
      const q = raw as Record<string, unknown>;
      const questionBase = {
        schema: SOCRATES_SCHEMA, schemaVersion: SOCRATES_SCHEMA_VERSION, questionId: `question/${randomUUID()}`, sessionId: job.sessionId,
        text: text(q.text, `questions[${index}].text`, 2000), why: text(q.why, `questions[${index}].why`, 4000), axis: text(q.axis, `questions[${index}].axis`, 200), grounding: text(q.grounding, `questions[${index}].grounding`, 4000),
        anchors: Array.isArray(q.anchors) ? q.anchors.map((v, i) => text(v, `questions[${index}].anchors[${i}]`, 1000)) : [], timing: q.timing === 'later' ? 'later' as const : 'next-turn' as const,
        target: text(q.target, `questions[${index}].target`, 200), depth: Number.isSafeInteger(q.depth) && (q.depth as number) >= 0 ? q.depth as number : 1, atom: job.atom, bornRound: session.budget.turnsUsed, seq: index,
        state: 'pending' as const, published: false, createdAt: new Date().toISOString(), expiresAt: job.expiresAt,
      };
      const question = { ...questionBase, fingerprint: digest({ ...questionBase, questionId: undefined, createdAt: undefined, expiresAt: undefined, seq: undefined }) };
      if (store.list<DeepQuestion>('questions').some((existing) => existing.fingerprint === question.fingerprint)) continue;
      store.write('questions', question.questionId, question);
      questions.push(question);
    }
    const validated = { ...job, status: 'validated' as const, lease: null, revision: job.revision + 1 };
    store.write('probes', job.jobId, { ...validated, fingerprint: digest({ ...validated, fingerprint: undefined }) });
    const updated = { ...session, budget: { ...session.budget, probesUsed: session.budget.probesUsed + 1 }, revision: session.revision + 1, lastActivityAt: new Date().toISOString() };
    store.write('sessions', session.sessionId, { ...updated, fingerprint: digest({ ...updated, fingerprint: undefined }) });
    return { status: 'validated', job: validated as unknown as Record<string, unknown>, questions };
  } catch (error) {
    const failed = { ...job, status: 'failed' as const, lease: null, revision: job.revision + 1 };
    store.write('probes', job.jobId, { ...failed, fingerprint: digest({ ...failed, fingerprint: undefined }) });
    return { status: 'unverifiable', reason: error instanceof Error ? error.message : 'invalid probe output', receipt: result.receipt };
  }
}

async function writebackCreate(store: SocratesStore, ctx: OperationContext, options: SocratesOperationsOptions, params: Record<string, unknown>): Promise<LearningWriteback> {
  const session = currentSession(store, params.sessionId);
  const artifactId = id(params.artifactId, 'artifactId');
  const artifact = store.read<LearningTurnArtifact>('artifacts', artifactId);
  if (!artifact || artifact.sessionId !== session.sessionId) throw new Error('artifact does not belong to the session');
  if (artifact.mode !== 'writeback' || artifact.outputClass !== 'knowledge-claim') throw new Error('writeback requires a writeback learning artifact');
  const title = text(params.title, 'title', 300);
  const content = text(params.content, 'content', MAX_TEXT);
  const sourceNodes = Array.isArray(params.sourceNodes) ? params.sourceNodes.map((v, i) => text(v, `sourceNodes[${i}]`, 1000)) : [];
  const result = await ctx.vault.execute('vault.writeAIOutput', {
    persona: 'vault-socrates', parentQuery: artifact.userInput, sourceNodes, agent: session.agentId, body: content, scope: 'project', quarantineState: 'new', dryRun: false,
  }) as Record<string, unknown>;
  const draftPath = text(result.path, 'draftPath', 1000);
  const writebackId = 'writeback/' + randomUUID();
  const recordId = 'socrates/' + writebackId.slice('writeback/'.length);
  const base = { schema: SOCRATES_SCHEMA, schemaVersion: SOCRATES_SCHEMA_VERSION, writebackId, projectId: session.projectId, recordId, sessionId: session.sessionId, artifactId, title, content, sourceNodes, draftPath, status: 'draft' as const, revision: 1, actor: actorFrom(ctx, params.actor), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const writeback = { ...base, fingerprint: digest(base) };
  const savedResearch = await options.projectMemorySave?.(ctx, { project: writeback.projectId, recordId: writeback.recordId, sessionRefs: [writeback.sessionId], question: artifact.userInput, sources: sourceNodes, observations: [content], reviewStatus: 'draft' });
  const researchContentHash = savedResearch && typeof savedResearch === 'object' && 'record' in savedResearch && savedResearch.record && typeof savedResearch.record === 'object' && 'contentHash' in savedResearch.record && typeof savedResearch.record.contentHash === 'string' ? savedResearch.record.contentHash : undefined;
  const persistedWriteback = researchContentHash ? { ...writeback, researchContentHash } : writeback;
  store.write('writebacks', persistedWriteback.writebackId, persistedWriteback);
  return persistedWriteback;
}

async function writebackTransition(store: SocratesStore, ctx: OperationContext, options: SocratesOperationsOptions, params: Record<string, unknown>, action: 'review' | 'apply' | 'promote'): Promise<LearningWriteback> {
  const writeback = store.read<LearningWriteback>('writebacks', id(params.writebackId, 'writebackId'));
  if (!writeback) throw new Error('writeback not found');
  if (writeback.revision !== revision(params.expectedRevision, 'expectedRevision')) throw new Error('writeback revision conflict');
  const now = new Date().toISOString();
  let next: LearningWriteback;
  if (action === 'review') {
    if (writeback.status !== 'draft') throw new Error('only draft writeback can enter review-required');
    const reviewed = await options.projectMemorySave?.(ctx, { project: writeback.projectId, recordId: writeback.recordId, sessionRefs: [writeback.sessionId], question: writeback.title, sources: writeback.sourceNodes, observations: [writeback.content], reviewStatus: 'reviewed' });
    const reviewedHash = reviewed && typeof reviewed === 'object' && 'record' in reviewed && reviewed.record && typeof reviewed.record === 'object' && 'contentHash' in reviewed.record && typeof reviewed.record.contentHash === 'string' ? reviewed.record.contentHash : writeback.researchContentHash;
    next = { ...writeback, status: 'review_required', revision: writeback.revision + 1, updatedAt: now, ...(reviewedHash ? { researchContentHash: reviewedHash } : {}) };
  } else if (action === 'apply') {
    if (writeback.status !== 'review_required') throw new Error('only review-required writeback can enter governed apply');
    approverFrom(ctx, params.approvedBy);
    const expectedToken = digest({ writebackId: writeback.writebackId, revision: writeback.revision });
    if (params.approvalToken !== expectedToken) throw new Error('approval token does not match the reviewed writeback');
    next = { ...writeback, status: 'governed_apply', revision: writeback.revision + 1, updatedAt: now };
  } else {
    if (writeback.status !== 'governed_apply') throw new Error('only governed-apply writeback can be promoted');
    const approvedBy = approverFrom(ctx, params.approvedBy);
    if (!options.promotion) throw new Error('promotion adapter is unavailable; writeback remains governed_apply');
    const receipt = await options.promotion(ctx, writeback, approvedBy);
    next = { ...writeback, status: 'promoted', revision: writeback.revision + 1, updatedAt: now, promotionReceipt: receipt };
  }
  const persisted = { ...next, fingerprint: digest({ ...next, fingerprint: undefined }) };
  store.write('writebacks', writeback.writebackId, persisted);
  return persisted;
}

function questionList(store: SocratesStore, params: Record<string, unknown>): DeepQuestion[] {
  const sessionId = id(params.sessionId, 'sessionId');
  const now = Date.now();
  const since = params.since === undefined ? 0 : cursor(params.since, 'since');
  const limit = params.limit === undefined ? 20 : Math.min(100, revision(params.limit, 'limit'));
  return store.list<DeepQuestion>('questions').filter((question) => {
    if (question.sessionId !== sessionId) return false;
    if (Date.parse(question.expiresAt) <= now) return false;
    return question.state === 'pending' && question.seq >= since;
  }).sort((a, b) => a.seq - b.seq).slice(0, limit);
}

function publishQuestions(store: SocratesStore, params: Record<string, unknown>): DeepQuestion[] {
  return questionList(store, params).map((question) => {
    const shown = { ...question, state: 'shown' as const, published: true };
    store.write('questions', question.questionId, { ...shown, fingerprint: digest({ ...shown, fingerprint: undefined }) });
    return shown;
  });
}

export function makeSocratesOps(options: SocratesOperationsOptions): Operation[] {
  const store = new SocratesStore(options.vaultPath);
  const read = (name: string, params: Operation['params'], handler: (params: Record<string, unknown>) => Promise<unknown> | unknown): Operation => ({ name, namespace: 'learning', description: 'Socrates learning operation: ' + name, mutating: false, closedParams: true, params, handler: async (_ctx, input) => handler(input) });
  const write = (name: string, params: Operation['params'], targets: (params: Record<string, unknown>) => string[], handler: (ctx: OperationContext, params: Record<string, unknown>) => Promise<unknown>): Operation => ({ name, namespace: 'learning', description: 'Socrates learning operation: ' + name, mutating: true, closedParams: true, writePolicy: policy(targets), params, handler });
  const learningPath = () => ['_llmwiki/learning/v1/**'];
  return [
    write('learning.session.open', { project: { type: 'string', required: true }, sessionId: { type: 'string', required: false }, agentId: { type: 'string', required: true }, profileId: { type: 'string', required: true }, profileRevision: { type: 'number', required: true }, bindingId: { type: 'string', required: true }, bindingRevision: { type: 'number', required: true }, threadId: { type: 'string', required: true }, mode: { type: 'string', required: true, enum: [...SOCRATES_MODES] }, customTemplate: { type: 'string', required: false }, contextFingerprint: { type: 'string', required: false }, memoryRevisionId: { type: 'string', required: false }, query: { type: 'string', required: false }, maxTurns: { type: 'number', required: false }, maxProbes: { type: 'number', required: false } }, learningPath, async (_ctx, params) => openSession(options, store, params)),
    read('learning.session.read', { sessionId: { type: 'string', required: true } }, (params) => currentSession(store, params.sessionId)),
    read('learning.session.inspect', { sessionId: { type: 'string', required: true } }, (params) => currentSession(store, params.sessionId)),
    write('learning.session.resume', { sessionId: { type: 'string', required: true } }, learningPath, async (_ctx, params) => resumeSession(options, store, params)),
    write('learning.session.close', { sessionId: { type: 'string', required: true } }, learningPath, async (_ctx, params) => closeSession(store, params)),
    write('learning.turn.run', { sessionId: { type: 'string', required: true }, turnId: { type: 'string', required: false }, userInput: { type: 'string', required: true }, query: { type: 'string', required: false }, evidenceSnapshot: { type: 'object', required: false } }, learningPath, async (_ctx, params) => runTurn(options, store, params)),
    read('learning.question.list', { sessionId: { type: 'string', required: true }, since: { type: 'number', required: false }, limit: { type: 'number', required: false } }, (params) => questionList(store, params)),
    write('learning.question.release', { sessionId: { type: 'string', required: true }, since: { type: 'number', required: false }, limit: { type: 'number', required: false } }, learningPath, async (_ctx, params) => publishQuestions(store, params)),
    write('learning.probe.create', { sessionId: { type: 'string', required: true }, jobId: { type: 'string', required: false }, sourceSnapshot: { type: 'object', required: true }, evidenceSnapshot: { type: 'object', required: true }, anchor: { type: 'string', required: true }, atom: { type: 'string', required: true }, chip: { type: 'string', required: true }, userText: { type: 'string', required: true }, latestReply: { type: 'string', required: true }, configSnapshot: { type: 'object', required: false }, budgetSnapshot: { type: 'object', required: false } }, learningPath, async (_ctx, params) => createProbe(store, params)),
    write('learning.probe.run', { jobId: { type: 'string', required: true }, owner: { type: 'string', required: false } }, learningPath, async (_ctx, params) => runProbe(options, store, params)),
    write('learning.writeback.create', { sessionId: { type: 'string', required: true }, artifactId: { type: 'string', required: true }, title: { type: 'string', required: true }, content: { type: 'string', required: true }, sourceNodes: { type: 'array', required: false }, actor: { type: 'string', required: false } }, () => ['_llmwiki/learning/v1/**', '00-Inbox/AI-Output/vault-socrates/**'], async (ctx, params) => writebackCreate(store, ctx, options, params)),
    write('learning.writeback.review', { writebackId: { type: 'string', required: true }, expectedRevision: { type: 'number', required: true } }, learningPath, async (ctx, params) => writebackTransition(store, ctx, options, params, 'review')),
    write('learning.writeback.apply', { writebackId: { type: 'string', required: true }, expectedRevision: { type: 'number', required: true }, approvedBy: { type: 'string', required: true }, approvalToken: { type: 'string', required: true } }, learningPath, async (ctx, params) => writebackTransition(store, ctx, options, params, 'apply')),
    write('learning.writeback.promote', { writebackId: { type: 'string', required: true }, expectedRevision: { type: 'number', required: true }, approvedBy: { type: 'string', required: true } }, learningPath, async (ctx, params) => writebackTransition(store, ctx, options, params, 'promote')),
  ];
}

export const socratesModelLockDigest = (lock: ModelLock): string => digest(lock);
export const socratesEvidenceFingerprint = (snapshot: Omit<EvidenceSnapshot, 'fingerprint'>): string => digest(snapshot);
export const socratesWritebackApprovalToken = (writebackId: string, currentRevision: number): string => digest({ writebackId, revision: currentRevision });
export const isSocratesDigest = (value: string): boolean => SAFE_DIGEST.test(value);
export const socratesThreadId = (value: string): ThreadId => value as ThreadId;
