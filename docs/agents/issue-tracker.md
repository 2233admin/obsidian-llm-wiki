# Issue Tracker

## Source of truth

This repository uses the Work-OS issue notes as the canonical local issue
state. The `k-atana` project is synchronized with Multica through the
supported `project.mc.sync` adapter and the `multica` CLI.

- Local issues: `01-Projects/<project>/issues/<slug>.md`
- Local project: `k-atana`
- Multica project UUID: `8f7b4dd2-710a-4be9-8faf-db9345c5e9c4`
- Sync receipt: `01-Projects/<project>/sync-receipts/multica-last.json`
- Derived board: `01-Projects/<project>/board.md`

Do not use the supplied Gitea URL as the active issue-tracker endpoint for
these skills. The Multica adapter is the supported integration boundary.

## Sync workflow

Use `project.mc.sync` rather than an undocumented HTTP client:

```text
project.mc.sync
  project=k-atana
  multica_project_id=8f7b4dd2-710a-4be9-8faf-db9345c5e9c4
  direction=bidirectional
  lang=zh
```

Use `direction=pull` to import or refresh Multica issues locally. Use
`direction=push` to update already-mapped Multica issues from local notes.
Use `direction=bidirectional` only when both sides need synchronization.

An optional `issue_identifier` such as `CERE-269` limits `push` or
`bidirectional` synchronization to one mapped issue.

## Mapping and safety rules

Pulled issues carry these mapping fields:

- `mc-id`
- `mc-identifier`
- `mc-project-id`
- `mc-revision`
- `mc-fingerprint`
- `mc-status`
- `mc-assignee-id`

Never remove or hand-edit mapping fields unless repairing a documented
migration. Unmapped local issues are not created remotely implicitly.

Bidirectional synchronization reports a conflict when both the local
fingerprint and the stored Multica revision changed. Resolve the conflict
explicitly before retrying; never overwrite either side blindly.

The sync writes bounded success/error counts, timestamps, and conflicts to
the sync receipt. Inspect the receipt before claiming synchronization
completed successfully.

Do not place Multica credentials or tokens in the repository, issue notes,
sync receipts, or command output.

