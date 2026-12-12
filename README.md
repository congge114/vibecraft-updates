# VibeCraft (`vibecraft`)

> **让 AI 写代码既不粗暴复制粘贴，也不乱造复杂框架；同时支持 Google Antigravity 与 OpenAI Codex，在对话页右侧栏实时审查并白话解释代码改动。**

VibeCraft 是一个零运行时第三方依赖的开源代码工艺 Skill + 双端右侧栏插件（核心引擎纯 Node.js ≥ 20，桌面总览同步建议 Node.js ≥ 22），同时面向 **Google Antigravity** 与 **OpenAI Codex** 提供三大核心能力：

1. **VibeCraft 编程工艺 Skill（`skills/vibecraft/SKILL.md` + `rules/AGENTS.md`）**
   - **自动触发**：在对话中提及「审核」「代码审核」「检测代码」「审查代码」「检查代码」「代码体检」等指令即自动激活双轴审查。
   - **防粗暴堆积（复用与封装）**：识别重复代码块、长条件分支链、长 `switch`、重复硬编码字面量与超长/深嵌套函数，引导抽离为内聚、扁平的纯函数或映射表。
   - **防过度封装（简洁与克制）**：拦截单实现 `AbstractBase*`、`Factory`、`StrategyRegistry`、`Manager`、无状态单方法空壳类、参数/解构过宽与无用配置层。
   - **14 条静态代码异味规则 + 多样性排序**：除重复与过度抽象外，还覆盖空 `catch` 静默吞异常、异步函数混用同步阻塞 I/O、高危动态执行 / 原生 HTML 注入、疑似硬编码密钥、复杂单行条件、嵌套三元及残留 `debugger` / `TODO`；同类建议首轮限流 3 条，避免单一告警刷屏。

2. **Antigravity + Codex 双端右侧栏总览卡片**
   - 无需手动切出对话，直接在右侧栏展示：**一句话改动结论、复用/克制双轴评分、按严重级别排序的审查建议、单条/一键「复制全部指令」、文件列表与内联 Diff 预览**。
   - **内置三模式只读工作区审查**：支持一键审查「整个项目」「指定文件」或按业务描述解读「业务逻辑」，支持「复制结果」与「清空」。
   - **内置校验式在线更新**：卡片底部「检查更新」读取 [vibecraft-updates](https://github.com/congge114/vibecraft-updates) 稳定标签，自动校验 Tag SHA、`HEAD` 提交一致性与 `plugin.json` 后安装。

3. **Antigravity 与 Codex 能力对比**

| 能力 | Google Antigravity | OpenAI Codex（桌面版 / 插件） |
| :--- | :--- | :--- |
| **改动来源** | 按会话轮次实时追踪（Hook + `transcript.jsonl` + Git） | 当前本地 Git 工作区改动（含未跟踪新建文件预览） |
| **右侧栏展示** | 右侧「总览」原生卡片 + Aux Pane 独立面板 + 产物 `vibecraft-turn-review.md` + 对话末尾零 Token 内联卡 | 右侧「更改 / 来源」下方原生卡片 + MCP 独立标签页 |
| **只读工作区审查** | 调用 `agy` CLI（整个项目 / 指定文件 / 业务逻辑） | 调用 `codex exec --sandbox read-only`（右侧卡片 & MCP 面板均支持） |
| **重构指令复制** | 支持一键发给当前对话、单条复制、一键「复制全部指令」 | 支持单条复制、一键「复制全部指令」、报告「复制结果」（兼容 Electron 剪贴板回退） |
| **审查驱动模式** | `manual`（默认零打扰）/ `auto-agent`（内置只读子 Agent）/ `byok-silent`（外置 API） | 即时静态体检 + 按需 Codex CLI 只读深审 |
| **在线更新方式** | 校验后调用 `agy plugin install` 更新，重启 Antigravity 生效 | 校验后 `codex-runtime` 更新本机运行目录，重开启动器生效 |

---

## 快速安装

先克隆仓库：

```bash
git clone https://github.com/congge114/vibecraft.git
cd vibecraft
```

### 一、在 Google Antigravity 中使用

#### 1. 安装插件
- **macOS / Linux**：
  ```bash
  sh ./scripts/install.sh
  # 开发者可用软链模式（改源码即时生效）：
  sh ./scripts/install.sh --link
  ```
- **Windows (PowerShell)**：
  ```powershell
  .\scripts\install.ps1
  ```
- **或直接用 npm**：
  ```bash
  npm run install:plugin
  # 卸载：
  npm run uninstall:plugin
  ```

安装后插件位于 `~/.gemini/config/plugins/vibecraft`，Antigravity 会自动加载 `vibecraft` Skill、`vibecraft-reviewer` 子 Agent、`rules/AGENTS.md`、`hooks.json` 以及右侧栏 MCP 面板 `VibeCraft 改动解释`（桌面版 2.34+）。

#### 2. 开启右侧「总览」自动卡片（推荐）
- **由 Antigravity 托管**：在 `~/.gemini/config/config.json` 的 `sidecars` 中加入：
  ```json
  "vibecraft/overview": { "enabled": true }
  ```
- **或手动运行**：当 Antigravity 已开放本机调试接口时（例如通过 Agy Powertools 启动），运行：
  ```bash
  npm run overview
  ```
  默认自动适配 macOS / Windows / Linux 的 `DevToolsActivePort` 路径，也可用环境变量 `ANTIGRAVITY_CDP_PORT_FILE` 指定。打开会话右侧「总览」即可实时看到改动解释、双轴评分、审查建议与工作区审查入口。

#### 3. 独立右侧栏标签页（Aux Pane）
在 Antigravity 桌面版 2.34+ 对话中发送「在右栏打开 VibeCraft 改动解释」，或从「总览 → 插件」打开并点击「加载当前会话」，右上角齿轮可切换 `manual` / `auto-agent` / `byok-silent`（支持 OpenAI / Gemini / Anthropic / 本地 Ollama，切换服务商自动清空旧 Key）。

---

### 二、在 OpenAI Codex 中使用

VibeCraft 为 Codex 提供**两种形态**，可按需任选或同时启用：

#### 方式 A：Codex 本地插件 & MCP 交互面板（推荐，跨平台）
在仓库根目录执行：

```bash
codex plugin marketplace add "$PWD"
codex plugin add vibecraft@vibecraft-local
```

安装后打开新会话：
1. 在右侧「新建标签页 → 更多工具」中选择 **「VibeCraft 改动解释」**，填入项目绝对路径即可查看当前 Git 工作区改动、双轴评分、14 条规则静态体检与逐文件 Diff。
2. 也可在对话中直接让 Codex 调用工具，例如发送「用 VibeCraft 查看当前项目的 Git 改动」。
3. 面板内支持直接发起 **只读工作区审查**（MCP 工具 `start_workspace_audit` / `get_workspace_audit`，底层运行 `codex exec --sandbox read-only --ephemeral`），并一键「复制重构指令」或「复制结果」。

#### 方式 B：Codex 桌面版原生右侧栏卡片（macOS）
可在 Codex / ChatGPT Desktop 对话右侧 **「更改 / 来源」** 下方直接挂载与 Antigravity 同款的 VibeCraft 卡片（含三模式工作区审查、复制全部指令与底部在线检查更新）：

1. 在 `~/Library/Application Support/VibeCraft/projects.json` 写入需要关联的本地 Git 项目绝对路径数组（文件不存在时也能正常启动，只是暂不匹配项目）：
   ```json
   [
     "/path/to/your-project-a",
     "/path/to/your-project-b"
   ]
   ```
2. 先完全退出使用同一配置目录的 ChatGPT / Codex 窗口，然后启动：
   ```bash
   # 使用独立的 VibeCraft CodexProfile（默认）
   node scripts/codex-daily.mjs

   # 或复用你原来的默认 Codex 配置
   node scripts/codex-daily.mjs --default-profile
   ```
   - 如 ChatGPT / Codex 应用不在默认路径 `/Applications/ChatGPT.app/Contents/MacOS/ChatGPT`，可通过 `VIBECRAFT_CODEX_APP` 指定可执行文件路径。
   - 如需将卡片挂载到已开启调试端口的独立实例单个对话窗口，也可运行：
     ```bash
     node scripts/codex-overview.mjs "<独立实例配置目录>" "<目标对话标题>"
     ```
     （更新目标目录默认指向 `~/Library/Application Support/VibeCraft/runtime`，可用 `VIBECRAFT_CODEX_RUNTIME` 覆盖。）

> **更新说明**：官方 Codex 更新后，照常更新应用并通过上述启动方式打开即可；点击卡片底部「检查更新」会将 VibeCraft 更新到本机运行目录，重开启动器生效。若官方客户端改版导致右栏 DOM 结构变化，等待 VibeCraft 发布适配版后一键更新即可。

---

## 本地调试与测试

```bash
# 运行完整单元测试与 UI / 更新冒烟测试
npm test

# 严格校验 Antigravity 插件清单
agy plugin validate . --strict

# 启动右侧栏独立预览服务（默认 http://127.0.0.1:4418）
npm run standalone
# 预览指定 Antigravity 会话：
# http://127.0.0.1:4418/?conversationId=<your-conversation-id>&workspace=/path/to/repo

# 在 Codex 右侧内置浏览器本地预览工作区面板
node scripts/codex-preview.mjs
```

---

## 目录结构

```text
vibecraft/
├── plugin.json                         # Antigravity 插件清单
├── .codex-plugin/plugin.json           # Codex 插件清单
├── .agents/plugins/marketplace.json    # Codex 本地插件市场索引
├── hooks.json                          # Antigravity PostToolUse / PostInvocation / Stop 钩子
├── mcp_config.json                     # Antigravity MCP 配置
├── codex-mcp.json                      # Codex MCP 配置
├── skills/vibecraft/                   # 防重复 / 防过度封装 Skill 与正反例决策表
├── agents/vibecraft-reviewer.md        # 只读代码审查与白话讲解子 Agent
├── rules/AGENTS.md                     # 轻量常驻代码工艺规则
├── lib/                                # 零依赖核心引擎
│   ├── paths.mjs                       # 跨平台目录解析、安全路径边界校验与原子 JSON 读写
│   ├── settings.mjs                    # 审查模式与 BYOK 设置存储
│   ├── transcript-parser.mjs           # Antigravity transcript.jsonl 轮次与编辑提取
│   ├── craft-analyzer.mjs              # 14 条双轴静态体检规则与多样性排序
│   ├── review-store.mjs                # Hook + Transcript + AI Review 状态融合与 ETag
│   ├── review-presenter.mjs            # 原生 Artifact 文档同步与零 Token 内联卡片渲染
│   ├── ai-reviewer.mjs                 # BYOK LLM 调用、Schema 校验与本地兜底解释
│   ├── codex-workspace-review.mjs      # Codex Git 工作区改动分析与预览引擎
│   └── workspace-review-task.mjs       # 双端共享三模式只读工作区审查提示构造
├── scripts/                            # 钩子、双端总览卡片、MCP 服务与安装脚本
│   ├── hook.mjs                        # Antigravity 生命周期钩子入口
│   ├── vibecraft-cli.mjs               # 审查读取 / 写入 / 状态管理 CLI
│   ├── turn-lens-mcp.mjs               # 双端 MCP App 服务（含 Codex 工作区审查工具）
│   ├── overview.mjs                    # Antigravity 右侧总览卡片同步进程
│   ├── overview-card.js                # Antigravity / Codex 共享右侧栏 Shadow DOM 卡片
│   ├── overview-review.mjs             # Antigravity 只读工作区审查（agy CLI）
│   ├── overview-updates.mjs            # 双端在线检查与校验更新（agy / codex-runtime）
│   ├── codex-daily.mjs                 # macOS Codex 桌面版调试管道启动器与右栏同步
│   ├── codex-overview.mjs              # Codex 独立调试实例右栏同步脚本
│   ├── codex-workspace-audit.mjs       # Codex 只读工作区审查（codex exec）
│   ├── codex-preview.mjs               # Codex 本地工作区面板预览入口
│   └── install.{mjs,sh,ps1}            # 跨平台插件安装 / 软链 / 卸载脚本
├── sidecars/
│   ├── turn-lens/                      # 右侧栏交互面板后端与前端 UI
│   └── overview/                       # Antigravity 右侧总览 Sidecar 清单
└── tests/                              # 单元与接口/UI 冒烟测试套件
```

## License

MIT
