#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createResearchToWorkCoordinator,
  createResearchToWorkReceiptStore,
  type ResearchToWorkCoordinator,
  type ResearchToWorkDecisionInput,
  type ResearchToWorkPromotionInput,
  type ResearchToWorkResult,
  type ResearchToWorkStartInput,
  type ResearchToWorkStartWorkInput,
  type ResearchToWorkVerificationInput,
} from "../application/research-to-work.js";
import { createCliRuntime, type CliRuntimeOptions } from "../application/cli-runtime.js";
import type { ApplicationRuntime } from "../application/runtime.js";

export const RESEARCH_TO_WORK_COMMANDS = [
  "start",
  "inspect",
  "decide",
  "start-work",
  "verify",
  "promote",
  "resume",
] as const;
export type ResearchToWorkCommand = (typeof RESEARCH_TO_WORK_COMMANDS)[number];

const EXISTING_FLOW_COMMANDS: Partial<Record<ResearchToWorkCommand, true>> = {
  inspect: true,
  decide: true,
  "start-work": true,
  verify: true,
  promote: true,
  resume: true,
};
const PAYLOAD_COMMANDS: Partial<Record<ResearchToWorkCommand, true>> = {
  start: true,
  decide: true,
  "start-work": true,
  verify: true,
  promote: true,
};

export interface ResearchToWorkCliArgs {
  command: ResearchToWorkCommand;
  vaultPath: string;
  flowId?: string;
  inputFile?: string;
}

export interface CliError {
  code: number;
  message: string;
}

export interface CliRuntimeFactory {
  (options: CliRuntimeOptions): Promise<ApplicationRuntime>;
}

export interface CliIo {
  stdout?: { write(value: string): void };
  stderr?: { write(value: string): void };
}

export interface RunCliOptions extends CliIo {
  createRuntime?: CliRuntimeFactory;
  environment?: NodeJS.ProcessEnv;
  /**
   * Host-injected, non-CLI-configurable identity used for promotion.
   * Environment variables are deliberately not accepted as authentication.
   */
  trustedAuth?: CliRuntimeOptions["trustedAuth"];
}

export function parseArgs(argv: readonly string[]): ResearchToWorkCliArgs {
  if (argv[0] !== "research-to-work") {
    throw new Error("usage: llmwiki-workflow research-to-work <start|inspect|decide|start-work|verify|promote|resume> --vault PATH");
  }
  const command = argv[1] as ResearchToWorkCommand | undefined;
  if (!command || !RESEARCH_TO_WORK_COMMANDS.includes(command)) {
    throw new Error(`unknown research-to-work command: ${command ?? "(missing)"}`);
  }

  let vaultPath: string | undefined;
  let flowId: string | undefined;
  let inputFile: string | undefined;
  for (let index = 2; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--vault") {
      if (vaultPath !== undefined) throw new Error("--vault may only be supplied once");
      const value = argv[++index];
      if (!value?.trim()) throw new Error("--vault requires a path");
      vaultPath = resolve(value);
      continue;
    }
    if (argument === "--flow-id") {
      if (flowId !== undefined) throw new Error("--flow-id may only be supplied once");
      const value = argv[++index];
      if (!value?.trim()) throw new Error("--flow-id requires an ID");
      flowId = value.trim();
      continue;
    }
    if (argument === "--input-file") {
      if (inputFile !== undefined) throw new Error("--input-file may only be supplied once");
      const value = argv[++index];
      if (!value?.trim()) throw new Error("--input-file requires a path");
      inputFile = resolve(value);
      continue;
    }
    throw new Error(`unknown option: ${argument}`);
  }

  if (!vaultPath) throw new Error("--vault is required for every research-to-work command");
  if (EXISTING_FLOW_COMMANDS[command] && !flowId) {
    throw new Error(`--flow-id is required for ${command}`);
  }
  if (command === "start" && flowId) throw new Error("--flow-id is not valid for start");
  if (PAYLOAD_COMMANDS[command] && !inputFile) {
    throw new Error(`--input-file is required for ${command}`);
  }
  if (!PAYLOAD_COMMANDS[command] && inputFile) {
    throw new Error(`--input-file is not valid for ${command}`);
  }
  return {
    command,
    vaultPath,
    ...(flowId ? { flowId } : {}),
    ...(inputFile ? { inputFile } : {}),
  };
}

export function readJsonPayload(inputFile: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(inputFile, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("input JSON must be an object");
  }
  return parsed as Record<string, unknown>;
}

/** Convert operational errors to a stable, secret-safe stderr shape. */
export function safeCliError(error: unknown, environment: NodeJS.ProcessEnv = process.env): CliError {
  const candidate = error as { code?: unknown; message?: unknown };
  const code = typeof candidate?.code === "number" && Number.isFinite(candidate.code)
    ? candidate.code
    : -32000;
  const rawMessage = typeof candidate?.message === "string"
    ? candidate.message
    : String(error);
  return { code, message: redactCliErrorText(rawMessage, environment) };
}

function redactCliErrorText(message: string, environment: NodeJS.ProcessEnv): string {
  let redacted = message;
  const credentialNamePattern = "(?:token|secret|password|passwd|api[_-]?key|authorization|bearer|credential|private[_-]?key|access[_-]?key|jwt)";
  const credentialName = new RegExp(credentialNamePattern, "iu");
  const secretValues = Object.entries(environment)
    .filter(([name, value]) => credentialName.test(name) && Boolean(value))
    .map(([, value]) => value!)
    .filter((value, index, values) => values.indexOf(value) === index);
  for (const value of secretValues) redacted = redacted.split(value).join("[REDACTED]");
  const credentialAssignment = new RegExp(
    `(["']?(?:[A-Za-z0-9][A-Za-z0-9_.-]*[_-])?${credentialNamePattern}[A-Za-z0-9_.-]*["']?\\s*[=:]\\s*)(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s,;)}\\]]+)`,
    "giu",
  );
  redacted = redacted.replace(/\b(?:bearer|basic)\s+[^\s,;)}\]]+/giu, (match) => `${match.split(/\s+/u)[0]} [REDACTED]`);
  redacted = redacted.replace(credentialAssignment, "$1[REDACTED]");
  redacted = redacted.replace(
    /(^|[^\p{L}\p{N}_-])(eyJ[A-Za-z0-9_-]{1,512}\.[A-Za-z0-9_-]{0,512}\.[A-Za-z0-9_-]{0,1024})(?=$|[^\p{L}\p{N}_-])/gu,
    "$1[REDACTED]",
  );
  redacted = redacted.replace(/\bfile:\/\/[^\n"'`,;)}\]]+/giu, "file://[redacted-path]");
  redacted = redacted.replace(/\b[A-Za-z]:[\\/][^\n"'`,;)}\]]+/gu, "[redacted-path]");
  redacted = redacted.replace(/(^|[\s("'=])\\\\[^\n"'`,;)}\]]+/gu, "$1[redacted-path]");
  redacted = redacted.replace(
    /(^|[\s("'=:{`])\/(?:[^\s/]+\/)+[^\n"'`,;)}\]]+/gu,
    "$1[redacted-path]",
  );
  redacted = redacted.replace(
    /(^|[\s("'=:{`])\/(?![\/\s])[^\s"'`,;)}\]]+/gu,
    "$1[redacted-path]",
  );
  return redacted.slice(0, 512) || "Research-to-work CLI failed";
}

export async function executeResearchToWork(
  args: ResearchToWorkCliArgs,
  options: Pick<RunCliOptions, "createRuntime" | "environment" | "trustedAuth"> = {},
): Promise<Record<string, unknown>> {
  const payload = args.inputFile ? readJsonPayload(args.inputFile) : undefined;
  const projectId = projectIdFor(args, payload);
  const createRuntime = options.createRuntime ?? ((runtimeOptions) => createCliRuntime(runtimeOptions));
  const runtime = await createRuntime({
    vaultPath: args.vaultPath,
    ...(args.command === "inspect" ? { readOnly: true } : {}),
    ...(options.environment ? { environment: options.environment } : {}),
    ...(options.trustedAuth ? { trustedAuth: options.trustedAuth } : {}),
  });
  try {
    await runtime.ready;
    const receiptStore = createResearchToWorkReceiptStore(args.vaultPath, projectId);
    const promotionAuth = options.trustedAuth
      ?? runtime.context?.config?.collaboration
      ?? { actor: options.environment?.VAULT_MIND_ACTOR ?? 'untrusted-cli', role: 'agent' };
    const coordinator = createResearchToWorkCoordinator(
      runtime.catalog,
      receiptStore,
      promotionAuth,
    );
    const result = await invokeCoordinator(coordinator, args, payload);
    // Receipt fields are safe, bounded flow metadata. Flatten them for the
    // shell-facing contract while retaining the coordinator result object.
    return result.receipt ? { ...result, ...result.receipt } : { ...result };
  } finally {
    await runtime.dispose();
  }
}

function projectIdFor(
  args: ResearchToWorkCliArgs,
  payload: Record<string, unknown> | undefined,
): string {
  if (args.command === "start") {
    const project = payload?.projectId ?? payload?.project;
    if (typeof project !== "string" || !project.trim()) {
      throw new Error("start payload requires project or projectId");
    }
    return project;
  }
  const match = /^research-to-work\/([a-z0-9]+(?:-[a-z0-9]+)*)\//u.exec(args.flowId ?? "");
  if (!match) throw new Error("--flow-id must include its research-to-work project");
  return match[1]!;
}

function normalizeStartPayload(payload: Record<string, unknown>): ResearchToWorkStartInput {
  const source = payload.source && typeof payload.source === "object" && !Array.isArray(payload.source)
    ? payload.source as Record<string, unknown>
    : undefined;
  const projectId = payload.projectId ?? payload.project;
  const sourceId = payload.sourceId ?? source?.id ?? source?.input;
  const sourceRevision = payload.sourceRevision ?? source?.revision ?? source?.sourceRevision ?? "0";
  return {
    ...payload,
    projectId,
    sourceId,
    sourceRevision,
  } as ResearchToWorkStartInput;
}

async function invokeCoordinator(
  coordinator: ResearchToWorkCoordinator,
  args: ResearchToWorkCliArgs,
  payload: Record<string, unknown> | undefined,
): Promise<ResearchToWorkResult> {
  switch (args.command) {
    case "start": return coordinator.start(normalizeStartPayload(payload!));
    case "inspect": return coordinator.inspect(args.flowId!);
    case "decide": return coordinator.decide(args.flowId!, payload as ResearchToWorkDecisionInput);
    case "start-work": return coordinator.startWork(args.flowId!, payload as ResearchToWorkStartWorkInput);
    case "verify": return coordinator.verify(args.flowId!, payload as ResearchToWorkVerificationInput);
    case "promote": return coordinator.promote(args.flowId!, payload as ResearchToWorkPromotionInput);
    case "resume": return coordinator.resume(args.flowId!);
  }
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  options: RunCliOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  try {
    const args = parseArgs(argv);
    const result = await executeResearchToWork(args, options);
    stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    stderr.write(`${JSON.stringify(safeCliError(error, options.environment ?? process.env))}\n`);
    return 1;
  }
}

const isEntry = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
