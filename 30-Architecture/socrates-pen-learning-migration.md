---
type: architecture
entity: architecture/socrates-pen-learning-migration
status: accepted
last-verified: 2026-09-04
---

# Socrates Pen 学习工作流迁移方案

## 1. 范围与决策

本方案将 `xesws/socrates-pen` 的两类能力迁移到 LLM Wiki Agent/MCP 面：

1. 受证据约束的 primary learning session。
2. 受预算、租约、去重和恢复治理的 asynchronous deep probe。

本方案**不**复制上游 `pen/` 目录，不引入简单 Skill Pack，也不把上游 JSON store 作为第二套权威状态源。

已锁定的模型执行决策是：**LLM Wiki 自己执行模型调用**。这意味着 MCP Server 将拥有一个边界明确的 Agent model runtime，负责 provider resolution、secret resolution、请求/流式响应、取消、超时、重试和 model receipts；Thread、Artifact、Usage、Evidence、Write Policy 和 Promotion 仍由现有领域负责。

该决策已由 `docs/adr/0005-llmwiki-owned-learning-runtime.md`（ADR-0005）接受。本文件现在记录已接受的架构边界；product spine 中的相关模型执行 owner 表述需在后续文档切片中同步，但不再阻塞本迁移实现。

## 2. 来源对照

| Socrates Pen | LLM Wiki 对应边界 | 迁移原则 |
|---|---|---|
| `PenSession.messages` | Agent Domain `Thread` 只保存有序引用 | 完整回合保存为不可变 Artifact；Thread 只保存 artifact reference |
| `SYSTEM_PROMPT_TEMPLATE` modes | Agent Profile constitution、Context Envelope、学习 mode contract | mode 是版本化输入约束，不是权限边界 |
| `build_user_packet` | `context-envelope` + `query.answer` | 先编译上下文和 evidence snapshot，再锁 fingerprint |
| tutor tool loop | 新的 model runtime/tool policy seam | primary learning 默认无工具；任何写操作必须走现有 Write Policy |
| `read_first_block` | `core/write-policy.ts`、owner namespace、promotion quarantine | 保留读先于写，并由现有治理统一裁决 |
| `ProbeJob` | 新的 Learning Probe Job contract | 使用不可变 source/evidence snapshot，不读取漂移中的当前状态 |
| `SessionLedger` | 新的 bounded learning ledger/queue state | 预算、cooldown、cursor、lease、TTL 必须持久化、可恢复 |
| `DeepQuestion` pool | Artifact + session-scoped question projection | 只允许 validated question 进入 pool |
| 上游后台线程 | LLM Wiki bounded worker | 不复用无关的 generic Agent Run action 枚举 |
| 上游 writeback | `vault.writeAIOutput` + review/promotion | knowledge claim 默认 draft/review-required，不直接成为 durable truth |

已核实的本地基础包括：

- `packages/agent-domain/src/types.ts`：versioned Profile/Binding/Thread/Artifact/Memory contracts。
- `packages/agent-domain/src/context-envelope.ts`：四层 envelope、model lock、budget、fingerprint。
- `mcp-server/src/agent-domain/operations.ts`：Thread、Room、Context、Memory proposal operations。
- `mcp-server/src/usage/contracts.ts` 与 `mcp-server/src/usage/ledger.ts`：immutable/idempotent Usage ledger。
- `mcp-server/src/core/write-policy.ts`：exact targets、owner namespace、protected paths、audit。
- `mcp-server/src/workflow/output-governance.ts`：output class、quarantine、review-required、route receipts。
- `packages/settings-platform/src/service.ts` 与 `registry/v1.json`：`models.agent.*`、redacted model profile、Secret Reference。

## 3. Canonical data contract

### 3.1 Learning Session

```text
LearningSession/v1
  sessionId
  projectId
  agentId
  profileId + profileRevision
  bindingId + bindingRevision
  threadId
  optional workItemId
  optional workRunId
  mode
  status
  contextFingerprint
  modelLock
  budgetSnapshot
  createdAt
  lastActivityAt
```

约束：

- Profile、Binding、Project Context、Memory Revision、Settings Snapshot 必须是精确 revision。
- Thread 必须与同一 Project、Binding、Profile 相符。
- `contextFingerprint` 变化时拒绝继续使用旧 evidence 或写入旧 session。
- `modelLock` 固定 provider、model、context window、tokenizer 和 policy fingerprint；回合中不得漂移 provider/model。

### 3.2 Primary Turn Artifact

```text
LearningTurnArtifact/v1
  artifactId
  sessionId
  ordinal
  userInput
  userPacket
  mode
  assistantOutput
  citations[]
  evidenceFingerprint
  modelReceipt
  usageEventId
  outputClass
  provenance[]
  createdAt
  fingerprint
```

建议的 Usage 维度：

```text
kind      = model
operation = learning.chat
```

重复 idempotency key 必须返回原 receipt；同一 event id 对应不同 bytes 必须报 conflict。

### 3.3 Deep Probe Job

```text
LearningProbeJob/v1
  jobId
  sessionId
  sourceSnapshot
  evidenceSnapshot
  anchor
  atom
  chip
  userText
  latestReply
  bornRound
  configSnapshot
  budgetSnapshot
  cursor
  lease
  status
  resultArtifactId
  createdAt
  expiresAt
```

`sourceSnapshot` 和 `evidenceSnapshot` 必须是不可变输入，至少包含 source/handbook identity、anchor、citations、context fingerprint、probe config、budget snapshot 和 asked-question fingerprint。

### 3.4 Question Pool Item

```text
DeepQuestion/v1
  questionId
  sessionId
  text
  why
  axis
  grounding
  anchors[]
  alt?
  trigger?
  timing
  target
  depth
  atom
  bornRound
  seq
  state
  published
  fingerprint
```

状态：`pending | shown | clicked | dropped | expired`。

## 4. 生命周期与失败状态

```mermaid
stateDiagram-v2
    [*] --> open
    open --> evidence_bound: compile envelope + query.answer
    evidence_bound --> turn_running: start model turn
    evidence_bound --> stale: fingerprint mismatch
    turn_running --> turn_recorded: artifact + receipt + usage
    turn_running --> failed: provider/transport error
    turn_running --> denied: budget or policy denied
    failed --> evidence_bound: retry same immutable input
    stale --> evidence_bound: recompile context
    denied --> [*]

    turn_recorded --> probe_eligible: deterministic gate passes
    turn_recorded --> [*]: gate rejects
    probe_eligible --> probe_claimed: acquire session lease
    probe_eligible --> [*]: quota/cooldown/backlog denied
    probe_claimed --> probe_running: worker starts
    probe_claimed --> probe_eligible: claim conflict
    probe_running --> probe_validated: bounded response parses
    probe_running --> probe_failed: timeout/provider error
    probe_running --> probe_eligible: orphan lease recovery
    probe_validated --> pool_pending: slots/anchors/dedup pass
    probe_validated --> probe_dropped: unsafe or malformed output
    probe_failed --> probe_eligible: retry before deadline
    pool_pending --> shown: release by since cursor
    shown --> clicked: user selects
    shown --> expired: TTL reached
    shown --> dropped: user dismisses
    clicked --> turn_running: next primary turn

    turn_recorded --> draft: knowledge claim output
    draft --> review_required: quarantine
    review_required --> governed_apply: explicit approval
    governed_apply --> promoted: promotion receipt
    governed_apply --> denied: revision/owner/policy failure
```

必须 fail closed 的情况：stale fingerprint、provider/model lock drift、invalid citation、fabricated anchor、错误 line range、ambiguous source、malformed JSON、duplicate question、budget exhaustion、wrong owner namespace、protected path、unknown external outcome。

## 5. Runtime 分层

### 5.1 Model Runtime

新增的 runtime seam 应只负责：

- 从 `SettingsService.agentModelInvocationProfile()` 取得 redacted profile。
- 在 host-only last mile 解析 Secret Reference；Operation response 永不返回 secret。
- 统一 OpenAI-compatible request/response contract，provider-specific adapter 只处理协议差异。
- 支持非流式与流式响应、取消、bounded timeout、bounded retry。
- 记录 request/model/provider/latency/token/cost receipt；原始 prompt、secret、完整 transcript 不进入普通诊断输出。
- 将 provider error 规范化为可恢复/不可恢复类别。

模型 runtime 不拥有 Thread、Memory、Project、Work-OS 或 Promotion 真相。

### 5.2 Primary Learning Service

顺序固定为：

```text
resolve Project + Binding + Profile
  -> compile Context Envelope
  -> query.answer
  -> freeze Evidence Snapshot
  -> invoke model runtime
  -> persist Turn Artifact
  -> append Thread reference
  -> append Usage Event
  -> evaluate probe gate
```

Artifact、Thread reference 和 Usage Event 的关联必须具有可重放的 idempotency identity；任一步失败都不能返回“成功完成”的假 receipt。

### 5.3 Probe Queue

Queue 需要自己的 versioned record、lease 和 receipt；不把上游 Python daemon thread 的内存状态当作权威。

确定性 gate 必须检查：enabled、model available、turn budget、pending approval、chip/writeback 状态、reply substantive 长度、anchor 范围、cooldown、session budget、backlog cap、context freshness。

Worker 约束：

- 每个 Session 同时最多一个 running probe。
- 单次最多 2 个读取段、最多 2 次模型调用。
- probe 模型调用无 tools。
- 只允许 validated slots 进入 pool。
- `since` cursor 一轮最多释放一个问题。
- claim、result、spend 更新必须原子持久化。
- timeout 后通过 lease expiry 恢复，不重复扣费、不重复入池。

## 6. Mode 与质量门

第一批 mode：

- `socratic`：一个 hint 加一个 counter-question。
- `explain_zero`：从零解释，禁止假定背景知识。
- `examples`：严格两个例子。
- `writeback`：只生成 review-required draft。
- `free`：不强制 Socratic 结构。
- `custom`：仅允许版本化、长度受限的模板。

所有 mode 共同要求：

- 输出事实必须有 citations 或明确标注不可验证。
- Citation 必须来自本回合 evidence snapshot。
- 无证据时不能使用当前 Source 作为静默 fallback。
- mode 不得提升写权限，不得绕过 approval、owner namespace 或 protected path。
- 结构校验失败时保存失败 receipt，不把不合格文本升级为 knowledge claim。

## 7. 实施切片

### Slice A — Contracts and model runtime

候选位置：`packages/agent-domain`、`mcp-server/src/agent-runtime`、`mcp-server/src/settings`、共享 schema/fixtures。

交付：model lock、provider adapter、secret boundary、stream/cancel/timeout/retry、model receipt、runtime health/diagnostic。

### Slice B — Governed primary session

候选位置：`packages/agent-domain`、`mcp-server/src/agent-domain/operations.ts`、Artifact/Thread integration、Usage operations。

交付：open/turn/inspect/resume/close contract；evidence snapshot；artifact reference；idempotent receipts；stale recovery。

### Slice C — Deep probe queue

候选位置：新的 learning domain module，不复用无关 generic Agent Run action；MCP operations 和 durable queue store。

交付：claim/lease/recovery、bounded worker、slot validation、dedup、cursor、TTL、budget accounting、probe receipts。

### Slice D — Modes and governed drafts

交付：mode schema/version、quality gates、draft routing、review-required promotion handoff；不直接写 protected durable knowledge。

### Slice E — Behavioral verification

覆盖 transitions、evidence binding、model receipts、budgets、dedup、cursor、TTL、orphan recovery、provider failure、write policy、promotion stale/replay。

## 8. 架构前置条件与回滚

在实现 Slice A 前必须完成：

1. 新 ADR 接受“LLM Wiki-owned bounded model runtime”。
2. 更新 product spine 与 toolchain 文档中关于模型执行 owner 的表述。
3. 明确 provider 支持范围；第一版只承诺 OpenAI-compatible HTTP，其他 provider 通过 adapter，不在迁移中扩张。
4. 明确 model secret 的 host-only 解析和日志脱敏测试。
5. 定义运行时 disabled/unavailable/degraded/available 状态和 remediation。

回滚采用 additive/versioned 策略：停用 learning feature/runtime，不删除 Session、Artifact、Probe receipt、Usage event 或 draft；已有 reviewed truth 不回滚。旧的 compile/embedding runtime 不受影响。

## 9. 当前状态

本文件记录已接受的迁移架构。初始 learning operation 与 model runtime 已存在，完整的证据绑定、深探针、问题池、治理写回和端到端验证仍由已拆分的 Work-OS tickets 逐项实现；当前尚未达到完整 spec parity。
