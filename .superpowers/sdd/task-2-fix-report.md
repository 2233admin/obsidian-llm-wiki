# Task 2 Fix Report

- status: `DONE_WITH_CONCERNS`
- commit hash: `bb886d5`
- commit: `fix: harden capability health projection`

## Fixes

- `CapabilityHealthRegistry.register()` now stores a frozen shallow snapshot of each descriptor. `list()` returns a frozen array containing those frozen snapshots, so caller mutation cannot alter registration order, duplicate detection, descriptor metadata, or subsequent health probes.
- Profile issue health checks now use fixed allowlisted summaries per known issue code, a fixed non-sensitive detail, and a generic fixed summary for unknown codes. Raw issue messages and keys are never projected into health output; issue codes remain the stable check IDs.

## Files changed

- `mcp-server/src/capabilities/registry.ts`
- `mcp-server/src/adapters/settings-runtime.ts`
- `mcp-server/src/capabilities/health.test.ts`
- `mcp-server/src/adapters/settings-runtime.test.ts`

Focused tests cover mutable descriptor snapshots, immutable list descriptors, duplicate detection and order, registry-level diagnostic redaction, unknown issue-code fallback, and preservation of stable issue IDs.

## Commands and results

All commands were run from `mcp-server` as required:

- `npm run typecheck` — **PASS**
- `npm run build` — **PASS**
- `npm test -- --test-name-pattern=capabilit` — **BLOCKED** by the host Bun shim after reaching the package test script. Exact output: `ϵͳ�Ҳ���ָ����·����` (system cannot find the specified path). No alternate test runner was used.

## Concerns

- Focused Bun tests could not execute in this Windows environment because the repository Bun shim is unavailable/broken. Typecheck and build pass.
- The pre-existing untracked `packages/agent-wiki-contracts/package-lock.json` and `.superpowers/sdd/*` files were not staged or changed by this fix.
- No plugin/UI/setup/Python/MCP tool files or dependencies were changed.
