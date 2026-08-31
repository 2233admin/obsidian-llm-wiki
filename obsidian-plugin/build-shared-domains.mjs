import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureLocalPackageLink, ensureNodeModuleLink } from "../scripts/ensure-local-package-link.mjs";

const pluginRoot = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(pluginRoot, "..");
const tsc = join(pluginRoot, "node_modules", "typescript", "bin", "tsc");
const typeRoots = join(pluginRoot, "node_modules", "@types");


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
