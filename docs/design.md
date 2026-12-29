# Ithaca v1.0 核心架构与设计规范

本文档记录经 **Codex Astra + Gemini Neon + Gemini Carbon** 三方架构复审及 **M1 `run_workflow` 并发代码审查** 修正后的最终落地规范。

---

## 1. 系统分层与模块边界

```text
User Surface (CLI / TUI / Group Bridge)
                │
                ▼
┌─────────────────────────────────────────────────────────────┐
│  Harness Core (src/harness/)  · 内核态 Trap & 执行环          │
│  · 前台挂起 + 用户发话即 Split + 重活完工收口                  │
│  · beforeTurn / beforeTool / beforeFork 统一 Trap 入口        │
│  · Native Suffix-Only distill() / compact() / join()         │
└───────┬────────────────────┬────────────────────┬───────────┘
        │                    │                    │
        ▼                    ▼                    ▼
┌───────────────┐  ┌───────────────────┐  ┌───────────────────┐
│ PolicyEngine  │  │  Pure Projector   │  │ Workspace / Tools │
│ (src/policy/) │  │ (src/projector/)  │  │ / Model Drivers   │
│ · 零 IO 纯函数 │  │ · 零 IO 纯函数     │  │ · VirtualOverlayFS│
│ · 6 原语衰减   │  │ · 三区投影         │  │ · 角色裁剪工具集   │
│ · 平面 IFC     │  │ · 闭合工具组协议   │  │ · @earendil-works │
│ · EvidenceKind│  │ · Suffix-Only 保活 │  │   /pi-ai + Script │
└───────────────┘  └───────────────────┘  └───────────────────┘
                             │
                             ▼
┌─────────────────────────────────────────────────────────────┐
│  SqliteIthacaStore (src/store/)  · 唯一持有 node:sqlite      │
│  · 11 张 STRICT 表 + 单列 UUIDv7 主键 + IMMEDIATE 外键        │
│  · WAL + NORMAL + 短同步 BEGIN IMMEDIATE (COMMIT 失败必回滚)  │
└─────────────────────────────────────────────────────────────┘
```

### 双运行时红线（Node `24.x` + Bun `1.4.x`）
- 纯 ESM + 显式 `.ts` 相对路径导入 + `tsconfig.json` 开启 `erasableSyntaxOnly: true` 与 `verbatimModuleSyntax: true`（禁用 `enum`、`namespace`、构造参数属性）。
- 仅使用 `node:sqlite`（`DatabaseSync`）与 `node:test` + `node:assert/strict`（在 Node 24 与 Bun 1.4 均原生可用）。
- 所有 `node:sqlite` 参数经安全绑定（`boolean -> 0|1`、`undefined -> null`），所有事务在 `COMMIT` 抛错时仍显式检查 `db.isTransaction` 并执行 `ROLLBACK`。

---

## 2. 数据模型：11 张 `STRICT` SQLite 表

设计取舍：采用单列前缀 UUIDv7 主键（`id_`/`sf_`/`br_`/`ev_`/`an_`/`ti_`/`ar_`/`ib_`/`pr_`/`rc_`/`mc_`）+ **IMMEDIATE 单列外键**（刻意规避 SQLite 复合外键 `MATCH SIMPLE` 可空列静默绕过与 `DEFERRABLE` 在 `COMMIT` 异常时的连接毒化风险），同 `identity_id` 归属由 Store 强校验并抛出 `CrossIdentityReferenceError`。

| # | 表名 | 核心职责与关键不变量 |
|---|---|---|
| 1 | `identities` | 唯一持久化主体：系统提示词、默认能力、根预算、`config_json`、`revoked_scopes_json`、`policy_version`、`next_event_seq` |
| 2 | `surfaces` | 受众视图（`private` / `group:<id>` / `shared_screen`）：持有可移动前景指针 `foreground_branch_id` 与 `allowed_scopes_json`（结构性保证 T10） |
| 3 | `branches` | 永久执行实体：`role`、`parent_branch_id`、`origin_anchor_id`、`head_event_id`、`head_version`、`active_checkpoint_event_id`、`capabilities_json`、`workspace_mode`、`overlay_json`、`secrecy_ceiling_json`、`taint_json`、层级预算字段、执行租约 `(run_status, active_run_id, attempt_no, execution_generation)` |
| 4 | `events` | 单前驱不可变事件树：`user \| assistant \| tool_result \| carry(source_event_id) \| checkpoint \| steer \| receipt_note \| revocation \| status \| fork_context`，完整保存 `pi-ai` `AssistantMessage`（含 `thinkingSignature`/`thoughtSignature`/`toolCallId`/`provider`/`api`/`model`），支持 `(identity_id, idempotency_key)` 幂等 |
| 5 | `anchors` | 已校验闭合工具组边界的锚点：锁死创建时的 `event_id`、`checkpoint_event_id`（防止 `split` 继承后续脏压缩）、`overlay_snapshot_json`、`capabilities_snapshot_json`、`policy_version` |
| 6 | `tool_invocations` | 闭合工具组每调用状态表：`(assistant_event_id, tool_call_id)` 与 `(assistant_event_id, call_index)` 唯一；开放条件严格为 `result_event_id IS NULL AND status IN ('pending','running','interrupted')` |
| 7 | `artifacts` | 超出阈值的大输出与 `VirtualOverlayFS` 暂存块：`<= 32 KiB` 内联 `inline_text`，`> 32 KiB` 内容寻址溢写磁盘 `blob_path`（防同步 SQLite 卡事件循环），带 `sha256` 与 `secrecy_json` |
| 8 | `inbox` | 后台分支开工具组期间的待投递队列（`steer` / `follow_up` / `user_input` / `fault_result`）；支持同源去重与 `splitForeground` 原子分流 |
| 9 | `proposals` | 不可变 `(branch_id, revision)` 提案，`items_json` 承载逐项 `conclusion \| evidence \| memory_card \| patch` 及原子 CAS `decision` 与 `baseSha256`/`targetSha256`（未关闭行即 Review Inbox） |
| 10 | `receipts` | `request_id UNIQUE` + `request_fingerprint` + `decisions_json` + `applied_event_id`：同一请求重试精确回放，参数冲突抛 `RequestConflictError`，双前端不同 `request_id` 重叠勾选由 `proposals.items_json` 原子 CAS 保证单项只采纳一次（T06） |
| 11 | `memory_cards` | 不可变版本链行：`lineage_id` + `version_no` + `supersedes_card_id`（部分唯一索引 `WHERE status = 'active'`），预埋 `status = 'stale'`、`derived_from_json`、`valid_under_json`、`tags_json` 供缺页记忆与失效传播 |

---

## 3. 核心协议与不变量

### 3.1 闭合工具组协议（P0.3 · 对齐 `@earendil-works/pi-ai@1.12.0`）
- Assistant 含工具调用时通过 `openToolGroup()` 原子写入 1 条 `assistant` 事件 + N 条有序 `tool_invocations`。
- 工具结果可乱序完成（`completeToolInvocation` 校验 `(runId, executionGeneration)` 租约围栏），但 `Projector` **仅在整组闭合后按 `callIndex` 严格顺序投影**；未闭合组整组隐藏，绝不触发 `pi-ai` `transformMessages()` 伪造 `synthetic error`。
- 同模型与跨模型投影均在回放前无条件剥离 `stopReason === "aborted" | "error"` 的助手消息及其紧邻工具结果；跨 `provider`/`model`/`api` 自动走 `pi-ai` `transformMessages()`。
- **防死锁闭合**：`cancelBranch()` 原子关闭全部未决工具调用并写入合成错误 `tool_result`；`recoverInterruptedRuns()` 原子关闭非 `replaySafe` 调用，将 `replaySafe` 调用标为 `interrupted`（`result_event_id = NULL`）阻塞边界，直至经 `reclaimInterruptedToolInvocations()` 重领重放或取消。

### 3.2 前台挂起 + 事后 `splitForeground()`（P0.1 / P0.2 / T03 / T04）
- 前台指针 `surfaces.foreground_branch_id` 与永久执行身份 `(branch_id, active_run_id, execution_generation)` 解耦。
- `splitForeground()` 单事务完成：
  1. 校验前景指针、可选 `expectedHeadVersion` 与同 Surface 锚点祖先关系；
  2. 新建独立生命周期的 `main` 分支（`parent_branch_id = NULL`，取消旧 `work` 绝不波及新前台），恢复锚点时的 `checkpoint_event_id`、`overlay` 与 `capabilities`；
  3. 原分支原地降级为 `work`，保留运行租约与未闭合工具调用；
  4. 按祖先序以不可变 `carry` 事件（保留 `source_event_id`）带回选定的 `keepEventIds`，并**无条件强制携带**后缀中的 `receipt_note`、`revocation` 以及链式二次拆分中的已携带结构化事件；
  5. 原子分流 `inbox`：`user_input` 与延迟前台 `receipt_note` 迁移并投递到新前台，`steer` 留在后台 `work`。

### 3.3 三分离权限模型与 CoW `VirtualOverlayFS`
1. **6 原语可衰减 `Capability[]`**：`fs.read`、`fs.write(direct | stage_patch)`、`exec.bash`、`branch.fork(allowedRoles: ["work"], maxDepth)`、`commit.workspace`、`commit.memory`。
   - 派生子分支单调衰减（`child = parent ∩ requested`，`maxDepth - 1`）；在线工具鉴权取当前有效上限不扣 `maxDepth`；实时校验 `identity.revokedScopes`（含 glob `path:**/*.env` 与 `cap:bash`）；开启 `exec.bash.allow` 时硬拦截 shell 链式/重定向/替换元字符。
   - **文件系统防脑裂铁律**：`workspace_mode === "virtual_overlay"` 硬禁止 `exec.bash` 与 `fs.write(direct)`；开启 `exec.bash` 必须配合隔离目录（`worktree_copy`）或显式 `direct`，且自动阻止向无沙箱 `exec.bash` 分支注入私密/个人记忆卡片。
2. **平面 `ScopeTag` IFC + 正交 `EvidenceKind`**：
   - `canFlow(source, clearance, revoked)` 统一守护事件、卡片、检查点、`inspect()` 与内核工具（`inspect_artifact` / `read_card` / `search_history`）。
   - `personal` 记忆卡片硬性要求 `user_statement` / `user_confirmation` 源事件证据或用户在 `join()` 时显式 `endorseAsUserConfirmation: true`（T09）。
3. **层级共享预算账本（T14）**：
   - `reserveBudget` / `settleBudget` 沿 `branch -> parent -> ... -> identity` 整链原子校验与记账；`stopRun()` 仅释放本分支自身 `ownReserved = reserved - SUM(directChildren.reserved)`，绝不抹除兄弟/子分支预留。
4. **CoW `VirtualOverlayFS`**：
   - `stage_patch` 分支内的 `edit -> read -> edit` 读取自己的暂存工件（读己所写），保留首次触碰时的磁盘 `baseSha256`；子分支 Fork 浅拷贝 `overlay`；`join()` 时经独立提交视图做 **3-way 哈希核验**（`already_satisfied` / `conflict` / 原子 `tmp -> fsync -> rename` + 写后复核哈希，T07）。

### 3.4 三区纯函数投影与 Suffix-Only 前缀保活
- **Zone 0**：极简静态 System Prompt（< 500 tokens）+ 恒定 `modelTools` + 作为不可信数据渲染的 `<memory_index>`（按 `pinned` + `id` 确定性排序，硬预算截断）→ 生成确定性 `prefixDigest`。
- **Zone 1**：有效检查点 `<compaction_checkpoint>`（严格要求 `checkpoint.policyVersion === identity.policyVersion` 且污点合法，否则旁路重放合法原文）+ 切点后的合法闭合对话流 + 尾部位置式 `<state_update>` / `<active_work>` 数据块。
- **Suffix-Only 原生 Fork（`distill` / `compact`）**：保持父分支 `systemPrompt + tools + messages[0..N]` 逐字节不变，仅在尾部追加单轮结构化指令并设 `toolChoice: "none"`（支持时），同时保留原生认知连贯性与前缀缓存复用机会。

---

## 4. 后期缺页记忆与越界审查预留接缝

M1 已在核心层预埋以下低成本接缝，M2/M3 接入时零破坏性重构：
- `memory_cards`：`status = 'stale'`、`derived_from_json`、`valid_under_json`、`tags_json`。
- `FaultRequest` 与 `TrapDecision = allow | block | defer_to_branch("audit" | "recall", FaultRequest)`。
- `HarnessHooks`：`beforeTurn`、`beforeTool`、`beforeFork`。
