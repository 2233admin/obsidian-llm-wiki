# Local project management

LLM Wiki includes a local Linear-style project management surface under the `project.*` MCP namespace.

Every Project has one canonical logical identity, `project/<lowercase-kebab-slug>`. The shared registry record is `Projects/<slug>.md`; the current Work-OS remains under `01-Projects/<slug>/`, project knowledge remains under `10-Projects/<slug>/`, and machine-local workspace bindings remain under `.vault-mind/local-bindings.json`. These roots are joined by Project ID, not by treating a repository or directory as the Project.

The `project.*` tools are a **thin adapter over the work-OS** (the Python compiler's `work_protocol` / `work_driver` / `currency` brain): the single source of truth is the work-OS issue notes, and the MCP layer simply maps tool params to those notes and renders the Kanban board from them. There is **no separate docket store** — the previous `10-Projects/<project>/docket/**` store has been removed.

> **One source of truth.** Issue state lives in `01-Projects/<project>/issues/<slug>.md`. The board is a derived, regenerable view (never a source). The TS board renderer is proven byte-equal to `python kb_meta.py work board` by `mcp-server/src/project/parity.test.ts`.

## What it gives you

```text
work-OS issue notes (state + review + blocked-by)
  -> Markdown files under 01-Projects/<project>/issues/
  -> Obsidian Kanban board rendered on demand (Backlog/Todo/In Progress/Blocked/Done/Canceled)
  -> blocked-by dependency edges (Blocked lane derived, like has_unresolved_blocker)
  -> query.unified / vault.search visibility
  -> review / promotion through the normal work-OS protocol (reviewed vs draft)
```

## Vault layout

For Project ID `project/alpha`, `project.init` creates the shared registry record, the Work-OS anchor, and an empty issues folder:

```text
Projects/alpha.md                       # shared Project Registry record
01-Projects/alpha/_project.md      # work-OS project anchor note
01-Projects/alpha/issues/          # one <slug>.md per issue (created by issue.create)
```

No docket folders, no seeded `board.md` — the board is derived on demand from the issue notes.
`project.issue.list` and `project.board.get` rescan the Work-OS notes on every call and return a stable `sourceRevision` plus `refreshedAt`. If a derived `board.md` already exists, issue-note changes refresh that file after the watcher debounce; the file remains a projection, never ticket truth.

## Work-OS issue schema

Issue files live at:

```text
01-Projects/<project>/issues/<slug>.md
```

with rhizome-compliant work-OS frontmatter (deterministic key order):

```yaml
---
type: issue
entity: project/alpha/issue/build-local-linear
state: todo            # workflow axis: backlog|todo|in-progress|done|canceled (NEVER 'blocked'; it is derived)
review: reviewed       # review axis: authoritative iff != draft (reviewed or absent); draft = candidate
kind: knowledge-task
id: alpha/build-local-linear   # two lowercase-kebab segments: ^[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*$
description: Build local Linear   # one line, <=200 chars
status: active         # rhizome lifecycle: active|frozen|archived (SEPARATE from the review axis)
priority: 2            # int 0..4 (1=urgent .. 4=low, 0/absent=none)
blocked-by: [project/alpha/issue/other]   # ENTITY refs, never note-ids/ISSUE-N
assignee: codex
last-verified: 2026-06-27
---

Build local Linear
```

The **body's first non-blank line is the Kanban card label** (defaults to the issue title).

### Workflow axis (`state`)

`state` is normalized through the work-OS `work_state` rules (canonical pass-through plus legacy mapping: `open->todo`, `in progress->in-progress`, `completed/done/closed->done`, `cancelled/canceled/archived->canceled`, `active->in-progress`, `paused->todo`, `planned->backlog`). `issue.create`/`issue.update` also accept these words but always **persist a canonical state**.

| state | board lane |
|---|---|
| `backlog` | Backlog |
| `todo` | Todo |
| `in-progress` | In Progress |
| (derived) | Blocked — a `todo`/`in-progress` item whose `blocked-by` head is not `done` |
| `done` | Done |
| `canceled` | Canceled |

### Priority

`priority` is stored as an int `0..4` (`PRIORITY_RANK = {1:0,2:1,3:2,4:3,0:4}`; missing/none sorts last). For back-compat, `issue.create`/`issue.update` also accept the words `urgent/high/medium/low/none` and map them to `1/2/3/4/0`, but the file always stores the int so board ordering matches the Python renderer.

### Review axis (`review`)

`review` is the authoritative gate, read first and falling back to legacy `status`: `reviewed` (or absent) → authoritative (listed + on the board); `draft` → candidate (excluded). This is separate from the rhizome `status: active|frozen|archived` lifecycle, which lives on the same note.

## Project anchor note

`01-Projects/<project>/_project.md`:

```yaml
---
type: project
entity: project/alpha
kind: knowledge-task
id: alpha/project
description: Work-OS project alpha
status: active
last-verified: 2026-06-27
---
```

The container note is **excluded from board cards** (`board_columns` skips `type: project`).

## Dependencies

`project.issue.link` edits the only persisted edge, `blocked-by` (a list of **entity** refs):

- `blocks` → adds the source entity to the **target's** `blocked-by`.
- `blocked_by` → adds the target entity to the **source's** `blocked-by`.
- `relates` → derive-only in the work-OS (the `related` graph is the symmetric closure of `blocked-by`); nothing is persisted and the tool returns a soft notice.

## MCP tools

| Tool | Purpose |
|---|---|
| `project.init` | Create the work-OS project anchor (`_project.md`) and an empty `issues/` folder. |
| `project.registry.list` | List shared Project IDs and registry diagnostics. |
| `project.registry.get` | Resolve a Project ID, registered alias/slug, or local binding and return the registry record. |
| `project.context.resolve` | Return canonical domain roots, binding health, projections, and diagnostics. |
| `project.context.doctor` | Diagnose anchors, aliases, stale bindings, orphan roots, cross-runtime identity drift, and compatibility usage. |
| `project.hub.get` | Compose the read-only Project Hub across registry, work, knowledge, runtime, settings, capabilities, workspace, and integrations. |
| `project.migration.inventory` / `project.migration.plan` | Inventory and plan without modifying bytes. |
| `project.migration.apply` / `project.migration.restore` | Explicit, write-policy-guarded, hash-checked migration or restoration; both preview by default. |
| `project.issue.create` | Create `issues/<slug>.md` with work-OS frontmatter (default `state: todo`, `review: reviewed`). |
| `project.issue.list` | List **authoritative** issues (drafts excluded), filterable by `state`/`assignee`. |
| `project.issue.get` | Read one issue (parsed view + raw content) by `slug`. |
| `project.issue.update` | Update `state`/`review`/`priority`/`assignee`/`blocked_by`/`description`/`body`; bumps `last-verified`. |
| `project.issue.link` | Edit `blocked-by` dependency edges (entity refs). |
| `project.comment.add` | Append a comment to a sibling `issues/<slug>.comments.md` (does not affect the board/index). |
| `project.board.get` | Render the work-OS Kanban board (parity with `python kb_meta.py work board`). |

## Example flow

```text
project.init project=alpha
project.issue.create project=project/alpha title="Build local Linear" priority=2 state=todo
project.comment.add project=alpha slug=build-local-linear body="Smoke test passed"
project.issue.update project=alpha slug=build-local-linear state=done
query.unified query="Build local Linear" adapters=["filesystem", "kanban"]
```

## External Project Tracker projections

GitHub, Gitea, Linear, and Plane are projections of reviewed local Work Items. The Markdown issue under `01-Projects/<project>/issues/` remains canonical: an inbound remote change becomes a draft candidate, while an outbound change is first produced as a pure plan and is mutated only by explicit apply after configuration, reviewed-head, deadline, redirect, and conflict checks pass.

Tracker configuration lives under `providers.project_tracker.*`, independently from `providers.host_capability.*`. A Project binding remains credential-free and may contain provider-specific identity data. For Plane:

```json
{
  "provider": "plane",
  "workspace_slug": "xart",
  "project_id": "9e7355e2-...",
  "state_type_ids": {
    "backlog": "workspace-state-uuid",
    "unstarted": "workspace-state-uuid",
    "started": "workspace-state-uuid",
    "completed": "workspace-state-uuid",
    "canceled": "workspace-state-uuid"
  }
}
```

`workspace_slug` and `project_id` are required for Plane create or update. Plane state IDs are workspace-specific, so LLM Wiki never infers them: when a state mapping is absent, the outgoing payload omits `state` and the plan reports `needs-mapping`. Plane uses `X-API-Key` and the current `/api/v1/workspaces/{workspace_slug}/projects/{project_id}/work-items/` resource on Cloud or a configured self-hosted endpoint. Multi-device installations share the canonical Project ID and reviewed projection provenance, but each device resolves its own Settings Secret Reference and machine-local binding.

Create apply is replay-safe after a provider success has been recorded. Before the first GitHub, Gitea, Plane, or Linear create request, LLM Wiki writes a non-secret pending claim under `01-Projects/<project>/projection-receipts/`. A successful response must provide a bounded remote object ID and revision; the claim is then atomically replaced by canonical JSON binding the Project entity, target, provider, credential-free binding digests, Settings snapshot, reviewed-head digest, and create-plan digest to that remote identity. An exact replay returns the stored ID/revision with `idempotentReplay: true` and performs no network mutation. Binding, Settings, reviewed-head, provider, or plan-semantic drift fails closed, which also prevents a second device with divergent projection context from silently creating another remote item.

This is not a claim of provider-side exactly-once delivery. If the provider accepted a create but the client lost the response or was interrupted before the success receipt became durable, LLM Wiki cannot prove the remote outcome. The pending receipt remains `outcome-unknown`, automatic replay is blocked, and the remote item must be reconciled and promoted into canonical origin metadata before retrying; LLM Wiki never guesses that an unknown response was safe to POST again.

## Multica / Ceres K4ta synchronization

The active MC integration uses the supported `multica` CLI rather than an undocumented HTTP client. `project.mc.sync` can pull a complete MC project, push edits for mapped local issues, or run both directions:

```text
project.mc.sync
  project=k-atana
  multica_project_id=8f7b4dd2-710a-4be9-8faf-db9345c5e9c4
  direction=bidirectional
  issue_identifier=CERE-269  # optional; constrain push/bidirectional to one issue
  lang=zh
```

Pulled issues are written to `01-Projects/<project>/issues/<identifier>.md` and carry `mc-id`, `mc-identifier`, `mc-project-id`, `mc-revision`, and `mc-fingerprint` mapping fields. The sync writes `board.md` beside the project anchor in the native Obsidian Kanban format, so the imported issues appear in the same Backlog/Todo/In Progress/Blocked/Done/Canceled lanes. Each run also overwrites `01-Projects/<project>/sync-receipts/multica-last.json` with bounded success/error counts, timestamps, conflicts, orphans, and the latest board path; it stores only a bounded failure class, never issue bodies or CLI output.
When the MCP runtime supplies a `VaultStore`, synchronization and derived-board scans enumerate and read notes through that store; the filesystem path is only the compatibility fallback when no store is provided.

`bidirectional` sync never overwrites simultaneous edits. It reports a conflict when both the local fingerprint and the stored MC revision have changed. Unmapped local issues are not created remotely implicitly; only issues with an `mc-id` mapping are pushed.
Local edits to a mapped assignee ID are pushed; clearing an existing assignee is reported as a conflict because the supported CLI exposes no verified unassign operation.

## Boundaries
- This is not a cloud backend and does not run a scheduler.
- The source of truth is the work-OS Markdown notes in the vault.
- `project.issue.list` and `project.board.get` are live reads over that source; clients must compare `sourceRevision` when deciding whether a cached projection is stale.
- The Kanban board is a derived view (regenerable; safe to gitignore) and stays in the obsidian-kanban plugin format. An existing `board.md` is refreshed from issue-note changes, but it is not authoritative.
- The board is rendered **TS-only** — no Python subprocess is invoked by the server.
- Reviewed durable knowledge should still move through `20-Decisions/`, `30-Architecture/`, or `40-Runbooks/`.

## Obsidian visual exports

Use `project.canvas.export` to create `01-Projects/<project>/views/project-map.canvas`. The Canvas contains a project text card, state groups, issue file cards, and `blocks` edges derived from `blocked-by`.

Use `project.base.export` to create `01-Projects/<project>/views/issues.base`. The Base filters to `01-Projects/<project>/issues/` and renders a table of the work-OS frontmatter fields (`entity`, `state`, `review`, `priority`, `assignee`, `blocked-by`, `last-verified`, `id`, `description`).

Both tools default to `dryRun=true`, support `overwrite=true`, and only generate view files. They do not rewrite issue notes or parse user-edited Canvas files.

## Agent Workflow Integration Issues

When an external workflow project requires executable obsidian-llm-wiki work, create or update a work-OS issue under:

```text
01-Projects/<project>/issues/<slug>.md
```

Use this for implementation or validation work such as provider integration, source-registration behavior, host instruction changes, workflow migration, or regression checks. Use Source Notes for durable external inputs, and use agent draft folders for unreviewed analysis.

Claude Code and Codex must not create `10-Projects/<project>/docket/**` for new work. That path is retired even if older skill text still mentions docket. Current project state is the work-OS issue note plus derived board/canvas/base views.

## Compatibility and migration

Bare names and aliases remain temporary public-boundary compatibility inputs. Every successful compatibility read is counted by operation and Project ID and appears in `project.context.doctor`. Set `LLMWIKI_PROJECT_COMPATIBILITY=disabled` in a release gate to reject them and require canonical Project IDs. The deprecated `vault.project` operation may update only an already-registered Project and cannot implicitly create a new Project; use `project.init` for creation.

Layout migration is always planned first. `project.migration.apply apply=true` performs atomic canonical writes and records resumable backups and a manifest under `.vault-mind/project-migrations/`. `project.migration.restore` previews by default and requires `apply=true` to restore. Retired docket inputs may migrate only into `01-Projects/<slug>/issues/`.

For the shared host workflow contract, see `docs/AGENT_WORKFLOW_INTEGRATION.md`.
