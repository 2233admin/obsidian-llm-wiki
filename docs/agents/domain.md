# Domain Docs

How engineering skills should consume this repository's domain documentation
when exploring the codebase.

## Before exploring, read these

- `CONTEXT.md` at the repository root.
- Relevant decisions under `docs/adr/`.
- For ingest, memory, source registration, or workflow integration:
  `docs/AGENT_WORKFLOW_INTEGRATION.md`, `docs/MEMORY_GOVERNANCE.md`,
  `docs/INGEST.md`, and `docs/LOCAL_PROJECTS.md`.

If a referenced file does not exist, proceed without creating it solely for
setup.

## File structure

This is a single-context repository:

```text
/
├── CONTEXT.md
├── docs/adr/
├── packages/*/src/
├── mcp-server/src/
└── obsidian-plugin/src/
```

The repository has multiple packages, but they share one domain vocabulary
and one root context document. Do not invent package-local domain contexts
unless the project explicitly adopts a multi-context layout.

## Use the glossary vocabulary

When naming a domain concept in an issue, refactor proposal, hypothesis, or
test, use the term defined in `CONTEXT.md`. Do not replace canonical terms
with synonyms that the glossary explicitly avoids.

If a required concept is absent from the glossary, treat that as a domain
documentation gap and surface it for `/domain-modeling`.

## Flag ADR conflicts

If proposed work contradicts an existing ADR, identify the ADR explicitly
before proceeding. Do not silently override an established decision.

