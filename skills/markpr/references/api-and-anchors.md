# MarkPR API & Annotation Anchor Reference

## Credential Env File Format

Store credentials in `~/.credentials/gitea/markpr.env` or `~/.config/markpr/env` with `chmod 600` (parent directory `chmod 700`):

```dotenv
GITEA_URL=https://git.example.com
MARKPR_URL=https://markpr.example.com
GITEA_TOKEN=<personal-access-token>
```

Required Gitea PAT scopes: `write:repository`, `write:issue`, `read:user`, `read:organization`.

## Embedded Anchor Format

MarkPR embeds an invisible HTML metadata comment at the bottom of Gitea PR Review Comments and tracking Issue comments so highlights re-anchor cleanly after line shifts:

```markdown
> Excerpt selected by reviewer

Reviewer comment text here.

<!-- markpr:v1 {"path":"plans/paper.md","line_start":12,"line_end":14,"quote":"Excerpt selected by reviewer","prefix":"...before ","suffix":" after...","kind":"suggestion"} -->
```

- `kind` values: `suggestion`, `comment`, `question`, `delete`.
- Document tracking issues on `main` use title `[Doc Review] <path>` and label `markpr`.

## MarkPR HTTP Endpoints

When `MARKPR_DEFAULT_TOKEN` is configured on a private MarkPR server (or when `X-Gitea-Url` / `X-Gitea-Token` headers are sent):

- `GET /api/health` — liveness probe
- `GET /api/config` — server public configuration (never returns secrets)
- `GET /api/repos` — list accessible repositories
- `GET /api/repos/{owner}/{repo}/annotations?pr=<N>&path=<path>` — unified unresolved/resolved annotations plus pre-formatted `agent_prompt`
- `POST /api/repos/{owner}/{repo}/save` — commit edits to a PR branch or create a branch + PR atomically
- `POST /api/repos/{owner}/{repo}/pulls/{index}/annotate` — submit PR inline review comment (auto-falls back to anchored PR comment if line is outside diff hunk)
- `POST /api/repos/{owner}/{repo}/issues/annotate` — submit anchored annotation to `[Doc Review] <path>` or a standalone Issue
