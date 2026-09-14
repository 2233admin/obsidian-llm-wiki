---
type: issue
entity: project/obsidian-llm-wiki/issue/residual-c7-citation-target-validation
state: done
review: reviewed

kind: bug
id: obsidian-llm-wiki/residual-c7-citation-target-validation
description: "start does not validate all returned citation targets"
status: archived

priority: 2
mc-id: 01a06aee-d0fd-73d1-9280-f78692559afe
mc-identifier: CERE-300
mc-project-id: 8f7b4dd2-710a-4be9-8faf-db9345c5e9c4
mc-revision: "1"
mc-status: done

---

# C7: Citation target validation missing

Product area: Agent workflow / Start / Citation.

## Finding (from 2026-09-03 security review)

`start` does not validate all returned citation targets. Citation targets returned by the start process may reference invalid or inaccessible resources.

## Exit criteria

- [x] All citation targets validated on return
- [x] Invalid targets surface as errors, not silently ignored
- [x] Regression test confirms validation


## Related

- C5: Crash reconciliation metadata inconsistency
- C6: Inspect omits stale/missing diagnostics


## Resolution

- Strict target validation is implemented in mcp-server/src/application/research-to-work.ts.
- Every returned citation target is read before receipt persistence; remote, credential-bearing, and missing targets fail closed.
- Regression coverage is in mcp-server/src/application/research-to-work.test.ts.
- Targeted compiled source tests passed with 42 tests and 0 failures.
