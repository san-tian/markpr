# MarkPR

**English** | [简体中文](README.zh-CN.md)

**Gitea / Forgejo & GitHub-native Markdown & LaTeX Document Studio for Human + AI Agent Collaboration.**

MarkPR gives your self-hosted Gitea / Forgejo **and GitHub (including GitHub Enterprise Server)** repositories a fast, editorial-grade reading, editing, rich-diffing, and inline-annotation experience — while keeping **Git (Gitea / GitHub) as the single source of truth** (zero separate database!). Every edit lands cleanly as a Commit/PR, and every highlight annotation lands natively in PR Review Comments or tracking Issues.

![MarkPR Reader & Inline Highlight Annotations](docs/screenshots/reader-annotations.png)

---

## Screenshots

### PR Review — Rendered Rich Diff & Round Diff
Word-level prose diffs (`<del>` / `<ins>`) alongside rendered KaTeX equations, Round Diff commit-baseline selection, Gitea PR annotations, one-click **Copy Agent Prompt**, and direct Approve / Request Changes / Merge controls.

![MarkPR Rendered Rich Diff & PR Review](docs/screenshots/rich-diff-pr.png)

### Source Word-Level Diff & Line-Level PR Comments
Switch between Rendered Diff and Source Diff at any time, hover any line to click `+`, and post anchored Gitea PR Review Comments inline.

![MarkPR Source Word-Level Diff](docs/screenshots/source-diff-pr.png)

### CodeMirror 6 Raw-Preserving Split Editor (Dark Theme)
Edits raw Markdown without reformatting untouched lines (keeping PR diffs clean), paired with live Rust-rendered split preview, browser draft auto-save, and one-click commit to PR.

![MarkPR CodeMirror 6 Split Editor in Dark Mode](docs/screenshots/editor-split-dark.png)

---

## Why MarkPR?

When revising research papers, technical RFCs, or engineering plans with AI coding agents:

- **Cloud docs (Notion / Feishu)** render beautifully, but lack Git history, crisp diffs, and local agent workflows.
- **Git forges (Gitea / GitHub)** excel at PRs, but reviewing prose diffs and leaving highlight annotations feels like reviewing code.
- **MarkPR bridges both**: a single-binary Rust (`axum`) server with an embedded React + CodeMirror 6 + KaTeX + Mermaid UI that speaks directly to the Gitea REST API.

## Key Features

- **Zero Database / Gitea-Native**: No SQLite, no Postgres, no sync drift. All files, commits, PRs, reviews, and issues live directly in your Gitea/Forgejo instance.
- **Editorial Reading, Math, Diagrams & Repo Images**: Server-side Rust `pulldown-cmark` AST rendering with exact `data-line-start/end` source maps, left-sidebar TOC, KaTeX math (`$...$` / `$$...$$`), lazy-loaded Mermaid diagrams, native proxying for relative repo images (e.g. `figures/*.png`), and Light/Dark themes.
- **First-Class LaTeX (`.tex`) + Live PDF Typography & Page Count**: Powered by [Tectonic](https://tectonic-typesetting.github.io/) (optional, sandboxed `--untrusted` + offline-cacheable) and `pdf.js`. Displays exact compiled page counts, multi-page Retina PDF preview with selectable text, PDF-to-`.tex` floating highlight annotations, clickable compiler diagnostics, `.tex` Outline TOC, CodeMirror 6 `sTeX` split editing (`⌘B` live compile), and one-click PDF download.
- **Diff-Safe Editing (CodeMirror 6)**: Edits raw Markdown and LaTeX directly without reformatting untouched lines, with live split preview, browser draft auto-save, local draft diff preview, and explicit **Direct Push to `main`** or **Create PR** controls.
- **Rendered Rich Diff + Source Word Diff + Round Diff**:
  - **Rendered Diff**: Word-level CJK & Latin inline diffs rendered directly in prose (`<del>` / `<ins>`), powered by Rust's `similar` crate.
  - **Source Diff**: Line + intra-line emphasis diff with clickable `+` buttons to post Gitea PR Review Comments on any line.
  - **Round Diff**: Compare `HEAD` against the last review commit (or any prior PR commit) to verify what an AI agent changed in the latest revision round.
- **Selection Popover + Staging Area → Gitea PR / Merged Issue**:
  - Highlight any text in the rendered document to stage comments instantaneously in the right-hand **Staging Area** (with persistent text highlighting and `localStorage` draft safety).
  - From the Staging Area, **Copy as Text** (ready to paste directly into an AI agent), **Clear**, **Create a single Merged Gitea Issue** (labeled `markpr`), or batch-submit to the active PR.
  - Invisible `<!-- markpr:v1 ... -->` and `<!-- markpr:v1-batch ... -->` text-quote anchors keep every comment re-anchored even after lines shift.
- **First-Class AI Agent Loop**:
  - One-click **Copy Agent Prompt** in the UI exports all unresolved annotations with exact file paths, line ranges, and excerpts.
  - Built-in CLI subcommands (`markpr review list`, `markpr review reply`, `markpr pr open`) let agents fetch annotations and respond directly from the terminal.

## Architecture

```mermaid
flowchart LR
    U[Browser UI<br/>Reader · CodeMirror 6 · Rich Diff] <-->|HTTP / JSON| S[MarkPR Single Binary<br/>Rust axum + pulldown-cmark + similar]
    A[AI Agent / CLI<br/>markpr review list] <-->|Gitea REST API| G[(Self-Hosted Gitea / Forgejo<br/>Repos · Branches · PRs · Reviews · Issues)]
    S <-->|Gitea REST API| G
```

## Quick Start

### Option 1: Docker Compose (Recommended for NAS / Self-Hosting)

```bash
git clone https://github.com/san-tian/markpr.git
cd markpr
# Edit MARKPR_DEFAULT_GITEA_URL / MARKPR_PUBLIC_GITEA_URL in docker-compose.yml
docker compose up -d --build
```

Open `http://<your-host>:3080` and connect using a Gitea **Personal Access Token** (Settings → Applications → Generate Token with `write:repository`, `write:issue`, `read:user`).

### Option 2: Build Single Binary from Source

```bash
# 1. Build frontend
cd web && npm ci && npm run build && cd ..

# 2. Build Rust binary (embeds web/dist via rust-embed)
cargo build --release

# 3. Run server
./target/release/markpr serve \
  --bind 0.0.0.0:3080 \
  --default-gitea-url http://127.0.0.1:3000
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `MARKPR_BIND` | `0.0.0.0:3080` | Server listen address |
| `MARKPR_DEFAULT_GITEA_URL` | — | Internal/default Gitea URL used by the backend |
| `MARKPR_PUBLIC_GITEA_URL` | — | Browser-facing Gitea URL for "Open in Gitea" links (auto-translated to internal URL on API calls) |
| `MARKPR_ALLOW_CUSTOM_URL` | `true` | Allow users to connect to arbitrary Gitea URLs from the UI |
| `MARKPR_DEFAULT_TOKEN` | — | Optional fallback Gitea PAT for strictly private single-user deployments (only sent to `MARKPR_DEFAULT_GITEA_URL`) |
| `MARKPR_DEFAULT_GITHUB_TOKEN` | — | Optional fallback GitHub PAT for private single-user deployments (only sent to `github.com`) |

## Agent CLI Usage

```bash
# Gitea / Forgejo
export GITEA_URL="http://127.0.0.1:3000"
export GITEA_TOKEN="your-pat"

# Or GitHub (auto-detected from URL, or pass --provider github with GITHUB_TOKEN)
# export GITHUB_TOKEN="ghp_..."
# markpr review list --provider github --repo owner/docs --pr 12

# Fetch all unresolved annotations for a PR as an agent-ready prompt
markpr review list --repo owner/docs --pr 12

# Fetch as structured JSON (filterable by file path)
markpr review list --repo owner/docs --pr 12 --path plans/paper.md --json

# Reply to a PR or tracking Issue after pushing fixes
markpr review reply --repo owner/docs --issue 12 --body "Addressed all 3 annotations in commit abc1234."

# Open a PR from an agent branch
markpr pr open --repo owner/docs --head agent/revise-intro --base main --title "docs: tighten intro"
```

## AI Agent Skill (`skills/markpr`)

This repository ships a ready-to-use Agent Skill at [`skills/markpr/SKILL.md`](skills/markpr/SKILL.md) (with a safe credential wrapper at [`skills/markpr/scripts/markpr-env.sh`](skills/markpr/scripts/markpr-env.sh)) compatible with **Antigravity**, **Codex**, **Claude Code**, and **OpenCode**.

Install globally via symlink:

```bash
# Antigravity
ln -sfn "$(pwd)/skills/markpr" ~/.gemini/config/skills/markpr

# Codex
ln -sfn "$(pwd)/skills/markpr" ~/.codex/skills/markpr
```

Then save your Gitea credentials once in `~/.credentials/gitea/markpr.env` (or `~/.config/markpr/env`) with `chmod 600`:

```dotenv
GITEA_URL=https://git.example.com
MARKPR_URL=https://markpr.example.com
GITEA_TOKEN=<personal-access-token>
```

Once installed, agents can automatically publish document drafts as Gitea PRs, pull all unresolved MarkPR annotations, apply surgical semantic-line-break edits for clean Round Diffs, and reply back to Gitea threads.

## Tip: Semantic Line Breaks for Clean Diffs

In Markdown and LaTeX, putting **one sentence per line** keeps rendered paragraphs identical while making Git diffs and inline annotations dramatically cleaner.

## License

MIT
