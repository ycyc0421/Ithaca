# Ithaca

**Minimalist, Forkable Personal Agent Harness** — TypeScript (`Node 24` & `Bun 1.4` dual-compatible).

> *"拥有完成工作的经验，同时依然是那个出发前和你聊天的我。"*

Ithaca 是一个不依赖操作系统内核或虚拟机沙箱的早期个人智能体 Harness。它把 Pi Agent 的**减法美学、极度干净的 LLM 暴露面与完全透明**，与**不可变单前驱事件树、原生上下文 Fork、前台挂起按需 Split、非对称选择性 Join、以及 IFC 信息流隔离**结合在一起。

---

## 核心文档

- [设计哲学 (`docs/philosophy.md`)](docs/philosophy.md) — 为什么这样设计：核心公理、Pi 减法美学、Fork 摘要 vs Fork Compact 分离。
- [架构与核心规范 (`docs/design.md`)](docs/design.md) — 11 表 `STRICT` SQLite Schema、三分离权限（Capability / IFC / Budget）、CoW `VirtualOverlayFS`、三区投影器与 Suffix-Only 前缀保活。
- [路线图与当前进度 (`docs/roadmap.md`)](docs/roadmap.md) — M1 已交付盘点、当前缺口、M2 工程深化与 M3 科研实验规划。

---

## 快速开始

需要 **Node `>= 24.0.0`**（内置 `node:sqlite` 与原生 TS 运行）和/或 **Bun `>= 1.4.5`**。

```bash
pnpm install
pnpm run test        # tsc --noEmit + node --test (Node 24) + bun test (Bun 1.4)
pnpm run cli:demo    # 离线启动 Pi 风格本地 TUI（零 API Key 走完 §01 全流程）
pnpm run cli         # 启动本地 TUI（自动识别 ANTHROPIC/OPENAI/GEMINI 等 API Key，无 Key 自动回退 Demo）
```

---

## 代码结构

```text
src/
├── contracts/       # 零依赖领域类型、接口契约与 UUIDv7/SHA-256 工具
├── store/           # 唯一持有 node:sqlite 的持久化层（11 表 STRICT DDL + 事务状态机）
├── policy/          # 纯函数 6 原语 Capability 衰减、IFC 污点/受众墙与 EvidenceKind 门控
├── projector/       # 纯函数三区 Context 投影、闭合工具组与 Suffix-Only 前缀保活
├── workspace/       # 每分支 CoW VirtualOverlayFS（读己所写 + 3-way 哈希补丁核验）
├── tools/           # 角色裁剪极简工具面（read/write/edit/bash/fork 与内核只读/整理工具）
├── model/           # @earendil-works/pi-ai 适配层 + 确定性 ScriptedModelDriver
├── harness/         # 核心编排核（挂起+按需 Split、Trap 门控、异步事件流、distill/compact/join/inspect）
└── cli/             # 本地 Pi 风格 TUI / CLI（@earendil-works/pi-tui + /review 交互式提案审查）
test/
├── schema-smoke.test.ts
├── store.test.ts
├── policy-projector.test.ts
├── workspace-tools-model.test.ts
├── acceptance-t01-t14.test.ts   # 设计验收矩阵 T01–T14 + §01 全剧本
└── cli.test.ts                  # 本地 TUI / 斜杠命令 / Review Overlay / 独立进程验证
```
