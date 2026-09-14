---
type: issue
entity: project/obsidian-llm-wiki/issue/residual-c6-inspect-missing-diagnostics
state: done
review: reviewed
kind: bug
id: obsidian-llm-wiki/residual-c6-inspect-missing-diagnostics
description: "Inspect omits required stale/missing prerequisite diagnostics"
status: archived
priority: 2
mc-id: 01a06aee-cc41-70e2-9011-924bedd7307d
mc-identifier: CERE-299
mc-project-id: 8f7b4dd2-710a-4be9-8faf-db9345c5e9c4
mc-revision: "1"
mc-status: done
---

# C6: Inspect omits stale/missing prerequisite diagnostics

Product area: Agent workflow / Inspect.

## Finding (from 2026-09-03 security review)

Inspect omits required stale/missing prerequisite diagnostics. When a prerequisite is stale or missing, the inspect output doesn't surface the appropriate diagnostic to alert the user.

## Exit criteria

- [x] Inspect surfaces stale prerequisite diagnostics
- [x] Inspect surfaces missing prerequisite diagnostics
- [x] User receives actionable diagnostic when prerequisites not met

## Related

- C5: Crash reconciliation metadata inconsistency
- C7: Citation target validation missing


## Resolution

- Validated adapter status diagnostics now travel through the host pipeline instead of being dropped with an empty findings list.
- Project Hub provider health stores the prerequisite health and diagnostic code, including absent, disabled, incompatible, capability-missing, runtime-failed, and privacy-blocked states.
- Host, pipeline, and Project Hub regression coverage passed: 18 tests, 0 failures.
