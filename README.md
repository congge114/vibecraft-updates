# VibeCraft (`vibecraft`)

> **让 AI 写代码既不粗暴复制粘贴，也不乱造复杂框架；并在 Antigravity 对话页右侧栏实时审查、白话解释每一轮代码改动。**

VibeCraft 是一个面向 Google Antigravity 的开源一体化插件（零运行时第三方依赖，纯 Node.js ≥ 20），包含两大核心能力：

1. **VibeCraft 编程工艺 Skill（`skills/vibecraft/SKILL.md` + `rules/AGENTS.md`）**
   - **自动触发**：只要在对话中提及「审核」「代码审核」「检测代码」「代码检测」「审查代码」「检查代码」等指令即自动激活执行双轴代码审查。
   - **防粗暴堆积（Cohesion）**：识别 ≥2–3 处重复规则、平行分支样板与超长面条函数，引导 AI 抽离为内聚、扁平的纯函数或映射表，优先复用项目已有工具。
   - **防过度封装（Restraint）**：严禁为简单任务发明单实现 `AbstractBase*`、`Factory`、`StrategyRegistry`、`Manager`、透传空壳或未使用的“未来配置”。
   - **区分偶发相似与真实重复**：避免把语义无关的两个分支硬揉成一个充满布尔开关的怪物函数。

2. **Turn Lens 免点开双通道 + 右侧栏插件（`sidecars/turn-lens/` + `hooks.json` + `agents/vibecraft-reviewer.md`）**
   - **免点开自动呈现**：
     - **右侧总览的「产物」入口**：每轮代码改动或审查完成后更新 `vibecraft-turn-review.md`，点击 `Vibecraft Turn Review` 可在右侧阅读完整结论。
     - **对话末尾零 Token 内联卡片**：通过官方 `PostInvocation` 钩子的 `metadata.user_markdown` 直接在对话流渲染精简改动解释与双轴红绿灯（`systemMessage` 留空，不占模型上下文 token），并附带一键跳转完整文档与右侧栏链接。
   - **对话页右侧栏（Aux Pane）交互面板**：Antigravity 桌面版 2.34+ 中发送「在右栏打开 VibeCraft 改动解释」，即可打开原生标签页。标签页打开后自动刷新，支持切换轮次，查看改动摘要、双轴评分、文件和 Diff。也可从「总览 → 插件」打开，再点「加载当前会话」。
   - **双轴代码平衡仪表**：实时展示本轮的「复用与封装」与「简洁与克制」评分与红黄绿健康灯。
   - **三种审查驱动模式（右上角齿轮随时切换）**：
     - **默认 · 即时静态体检 + 手动点选解读（`manual`，零打扰）**：每轮结束零延迟输出静态双轴体检（免点开内联卡 + 右侧 Artifact 文档），绝不额外占用对话步骤；需要深度白话解释时点击按钮调用内置审查子 Agent（零 API Key）。
     - **可选 · 内置审查子 Agent 自动模式（`auto-agent`，零 API Key）**：仅在生产代码改动达到行数门槛时，轮次结束后自动调用轻量只读子 Agent `vibecraft-reviewer` 写入深度解释。
     - **可选 · 外置模型静默解读（`byok-silent`，OpenAI / Gemini / Anthropic / 本地 Ollama）**：不打断对话；打开右侧栏时对已结束轮次自动调用配置 API，未开栏时由静态卡与 Artifact 兜底。切换服务商或接口域名时自动清空旧 API Key 防止凭据泄漏。
   - **一键重构联动**：点击任意发现的问题即可把精准重构指令直接发给当前对话 Agent，点击文件名可在 Antigravity 中直接打开查看。

---

## 快速安装

```bash
git clone https://github.com/congge114/vibecraft.git
cd vibecraft
```

### macOS / Linux
```bash
sh ./scripts/install.sh
```
（开发者可用 `sh ./scripts/install.sh --link` 软链安装，修改源码即时生效。）

### Windows (PowerShell)
```powershell
.\scripts\install.ps1
```

### 或直接用 Node / npm
```bash
npm run install:plugin
# 卸载：
npm run uninstall:plugin
```

安装完成后插件位于 `~/.gemini/config/plugins/vibecraft`，Antigravity 会自动发现并加载：
- 技能：`vibecraft`
- 审查子 Agent：`vibecraft-reviewer`
- 规则：`rules/AGENTS.md`
- 生命周期钩子：`hooks.json`
- 对话页右侧栏：`VibeCraft 改动解释`（`mcp_config.json`，桌面版 2.34+）

---

## 本地调试与测试

### 直接在 Antigravity 右侧总览查看

使用 Node.js 22+（核心插件兼容 Node.js 20+）。当 Antigravity 已开放本机调试接口时（例如通过 Agy Powertools 启动），从项目运行 `npm run overview`（默认自动适配 macOS / Windows / Linux 的 `DevToolsActivePort` 路径，也可用 `ANTIGRAVITY_CDP_PORT_FILE` 覆盖）。打开会话右侧的「总览」即可看到最近一轮改动的摘要、双轴评分、改动要点、审查建议和文件明细。同步会持续随会话和改动更新，可按 Ctrl+C 结束并移除卡片。

若已安装本插件，可让 Antigravity 管理同步进程。在 `~/.gemini/config/config.json` 的 `sidecars` 对象中加入 `"vibecraft/overview": { "enabled": true }`。本机调试接口的位置可用 `ANTIGRAVITY_CDP_PORT_FILE` 指定。

卡片底部的「检查更新」读取 [vibecraft-updates](https://github.com/congge114/vibecraft-updates) 发布的稳定版本标签。选择并确认安装后，插件会暂存并校验该版本，再通过 `agy plugin install` 更新本机插件。此操作需要本机可用的 Git 和 `agy` 命令。安装完成后重启 Antigravity 加载新版本。

总览卡片挂在 Antigravity 的原生滚动区，样式和内容独立于 PowerTools 的进度、限额等组件。

### 在 Codex 桌面版右侧查看

在 macOS 上，可通过 `node scripts/codex-daily.mjs`（或自定义启动器，支持用 `VIBECRAFT_CODEX_PROFILE` 指定默认配置目录）经由本机调试管道启动官方 Codex / ChatGPT 应用并挂载右侧总览卡片。启动前先完全退出使用同一配置目录的实例，打开对话右侧「更改／来源」区域即可看到 VibeCraft。

Codex 卡片显示当前 Git 工作区的改动。关联已登记的本地 Git 项目后，可审查整个项目、审查指定文件或按业务描述解释代码，报告由 Codex CLI 生成。AGY 卡片按会话轮次展示改动，工作区审查由 AGY CLI 执行。

官方 Codex 更新后，重新通过快捷方式启动即可使用更新后的应用。VibeCraft 卡片的「检查更新」会读取更新仓库。Codex 总览会安装到本机运行目录，重开对应启动器后生效。AGY 通过 `agy plugin install` 安装，重启 Antigravity 后生效。若官方应用更新了右栏结构，卡片可能需要 VibeCraft 发布适配版。

**独立插件标签页**


在本仓库运行以下命令，安装 Codex 本地插件。

```bash
codex plugin marketplace add "$PWD"
codex plugin add vibecraft@vibecraft-local
```

打开新会话，在右侧「新建标签页 → 更多工具」中选择「VibeCraft 改动解释」。填写项目绝对路径即可读取本地 Git 改动，也可以在会话里发送「用 VibeCraft 查看当前项目的 Git 改动」。面板显示工作区的待提交改动、双轴评分、审查建议和逐文件差异。

本地预览可运行 `node scripts/codex-preview.mjs`，将打印出的地址打开在 Codex 右侧内置浏览器。

```bash
# 运行完整单元与接口冒烟测试
npm test

# 启动右侧栏独立预览服务（默认 http://127.0.0.1:4418）
npm run standalone
# 预览指定会话：
# http://127.0.0.1:4418/?conversationId=<your-conversation-id>&workspace=/path/to/repo
```

---

## 目录结构

```text
vibecraft/
├── plugin.json                        # Antigravity 插件清单
├── hooks.json                         # PostToolUse 改动捕获 + Stop 自动审查触发
├── skills/vibecraft/                  # 防重复 / 防过度封装 Skill 与正反例决策表
├── agents/vibecraft-reviewer.md       # 只读代码审查与白话讲解子 Agent
├── rules/AGENTS.md                    # 轻量常驻规则
├── lib/                               # 零依赖核心引擎
│   ├── paths.mjs                      # 跨平台目录解析与原子 JSON 读写
│   ├── settings.mjs                   # 审查模式与 BYOK 设置存储
│   ├── transcript-parser.mjs          # 会话 transcript.jsonl 轮次与编辑提取
│   ├── craft-analyzer.mjs             # 双轴静态体检（重复块检测 / 过度抽象检测 / Diff）
│   ├── review-store.mjs               # Hook + Transcript + AI Review 状态融合与 ETag
│   ├── review-presenter.mjs           # 原生 Artifact 文档同步与零 Token 内联卡片渲染
│   └── ai-reviewer.mjs                # BYOK LLM 调用、Schema 校验与本地兜底解释
├── scripts/                           # Hook 入口、审查 CLI 与跨平台安装脚本
├── sidecars/turn-lens/                # Antigravity Aux Pane 右侧栏后端与前端 UI
└── tests/                             # 自动化测试套件
```

## License

MIT
