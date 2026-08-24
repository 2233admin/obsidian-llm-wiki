import { accessSync, constants, existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import type {
  CapabilityCheck,
  CapabilityHealth,
} from "../../../packages/agent-wiki-contracts/dist/src/index.js";
import {
  capabilityChecksFromProfileIssues,
  type KnowledgeAdapterProfileIssue,
  type KnowledgeAdaptersRuntimeProfile,
} from "../adapters/settings-runtime.js";
import { CapabilityHealthRegistry } from "./registry.js";
import type { CapabilityProbeContext, CapabilityRegistry } from "./types.js";

export interface FoundationCapabilityRegistryOptions {
  vaultPath?: string;
  compilerPath?: string;
}

function check(
  id: string,
  state: CapabilityCheck["state"],
  summary: string,
  detail?: string,
): CapabilityCheck {
  return { id, state, summary, ...(detail ? { detail } : {}) };
}

function baseHealth(
  id: string,
  version: string,
  displayName: string,
  required: boolean,
  state: CapabilityHealth["state"],
  summary: string,
  checks: readonly CapabilityCheck[],
): CapabilityHealth {
  return {
    id,
    version,
    state,
    displayName,
    summary,
    required,
    checks,
    observedAt: new Date().toISOString(),
  };
}

export function projectProfileHealth(
  id: string,
  displayName: string,
  enabled: boolean,
  valid: boolean,
  issues: readonly KnowledgeAdapterProfileIssue[],
  required: boolean,
): CapabilityHealth {
  if (!enabled) {
    return baseHealth(
      id,
      "1",
      displayName,
      required,
      "disabled",
      "Capability is disabled by settings.",
      [check("enablement", "skipped", "Capability is disabled by settings.")],
    );
  }

  if (!valid) {
    const checks = capabilityChecksFromProfileIssues(issues);
    return baseHealth(
      id,
      "1",
      displayName,
      required,
      "degraded",
      "Capability settings are invalid or incomplete.",
      checks.length > 0 ? checks : [check("profile", "fail", "Capability runtime profile is invalid.")],
    );
  }

  return baseHealth(
    id,
    "1",
    displayName,
    required,
    "available",
    "Capability runtime profile is valid and enabled.",
    [check("profile", "pass", "Capability runtime profile is valid.")],
  );
}

function pathIsReadable(path: string | undefined): boolean {
  if (!path || !existsSync(path)) return false;
  try {
    accessSync(path, constants.R_OK);
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function filesystemHealth(options: FoundationCapabilityRegistryOptions, context: CapabilityProbeContext): CapabilityHealth {
  const vaultPath = options.vaultPath
    ?? context.environment.VAULT_MIND_VAULT_PATH
    ?? context.environment.VAULT_BRIDGE_VAULT;
  const available = pathIsReadable(vaultPath);
  return baseHealth(
    "filesystem",
    "1",
    "Vault filesystem",
    true,
    available ? "available" : "unavailable",
    available ? "Resolved vault path is readable." : "Resolved vault path is missing or unreadable.",
    [check("vault-path", available ? "pass" : "fail", available ? "Vault path exists and is readable." : "Vault path is missing or unreadable.")],
  );
}

function compilerDirectory(options: FoundationCapabilityRegistryOptions, context: CapabilityProbeContext): string | undefined {
  const configured = options.compilerPath
    ?? context.environment.LLMWIKI_COMPILER_PATH
    ?? context.environment.VAULT_MIND_COMPILER_PATH;
  if (configured?.trim()) return resolve(configured);
  if (!context.runtimeDirectory) return undefined;
  const candidates = [resolve(context.runtimeDirectory, "../compiler"), resolve(context.runtimeDirectory, "../../compiler")];
  return candidates.find((candidate) => existsSync(join(candidate, "kb_meta.py")));
}

function compilerHealth(options: FoundationCapabilityRegistryOptions, context: CapabilityProbeContext): CapabilityHealth {
  const directory = compilerDirectory(options, context);
  const script = directory && join(directory, "kb_meta.py");
  const available = Boolean(script && existsSync(script));
  return baseHealth(
    "compiler",
    "1",
    "Knowledge compiler",
    false,
    available ? "available" : "unavailable",
    available ? "Compiler entrypoint is available." : "Compiler entrypoint kb_meta.py is absent.",
    [check("kb-meta", available ? "pass" : "fail", available ? "kb_meta.py is present." : "kb_meta.py is absent.")],
  );
}

export function createFoundationCapabilityRegistry(
  options: FoundationCapabilityRegistryOptions = {},
): CapabilityRegistry {
  const registry = new CapabilityHealthRegistry();
  registry.register({
    id: "filesystem",
    version: "1",
    displayName: "Vault filesystem",
    required: true,
    probe: async (context) => filesystemHealth(options, context),
  });
  registry.register({
    id: "compiler",
    version: "1",
    displayName: "Knowledge compiler",
    required: false,
    probe: async (context) => compilerHealth(options, context),
  });
  registry.register({
    id: "memu",
    version: "1",
    displayName: "MemU",
    required: false,
    probe: async (context) => {
      const profile = context.runtimeProfile.memu;
      return projectProfileHealth("memu", "MemU", profile.enabled, profile.valid, profile.issues, false);
    },
  });
  registry.register({
    id: "graph",
    version: "1",
    displayName: "Graphify",
    required: false,
    probe: async (context) => {
      const profile = context.runtimeProfile.graphify;
      return projectProfileHealth("graph", "Graphify", profile.enabled, profile.valid, profile.issues, false);
    },
  });
  registry.register({
    id: "embedding",
    version: "1",
    displayName: "Embedding profiles",
    required: false,
    probe: async (context) => {
      const profile = context.runtimeProfile.embeddings;
      return projectProfileHealth("embedding", "Embedding profiles", true, profile.valid, profile.issues, false);
    },
  });
  return registry;
}

export type FoundationCapabilityRuntimeProfile = KnowledgeAdaptersRuntimeProfile;
