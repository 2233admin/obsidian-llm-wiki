---
type: issue
entity: project/obsidian-llm-wiki/issue/model-runtime-module-decision
state: done
review: reviewed
kind: question
id: obsidian-llm-wiki/model-runtime-module-decision
description: "Confirm intent for untracked mcp-server/src/agent-runtime/ module"
status: archived
priority: 3
mc-id: 01a06aee-d63b-7824-850b-11169be408bd
mc-identifier: CERE-301
mc-project-id: 8f7b4dd2-710a-4be9-8faf-db9345c5e9c4
mc-revision: "1"
mc-status: done
---

# model-runtime module decision

Product area: MCP server / Agent runtime.

## Finding (from 2026-09-04 incremental inspection)

`mcp-server/src/agent-runtime/` contains:
- `model-runtime.ts` (24k, created 2026-09-04 07:15)
- `model-runtime.test.ts` (11k, created 2026-09-04 07:40)

This directory has been untracked for 2+ days. No commit has been made.

## Options

1. **Commit as work-in-progress** — Stage the module for review
2. **Remove** — Not intended, clean up
3. **Move to inbox** — `00-Inbox/AI-Output/` pending review
4. **Add to .gitignore** — Intentionally local-only

## Exit criteria

- [x] Decision made and acted upon
- [x] Module retained and committed on the feature branch for review
- [x] Generated build artifacts remain ignored

## Resolution

- Decision: retain and promote mcp-server/src/agent-runtime/ into tracked source; do not remove, move, or re-ignore it.
- The runtime is production-wired through mcp-server/src/learning/socrates.ts and compiles with the MCP server build.
- Its source tests cover provider requests, streaming, credentials, failure classification, idempotency, retry, usage events, and receipt persistence.
- The source and test are included in this feature-branch change; no PR or push is in scope.
