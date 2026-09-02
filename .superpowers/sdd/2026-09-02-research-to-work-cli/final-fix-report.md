# Research-to-Work Final Fix Report

## Delivered

Commit `5e53ff8` (`fix: close research-to-work recovery and provenance gaps`) closes the final review findings for the filesystem-first research-to-work loop.

- `mcp-server/src/application/research-to-work.ts`
  - Durable failed-stage receipts and bounded recovery diagnostics.
  - Atomic receipt locking/CAS transitions.
  - Full governed query result returned by `start` while answer text is not persisted in receipts.
  - Idempotent decision/work transitions, stale-source/query guards, explicit fresh-process recovery, bounded citations, complete inspect reconstruction, and end-to-end provenance.
- `mcp-server/src/conversation/conversation.ts`
  - Deterministic idempotent decision capture keyed by an operation fingerprint.
- `mcp-server/src/project/project.ts`
  - Idempotent project issue creation keyed by the same operation fingerprint.
- `mcp-server/src/core/project-memory-operations.ts`
  - Citation target validation, bounded promotion citations/sources, promotion crash reconciliation, and complete promoted-note provenance.
- `mcp-server/src/core/project-knowledge-promotion.test.ts`
  - Evidence fixture required by citation target validation.
- `mcp-server/research-to-work-cli.js`
  - Rebuilt production CLI bundle.
- `docs/mcp-tools-reference.md`
  - Regenerated operation reference for new idempotency parameters.

Unrelated regenerated `mcp-server/vault-cli.js` drift was restored and is not part of the commit.

## Verification

- `npm --prefix mcp-server run rebuild` — passed.
- `npm --prefix mcp-server run verify:bundle` — passed; verified 5 generated bundles and tracked bundles are current.
- Focused research-to-work/promotion/conversation suite — 26 passed, 0 failed.
- `npm --prefix mcp-server run test:source` — 947 passed, 0 failed, 0 cancelled, 0 skipped (120 suites).

Expected environment warnings remain for unavailable optional adapters/tools (graphify, Hindsight, LightRAG, MemU, Obsidian, qmd, RAGAnything, pgvector); they do not fail the suite.
