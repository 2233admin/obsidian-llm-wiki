import { lstatSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, parse, resolve, sep } from "node:path";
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

function assertNoSymlinkAncestors(path, label) {
  const absolutePath = resolve(path);
  const { root } = parse(absolutePath);
  let currentPath = root;
  for (const segment of absolutePath.slice(root.length).split(sep)) {
    if (!segment) continue;
    currentPath = join(currentPath, segment);
    let stats;
    try {
      stats = lstatSync(currentPath);
    } catch (error) {
      if (isMissingPathError(error)) break;
      throw error;
    }
    if (stats.isSymbolicLink()) {
      throw new Error(`Refusing symlinked ${label} path "${currentPath}".`);
    }
  }
}

function ensurePackageLink(packageRoot, scope, packageName, targetRoot, rejectRegularEntry) {
  const dependencyRoot = join(packageRoot, "node_modules", scope);
  const dependencyLink = join(dependencyRoot, packageName);
  assertNoSymlinkAncestors(dependencyRoot, "local dependency");
  const expectedTarget = canonicalPath(resolve(targetRoot), "expected package root");

  let existingEntry;
  try {
    existingEntry = lstatSync(dependencyLink);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }

  if (existingEntry) {
    if (!existingEntry.isSymbolicLink()) {
      if (rejectRegularEntry) {
        throw new Error(
          `Refusing to replace non-link local dependency entry "${dependencyLink}"; `
          + `expected a symlink/junction to "${expectedTarget}".`,
        );
      }
      return;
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

export function ensureLocalPackageLink(packageRoot, scope, packageName, targetRoot) {
  ensurePackageLink(packageRoot, scope, packageName, targetRoot, true);
}

export function ensureNodeModuleLink(packageRoot, packageName, targetRoot) {
  const scope = packageName.startsWith("@") ? packageName.split("/", 1)[0] : "";
  const localName = scope ? packageName.slice(scope.length + 1) : packageName;
  ensurePackageLink(packageRoot, scope, localName, targetRoot, false);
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
