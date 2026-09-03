import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { executeResearchToWork, parseArgs } from '../scripts/research-to-work-cli.js';
type CliResult = Record<string, any>;

type FailedCliResult = {
  status: number;
  stderr: string;
};

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const BUNDLE = join(REPO_ROOT, 'mcp-server', 'research-to-work-cli.js');
const COMPILER = join(REPO_ROOT, 'compiler');
const PYTHON = process.env.VAULT_MIND_PYTHON ?? process.env.PYTHON ?? 'python';

function writeFixture(vault: string): void {
  mkdirSync(join(vault, 'Projects'), { recursive: true });
  mkdirSync(join(vault, '01-Projects', 'alpha'), { recursive: true });
  mkdirSync(join(vault, 'Notes'), { recursive: true });
  writeFileSync(
    join(vault, 'Projects', 'alpha.md'),
    [
      '---',
      'type: project',
      'entity: project/alpha',
      'lifecycle: active',
      '---',
      '',
      '# Alpha',
      '',
      'Filesystem-first research workflow fixture.',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(vault, '01-Projects', 'alpha', '_project.md'),
    [
      '---',
      'type: project',
      'entity: project/alpha',
      'state: active',
      '---',
      '',
      '# Alpha Work-OS',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(vault, 'Notes', 'source.md'),
    [
      '# Alpha source',
      '',
      'The alpha project uses a filesystem-first workflow.',
      'A human reviewer must approve research before promotion.',
      '',
    ].join('\n'),
    'utf8',
  );
}

function runCliRaw(
  vault: string,
  payloadRoot: string,
  command: string,
  payload: Record<string, unknown> | undefined,
  flowId?: string,
): string {
  const inputFile = payload ? join(payloadRoot, `${command}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`) : undefined;
  if (inputFile) writeFileSync(inputFile, `${JSON.stringify(payload)}\n`, 'utf8');
  const args = ['research-to-work', command, '--vault', vault];
  if (inputFile) args.push('--input-file', inputFile);
  if (flowId) args.push('--flow-id', flowId);
  return execFileSync(process.execPath, [BUNDLE, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      LLMWIKI_COMPILER_PATH: COMPILER,
      VAULT_MIND_PYTHON: PYTHON,
      VAULT_MIND_ACTOR: 'codex',
      VAULT_MIND_ROLE: 'human',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runCli(
  vault: string,
  payloadRoot: string,
  command: string,
  payload: Record<string, unknown> | undefined,
  flowId?: string,
): CliResult {
  return JSON.parse(runCliRaw(vault, payloadRoot, command, payload, flowId)) as CliResult;
}
async function runTrustedPromotion(
  vault: string,
  payloadRoot: string,
  payload: Record<string, unknown>,
  flowId: string,
): Promise<CliResult> {
  const inputFile = join(payloadRoot, `trusted-promote-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(inputFile, `${JSON.stringify(payload)}\n`, 'utf8');
  try {
    const args = parseArgs(['research-to-work', 'promote', '--vault', vault, '--flow-id', flowId, '--input-file', inputFile]);
    return await executeResearchToWork(args, {
      environment: { VAULT_MIND_PYTHON: PYTHON },
      trustedAuth: { actor: 'codex', role: 'human' },
    });
  } finally {
    rmSync(inputFile, { force: true });
  }
}


function runCliExpectFailure(
  vault: string,
  payloadRoot: string,
  command: string,
  payload: Record<string, unknown>,
  flowId: string,
): FailedCliResult {
  const inputFile = join(payloadRoot, `${command}-failure-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(inputFile, `${JSON.stringify(payload)}\n`, 'utf8');
  try {
    execFileSync(process.execPath, [BUNDLE, 'research-to-work', command, '--vault', vault, '--flow-id', flowId, '--input-file', inputFile], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        LLMWIKI_COMPILER_PATH: COMPILER,
        VAULT_MIND_PYTHON: PYTHON,
        VAULT_MIND_ACTOR: 'codex',
        VAULT_MIND_ROLE: 'human',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const failure = error as { status?: number; stderr?: string };
    return { status: failure.status ?? -1, stderr: failure.stderr ?? '' };
  }
  assert.fail(`${command} unexpectedly succeeded`);
}

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
}

function allFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  visit(root);
  return files;
}

function allJsonFiles(root: string): string[] {
  return allFiles(root).filter((path) => path.endsWith('.json'));
}
function snapshotFiles(root: string): Array<[string, string]> {
  return allFiles(root)
    .map((path) => [relative(root, path), readFileSync(path, 'utf8')] as [string, string])
    .sort(([left], [right]) => left.localeCompare(right));
}

test('research-to-work bundled CLI closes the filesystem-first loop and its security boundaries', async () => {
  assert.equal(existsSync(BUNDLE), true, `bundled CLI missing: ${BUNDLE}`);
  const vault = mkdtempSync(join(tmpdir(), 'llmwiki-research-to-work-e2e-'));
  const payloadRoot = mkdtempSync(join(tmpdir(), 'llmwiki-research-to-work-payload-'));
  try {
    writeFixture(vault);
    const startPayload = {
      projectId: 'project/alpha',
      sourceId: 'Notes/source.md',
      question: 'filesystem-first workflow',
    };
    const start = runCli(vault, payloadRoot, 'start', startPayload);
    assert.equal(start.stage, 'awaiting_decision');
    assert.ok(start.flowId);
    assert.ok(start.citations.some((path: string) => path.startsWith('00-Inbox/Evidence/')));
    assert.equal(start.projectId, 'project/alpha');
    assert.ok(start.sourceId);
    assert.ok(start.ingestRunId);

    const beforeStartReplay = snapshotFiles(vault);
    const replayStartRaw = runCliRaw(vault, payloadRoot, 'start', startPayload);
    const replayStart = JSON.parse(replayStartRaw) as CliResult;
    assert.equal(replayStart.idempotentReplay, true);
    assert.equal(replayStart.flowId, start.flowId);
    assert.deepEqual(replayStart.receipt, start.receipt);
    assert.deepEqual(snapshotFiles(vault), beforeStartReplay);

    const registry = readJson(join(vault, '_llmwiki', 'source-registry.json'));
    const sourceRecords = Object.values(registry.sources) as Array<Record<string, any>>;
    assert.equal(sourceRecords.length, 1);
    assert.equal(sourceRecords[0]?.inputType, 'vaultPath');
    assert.equal(sourceRecords[0]?.projectId, 'project/alpha');
    assert.equal(sourceRecords[0]?.canonical, 'vault:Notes/source.md');
    assert.ok(existsSync(join(vault, sourceRecords[0]!.notePath)));

    const ingestRunPath = join(vault, '_llmwiki', 'ingest-runs', 'v1', `${start.ingestRunId}.json`);
    const ingestRun = readJson(ingestRunPath);
    assert.equal(ingestRun.state, 'succeeded');
    assert.deepEqual(ingestRun.completedStages, ['capture', 'derive', 'materialize']);
    const ingestInspection = runCli(vault, payloadRoot, 'inspect', undefined, start.flowId);
    assert.equal(ingestInspection.stage, 'awaiting_decision');
    assert.ok(ingestInspection.receipt.evidencePath);
    const evidencePath = ingestInspection.receipt.evidencePath as string;
    const evidence = readFileSync(join(vault, evidencePath), 'utf8');
    assert.ok(start.citations.some((path: string) => path === evidencePath || path.startsWith(`${evidencePath}#`)));
    assert.match(evidence, /llmwiki-evidence: true/u);
    assert.match(evidence, /validation-status: accepted/u);
    assert.match(evidence, /human reviewer must approve/u);

    const decisionPayload = {
      title: 'Promote alpha filesystem research',
      summary: 'Record the evidence-backed filesystem workflow.',
      decision: 'Use the local Evidence Note as the review input.',
      why: 'Local citations make the research reproducible.',
      nextAction: 'Start a governed Work Run to verify the result.',
    };
    const decision = runCli(vault, payloadRoot, 'decide', decisionPayload, start.flowId);
    assert.ok(decision.decisionPath);
    assert.ok(decision.workItemId);
    const decisionContent = readFileSync(join(vault, decision.decisionPath), 'utf8');
    assert.match(decisionContent, new RegExp(evidencePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'u'));
    assert.match(decisionContent, /ingest:/u);
    const beforeDecisionReplay = snapshotFiles(vault);
    const replayDecision = runCli(vault, payloadRoot, 'decide', decisionPayload, start.flowId);
    assert.equal(replayDecision.idempotentReplay, true);
    assert.deepEqual(replayDecision.receipt, decision.receipt);
    assert.deepEqual(snapshotFiles(vault), beforeDecisionReplay);

    const issueSlug = (decision.workItemId as string).split('/').at(-1)!;
    const issuePath = join(vault, '01-Projects', 'alpha', 'issues', `${issueSlug}.md`);
    assert.equal(existsSync(issuePath), true);
    assert.match(readFileSync(issuePath, 'utf8'), /state: todo/u);

    const workPayload = {
      agent: 'codex',
      role: 'worker',
      host: 'codex',
      objective: 'Verify the cited alpha research before promotion.',
      stage: 'think',
    };
    const work = runCli(vault, payloadRoot, 'start-work', workPayload, start.flowId);
    assert.ok(work.workRunId);
    assert.ok(work.workRunPath);
    assert.equal(work.workItemId, decision.workItemId);
    const workRunPath = join(vault, work.workRunPath);
    const workRun = readJson(workRunPath);
    assert.equal(workRun.state, 'running');
    assert.equal(workRun.work_item_id, decision.workItemId);
    assert.equal(workRun.work_run_id, work.workRunId);
    const beforeWorkReplay = snapshotFiles(vault);
    const replayWork = runCli(vault, payloadRoot, 'start-work', workPayload, start.flowId);
    assert.equal(replayWork.idempotentReplay, true);
    assert.deepEqual(replayWork.receipt, work.receipt);
    assert.deepEqual(snapshotFiles(vault), beforeWorkReplay);
    const pathCanary = 'C:\\private\\absolute-path-canary';

    const verifyPayload = {
      agent: 'codex',
      summary: 'Verified the source and local Evidence Note; the proposed change is ready for review.',
      evidence: [`${evidencePath}#L1`, 'verification:filesystem-e2e'],
      knowledge: {
        summary: 'The alpha workflow is filesystem-first and review-gated.',
        body: `Promotion must wait for a human reviewer. Source path: ${pathCanary}`,
        decision: 'Promote only after a person reviews the cited draft.',
        uncertainties: ['Provider URL capture is outside this local fixture.'],
      },
    };
    const verified = runCli(vault, payloadRoot, 'verify', verifyPayload, start.flowId);
    assert.equal(verified.stage, 'awaiting_promotion');
    assert.ok(verified.researchDraftPath);
    assert.ok(verified.draftContentHash);
    const draft = readJson(join(vault, verified.researchDraftPath));
    assert.equal(draft.reviewStatus, 'draft');
    assert.equal(draft.contentHash, verified.draftContentHash);
    assert.match(JSON.stringify(draft), /\[redacted-path\]/u);
    assert.equal(JSON.stringify(draft).includes(pathCanary), false);
    const beforeVerifyReplay = snapshotFiles(vault);
    const replayVerify = runCli(vault, payloadRoot, 'verify', verifyPayload, start.flowId);
    assert.equal(replayVerify.idempotentReplay, true);
    assert.deepEqual(replayVerify.receipt, verified.receipt);
    assert.deepEqual(snapshotFiles(vault), beforeVerifyReplay);

    const secretCanary = 'secret-canary-not-for-receipts';
    const stalePromotionPayload = {
      reviewer: 'person:alice',
      expectedContentHash: `sha256:${secretCanary}`,
      title: `Should not persist ${pathCanary}`,
      slug: 'alpha-research',
      citations: start.citations,
    };
    const beforeStalePromotion = snapshotFiles(vault);
    const stale = runCliExpectFailure(vault, payloadRoot, 'promote', stalePromotionPayload, start.flowId);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /stale/u);
    assert.equal(stale.stderr.includes(secretCanary), false);
    assert.equal(stale.stderr.includes(pathCanary), false);
    assert.equal(stale.stderr.includes(vault), false);
    assert.deepEqual(snapshotFiles(vault), beforeStalePromotion);

    const selfPromotionPayload = {
      reviewer: 'person:mallory',
      expectedContentHash: verified.draftContentHash,
      title: `Should not persist ${pathCanary}`,
      slug: 'alpha-research',
      citations: start.citations,
    };
    const beforeSelfPromotion = snapshotFiles(vault);
    const selfPromotion = runCliExpectFailure(vault, payloadRoot, 'promote', selfPromotionPayload, start.flowId);
    assert.match(selfPromotion.stderr, /authenticated human/u);
    assert.equal(selfPromotion.stderr.includes(pathCanary), false);
    assert.equal(selfPromotion.stderr.includes(vault), false);
    assert.deepEqual(snapshotFiles(vault), beforeSelfPromotion);

    const promotionPayload = {
      reviewer: 'person:codex',
      expectedContentHash: verified.draftContentHash,
      title: 'Alpha filesystem research',
      slug: 'alpha-research',
      citations: start.citations,
    };
    const promoted = await runTrustedPromotion(vault, payloadRoot, promotionPayload, start.flowId);
    assert.equal(promoted.stage, 'promoted');
    assert.ok(promoted.promotedKnowledgePath);
    const promotedPath = join(vault, promoted.promotedKnowledgePath);
    const promotedMarkdown = readFileSync(promotedPath, 'utf8');
    assert.match(promotedMarkdown, /llmwiki_type: project_knowledge/u);
    assert.match(promotedMarkdown, /reviewed-by: person:codex/u);
    assert.match(promotedMarkdown, new RegExp((verified.researchDraftPath as string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'u'));
    assert.match(promotedMarkdown, new RegExp(evidencePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'u'));

    const issueAfterVerify = readFileSync(issuePath, 'utf8');
    assert.match(issueAfterVerify, /state: done/u);
    const completedWorkRun = readJson(workRunPath);
    assert.equal(completedWorkRun.state, 'completed');
    const workRunReceipts = allJsonFiles(join(vault, '01-Projects', 'alpha', 'runs', 'output-runs'));
    assert.ok(workRunReceipts.length >= 1);
    const workRunReceipt = readJson(workRunReceipts[0]!);
    assert.equal(JSON.stringify(workRunReceipt).includes(work.workRunId), true);

    const decisionFiles = allFiles(vault).filter((path) => path.replaceAll('\\', '/').includes('/decisions/'));
    assert.equal(decisionFiles.length, 1);
    assert.equal(allFiles(join(vault, '01-Projects', 'alpha', 'issues')).filter((path) => path.endsWith('.md')).length, 1);
    const durableRunFiles = allJsonFiles(join(vault, '01-Projects', 'alpha', 'runs'))
      .filter((path) => relative(vault, path).replaceAll('\\', '/') === work.workRunPath);
    assert.equal(durableRunFiles.length, 1);

    const beforeReplayPromotion = snapshotFiles(vault);
    const replayPromotion = runCli(vault, payloadRoot, 'promote', promotionPayload, start.flowId);
    assert.equal(replayPromotion.idempotentReplay, true);
    assert.deepEqual(replayPromotion.receipt, promoted.receipt);
    assert.deepEqual(snapshotFiles(vault), beforeReplayPromotion);

    const finalInspect = runCli(vault, payloadRoot, 'inspect', undefined, start.flowId);
    assert.equal(finalInspect.stage, 'promoted');
    const inspectedRecords = finalInspect.records as Record<string, any>;
    for (const key of ['source', 'ingest', 'decision', 'issue', 'workRun', 'draft', 'promotedKnowledge', 'diagnostics', 'nextAction']) {
      assert.ok(inspectedRecords[key], `inspect missing ${key}`);
    }
    assert.equal((inspectedRecords.decision as Record<string, any>).path, decision.decisionPath);
    assert.equal((inspectedRecords.draft as Record<string, any>).path, verified.researchDraftPath);
    assert.equal((inspectedRecords.promotedKnowledge as Record<string, any>).path, promoted.promotedKnowledgePath);
    assert.equal((inspectedRecords.nextAction as Record<string, any>).flowId, start.flowId);

    const allVaultFiles = snapshotFiles(vault).map(([, content]) => content).join('\n');
    assert.equal(allVaultFiles.includes(secretCanary), false);
    assert.equal(allVaultFiles.includes(pathCanary), false);
    assert.equal(allVaultFiles.includes(vault), false);
    assert.equal(allVaultFiles.includes(vault.replaceAll('\\', '/')), false);
  } finally {
    rmSync(vault, { recursive: true, force: true });
    rmSync(payloadRoot, { recursive: true, force: true });
  }
});
