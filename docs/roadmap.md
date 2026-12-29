# Ithaca 开发路线图与当前状态

## 一、已完成盘点（M1 · 核心语义与全量验收基线）

**状态**：✅ 已完成并合入 `main`（`ed49dc2`），`tsc --noEmit` + **71 / 71** 测试在 **Node 24.18.0** 与 **Bun 1.4.5** 双运行时全绿。

| 模块 | 已实现内容 | 代码位置 |
|---|---|---|
| **契约与 Schema** | 全量域类型、6 原语 Capability、IFC/EvidenceKind、`FaultRequest`、11 张 `STRICT` SQLite DDL | [src/contracts/](../src/contracts/) · [src/store/schema.ts](../src/store/schema.ts) |
| **持久化与状态机** | `SqliteIthacaStore`：安全绑定与 `COMMIT` 回滚兜底、`surfaces` 隔离、单前驱事件树 + `carry` + 闭合 `tool_invocations`、`inbox` 队列与 `splitForeground` 原子分流、双边界 `commitCheckpoint` CAS、`joinProposal` 幂等与逐项 CAS、`memory_cards` 版本链、层级共享预算、`<=32KB` 内联 / 磁盘 blob 溢写、崩溃恢复与 `reclaimInterruptedToolInvocations` | [src/store/sqlite-store.ts](../src/store/sqlite-store.ts) |
| **策略与纯投影** | `DefaultPolicyEngine`（零 IO 衰减、平面 IFC、glob 撤权、shell 元字符防绕过、T09 证据校验、Fork 动态选卡与无沙箱私密隔离）；`DefaultProjector`（三区布局、闭合工具组、`aborted/error` 剥离、跨模型 `pi-ai` `transformMessages`、Suffix-Only 保活、`prefixDigest`） | [src/policy/](../src/policy/) · [src/projector/](../src/projector/) |
| **覆盖层、工具与模型** | `VirtualOverlayWorkspace`（读己所写、符号链接防逃逸、净 diff 提取、3-way 哈希核验原子落盘）；角色裁剪 `DefaultToolRegistry`（`read`/`write`/`edit`/`bash`/`fork` + 内核只读与结构化工具、大输出自动折入 artifact）；`ScriptedModelDriver` 与 `@earendil-works/pi-ai` `PiAiModelDriver` | [src/workspace/](../src/workspace/) · [src/tools/](../src/tools/) · [src/model/](../src/model/) |
| **Harness 编排核** | `DefaultIthacaHarness`：前台挂起 + 用户发话即 `split` + 重活收口、Trap 门控、原生 Suffix-Only `distill`/`compact`、`join`、`steer`、`cancel`/`archive`、`inspect`、`recover` | [src/harness/harness.ts](../src/harness/harness.ts) |
| **验收测试矩阵** | **T01–T14** 端到端验收 + 设计报告 §01 E40–E55 剧本 + 弱模型 `harness_driven` + 离线 `fauxProvider` 联调 | [test/acceptance-t01-t14.test.ts](../test/acceptance-t01-t14.test.ts) |

---

## 二、当前还差什么？（M1.5 本地 TUI + M2 核心工程化）

### M1.5 · 本地 Pi 风格 TUI / CLI 与 `~/.ithaca/` 个人配置（✅ 已完成）
让 Ithaca 从“库 + 单测”变成**每天能直接在终端里用起来、能真切体验到前台永不阻塞与非对称 Join 的个人智能体**（`tsc --noEmit` + **76 / 76** 双运行时全绿）：
- [x] **全局 `~/.ithaca/` 配置与 `0600` 凭证存储**（[src/config/](../src/config/)）：个人主库 `data/ithaca.sqlite` 跨工作区延续同一 `Identity`、`data/demo.sqlite` 隔离体验、`config.json` 支持 `roleModels` 与自定义/代理 Provider（含本地无 Key Ollama/vLLM）、`auth.json` 实现 `pi-ai` `CredentialStore`、`<workspace>/.ithaca/config.json` 严格限制仅允许安全子集覆盖（阻断 `providers`/`systemPrompt`/`name` 劫持）。
- [x] **Harness 异步事件总线与后台执行器**（[src/harness/harness.ts](../src/harness/harness.ts)）：支持 `onEvent` 实时事件流、真正的非阻塞后台 `work` 分支异步推进与完成后自动 Suffix-Only `distill`、以及前台忙时发话即时 `split`。
- [x] **Pi / Claude Code 风格 TUI 与 Plain REPL（基于 `@earendil-works/pi-tui`，[src/cli/](../src/cli/)）**：
  - 顶部极简状态栏（Identity / Surface / Model / Foreground / 后台在途任务数 / 待审提案数）；
  - 干净主线对话流（实时推送后台任务进度与提案就绪提示，重启自动恢复最近主线上下文）；
  - 永不锁死的底部输入框（含 `/` 斜杠命令自动补全与历史）；
  - 交互式斜杠命令：`/jobs`、`/fork`、`/split`、`/steer`、`/distill`、`/compact`、`/review`（`ProposalReviewOverlay` 键盘逐项勾选结论/卡片/带彩色 diff 预览的补丁，支持 `e` 键将个人偏好背书为 `user_confirmation`）、`/inspect`（透视精确发送给 LLM 的 Prompt 与 Tool List）、`/cards`、`/surface`（现场演示 T10 私聊/群聊隔离）、`/revoke`、`/cancel`、`/model`、`/mode`、`/config`、`/auth`、`/clear`、`/quit`；
  - 内置 `--demo` 离线体验模式（零 API Key 走完 §01 全流程）+ 真实多厂商模型接入（经 `@earendil-works/pi-ai` 自动读取 `~/.ithaca/auth.json`、`~/.ithaca/config.json` 与 `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` 等）。

### M2 · 后台自动化、真隔离执行与缺页记忆
M1 已打牢全部核心不变量与预埋字段，M2 补齐真正长期运行的拼图：
1. **后台软阈值异步自动 `compact`、流式输出与精简工作收口**（✅ 已完成核心链路）
   - 监测 `projected.tokenEstimate >= softLimitTokens` 自动在后台派生 Suffix-Only `compact` 分支，前台继续对话零阻塞，完成后在安全轮次边界原子提交（按 `keepRecentTokens` 保住最近几轮原文且不劈开工具组、多 Epoch 增量承接、撞上 `split` / T11 撤权自动判 `stale` 放弃，触达硬阈值同步兜底）。
   - 后台 `work` 分支正常完工直接以最终回复 + CoW 补丁收口成待审 `Proposal`（零多余 LLM 轮次），`distill` 保留给手动与失败分支抽诊断。
   - 接入 `pi-ai` `streamSimple` 实时流式输出、`Esc` 优雅中断生成、KV Cache 命中率观测与 `/status` 上下文水位条。
   - 后续补齐：可配置自动 `split` 规则触发器（按连续工具轮数、工具输出累计体积、超时宽限窗）与多槽并发调度。
2. **工作区副本与自动合入**（✅ 已完成）
   - CLI 默认使用 `worktree_copy`，按读取权限复制文件，跳过 `.git` 与 `node_modules`，收集工具与 `bash` 产生的净变更。审核期间保留副本，提案处理完毕、分支取消或归档时回收。`bash` 使用宿主机权限，要求禁用网络时拒绝执行。
   - `proposalJoinMode` 默认 `auto_clean`，整份提案通过预检后沿用两阶段合入与回执。冲突留给 `/review`，可用 `/join-mode review` 切换为手动审核。
3. **崩溃核验与非文件外部副作用协议（`external_effects`）**
   - 补齐补丁落盘处于 `applying` 状态时发生崩溃的启动自动哈希对账；按需新增 `external_effects` 表支撑非幂等外部命令/API 提交的 `prepare -> revalidate -> execute -> verify` 四段式恢复。
4. **缺页记忆与潜意识联想召回（`recall`）及失效传播**
   - 解决“模型不知道自己该回忆（Unknown Unknowns）”与显式追忆两类需求，强依赖 IFC 受众墙与实时撤权：
     - **潜意识联想（Associative Prefetch + Subconscious IFC Gate）**：每轮用户消息进入主模型前，先由本地零 LLM 成本索引（SQLite FTS5 / 实体与路径碰撞，优先过滤 IFC `canFlow(surface)`）筛选冷真相/卡片/回执；仅在命中高相关候选时过极轻量旁路门控，确需提醒才在尾部注入 1 句带出处提醒（零 Zone 0 前缀破坏）。
     - **显式追忆与动作前证据契约（`EvidenceRequirement`）**：支持显式历史回指多跳查冷真相与 `receipts` 实绩账本（查不到返回 `unknown`）、高危动作前缺硬证据阻断、以及上游变更标 `stale` 后的惰性重验（带去重与冷却期）。
5. **内核态越界审查插件（`audit` Fork）**
   - 挂载到 `beforeTool` 的 `defer_to_branch("audit")` 接缝：针对规则判不清的自然语言软约束（如“先查，不要改默认值”），在写/执行高危动作前派生原生只读 `audit` 分支判别是否越界，零污染主线。

---

## 三、M3 · 远期演进与科研实验支撑

1. **多端连接与常驻服务**：将单进程 Harness 暴露为本地 Daemon（HTTP / WebSocket 同步视图），支持 CLI、Web 与移动端多端实时接入同一 `private` Surface 及 `group` 桥接。
2. **执行域升级与弹性算力**：对接容器 / Firecracker / VexelOS 级 CoW 沙箱，支持本地持久化核心按需向远端执行节点分发脱敏工作分支。
3. **可观测埋点与三项科研对照实验**：
   - 借助 `pi-ai` `onPayload` 与真实 `Usage` 记录 `prefixDigest`、`cacheRead`/`cacheWrite`、TTFT、Fork-to-first-result 延迟与前后台干扰；
   - 支撑设计草案中的三项研究问题：① 延迟分叉相对普通压缩/独立子任务的独立价值；② 自主探索计算量对长期个人偏好认知偏移的影响；③ Fork 成本下降如何重塑智能体行为范式。
