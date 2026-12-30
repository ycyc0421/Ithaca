# Ithaca

[![CI](https://github.com/ycyc0421/Ithaca/actions/workflows/ci.yml/badge.svg)](https://github.com/ycyc0421/Ithaca/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)
![Node 24](https://img.shields.io/badge/Node-%3E%3D24.0-339933?logo=node.js&logoColor=white)
![Bun 1.4](https://img.shields.io/badge/Bun-%3E%3D1.4.5-000000?logo=bun&logoColor=white)
![SQLite](https://img.shields.io/badge/Storage-node%3Asqlite%20STRICT-003B57?logo=sqlite&logoColor=white)

> **“拥有完成工作的经验，同时依然是那个出发前和你聊天的我。”**

**Ithaca** 是一个极简、可原生分叉（Forkable）的个人智能体（Personal Agent）Harness，采用纯 TypeScript 实现，原生兼容 **Node 24** 与 **Bun 1.4**。

它结合了 **Pi Agent 的减法美学与完全透明**，以及面向长期个人助理的系统原语：**不可变单前驱事件树、原生上下文 Fork、前台挂起按需 Split、非对称选择性 Join、Copy-on-Write 虚拟覆盖层与 IFC 信息流隔离**。

---

## 为什么做 Ithaca？

传统的个人助理或编码 Agent 通常在两个极端之间摇摆：要么把几十轮文件排查和长日志直接堆在前台上下文里，彻底稀释对话注意力；要么起一个失忆的 Subagent，丢掉前半段默契与上下文。

Ithaca 选择了第三条路径：

1. **工作不占前台（挂起 + 按需 `split`）**：主线发起工具调用时自然挂起；只要用户在后台工作期间再次发话，Harness 立刻从工具前锚点（Anchor）原子分叉出一个干净的新前台继续聊天，原任务留在后台 `work` 分支中不受打扰。
2. **原生上下文 Fork 与 KV Cache 友好**：`distill`（工作摘要提纯）与 `compact`（主线压缩检查点）是两个独立行为，均采用 **Suffix-Only 前缀保活投影**——保持父分支前序消息与静态提示词逐字节一致，只在末尾追加单条整理指令并禁用工具（`toolChoice: "none"`）。
3. **非对称选择性 `join` + CoW `VirtualOverlayFS`**：后台 `work` 分支的文件修改仅写入每分支独立的 Copy-on-Write 虚拟覆盖层（读己所写，绝不直接污染真实磁盘）。完成后以结构化 `Proposal` 投递至审查收件箱，用户可在 `/review` 中**逐项决定**接受结论、采纳记忆卡或应用/拒绝带 3-way 哈希核验的文件补丁。
4. **弱化“会话”概念，强化受众边界（`1 Identity -> N Surfaces`）**：跨工作区、跨重启延续同一个长期 `Identity`；私聊（`private`）与群聊/共享屏幕（`group:*`）通过平面 IFC（Information Flow Control）隔离墙严格隔离，确保私密记忆与对话绝不串台泄漏（T10 / T11）。
5. **极度干净的 LLM 暴露面**：静态系统提示词严格控制在 `<500` tokens；前台主线按需仅暴露极简基础工具（`read / ls / find / grep / write / edit`；强模型 `model_assisted` 额外开放 `fork`，弱模型 `harness_driven` 彻底隐藏 `fork` 由 Harness 接管）；随时通过 `/inspect` 透视发往 LLM 的精确上下文与 `prefixDigest`。

---

## 架构总览

```mermaid
flowchart LR
  User["用户 / 本地 Pi TUI"] -->|"发消息 / 斜杠命令"| Harness["Ithaca Harness<br/>(挂起 · 按需 Split · Trap 门控)"]
  Harness -->|"三区纯投影"| Projector["Projector<br/>(Zone 0/1/2 · Suffix-Only)"]
  Harness -->|"零 IO 策略核"| Policy["PolicyEngine<br/>(6 原语 Capability · IFC · Evidence)"]
  Harness -->|"原子事务"| Store[("node:sqlite<br/>11 张 STRICT 表 + Blobs")]
  Projector -->|"pi-ai 统一接入"| Models["LLM Providers<br/>(Anthropic / OpenAI / Gemini / Ollama)"]
  Harness -->|"fork"| Work["后台 Work 分支<br/>(VirtualOverlayFS CoW)"]
  Work -->|"Suffix-Only distill"| Inbox["Review Inbox<br/>(结构化 Proposal)"]
  Inbox -->|"/review 逐项选择性 join"| Main["前台 Main 分支<br/>(轻量 Receipt + 3-way 补丁落盘)"]
```

---

## 快速开始

### 环境要求

- **Node.js `>= 24.0.0`**（原生运行 `.ts` 且内置 `node:sqlite` / `node:test`）
- **Bun `>= 1.4.5`**（可选，双运行时完整通过）
- **pnpm `>= 10`**

### 安装与体验

```bash
git clone git@github.com:ycyc0421/Ithaca.git
cd Ithaca
pnpm install

# 1. 运行双运行时全量测试（tsc + Node 24 + Bun 1.4，含 T01–T14 验收矩阵）
pnpm run test

# 2. 零 API Key 立即体验 Pi 风格本地 TUI（内置 §01 剧本，独立使用 ~/.ithaca/data/demo.sqlite）
pnpm run cli:demo

# 3. 启动真实模型 TUI（自动读取 ~/.ithaca/config.json、~/.ithaca/auth.json 与环境变量）
pnpm run cli
```

> 在 `--demo` 模式下，直接输入 `Inspect queue.json benchmark` 即可体验后台自动 `fork` -> CoW 暂存补丁 -> Suffix-Only `distill` -> `/review` 交互式逐项审查 -> `/inspect` 透视上下文 -> `/surface group:lab` 验证私密隔离的完整闭环。

---

## 个人目录 `~/.ithaca/` 与配置

Ithaca 采用单目录收口设计（可通过 `ITHACA_HOME` 环境变量或 `--home <dir>` 覆盖）：

```text
~/.ithaca/
├── config.json          # 个人配置（模型、roleModels、forkMode、预算、自定义 Provider）
├── auth.json            # 供应商 API Key / OAuth 凭证（原子写入，权限 0600，绝不输出明文）
└── data/
    ├── ithaca.sqlite    # 单一长期 Personal Agent 主库（跨项目延续同一个“你”）
    ├── demo.sqlite      # --demo 模式隔离体验库（不污染真实主库）
    └── blobs/           # >32KB 大输出与补丁内容寻址溢出目录

<workspace>/.ithaca/
└── config.json          # 可选项目级安全覆盖
```

### 初始化配置与写入凭证

```bash
# 生成初始 ~/.ithaca/config.json（已存在则不覆盖）
node src/cli/main.ts --init-config

# 或直接在 TUI 中管理：
#   /config init
#   /auth set anthropic sk-ant-...
#   /config
```

### `~/.ithaca/config.json` 示例

```json
{
  "name": "Ithaca",
  "defaultModel": "anthropic/claude-sonnet-4-5",
  "roleModels": {
    "distill": "openai/gpt-4o-mini",
    "compact": "openai/gpt-4o-mini"
  },
  "forkMode": "model_assisted",
  "autoDistillBackground": true,
  "providers": {
    "openai": {
      "baseUrl": "https://your-proxy.example/v1"
    },
    "ollama": {
      "api": "openai-completions",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "allowKeyless": true,
      "models": ["qwen2.5-coder:14b"]
    }
  }
}
```

### 配置优先级与仓库级安全边界

合并顺序：`内置默认` → `~/.ithaca/config.json` → `<workspace>/.ithaca/config.json` → 环境变量（`ITHACA_MODEL` / `ITHACA_FORK_MODE`）→ CLI 参数（`--model` / `--fork-mode`）。

为防止恶意代码仓库提权或窃取 Key，仓库内的 `<workspace>/.ithaca/config.json` **严格受限**：
- 禁止覆盖 `providers`、`systemPrompt`、`name`（触发拦截会在 `/config` 中透明提示）；
- `extraDeny` 仅允许追加，不可移除全局拒绝规则（默认屏蔽 `.private`、`.ithaca`、`**/.ithaca/auth.json`、`**/.env*`）；
- `budgetLimit` 仅允许收紧，不可突破全局上限。

---

## 本地 TUI / CLI 常用命令

| 命令 | 说明 |
|---|---|
| `/review [proposalId]` | 打开交互式提案审查弹窗（`↑/↓` 移动、`Space` 切换接受/拒绝/跳过、`e` 背书个人偏好、`Enter` 原子 `join`、`Esc` 关闭） |
| `/inspect [id]` | 无参透视发给 LLM 的精确 `systemPrompt`、`modelTools`、`prefixDigest` 与消息列表；带参按受众权限检查任意实体/Artifact |
| `/fork <goal>` | 从当前锚点显式派生后台 `work` 分支（CoW 虚拟工作区） |
| `/split [note]` | 手动将当前前台工作剥离至后台，切出干净新前台 |
| `/jobs` / `/steer <id> <text>` / `/cancel <id>` | 查看后台分支状态、向运行中分支发送纠偏指令、或安全取消并隔离迟到回调 |
| `/distill [branchId]` | 对工作分支执行原生 Suffix-Only 摘要提纯并生成 `Proposal` |
| `/compact [keepRecent]` | 对前台分支执行原生 Suffix-Only 压缩并原子推进 Checkpoint Epoch |
| `/cards` / `/surface <id>` / `/revoke <scope>` | 查看记忆卡、切换私聊/群聊受众（如 `group:lab` 验证 T10）、或在线撤权（T11） |
| `/mode <mode>` / `/model [provider/id]` | 切换 `model_assisted` / `harness_driven` 或热切换模型 |
| `/config [init]` / `/auth [list\|set\|remove]` | 查看/初始化 `~/.ithaca` 配置与管理 `0600` 凭证 |

### 书房：Web 与原生桌面窗口

```bash
pnpm run ui:build && pnpm run desktop:build   # 首次运行 ithaca app 时也会自动构建
ithaca app ~/projects/foo        # 原生 Electron 窗口：每张书桌一个窗口（再次运行则聚焦/新开）
ithaca app --demo                # 离线演示数据
ithaca web --app                 # 不装 Electron：用 Chrome/Edge 的无边框窗口打开
```

`ithaca app` 依次寻找 Electron：`$ITHACA_ELECTRON_PATH` → `desktop/node_modules/electron/dist`
（`pnpm --dir desktop run download-electron`）→ `PATH` 上的 `electron` → macOS `/Applications/Electron.app`。
`pnpm install` 只装 Electron 的类型定义，不下载 120 MB 二进制。完整安装包（AppImage / deb / dmg / exe，
内含 `bun build --compile` 单文件 sidecar）：`pnpm --dir desktop run dist`。

---

## 核心文档与代码结构

### 设计文档
- [设计哲学 (`docs/philosophy.md`)](docs/philosophy.md) — 7 条核心公理、Pi 减法美学、Fork 摘要 vs Fork Compact 分离。
- [架构与核心规范 (`docs/design.md`)](docs/design.md) — 11 表 `STRICT` SQLite Schema、三分离权限（Capability / IFC / Budget）、CoW `VirtualOverlayFS`、三区投影器与 M2 预埋钩子。
- [路线图与当前进度 (`docs/roadmap.md`)](docs/roadmap.md) — M1 / M1.5 已交付盘点、M2 工程化规划与 M3 科研实验路线。

### 代码目录

```text
src/
├── contracts/       # 零依赖领域类型、接口契约与 UUIDv7 / SHA-256 工具
├── store/           # 唯一持有 node:sqlite 的持久化层（11 张 STRICT 表 + 事务状态机）
├── policy/          # 纯函数 6 原语 Capability 衰减、平面 IFC 污点/受众墙与 EvidenceKind 门控
├── projector/       # 纯函数三区 Context 投影、闭合工具组与 Suffix-Only 前缀保活
├── workspace/       # 每分支 CoW VirtualOverlayFS（读己所写 + 3-way 哈希补丁核验）
├── tools/           # 角色裁剪极简工具面（read/ls/find/grep/write/edit/bash/fork 与内部整理/检索工具）
├── model/           # @earendil-works/pi-ai 适配层 + 确定性 ScriptedModelDriver
├── config/          # ~/.ithaca 配置分层合并、0600 auth.json 存储与自定义 Provider 注册
├── harness/         # 核心编排核（挂起+按需 Split、Trap 门控、异步事件流、distill/compact/join）
└── cli/             # 本地 Pi 风格 TUI / CLI（@earendil-works/pi-tui + /review 交互式审查弹窗）
test/
├── schema-smoke.test.ts         # 11 表 STRICT DDL 与跨运行时冒烟
├── store.test.ts                # SQLite 事务、状态机、崩溃恢复与预算预留
├── policy-projector.test.ts     # Capability / IFC / 三区投影 / Suffix-Only 纯单测
├── workspace-tools-model.test.ts # VirtualOverlayFS / 工具裁剪 / pi-ai 离线联调
├── acceptance-t01-t14.test.ts   # 核心不变量验收矩阵 T01–T14 + §01 全剧本
├── config.test.ts               # ~/.ithaca 路径、安全隔离边界与 auth.json 测试
└── cli.test.ts                  # 本地 TUI、斜杠命令、Review Overlay 与独立进程验证
```

---

## 开发与贡献规范

本仓库对 `main` 启用了分支保护规则：**禁止直接向 `main` 提交或推送，一切变更必须通过独立特性分支创建 Pull Request 合入。**

1. 从最新 `main` 切出清晰命名的分支（如 `feat/...`、`fix/...`、`docs/...`）。
2. 保持 **Node 24 与 Bun 1.4 双运行时兼容**（详见 [AGENTS.md](AGENTS.md)）。
3. 提交前确保本地全绿：
   ```bash
   pnpm run test
   ```
4. 发起 Pull Request，等待 CI（Typecheck + Node 24 + Bun）通过并完成审查后合并。
