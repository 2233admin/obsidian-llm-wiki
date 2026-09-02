import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { makeProjectOps, ensureProjectBoard } from './project.js';
import { MulticaCliSync, type MulticaCommandPort, type MulticaIssue } from './multica-sync.js';
import type { ExecFileRequest, ExecFileResult } from '../contributions/gh-cli.js';
import type { VaultPathOptions, VaultStore, VaultWriteOptions } from '../vault/store.js';

const PROJECT_ID = '8f7b4dd2-710a-4be9-8faf-db9345c5e9c4';

function issue(overrides: Partial<MulticaIssue> = {}): MulticaIssue {
  return {
    id: '01a00000-0000-7000-8000-000000000001',
    identifier: 'CERE-1',
    title: 'First remote issue',
    description: 'Remote description.',
    status: 'todo',
    priority: 'high',
    assignee_id: null,
    assignee_type: null,
    due_date: null,
    start_date: null,
    revision: 1,
    updated_at: '2026-09-02T00:00:00Z',
    project_id: PROJECT_ID,
    ...overrides,
  };
}

class FakeMulticaCommand implements MulticaCommandPort {
  issues: MulticaIssue[];
  updates: ExecFileRequest[] = [];

  constructor(issues: MulticaIssue[]) {
    this.issues = issues;
  }

  async run(request: ExecFileRequest): Promise<ExecFileResult> {
    if (request.args[0] === 'issue' && request.args[1] === 'list') {
      const offset = Number(request.args[request.args.indexOf('--offset') + 1]);
      const page = this.issues.slice(offset, offset + 100);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ issues: page, total: this.issues.length, has_more: offset + page.length < this.issues.length }),
        stderr: '',
      };
    }
    if (request.args[0] === 'issue' && request.args[1] === 'update') {
      this.updates.push(request);
      const id = request.args[2];
      const existing = this.issues.find((item) => item.id === id);
      assert.ok(existing);
      const updated = { ...existing, revision: existing.revision + 1, updated_at: '2026-09-02T00:01:00Z' };
      this.issues = this.issues.map((item) => item.id === id ? updated : item);
      return { exitCode: 0, stdout: JSON.stringify(updated), stderr: '' };
    }
    throw new Error(`unexpected Multica command: ${request.args.join(' ')}`);
  }
}
class MemoryVaultStore implements VaultStore {
  readonly rootPath = '/virtual/vault';
  private readonly files = new Map<string, string>();

  normalizePath(path: string, options: VaultPathOptions = {}): string {
    const normalized = path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (options.allowRoot && !normalized) return '';
    if (!normalized || normalized.split('/').some((segment) => segment === '..' || segment === '.')) {
      throw new Error('invalid path');
    }
    return normalized;
  }

  resolvePath(path: string, options?: VaultPathOptions): string {
    const normalized = this.normalizePath(path, options);
    return normalized ? `${this.rootPath}/${normalized}` : this.rootPath;
  }

  exists(path: string): boolean {
    return this.files.has(this.normalizePath(path));
  }

  isFile(path: string): boolean {
    return this.exists(path);
  }

  readBytes(path: string): Buffer | null {
    const value = this.readText(path);
    return value === null ? null : Buffer.from(value, 'utf8');
  }

  readText(path: string): string | null {
    return this.files.get(this.normalizePath(path)) ?? null;
  }

  readTextRequired(path: string): string {
    const value = this.readText(path);
    if (value === null) throw new Error(`missing: ${path}`);
    return value;
  }

  ensureDirectory(_path: string): void {}

  writeText(path: string, content: string, _options?: VaultWriteOptions): void {
    this.files.set(this.normalizePath(path), content);
  }

  appendText(path: string, content: string, _options?: VaultWriteOptions): void {
    this.writeText(path, `${this.readText(path) ?? ''}${content}`);
  }

  remove(path: string, _options?: VaultWriteOptions): void {
    this.files.delete(this.normalizePath(path));
  }

  withLock<T>(_path: string, fn: () => T): T {
    return fn();
  }

  listFiles(prefix = ''): string[] {
    const normalized = prefix ? this.normalizePath(prefix) : '';
    const start = normalized ? `${normalized}/` : '';
    return [...this.files.keys()].filter((path) => !start || path.startsWith(start)).sort();
  }
}

function projectRoot(): string {
  return join(tmpdir(), `llmwiki-multica-sync-${randomUUID()}`);
}
async function init(root: string, store?: VaultStore): Promise<void> {
  const op = makeProjectOps(root, { store }).find((item) => item.name === 'project.init');
  assert.ok(op);
  await op.handler({} as never, { project: 'k-atana' });
}

describe('Multica Work-OS synchronization', () => {
  test('uses VaultStore for note discovery and board writes', async () => {
    const root = projectRoot();
    const store = new MemoryVaultStore();
    const command = new FakeMulticaCommand([issue()]);
    try {
      await init(root, store);
      const sync = new MulticaCliSync({ cwd: root, command, store });
      const result = await sync.sync(
        root,
        'k-atana',
        PROJECT_ID,
        'pull',
        (project, projectStore) => ensureProjectBoard(root, project, 'en', projectStore),
      );
      assert.equal(result.created, 1);
      assert.match(store.readText('01-Projects/k-atana/issues/cere-1.md') ?? '', /mc-id:/);
      assert.match(store.readText('01-Projects/k-atana/board.md') ?? '', /kanban-plugin: board/);
      assert.equal(existsSync(root), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('pulls the full Multica project and writes an Obsidian Kanban board', async () => {
    const root = projectRoot();
    const command = new FakeMulticaCommand([
      issue(),
      issue({
        id: '01a00000-0000-7000-8000-000000000002',
        identifier: 'CERE-2',
        title: 'Blocked remote issue',
        description: '',
        status: 'blocked',
      }),
    ]);
    try {
      await init(root);
      const result = await new MulticaCliSync({ cwd: root, command }).sync(
        root,
        'k-atana',
        PROJECT_ID,
        'pull',
        (project) => ensureProjectBoard(root, project, 'en'),
      );
      assert.equal(result.created, 2);
      assert.equal(result.pulled, 2);
      assert.equal(result.pushed, 0);
      assert.equal(result.conflicts.length, 0);
      assert.equal(result.boardPath, '01-Projects/k-atana/board.md');
      assert.equal(result.receiptPath, '01-Projects/k-atana/sync-receipts/multica-last.json');
      const receipt = JSON.parse(readFileSync(join(root, result.receiptPath), 'utf8')) as {
        outcome: string;
        result: { pulled: number; created: number };
      };
      assert.equal(receipt.outcome, 'success');
      assert.equal(receipt.result.pulled, 2);
      assert.equal(receipt.result.created, 2);
      const first = readFileSync(join(root, '01-Projects/k-atana/issues/cere-1.md'), 'utf8');
      assert.match(first, /mc-id: 01a00000-0000-7000-8000-000000000001/);
      const board = readFileSync(join(root, result.boardPath!), 'utf8');
      assert.match(board, /kanban-plugin: board/);
      assert.match(board, /First remote issue/);
      assert.match(board, /Blocked remote issue/);
      assert.equal(existsSync(join(root, '01-Projects/k-atana/issues/cere-2.md')), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('preserves local lifecycle metadata and dependency edges on pull', async () => {
    const root = projectRoot();
    const command = new FakeMulticaCommand([issue()]);
    try {
      await init(root);
      const sync = new MulticaCliSync({ cwd: root, command });
      await sync.sync(root, 'k-atana', PROJECT_ID, 'pull', (project) => ensureProjectBoard(root, project, 'en'));
      const path = join(root, '01-Projects/k-atana/issues/cere-1.md');
      const local = readFileSync(path, 'utf8')
        .replace('review: reviewed', 'review: draft')
        .replace('status: active', 'status: frozen')
        .replace('blocked-by: []', 'blocked-by: ["project/k-atana/issue/dependency"]');
      writeFileSync(path, local, 'utf8');
      await sync.sync(root, 'k-atana', PROJECT_ID, 'pull', (project) => ensureProjectBoard(root, project, 'en'));
      const preserved = readFileSync(path, 'utf8');
      assert.match(preserved, /review: draft/);
      assert.match(preserved, /status: frozen/);
      assert.match(preserved, /project\/k-atana\/issue\/dependency/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('bidirectional sync pushes a local edit without clobbering it during pull', async () => {
    const root = projectRoot();
    const remote = issue();
    const command = new FakeMulticaCommand([remote]);
    try {
      await init(root);
      const sync = new MulticaCliSync({ cwd: root, command });
      await sync.sync(root, 'k-atana', PROJECT_ID, 'pull', (project) => ensureProjectBoard(root, project, 'en'));
      const path = join(root, '01-Projects/k-atana/issues/cere-1.md');
      writeFileSync(path, `${readFileSync(path, 'utf8')}\nLocal edit.\n`, 'utf8');
      const result = await sync.sync(root, 'k-atana', PROJECT_ID, 'bidirectional', (project) => ensureProjectBoard(root, project, 'en'));
      assert.equal(result.pushed, 1);
      assert.equal(result.conflicts.length, 0);
      assert.equal(command.updates.length, 1);
      assert.match(readFileSync(path, 'utf8'), /mc-revision: 2/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('preserves in-review status on an untouched bidirectional roundtrip', async () => {
    const root = projectRoot();
    const command = new FakeMulticaCommand([issue({ status: 'in_review' })]);
    try {
      await init(root);
      const sync = new MulticaCliSync({ cwd: root, command });
      await sync.sync(root, 'k-atana', PROJECT_ID, 'pull', (project) => ensureProjectBoard(root, project, 'en'));
      const result = await sync.sync(root, 'k-atana', PROJECT_ID, 'bidirectional', (project) => ensureProjectBoard(root, project, 'en'));
      assert.equal(result.pushed, 0);
      assert.equal(result.conflicts.length, 0);
      assert.equal(command.updates.length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('constrains a targeted push to the requested MC issue', async () => {
    const root = projectRoot();
    const command = new FakeMulticaCommand([
      issue(),
      issue({ id: '01a00000-0000-7000-8000-000000000002', identifier: 'CERE-2' }),
    ]);
    try {
      await init(root);
      const sync = new MulticaCliSync({ cwd: root, command });
      await sync.sync(root, 'k-atana', PROJECT_ID, 'pull', (project) => ensureProjectBoard(root, project, 'en'));
      const path = join(root, '01-Projects/k-atana/issues/cere-1.md');
      writeFileSync(path, `${readFileSync(path, 'utf8')}\nLocal edit.\n`, 'utf8');
      const result = await sync.sync(
        root,
        'k-atana',
        PROJECT_ID,
        'push',
        (project) => ensureProjectBoard(root, project, 'en'),
        { issueIdentifier: 'CERE-1' },
      );
      assert.equal(result.pushed, 1);
      assert.equal(command.updates.length, 1);
      assert.equal(command.issues.find((item) => item.identifier === 'CERE-2')?.revision, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('local workflow state overrides imported blocked status on push', async () => {
    const root = projectRoot();
    const command = new FakeMulticaCommand([issue({ status: 'blocked' })]);
    try {
      await init(root);
      const sync = new MulticaCliSync({ cwd: root, command });
      await sync.sync(root, 'k-atana', PROJECT_ID, 'pull', (project) => ensureProjectBoard(root, project, 'en'));
      const path = join(root, '01-Projects/k-atana/issues/cere-1.md');
      writeFileSync(path, readFileSync(path, 'utf8').replace('state: in-progress', 'state: todo'), 'utf8');
      const result = await sync.sync(root, 'k-atana', PROJECT_ID, 'push', (project) => ensureProjectBoard(root, project, 'en'));
      assert.equal(result.pushed, 1);
      const args = command.updates[0]?.args ?? [];
      const statusIndex = args.indexOf('--status');
      assert.deepEqual(args.slice(statusIndex + 1, statusIndex + 2), ['todo']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('blocks a bidirectional overwrite when both sides changed', async () => {
    const root = projectRoot();
    const remote = issue();
    const command = new FakeMulticaCommand([remote]);
    try {
      await init(root);
      const sync = new MulticaCliSync({ cwd: root, command });
      await sync.sync(root, 'k-atana', PROJECT_ID, 'pull', (project) => ensureProjectBoard(root, project, 'en'));
      const path = join(root, '01-Projects/k-atana/issues/cere-1.md');
      writeFileSync(path, `${readFileSync(path, 'utf8')}\nLocal edit.\n`, 'utf8');
      command.issues = [{ ...remote, revision: 2, updated_at: '2026-09-02T00:02:00Z' }];
      const result = await sync.sync(root, 'k-atana', PROJECT_ID, 'bidirectional', (project) => ensureProjectBoard(root, project, 'en'));
      assert.equal(result.pushed, 0);
      assert.equal(result.conflicts.length, 1);
      assert.equal(command.updates.length, 0);
      assert.match(readFileSync(path, 'utf8'), /Local edit/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test('rejects malformed remote identity before any pull write', async () => {
    const root = projectRoot();
    const command = new FakeMulticaCommand([issue({ id: '../../../../outside' })]);
    try {
      await assert.rejects(
        new MulticaCliSync({ cwd: root, command }).listIssues(PROJECT_ID),
        /issue\.id must be a UUID/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('requires a complete baseline before bidirectional push', async () => {
    const root = projectRoot();
    const remote = issue();
    const command = new FakeMulticaCommand([remote]);
    try {
      await init(root);
      const sync = new MulticaCliSync({ cwd: root, command });
      await sync.sync(root, 'k-atana', PROJECT_ID, 'pull', (project) => ensureProjectBoard(root, project, 'en'));
      const path = join(root, '01-Projects/k-atana/issues/cere-1.md');
      const incomplete = readFileSync(path, 'utf8').replace(/^mc-fingerprint:.*\n/m, '');
      writeFileSync(path, `${incomplete}\nLocal edit.\n`, 'utf8');
      const result = await sync.sync(root, 'k-atana', PROJECT_ID, 'bidirectional', (project) => ensureProjectBoard(root, project, 'en'));
      assert.equal(result.pushed, 0);
      assert.equal(result.conflicts.length, 1);
      assert.equal(command.updates.length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('persists an error receipt when the Multica response is invalid', async () => {
    const root = projectRoot();
    const command = new FakeMulticaCommand([issue({ id: '../../../../outside' })]);
    try {
      await assert.rejects(
        new MulticaCliSync({ cwd: root, command }).sync(
          root,
          'k-atana',
          PROJECT_ID,
          'pull',
          (project) => ensureProjectBoard(root, project, 'en'),
        ),
        /issue\.id must be a UUID/,
      );
      const receipt = JSON.parse(readFileSync(join(root, '01-Projects/k-atana/sync-receipts/multica-last.json'), 'utf8')) as {
        outcome: string;
        error: string;
      };
      assert.equal(receipt.outcome, 'error');
      assert.equal(receipt.error, 'remote payload validation failed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
