import {
  deriveRecoveryFlowRequests,
  fingerprintRecoveryFlowIntrinsicStage,
  RECOVERY_FLOW_REQUEST_SCHEMA_VERSION,
  RECOVERY_FLOW_SCHEMA_VERSION,
  validateRecoveryFlowResponseV2,
  type RecoveryCapabilityFactV2,
  type RecoveryFlowDiagnosticV2,
  type RecoveryOpenResponseV2,
  type RecoveryFlowResponseV2,
  type RecoveryOpenPayloadV2,
  type RecoveryOwner,
  type RecoveryOwnerLock,
  type RecoveryUnavailableResponseV2,
} from './recovery-flow.js';
import { fingerprintRecoveryValue, utf8JsonBytes, hasUnsafeRecoveryMaterial, safeRecoveryText, type RecoveryFingerprint } from './contract-support.js';
import type { WorkflowCheckpointRead, WorkflowReadModel, WorkflowRunRead } from '../workflow/workflow-read-model.js';

export interface RecoveryWorkItemRead {
  entity: string;
  label: string;
  state: string;
  blockedBy: string[];
  citationTargets: string[];
  currentStage?: string | null;
}
export interface RecoveryDecisionRead {
  [key: string]: unknown;
  decisionId?: string;
  claimId?: string;
  text?: string;
  value?: unknown;
  citationTargets: string[];
  reviewStatus?: string;
  state?: string;
}
export interface RecoveryMemoryRead {
  projectId?: string;
  revision?: string | number | null;
  fingerprint?: RecoveryFingerprint | null;
  freshness?: string;
  reviewedDecisions?: RecoveryDecisionRead[];
  decisions?: RecoveryDecisionRead[];
  claims?: RecoveryDecisionRead[];
  sections?: { currentState?: { claims?: RecoveryDecisionRead[] } };
  diagnostics?: string[];
  citationTargets?: string[];
}
export interface RecoverySessionRead {
  sessionId: string;
  projectId?: string;
  workItemId?: string | null;
  capturedAt?: string | null;
  status?: string;
  revision?: string | number | null;
  citationTargets?: string[];
}
export interface RecoveryCapabilityRead {
  capability: string;
  state: 'available' | 'degraded' | string;
  revision?: string | number | null;
  fingerprint?: RecoveryFingerprint | null;
  citationTargets?: string[];
}
interface RecoveryOwnerPayloadRead {
  revision: string | number | null;
  fingerprint: RecoveryFingerprint | null;
  citationTargets: string[];
}
export interface RecoverySourceEvidenceRead extends RecoveryOwnerPayloadRead {}
export interface RecoveryAgentDomainRead extends RecoveryOwnerPayloadRead {}
export interface RecoverySettingsRead extends RecoveryOwnerPayloadRead {}
export interface RecoveryOpenOwners {
  workflow: WorkflowReadModel;
  loadWorkItems(projectId: string): RecoveryWorkItemRead[];
  loadProjectMemory(projectId: string): Promise<RecoveryMemoryRead>;
  listSessions(projectId: string): Promise<RecoverySessionRead[]>;
  loadCapabilities(projectId: string): Promise<RecoveryCapabilityRead[]>;
  loadSourceEvidence(projectId: string): Promise<RecoverySourceEvidenceRead>;
  loadAgentDomain(projectId: string): Promise<RecoveryAgentDomainRead>;
  loadSettings(projectId: string): Promise<RecoverySettingsRead>;
}

const PROJECT_ID = /^project\/[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])$/u;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;
const RUN_STATES = new Set(['planned', 'leased', 'running', 'awaiting_review']);
const SESSION_STATES = new Set(['captured', 'indexed']);
const OWNER_ORDER: readonly RecoveryOwner[] = ['project', 'work-os', 'workflow', 'project-memory', 'session-record', 'source-evidence', 'agent-domain', 'settings'];

function text(value: unknown, label: string, max = 512, required = false): string {
  if (value === null || value === undefined || value === '') {
    if (required) throw new Error(`${label} is required`);
    return '';
  }
  try { return safeRecoveryText(value, label, { minBytes: 1, maxBytes: max }); }
  catch (error) { if (required) throw error; return ''; }
}

function refs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => text(item, 'citation', 512)).filter(Boolean))].sort((left, right) => left.localeCompare(right));
}

function revision(value: unknown): string | number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string') return text(value, 'revision', 256) || null;
  return null;
}

function normalizeOwnerPayload(value: unknown, label: string): RecoveryOwnerPayloadRead {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { revision: null, fingerprint: null, citationTargets: [] };
  }
  const raw = value as Record<string, unknown>;
  const normalized = {
    revision: revision(raw.revision),
    citationTargets: refs(raw.citationTargets).slice(0, 64),
  };
  const fingerprint = typeof raw.fingerprint === 'string' && /^sha256:[a-f0-9]{64}$/u.test(raw.fingerprint)
    ? raw.fingerprint as RecoveryFingerprint
    : fingerprintRecoveryValue({ owner: label, ...normalized });
  return { ...normalized, fingerprint };
}

function validTimestamp(value: unknown): string | null {
  return typeof value === 'string' && ISO.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
}

function diagnostic(owner: RecoveryOwner, code: string, severity: RecoveryFlowDiagnosticV2['severity'], message: string, remediation: string, citationTargets: string[] = []): RecoveryFlowDiagnosticV2 {
  return { owner, code, severity, message, remediation, citationTargets: refs(citationTargets) };
}

function normalizeItems(projectId: string, rawItems: unknown): RecoveryWorkItemRead[] {
  if (!Array.isArray(rawItems)) return [];
  return rawItems.flatMap((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    const entity = text(raw?.entity, 'work item entity', 256);
    const label = text(raw?.label, 'work item label', 512);
    if (!entity.startsWith(`${projectId}/issue/`) || !/^project\/[a-z0-9][a-z0-9-]*\/issue\/[a-z0-9][a-z0-9-]*$/u.test(entity) || !label) return [];
    const blockedBy = refs(raw.blockedBy).filter((item) => item.startsWith(`${projectId}/issue/`));
    return [{ entity, label, state: text(raw.state, 'work item state', 64) || 'unknown', blockedBy, citationTargets: refs(raw.citationTargets), currentStage: raw.currentStage ?? null }];
  }).sort((left, right) => left.entity.localeCompare(right.entity));
}

function groups(items: RecoveryWorkItemRead[]): RecoveryOpenPayloadV2['workGroups'] {
  const view = (item: RecoveryWorkItemRead) => ({ entity: item.entity, label: item.label, state: item.state, blockedBy: item.blockedBy, citationTargets: item.citationTargets });
  const done = items.filter((item) => item.state === 'done').map(view).slice(0, 128);
  const inProgress = items.filter((item) => item.state === 'in-progress').map(view).slice(0, 128);
  const blocked = items.filter((item) => item.blockedBy.length > 0).map(view).slice(0, 128);
  const notStarted = items.filter((item) => item.blockedBy.length === 0 && (item.state === 'backlog' || item.state === 'todo')).map(view).slice(0, 128);
  return { done, inProgress, blocked, notStarted };
}

function chooseWorkItem(items: RecoveryWorkItemRead[]): RecoveryWorkItemRead | null {
  return items.find((item) => item.state === 'in-progress')
    ?? items.find((item) => item.state === 'todo')
    ?? items.find((item) => item.state === 'backlog')
    ?? null;
}

function chooseRun(projectId: string, items: RecoveryWorkItemRead[], runs: unknown, generatedAt: string): WorkflowRunRead | null {
  const itemIds = new Set(items.map((item) => item.entity));
  if (!Array.isArray(runs)) return null;
  return runs
    .filter((run): run is WorkflowRunRead => Boolean(run && typeof run === 'object' && !Array.isArray(run)))
    .filter((run) => !run.malformed && run.projectId === projectId && itemIds.has(run.workItemId) && RUN_STATES.has(run.state))
    .filter((run) => !run.leaseExpiresAt || Date.parse(run.leaseExpiresAt) > Date.parse(generatedAt))
    .sort((left, right) => right.observedAt.localeCompare(left.observedAt) || left.workRunId.localeCompare(right.workRunId))[0] ?? null;
}

function chooseSession(projectId: string, item: RecoveryWorkItemRead | null, sessions: unknown): RecoverySessionRead | null {
  if (!item || !Array.isArray(sessions)) return null;
  return sessions
    .filter((session): session is RecoverySessionRead => Boolean(session && typeof session === 'object' && !Array.isArray(session)
      && session.projectId === projectId && session.workItemId === item.entity
      && SESSION_STATES.has(session.status ?? '') && text(session.sessionId, 'session id', 256)
      && validTimestamp(session.capturedAt)))
    .sort((left, right) => String(right.capturedAt ?? '').localeCompare(String(left.capturedAt ?? '')) || left.sessionId.localeCompare(right.sessionId))[0] ?? null;
}

function capabilityFacts(capabilities: RecoveryCapabilityRead[]): { facts: RecoveryCapabilityFactV2[]; citations: string[]; fingerprint: RecoveryFingerprint } {
  const facts = capabilities.flatMap((raw) => {
    const capability = text(raw.capability, 'capability', 256);
    if (!capability || (raw.state !== 'available' && raw.state !== 'degraded')) return [];
    return [{ capability, state: raw.state } as RecoveryCapabilityFactV2];
  }).sort((left, right) => left.capability.localeCompare(right.capability));
  return { facts, citations: capabilities.flatMap((item) => refs(item.citationTargets)), fingerprint: fingerprintRecoveryValue(facts) };
}

function lock(owner: RecoveryOwner, value: unknown, state: RecoveryOwnerLock['state'] = 'current'): RecoveryOwnerLock {
  const provided = value && typeof value === 'object' ? (value as Record<string, unknown>).fingerprint : null;
  const fingerprint = typeof provided === 'string' && /^sha256:[a-f0-9]{64}$/u.test(provided) ? provided as RecoveryFingerprint : value ? fingerprintRecoveryValue(value) : null;
  return { owner, revision: revision(value && typeof value === 'object' ? (value as Record<string, unknown>).revision : null), fingerprint, state };
}
type OwnerLockValues = Record<RecoveryOwner, unknown>;

function buildOwnerLocks(
  values: OwnerLockValues,
  unavailableOwners: ReadonlySet<RecoveryOwner> = new Set(),
  staleOwners: ReadonlySet<RecoveryOwner> = new Set(),
): RecoveryOwnerLock[] {
  return OWNER_ORDER.map((owner) => lock(
    owner,
    values[owner],
    unavailableOwners.has(owner) ? 'unavailable' : staleOwners.has(owner) ? 'stale' : 'current',
  ));
}

interface SettledRead<T> {
  ok: true;
  value: T;
}

interface FailedRead {
  ok: false;
}

async function settledRead<T>(read: () => T | Promise<T>): Promise<SettledRead<T> | FailedRead> {
  try {
    return { ok: true, value: await read() };
  } catch {
    return { ok: false };
  }
}

function ownerReadDiagnostics(owners: ReadonlySet<RecoveryOwner>): RecoveryFlowDiagnosticV2[] {
  return [...owners].sort((left, right) => OWNER_ORDER.indexOf(left) - OWNER_ORDER.indexOf(right)).map((owner) => diagnostic(
    owner,
    'owner_unavailable',
    'error',
    `The ${owner} recovery owner could not be read.`,
    `Repair the ${owner} owner and retry open.`,
  ));
}

function contextDecision(raw: RecoveryDecisionRead): { decisionId: string; text: string; citationTargets: string[] } | null {
  if (raw.reviewStatus !== 'reviewed') return null;
  const decisionId = text(raw.decisionId ?? raw.claimId, 'decision id', 256);
  const rawText = raw.text || (typeof raw.value === 'string' ? raw.value : raw.value === undefined ? '' : JSON.stringify(raw.value));
  const decisionText = text(rawText, 'decision text', 4096);
  return decisionId && decisionText ? { decisionId, text: decisionText, citationTargets: refs(raw.citationTargets) } : null;
}

function openResponse(projectId: string, generatedAt: string, payload: RecoveryOpenPayloadV2, owners: RecoveryOwnerLock[], recoveryFingerprint: RecoveryFingerprint, diagnostics: RecoveryFlowDiagnosticV2[], omitted: { items: number; citations: number; diagnostics: number; bytes: number }): RecoveryOpenResponseV2 {
  const actionInputFingerprint = fingerprintRecoveryValue({ action: 'open', projectId });
  const intents = (payload.suggestedQueries ?? []).slice(0, 3).map((query) => ({ action: 'search' as const, query, limit: 25 }));
  const intrinsic = {
    schemaVersion: RECOVERY_FLOW_SCHEMA_VERSION,
    stage: 'open' as const,
    projectId,
    previousFlowFingerprint: null,
    actionInputFingerprint,
    recoveryFingerprint,
    ownerLocks: owners,
    payloadFingerprint: fingerprintRecoveryValue(payload),
    nextRequestIntents: intents,
    diagnostics,
    omitted,
  };
  const flowFingerprint = fingerprintRecoveryFlowIntrinsicStage(intrinsic);
  const response = {
    schemaVersion: RECOVERY_FLOW_SCHEMA_VERSION,
    stage: 'open' as const,
    projectId,
    previousFlowFingerprint: null,
    actionInputFingerprint,
    recoveryFingerprint,
    ownerLocks: owners,
    payload,
    nextRequestIntents: intents,
    diagnostics,
    omitted,
    rootOpenFlowFingerprint: flowFingerprint,
    nextRequests: intents.map((intent) => ({ schemaVersion: RECOVERY_FLOW_REQUEST_SCHEMA_VERSION, projectId, action: 'search' as const, openFlowFingerprint: flowFingerprint, query: intent.query, limit: intent.limit })),
    generatedAt,
    flowFingerprint,
  } as RecoveryFlowResponseV2;
  return validateRecoveryFlowResponseV2(response) as RecoveryOpenResponseV2;
}

function unavailable(projectId: string, generatedAt: string, locks: RecoveryOwnerLock[], reason: string, remediation: string, diagnostics: RecoveryFlowDiagnosticV2[], recoveryFingerprint: RecoveryFingerprint): RecoveryUnavailableResponseV2 {
  const actionInputFingerprint = fingerprintRecoveryValue({ action: 'open', projectId });
  const payload = { kind: 'unavailable' as const, reason: text(reason, 'reason', 128, true), remediation: text(remediation, 'remediation', 1024, true) };
  const intrinsic = { schemaVersion: RECOVERY_FLOW_SCHEMA_VERSION, stage: 'unavailable' as const, projectId, previousFlowFingerprint: actionInputFingerprint, actionInputFingerprint, recoveryFingerprint, ownerLocks: locks, payloadFingerprint: fingerprintRecoveryValue(payload), nextRequestIntents: [], diagnostics: diagnostics.slice(0, 32), omitted: { items: 0, citations: 0, diagnostics: Math.max(0, diagnostics.length - 32), bytes: 0 } };
  const flowFingerprint = fingerprintRecoveryFlowIntrinsicStage(intrinsic);
  return validateRecoveryFlowResponseV2({ schemaVersion: RECOVERY_FLOW_SCHEMA_VERSION, stage: 'unavailable', projectId, previousFlowFingerprint: actionInputFingerprint, actionInputFingerprint, recoveryFingerprint, ownerLocks: locks, payload, nextRequestIntents: [], diagnostics: diagnostics.slice(0, 32), omitted: intrinsic.omitted, rootOpenFlowFingerprint: actionInputFingerprint, nextRequests: [], generatedAt, flowFingerprint } as RecoveryFlowResponseV2) as RecoveryUnavailableResponseV2;
}

export async function composeRecoveryOpenStage(projectId: string, owners: RecoveryOpenOwners, generatedAt: string): Promise<RecoveryFlowResponseV2 & { stage: 'open' | 'unavailable' }> {
  if (!PROJECT_ID.test(projectId)) throw new Error('Recovery open projectId must be canonical');
  if (!ISO.test(generatedAt) || !Number.isFinite(Date.parse(generatedAt))) throw new Error('Recovery open generatedAt must be an ISO timestamp');
  const [
    workItemsRead,
    memoryRead,
    sessionsRead,
    capabilitiesRead,
    sourceEvidenceRead,
    agentDomainRead,
    settingsRead,
  ] = await Promise.all([
    settledRead(() => owners.loadWorkItems(projectId)),
    settledRead(() => owners.loadProjectMemory(projectId)),
    settledRead(() => owners.listSessions(projectId)),
    settledRead(() => owners.loadCapabilities(projectId)),
    settledRead(() => owners.loadSourceEvidence(projectId)),
    settledRead(() => owners.loadAgentDomain(projectId)),
    settledRead(() => owners.loadSettings(projectId)),
  ]);
  const rawItems = workItemsRead.ok && Array.isArray(workItemsRead.value) ? workItemsRead.value : [];
  const items = normalizeItems(projectId, rawItems);
  const memory = memoryRead.ok && memoryRead.value && typeof memoryRead.value === 'object' && !Array.isArray(memoryRead.value)
    ? memoryRead.value
    : {};
  const sessions = sessionsRead.ok && Array.isArray(sessionsRead.value) ? sessionsRead.value : [];
  const capabilities = capabilitiesRead.ok && Array.isArray(capabilitiesRead.value) ? capabilitiesRead.value : [];
  const sourceEvidencePayload = normalizeOwnerPayload(sourceEvidenceRead.ok ? sourceEvidenceRead.value : null, 'source-evidence');
  const agentDomainPayload = normalizeOwnerPayload(agentDomainRead.ok ? agentDomainRead.value : null, 'agent-domain');
  const settingsPayload = normalizeOwnerPayload(settingsRead.ok ? settingsRead.value : null, 'settings');
  const initialValues: OwnerLockValues = {
    project: { projectId },
    'work-os': workItemsRead.ok ? items : null,
    workflow: null,
    'project-memory': memoryRead.ok ? memory : null,
    'session-record': sessionsRead.ok ? sessions : null,
    'source-evidence': sourceEvidenceRead.ok ? sourceEvidencePayload : null,
    'agent-domain': agentDomainRead.ok && capabilitiesRead.ok ? agentDomainPayload : null,
    settings: settingsRead.ok ? settingsPayload : null,
  };
  const initiallyUnavailable = new Set<RecoveryOwner>([
    ...(!workItemsRead.ok ? ['work-os' as const] : []),
    ...(!memoryRead.ok ? ['project-memory' as const] : []),
    ...(!sessionsRead.ok ? ['session-record' as const] : []),
    // Capability discovery is an Agent Domain dependency in the recovery contract.
    ...(!capabilitiesRead.ok ? ['agent-domain' as const] : []),
    ...(!sourceEvidenceRead.ok ? ['source-evidence' as const] : []),
    ...(!agentDomainRead.ok ? ['agent-domain' as const] : []),
    ...(!settingsRead.ok ? ['settings' as const] : []),
    // Workflow has not been read yet; it must never be represented as current.
    'workflow' as const,
  ]);
  const failedOwners = new Set<RecoveryOwner>([...initiallyUnavailable].filter((owner) => owner !== 'workflow'));
  if (failedOwners.size > 0) {
    return unavailable(
      projectId,
      generatedAt,
      buildOwnerLocks(initialValues, initiallyUnavailable),
      'mandatory_owner_unavailable',
      'Repair each unavailable recovery owner and retry open.',
      ownerReadDiagnostics(failedOwners),
      fingerprintRecoveryValue({ projectId, unavailableOwners: [...failedOwners].sort() }),
    );
  }
  let runs: WorkflowRunRead[] = [];
  const workflowRead = await settledRead(() => owners.workflow.listRuns(projectId));
  if (!workflowRead.ok) {
    const unavailableOwners = new Set<RecoveryOwner>(['workflow']);
    return unavailable(
      projectId,
      generatedAt,
      buildOwnerLocks(initialValues, unavailableOwners),
      'mandatory_owner_unavailable',
      'Repair the workflow owner and retry open.',
      ownerReadDiagnostics(unavailableOwners),
      fingerprintRecoveryValue({ projectId, unavailableOwners: ['workflow'] }),
    );
  }
  runs = Array.isArray(workflowRead.value) ? workflowRead.value : [];
  const selectedRun = chooseRun(projectId, items, runs, generatedAt);
  const item = selectedRun ? items.find((entry) => entry.entity === selectedRun.workItemId) ?? null : chooseWorkItem(items);
  const selectedSession = selectedRun ? null : chooseSession(projectId, item, sessions);
  let workflowReadFailed = false;
  let runCheckpoints: WorkflowCheckpointRead[] = [];
  try { runCheckpoints = selectedRun ? owners.workflow.listCheckpoints(projectId, selectedRun.workRunId) : []; } catch { workflowReadFailed = true; }
  const validRuns = runs.filter((run) => !run.malformed && run.projectId === projectId);
  const allRunCheckpoints = validRuns.flatMap((run) => {
    try { return owners.workflow.listCheckpoints(projectId, run.workRunId); } catch { workflowReadFailed = true; return []; }
  });
  const rawDecisions = Array.isArray(memory.reviewedDecisions) ? memory.reviewedDecisions : Array.isArray(memory.decisions) ? memory.decisions : Array.isArray(memory.claims) ? memory.claims : Array.isArray(memory.sections?.currentState?.claims) ? memory.sections.currentState.claims : [];
  const decisions = rawDecisions.filter((value): value is RecoveryDecisionRead => Boolean(value && typeof value === 'object' && !Array.isArray(value))).map(contextDecision).filter((value): value is NonNullable<typeof value> => value !== null).sort((left, right) => left.decisionId.localeCompare(right.decisionId));
  const caps = capabilityFacts(capabilities);
  const diagnostics: RecoveryFlowDiagnosticV2[] = [];
  if (workflowReadFailed) diagnostics.push(diagnostic('workflow', 'checkpoint_unavailable', 'warning', 'One or more Workflow checkpoints could not be read.', 'Repair Workflow and retry open.'));
  if (items.length === 0) diagnostics.push(diagnostic('work-os', 'work_items_unavailable', 'error', 'No safe current Work Item is available for this Project.', 'Repair the Work-OS owner before opening recovery.'));
  if (rawItems.length > items.length) diagnostics.push(diagnostic('work-os', 'unsafe_work_items_omitted', 'warning', 'One or more Work-OS items were omitted because their identity or content was unsafe.', 'Repair the Work-OS item and retry open.'));
  if (rawDecisions.length > decisions.length) diagnostics.push(diagnostic('project-memory', 'unsafe_memory_context_omitted', 'warning', 'One or more Project Memory decisions were omitted because their content was unsafe or unreviewed.', 'Review the Project Memory owner before relying on it.'));
  if (memory.freshness === 'unavailable') diagnostics.push(diagnostic('project-memory', 'memory_unavailable', 'warning', 'Project Memory is unavailable; reviewed decisions were omitted.', 'Repair or review Project Memory before relying on it.'));
  for (const code of Array.isArray(memory.diagnostics) ? memory.diagnostics : []) diagnostics.push(diagnostic('project-memory', text(code, 'memory diagnostic', 128) || 'memory_diagnostic', 'warning', 'Project Memory reported a bounded diagnostic.', 'Inspect the Project Memory owner.'));
  const ownerValues: OwnerLockValues = {
    ...initialValues,
    workflow: { runs: validRuns, checkpoints: allRunCheckpoints },
  };
  const unavailableOwners = new Set<RecoveryOwner>(workflowReadFailed ? ['workflow'] : []);
  const staleOwners = new Set<RecoveryOwner>(memory.freshness === 'stale' ? ['project-memory'] : []);
  const ownerLocks = buildOwnerLocks(ownerValues, unavailableOwners, staleOwners);
  const stageText = text(item?.currentStage, 'current stage', 64);
  const groupsPayload = groups(items);
  const contextSource = selectedRun ? 'work-run' : selectedSession ? 'session-record' : 'none';
  const currentStage = stageText ? { value: stageText, state: 'current', source: 'work-os', citationTargets: refs(item?.citationTargets) } : { value: null, state: 'unknown', source: null, citationTargets: refs(item?.citationTargets) };
  const suggestedQueries = [item?.label, ...(item?.blockedBy ?? [])].map((value) => text(value, 'suggested query', 2048)).filter(Boolean).slice(0, 3);
  const context = {
    workItemId: item?.entity ?? null,
    workRunId: selectedRun?.workRunId ?? null,
    decisions: decisions.slice(0, 32),
    checkpoints: runCheckpoints.slice(0, 32),
    prerequisites: (item?.blockedBy ?? []).slice(0, 16),
    citations: refs([
      ...(item?.citationTargets ?? []),
      ...(selectedSession?.citationTargets ?? []),
      ...decisions.flatMap((decision) => decision.citationTargets),
      ...runCheckpoints.flatMap((checkpoint) => checkpoint.citationTargets),
      ...caps.citations,
      ...(memory.citationTargets ?? []),
      ...sourceEvidencePayload.citationTargets,
      ...agentDomainPayload.citationTargets,
      ...settingsPayload.citationTargets,
    ]).slice(0, 64),
  };
  const allCitations = context.citations;
  const payload: RecoveryOpenPayloadV2 = {
    kind: 'open', workItemId: item?.entity ?? null, workRunId: selectedRun?.workRunId ?? null, contextSource, citations: allCitations,
    currentStage, workGroups: groupsPayload, context, capabilities: caps.facts, suggestedQueries,
  };
  const mandatoryPayload: RecoveryOpenPayloadV2 = { ...payload, citations: [], context: { ...context, decisions: [], checkpoints: [], citations: [] } };
  if (utf8JsonBytes({ payload: mandatoryPayload, diagnostics, omitted: { items: 0, citations: 0, diagnostics: 0, bytes: 0 } }) > 64 * 1024) {
    return unavailable(projectId, generatedAt, ownerLocks, 'mandatory_context_too_large', 'Reduce mandatory Work-OS labels or repair the owner data before retrying recovery.', [diagnostic('work-os', 'mandatory_context_too_large', 'error', 'Mandatory Project recovery facts exceed the context byte bound.', 'Reduce the owning Work-OS payload and retry open.')], fingerprintRecoveryValue({ projectId, items: items.map((entry) => entry.entity) }));
  }
  const groupCount = Object.values(groupsPayload ?? {}).reduce((total, group) => total + group.length, 0);
  let omittedItems = Math.max(0, items.length - groupCount) + Math.max(0, decisions.length - context.decisions.length) + Math.max(0, runCheckpoints.length - context.checkpoints.length);
  let omittedCitations = Math.max(0, allCitations.length - context.citations.length);
  let omittedDiagnostics = 0;
  let omittedBytes = 0;
  const omitted = () => ({ items: omittedItems, citations: omittedCitations, diagnostics: omittedDiagnostics, bytes: omittedBytes });
  while (utf8JsonBytes({ payload, diagnostics, omitted: omitted() }) > 64 * 1024) {
    const before = utf8JsonBytes({ payload, diagnostics, omitted: omitted() });
    if (context.checkpoints.length > 0) { context.checkpoints.shift(); omittedItems += 1; }
    else if (context.decisions.length > 0) { context.decisions.pop(); omittedItems += 1; }
    else if (context.citations.length > 0) { context.citations.pop(); payload.citations = context.citations; omittedCitations += 1; }
    else if (context.prerequisites.length > 0) { context.prerequisites.pop(); omittedItems += 1; }
    else if (diagnostics.length > 0) { diagnostics.pop(); omittedDiagnostics += 1; }
    else return unavailable(projectId, generatedAt, ownerLocks, 'mandatory_context_too_large', 'Reduce the recovery owner payload before retrying open.', [diagnostic('project', 'context_too_large', 'error', 'Recovery context cannot be safely bounded.', 'Reduce owner data and retry open.')], fingerprintRecoveryValue({ projectId }));
    omittedBytes += Math.max(0, before - utf8JsonBytes({ payload, diagnostics, omitted: omitted() }));
  }
  const recoveryFingerprint = fingerprintRecoveryValue({ projectId, workItems: items, resumable: selectedRun ? { workRunId: selectedRun.workRunId, workItemId: selectedRun.workItemId, state: selectedRun.state } : null, capabilities: caps.facts });
  const response = openResponse(projectId, generatedAt, payload, ownerLocks, recoveryFingerprint, diagnostics.slice(0, 32), omitted()) as RecoveryFlowResponseV2 & { stage: 'open' | 'unavailable' };
  // Keep the call-site proof explicit: derived search requests must agree with the hashed open response.
  deriveRecoveryFlowRequests(response);
  return response;
}
