#!/usr/bin/env bun

import assert from 'node:assert/strict';
import { execFileSync, spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AdapterRegistry as AdapterRegistryType } from '../mcp-server/src/adapters/registry.ts';
import type {
  createDefaultRecoveryRuntime as createDefaultRecoveryRuntimeType,
  makeProjectHubOps as makeProjectHubOpsType,
} from '../mcp-server/src/project/project-hub.ts';
import type { createRecoveryPlanningService as createRecoveryPlanningServiceType } from '../mcp-server/src/project-hub/recovery-planning-service.ts';
import type { makeProjectOps as makeProjectOpsType } from '../mcp-server/src/project/project.ts';
import type { makeWorkflowOps as makeWorkflowOpsType } from '../mcp-server/src/workflow/workflow.ts';
import type { fingerprintRecoveryValue as fingerprintRecoveryValueType } from '../mcp-server/src/project-hub/contract-support.ts';
import type { Operation, OperationContext } from '../mcp-server/src/core/types.ts';
import { ensureLocalPackageLink } from './ensure-local-package-link.mjs';

const MCP_SERVER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../mcp-server');
const REPOSITORY_ROOT = dirname(MCP_SERVER_DIR);
const PACKAGE_ROOT = resolve(MCP_SERVER_DIR, '../packages');
const SHARED_PACKAGE_BUILDS = [
  {
    entrypoint: resolve(PACKAGE_ROOT, 'agent-wiki-contracts/dist/src/index.js'),
    output: resolve(PACKAGE_ROOT, 'agent-wiki-contracts/dist'),
    config: resolve(PACKAGE_ROOT, 'agent-wiki-contracts/tsconfig.build.json'),
  },
  {
    entrypoint: resolve(PACKAGE_ROOT, 'settings-platform/dist/src/index.js'),
    output: resolve(PACKAGE_ROOT, 'settings-platform/dist'),
    config: resolve(PACKAGE_ROOT, 'settings-platform/tsconfig.build.json'),
  },
  {
    entrypoint: resolve(PACKAGE_ROOT, 'agent-domain/dist/src/index.js'),
    output: resolve(PACKAGE_ROOT, 'agent-domain/dist'),
    config: resolve(PACKAGE_ROOT, 'agent-domain/tsconfig.build.json'),
  },
  {
    entrypoint: resolve(PACKAGE_ROOT, 'visual-workspace/dist/src/index.js'),
    output: resolve(PACKAGE_ROOT, 'visual-workspace/dist'),
    config: resolve(PACKAGE_ROOT, 'visual-workspace/tsconfig.build.json'),
  },
  {
    entrypoint: resolve(PACKAGE_ROOT, 'problem-intake/dist/src/index.js'),
    output: resolve(PACKAGE_ROOT, 'problem-intake/dist'),
    config: resolve(PACKAGE_ROOT, 'problem-intake/tsconfig.build.json'),
  },
] as const;

const SHARED_BUILD_IDENTITY_FILE = '.fleet-build-identity';

function sharedPackageSourceDigest(): string {
  const sourceManifest = SHARED_PACKAGE_BUILDS.flatMap(({ config }, packageIndex) => {
    const packageRoot = dirname(config);
    const metadata = ['package.json', 'tsconfig.json', 'tsconfig.build.json'].map((path) => ({
      packageIndex,
      path,
      digest: sha256(readFileSync(join(packageRoot, path))),
    }));
    const source = walkEntries(join(packageRoot, 'src'))
      .filter(({ directory }) => !directory)
      .map(({ path }) => ({
        packageIndex,
        path: `src/${path}`,
        digest: sha256(readFileSync(join(packageRoot, 'src', path))),
      }));
    return [...metadata, ...source];
  });
  return sha256(JSON.stringify(sourceManifest));
}
const VISUAL_WORKSPACE_CONTRACT_LINK = resolve(
  PACKAGE_ROOT,
  'visual-workspace/node_modules/@obsidian-llm-wiki/agent-wiki-contracts',
);

function ensureVisualWorkspaceContractLink(): void {
  ensureLocalPackageLink(
    resolve(PACKAGE_ROOT, 'visual-workspace'),
    '@obsidian-llm-wiki',
    'agent-wiki-contracts',
    resolve(PACKAGE_ROOT, 'agent-wiki-contracts'),
  );
}

function assertSharedPackageOutputsSafe(): void {
  const repositoryStats = lstatSync(REPOSITORY_ROOT);
  assert(!repositoryStats.isSymbolicLink(), `Fleet verifier refuses symlinked repository root: ${REPOSITORY_ROOT}`);
  for (const { output } of SHARED_PACKAGE_BUILDS) {
    const outputPath = resolve(output);
    const relativeOutput = relative(REPOSITORY_ROOT, outputPath);
    assert(
      relativeOutput !== '..'
      && !relativeOutput.startsWith(`..${sep}`)
      && !isAbsolute(relativeOutput),
      `Fleet verifier shared package output escaped the repository: ${outputPath}`,
    );

    let currentPath = REPOSITORY_ROOT;
    for (const segment of relativeOutput.split(sep)) {
      if (!segment) continue;
      currentPath = join(currentPath, segment);
      let stats: Stats;
      try {
        stats = lstatSync(currentPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw error;
      }
      assert(!stats.isSymbolicLink(), `Fleet verifier refuses symlinked shared package output path: ${currentPath}`);
      if (currentPath === outputPath) {
        assert(stats.isDirectory(), `Fleet verifier shared package output is not a directory: ${currentPath}`);
      }
    }
  }
}

export function ensureSharedPackageBuild(): void {
  assertSharedPackageOutputsSafe();
  ensureVisualWorkspaceContractLink();
  const identity = sharedPackageSourceDigest();
  if (SHARED_PACKAGE_BUILDS.every(({ entrypoint, output }) =>
    existsSync(entrypoint)
    && existsSync(join(output, SHARED_BUILD_IDENTITY_FILE))
    && readFileSync(join(output, SHARED_BUILD_IDENTITY_FILE), 'utf8').trim() === identity)) {
    return;
  }

  const tsc = resolve(MCP_SERVER_DIR, 'node_modules/typescript/bin/tsc');
  assert(existsSync(tsc), `Fleet verifier requires MCP build dependencies; missing ${tsc}`);
  const typeRoots = resolve(MCP_SERVER_DIR, 'node_modules/@types');
  for (const { output, config } of SHARED_PACKAGE_BUILDS) {
    rmSync(output, { recursive: true, force: true });
    execFileSync(process.execPath, [tsc, '-p', config, '--typeRoots', typeRoots], {
      cwd: MCP_SERVER_DIR,
      stdio: 'inherit',
    });
  }
  assert(
    SHARED_PACKAGE_BUILDS.every(({ entrypoint }) => existsSync(entrypoint)),
    'Fleet verifier platform prerequisite did not produce every required shared package entrypoint',
  );
  for (const { output } of SHARED_PACKAGE_BUILDS) {
    writeFileSync(join(output, SHARED_BUILD_IDENTITY_FILE), `${identity}\n`);
  }
}

interface FleetDependencies {
  AdapterRegistry: typeof AdapterRegistryType;
  createDefaultRecoveryRuntime: typeof createDefaultRecoveryRuntimeType;
  makeProjectHubOps: typeof makeProjectHubOpsType;
  createRecoveryPlanningService: typeof createRecoveryPlanningServiceType;
  makeProjectOps: typeof makeProjectOpsType;
  makeWorkflowOps: typeof makeWorkflowOpsType;
  fingerprintRecoveryValue: typeof fingerprintRecoveryValueType;
}

let loadedFleetDependencies: FleetDependencies | undefined;

function productDependencies(): FleetDependencies {
  assert.ok(loadedFleetDependencies, 'Fleet verifier product dependencies were not initialized');
  return loadedFleetDependencies;
}

async function loadFleetDependencies(): Promise<void> {
  const [
    { AdapterRegistry },
    { createDefaultRecoveryRuntime, makeProjectHubOps },
    { createRecoveryPlanningService },
    { makeProjectOps },
    { makeWorkflowOps },
    { fingerprintRecoveryValue },
  ] = await Promise.all([
    import('../mcp-server/src/adapters/registry.ts'),
    import('../mcp-server/src/project/project-hub.ts'),
    import('../mcp-server/src/project-hub/recovery-planning-service.ts'),
    import('../mcp-server/src/project/project.ts'),
    import('../mcp-server/src/workflow/workflow.ts'),
    import('../mcp-server/src/project-hub/contract-support.ts'),
  ]);
  loadedFleetDependencies = {
    AdapterRegistry,
    createDefaultRecoveryRuntime,
    makeProjectHubOps,
    createRecoveryPlanningService,
    makeProjectOps,
    makeWorkflowOps,
    fingerprintRecoveryValue,
  };
}

type Phase = 'prepare' | 'remote' | 'verify' | 'all';

interface ExternalRef {
  kind: 'orca-task' | 'orca-terminal';
  target: string;
}

interface FleetRun {
  label: string;
  leaseDevice: 'local';
  executionDevice: '5090';
  agentId: string;
  workItemId: string;
}

interface FleetFixtureBase {
  project: { slug: string; projectId: string; lifecycle: string };
  externalRefs: ExternalRef[];
  run: FleetRun;
  deviceLocal: { leaseStore: '.vault-mind/_leases.json' };
  conflictProbe: {
    agentId: string;
    projectId: string;
    workRunId: string;
    workItemId: string;
    transitionToken: string;
  };
}

function viewSubmission(projectId: string, workItemId: string, workRunId: string) {
  const material = { schemaVersion: 'work-run-output/v1' as const, projectId, workItemId, workRunId, outputClass: 'view' as const, payload: { artifactId: 'artifact/fleet-result' }, citations: ['fixture:fleet-workflow'], provenance: ['test:fleet-workflow'], producedAt: '2026-08-28T00:00:00.000Z' };
  return { schemaVersion: 'work-run-output-submission/v1' as const, result: 'output' as const, output: { ...material, fingerprint: productDependencies().fingerprintRecoveryValue(material) }, quarantine: null };
}

interface FleetFixtureV1 extends FleetFixtureBase {
  schemaVersion: 1;
}

interface ArtifactProjection {
  artifact_id: string;
  kind: string;
  content_hash: string;
  output_class: 'view' | 'work-state-transition' | 'knowledge-claim' | 'external-side-effect';
  provenance?: string[];
  producer_identity?: string;
  source_work_run_id?: string;
  context_envelope_fingerprint?: string;
  input_references?: string[];
  review_state?: string;
}

interface GovernedAssignment {
  agent_profile_id: string;
  agent_profile_revision: number;
  project_agent_binding_id: string;
  project_agent_binding_revision: number;
  assignment_plan_id: string;
  assignment_plan_version: number;
  assignment_plan_fingerprint: string;
  context_envelope_fingerprint: string;
  device_snapshot: {
    snapshotId: string;
    deviceId: string;
    revision: number;
    fingerprint: string;
    capturedAt: string;
    expiresAt: string;
  };
  parent_work_run_id: string;
  child_work_run_ids: string[];
  capability_grant_summary: Record<string, unknown>;
  artifact_projections: ArtifactProjection[];
  expected_output: Record<string, unknown>;
}

interface FleetFixtureV2 extends FleetFixtureBase {
  schemaVersion: 2;
  parent: {
    agentId: string;
    workItemId: string;
    workRunId: string;
    transitionToken: string;
  };
  governedAssignment: GovernedAssignment;
  childArtifact: Omit<ArtifactProjection,
    'producer_identity' | 'source_work_run_id' | 'context_envelope_fingerprint' | 'input_references'>;
}

type FleetFixture = FleetFixtureV1 | FleetFixtureV2;

interface AcceptanceMarker {
  schemaVersion: 1 | 2;
  correlationId: string;
  commit: string;
  fixtureDigest: string;
  projectId: string;
  workItemId: string;
  workRunId: string;
  agentId: string;
  joinToken: string;
  checkpointToken: string;
  leaveToken: string;
  externalRefs: ExternalRef[];
  parentWorkRunId?: string;
  childWorkRunId?: string;
  governedAssignment?: GovernedAssignment;
}

interface RemoteEvidence {
  schemaVersion: 2;
  correlationId: string;
  projectId: string;
  parentWorkRunId: string;
  childWorkRunId: string;
  sharedBytesSha256: string;
}

interface LocalProof {
  schemaVersion: 1 | 2;
  correlationId: string;
  leaseBytesSha256: string;
  lease: WorkDriverLease;
  handoffToken: string;
}

function isGovernedFixture(fixture: FleetFixture): fixture is FleetFixtureV2 {
  return fixture.schemaVersion === 2;
}

function assertPortableFixture(value: unknown, label: string): void {
  const permittedTokenFields = new Set([
    'transition_token', 'joinToken', 'checkpointToken', 'leaveToken',
    'handoff_token_hash', 'handoff_expires_at',
  ]);
  const visit = (current: unknown, path: string): void => {
    if (typeof current === 'string') {
      assert.equal(/(?:[a-zA-Z]:[\\/]|\\\\|file:\/\/|\/(?:Users|home|private|tmp|var\/tmp)\/)/.test(current), false,
        `${label} contains a machine-local path at ${path}`);
      assert.equal(/^(?:Bearer\s+|sk-[A-Za-z0-9_-]{16,}|(?:lease|handoff|grant)[_-]?token[:=])/i.test(current), false,
        `${label} contains secret or authority material at ${path}`);
      return;
    }
    if (Array.isArray(current)) {
      current.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    if (!current || typeof current !== 'object') return;
    for (const [key, nested] of Object.entries(current as Record<string, unknown>)) {
      const forbidden = /(?:^|_)(?:secret|credential|api_?key|workspace|path|process|handle|header|environment|env|token)(?:_|$)/i.test(key);
      assert.equal(forbidden && !permittedTokenFields.has(key), false,
        `${label} contains forbidden field ${path}.${key}`);
      visit(nested, `${path}.${key}`);
    }
  };
  visit(value, '$');
}

export function assertPortableBaseHead(baseHead: unknown, label: string): void {
  assert.equal(typeof baseHead, 'string', `${label} base_head must be a portable string`);
  const value = baseHead as string;
  assert.ok(value.length > 0 && value.length <= 1024,
    `${label} base_head length ${value.length} is outside the portable range`);
  assert.equal(/(?:^[a-zA-Z]:[\\/]|^[\\/][\\/]|^file:\/\/|\/(?:Users|home|private|tmp|var\/tmp)\/)/.test(value), false,
    `${label} base_head must not start with a drive, UNC, file URL, or machine-local prefix: ${value}`);
  assert.equal(value.includes('\\'), false,
    `${label} base_head must use portable forward slashes: ${value}`);
  assert.equal(isAbsolute(value), false,
    `${label} base_head must not be an absolute path: ${value}`);
  assert.match(value, /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*\.md$/,
    `${label} base_head must be a relative note-id-shaped value: ${value}`);
}

function assertArtifactProjection(value: ArtifactProjection, label: string): void {
  assert.match(value.artifact_id, /^artifact\/[a-z0-9][a-z0-9-]*$/, `${label} has invalid artifact identity`);
  assert.match(value.kind, /^[a-z][a-z0-9-]*$/, `${label} has invalid kind`);
  assert.match(value.content_hash, /^[a-f0-9]{64}$/, `${label} has invalid content hash`);
  assert.match(value.output_class, /^(view|work-state-transition|knowledge-claim|external-side-effect)$/,
    `${label} has invalid output class`);
}

function assertGovernedFixture(fixture: FleetFixtureV2): void {
  const assignment = fixture.governedAssignment;
  assert.match(fixture.parent.agentId, /^[a-z0-9][a-z0-9-]*$/, 'invalid parent agent identity');
  assert.match(fixture.parent.workRunId, /^work-run\/[a-z0-9][a-z0-9-]*$/, 'invalid parent Work Run identity');
  assert.match(fixture.parent.workItemId, /^project\/[a-z0-9][a-z0-9-]*\/issue\/[a-z0-9][a-z0-9-]*$/,
    'invalid parent Work Item identity');
  assert.equal(fixture.parent.workItemId.startsWith(`${fixture.project.projectId}/issue/`), true,
    'parent Work Item must belong to the fixture Project');
  assert.notEqual(fixture.parent.workItemId, fixture.run.workItemId, 'parent and child Work Items must differ');
  assert.match(fixture.parent.transitionToken, /^[a-z0-9][a-z0-9:._-]*$/, 'invalid parent transition token');
  assert.match(assignment.agent_profile_id,
    /^(?:agent\/[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?|agent-profile\/[a-z0-9][a-z0-9-]*)$/,
    'invalid Agent Profile identity');
  assert.ok(Number.isSafeInteger(assignment.agent_profile_revision) && assignment.agent_profile_revision > 0,
    'invalid Agent Profile revision');
  assert.match(assignment.project_agent_binding_id,
    /^(?:binding\/[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?\/[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?|project-agent-binding\/[a-z0-9][a-z0-9-]*)$/,
    'invalid Project Agent Binding identity');
  assert.ok(Number.isSafeInteger(assignment.project_agent_binding_revision)
    && assignment.project_agent_binding_revision > 0, 'invalid Project Agent Binding revision');
  assert.match(assignment.assignment_plan_id, /^assignment-plan\/[a-z0-9][a-z0-9-]*$/,
    'invalid Assignment Plan identity');
  assert.ok(Number.isSafeInteger(assignment.assignment_plan_version) && assignment.assignment_plan_version > 0,
    'invalid Assignment Plan version');
  assert.match(assignment.assignment_plan_fingerprint, /^(?:sha256:)?[a-f0-9]{64}$/, 'invalid Assignment Plan fingerprint');
  assert.match(assignment.context_envelope_fingerprint, /^(?:sha256:)?[a-f0-9]{64}$/, 'invalid Context Envelope fingerprint');
  assert.match(assignment.device_snapshot.snapshotId,
    /^device-snapshot\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, 'invalid Device Snapshot identity');
  assert.match(assignment.device_snapshot.deviceId, /^device\/[a-z0-9][a-z0-9-]*$/, 'invalid Device identity');
  assert.ok(Number.isSafeInteger(assignment.device_snapshot.revision) && assignment.device_snapshot.revision > 0,
    'invalid Device Snapshot revision');
  assert.match(assignment.device_snapshot.fingerprint, /^(?:sha256:)?[a-f0-9]{64}$/,
    'invalid Device Snapshot fingerprint');
  assert.equal(assignment.parent_work_run_id, fixture.parent.workRunId, 'governed parent Work Run mismatch');
  assert.deepEqual(assignment.child_work_run_ids, [], 'delegated child must start with no nested children');
  assert.ok(Array.isArray(assignment.artifact_projections) && assignment.artifact_projections.length > 0,
    'governed assignment requires input Artifact Projections');
  assignment.artifact_projections.forEach((artifact, index) => assertArtifactProjection(artifact, `input artifact ${index}`));
  assertArtifactProjection(fixture.childArtifact, 'child output artifact');
  assert.notEqual(
    assignment.artifact_projections.some((artifact) => artifact.artifact_id === fixture.childArtifact.artifact_id),
    true,
    'child output artifact must be distinct from input artifacts',
  );
  assertPortableFixture(assignment, 'governed assignment');
  assertPortableFixture(fixture.childArtifact, 'child output artifact');
}

interface CliOptions {
  phase: Phase;
  fixturePath: string;
  vaultPath?: string;
  remoteVaultPath?: string;
  deviceStatePath?: string;
  handoffTokenFile?: string;
  testedCommit?: string;
  requireClean: boolean;
  keep: boolean;
  json: boolean;
}

interface Check {
  id: string;
  name: string;
  ok: boolean;
  detail?: string;
}

interface AcceptanceReport {
  harnessSchemaVersion: 2;
  ok: boolean;
  phase: Phase;
  fixture: string;
  vault: string;
  deviceState: string;
  commit: string;
  fixtureDigest: string;
  correlationId: string;
  externalRefs: ExternalRef[];
  checks: Check[];
}

interface WorkDriverLease {
  agent_id: string;
  project_id: string;
  work_item_id: string;
  work_run_id: string;
  base_head: string;
  acquired_at: number;
  expires_at: number;
}

interface RawWorkDriverLease extends WorkDriverLease {
  handoff_token: string;
}

type ByteManifest = Record<string, string>;

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const DEFAULT_FIXTURE = resolve(SCRIPT_DIR, '../tests/fixtures/fleet-workflow.v2.json');
const LEGACY_FIXTURE = resolve(SCRIPT_DIR, '../tests/fixtures/fleet-workflow.v1.json');
const KB_META = resolve(SCRIPT_DIR, '../compiler/kb_meta.py');
const COMPILER_DIR = dirname(KB_META);
const LOCAL_PROOF_FILE = 'fleet-local-proof.json';
const MARKER_FILE = '.llmwiki-fleet-acceptance.json';
const REMOTE_EVIDENCE_FILE = '.llmwiki-fleet-remote-evidence.json';
const GOVERNED_ASSIGNMENT_FILE = 'fleet-governed-assignment.json';
const HANDOFF_TOKEN_ENV = 'LLMWIKI_FLEET_HANDOFF_TOKEN';

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    phase: 'all',
    fixturePath: DEFAULT_FIXTURE,
    requireClean: false,
    keep: false,
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]!;
    if (value === '--phase') options.phase = argv[++index] as Phase;
    else if (value === '--fixture') options.fixturePath = resolve(argv[++index]!);
    else if (value === '--vault') options.vaultPath = resolve(argv[++index]!);
    else if (value === '--remote-vault') options.remoteVaultPath = resolve(argv[++index]!);
    else if (value === '--device-state') options.deviceStatePath = resolve(argv[++index]!);
    else if (value === '--handoff-token-file') options.handoffTokenFile = resolve(argv[++index]!);
    else if (value === '--tested-commit') options.testedCommit = argv[++index]!;
    else if (value === '--require-clean') options.requireClean = true;
    else if (value === '--keep') options.keep = true;
    else if (value === '--json') options.json = true;
    else if (value === '--help' || value === '-h') {
      process.stdout.write([
        'Usage: bun scripts/verify_fleet_workflow.ts [options]',
        '',
        '  --phase prepare|remote|verify|all',
        '  --vault PATH          Local/shared acceptance vault (temporary by default)',
        '  --remote-vault PATH   5090 copy used by --phase all (temporary by default)',
        '  --device-state PATH   Machine-local proof directory (outside the shared vault)',
        '  --handoff-token-file PATH  Gitignored/out-of-repo token file for remote phase',
        '  --tested-commit SHA   Explicit product commit when HEAD also carries vault artifacts',
        '  --require-clean       Reject tracked or untracked worktree changes before acceptance',
        '  --fixture PATH        Fleet fixture JSON',
        '  --keep                Keep automatically-created temporary directories',
        '  --json                Emit a JSON report',
        '',
      ].join('\n'));
      process.exit(0);
    } else throw new Error(`Unknown argument: ${value}`);
  }
  if (!['prepare', 'remote', 'verify', 'all'].includes(options.phase)) throw new Error(`Invalid phase: ${options.phase}`);
  if (options.phase !== 'all' && options.remoteVaultPath) throw new Error('--remote-vault is valid only with --phase all');
  if (options.phase !== 'remote' && options.handoffTokenFile) {
    throw new Error('--handoff-token-file is valid only with --phase remote');
  }
  if (options.phase === 'verify' && !options.deviceStatePath) {
    throw new Error('--phase verify requires the machine-local --device-state from prepare');
  }
  return options;
}

function readFixture(path: string): FleetFixture {
  const fixture = JSON.parse(readFileSync(path, 'utf-8')) as FleetFixture;
  assert.ok(fixture.schemaVersion === 1 || fixture.schemaVersion === 2, 'unsupported fixture schemaVersion');
  assert.match(fixture.project.slug, /^[a-z0-9][a-z0-9-]*$/, 'invalid project slug');
  assert.equal(fixture.project.projectId, `project/${fixture.project.slug}`, 'Project identity mismatch');
  assert.match(fixture.project.lifecycle, /^[a-z][a-z-]*$/, 'invalid Project lifecycle');
  assert.equal(fixture.run.leaseDevice, 'local', 'the Work Driver lease must originate locally');
  assert.equal(fixture.run.executionDevice, '5090', 'the leased Work Run must execute on 5090');
  assert.match(fixture.run.agentId, /^[a-z0-9][a-z0-9-]*$/, 'invalid agent identity');
  assert.equal(
    fixture.run.workItemId,
    `${fixture.project.projectId}/issue/${fixture.run.workItemId.split('/').at(-1)}`,
    'Work Item must belong to the fixture Project',
  );
  assert.match(fixture.run.workItemId, /^project\/[a-z0-9][a-z0-9-]*\/issue\/[a-z0-9][a-z0-9-]*$/, 'invalid Work Item');
  assert.equal(fixture.deviceLocal.leaseStore, '.vault-mind/_leases.json', 'unsupported lease store path');
  assert.match(fixture.conflictProbe.agentId, /^[a-z0-9][a-z0-9-]*$/, 'invalid conflict agent');
  assert.match(fixture.conflictProbe.projectId, /^project\/[a-z0-9][a-z0-9-]*$/, 'invalid conflict Project');
  assert.match(fixture.conflictProbe.workRunId, /^work-run\/[a-z0-9][a-z0-9-]*$/, 'invalid conflict Work Run');
  assert.match(fixture.conflictProbe.workItemId, /^project\/[a-z0-9][a-z0-9-]*\/issue\/[a-z0-9][a-z0-9-]*$/, 'invalid conflict Work Item');
  assert.match(fixture.conflictProbe.transitionToken, /^[a-z0-9][a-z0-9:._-]*$/, 'invalid conflict token');
  assert.notEqual(fixture.conflictProbe.agentId, fixture.run.agentId, 'conflict agent must differ');
  assert.notEqual(fixture.conflictProbe.projectId, fixture.project.projectId, 'conflict Project must differ');
  assert.notEqual(fixture.conflictProbe.workItemId, fixture.run.workItemId, 'conflict Work Item must differ');
  assert.equal(fixture.externalRefs.length, 2, 'fixture must contain the real Orca task and terminal refs');
  for (const externalRef of fixture.externalRefs) {
    assert.match(externalRef.kind, /^orca-(task|terminal)$/);
    assert.match(externalRef.target, externalRef.kind === 'orca-task' ? /^task_[a-z0-9-]+$/ : /^term_[a-z0-9-]+$/);
  }
  assert.equal(new Set(fixture.externalRefs.map((ref) => ref.kind)).size, 2, 'Orca refs must include task and terminal');
  if (isGovernedFixture(fixture)) assertGovernedFixture(fixture);
  return fixture;
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function currentCommit(): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf-8' }).trim();
}

function assertCleanWorktree(): void {
  const status = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
  });
  if (status.trim()) {
    throw new Error('--require-clean rejected a dirty worktree; exact-SHA acceptance must run from a clean checkout');
  }
}

function resolvedCommit(value: string): string {
  return execFileSync('git', ['rev-parse', '--verify', `${value}^{commit}`], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
  }).trim();
}

export function assertArtifactOnlyCommitRange(
  markerCommit: string,
  head: string,
  testedCommit: string | undefined,
  relativeVault: string,
  changedPaths: string[],
): void {
  if (head === markerCommit) return;
  assert.ok(testedCommit, 'descendant HEAD requires --tested-commit');
  assert.equal(testedCommit, markerCommit, '--tested-commit does not match the marker');
  const vaultIsArtifact = relativeVault !== '' && relativeVault !== '..' && !relativeVault.startsWith('../');
  assert.equal(
    vaultIsArtifact,
    true,
    'descendant HEAD requires an in-repository acceptance vault containing the only changed artifacts',
  );
  const unrelated = changedPaths.filter((path) => path !== relativeVault && !path.startsWith(`${relativeVault}/`));
  assert.deepEqual(unrelated, [], `artifact branch changed product files: ${unrelated.join(', ')}`);
}

function assertCommitCompatibility(markerCommit: string, vault: string, testedCommit?: string): void {
  assert.match(markerCommit, /^[0-9a-f]{40}$/i, 'invalid marker commit');
  const head = currentCommit();
  const resolvedTestedCommit = testedCommit ? resolvedCommit(testedCommit) : undefined;
  if (resolvedTestedCommit) {
    assert.equal(resolvedTestedCommit, markerCommit, '--tested-commit does not match the marker');
  }
  const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', markerCommit, head], {
    cwd: REPO_ROOT,
    windowsHide: true,
  });
  assert.equal(ancestor.status, 0, 'marker commit is not an ancestor of the current HEAD');
  const relativeVault = relative(REPO_ROOT, resolve(vault)).replaceAll('\\', '/');
  const changed = execFileSync('git', ['diff', '--name-only', `${markerCommit}..${head}`], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
  }).split(/\r?\n/).filter(Boolean).map((path) => path.replaceAll('\\', '/'));
  assertArtifactOnlyCommitRange(markerCommit, head, resolvedTestedCommit, relativeVault, changed);
}

function safePath(root: string, relativePath: string): string {
  assert.equal(isAbsolute(relativePath), false, `vault-relative path required: ${relativePath}`);
  const normalizedRoot = resolve(root);
  const target = resolve(normalizedRoot, relativePath);
  assert.ok(target === normalizedRoot || target.startsWith(`${normalizedRoot}${sep}`), `path escapes root: ${relativePath}`);
  return target;
}

function lstatIfPresent(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function assertNoSymlinkPath(path: string, label: string): void {
  let cursor = resolve(path);
  while (true) {
    const stat = lstatIfPresent(cursor);
    assert.equal(stat?.isSymbolicLink() ?? false, false, `refusing symlinked ${label}: ${cursor}`);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

function isInside(parent: string, child: string): boolean {
  const parentRoot = resolve(parent);
  const childRoot = resolve(child);
  return childRoot === parentRoot || childRoot.startsWith(`${parentRoot}${sep}`);
}

function assertLocalSecretPath(path: string, label: string): void {
  if (!isInside(REPO_ROOT, path)) return;
  const repoPath = relative(REPO_ROOT, resolve(path)).replaceAll('\\', '/');
  const tracked = spawnSync('git', ['ls-files', '--error-unmatch', '--', repoPath], {
    cwd: REPO_ROOT,
    windowsHide: true,
  });
  assert.notEqual(tracked.status, 0, `${label} must not be tracked by Git`);
  const ignored = spawnSync('git', ['check-ignore', '--quiet', '--', repoPath], {
    cwd: REPO_ROOT,
    windowsHide: true,
  });
  assert.equal(ignored.status, 0, `${label} must be outside the repo or covered by .gitignore`);
}

function assertIndependentRoots(localVault: string, remoteVault: string, deviceState: string, phase: Phase): void {
  assertNoSymlinkPath(localVault, 'local vault root');
  assertNoSymlinkPath(deviceState, 'device-state root');
  assert.equal(
    isInside(localVault, deviceState) || isInside(deviceState, localVault),
    false,
    '--device-state and --vault must be independent roots',
  );
  if (phase === 'all') {
    assertNoSymlinkPath(remoteVault, 'remote vault root');
    assert.equal(
      isInside(localVault, remoteVault) || isInside(remoteVault, localVault),
      false,
      '--remote-vault and --vault must be independent roots',
    );
    assert.equal(
      isInside(remoteVault, deviceState) || isInside(deviceState, remoteVault),
      false,
      '--remote-vault and --device-state must be independent roots',
    );
  }
}

function assertNoSymlinkSegments(root: string, relativePath: string): void {
  assertNoSymlinkPath(safePath(root, relativePath), 'acceptance path');
}

function ensureDirectory(path: string, label: string): void {
  assertNoSymlinkPath(path, label);
  mkdirSync(path, { recursive: true });
  assertNoSymlinkPath(path, label);
}

function writeText(path: string, value: string, label: string): void {
  assertNoSymlinkPath(path, label);
  ensureDirectory(dirname(path), `${label} parent`);
  assertNoSymlinkPath(path, label);
  writeFileSync(path, value, 'utf-8');
}

function writeBytes(path: string, value: Buffer, label: string): void {
  assertNoSymlinkPath(path, label);
  ensureDirectory(dirname(path), `${label} parent`);
  assertNoSymlinkPath(path, label);
  writeFileSync(path, value);
}

function writeJson(path: string, value: unknown): void {
  writeText(path, `${JSON.stringify(value, null, 2)}\n`, 'protected acceptance output');
}

function writeSecretJson(path: string, value: unknown): void {
  assertNoSymlinkPath(path, 'protected machine-local output');
  ensureDirectory(dirname(path), 'protected machine-local output parent');
  assertNoSymlinkPath(path, 'protected machine-local output');
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
}

function acceptanceMarker(root: string): string {
  return safePath(root, MARKER_FILE);
}

function localProof(deviceState: string): string {
  return safePath(deviceState, LOCAL_PROOF_FILE);
}

function governedAssignmentPath(deviceState: string): string {
  return safePath(deviceState, GOVERNED_ASSIGNMENT_FILE);
}

function remoteEvidencePath(vault: string): string {
  return safePath(vault, REMOTE_EVIDENCE_FILE);
}

function readLocalProof(deviceState: string): LocalProof {
  const path = localProof(deviceState);
  assert.ok(existsSync(path), `machine-local fleet proof not found: ${path}`);
  const proof = JSON.parse(readFileSync(path, 'utf-8')) as LocalProof;
  assert.ok(proof.schemaVersion === 1 || proof.schemaVersion === 2, 'unsupported local proof');
  assert.match(proof.correlationId, /^[0-9a-f-]{36}$/i, 'invalid local proof correlation');
  assert.ok(typeof proof.handoffToken === 'string' && proof.handoffToken.length >= 16 && proof.handoffToken.length <= 4096,
    'local proof contains no valid handoff token');
  return proof;
}

function tokenFromFile(path: string): string {
  assertLocalSecretPath(path, '--handoff-token-file');
  const content = readFileSync(path, 'utf-8').trim();
  if (content.startsWith('{')) {
    const value = JSON.parse(content) as { handoffToken?: unknown };
    return typeof value.handoffToken === 'string' ? value.handoffToken : '';
  }
  return content;
}

function resolveRemoteHandoffToken(options: CliOptions, deviceState: string): string {
  const candidates: string[] = [];
  if (options.handoffTokenFile) candidates.push(tokenFromFile(options.handoffTokenFile));
  const environmentToken = process.env[HANDOFF_TOKEN_ENV];
  if (environmentToken) candidates.push(environmentToken);
  if (options.deviceStatePath && existsSync(localProof(deviceState))) {
    candidates.push(readLocalProof(deviceState).handoffToken);
  }
  assert.ok(candidates.length > 0,
    `portable handoff token required via --handoff-token-file, ${HANDOFF_TOKEN_ENV}, or remote --device-state`);
  assert.ok(candidates.every((token) => token.length >= 16 && token.length <= 4096), 'invalid portable handoff token');
  assert.ok(candidates.every((token) => token === candidates[0]), 'conflicting portable handoff token sources');
  return candidates[0]!;
}

function sanitizedError(error: unknown, secret: string): Error {
  const raw = error instanceof Error ? error.message : String(error);
  return new Error(secret ? raw.replaceAll(secret, '<redacted-handoff-token>') : raw);
}

function leasePath(vault: string, fixture: FleetFixture): string {
  return safePath(vault, fixture.deviceLocal.leaseStore);
}

function issueSlug(fixture: FleetFixture): string {
  return fixture.run.workItemId.split('/').at(-1)!;
}

function runPath(root: string, projectSlug: string, workRunId: string): string {
  assert.match(workRunId, /^work-run\/[a-z0-9][a-z0-9-]*$/, 'invalid Work Run identity');
  return safePath(root, `01-Projects/${projectSlug}/runs/${workRunId.slice('work-run/'.length)}.json`);
}

function childArtifact(fixture: FleetFixtureV2, marker: AcceptanceMarker): ArtifactProjection {
  assert.equal(marker.workRunId, marker.childWorkRunId, 'legacy Work Run alias must identify the governed child');
  return {
    ...fixture.childArtifact,
    producer_identity: fixture.governedAssignment.agent_profile_id,
    source_work_run_id: marker.workRunId,
    context_envelope_fingerprint: fixture.governedAssignment.context_envelope_fingerprint,
    input_references: fixture.governedAssignment.artifact_projections.map((artifact) => artifact.artifact_id),
  };
}

function readMarker(
  vault: string,
  fixture: FleetFixture,
  digest: string,
  testedCommit?: string,
): AcceptanceMarker {
  const path = acceptanceMarker(vault);
  assert.ok(existsSync(path), `acceptance marker not found: ${path}`);
  const marker = JSON.parse(readFileSync(path, 'utf-8')) as AcceptanceMarker;
  const keys = [
    'agentId', 'checkpointToken', 'commit', 'correlationId', 'externalRefs', 'fixtureDigest',
    'joinToken', 'leaveToken', 'projectId', 'schemaVersion', 'workItemId', 'workRunId',
  ];
  if (isGovernedFixture(fixture)) keys.push('parentWorkRunId', 'childWorkRunId', 'governedAssignment');
  assert.deepEqual(Object.keys(marker).sort(), keys.sort(), 'marker contains an unknown or machine-local field');
  assert.equal(marker.schemaVersion, fixture.schemaVersion, 'marker schema does not match fixture');
  assert.match(marker.correlationId, /^[0-9a-f-]{36}$/i, 'invalid fleet correlation');
  assertCommitCompatibility(marker.commit, vault, testedCommit);
  assert.equal(marker.fixtureDigest, digest, 'fixture changed between fleet phases');
  assert.equal(marker.projectId, fixture.project.projectId, 'marker Project mismatch');
  assert.equal(marker.workItemId, fixture.run.workItemId, 'marker Work Item mismatch');
  assert.equal(marker.agentId, fixture.run.agentId, 'marker agent mismatch');
  assert.match(marker.workRunId, /^work-run\/[a-z0-9][a-z0-9-]*$/, 'invalid marker Work Run');
  assert.notEqual(marker.workRunId, fixture.conflictProbe.workRunId, 'conflict Work Run must differ');
  assert.deepEqual(marker.externalRefs, fixture.externalRefs, 'external refs changed between phases');
  if (isGovernedFixture(fixture)) {
    assert.equal(marker.parentWorkRunId, fixture.parent.workRunId, 'marker parent Work Run mismatch');
    assert.equal(marker.childWorkRunId, marker.workRunId, 'marker child Work Run mismatch');
    assert.deepEqual(marker.governedAssignment, fixture.governedAssignment, 'portable governed assignment changed');
    assertPortableFixture(marker, 'portable handoff marker');
  }
  for (const token of [marker.joinToken, marker.checkpointToken, marker.leaveToken]) {
    assert.ok(token.startsWith(`fleet:${marker.correlationId}:`), 'transition token is not correlated');
  }
  return marker;
}

function operationHarness(vault: string, actor = 'fleet-acceptance'): { call(name: string, params?: Record<string, unknown>): Promise<unknown> } {
  assert.match(actor, /^[A-Za-z0-9][A-Za-z0-9._-]*$/u, 'invalid authenticated actor identity');
  const {
    AdapterRegistry,
    createDefaultRecoveryRuntime,
    createRecoveryPlanningService,
    makeProjectHubOps,
    makeProjectOps,
    makeWorkflowOps,
  } = productDependencies();
  const registry = new AdapterRegistry();
  const recoveryRuntime = createDefaultRecoveryRuntime({ vaultPath: vault, registry, capabilityFact: { capability: 'workflow.recovery.plan', state: 'available' } });
  const recoveryPlanningService = createRecoveryPlanningService(recoveryRuntime.dependencies);
  const workflowOptions = {
    recoveryRuntime,
    recoveryPlanningService,
    recoveryApplyCapability: async () => ({ capability: 'workflow.recovery.apply' as const, state: 'available' as const }),
  };
  const operations = [...makeProjectOps(vault), ...makeWorkflowOps(vault, workflowOptions), ...makeProjectHubOps(registry, undefined, workflowOptions)];
  assert.ok(operations.some((operation) => operation.name === 'workflow.recovery.apply'), 'Fleet verifier must register Workflow Recovery apply');
  const byName = new Map(operations.map((operation) => [operation.name, operation]));
  const context: OperationContext = {
    vault: { async execute() { return {}; } },
    adapters: registry,
    config: {
      vault_path: vault,
      collaboration: { actor, role: 'agent' },
    },
    logger: { info() {}, warn() {}, error() {} },
    dryRun: false,
  };
  return {
    async call(name, params = {}) {
      const operation = byName.get(name) as Operation | undefined;
      assert.ok(operation, `missing operation: ${name}`);
      return operation.handler(context, params);
    },
  };
}

function addExternalRefs(vault: string, fixture: FleetFixture): void {
  const path = safePath(vault, `Projects/${fixture.project.slug}.md`);
  assertNoSymlinkPath(path, 'Project registry');
  const content = readFileSync(path, 'utf-8');
  assert.equal(content.includes('external-projections:'), false, 'Project already owns external projections');
  const projections = fixture.externalRefs.map((ref) => JSON.stringify(`${ref.kind}:${ref.target}`)).join(', ');
  const updated = content.replace(/^last-verified:/m, `external-projections: [${projections}]\nlast-verified:`);
  assert.notEqual(updated, content, 'canonical Project registry has no last-verified field');
  writeText(path, updated, 'Project registry');
}

function isWindowsCommandWrapper(command: string): boolean {
  return process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command);
}

function quoteWindowsCommandArgument(value: string): string {
  // cmd.exe receives one command string for /c. Quote every token and escape
  // metacharacters so user-controlled paths cannot become shell syntax.
  return `"${value.replace(/(["^&|<>()%!])/g, '^$1')}"`;
}

export function runPythonCommand(
  command: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
): SpawnSyncReturns<string> {
  if (!isWindowsCommandWrapper(command)) {
    return spawnSync(command, [...args], options);
  }
  const commandLine = `"${[command, ...args].map(quoteWindowsCommandArgument).join(' ')}"`;
  return spawnSync(
    process.env.ComSpec ?? process.env.COMSPEC ?? 'cmd.exe',
    ['/d', '/s', '/c', commandLine],
    { ...options, windowsVerbatimArguments: true },
  );
}


function runPythonWorkNext(vault: string, deviceState: string, fixture: FleetFixture): Record<string, any> {
  const args = [KB_META, 'work', 'next', vault, '--claim', fixture.run.agentId, '--ttl', '86400', '--project', fixture.project.slug];
  if (isGovernedFixture(fixture)) {
    const assignmentPath = governedAssignmentPath(deviceState);
    writeJson(assignmentPath, fixture.governedAssignment);
    args.push('--governed-assignment', assignmentPath);
  }
  const fallbacks: Array<{ command: string; prefix: string[] }> = process.platform === 'win32'
    ? [{ command: 'py', prefix: ['-3'] }, { command: 'python', prefix: [] }]
    : [{ command: 'python3', prefix: [] }, { command: 'python', prefix: [] }];
  const configured = process.env.PYTHON
    ? [{ command: process.env.PYTHON, prefix: [] }]
    : [];
  const candidates = [...configured, ...fallbacks].filter((candidate, index, all) =>
    all.findIndex((other) => other.command === candidate.command && other.prefix.join('\0') === candidate.prefix.join('\0')) === index,
  );
  let lastError = '';
  for (const candidate of candidates) {
    const result = runPythonCommand(candidate.command, [...candidate.prefix, ...args], {
      cwd: COMPILER_DIR,
      encoding: 'utf-8',
      windowsHide: true,
    });
    if (result.error) {
      const code = (result.error as NodeJS.ErrnoException).code;
      lastError = `${candidate.command} unavailable${code ? ` (${String(code)})` : ''} while acquiring the fleet lease`;
      continue;
    }
    if (result.status !== 0) {
      lastError = `${candidate.command} exited ${String(result.status)} while acquiring the fleet lease`;
      continue;
    }
    return JSON.parse(result.stdout) as Record<string, any>;
  }
  throw new Error(lastError || 'Python 3 was not found');
}

function protectedPaths(vault: string, deviceState: string, fixture: FleetFixture): string[] {
  const paths = [
    acceptanceMarker(vault),
    localProof(deviceState),
    safePath(vault, `Projects/${fixture.project.slug}.md`),
    safePath(vault, `01-Projects/${fixture.project.slug}/_project.md`),
    safePath(vault, `01-Projects/${fixture.project.slug}/issues/${issueSlug(fixture)}.md`),
    leasePath(vault, fixture),
  ];
  if (isGovernedFixture(fixture)) paths.push(
    governedAssignmentPath(deviceState),
    remoteEvidencePath(vault),
    safePath(vault, `01-Projects/${fixture.project.slug}/issues/${fixture.parent.workItemId.split('/').at(-1)!}.md`),
    runPath(vault, fixture.project.slug, fixture.parent.workRunId),
  );
  return paths;
}

function seedParentRun(vault: string, fixture: FleetFixtureV2): void {
  writeJson(runPath(vault, fixture.project.slug, fixture.parent.workRunId), {
    schema_version: 2,
    project_id: fixture.project.projectId,
    work_item_id: fixture.parent.workItemId,
    work_run_id: fixture.parent.workRunId,
    agent_id: fixture.parent.agentId,
    state: 'running',
    output_class: 'view',
    approval_status: 'not-required',
    created_at: 0,
    updated_at: 0,
    provenance: [`work-item:${fixture.parent.workItemId}`],
    transitions: [{
      transition_token: fixture.parent.transitionToken,
      from: 'leased',
      to: 'running',
      recorded_at: 0,
    }],
    child_work_run_ids: [],
    artifact_projections: [],
  });
}

function attachChildToParent(vault: string, fixture: FleetFixtureV2, childWorkRunId: string): void {
  const path = runPath(vault, fixture.project.slug, fixture.parent.workRunId);
  const parent = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
  assert.deepEqual(parent.child_work_run_ids, [], 'parent already contains a child Work Run');
  parent.child_work_run_ids = [childWorkRunId];
  writeJson(path, parent);
}

async function prepareFixture(
  vault: string,
  deviceState: string,
  fixture: FleetFixture,
  digest: string,
  testedCommit?: string,
): Promise<AcceptanceMarker> {
  ensureDirectory(vault, 'local vault root');
  ensureDirectory(deviceState, 'device-state root');
  for (const relativePath of [
    MARKER_FILE,
    `Projects/${fixture.project.slug}.md`,
    `01-Projects/${fixture.project.slug}/_project.md`,
    `01-Projects/${fixture.project.slug}/issues/${issueSlug(fixture)}.md`,
    fixture.deviceLocal.leaseStore,
  ]) assertNoSymlinkSegments(vault, relativePath);
  assertNoSymlinkSegments(deviceState, LOCAL_PROOF_FILE);
  if (isGovernedFixture(fixture)) {
    assertNoSymlinkSegments(deviceState, GOVERNED_ASSIGNMENT_FILE);
    assertNoSymlinkSegments(vault, REMOTE_EVIDENCE_FILE);
    assertNoSymlinkSegments(vault, `01-Projects/${fixture.project.slug}/issues/${fixture.parent.workItemId.split('/').at(-1)!}.md`);
    assertNoSymlinkSegments(vault, `01-Projects/${fixture.project.slug}/runs/${fixture.parent.workRunId.split('/').at(-1)!}.json`);
  }
  const collision = protectedPaths(vault, deviceState, fixture).find((path) => lstatIfPresent(path));
  assert.equal(collision, undefined, `refusing to overwrite existing acceptance data: ${collision}`);

  const { call } = operationHarness(vault);
  await call('project.init', {
    project: fixture.project.slug,
    description: 'Disposable LLM Wiki fleet workflow acceptance Project',
  });
  addExternalRefs(vault, fixture);
  if (isGovernedFixture(fixture)) {
    const parentIssue = await call('project.issue.create', {
      project: fixture.project.projectId,
      title: 'Local parent fleet acceptance',
      slug: fixture.parent.workItemId.split('/').at(-1)!,
      summary: 'Parent Work Run delegating one governed child to 5090',
      state: 'in-progress',
      review: 'reviewed',
      priority: '2',
      assignee: fixture.parent.agentId,
    }) as { entity: string };
    assert.equal(parentIssue.entity, fixture.parent.workItemId, 'project.issue.create returned another parent Work Item');
    seedParentRun(vault, fixture);
  }
  const issue = await call('project.issue.create', {
    project: fixture.project.projectId,
    title: 'Cloud workflow fleet acceptance',
    slug: issueSlug(fixture),
    summary: 'One locally leased Work Run executed through a portable 5090 handoff',
    state: 'todo',
    review: 'reviewed',
    priority: '1',
    assignee: fixture.run.agentId,
  }) as { entity: string; path: string };
  assert.equal(issue.entity, fixture.run.workItemId, 'project.issue.create returned another Work Item');

  const driver = runPythonWorkNext(vault, deviceState, fixture);
  assert.equal(driver.status, 'selected', 'Work Driver did not select the acceptance Work Item');
  assert.equal(driver.selected?.entity, fixture.run.workItemId, 'Work Driver selected another Work Item');
  assert.equal(driver.lease?.outcome, 'ACQUIRED', 'Work Driver did not acquire the lease');
  const lease = driver.lease as RawWorkDriverLease & { outcome: string };
  assert.equal(lease.project_id, fixture.project.projectId);
  assert.equal(lease.work_item_id, fixture.run.workItemId);
  assert.equal(lease.agent_id, fixture.run.agentId);
  assert.match(lease.work_run_id, /^work-run\/[a-z0-9][a-z0-9-]*$/);
  assert.ok(typeof lease.handoff_token === 'string' && lease.handoff_token.length >= 16 && lease.handoff_token.length <= 4096,
    'Work Driver did not issue a valid portable handoff token');
  assert.ok(existsSync(runPath(vault, fixture.project.slug, lease.work_run_id)), 'Work Driver did not persist the Work Run');
  const durable = JSON.parse(readFileSync(runPath(vault, fixture.project.slug, lease.work_run_id), 'utf-8')) as Record<string, unknown>;
  if (isGovernedFixture(fixture)) {
    assert.equal(durable.schema_version, 2, 'governed Work Driver claim did not create schema v2');
    for (const [key, value] of Object.entries(fixture.governedAssignment)) {
      assert.deepEqual(durable[key], value, `governed assignment drifted at ${key}`);
    }
    attachChildToParent(vault, fixture, lease.work_run_id);
  } else {
    assert.equal(durable.schema_version, 1, 'legacy Fleet fixture must retain schema v1');
  }

  const leaseBytes = readFileSync(leasePath(vault, fixture));
  const correlationId = randomUUID();
  const marker: AcceptanceMarker = {
    schemaVersion: fixture.schemaVersion,
    correlationId,
    commit: testedCommit ? resolvedCommit(testedCommit) : currentCommit(),
    fixtureDigest: digest,
    projectId: fixture.project.projectId,
    workItemId: fixture.run.workItemId,
    workRunId: lease.work_run_id,
    agentId: fixture.run.agentId,
    joinToken: `fleet:${correlationId}:join`,
    checkpointToken: `fleet:${correlationId}:checkpoint`,
    leaveToken: `fleet:${correlationId}:leave`,
    externalRefs: fixture.externalRefs,
    ...(isGovernedFixture(fixture) ? {
      parentWorkRunId: fixture.parent.workRunId,
      childWorkRunId: lease.work_run_id,
      governedAssignment: fixture.governedAssignment,
    } : {}),
  };
  const proof: LocalProof = {
    schemaVersion: fixture.schemaVersion,
    correlationId,
    leaseBytesSha256: sha256(leaseBytes),
    lease: {
      agent_id: lease.agent_id,
      project_id: lease.project_id,
      work_item_id: lease.work_item_id,
      work_run_id: lease.work_run_id,
      base_head: lease.base_head,
      acquired_at: lease.acquired_at,
      expires_at: lease.expires_at,
    },
    handoffToken: lease.handoff_token,
  };
  writeSecretJson(localProof(deviceState), proof);
  writeJson(acceptanceMarker(vault), marker);
  assertSharedSecretFree(vault, lease.handoff_token);
  return marker;
}

function walkEntries(root: string, directory = root): Array<{ path: string; directory: boolean }> {
  if (!existsSync(directory)) return [];
  const out: Array<{ path: string; directory: boolean }> = [];
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    const relativePath = relative(root, path).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      out.push({ path: relativePath, directory: true }, ...walkEntries(root, path));
    } else if (entry.isFile()) out.push({ path: relativePath, directory: false });
  }
  return out;
}

function mutationManifest(vault: string): ByteManifest {
  const entries = walkEntries(vault).filter(({ path }) =>
    path === '.vault-mind'
    || path === '.vault-mind/_leases.json'
    || path.split('/').includes('runs')
    || path.split('/').includes('agents')
    || path.endsWith('.events.jsonl'),
  );
  return Object.fromEntries(entries.map(({ path, directory }) => [
    path,
    directory ? '<directory>' : sha256(readFileSync(safePath(vault, path))),
  ]));
}

function sharedTransportManifest(vault: string): ByteManifest {
  const entries = walkEntries(vault).filter(({ path, directory }) =>
    !directory
    && path !== '.vault-mind'
    && !path.startsWith('.vault-mind/'),
  );
  return Object.fromEntries(entries.map(({ path }) => [path, sha256(readFileSync(safePath(vault, path)))]));
}

function sharedByteManifest(vault: string): ByteManifest {
  const manifest = sharedTransportManifest(vault);
  delete manifest[REMOTE_EVIDENCE_FILE];
  return manifest;
}

function sharedBytesDigest(vault: string): string {
  return sha256(JSON.stringify(sharedByteManifest(vault)));
}

function governedJoinLocks(marker: AcceptanceMarker): Record<string, unknown> {
  const assignment = marker.governedAssignment;
  assert.ok(assignment, 'governed portable handoff is missing its assignment');
  return {
    agent_profile_id: assignment.agent_profile_id,
    agent_profile_revision: assignment.agent_profile_revision,
    project_agent_binding_id: assignment.project_agent_binding_id,
    project_agent_binding_revision: assignment.project_agent_binding_revision,
    assignment_plan_id: assignment.assignment_plan_id,
    assignment_plan_version: assignment.assignment_plan_version,
    assignment_plan_fingerprint: assignment.assignment_plan_fingerprint,
    context_envelope_fingerprint: assignment.context_envelope_fingerprint,
    device_snapshot: assignment.device_snapshot,
    parent_work_run_id: assignment.parent_work_run_id,
  };
}

function readDurableRun(vault: string, projectSlug: string, workRunId: string): Record<string, any> {
  return JSON.parse(readFileSync(runPath(vault, projectSlug, workRunId), 'utf-8')) as Record<string, any>;
}

function assertCompletedReplayAuthority(run: Record<string, unknown>, handoffToken: string): void {
  assert.match(String(run.handoff_token_hash ?? ''), /^[a-f0-9]{64}$/,
    'completed replay has no valid portable handoff authority hash');
  assert.equal(sha256(handoffToken), run.handoff_token_hash, 'completed replay handoff authority mismatch');
  const expiresAt = String(run.handoff_expires_at ?? '');
  assert.ok(Number.isFinite(Date.parse(expiresAt)) && Date.now() < Date.parse(expiresAt),
    'completed replay handoff authority is expired');
}

function projectChildArtifact(vault: string, fixture: FleetFixtureV2, marker: AcceptanceMarker): void {
  const projection = childArtifact(fixture, marker);
  const childPath = runPath(vault, fixture.project.slug, marker.workRunId);
  const parentPath = runPath(vault, fixture.project.slug, fixture.parent.workRunId);
  const child = readDurableRun(vault, fixture.project.slug, marker.workRunId);
  const parent = readDurableRun(vault, fixture.project.slug, fixture.parent.workRunId);
  const project = (run: Record<string, any>, label: string): void => {
    const artifacts = Array.isArray(run.artifact_projections) ? run.artifact_projections : [];
    const existing = artifacts.filter((artifact: Record<string, unknown>) => artifact.artifact_id === projection.artifact_id);
    assert.ok(existing.length <= 1, `${label} duplicated the child Artifact Projection`);
    if (existing.length === 1) assert.deepEqual(existing[0], projection, `${label} child Artifact Projection drifted`);
    else run.artifact_projections = [...artifacts, projection];
  };
  project(child, 'child Work Run');
  project(parent, 'parent Work Run');
  writeJson(childPath, child);
  writeJson(parentPath, parent);
}

function assertGovernedRunGraph(vault: string, fixture: FleetFixtureV2, marker: AcceptanceMarker): void {
  const assignment = fixture.governedAssignment;
  const projection = childArtifact(fixture, marker);
  const child = readDurableRun(vault, fixture.project.slug, marker.workRunId);
  const parent = readDurableRun(vault, fixture.project.slug, fixture.parent.workRunId);
  assert.equal(child.schema_version, 2, 'delegated child is not schema v2');
  assert.equal(child.project_id, fixture.project.projectId, 'child Project identity drifted');
  assert.equal(parent.project_id, child.project_id, 'parent and child do not share a Project');
  assert.equal(child.parent_work_run_id, fixture.parent.workRunId, 'child lost its parent Work Run identity');
  assert.deepEqual(parent.child_work_run_ids, [marker.workRunId], 'parent lost or duplicated its child identity');
  assert.equal(parent.state, 'running', 'child completion inferred a terminal parent state');
  for (const key of [
    'agent_profile_id', 'agent_profile_revision', 'project_agent_binding_id',
    'project_agent_binding_revision', 'assignment_plan_id', 'assignment_plan_version',
    'assignment_plan_fingerprint', 'context_envelope_fingerprint', 'device_snapshot',
    'parent_work_run_id', 'child_work_run_ids',
    'capability_grant_summary', 'expected_output',
  ] as const) assert.deepEqual(child[key], assignment[key], `governed child drifted at ${key}`);
  const childArtifacts = child.artifact_projections as ArtifactProjection[];
  assert.deepEqual(childArtifacts.slice(0, assignment.artifact_projections.length), assignment.artifact_projections,
    'child input Artifact Projections drifted');
  assert.deepEqual(
    childArtifacts.filter((artifact) => artifact.artifact_id === projection.artifact_id),
    [projection],
    'child output Artifact Projection is missing provenance or duplicated',
  );
  assert.deepEqual(
    (parent.artifact_projections as ArtifactProjection[]).filter((artifact) => artifact.artifact_id === projection.artifact_id),
    [projection],
    'parent did not receive the provenance-preserving child Artifact Projection',
  );
  const receipts = new Set((child.transitions as Array<Record<string, unknown>>)
    .map((transition) => transition.transition_token));
  for (const token of [marker.joinToken, marker.leaveToken]) {
    assert.equal(receipts.has(token), true, `child is missing transition receipt ${token}`);
  }
  const lifetime = readFileSync(safePath(
    vault,
    `01-Projects/${fixture.project.slug}/agents/${fixture.run.agentId}/lifetime.md`,
  ), 'utf-8');
  for (const token of [marker.joinToken, marker.checkpointToken, marker.leaveToken]) {
    assert.equal(lifetime.includes(token), true, `child lifetime is missing transition receipt ${token}`);
  }
  assertPortableFixture({ child, parent }, 'governed Work Run graph');
}

function writeRemoteEvidence(vault: string, fixture: FleetFixtureV2, marker: AcceptanceMarker): void {
  const evidence: RemoteEvidence = {
    schemaVersion: 2,
    correlationId: marker.correlationId,
    projectId: fixture.project.projectId,
    parentWorkRunId: fixture.parent.workRunId,
    childWorkRunId: marker.workRunId,
    sharedBytesSha256: sharedBytesDigest(vault),
  };
  writeJson(remoteEvidencePath(vault), evidence);
}

function assertRemoteEvidence(vault: string, fixture: FleetFixtureV2, marker: AcceptanceMarker): void {
  const path = remoteEvidencePath(vault);
  assert.ok(existsSync(path), 'remote shared-byte evidence is missing');
  const evidence = JSON.parse(readFileSync(path, 'utf-8')) as RemoteEvidence;
  assert.deepEqual(evidence, {
    schemaVersion: 2,
    correlationId: marker.correlationId,
    projectId: fixture.project.projectId,
    parentWorkRunId: fixture.parent.workRunId,
    childWorkRunId: marker.workRunId,
    sharedBytesSha256: sharedBytesDigest(vault),
  }, 'local and remote shared durable bytes do not have the same evidence digest');
}

function assertSharedSecretFree(vault: string, handoffToken: string): void {
  for (const entry of walkEntries(vault)) {
    if (entry.directory || entry.path === '.vault-mind' || entry.path.startsWith('.vault-mind/')) continue;
    assert.equal(
      readFileSync(safePath(vault, entry.path)).includes(Buffer.from(handoffToken, 'utf-8')),
      false,
      `shared fleet artifact contains the raw handoff token: ${entry.path}`,
    );
  }
}

function assertResultSecretFree(value: unknown, handoffToken: string, label: string): void {
  assert.equal(JSON.stringify(value).includes(handoffToken), false, `${label} exposed the raw handoff token`);
}

async function assertRejectedWithoutMutation(
  call: (name: string, params?: Record<string, unknown>) => Promise<unknown>,
  vault: string,
  params: Record<string, unknown>,
  label: string,
): Promise<void> {
  const before = mutationManifest(vault);
  await assert.rejects(
    () => call('workflow.agent.join', params),
    /conflict|mismatch|not found|unknown|Project|required|token/i,
    `${label} join unexpectedly succeeded`,
  );
  assert.deepEqual(mutationManifest(vault), before, `${label} join mutated runs/agents/events/lease state`);
}

async function executeRemote(
  vault: string,
  fixture: FleetFixture,
  marker: AcceptanceMarker,
  handoffToken: string,
): Promise<'executed' | 'replayed'> {
  try {
    assert.equal(existsSync(leasePath(vault, fixture)), false, 'remote vault received the machine-local lease registry');
    const existing = readDurableRun(vault, fixture.project.slug, marker.workRunId);
    if (existing.state === 'completed') {
      assert.ok(isGovernedFixture(fixture), 'legacy remote handoff cannot be replayed after completion');
      assertCompletedReplayAuthority(existing, handoffToken);
      assertGovernedRunGraph(vault, fixture, marker);
      assertRemoteEvidence(vault, fixture, marker);
      assertSharedSecretFree(vault, handoffToken);
      return 'replayed';
    }
    const { call } = operationHarness(vault, marker.agentId);
    const capabilityFreeBase = {
      project: marker.projectId,
      agent: marker.agentId,
      work_run_id: marker.workRunId,
      work_run_state: 'leased',
      work_item_id: marker.workItemId,
      lease_mode: 'portable-handoff',
      provenance: [`orca-task:${fixture.externalRefs.find((ref) => ref.kind === 'orca-task')!.target}`],
      ...(isGovernedFixture(fixture) ? governedJoinLocks(marker) : {}),
    };
    await assertRejectedWithoutMutation(call, vault, {
      ...capabilityFreeBase,
      transition_token: `${fixture.conflictProbe.transitionToken}:missing-token`,
    }, 'missing handoff token');
    await assertRejectedWithoutMutation(call, vault, {
      ...capabilityFreeBase,
      handoff_token: 'invalid-fleet-handoff-token-000000000000',
      transition_token: `${fixture.conflictProbe.transitionToken}:wrong-token`,
    }, 'wrong handoff token');

    const base = { ...capabilityFreeBase, handoff_token: handoffToken };
    const conflict = fixture.conflictProbe;
    const mismatches: Array<[string, Record<string, unknown>]> = [
      ['wrong agent', { ...base, agent: conflict.agentId }],
      ['wrong Work Item', { ...base, work_item_id: conflict.workItemId }],
      ['wrong Work Run', { ...base, work_run_id: conflict.workRunId }],
      ['wrong Project', { ...base, project: conflict.projectId }],
    ];
    for (const [label, params] of mismatches) {
      await assertRejectedWithoutMutation(call, vault, {
        ...params,
        transition_token: `${conflict.transitionToken}:${label.toLowerCase().replaceAll(' ', '-')}`,
      }, label);
    }

    const joinParams = { ...base, transition_token: marker.joinToken };
    const joined = await call('workflow.agent.join', joinParams) as { idempotent: boolean };
    assert.equal(joined.idempotent, false);
    assertResultSecretFree(joined, handoffToken, 'join result');
    const afterJoin = mutationManifest(vault);
    const joinReplay = await call('workflow.agent.join', joinParams) as { idempotent: boolean };
    assert.equal(joinReplay.idempotent, true);
    assertResultSecretFree(joinReplay, handoffToken, 'join replay result');
    assert.deepEqual(mutationManifest(vault), afterJoin, 'join replay changed bytes');

    const checkpointParams = {
      project: marker.projectId,
      agent: marker.agentId,
      work_run_id: marker.workRunId,
      transition_token: marker.checkpointToken,
      status: 'passed',
      summary: `${fixture.run.label} fleet checkpoint passed`,
      evidence: [`orca-terminal:${fixture.externalRefs.find((ref) => ref.kind === 'orca-terminal')!.target}`],
    };
    const checkpoint = await call('workflow.agent.checkpoint', checkpointParams);
    assertResultSecretFree(checkpoint, handoffToken, 'checkpoint result');
    const afterCheckpoint = mutationManifest(vault);
    const checkpointReplay = await call('workflow.agent.checkpoint', checkpointParams);
    assertResultSecretFree(checkpointReplay, handoffToken, 'checkpoint replay result');
    assert.deepEqual(mutationManifest(vault), afterCheckpoint, 'checkpoint replay changed bytes');

    if (isGovernedFixture(fixture)) projectChildArtifact(vault, fixture, marker);

    const leaveParams = {
      project: marker.projectId,
      agent: marker.agentId,
      work_run_id: marker.workRunId,
      mode: 'complete',
      target_state: 'completed',
      transition_token: marker.leaveToken,
      submission: viewSubmission(marker.projectId, marker.workItemId, marker.workRunId),
      summary: `${fixture.run.label} fleet execution completed`,
    };
    const leave = await call('workflow.agent.leave', leaveParams);
    assertResultSecretFree(leave, handoffToken, 'leave result');
    const afterLeave = mutationManifest(vault);
    const leaveReplay = await call('workflow.agent.leave', leaveParams);
    assertResultSecretFree(leaveReplay, handoffToken, 'leave replay result');
    assert.deepEqual(mutationManifest(vault), afterLeave, 'leave replay changed bytes');
    if (isGovernedFixture(fixture)) {
      assertGovernedRunGraph(vault, fixture, marker);
      writeRemoteEvidence(vault, fixture, marker);
      assertRemoteEvidence(vault, fixture, marker);
    }
    assert.equal(existsSync(leasePath(vault, fixture)), false, 'remote workflow created a lease registry');
    assertSharedSecretFree(vault, handoffToken);
    return 'executed';
  } catch (error) {
    throw sanitizedError(error, handoffToken);
  }
}

function copySharedVault(source: string, destination: string, requireEmpty: boolean): void {
  ensureDirectory(destination, 'remote vault root');
  const destinationEntries = readdirSync(destination).filter((entry) => entry !== '.vault-mind');
  if (requireEmpty) assert.deepEqual(destinationEntries, [], `refusing to overwrite non-empty remote vault: ${destination}`);
  const copy = (from: string, to: string): void => {
    ensureDirectory(to, 'shared acceptance directory');
    for (const entry of readdirSync(from, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.vault-mind') continue;
      const sourcePath = join(from, entry.name);
      const targetPath = join(to, entry.name);
      if (entry.isDirectory()) copy(sourcePath, targetPath);
      else if (entry.isFile()) {
        writeBytes(targetPath, readFileSync(sourcePath), 'shared acceptance output');
      } else {
        throw new Error(`refusing non-file fleet artifact: ${sourcePath}`);
      }
    }
  };
  copy(source, destination);
}

function addCheck(checks: Check[], id: string, name: string, run: () => void): void {
  try {
    run();
    checks.push({ id, name, ok: true });
  } catch (error) {
    checks.push({ id, name, ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
}

async function verifyFixture(
  vault: string,
  deviceState: string,
  fixture: FleetFixture,
  marker: AcceptanceMarker,
): Promise<Check[]> {
  const checks: Check[] = [];
  const proof = readLocalProof(deviceState);
  const currentLeaseBytes = readFileSync(leasePath(vault, fixture));
  const leases = JSON.parse(currentLeaseBytes.toString('utf-8')) as Record<string, RawWorkDriverLease>;
  const matchingLeases = Object.values(leases).filter((lease) => lease.work_run_id === marker.workRunId);
  const durable = JSON.parse(readFileSync(runPath(vault, fixture.project.slug, marker.workRunId), 'utf-8')) as Record<string, unknown>;
  const parentDurable = isGovernedFixture(fixture)
    ? readDurableRun(vault, fixture.project.slug, fixture.parent.workRunId)
    : undefined;
  const { call } = operationHarness(vault);

  addCheck(checks, 'local-lease-identity', 'local Work Driver lease bytes and identity remain unchanged', () => {
    assert.equal(proof.schemaVersion, fixture.schemaVersion);
    assert.equal(proof.correlationId, marker.correlationId);
    assert.equal(sha256(currentLeaseBytes), proof.leaseBytesSha256);
    assert.equal(matchingLeases.length, 1);
    const localLease = matchingLeases[0]!;
    if (localLease.handoff_token !== proof.handoffToken) {
      throw new Error('local handoff token no longer matches the Work Driver lease');
    }
    const nonSecretLease: WorkDriverLease = {
      agent_id: localLease.agent_id,
      project_id: localLease.project_id,
      work_item_id: localLease.work_item_id,
      work_run_id: localLease.work_run_id,
      base_head: localLease.base_head,
      acquired_at: localLease.acquired_at,
      expires_at: localLease.expires_at,
    };
    assert.deepEqual(nonSecretLease, proof.lease);
    assert.equal(proof.lease.project_id, marker.projectId);
    assert.equal(proof.lease.work_item_id, marker.workItemId);
    assert.equal(proof.lease.work_run_id, marker.workRunId);
    assert.equal(proof.lease.agent_id, marker.agentId);
  });

  addCheck(checks, 'remote-work-run-completed', '5090 completed the exact locally leased Work Run', () => {
    assert.equal(durable.project_id, marker.projectId);
    assert.equal(durable.work_item_id, marker.workItemId);
    assert.equal(durable.work_run_id, marker.workRunId);
    assert.equal(durable.agent_id, marker.agentId);
    assert.equal(durable.state, 'completed');
  });

  if (isGovernedFixture(fixture)) {
    addCheck(checks, 'governed-parent-child-graph', 'schema v2 preserves the governed parent/child Work Run graph and locked assignment', () => {
      assertGovernedRunGraph(vault, fixture, marker);
    });
    addCheck(checks, 'child-artifact-projection', 'child Artifact Projection returns to the non-terminal parent with complete provenance', () => {
      const projection = childArtifact(fixture, marker);
      assert.deepEqual(
        (parentDurable!.artifact_projections as ArtifactProjection[])
          .filter((artifact) => artifact.artifact_id === projection.artifact_id),
        [projection],
      );
      assert.equal(parentDurable!.state, 'running');
    });
    addCheck(checks, 'remote-shared-digest', 'local verification reproduces the remote shared-byte evidence digest', () => {
      assertRemoteEvidence(vault, fixture, marker);
    });
  }

  const doctor = await call('workflow.agent.doctor', {
    project: marker.projectId,
    agent: marker.agentId,
    work_run_id: marker.workRunId,
  }) as { ok: boolean; errors: string[] };
  addCheck(checks, 'doctor-completed-run', 'local doctor accepts the completed remote Work Run', () => {
    assert.equal(doctor.ok, true, doctor.errors.join('; '));
    assert.deepEqual(doctor.errors, []);
  });

  const hub = await call('project.hub.get', { ref: marker.projectId }) as Record<string, any>;
  addCheck(checks, 'project-hub-graph', isGovernedFixture(fixture)
    ? 'Project Hub observes the parent/child Work Run graph without owning provider state'
    : 'Project Hub observes one Work Run without owning provider state', () => {
    assert.equal(hub.projectId, marker.projectId);
    assert.equal(hub.readOnly, true);
    assert.equal(hub.sections.runtime.owner, 'runtime');
    assert.equal(hub.sections.runtime.data.runCount, isGovernedFixture(fixture) ? 2 : 1);
    assert.deepEqual(
      hub.sections.integrations.data.projections.map(
        ({ kind, target, stateOwner, copiedState }: Record<string, unknown>) => ({ kind, target, stateOwner, copiedState }),
      ),
      fixture.externalRefs.map(({ kind, target }) => ({ kind, target, stateOwner: 'provider', copiedState: false })),
    );
  });

  addCheck(checks, 'external-ref-boundary', 'Orca refs remain projections rather than internal identities', () => {
    const identities = new Set([marker.projectId, marker.workItemId, marker.workRunId, marker.agentId]);
    for (const ref of fixture.externalRefs) assert.equal(identities.has(ref.target), false);
  });

  addCheck(checks, 'shared-state-secret-free', 'machine-local paths and lease fields never enter shared state', () => {
    const shared = JSON.stringify({ marker, durable, parentDurable, hub });
    for (const value of [vault, deviceState, resolve(leasePath(vault, fixture))]) {
      assert.equal(shared.includes(value), false, `machine-local value leaked: ${value}`);
    }
    assertPortableBaseHead(proof.lease.base_head, 'shared-state-secret-free');
    assert.equal(shared.includes(proof.lease.base_head), true,
      'relative note-id base_head must appear in shared durable work-item identity (e.g. hub citations)');
    assert.equal(Object.hasOwn(marker, 'lease'), false);
    assert.equal(Object.hasOwn(marker, 'vault'), false);
    assert.equal(Object.hasOwn(marker, 'deviceState'), false);
    assert.equal(shared.includes(proof.handoffToken), false, 'raw handoff token leaked into shared state');
    assertSharedSecretFree(vault, proof.handoffToken);
  });
  return checks;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.requireClean) assertCleanWorktree();
  ensureSharedPackageBuild();
  await loadFleetDependencies();
  const fixture = readFixture(options.fixturePath);
  const digest = sha256(readFileSync(options.fixturePath));
  const automaticVault = !options.vaultPath;
  const automaticRemoteVault = options.phase === 'all' && !options.remoteVaultPath;
  const automaticDeviceState = !options.deviceStatePath;
  const vault = options.vaultPath ?? mkdtempSync(join(tmpdir(), 'llmwiki-fleet-local-'));
  const remoteVault = options.phase === 'all'
    ? options.remoteVaultPath ?? mkdtempSync(join(tmpdir(), 'llmwiki-fleet-5090-'))
    : vault;
  const deviceState = options.deviceStatePath ?? mkdtempSync(join(tmpdir(), 'llmwiki-fleet-device-'));
  assertIndependentRoots(vault, remoteVault, deviceState, options.phase);
  assertLocalSecretPath(deviceState, '--device-state');
  const checks: Check[] = [];
  let marker: AcceptanceMarker | undefined;
  let handoffToken: string | undefined;

  try {
    if (options.phase === 'prepare' || options.phase === 'all') {
      marker = await prepareFixture(vault, deviceState, fixture, digest, options.testedCommit);
      handoffToken = readLocalProof(deviceState).handoffToken;
      checks.push({
        id: isGovernedFixture(fixture) ? 'governed-child-created' : 'legacy-lease-created',
        name: isGovernedFixture(fixture)
          ? 'kb_meta work next --governed-assignment created one schema v2 Child Work Run'
          : 'makeProjectOps and Python Work Driver created one legacy local lease',
        ok: true,
      });
    }
    if (options.phase === 'remote') {
      marker = readMarker(vault, fixture, digest, options.testedCommit);
      handoffToken = resolveRemoteHandoffToken(options, deviceState);
    }
    if (options.phase === 'all') {
      copySharedVault(vault, remoteVault, true);
      const remoteMarker = readMarker(remoteVault, fixture, digest, options.testedCommit);
      await executeRemote(remoteVault, fixture, remoteMarker, handoffToken!);
      if (isGovernedFixture(fixture)) {
        const beforeReplay = sharedTransportManifest(remoteVault);
        assert.equal(await executeRemote(remoteVault, fixture, remoteMarker, handoffToken!), 'replayed');
        assert.deepEqual(sharedTransportManifest(remoteVault), beforeReplay,
          'replaying the complete governed portable handoff changed shared bytes');
        checks.push({ id: 'remote-replay-byte-identical', name: 'remote replay reported the existing Child Work Run without changing shared bytes', ok: true });
      }
      const remoteSharedBytes = sharedTransportManifest(remoteVault);
      copySharedVault(remoteVault, vault, false);
      assert.deepEqual(sharedTransportManifest(vault), remoteSharedBytes,
        'local returned state is not byte-identical to remote shared state');
      marker = readMarker(vault, fixture, digest, options.testedCommit);
      checks.push({ id: 'portable-handoff-guarded-replay', name: '5090 handoff rejected missing/wrong capabilities and identities, then replayed byte-identically', ok: true });
      checks.push({ id: 'shared-manifest-byte-identical', name: 'local and remote shared durable files have byte-identical manifests', ok: true });
    } else if (options.phase === 'remote') {
      await executeRemote(vault, fixture, marker!, handoffToken!);
      checks.push({ id: 'portable-handoff-guarded-replay', name: '5090 handoff rejected missing/wrong capabilities and identities, then replayed byte-identically', ok: true });
    }
    if (options.phase === 'verify') {
      marker = readMarker(vault, fixture, digest, options.testedCommit);
      handoffToken = readLocalProof(deviceState).handoffToken;
    }
    if (options.phase === 'verify' || options.phase === 'all') {
      checks.push(...await verifyFixture(vault, deviceState, fixture, marker!));
    }

    const report: AcceptanceReport = {
      harnessSchemaVersion: 2,
      ok: checks.every((check) => check.ok),
      phase: options.phase,
      fixture: options.fixturePath === DEFAULT_FIXTURE
        ? 'tests/fixtures/fleet-workflow.v2.json'
        : options.fixturePath === LEGACY_FIXTURE
          ? 'tests/fixtures/fleet-workflow.v1.json'
          : '<provided-fixture>',
      vault: automaticVault ? '<temporary-vault>' : '<provided-acceptance-vault>',
      deviceState: '<machine-local-state-redacted>',
      commit: marker?.commit ?? currentCommit(),
      fixtureDigest: digest,
      correlationId: marker?.correlationId ?? '<not-created>',
      externalRefs: fixture.externalRefs,
      checks,
    };
    if (handoffToken) assertResultSecretFree(report, handoffToken, 'acceptance report');
    if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else {
      for (const check of report.checks) {
        process.stdout.write(`${check.ok ? 'PASS' : 'FAIL'} ${check.name}${check.detail ? `: ${check.detail}` : ''}\n`);
      }
      process.stdout.write(`Fleet workflow acceptance: ${report.ok ? 'ok' : 'failed'}\n`);
    }
    if (!report.ok) process.exitCode = 1;
  } finally {
    if (automaticVault && !options.keep) rmSync(vault, { recursive: true, force: true });
    if (automaticRemoteVault && !options.keep) rmSync(remoteVault, { recursive: true, force: true });
    if (automaticDeviceState && !options.keep) rmSync(deviceState, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
