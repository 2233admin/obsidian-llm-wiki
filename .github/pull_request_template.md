## Summary

<!-- What changed and why, in one short paragraph. -->

## Linked issue

<!-- Closes #N for an issue on the tracker that hosts this PR. Issues on the
other tracker (GitHub 2233admin/obsidian-llm-wiki for product specs, Gitea
Curry/obsidian-llm-wiki for infra and distribution) take "Relates to <full URL>".
Write "none" when there is no issue. -->

## Validation

<!-- Commands you ran and their results. Tick only what you ran; CI runs the
full set in .github/workflows/ci.yml. -->

- [ ] `cd mcp-server && npm ci && npm run typecheck && npm run verify:bundle && npm test`
- [ ] `cd obsidian-plugin && npm ci && npm run test && npm run typecheck && npm run build && npm run verify:bundle-boundary`
- [ ] `cd packages/settings-platform && bun test tests/` and `cd packages/agent-domain && npm ci && bun test tests/ && npm run typecheck`
- [ ] `python -m pytest tests/ --ignore=compiler/` and `python -m pytest compiler/tests/ -q`
- [ ] `cd compiler && ruff check . ../run_aide.py`
- [ ] `npx -y @fission-ai/openspec@1.6.0 validate --all --strict`

## Risk and rollback

<!-- What could break and how to revert. "Docs only" is a valid answer. -->
