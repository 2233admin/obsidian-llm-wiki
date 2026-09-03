import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FilesystemAdapter } from "../adapters/filesystem.js";
import { AdapterRegistry } from "../adapters/registry.js";
import { LegacyAgentRunnerAdapter, PythonEvaluateRunner } from "../agent/agent-runner-port.js";
import { LegacyCompileRunAdapter } from "../compile/compile-run-port.js";
import { CompileTrigger } from "../compile-trigger.js";
import { createSettingsService, resolveAgentModelProcessEnvironment } from "../settings/settings.js";
import { FsTransport } from "../connector/fs-transport.js";
import { FileVaultStore } from "../vault/store.js";
import { createApplicationRuntime, type ApplicationRuntime } from "./runtime.js";
import type { Logger, VaultMindConfig } from "../core/types.js";

export interface CliRuntimeOptions {
  vaultPath: string;
  environment?: NodeJS.ProcessEnv;
  compilerPath?: string;
  python?: string;
  trustedAuth?: {
    actor: string;
    role: "human" | "approver" | "admin";
  };
  readOnly?: boolean;
}

/**
 * Compose the same governed application runtime used by the MCP host, without
 * starting its file watchers or background schedulers. The CLI owns this
 * runtime for one command and disposes it before returning to the shell.
 */
export async function createCliRuntime(
  optionsOrVaultPath: CliRuntimeOptions | string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<ApplicationRuntime> {
  const options = typeof optionsOrVaultPath === "string"
    ? { vaultPath: optionsOrVaultPath, environment }
    : optionsOrVaultPath;
  const runtimeEnvironment = options.environment ?? process.env;
  const vaultPath = resolve(options.vaultPath);
  const store = new FileVaultStore(vaultPath);
  const filesystem = new FilesystemAdapter(vaultPath);
  const registry = new AdapterRegistry();
  let compileTrigger: CompileTrigger | undefined;
  let agentExecution: PythonEvaluateRunner | undefined;
  let vault: FsTransport | undefined;
  let cleanedUp = false;
  const cleanup = async (): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;
    let cleanupError: unknown;
    try {
      compileTrigger?.abort();
    } catch (error) {
      cleanupError ??= error;
    }
    try {
      agentExecution?.abort();
    } catch (error) {
      cleanupError ??= error;
    }
    try {
      vault?.close();
    } catch (error) {
      cleanupError ??= error;
    }
    try {
      await filesystem.dispose();
    } catch (error) {
      cleanupError ??= error;
    }
    if (cleanupError) throw cleanupError;
  };

  try {
    await filesystem.init();
    registry.register(filesystem);

    const compilerPath = options.compilerPath
      ? resolve(options.compilerPath)
      : resolveCompilerPath(dirname(dirname(fileURLToPath(import.meta.url))));
    const python = options.python ?? runtimeEnvironment.VAULT_MIND_PYTHON ?? runtimeEnvironment.PYTHON ?? "python";
    const settingsService = createSettingsService({
      vaultPath,
      pythonPath: python,
      compilerPath,
      environment: runtimeEnvironment,
    });
    compileTrigger = new CompileTrigger({
      vaultPath,
      compilerPath,
      python,
      vaultStore: store,
      autoCompile: false,
      // The CLI is a one-shot process. Legacy threshold mode avoids creating a
      // durable maintenance timer while preserving the normal compile port.
      schedulingMode: "legacy-threshold",
      environmentResolver: () => resolveAgentModelProcessEnvironment(settingsService, runtimeEnvironment),
    });
    const compileRunPort = new LegacyCompileRunAdapter(compileTrigger, { vaultPath });
    if (!options.readOnly) await compileRunPort.recover();
    compileTrigger.setRunScheduler(compileRunPort);

    agentExecution = new PythonEvaluateRunner({
      vaultPath,
      compilerPath,
      python,
      environmentResolver: () => resolveAgentModelProcessEnvironment(settingsService, runtimeEnvironment),
    });
    const agentRunnerPort = new LegacyAgentRunnerAdapter(agentExecution, { vaultPath });
    if (!options.readOnly) await agentRunnerPort.recover();
    vault = new FsTransport(vaultPath);
    const config: VaultMindConfig = {
      vault_path: vaultPath,
      collaboration: {
        actor: options.trustedAuth?.actor ?? runtimeEnvironment.VAULT_MIND_ACTOR ?? 'untrusted-cli',
        role: options.trustedAuth?.role ?? 'agent',
        enforce: false,
      },
    };
    const logger: Logger = {
      info: (message) => process.stderr.write(`[INFO] ${message}\n`),
      warn: (message) => process.stderr.write(`[WARN] ${message}\n`),
      error: (message) => process.stderr.write(`[ERROR] ${message}\n`),
    };

    if (!vault) throw new Error("CLI vault transport failed to initialize");
    return createApplicationRuntime({
      compileTrigger,
      compileRunPort,
      agentRunnerPort,
      registry,
      python,
      compilerPath,
      vaultPath,
      store,
      environment: runtimeEnvironment,
      settingsService,
      settingsOptions: {
        vaultPath,
        pythonPath: python,
        compilerPath,
        environment: runtimeEnvironment,
      },
      context: {
        vault,
        store,
        adapters: registry,
        config,
        logger,
        dryRun: false,
      },
      // No onWriteEffect: a CLI invocation must not start watcher/index work.
      onDispose: cleanup,
    });
  } catch (error) {
    try {
      await cleanup();
    } catch {
      // Preserve the bootstrap error; cleanup has still been attempted for every resource.
    }
    throw error;
  }
}

/** Resolve the compiler using the same environment/candidate convention as the MCP entrypoint. */
export function resolveCompilerPath(
  runtimeDirectory: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const configured = environment.LLMWIKI_COMPILER_PATH ?? environment.VAULT_MIND_COMPILER_PATH;
  if (configured?.trim()) return resolve(configured);
  const candidates = [
    resolve(runtimeDirectory, "../compiler"),
    resolve(runtimeDirectory, "../../compiler"),
    resolve(runtimeDirectory, "../../../compiler"),
    resolve(runtimeDirectory, "compiler"),
  ];
  return candidates.find((candidate) => existsSync(join(candidate, "kb_meta.py"))) ?? candidates[1]!;
}
