---
name: markpr
description: >-
  Use this skill when collaborating with the user on Markdown documents,
  research papers, RFCs, or plans stored in Gitea/Forgejo via MarkPR. Covers
  publishing draft branches as Gitea PRs, pulling unresolved highlight
  annotations from MarkPR PRs or [Doc Review] Issues, applying surgical
  line-preserving revisions for clean Round Diffs, and replying to Gitea
  threads.
---

# MarkPR Document Review & Collaboration Skill

Use MarkPR (`markpr` CLI + Web UI) to run a tight, Git-native review loop between you and the user on Markdown/LaTeX documents hosted in Gitea or Forgejo.

## Prerequisites & Safe Credential Loading

Never print, log, or embed `GITEA_TOKEN` in commands, files, or chat. Always invoke the CLI through the bundled helper [scripts/markpr-env.sh](./scripts/markpr-env.sh), which silently loads credentials from (in order):

1. Already-exported `GITEA_URL` and `GITEA_TOKEN` environment variables
2. `$MARKPR_ENV_FILE` (if set)
3. `~/.credentials/gitea/markpr.env`
4. `~/.config/markpr/env`

Quick sanity check:

```bash
./scripts/markpr-env.sh --version
```

## Core Writing Convention (Semantic Line Breaks)

When writing or editing Markdown (`.md`) or LaTeX (`.tex`) prose for MarkPR review:

- Put **one sentence per line** inside paragraphs. Rendered paragraphs remain identical, while MarkPR's Source Diff, Rendered Rich Diff, and PR line anchors stay surgical.
- Never reformat or re-wrap untouched paragraphs, tables, or lists.

## Workflow 1: Publish a New Draft or Revision as a PR

1. Work on a dedicated feature branch (never push unreviewed drafts straight to `main` unless explicitly requested):
   ```bash
   git checkout -b agent/<short-topic>
   ```
2. Edit the target Markdown document(s) cleanly and inspect `git diff --stat`.
3. Commit and push to the Gitea remote:
   ```bash
   git add <files>
   git commit -m "docs: <concise summary>"
   git push -u origin agent/<short-topic>
   ```
4. Open a Pull Request in Gitea:
   ```bash
   ./scripts/markpr-env.sh pr open \
     --repo <owner>/<repo> \
     --head agent/<short-topic> \
     --base main \
     --title "docs: <concise PR title>" \
     --body "<what changed and what to review>"
   ```
5. Share the PR number and direct MarkPR Web UI links so the user can jump straight to the PR Diff or Full Preview in the browser:
   - PR Diff: `$MARKPR_URL/<owner>/<repo>/pulls/<PR_NUMBER>`
   - PR Full Preview: `$MARKPR_URL/<owner>/<repo>/pulls/<PR_NUMBER>/preview`
   - PR Split (Diff + Preview): `$MARKPR_URL/<owner>/<repo>/pulls/<PR_NUMBER>/split`
   - Specific file in PR Preview: `$MARKPR_URL/<owner>/<repo>/pulls/<PR_NUMBER>/preview/<path/to/doc.md>`

## Workflow 2: Fetch & Address User Annotations (Review Loop)

When the user says they left annotations/comments in MarkPR (either on a PR or on a main-branch `[Doc Review]` Issue):

1. Fetch all unresolved annotations as a structured prompt (or add `--json` for programmatic parsing):
   ```bash
   # For a Pull Request
   ./scripts/markpr-env.sh review list --repo <owner>/<repo> --pr <PR_NUMBER>

   # For a specific file (including [Doc Review] tracking Issues on main)
   ./scripts/markpr-env.sh review list --repo <owner>/<repo> --path <path/to/doc.md>

   # Structured JSON output
   ./scripts/markpr-env.sh review list --repo <owner>/<repo> --pr <PR_NUMBER> --json
   ```
2. Review every unresolved comment carefully (`path`, `line_start..line_end`, `quote`, `body`):
   - If the comment requests an edit, rewrite, or deletion: apply the change precisely on the PR's head branch (or create a new PR branch if the comment came from a main-branch Issue).
   - If the comment asks a question rather than requesting a prose edit: answer clearly in the PR/Issue reply without making speculative text changes.
3. Verify the diff is clean and minimal:
   ```bash
   git diff
   ```
4. Commit and push the revision round (MarkPR's **Round Diff** will automatically compare this new commit against the user's previous review commit):
   ```bash
   git add <files>
   git commit -m "docs: address review round on #<PR_OR_ISSUE>"
   git push
   ```
5. Post a concise item-by-item summary back to Gitea:
   ```bash
   ./scripts/markpr-env.sh review reply \
     --repo <owner>/<repo> \
     --issue <PR_OR_ISSUE_NUMBER> \
     --body "Addressed annotations in commit $(git rev-parse --short HEAD):
   - L12: tightened latency claim with P95 measurement
   - L45: clarified question regarding frame-slot reuse"
   ```

## Reference

For HTTP API endpoints, `<!-- markpr:v1 ... -->` annotation anchor schema, and env file format, see [references/api-and-anchors.md](./references/api-and-anchors.md).
