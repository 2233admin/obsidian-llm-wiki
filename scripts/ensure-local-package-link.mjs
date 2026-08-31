import { lstatSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function isMissingPathError(error) {
  return error && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

function canonicalPath(path, label) {
  try {
    return realpathSync.native(path);
  } catch (error) {
    throw new Error(`Cannot resolve ${label} "${path}": ${errorMessage(error)}`, { cause: error });
  }
}

export function ensureLocalPackageLink(packageRoot, scope, packageName, targetRoot) {
  const dependencyRoot = join(packageRoot, "node_modules", scope);
  const dependencyLink = join(dependencyRoot, packageName);
  const expectedTarget = canonicalPath(resolve(targetRoot), "expected package root");

  let existingEntry;
  try {
    existingEntry = lstatSync(dependencyLink);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }

  if (existingEntry) {
    if (!existingEntry.isSymbolicLink()) {
      throw new Error(
        `Refusing to replace non-link local dependency entry "${dependencyLink}"; `
        + `expected a symlink/junction to "${expectedTarget}".`,
      );
    }

    let currentTarget;
    try {
      currentTarget = canonicalPath(dependencyLink, "local dependency link");
    } catch {
      currentTarget = undefined;
    }
    if (currentTarget === expectedTarget) return;

    rmSync(dependencyLink, { recursive: true, force: true });
  }

  mkdirSync(dependencyRoot, { recursive: true });
  symlinkSync(
    expectedTarget,
    dependencyLink,
    process.platform === "win32" ? "junction" : "dir",
  );
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  ensureLocalPackageLink(
    join(repositoryRoot, "packages", "visual-workspace"),
    "@obsidian-llm-wiki",
    "agent-wiki-contracts",
    join(repositoryRoot, "packages", "agent-wiki-contracts"),
  );
}
