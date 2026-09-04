---
title: LLM Wiki-owned bounded learning model runtime
status: accepted
date: 2026-09-04
deciders:
  - codex
reviewed-by:
  - user
source: Socrates Pen learning remediation
---

# ADR-0005: LLM Wiki-owned bounded learning model runtime

## Context

Socrates learning needs evidence-bound model turns, durable receipts, bounded retries, and recoverable probe work. Delegating model execution to an external host would leave provider receipts, secret resolution, and retry identity outside the domain boundary.

## Decision

LLM Wiki owns the bounded learning model runtime boundary. The first supported transport is OpenAI-compatible HTTP. Model Runtime owns provider/model resolution, host-only secret resolution, timeout/cancellation/retry behavior, and model receipts. Learning owns the workflow receipt and references runtime receipts; Thread, Artifact, Usage, Write Policy, Project Memory, and Promotion remain owned by their existing governed domain services.

LearningService is the single coordination seam. MCP operations are thin authenticated entry points and must not call other operation handlers directly. Evidence failure, receipt conflict, provider uncertainty, stale revision, and policy denial fail closed.

## Consequences

- Learning can replay completed steps without repeating model calls or spend.
- Runtime and domain governance remain separately testable.
- Non-OpenAI-compatible providers require an explicit future adapter decision.
- Existing incomplete Socrates operation contracts require a versioned clean cutover; compatibility shims are not retained.

## Rejected alternative

External-host-owned model execution was rejected because it cannot provide one durable identity across model receipt, Primary Turn Artifact, Thread reference, Usage, and governed writeback recovery.
