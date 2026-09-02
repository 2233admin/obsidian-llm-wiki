import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecFileRequest, ExecFileResult } from '../contributions/gh-cli.js';
import {
  blockedByRefs,
  currentAuthoritativeHeads,
  isAuthoritative,
  scanWorkNotes,
  scanWorkNotesFromStore,
  workPriority,
  workState,
  type Frontmatter,
  type WorkNote,
} from './workos.js';
import { renderIssueNote, writeVaultBytes, type IssueFields } from './project.js';
import type { VaultStore } from '../vault/store.js';

const DEFAULT_TIMEOUT_MS = 70_000;
const ISSUE_PAGE_SIZE = 20;
const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MC_ID = 'mc-id';
const MC_IDENTIFIER = 'mc-identifier';
const MC_PROJECT_ID = 'mc-project-id';
const MC_REVISION = 'mc-revision';
const MC_FINGERPRINT = 'mc-fingerprint';
const MC_STATUS = 'mc-status';
const MC_ASSIGNEE_ID = 'mc-assignee-id';

const MANAGED_ISSUE_FIELDS = new Set([
  'type',
  'entity',
  'state',
  'review',
  'kind',
  'id',
  'description',
  'status',
  'priority',
  'blocked-by',
  'assignee',
  'last-verified',
]);
export type MulticaSyncDirection = 'pull' | 'push' | 'bidirectional';
export interface MulticaSyncOptions {
  issueIdentifier?: string;
}


export interface MulticaIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  assignee_id: string | null;
  assignee_type: string | null;
  due_date: string | null;
  start_date: string | null;
  revision: number;
  updated_at: string;
  project_id: string;
}

export interface MulticaIssueList {
  issues: MulticaIssue[];
  total: number;
  has_more: boolean;
}

export interface MulticaSyncResult {
  direction: MulticaSyncDirection;
  project: string;
  multicaProjectId: string;
  pulled: number;
  pushed: number;
  created: number;
  updated: number;
  conflicts: Array<{ path: string; issueId: string; reason: string }>;
  orphans: Array<{ path: string; issueId: string; reason: string }>;
  boardPath: string | null;
  receiptPath: string;
}

export interface MulticaSyncReceipt {
  schemaVersion: 1;
  provider: 'multica';
  project: string;
  multicaProjectId: string;
  direction: MulticaSyncDirection;
  issueIdentifier?: string;
  startedAt: string;
  completedAt: string;
  outcome: 'success' | 'error';
  result?: Omit<MulticaSyncResult, 'receiptPath'>;
  error?: string;
}

export interface MulticaCommandPort {
  run(request: ExecFileRequest): Promise<ExecFileResult>;
}

class NodeMulticaCommandPort implements MulticaCommandPort {
  run(request: ExecFileRequest): Promise<ExecFileResult> {
    return new Promise((resolve) => {
      execFile(
        request.file,
        request.args,
        {
          cwd: request.cwd,
          env: request.env,
          timeout: request.timeoutMs,
          maxBuffer: request.maxBufferBytes,
          windowsHide: true,
          shell: false,
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          resolve({
            exitCode: typeof code === 'number' ? code : error ? 1 : 0,
            stdout: String(stdout),
            stderr: String(stderr),
          });
        },
      );
    });
  }
}

function defaultMulticaPath(): string {
  const candidate = join(homedir(), '.multica', 'bin', process.platform === 'win32' ? 'multica.exe' : 'multica');
  return existsSync(candidate) ? candidate : 'multica';
}

function parseJson<T>(result: ExecFileResult, label: string): T {
  if (result.exitCode !== 0) {
    throw new Error(`${label} failed (rc=${result.exitCode}): ${result.stderr.trim().slice(-500)}`);
  }
  try {
    return JSON.parse(result.stdout) as T;
  } catch (error) {
    throw new Error(`${label} returned invalid JSON`, { cause: error });
  }
}

function safeString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function boundedId(value: unknown, label: string): string {
  const id = safeString(value);
  if (!id || id.length > 200 || /[\r\n]/.test(id)) throw new Error(`${label} must be a bounded identifier`);
  return id;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const IDENTIFIER_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/iu;
const MC_IDENTIFIER_PATTERN = /^[a-z][a-z0-9]*-\d+$/iu;

function remoteIssueIdentifier(value: unknown): string {
  const identifier = boundedId(value, 'issueIdentifier');
  if (!MC_IDENTIFIER_PATTERN.test(identifier)) throw new Error('issueIdentifier must look like CERE-123');
  return identifier;
}
function receiptIssueIdentifier(value: unknown): string | undefined {
  const identifier = safeString(value);
  return MC_IDENTIFIER_PATTERN.test(identifier) ? identifier : undefined;
}
function receiptProjectId(value: unknown): string {
  const projectId = safeString(value);
  return UUID_PATTERN.test(projectId) ? projectId : '[invalid]';
}

function remoteUuid(value: unknown, label: string): string {
  const id = boundedId(value, label);
  if (!UUID_PATTERN.test(id)) throw new Error(`${label} must be a UUID`);
  return id.toLowerCase();
}

function remoteField(value: unknown, label: string, maxLength: number, multiline = false, allowEmpty = false): string {
  const text = safeString(value);
  const controlPattern = multiline ? /[\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f]/u : /[\u0000-\u001f\u007f\u0085\u2028\u2029]/u;
  if ((!allowEmpty && !text) || text.length > maxLength || controlPattern.test(text)) {
    throw new Error(`${label} must be bounded text`);
  }
  return text;
}

function validateRemoteIssue(value: unknown): MulticaIssue {
  if (!value || typeof value !== 'object') throw new Error('Multica issue must be an object');
  const raw = value as Partial<MulticaIssue>;
  const id = remoteUuid(raw.id, 'issue.id');
  const identifier = remoteField(raw.identifier, 'issue.identifier', 100);
  if (!IDENTIFIER_PATTERN.test(identifier)) throw new Error('issue.identifier must be a safe identifier');
  const title = remoteField(raw.title, 'issue.title', 500);
  const description = remoteField(raw.description, 'issue.description', 500_000, true, true);
  const status = remoteField(raw.status, 'issue.status', 32);
  remoteStatusToLocal(status);
  const priority = remoteField(raw.priority, 'issue.priority', 16);
  if (!['none', 'urgent', 'high', 'medium', 'low'].includes(priority)) {
    throw new Error(`unsupported Multica issue priority: ${priority}`);
  }
  const assigneeId = raw.assignee_id == null ? null : remoteUuid(raw.assignee_id, 'issue.assignee_id');
  const projectId = remoteUuid(raw.project_id, 'issue.project_id');
  if (!Number.isSafeInteger(raw.revision) || (raw.revision as number) < 1) {
    throw new Error('issue.revision must be a positive integer');
  }
  const updatedAt = remoteField(raw.updated_at, 'issue.updated_at', 80);
  if (Number.isNaN(Date.parse(updatedAt))) throw new Error('issue.updated_at must be a date');
  return {
    ...raw,
    id,
    identifier,
    title,
    description,
    status,
    priority,
    assignee_id: assigneeId,
    project_id: projectId,
    revision: raw.revision as number,
    updated_at: updatedAt,
  } as MulticaIssue;
}

function remoteStatusToLocal(status: string): { state: string; blockedBy: string[] } {
  switch (status) {
    case 'backlog':
      return { state: 'backlog', blockedBy: [] };
    case 'todo':
      return { state: 'todo', blockedBy: [] };
    case 'in_progress':
    case 'in_review':
      return { state: 'in-progress', blockedBy: [] };
    case 'blocked':
      return { state: 'in-progress', blockedBy: ['external/multica/status'] };
    case 'done':
      return { state: 'done', blockedBy: [] };
    case 'cancelled':
      return { state: 'canceled', blockedBy: [] };
    default:
      throw new Error(`unsupported Multica issue status: ${status}`);
  }
}

function localStateToRemote(raw: Frontmatter): string {
  const state = workState(raw);
  if (state === 'in-progress' && safeString(raw[MC_STATUS]) === 'blocked' && blockedByRefs(raw).includes('external/multica/status')) {
    return 'blocked';
  }
  if (state === 'in-progress' && safeString(raw[MC_STATUS]) === 'in_review') {
    return 'in_review';
  }
  switch (state) {
    case 'backlog':
      return 'backlog';
    case 'todo':
      return 'todo';
    case 'in-progress':
      return 'in_progress';
    case 'done':
      return 'done';
    case 'canceled':
      return 'cancelled';
    default:
      throw new Error(`unsupported local Work-OS state: ${state}`);
  }
}

function localPriorityToRemote(raw: Frontmatter): string {
  switch (workPriority(raw) ?? 0) {
    case 1:
      return 'urgent';
    case 2:
      return 'high';
    case 3:
      return 'medium';
    case 4:
      return 'low';
    default:
      return 'none';
  }
}

function localAssignee(raw: Frontmatter): string | null {
  const assignee = safeString(raw.assignee);
  return assignee.startsWith('multica:') ? assignee.slice('multica:'.length) || null : assignee || null;
}

function localFingerprint(note: WorkNote): string {
  const raw = note.raw;
  const value = {
    body: note.body.replace(/\r\n/g, '\n').trim(),
    state: localStateToRemote(raw),
    priority: localPriorityToRemote(raw),
    assignee: localAssignee(raw),
  };
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}


function remoteFingerprint(issue: MulticaIssue): string {
  const value = {
    body: `${issue.title}\n\n${issue.description}`.replace(/\r\n/g, '\n').trim(),
    state: issue.status,
    priority: issue.priority,
    assignee: issue.assignee_id,
  };
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

function hasSyncBaseline(note: WorkNote): boolean {
  const fingerprint = safeString(note.raw[MC_FINGERPRINT]);
  const revision = Number(note.raw[MC_REVISION]);
  return /^sha256:[0-9a-f]{64}$/iu.test(fingerprint) && Number.isSafeInteger(revision) && revision >= 1;
}
function issueSlug(issue: MulticaIssue): string {
  return issue.identifier.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || issue.id.slice(0, 12).toLowerCase();
}

function extraForIssue(issue: MulticaIssue, current: Frontmatter = {}): Frontmatter {
  const extra: Frontmatter = {};
  for (const [key, value] of Object.entries(current)) {
    if (MANAGED_ISSUE_FIELDS.has(key) || [MC_ID, MC_IDENTIFIER, MC_PROJECT_ID, MC_REVISION, MC_FINGERPRINT, MC_STATUS, MC_ASSIGNEE_ID].includes(key)) {
      continue;
    }
    extra[key] = value;
  }
  extra[MC_ID] = issue.id;
  extra[MC_IDENTIFIER] = issue.identifier;
  extra[MC_PROJECT_ID] = issue.project_id;
  extra[MC_REVISION] = String(issue.revision);
  extra[MC_FINGERPRINT] = remoteFingerprint(issue);
  extra[MC_STATUS] = issue.status;
  if (issue.assignee_id) extra[MC_ASSIGNEE_ID] = issue.assignee_id;
  return extra;
}

function issueFields(project: string, issue: MulticaIssue, current: Frontmatter = {}): { fields: IssueFields; body: string } {
  const mapped = remoteStatusToLocal(issue.status);
  const blockedBy = Array.from(new Set([
    ...blockedByRefs(current).filter((ref) => ref !== 'external/multica/status'),
    ...mapped.blockedBy,
  ]));
  const body = [issue.title.trim(), issue.description.trim()].filter(Boolean).join('\n\n');
  return {
    fields: {
      slug: issueSlug(issue),
      project,
      state: mapped.state,
      review: typeof current.review === 'string' && current.review.trim() ? current.review : 'reviewed',
      priority: ({ none: 0, urgent: 1, high: 2, medium: 3, low: 4 } as Record<string, number>)[issue.priority] ?? 0,
      description: issue.title.replace(/\r?\n/g, ' ').trim().slice(0, 200),
      blockedBy,
      assignee: issue.assignee_id ? `multica:${issue.assignee_id}` : '',
      lastVerified: issue.updated_at.slice(0, 10),
      status: typeof current.status === 'string' && current.status.trim() ? current.status : 'active',
      extra: extraForIssue(issue, current),
    },
    body: body || issue.title,
  };
}
function issueNotes(vaultPath: string, project: string, store?: VaultStore): WorkNote[] {
  const prefix = `project/${project}/issue/`;
  const notes = store ? scanWorkNotesFromStore(store) : scanWorkNotes(vaultPath);
  return currentAuthoritativeHeads(notes).filter(
    (note) => isAuthoritative(note.raw) && note.entity?.startsWith(prefix),
  );
}

function mappedIssueId(note: WorkNote): string {
  return safeString(note.raw[MC_ID]).toLowerCase();
}
function duplicateMcIds(notes: WorkNote[]): Set<string> {
  const counts = new Map<string, number>();
  for (const note of notes) {
    const id = mappedIssueId(note);
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id));
}

function noteByMcId(notes: WorkNote[]): Map<string, WorkNote> {
  return new Map(notes.map((note) => [mappedIssueId(note), note]).filter(([id]) => Boolean(id)) as Array<[string, WorkNote]>);
}

function notePath(project: string, slug: string): string {
  return `01-Projects/${project}/issues/${slug}.md`;
}
function syncReceiptPath(project: string): string {
  return `01-Projects/${project}/sync-receipts/multica-last.json`;
}
function receiptError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/must be a UUID|must be a bounded identifier/u.test(message)) return 'remote payload validation failed';
  if (/returned invalid JSON/u.test(message)) return 'multica CLI returned invalid JSON';
  if (/failed \(rc=/u.test(message)) return 'multica CLI command failed';
  if (/not found in selected project/u.test(message)) return 'requested issue not found';
  return 'multica synchronization failed';
}

function persistSyncReceipt(vaultPath: string, receipt: MulticaSyncReceipt, store?: VaultStore): string {
  const path = syncReceiptPath(receipt.project);
  writeVaultBytes(vaultPath, path, `${JSON.stringify(receipt, null, 2)}\n`, store);
  return path;
}


function writeIssue(vaultPath: string, path: string, fields: IssueFields, body: string, store?: VaultStore): void {
  writeVaultBytes(vaultPath, path, renderIssueNote(fields, body), store);
}


export class MulticaCliSync {
  private readonly command: MulticaCommandPort;
  private readonly executable: string;
  private readonly cwd: string;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly store?: VaultStore;

  constructor(options: { cwd: string; executable?: string; timeoutMs?: number; maxBufferBytes?: number; command?: MulticaCommandPort; store?: VaultStore }) {
    this.command = options.command ?? new NodeMulticaCommandPort();
    this.executable = options.executable ?? defaultMulticaPath();
    this.cwd = options.cwd;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    this.store = options.store;
  }

  private async run(args: string[]): Promise<ExecFileResult> {
    return this.command.run({
      file: this.executable,
      args,
      cwd: this.cwd,
      env: { ...process.env, MULTICA_HTTP_TIMEOUT: '60s' },
      timeoutMs: this.timeoutMs,
      maxBufferBytes: this.maxBufferBytes,
    });
  }

  async listIssues(projectId: string): Promise<MulticaIssue[]> {
    const expectedProjectId = remoteUuid(projectId, 'multicaProjectId');
    const all: MulticaIssue[] = [];
    for (let offset = 0; ; offset += ISSUE_PAGE_SIZE) {
      const data = parseJson<MulticaIssueList>(await this.run([
        'issue', 'list', '--project', expectedProjectId, '--limit', String(ISSUE_PAGE_SIZE), '--offset', String(offset), '--output', 'json', '--full-id',
      ]), 'multica issue list');
      const page = data.issues.map((issue) => validateRemoteIssue(issue));
      if (page.some((issue) => issue.project_id !== expectedProjectId)) {
        throw new Error('multica issue list returned an issue from another project');
      }
      all.push(...page);

      if (!data.has_more || page.length === 0) return all;
    }
  }
  async sync(vaultPath: string, project: string, multicaProjectId: string, direction: MulticaSyncDirection, writeBoard: (project: string, store?: VaultStore) => string | null, options: MulticaSyncOptions = {}): Promise<MulticaSyncResult> {
    const startedAt = new Date().toISOString();
    const issueIdentifier = receiptIssueIdentifier(options.issueIdentifier);
    const receiptMulticaProjectId = receiptProjectId(multicaProjectId);
    try {
      const result = await this.syncOnce(vaultPath, project, multicaProjectId, direction, writeBoard, options);
      const { receiptPath: _syncReceiptPath, ...receiptResult } = result;
      const receipt: MulticaSyncReceipt = {
        provider: 'multica',
        schemaVersion: 1,
        ...(issueIdentifier ? { issueIdentifier } : {}),
        project,
        multicaProjectId: receiptMulticaProjectId,
        direction,
        startedAt,
        completedAt: new Date().toISOString(),
        outcome: 'success',
        result: receiptResult,
      };
      const receiptPath = persistSyncReceipt(vaultPath, receipt, this.store);
      return { ...result, receiptPath };
    } catch (error) {
      const receipt: MulticaSyncReceipt = {
        provider: 'multica',
        schemaVersion: 1,
        ...(issueIdentifier ? { issueIdentifier } : {}),
        project,
        multicaProjectId: receiptMulticaProjectId,
        direction,
        startedAt,
        completedAt: new Date().toISOString(),
        outcome: 'error',
        error: receiptError(error),
      };
      try {
        persistSyncReceipt(vaultPath, receipt, this.store);
      } catch {
        // Preserve the original sync failure when receipt persistence also fails.
      }
      throw error;
    }
  }

  async updateIssue(issue: MulticaIssue, note: WorkNote): Promise<MulticaIssue> {
    const raw = note.raw;
    const lines = note.body.trim().split('\n');
    const titleIndex = lines.findIndex((line) => line.trim());
    const title = titleIndex >= 0 ? lines[titleIndex].trim() : safeString(raw.description);
    const description = lines.slice(titleIndex + 1).join('\n').trim();
    const tempRoot = join(tmpdir(), `llmwiki-multica-${randomUUID()}`);
    mkdirSync(tempRoot, { recursive: true });
    const descriptionPath = join(tempRoot, 'description.md');
    writeFileSync(descriptionPath, description, 'utf8');
    try {
      const args = [
        'issue', 'update', issue.id,
        '--title', title,
        '--description-file', descriptionPath,
        '--allow-external-file',
        '--priority', localPriorityToRemote(raw),
        '--status', localStateToRemote(raw),
        '--no-start',
        '--output', 'json',
      ];
      const assignee = localAssignee(raw);
      if (assignee) args.push('--assignee-id', assignee);
      return validateRemoteIssue(parseJson<MulticaIssue>(await this.run(args), 'multica issue update'));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  private async syncOnce(vaultPath: string, project: string, multicaProjectId: string, direction: MulticaSyncDirection, writeBoard: (project: string, store?: VaultStore) => string | null, options: MulticaSyncOptions): Promise<MulticaSyncResult> {
    if (direction === 'pull' && options.issueIdentifier) {
      throw new Error('issueIdentifier is supported only for push or bidirectional synchronization');
    }
    const allIssues = await this.listIssues(remoteUuid(multicaProjectId, 'multicaProjectId'));
    const requestedIdentifier = options.issueIdentifier ? remoteIssueIdentifier(options.issueIdentifier) : undefined;
    const issues = requestedIdentifier
      ? allIssues.filter((issue) => issue.identifier.toLowerCase() === requestedIdentifier.toLowerCase())
      : allIssues;
    if (requestedIdentifier && issues.length !== 1) {
      throw new Error(`Multica issue not found in selected project: ${requestedIdentifier}`);
    }
    const notes = issueNotes(vaultPath, project, this.store);
    const byId = noteByMcId(notes);
    const duplicateIds = duplicateMcIds(notes);
    const result: MulticaSyncResult = {
      direction,
      project,
      multicaProjectId,
      pulled: 0,
      pushed: 0,
      created: 0,
      updated: 0,
      conflicts: [],
      orphans: [],
      boardPath: null,
      receiptPath: syncReceiptPath(project),
    };
    for (const duplicateId of duplicateIds) {
      for (const note of notes.filter((candidate) => mappedIssueId(candidate) === duplicateId)) {
        result.conflicts.push({ path: note.note_id, issueId: duplicateId, reason: 'duplicate local notes share the same mc-id' });
      }
    }

    if (direction === 'pull' || direction === 'bidirectional') {
      for (const issue of issues) {
        if (duplicateIds.has(issue.id)) continue;
        const existing = byId.get(issue.id);
        if (!existing) {
          const fieldsAndBody = issueFields(project, issue);
          const path = notePath(project, fieldsAndBody.fields.slug);
          const pathExists = this.store ? this.store.exists(path) : existsSync(join(vaultPath, path));
          if (pathExists) {
            result.conflicts.push({ path, issueId: issue.id, reason: 'derived slug already exists without the same mc-id' });
            continue;
          }
          writeIssue(vaultPath, path, fieldsAndBody.fields, fieldsAndBody.body, this.store);
          result.created += 1;
          result.pulled += 1;
          continue;
        }
        if (!hasSyncBaseline(existing)) {
          result.conflicts.push({ path: existing.note_id, issueId: issue.id, reason: 'missing or invalid Multica sync baseline' });
          continue;
        }
        const localChanged = safeString(existing.raw[MC_FINGERPRINT]) !== localFingerprint(existing);
        const remoteChanged = Number(existing.raw[MC_REVISION]) !== issue.revision;
        if (localChanged && remoteChanged) {
          result.conflicts.push({ path: existing.note_id, issueId: issue.id, reason: 'local and Multica revisions both changed' });
          continue;
        }
        if (direction === 'bidirectional' && localChanged) continue;
        const fieldsAndBody = issueFields(project, issue, existing.raw);
        writeIssue(vaultPath, existing.note_id, fieldsAndBody.fields, fieldsAndBody.body, this.store);
        result.updated += 1;
        result.pulled += 1;
      }
      for (const note of notes) {
        const id = mappedIssueId(note);
        if (id && !allIssues.some((issue) => issue.id === id)) {
          result.orphans.push({ path: note.note_id, issueId: id, reason: 'mapped Multica issue is not in the selected project' });
        }
      }
    }

    if (direction === 'push' || direction === 'bidirectional') {
      const latestNotes = issueNotes(vaultPath, project, this.store);
      const latestById = noteByMcId(latestNotes);
      for (const issue of issues) {
        if (duplicateIds.has(issue.id)) continue;
        const note = latestById.get(issue.id);
        if (!note) continue;
        if (!hasSyncBaseline(note)) {
          result.conflicts.push({ path: note.note_id, issueId: issue.id, reason: 'missing or invalid Multica sync baseline' });
          continue;
        }
        const localChanged = safeString(note.raw[MC_FINGERPRINT]) !== localFingerprint(note);
        const remoteChanged = Number(note.raw[MC_REVISION]) !== issue.revision;
        if (!localChanged) continue;
        if (remoteChanged) {
          result.conflicts.push({ path: note.note_id, issueId: issue.id, reason: 'local and Multica revisions both changed' });
          continue;
        }
        if (!localAssignee(note.raw) && safeString(note.raw[MC_ASSIGNEE_ID])) {
          result.conflicts.push({ path: note.note_id, issueId: issue.id, reason: 'local assignee removal requires explicit Multica support' });
          continue;
        }
        const updated = await this.updateIssue(issue, note);
        const fieldsAndBody = issueFields(project, updated, note.raw);
        writeIssue(vaultPath, note.note_id, fieldsAndBody.fields, fieldsAndBody.body, this.store);
        result.pushed += 1;
      }
    }

    result.conflicts = Array.from(
      new Map(result.conflicts.map((item) => [`${item.path}:${item.issueId}`, item])).values(),
    );
    result.boardPath = writeBoard(project, this.store);
    return result;
  }

}
export function multicaMetadataKeys(): string[] {
  return [MC_ID, MC_IDENTIFIER, MC_PROJECT_ID, MC_REVISION, MC_FINGERPRINT, MC_STATUS, MC_ASSIGNEE_ID];
}
