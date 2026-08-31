import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(pluginRoot, "..");
const tsc = join(pluginRoot, "node_modules", "typescript", "bin", "tsc");
const typeRoots = join(pluginRoot, "node_modules", "@types");

function ensureNodeModuleLink(packageRoot, packageName, targetRoot) {
  const dependencyLink = join(packageRoot, "node_modules", packageName);
  if (existsSync(dependencyLink)) return;
  mkdirSync(dirname(dependencyLink), { recursive: true });
  symlinkSync(targetRoot, dependencyLink, "junction");
}

function ensureLocalPackageLink(packageRoot, scope, packageName, targetRoot) {
  const dependencyRoot = join(packageRoot, "node_modules", scope);
  const dependencyLink = join(dependencyRoot, packageName);
  if (existsSync(dependencyLink)) return;
  mkdirSync(dependencyRoot, { recursive: true });
  symlinkSync(targetRoot, dependencyLink, "junction");
}
for (const domain of ["agent-wiki-contracts", "settings-platform", "agent-domain", "visual-workspace", "problem-intake"]) {
  const domainRoot = join(repositoryRoot, "packages", domain);
  rmSync(join(domainRoot, "dist"), { recursive: true, force: true });
  if (domain === "visual-workspace") {
    ensureLocalPackageLink(
      domainRoot,
      "@obsidian-llm-wiki",
      "agent-wiki-contracts",
      join(repositoryRoot, "packages", "agent-wiki-contracts"),
    );
  }
  const result = spawnSync(process.execPath, [
    tsc,
    "-p",
    join(domainRoot, "tsconfig.build.json"),
    "--typeRoots",
    typeRoots,
  ], { cwd: pluginRoot, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
const mcpRoot = join(repositoryRoot, "mcp-server");
ensureLocalPackageLink(
  mcpRoot,
  "@obsidian-llm-wiki",
  "agent-wiki-contracts",
  join(repositoryRoot, "packages", "agent-wiki-contracts"),
);
ensureLocalPackageLink(
  mcpRoot,
  "@obsidian-llm-wiki",
  "visual-workspace",
  join(repositoryRoot, "packages", "visual-workspace"),
);
for (const dependency of ["@electric-sql/pglite", "@modelcontextprotocol", "pg", "ws"]) {
  ensureNodeModuleLink(
    mcpRoot,
    dependency,
    join(pluginRoot, "node_modules", dependency),
  );
}
ensureNodeModuleLink(mcpRoot, "@types", typeRoots);
