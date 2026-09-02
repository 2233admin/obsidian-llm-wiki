---
title: Supply-Chain Provenance for External Components
status: proposed
date: 2026-09-02
deciders: []
reviewed-by: []
source: obsidian-components-implementation-research review
tags:
  - architecture
  - supply-chain
  - security
---

# ADR-0004: Supply-Chain Provenance for External Components

## Context

When importing components from external sources (e.g., obsidian-components repository), we must establish trust boundaries. The `.components` artifacts contain executable code that runs within the vault-wiki environment. Without provenance controls, a compromised or malicious upstream could inject harmful code.

Three supply-chain decisions need to be formalized:

1. **Artifact opacity**: How `.components` artifacts are stored and referenced
2. **Envelope integrity**: How write operations are protected
3. **Stop conditions**: When to halt internalization

## Decision

### 1. Artifact Storage

Store `.components` artifacts as **opaque, hash-locked external-observation artifacts** — never as runtime wire formats.

- Artifacts are read-only observations of upstream state
- Each artifact is immutable once stored with its SHA-256 fingerprint
- Reference by hash, never by mutable path or version alias

### 2. Envelope Integrity

All write operations pass through a **manifest-plus-artifact envelope**:

```
{
  manifest: { source, size_limit, fingerprint },
  artifact: <opaque blob>,
  locks: { source_lock, size_limit, fingerprint }
}
```

Required checks:
- **Source lock**: Verify artifact origin matches declared source
- **Size limit**: Enforce maximum artifact size (2 MiB per current spec)
- **Fingerprint**: Verify SHA-256 matches manifest declaration

### 3. Stop Conditions

**Do not internalize** any component until the publisher provides ALL of:

1. **Plugin license**: Compatible license (MIT, Apache-2.0, BSD-2/3-Clause, ISC)
2. **Dependency audit**: No critical/high severity vulnerabilities
3. **Build provenance**: Reproducible build with documented toolchain

## Consequences

### Positive
- Prevents execution of unverified third-party code
- Provides audit trail for supply-chain incidents
- Enables safe experimentation with external components

### Negative
- Increases friction for adding new components
- Requires publisher cooperation (may delay adoption)
- Envelope validation adds latency to import operations

## Alternatives Considered

1. **Allow all with runtime sandboxing** — rejected: sandbox escapes are too risky
2. **Trust all npm-like ecosystem** — rejected: obsidian plugins have full vault access
3. **Manual review gate** — rejected: doesn't scale, creates bottleneck

## References

- `obsidian-components-implementation-research.md` — component type mapping
- `2026-08-27-components-internalization-design.md` — design spec sections 2, 3.1, 3.2, 13
- `packages/visual-workspace/src/template-import.ts` — current 2 MiB limits
- `packages/agent-wiki-contracts/src/template-manifest.ts` — `TemplateManifestV1` definition
