# MarkPR

[English](README.md) | **简体中文**

**面向「人类 + AI Agent 协作」的 Gitea / Forgejo & GitHub 原生 Markdown 与 LaTeX 文档工作台。**

MarkPR 为你自托管的 Gitea（或 Forgejo）以及 **GitHub（含 GitHub Enterprise Server）** 仓库提供接近飞书 / Notion 的流畅阅读、源码保真编辑、渲染态 Diff 审阅与划词批注体验——同时坚持 **Git 托管平台即唯一真相源（零独立数据库）**。所有编辑原生落盘为 Commit / Pull Request，所有划词批注原生落盘为 PR Review 评论或追踪 Issue。

![MarkPR 阅读预览与划词批注](docs/screenshots/reader-annotations.png)

---

## 界面预览

### PR 审阅 —— 渲染态词级 Rich Diff 与轮次对比（Round Diff）
支持中英文词级增删高亮（`<del>` / `<ins>`）、KaTeX 数学公式对比、按历史 Review / Commit 切换 **本轮增量对比**、右侧批注流、一键 **复制 Agent 修改指令**，以及直接执行 Approve / Request Changes / Merge PR。

![MarkPR 渲染态 Rich Diff 与 PR 审阅](docs/screenshots/rich-diff-pr.png)

### 源码词级 Diff 与行级 PR 评论
随时在「渲染态 Diff」和「源码词级 Diff」间切换，悬停任意代码/文本行点击 `+` 即可直接发布带行号锚点的 Gitea PR Review 评论。

![MarkPR 源码词级 Diff](docs/screenshots/source-diff-pr.png)

### CodeMirror 6 原文保真双栏编辑器（深色模式）
直接操作原始 Markdown 文本缓冲区，**绝不重排未改动行**（彻底杜绝富文本编辑器序列化炸 Diff 的问题）；内置 Rust 实时双栏预览、浏览器草稿自动暂存、提交前草稿 Diff 预览，以及一键提交到已有 PR 或自动建分支开新 PR。

![MarkPR CodeMirror 6 双栏编辑器深色模式](docs/screenshots/editor-split-dark.png)

---

## 为什么做 MarkPR？

在和 AI Coding Agent 协作打磨论文、技术 RFC 或实验计划（Plan）时：

- **云文档（飞书 / Notion）**：排版阅读与划词评论体验好，但缺少 Git 版本历史、词级 Diff 审核，也难以与本地 Agent 工作流打通。
- **代码托管（Gitea / GitHub）**：PR 流程严谨，但按源码行审阅长段落文档和划词批注并不顺手。
- **MarkPR 将两者结合**：单个 Rust（`axum`）可执行文件内嵌 React + CodeMirror 6 + KaTeX + Mermaid 前端，直连你的私有 Gitea / Forgejo REST API，开箱即用。

## 核心特性

- **零数据库 / Gitea 原生**：无需 SQLite 或 PostgreSQL，不维护额外状态。所有文档、提交记录、PR、Review 评论与 Issue 均直接存放在你的 Gitea / Forgejo 实例中。
- **精致排版与原生资源代理**：Rust 服务端通过 `pulldown-cmark` 解析 Markdown 并注入精确源码行号映射（`data-line-start/end`），内置左侧大纲目录（TOC）、KaTeX 数学公式（`$...$` / `$$...$$`）、按需懒加载 Mermaid 图表、**仓库相对路径图片代理**（如 `figures/*.png` 在阅读器、双栏预览与 Rich Diff 中直接渲染）以及深浅色主题。
- **原生 LaTeX（`.tex`）编译排版、页数统计与 PDF 划词批注**：集成沙箱化 [Tectonic](https://tectonic-typesetting.github.io/) 编译器（支持离线缓存）与 `pdf.js` 渲染器，打开 `.tex` 论文即可直观查看**实时总页数**、双栏学术排版、大纲跳转、编译警告/报错定位与一键下载 PDF；支持直接在编译后的 PDF 页面上划词添加批注（自动匹配回 `.tex` 源码行）以及 CodeMirror 6 源码 + PDF 实时双栏编辑（`⌘B` 触发编译）。
- **零噪声编辑 → 直推主分支或提交 PR（CodeMirror 6）**：原文保真编辑 Markdown / LaTeX、实时双栏预览、`localStorage` 防丢草稿、一键对比未提交草稿 Diff，保存时可显式选择 **直接推到 `main`** 或 **创建 / 追加 PR**。
- **三合一 Diff 审阅**：
  - **渲染态 Rich Diff**：基于 Rust `similar` 引擎的中英文词级语义 Diff，直观展示正文增删改。
  - **源码词级 Diff**：双行号 + 行内词级高亮，点击 `+` 原地提交 Gitea PR 行级评论。
  - **轮次增量对比（Round Diff）**：对比 `HEAD` 与上次 Review Commit（或任意提交），快速核对 Agent 最新一轮是否把批注改到位。
- **划词悬浮批注 + 右侧暂存区 → 合并 Issue / PR**：
  - 在阅读态划选任意文本，浮窗紧贴选区弹出并保持持久高亮，输入评论秒级加入右侧 **「暂存区」**（自动 `localStorage` 持久化，不打断长文阅读）。
  - 在暂存区支持一键 **复制文本**（直接喂给 AI Agent）、**清空**、**创建一条合并 Gitea Issue**（自动打 `markpr` 标签），或批量提交到当前 PR。
  - 评论内自动附带不可见的 `<!-- markpr:v1 ... -->` / `<!-- markpr:v1-batch ... -->` 上下文锚点，改稿行号偏移后仍可自动重定位高亮，且 `markpr review list` CLI 可逐条拆解读取。
- **一等公民级 AI Agent 协作闭环**：
  - 界面一键 **复制 Agent 指令**，导出全部未解决批注（含文件路径、行号范围、选中原文与修改要求）。
  - 同二进制内置 CLI（`markpr review list` / `markpr review reply` / `markpr pr open`）并附带开箱即用的 Agent Skill（[`skills/markpr/SKILL.md`](skills/markpr/SKILL.md)）。

## 架构概览

```mermaid
flowchart LR
    U[浏览器前端<br/>阅读批注 · CodeMirror 6 · Rich Diff] <-->|HTTP / JSON| S[MarkPR 单二进制服务<br/>Rust axum + pulldown-cmark + similar]
    A[AI Agent / CLI<br/>markpr review list] <-->|Gitea REST API| G[(私有 Gitea / Forgejo<br/>Repos · Branches · PRs · Reviews · Issues)]
    S <-->|Gitea REST API| G
```

## 快速开始

### 方式一：Docker Compose（推荐用于 NAS / 自托管）

```bash
git clone https://github.com/san-tian/markpr.git
cd markpr
# 按需修改 docker-compose.yml 中的 MARKPR_DEFAULT_GITEA_URL / MARKPR_PUBLIC_GITEA_URL
docker compose up -d --build
```

打开 `http://<你的主机>:3080`，使用 Gitea **Personal Access Token（PAT）** 连接即可（在 Gitea 右上角「设置 → 应用 → 生成新令牌」，勾选 `write:repository`、`write:issue`、`read:user`、`read:organization`）。

### 方式二：源码构建单二进制

```bash
# 1. 构建前端产物
cd web && npm ci && npm run build && cd ..

# 2. 构建 Rust 单二进制（通过 rust-embed 自动内嵌 web/dist）
cargo build --release

# 3. 启动服务
./target/release/markpr serve \
  --bind 0.0.0.0:3080 \
  --default-gitea-url http://127.0.0.1:3000
```

## 环境变量说明

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `MARKPR_BIND` | `0.0.0.0:3080` | 服务监听地址 |
| `MARKPR_DEFAULT_GITEA_URL` | — | 后端访问 Gitea 的默认/内网地址（如 `http://host.docker.internal:3000`） |
| `MARKPR_PUBLIC_GITEA_URL` | — | 浏览器展示与「在 Gitea 中打开」使用的公网/局域网地址（后端会自动转换为内网地址请求） |
| `MARKPR_ALLOW_CUSTOM_URL` | `true` | 是否允许用户在前端界面切换连接其他 Gitea 实例 |
| `MARKPR_DEFAULT_TOKEN` | — | 可选 Gitea 默认 PAT（仅发送至 `MARKPR_DEFAULT_GITEA_URL`，绝不泄露给 GitHub 或其他自定义实例） |
| `MARKPR_DEFAULT_GITHUB_TOKEN` | — | 可选 GitHub 默认 PAT（仅发送至 `github.com`，适合私有内网单人部署） |

## Agent CLI 用法

```bash
# Gitea / Forgejo
export GITEA_URL="http://127.0.0.1:3000"
export GITEA_TOKEN="your-pat"

# 或直接连接 GitHub（自动识别 URL，也可配合 GITHUB_TOKEN + --provider github）
# export GITHUB_TOKEN="ghp_..."
# markpr review list --provider github --repo owner/docs --pr 12

# 拉取指定 PR 的全部未解决批注（直接输出适合喂给 Agent 的结构化 Prompt）
markpr review list --repo owner/docs --pr 12

# 以 JSON 格式输出，并按文件路径过滤
markpr review list --repo owner/docs --pr 12 --path plans/paper.md --json

# 修改并 push 后回复对应 PR 或 Issue
markpr review reply --repo owner/docs --issue 12 --body "已在 commit abc1234 中完成全部 3 条批注修改。"

# 从 Agent 分支自动创建 PR
markpr pr open --repo owner/docs --head agent/revise-intro --base main --title "docs: 精简引言部分"
```

## 内置 AI Agent Skill（`skills/markpr`）

本仓库在 [`skills/markpr/SKILL.md`](skills/markpr/SKILL.md) 提供了可直接安装使用的 Agent Skill（附带静默加载凭据的安全封装脚本 [`skills/markpr/scripts/markpr-env.sh`](skills/markpr/scripts/markpr-env.sh)），兼容 **Antigravity**、**Codex**、**Claude Code** 与 **OpenCode**。

一行软链安装到全局 Skill 目录：

```bash
# Antigravity
ln -sfn "$(pwd)/skills/markpr" ~/.gemini/config/skills/markpr

# Codex
ln -sfn "$(pwd)/skills/markpr" ~/.codex/skills/markpr
```

随后将 Gitea 凭据保存到 `~/.credentials/gitea/markpr.env`（或 `~/.config/markpr/env`，权限设为 `chmod 600`）：

```dotenv
GITEA_URL=https://git.example.com
MARKPR_URL=https://markpr.example.com
GITEA_TOKEN=<personal-access-token>
```

安装完成后，AI Agent 即可自动执行「新建分支提 PR → 拉取 MarkPR 划词批注 → 语义换行精准修改 → 推送触发 Round Diff → 回帖总结」完整闭环。

## 写作小技巧：语义换行（Semantic Line Breaks）

在编写 Markdown 或 LaTeX 论文/计划时，建议**每句话独立占一行**。渲染后的段落排版完全不变，但 Git Diff、词级对比与 PR 行级批注会精确到单句，审阅体验提升非常明显。

## 开源协议

MIT
