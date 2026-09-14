---
type: issue
entity: project/obsidian-llm-wiki/issue/residual-c5-crash-reconciliation-metadata
state: done
review: reviewed
kind: bug
id: obsidian-llm-wiki/residual-c5-crash-reconciliation-metadata
description: "Crash reconciliation returns metadata inconsistent with destination bytes"
status: archived
priority: 2
mc-id: 01a06aee-c80d-72c3-889e-3135b467acd5
mc-identifier: CERE-298
mc-project-id: 8f7b4dd2-710a-4be9-8faf-db9345c5e9c4
mc-revision: "1"
mc-status: done
---

# C5: Crash reconciliation metadata inconsistency

Product area: Agent workflow / Crash reconciliation.

## Finding (from 2026-09-03 security review)

Crash reconciliation returns metadata inconsistent with destination bytes. The crash recovery path may report success with a metadata state that doesn't reflect the actual bytes written to the destination.

## Exit criteria

- [x] Crash reconciliation metadata matches actual bytes written
- [x] Reconciliation verification confirms metadata/bytes alignment
- [x] Regression test covers this case

## Related

- C6: Inspect omits stale/missing diagnostics
- C7: Citation target validation missing


## Resolution

- Apply replay now returns apply=true and the completed destination paths in written.
- Restore replay now reports already-restored paths in restored while retaining the destination hash guard.
- Regression coverage asserts apply and restore replay metadata in compiler/tests/test_project_migration.py.
- Targeted Python migration tests passed: 22 tests, 0 failures.
