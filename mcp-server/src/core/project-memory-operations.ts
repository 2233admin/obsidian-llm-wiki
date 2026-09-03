import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { badRequest, conflict, makeErr, notFound } from './types.js';
import type { Operation, OperationContext } from './types.js';
import { memoryPolicyBasePath } from './write-policy.js';
import { resolveProjectContext } from '../project/project-context.js';
import {
  createSessionRecordStore,
  importSessionFixture,
  type RawSessionEvidence,
  type SessionFixtureImportOptions,
  type SessionRecord as ImportedSessionRecord,
  type SessionRecordStore,
} from '../session-memory/session-record.js';
import {
  canonicalProjectContextJson,
  projectContextFromSource,
  renderProjectContextText,
  sha256,
  type EvidenceRef,
  type ProjectMemorySource,
  type ResearchRecord,
  type SessionRecord,
} from '../project-memory/index.js';
import type { VaultStore } from '../vault/store.js';
import type { WorkRunOutputV1 } from '../workflow/output-governance.js';

const SESSION_RECORD_SCHEMA = 'session-record/v1';
const RESEARCH_RECORD_SCHEMA = 'research-record/v1';
const SESSION_RECORDS_DIR = 'sessions/records';
const SESSION_EVIDENCE_DIR = 'sessions/evidence';
const RESEARCH_RECORDS_DIR = 'research/records';
const KNOWLEDGE_DIR = 'knowledge';
const PROMOTION_SCHEMA = 'project-knowledge-promotion/v1' as const;
const MAX_PROMOTION_TITLE = 256;
const MAX_PROMOTION_CITATIONS = 16;
const MAX_PROMOTION_SOURCES = 32;
const MAX_PROMOTION_CITATION_LENGTH = 1024;
const MAX_PROMOTION_RECEIPT_BYTES = 16 * 1024;
const PROMOTION_LOCK_TTL_MS = 30_000;
const PROMOTION_LOCK_WAIT_MS = 5_000;

interface ProjectMemoryOpsOptions {
  store?: VaultStore;
}

interface PersistedResearchRecord extends ResearchRecord {
  readonly revision: number;
  readonly contentHash: string;
}
interface PromotionReceipt {
  readonly schemaVersion: typeof PROMOTION_SCHEMA;
  readonly fingerprint: string;
  readonly projectId: string;
  readonly recordId: string;
  readonly title: string;
  readonly slug: string;
  readonly reviewer: string;
  readonly citations: string[];
  readonly path: string;
  readonly sourceRecordPath: string;
  readonly draftContentHash: string;
  readonly promoted: true;
  readonly promotedAt: string;
}
interface PromotableResearchRecord extends PersistedResearchRecord {
  readonly promotionReceipt?: PromotionReceipt;
}

/** Persist only the cited, reviewable Work Run draft projection; output bytes stay out of durable memory. */
export function persistWorkRunOutputDraft(
  vaultPath: string,
  store: VaultStore | undefined,
  output: WorkRunOutputV1,
  actor: string,
): string {
  const safeActor = safeSegment(actor, 'actor');
  const project = safeSegment(output.projectId.slice('project/'.length), 'project');
  const relativePath = `10-Projects/${project}/agents/${safeActor}/memory-drafts/${output.fingerprint.replace(/^sha256:/u, 'sha256-')}.json`;
  const proposalId = isRecord(output.payload) && typeof output.payload.proposalId === 'string' ? output.payload.proposalId : undefined;
  writeJson(vaultPath, store, relativePath, {
    schemaVersion: 'project-memory-draft/v1',
    projectId: output.projectId,
    workItemId: output.workItemId,
    workRunId: output.workRunId,
    citations: output.citations,
    provenance: output.provenance,
    payloadFingerprint: output.fingerprint,
    ...(proposalId ? { proposalId } : {}),
    reviewStatus: 'draft',
  });
  return relativePath;
}

/**
 * Durable local adapter for the A+B records. The projection remains derived;
 * only source records and redacted evidence are persisted here.
 */
export function makeProjectMemoryOps(vaultPath: string, options: ProjectMemoryOpsOptions = {}): Operation[] {
  const sessionStore = createDurableSessionStore(vaultPath, options.store);
  return [
    {
      name: 'memory.session.record.import',
      namespace: 'memory',
      description: 'Import one vault-relative JSON session fixture into session-record/v1 and persist redacted evidence locally.',
      mutating: true,
      writePolicy: {
        realWrite: 'always',
        targets: (ctx, params) => [sessionPolicyPath(ctx, params, 'memory.session.record.import')],
        audit: 'required',
      },
      params: {
        project: { type: 'string', required: true, description: 'Canonical project/<slug>, alias, or registered project name' },
        filePath: { type: 'string', required: true, description: 'Vault-relative JSON session fixture; never passed to source.register' },
        host: { type: 'string', required: false, description: 'Session host, e.g. codex or claude' },
        capturedAt: { type: 'string', required: false, description: 'Fallback ISO timestamp for unavailable fixtures' },
        workspace: { type: 'string', required: false, description: 'Optional workspace binding reference' },
        branch: { type: 'string', required: false, description: 'Optional branch name' },
      },
      handler: async (_ctx, params) => {
        const imported = importSessionFixture({
          vaultPath,
          filePath: params.filePath as string,
          project: params.project as string,
          ...(typeof params.host === 'string' ? { host: params.host as SessionFixtureImportOptions['host'] } : {}),
          ...(typeof params.capturedAt === 'string' ? { capturedAt: params.capturedAt } : {}),
          ...(typeof params.workspace === 'string' ? { workspace: params.workspace } : {}),
          ...(typeof params.branch === 'string' ? { branch: params.branch } : {}),
          store: sessionStore,
        });
        const paths = persistSessionEvidence(vaultPath, options.store, imported.record, imported.evidence);
        return {
          schemaVersion: imported.record.schemaVersion,
          projectId: imported.record.projectId,
          record: imported.record,
          evidence: imported.evidence,
          recordPath: paths.recordPath,
          evidencePath: paths.evidencePath,
          sourcePath: imported.sourcePath,
          idempotent: imported.idempotent,
        };
      },
    },
    {
      name: 'memory.research.record.save',
      namespace: 'memory',
      description: 'Persist a reviewable research/experiment record under the project agent-draft boundary.',
      mutating: true,
      writePolicy: {
        realWrite: 'always',
        targets: (ctx, params) => [`${memoryPolicyBasePath(ctx.config, params, 'memory.research.record.save')}/${RESEARCH_RECORDS_DIR}/**`],
        audit: 'required',
      },
      params: {
        project: { type: 'string', required: true, description: 'Canonical project/<slug>, alias, or registered project name' },
        recordId: { type: 'string', required: true, description: 'Stable safe record identifier' },
        sessionRefs: { type: 'array', required: false, description: 'Session IDs supporting this record' },
        question: { type: 'string', required: false, description: 'Research question or experiment goal' },
        plan: { type: 'array', required: false, description: 'Research or experiment steps' },
        sources: { type: 'array', required: false, description: 'Source URLs or local evidence references' },
        observations: { type: 'array', required: false, description: 'Observed results' },
        decisions: { type: 'array', required: false, description: 'Reviewable decisions' },
        uncertainties: { type: 'array', required: false, description: 'Unresolved questions or conflicts' },
        nextHandoff: { type: 'string', required: false, description: 'Next-agent handoff' },
        reviewStatus: { type: 'string', required: false, enum: ['draft', 'reviewed', 'promoted'], default: 'draft' },
      },
      handler: async (ctx, params) => saveResearchRecord(vaultPath, options.store, ctx, params),
    },
    {
      name: 'memory.project.knowledge.promote',
      namespace: 'memory',
      description: 'Promote a human-reviewed project research draft into durable project knowledge.',
      mutating: true,
      closedParams: true,
      writePolicy: {
        realWrite: 'always',
        targets: (ctx, params) => promotionPolicyPaths(ctx, params),
        audit: 'required',
      },
      params: {
        project: { type: 'string', required: true, description: 'Canonical project/<slug> Project ID' },
        recordId: { type: 'string', required: true, description: 'Project-scoped research record identifier' },
        expectedContentHash: { type: 'string', required: true, description: 'Current research draft content hash' },
        reviewer: { type: 'string', required: true, description: 'Human reviewer in person:<name> form' },
        title: { type: 'string', required: true, description: 'Bounded project knowledge title' },
        slug: { type: 'string', required: true, description: 'Safe lowercase destination slug' },
        citations: { type: 'array', required: true, description: 'One or more local citation targets' },
        apply: { type: 'boolean', required: true, description: 'Must be true to perform promotion' },
      },
      handler: async (ctx, params) => promoteProjectKnowledge(vaultPath, options.store ?? ctx.store, ctx, params),
    },
    {
      name: 'project.context.compile',
      namespace: 'project',
      description: 'Compile a cited, read-only project-context/v1 from durable Session and research records.',
      mutating: false,
      params: {
        project: { type: 'string', required: true, description: 'Canonical project/<slug>, alias, or registered project name' },
        format: { type: 'string', required: false, enum: ['json', 'markdown'], default: 'json' },
        staleAfterMs: { type: 'number', required: false, description: 'Age threshold for stale evidence; default is 30 days' },
      },
      handler: async (_ctx, params) => {
        const project = resolveProjectContext(vaultPath, params.project as string, 'project.context.compile');
        const source = createDurableProjectMemorySource(vaultPath);
        const context = await projectContextFromSource(source, project.projectId, {
          ...(typeof params.staleAfterMs === 'number' ? { staleAfterMs: params.staleAfterMs } : {}),
        });
        const format = params.format === 'markdown' ? 'markdown' : 'json';
        return {
          schemaVersion: context.schemaVersion,
          projectId: context.projectId,
          format,
          context,
          rendered: format === 'markdown' ? renderProjectContextText(context) : canonicalProjectContextJson(context),
        };
      },
    },
  ];
}

function sessionPolicyPath(ctx: OperationContext, params: Record<string, unknown>, operation: string): string {
  const project = resolveProjectContext(ctx.config.vault_path, params.project as string, operation, { recordCompatibility: false });
  return `10-Projects/${project.slug}/sessions/**`;
}

function createDurableSessionStore(vaultPath: string, store?: VaultStore): SessionRecordStore {
  return {
    get(sessionId) {
      if (!isSafeSegment(sessionId)) return undefined;
      for (const projectDir of listProjectDirectories(vaultPath)) {
        const path = `10-Projects/${projectDir}/${SESSION_RECORDS_DIR}/${sessionId}.json`;
        const record = readJson<ImportedSessionRecord>(vaultPath, path);
        if (record?.sessionId === sessionId && record.schemaVersion === 'session-record/v1') return record;
      }
      return undefined;
    },
    upsert(candidate) {
      const slug = candidate.projectId.slice('project/'.length);
      const relativePath = `10-Projects/${slug}/${SESSION_RECORDS_DIR}/${candidate.sessionId}.json`;
      const previous = readJson<ImportedSessionRecord>(vaultPath, relativePath);
      if (previous && sameSessionRevision(previous, candidate)) {
        return { record: { ...previous, sourceRefs: [...previous.sourceRefs] }, idempotent: true };
      }
      const record = {
        ...candidate,
        revision: previous ? previous.revision + 1 : 1,
        sourceRefs: [...candidate.sourceRefs],
      };
      writeJson(vaultPath, store, relativePath, record);
      writeJson(
        vaultPath,
        store,
        `10-Projects/${slug}/${SESSION_RECORDS_DIR}/history/${record.sessionId}/revision-${record.revision}.json`,
        record,
      );
      return { record, idempotent: false };
    },
  };
}

function persistSessionEvidence(
  vaultPath: string,
  store: VaultStore | undefined,
  record: ImportedSessionRecord,
  evidence: RawSessionEvidence,
): { recordPath: string; evidencePath: string } {
  const slug = record.projectId.slice('project/'.length);
  const recordPath = `10-Projects/${slug}/${SESSION_RECORDS_DIR}/${record.sessionId}.json`;
  const evidencePath = `10-Projects/${slug}/${SESSION_EVIDENCE_DIR}/${record.sessionId}.json`;
  // The Session Record store owns the record write; this second write is the
  // raw-evidence boundary and is always the redacted adapter output.
  writeJson(vaultPath, store, evidencePath, evidence);
  writeJson(
    vaultPath,
    store,
    `10-Projects/${slug}/${SESSION_EVIDENCE_DIR}/${record.sessionId}/revision-${record.revision}.json`,
    evidence,
  );
  return { recordPath, evidencePath };
}

function promotionPolicyPaths(ctx: OperationContext, params: Record<string, unknown>): string[] {
  const project = resolveProjectContext(ctx.config.vault_path, params.project as string, 'memory.project.knowledge.promote', {
    recordCompatibility: false,
  });
  if (params.project !== project.projectId) throw badRequest('project must be the canonical project/<slug> ID');
  const slug = promotionSlug(params.slug);
  const recordId = safeSegment(params.recordId, 'recordId');
  const found = findResearchRecord(ctx.config.vault_path, ctx.store, project.slug, project.projectId, recordId);
  return [
    `10-Projects/${project.slug}/${KNOWLEDGE_DIR}/${slug}.md`,
    found?.path ?? `10-Projects/${project.slug}/agents/**/${RESEARCH_RECORDS_DIR}/${recordId}.json`,
  ];
}
function promoteProjectKnowledge(
  vaultPath: string,
  store: VaultStore | undefined,
  ctx: OperationContext,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const project = resolveProjectContext(vaultPath, params.project as string, 'memory.project.knowledge.promote', { recordCompatibility: false });
  if (params.project !== project.projectId) throw badRequest('project must be the canonical project/<slug> ID');
  const slug = promotionSlug(params.slug);
  const recordId = safeSegment(params.recordId, 'recordId');
  const found = findResearchRecord(vaultPath, store, project.slug, project.projectId, recordId);
  if (!found) throw notFound(`Research record not found: ${recordId}`);
  return withPromotionLock(vaultPath, project.slug, slug, () => (
    withResearchRecordLock(vaultPath, found.path, () => promoteProjectKnowledgeLockedBody(vaultPath, store, ctx, params))
  ));
}


function promoteProjectKnowledgeLockedBody(
  vaultPath: string,
  store: VaultStore | undefined,
  ctx: OperationContext,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const reviewer = promotionReviewer(params.reviewer);
  const role = ctx.config.collaboration?.role;
  if (!role || !new Set(['human', 'approver', 'admin']).has(role)) {
    throw makeErr(-32403, 'Project knowledge promotion requires an authenticated human, approver, or admin');
  }
  const actor = ctx.config.collaboration?.actor?.trim();
  const reviewerIdentity = typeof params.reviewer === 'string' ? params.reviewer.trim() : '';
  if (!actor || reviewerIdentity !== `person:${actor}`) {
    throw makeErr(-32403, 'Promotion reviewer must match the authenticated actor');
  }
  if (params.apply !== true) throw badRequest('apply=true is required for project knowledge promotion');
  const project = resolveProjectContext(vaultPath, params.project as string, 'memory.project.knowledge.promote', {
    recordCompatibility: false,
  });
  if (params.project !== project.projectId) throw badRequest('project must be the canonical project/<slug> ID');

  const recordId = safeSegment(params.recordId, 'recordId');
  const expectedContentHash = promotionHash(params.expectedContentHash);
  const title = promotionTitle(params.title);
  const slug = promotionSlug(params.slug);
  const citations = promotionCitations(params.citations);
  const firstFound = findResearchRecord(vaultPath, store, project.slug, project.projectId, recordId);
  if (!firstFound) throw notFound(`Research record not found: ${recordId}`);
  if (firstFound.record.contentHash !== expectedContentHash) throw conflict('Research draft content hash is stale');
  const found = findResearchRecord(vaultPath, store, project.slug, project.projectId, recordId);
  if (!found || found.path !== firstFound.path || found.record.contentHash !== expectedContentHash) {
    throw conflict('Research draft content hash is stale');
  }
  const current = found.record;
  const path = `10-Projects/${project.slug}/${KNOWLEDGE_DIR}/${slug}.md`;
  const fingerprint = sha256(canonicalJson({
    projectId: project.projectId,
    recordId,
    expectedContentHash,
    reviewer,
    title,
    slug,
    citations,
  }));
  const prior = current.promotionReceipt;
  if (prior) {
    if (!samePromotionReceiptInput(prior, { fingerprint, projectId: project.projectId, recordId, title, slug, reviewer, citations, path, sourceRecordPath: found.path, draftContentHash: expectedContentHash })) {
      throw conflict('Research draft already has a different promotion; changed replay inputs are rejected');
    }
    return promotionResult(prior, true);
  }
  for (const citation of citations) {
    const target = citation.split('#', 1)[0]!;
    const evidence = snapshotText(vaultPath, store, target);
    if (!evidence.exists || !evidence.content?.trim()) throw notFound(`Citation target is missing or not searchable: ${target}`);
  }
  if (current.reviewStatus !== 'draft' && current.reviewStatus !== 'reviewed') {
    throw conflict('Research draft is already promoted or has an unsupported review status');
  }

  const receipt: PromotionReceipt = {
    schemaVersion: PROMOTION_SCHEMA,
    fingerprint,
    projectId: project.projectId,
    recordId,
    title,
    slug,
    reviewer,
    citations: [...citations],
    path,
    sourceRecordPath: found.path,
    draftContentHash: expectedContentHash,
    promoted: true,
    promotedAt: new Date().toISOString(),
  };
  if (Buffer.byteLength(JSON.stringify(receipt), 'utf8') > MAX_PROMOTION_RECEIPT_BYTES) {
    throw badRequest('Promotion receipt exceeds its size bound');
  }
  const previousKnowledge = snapshotText(vaultPath, store, path);
  const previousDraft = snapshotText(vaultPath, store, found.path);
  const expectedKnowledge = renderProjectKnowledge(receipt, current);
  if (previousKnowledge.exists) {
    const recovered = parsePromotionReceipt(previousKnowledge.content ?? '', path);
    const requested = { fingerprint, projectId: project.projectId, recordId, title, slug, reviewer, citations, path, sourceRecordPath: found.path, draftContentHash: expectedContentHash };
    if (!recovered || !samePromotionReceiptInput(recovered, requested) || renderProjectKnowledge(recovered, current) !== previousKnowledge.content) {
      throw conflict(`Project knowledge destination already exists: ${path}`);
    }
    writeJson(vaultPath, store, found.path, {
      ...current,
      reviewStatus: 'promoted',
      promotionReceipt: recovered,
    }, { lock: false });
    return promotionResult(recovered, true);
  }

  try {
    writeText(vaultPath, store, path, expectedKnowledge);
    writeJson(vaultPath, store, found.path, {
      ...current,
      reviewStatus: 'promoted',
      promotionReceipt: receipt,
    }, { lock: false });
  } catch (error) {
    restoreText(vaultPath, store, path, previousKnowledge);
    restoreText(vaultPath, store, found.path, previousDraft);
    throw error;
  }
  return promotionResult(receipt, false);
}

function findResearchRecord(
  vaultPath: string,
  store: VaultStore | undefined,
  projectSlug: string,
  projectId: string,
  recordId: string,
): { path: string; record: PromotableResearchRecord } | undefined {
  const prefix = `10-Projects/${projectSlug}/agents`;
  const paths = new Set<string>();
  if (store) {
    for (const path of store.listFiles(prefix)) {
      if (path.endsWith(`/${RESEARCH_RECORDS_DIR}/${recordId}.json`)) paths.add(path);
    }
  }
  const root = resolve(vaultPath, ...prefix.split('/'));
  if (existsSync(root) && statSync(root).isDirectory()) {
    const visit = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const full = join(directory, entry.name);
        if (entry.isDirectory()) visit(full);
        else if (entry.isFile() && entry.name === `${recordId}.json` && full.replaceAll('\\', '/').includes(`/${RESEARCH_RECORDS_DIR}/`)) {
          paths.add(relative(vaultPath, full).replaceAll('\\', '/'));
        }
      }
    };
    visit(root);
  }
  for (const path of [...paths].sort()) {
    const candidate = readStoredJson<PromotableResearchRecord>(vaultPath, store, path);
    if (candidate?.schemaVersion === RESEARCH_RECORD_SCHEMA && candidate.projectId === projectId && candidate.recordId === recordId) {
      return { path, record: candidate };
    }
  }
  return undefined;
}

function renderProjectKnowledge(receipt: PromotionReceipt, record: PromotableResearchRecord): string {
  const sources = Array.isArray(record.sources)
    ? record.sources.filter((item): item is string => typeof item === 'string').slice(0, MAX_PROMOTION_SOURCES)
    : [];
  const provenance = (prefix: string): string | undefined => sources.find((item) => item.startsWith(prefix))?.slice(prefix.length);
  const lines = [
    '---',
    'llmwiki_type: project_knowledge',
    `project-id: ${yamlScalar(receipt.projectId)}`,
    `reviewed-by: ${yamlScalar(receipt.reviewer)}`,
    `reviewed-at: ${yamlScalar(receipt.promotedAt)}`,
    `promotion-fingerprint: ${yamlScalar(receipt.fingerprint)}`,
    `source-record: ${yamlScalar(receipt.sourceRecordPath)}`,
    `draft-content-hash: ${yamlScalar(receipt.draftContentHash)}`,
    `decision-path: ${yamlScalar(provenance('decision-path:') ?? '')}`,
    `work-item-id: ${yamlScalar(provenance('work-item-id:') ?? '')}`,
    `work-run-id: ${yamlScalar(provenance('work-run-id:') ?? '')}`,
    `verification-fingerprint: ${yamlScalar(provenance('verification-fingerprint:') ?? '')}`,
    'citations:',
    ...receipt.citations.map((citation) => `  - ${JSON.stringify(citation)}`),
    '---',
    '',
    `# ${receipt.title.replace(/[\r\n]+/gu, ' ')}`,
    '',
  ];
  appendKnowledgeSection(lines, 'Source and evidence', [provenance('source:') ?? '', provenance('evidence:') ?? '', ...receipt.citations]);
  appendKnowledgeSection(lines, 'Query provenance', [provenance('query-fingerprint:') ?? '']);
  appendKnowledgeSection(lines, 'Verification provenance', [provenance('verification-fingerprint:') ?? '']);
  appendKnowledgeSection(lines, 'Decision path', [provenance('decision-path:') ?? '']);
  appendKnowledgeSection(lines, 'Work provenance', [provenance('work-item-id:') ?? '', provenance('work-run-id:') ?? '']);
  appendKnowledgeSection(lines, 'Source record', [receipt.sourceRecordPath]);
  appendKnowledgeSection(lines, 'Question', record.question);
  appendKnowledgeSection(lines, 'Observations', record.observations);
  appendKnowledgeSection(lines, 'Decisions', record.decisions);
  appendKnowledgeSection(lines, 'Uncertainties', record.uncertainties);
  if (record.nextHandoff) appendKnowledgeSection(lines, 'Next handoff', record.nextHandoff);
  return `${lines.join('\n').trimEnd()}\n`;
}

function appendKnowledgeSection(lines: string[], heading: string, value: unknown): void {
  const values = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const normalized = values
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .slice(0, 64)
    .map((item) => item.trim().slice(0, 2048));
  if (normalized.length === 0) return;
  lines.push(`## ${heading}`, '');
  for (const item of normalized) lines.push(`- ${item.replace(/[\r\n]+/gu, ' ')}`);
  lines.push('');
}

function yamlScalar(value: string): string {
  return /^[A-Za-z0-9._:/-]+$/u.test(value) ? value : JSON.stringify(value);
}

function promotionResult(receipt: PromotionReceipt, idempotentReplay: boolean): Record<string, unknown> {
  return {
    promoted: true,
    path: receipt.path,
    draftContentHash: receipt.draftContentHash,
    ...(idempotentReplay ? { idempotentReplay: true } : {}),
    receipt: {
      schemaVersion: receipt.schemaVersion,
      fingerprint: receipt.fingerprint,
      projectId: receipt.projectId,
      recordId: receipt.recordId,
      title: receipt.title,
      slug: receipt.slug,
      reviewer: receipt.reviewer,
      citations: [...receipt.citations],
      path: receipt.path,
      sourceRecordPath: receipt.sourceRecordPath,
      draftContentHash: receipt.draftContentHash,
      promoted: true,
      promotedAt: receipt.promotedAt,
    },
  };
}
function parsePromotionReceipt(content: string, path: string): PromotionReceipt | undefined {
  const match = content.match(/^---\n([\s\S]*?)\n---\n/u);
  if (!match) return undefined;
  const fields: Record<string, string> = {};
  for (const line of match[1].split('\n')) {
    const separator = line.indexOf(':');
    if (separator > 0) fields[line.slice(0, separator)] = parseYamlScalar(line.slice(separator + 1).trim());
  }
  const title = content.match(/\n# ([^\n]+)\n/u)?.[1];
  const citations = [...match[1].matchAll(/^  - (.+)$/gmu)].map((item) => parseYamlScalar(item[1]!));
  const fingerprint = fields['promotion-fingerprint'];
  const projectId = fields['project-id'];
  const reviewer = fields['reviewed-by'];
  const promotedAt = fields['reviewed-at'];
  const sourceRecordPath = fields['source-record'];
  const draftContentHash = fields['draft-content-hash'];
  if (!title || !fingerprint || !projectId || !reviewer || !promotedAt || !sourceRecordPath || !draftContentHash) return undefined;
  return {
    schemaVersion: PROMOTION_SCHEMA,
    fingerprint,
    projectId,
    recordId: sourceRecordPath.split('/').at(-1)?.replace(/\.json$/u, '') ?? '',
    title,
    slug: path.split('/').at(-1)?.replace(/\.md$/u, '') ?? '',
    reviewer,
    citations,
    path,
    sourceRecordPath,
    draftContentHash,
    promoted: true,
    promotedAt,
  };
}
function parseYamlScalar(value: string): string {
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

function samePromotionReceiptInput(
  prior: PromotionReceipt,
  next: Pick<PromotionReceipt, 'fingerprint' | 'projectId' | 'recordId' | 'title' | 'slug' | 'reviewer' | 'citations' | 'path' | 'sourceRecordPath' | 'draftContentHash'>,
): boolean {
  return prior.fingerprint === next.fingerprint
    && prior.projectId === next.projectId
    && prior.recordId === next.recordId
    && prior.title === next.title
    && prior.slug === next.slug
    && prior.reviewer === next.reviewer
    && canonicalJson(prior.citations) === canonicalJson(next.citations)
    && prior.path === next.path
    && prior.sourceRecordPath === next.sourceRecordPath
    && prior.draftContentHash === next.draftContentHash;
}

function promotionHash(value: unknown): string {
  if (typeof value !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(value.trim())) throw badRequest('expectedContentHash must be a sha256 content hash');
  return value.trim();
}

function promotionReviewer(value: unknown): string {
  if (typeof value !== 'string' || !/^person:[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/u.test(value.trim())) {
    throw badRequest('reviewer must be a person:<name> identity');
  }
  return value.trim();
}

function promotionTitle(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('title must be a string');
  const rawTitle = value.trim();
  if (/\p{Cc}/u.test(rawTitle)) throw badRequest('title must not contain control characters');
  const title = redactPromotionText(rawTitle);
  if (!title || title.length > MAX_PROMOTION_TITLE) throw badRequest('title must be non-empty and bounded');
  return title;
}

function isSensitivePromotionQueryKey(value: string): boolean {
  const compact = value.normalize('NFKC').trim().toLowerCase().replace(/[^a-z0-9]/gu, '');
  return /^(?:apikey|apitoken|apisecret|accesskey(?:id)?|accesstoken|refreshtoken|clientsecret|aws(?:secretaccesskey|accesskeyid|sessiontoken)|session(?:id|token)?|oauth(?:token|code)?|auth(?:entication|orization)?|bearer|password|passwd|secret|token|jwt|cookie|credential|privatekey|signature|sig)$/u.test(compact);
}

function containsSensitivePromotionValue(value: string): boolean {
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
function decodePromotionUriComponent(value: string): string {
  let current = value;
  for (let depth = 0; depth < 3; depth += 1) {
    if (!current.includes('%')) return current;
    if (/%(?![0-9a-f]{2})/iu.test(current)) throw badRequest('title must not contain malformed URI encoding');
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      throw badRequest('title must not contain malformed URI encoding');
    }
    if (decoded === current) return current;
    current = decoded;
  }
  if (current.includes('%')) throw badRequest('title URI encoding is too deeply nested');
  return current;
}
function decodePromotionUriParams(raw: string): Array<readonly [string, string]> {
  if (!raw) return [];
  return raw.split('&').map((part) => {
    const separator = part.indexOf('=');
    const rawKey = separator < 0 ? part : part.slice(0, separator);
    const rawValue = separator < 0 ? '' : part.slice(separator + 1);
    return [
      decodePromotionUriComponent(rawKey.replaceAll('+', ' ')),
      decodePromotionUriComponent(rawValue.replaceAll('+', ' ')),
    ] as const;
  });
}

function assertSafePromotionUri(uri: string): void {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return;
  }
  const fragment = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : '';
  const params = [...decodePromotionUriParams(parsed.search.slice(1)), ...decodePromotionUriParams(fragment)];
  const decodedFragment = decodePromotionUriComponent(fragment);
  if (
    parsed.username
    || parsed.password
    || params.some(([key, entryValue]) => isSensitivePromotionQueryKey(key) || containsSensitivePromotionValue(entryValue) || containsSensitivePromotionValue(`${key}=${entryValue}`))
    || containsSensitivePromotionValue(decodedFragment)
  ) {
    throw badRequest('title must not contain credential-bearing URLs');
  }
}

function redactPromotionText(value: string): string {
  const protectedUris: string[] = [];
  let sanitized = value.replace(
    /https?:\/\/[^\s"'`),}]+/giu,
    (uri: string) => {
      assertSafePromotionUri(uri);
      const index = protectedUris.push(uri) - 1;
      return `\u0000PROMOTION_URI_${index}\u0000`;
    },
  );
  sanitized = sanitized.replace(
    /(^|[^\p{L}\p{N}_])file:\/\/[^\s"'`),\]}]*/gu,
    '$1[redacted-path]',
  );
  sanitized = sanitized.replace(
    /(^|[^\p{L}\p{N}_])[A-Za-z]:[\\/][^\s"'`),\]}]*/gu,
    '$1[redacted-path]',
  );
  sanitized = sanitized.replace(
    /(^|[^\p{L}\p{N}_])\\\\[^\\/\s"'`),\]}]*[\\/][^\s"'`),\]}]*/gu,
    '$1[redacted-path]',
  );
  sanitized = sanitized.replace(
    /(^|[^\p{L}\p{N}_])\\\\(?=$|[\s"'`),\]}])/gu,
    '$1[redacted-path]',
  );
  sanitized = sanitized.replace(
    /(^|[^\p{L}\p{N}_])\/\/[^\s"'`),\]}]*/gu,
    '$1[redacted-path]',
  );
  sanitized = sanitized.replace(
    /(^|[^\p{L}\p{N}_/])\/(?!\/)[^\s"'`),\]}]*/gu,
    '$1[redacted-path]',
  );
  return sanitized.replace(
    /\u0000PROMOTION_URI_(\d+)\u0000/gu,
    (_placeholder: string, index: string) => protectedUris[Number(index)] ?? '',
  );
}
function promotionSlug(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.trim()) || value.trim().length > 128) {
    throw badRequest('slug must be a safe lowercase kebab-case segment');
  }
  return value.trim();
}

function promotionCitations(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PROMOTION_CITATIONS) {
    throw badRequest('at least one citation target is required');
  }
  return value.map((item, index) => {
    if (typeof item !== 'string') throw badRequest(`citations[${index}] must be a string`);
    const citation = item.trim();
    const fragmentIndex = citation.indexOf('#');
    const target = fragmentIndex < 0 ? citation : citation.slice(0, fragmentIndex);
    const fragment = fragmentIndex < 0 ? '' : citation.slice(fragmentIndex + 1);
    let decodedFragment: string;
    let fragmentParams: Array<readonly [string, string]>;
    try {
      decodedFragment = decodePromotionUriComponent(fragment);
      fragmentParams = decodePromotionUriParams(fragment);
    } catch {
      throw badRequest(`citations[${index}] must be a safe citation target`);
    }
    if (
      fragmentParams.some(([key, entryValue]) => isSensitivePromotionQueryKey(key) || containsSensitivePromotionValue(entryValue) || containsSensitivePromotionValue(`${key}=${entryValue}`))
      || containsSensitivePromotionValue(decodedFragment)
    ) {
      throw badRequest(`citations[${index}] must not contain credential-bearing fragments`);
    }
    if (
      !citation
      || citation.length > MAX_PROMOTION_CITATION_LENGTH
      || citation.includes('\0')
      || citation.startsWith('/')
      || citation.startsWith('\\\\')
      || /^[A-Za-z]:[\\/]/u.test(citation)
      || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(target)
      || /^file:/iu.test(citation)
      || target.split(/[\\/]/u).some((part) => !part || part === '.' || part === '..')
    ) {
      throw badRequest(`citations[${index}] must be a safe citation target`);
    }
    return citation;
  });
}

interface TextSnapshot {
  exists: boolean;
  content?: string;
}

function snapshotText(vaultPath: string, store: VaultStore | undefined, path: string): TextSnapshot {
  if (store) {
    const content = store.readText(path);
    return content === null ? { exists: false } : { exists: true, content };
  }
  const fullPath = resolve(vaultPath, ...path.split('/'));
  if (!existsSync(fullPath)) return { exists: false };
  try {
    const vaultRoot = realpathSync(vaultPath);
    const realFile = realpathSync(fullPath);
    const relativePath = relative(vaultRoot, realFile);
    if (relativePath.startsWith('..') || isAbsolute(relativePath)) return { exists: false };
    return { exists: true, content: readFileSync(realFile, 'utf8') };
  } catch {
    return { exists: false };
  }

}
function restoreText(vaultPath: string, store: VaultStore | undefined, path: string, snapshot: TextSnapshot): void {
  try {
    if (snapshot.exists) {
      if (store) store.writeText(path, snapshot.content ?? '', { lock: false });
      else writeText(vaultPath, store, path, snapshot.content ?? '');
    } else if (store) {
      store.remove(path, { lock: false });
    } else {
      rmSync(resolve(vaultPath, ...path.split('/')), { force: true });
    }
  } catch {
    // Preserve the original write failure; the normal store is best-effort during rollback.
  }
}

function readStoredJson<T>(vaultPath: string, store: VaultStore | undefined, path: string): T | undefined {
  const content = snapshotText(vaultPath, store, path);
  if (!content.exists || content.content === undefined) return undefined;
  try {
    return JSON.parse(content.content) as T;
  } catch {
    return undefined;
  }
}

function writeText(vaultPath: string, store: VaultStore | undefined, path: string, content: string): void {
  if (store) {
    store.writeText(path, content);
    return;
  }
  const fullPath = safeFallbackWritePath(vaultPath, path);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

function safeFallbackWritePath(vaultPath: string, path: string): string {
  const root = realpathSync(vaultPath);
  const fullPath = resolve(vaultPath, ...path.split('/'));
  let existing = fullPath;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) throw badRequest('path escapes vault');
    existing = parent;
  }
  const realTarget = realpathSync(existing);
  const relativeTarget = relative(root, realTarget);
  if (relativeTarget.startsWith('..') || isAbsolute(relativeTarget)) throw badRequest('path escapes vault');
  return fullPath;
}
function saveResearchRecord(
  vaultPath: string,
  store: VaultStore | undefined,
  ctx: OperationContext,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const project = resolveProjectContext(vaultPath, params.project as string, 'memory.research.record.save');
  const actor = safeSegment(ctx.config.collaboration?.actor ?? process.env.VAULT_MIND_ACTOR ?? 'agent', 'actor');
  const recordId = safeSegment(params.recordId as string, 'recordId');
  const base = {
    schemaVersion: RESEARCH_RECORD_SCHEMA,
    recordId,
    projectId: project.projectId,
    sessionRefs: stringArray(params.sessionRefs),
    ...(optionalString(params.question) ? { question: optionalString(params.question) } : {}),
    ...(params.plan !== undefined ? { plan: stringArray(params.plan) } : {}),
    ...(params.sources !== undefined ? { sources: evidenceArray(params.sources) } : {}),
    ...(params.observations !== undefined ? { observations: stringArray(params.observations) } : {}),
    ...(params.decisions !== undefined ? { decisions: stringArray(params.decisions) } : {}),
    ...(params.uncertainties !== undefined ? { uncertainties: stringArray(params.uncertainties) } : {}),
    ...(optionalString(params.nextHandoff) ? { nextHandoff: optionalString(params.nextHandoff) } : {}),
    reviewStatus: params.reviewStatus === 'reviewed' || params.reviewStatus === 'promoted' ? params.reviewStatus : 'draft',
  } satisfies ResearchRecord;
  const relativePath = `10-Projects/${project.slug}/agents/${actor}/${RESEARCH_RECORDS_DIR}/${recordId}.json`;
  return withResearchRecordLock(vaultPath, relativePath, () => {
    const previous = readJson<PersistedResearchRecord>(vaultPath, relativePath);
    const contentHash = sha256(canonicalJson(base));
    const idempotent = previous?.contentHash === contentHash && previous.projectId === project.projectId;
    const record: PersistedResearchRecord = {
      ...base,
      contentHash,
      revision: idempotent ? previous.revision : (previous?.revision ?? 0) + 1,
    };
    writeJson(vaultPath, store, relativePath, record, { lock: false });
    return { record, path: relativePath, idempotent };
  });
}

export function createDurableProjectMemorySource(vaultPath: string): ProjectMemorySource {
  return {
    listSessions: (projectId) => latestSessionRecords(
      listJsonRecords<SessionRecord>(vaultPath, `10-Projects/${projectId.slice('project/'.length)}/${SESSION_RECORDS_DIR}`)
        .filter((record) => record.schemaVersion === SESSION_RECORD_SCHEMA && record.projectId === projectId),
    ),
    listResearchRecords: (projectId) => listJsonRecords<ResearchRecord>(vaultPath, `10-Projects/${projectId.slice('project/'.length)}/agents`)
      .filter((record) => record.schemaVersion === RESEARCH_RECORD_SCHEMA && record.projectId === projectId),
  };
}
export function durableProjectMemoryDiagnostics(vaultPath: string, projectId: string): string[] {
  const slug = projectId.slice('project/'.length);
  const roots = [
    `10-Projects/${slug}/${SESSION_RECORDS_DIR}`,
    `10-Projects/${slug}/agents`,
  ];
  const diagnostics: string[] = [];
  for (const relativeRoot of roots) {
    const root = resolve(vaultPath, ...relativeRoot.split('/'));
    if (!existsSync(root)) continue;
    try {
      if (!statSync(root).isDirectory()) {
        diagnostics.push(`invalid_memory_root:${relativeRoot}`);
        continue;
      }
    } catch {
      diagnostics.push(`unavailable_memory_root:${relativeRoot}`);
      continue;
    }
    const visit = (directory: string): void => {
      let entries;
      try {
        entries = readdirSync(directory, { withFileTypes: true });
      } catch {
        diagnostics.push(`unavailable_memory_root:${relative(vaultPath, directory).replaceAll('\\', '/')}`);
        return;
      }
      for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
        const full = join(directory, entry.name);
        if (entry.isDirectory()) {
          visit(full);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const path = relative(vaultPath, full).replaceAll('\\', '/');
        try {
          const value = JSON.parse(readFileSync(full, 'utf8')) as unknown;
          if (!isRecord(value)) diagnostics.push(`invalid_memory_record:${path}`);
        } catch {
          diagnostics.push(`malformed_memory_record:${path}`);
        }
      }
    };
    visit(root);
  }
  return diagnostics.sort();
}

function latestSessionRecords(records: SessionRecord[]): SessionRecord[] {
  const latest = new Map<string, SessionRecord>();
  for (const record of records) {
    const previous = latest.get(record.sessionId);
    if (!previous || Number(record.revision ?? 0) >= Number(previous.revision ?? 0)) latest.set(record.sessionId, record);
  }
  return [...latest.values()].sort((left, right) => left.sessionId.localeCompare(right.sessionId));
}

function listProjectDirectories(vaultPath: string): string[] {
  const root = join(vaultPath, '10-Projects');
  if (!existsSync(root) || !statSync(root).isDirectory()) return [];
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && isSafeSegment(entry.name)).map((entry) => entry.name);
}

function listJsonRecords<T>(vaultPath: string, relativeRoot: string): T[] {
  const root = resolve(vaultPath, ...relativeRoot.split('/'));
  if (!existsSync(root)) return [];
  const output: T[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name.endsWith('.json')) {
        try {
          const value = JSON.parse(readFileSync(full, 'utf8')) as unknown;
          if (isRecord(value)) output.push(value as T);
        } catch {
          // A malformed draft must not make all other project context vanish.
        }
      }
    }
  };
  visit(root);
  return output;
}

function readJson<T>(vaultPath: string, relativePath: string): T | undefined {
  const fullPath = resolve(vaultPath, ...relativePath.split('/'));
  if (!existsSync(fullPath)) return undefined;
  try {
    return JSON.parse(readFileSync(fullPath, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function writeJson(
  vaultPath: string,
  store: VaultStore | undefined,
  relativePath: string,
  value: unknown,
  options: { lock?: boolean } = {},
): void {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  if (store) {
    store.writeText(relativePath, content, options);
    return;
  }
  const fullPath = safeFallbackWritePath(vaultPath, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

function sameSessionRevision(left: ImportedSessionRecord, right: ImportedSessionRecord): boolean {
  return left.projectId === right.projectId
    && left.source === right.source
    && left.sourceRef === right.sourceRef
    && left.host === right.host
    && left.status === right.status
    && left.contentHash === right.contentHash
    && left.workspace === right.workspace
    && left.branch === right.branch
    && left.sourceAvailability === right.sourceAvailability
    && left.sourceRefs.length === right.sourceRefs.length
    && left.sourceRefs.every((value, index) => value === right.sourceRefs[index]);
}

function stringArray(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw badRequest('Expected an array of strings');
  return value.map((item) => {
    if (typeof item !== 'string' || !item.trim()) throw badRequest('Expected an array of non-empty strings');
    return item.trim();
  });
}

function evidenceArray(value: unknown): Array<string | EvidenceRef> {
  if (!Array.isArray(value)) throw badRequest('sources must be an array');
  return value.map((item) => {
    if (typeof item === 'string' && item.trim()) return item.trim();
    if (isRecord(item) && typeof item.ref === 'string' && item.ref.trim()) return item as unknown as EvidenceRef;
    throw badRequest('sources must contain non-empty strings or evidence references');
  });
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest('Expected a string');
  return value.trim() || undefined;
}

function safeSegment(value: unknown, label: string): string {
  if (typeof value !== 'string' || !isSafeSegment(value.trim())) throw badRequest(`${label} must be a safe path segment`);
  return value.trim();
}

function isSafeSegment(value: string): boolean {
  return Boolean(value) && value !== '.' && value !== '..' && !value.includes('/') && !value.includes('\\') && !/^[A-Za-z]:/.test(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function withPromotionLock<T>(vaultPath: string, projectSlug: string, slug: string, fn: () => T): T {
  return withFileLock(
    resolve(vaultPath, '10-Projects', projectSlug, '.research-to-work-promotion', `${slug}.lock`),
    fn,
  );
}

function withResearchRecordLock<T>(vaultPath: string, relativePath: string, fn: () => T): T {
  return withFileLock(`${resolve(vaultPath, ...relativePath.split('/'))}.lock`, fn);
}

function withFileLock<T>(lockPath: string, fn: () => T): T {
  mkdirSync(dirname(lockPath), { recursive: true });
  const owner = `${process.pid}:${randomUUID()}`;
  const started = Date.now();
  let acquired = false;
  while (!acquired) {
    try {
      mkdirSync(lockPath);
      writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({ owner, expiresAt: Date.now() + PROMOTION_LOCK_TTL_MS }), { encoding: 'utf8', flag: 'wx' });
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        const metadata = JSON.parse(readFileSync(join(lockPath, 'owner.json'), 'utf8')) as { expiresAt?: unknown };
        if (typeof metadata.expiresAt === 'number' && metadata.expiresAt <= Date.now()) {
          rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        try {
          if (Date.now() - statSync(lockPath).mtimeMs >= PROMOTION_LOCK_TTL_MS) {
            rmSync(lockPath, { recursive: true, force: true });
            continue;
          }
        } catch {
          continue;
        }
      }
      if (Date.now() - started >= PROMOTION_LOCK_WAIT_MS) throw new Error('Project knowledge promotion lock unavailable');
      const atomics = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(atomics, 0, 0, 5);
    }
  }
  try {
    return fn();
  } finally {
    try {
      const metadata = JSON.parse(readFileSync(join(lockPath, 'owner.json'), 'utf8')) as { owner?: unknown };
      if (metadata.owner === owner) rmSync(lockPath, { recursive: true, force: true });
    } catch {
      // Another process may have recovered an expired lock.
    }
  }
}
