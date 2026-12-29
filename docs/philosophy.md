# Ithaca 设计哲学

Ithaca 的出发点非常具体：**一个美妙的长期记忆与执行系统，终究是服务于长期陪伴用户的 Personal Agent，而不是一次性的 Issue 修复脚本。**

当一个智能体要陪你讨论科研、顺手查代码、改配置、跑实验、再自然地切回刚才那一句话时，常规 Agent 架构会迅速崩坏——工具日志污染主上下文、后台长任务锁死前台、自主探索把自己的参数选择误认成你的偏好、私聊和群聊互相泄密。

Ithaca 用 **七条核心公理** 解决这些问题。

---

## 公理 1 · 极简与完全透明（继承 Pi Agent 减法美学）

- **直接暴露给 LLM 的 Context 和 Tool List 必须极度干净。**
  - System Prompt 保持精简（< 500 tokens），零隐藏提示词墙。
  - 主线只暴露极少数基础原语（`read` / `ls` / `find` / `grep` / `write` / `edit` / `bash` / `fork`），绝不把 `anchor`、`split`、`steer`、`join`、`memory_*` 等运行时管理原语倾倒进主线工具面。
- **零黑盒**：任何一轮实际送入模型的精确报文（`systemPrompt`、`tools`、`messages`、`prefixDigest`）都可以随时通过 `inspect` 原样透视。
- **一切非必需复杂度延后**：能用 11 张 `STRICT` SQLite 表加同步事务 `BEGIN IMMEDIATE` 严谨保证的，绝不引入重型多租户数据库、分布式消息队列或提前绑定未验证的 OS/VM 依赖。

---

## 公理 2 · 工作永不占据前台（挂起 + 按需再 Fork/Split）

- Personal Agent 的前台应当永远轻量、干净、随时可聊。
- **不造假回执，也不阻塞前台**：
  - 当主线发起工具调用进入工作态时，Harness 在首个工具边界前自动打好干净的 `Anchor`，当前分支自然**挂起**等待执行结果（不伪造 `[offloaded -> W1]` 工具回执，避免弱模型误以为失败而陷入重试死循环，也不浪费额外模型轮次）。
  - **挂起期间一旦用户发来新消息**：Harness 瞬间触发 `split()`——原执行流留原地降级为后台 `work` 分支继续把未闭合工具组跑完，同时从 `Anchor` 切出全新的干净前台分支立刻响应用户。
  - **挂起期间若用户未插话**：单次轻只读原地答完、零碎片；一旦发展为多轮/写入/大输出重活，完工后自动产出待审 `Proposal` 并保持主线可随时干净收口。

---

## 公理 3 · 弱化会话概念（1 个活着的 Identity，而非 Session 列表）

- 用户感知的不是“新建对话 / Session #1 / 分支树”，而是三件直觉化的事：
  1. **同一个持续活着的 Personal Agent（`Identity`）**；
  2. **后台正在推进的工作列表（Work Branches）**；
  3. **待审阅的结果收件箱（Open Proposals）**。
- “会话、Epoch、Anchor、Split、分支树”全部退回 Harness 内部实现。
- 为在弱化会话的同时结构性保证隐私隔离（T10），底层采用 **`1 Identity -> N Surfaces`**（如 `private` 与 `group:lab`）：手机、CLI、桌面共享同一条连续的 `private` 生命线，而群聊自动落在独立的 `group` Surface，私聊历史在结构上不可能跨壁垒流入群聊。

---

## 公理 4 · 用户态 ↔ 内核态（Trap 边界与最小特权）

Ithaca Harness 承担 LLM 与宿主环境之间的特权控制层（Trap 边界），后续可直接下沉对接 OS 内核隔离与 CoW 执行域：

- **用户态（LLM）**：只能看见干净投影上下文和受限工具面；模型调用工具或 `fork` 本质上是一次 `syscall / trap`，将控制权交回 Harness。
- **内核态（Harness Trap）**：统一在 `beforeTurn` / `beforeTool` / `beforeFork` 执行确定性特权检查（动态权限交集、IFC 污点校验、共享预算账本、工具组闭合）。
- **分权铁律**：用户态 `fork` 工具**只能**派生降权或等权的 `work` 分支（`child ⊆ parent`）；`distill`、`compact`、`recall` 及未来的越界审查 `audit` 相当于内核线程（`kthread`），**只能由 Harness 内核态派生**，严禁用户态模型自建特权分支给自己放行。

---

## 公理 5 · 一切认知副业皆原生 Fork，且严格区分「Fork 摘要」与「Fork Compact」

Ithaca 拒绝把聊天记录抽成冷文本喂给外置“旁观总结器”。所有辅助认知任务都在**最原生的上下文**里直接 Fork 出来，并通过 **Suffix-Only 前缀保活** 兼顾原生语境保真度与厂商侧 KV Cache 命中率。

更重要的是，**Fork 摘要（`distill`）** 与 **Fork Compact（`compact`）** 是两个截然不同的行为：

| 维度 | Fork 摘要（`distill`） | Fork Compact（`compact`） |
|---|---|---|
| **目标** | 消化脏工作现场，提炼结论、证据与候选长期记忆 | 为长期干净主线腾出高信噪比活跃注意力窗口 |
| **起点** | `work` 分支尾端（或失败分支排错现场） | `main`（或极长分支）接近活跃软阈值时的 Anchor |
| **是否改写主线前缀** | **绝不改写**（零主线前缀扰动，仅产出 `Proposal`） | **是**（刻意换代，产出双边界 `checkpoint`，保留后续原文） |
| **产物归宿** | 冻结待审 `Proposal` → 用户勾选 `join` → 尾部 `<state_update>` | 原子推进 `active_checkpoint_event_id`（原始记录永不删除） |

---

## 公理 6 · 冷真相、暖索引与非对称选择性合并

- **冷真相永不丢失**：SQLite 里的不可变单前驱事件树与内容寻址 `artifacts` 是唯一真相源；`memory_cards` 只是带 `evidenceRefs` 出处指针、可回溯可重建的暖索引。
- **非对称 Join**：一次工作结束后，文件系统可以向前应用（或放弃）、主线上下文回到出发前锚点仅追加采纳结论、项目记忆与个人记忆分别审查。
- **来源不可越级（防自主偏好污染）**：使用正交的 `EvidenceKind`（`user_statement` / `user_confirmation` / `tool_observation` / `execution_receipt` / `model_inference`）。助手在 10 个自主分支里反复选用了某个参数，仍是 `model_inference`，永远不会自动升级成用户的 `personal` 偏好，除非有明确的用户原话或用户在 `join` 审阅时显式背书。

---

## 公理 7 · 面向强弱模型分治，而不赌单一模型自觉

- 强模型可以自主决定何时 `fork`（`forkMode: "model_assisted"`）；
- 弱模型在 `forkMode: "harness_driven"` 下直接从主线工具面隐藏 `fork` 工具，消除分叉焦虑与重试死循环，交由 Harness 自动挂起/拆分，并通过 `roleModels` 混搭强弱模型（如便宜快模型跑 `work`/`recall`，强模型负责 `main`/`distill`/`compact`）。
