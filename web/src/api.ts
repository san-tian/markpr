import type {
  AnnotationsResponse,
  DiffResult,
  FileResponse,
  ForgeProvider,
  GiteaBranch,
  GiteaConnection,
  GiteaIssue,
  GiteaPullRequest,
  GiteaRepo,
  GiteaUser,
  LatexCompileResult,
  PullDetailResponse,
  PullDiffResponse,
  RenderedMarkdown,
  ServerConfig,
  TreeEntry,
} from './types';

export function detectProviderFromUrl(url?: string): ForgeProvider {
  if (!url) return 'gitea';
  try {
    const host = new URL(url.trim()).hostname.toLowerCase();
    if (host === 'github.com' || host === 'www.github.com' || host === 'api.github.com') {
      return 'github';
    }
  } catch {
    const lower = url.trim().toLowerCase();
    if (
      lower.startsWith('https://github.com') ||
      lower.startsWith('https://api.github.com') ||
      lower.startsWith('http://github.com')
    ) {
      return 'github';
    }
  }
  return 'gitea';
}

export function resolveProvider(conn?: GiteaConnection | null): ForgeProvider {
  if (conn?.provider === 'github' || conn?.provider === 'gitea') {
    return conn.provider;
  }
  return detectProviderFromUrl(conn?.url);
}

export function buildAuthHeaders(conn?: GiteaConnection | null): Record<string, string> {
  const headers: Record<string, string> = {};
  if (conn?.url) {
    headers['X-Gitea-Url'] = conn.url;
  }
  if (conn?.token) {
    headers['X-Gitea-Token'] = conn.token;
  }
  if (conn?.provider) {
    headers['X-Markpr-Provider'] = conn.provider;
  }
  return headers;
}

async function apiFetch<T>(
  path: string,
  conn?: GiteaConnection | null,
  init?: RequestInit,
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...buildAuthHeaders(conn),
    ...(init?.headers as Record<string, string> | undefined),
  };

  const res = await fetch(`/api${path}`, {
    ...init,
    headers,
  });

  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }

  if (!res.ok) {
    const errMsg =
      typeof data === 'object' && data !== null && 'error' in data
        ? String((data as { error: unknown }).error)
        : `HTTP ${res.status}`;
    throw new Error(errMsg);
  }

  return data as T;
}

export const api = {
  getConfig: () => apiFetch<ServerConfig>('/config'),

  getMe: (conn: GiteaConnection) =>
    apiFetch<{
      user: GiteaUser;
      provider?: ForgeProvider;
      server_version?: string;
      gitea_version: string;
    }>('/me', conn),

  listRepos: (conn: GiteaConnection) =>
    apiFetch<{ repos: GiteaRepo[] }>('/repos', conn),

  getRepo: (conn: GiteaConnection, owner: string, repo: string) =>
    apiFetch<{ repo: GiteaRepo }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      conn,
    ),

  listBranches: (conn: GiteaConnection, owner: string, repo: string) =>
    apiFetch<{ branches: GiteaBranch[] }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`,
      conn,
    ),

  getTree: (conn: GiteaConnection, owner: string, repo: string, ref?: string) => {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    return apiFetch<{ ref: string; entries: TreeEntry[] }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tree${q}`,
      conn,
    );
  },

  getFile: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    path: string,
    ref?: string,
  ) => {
    const params = new URLSearchParams({ path });
    if (ref) params.set('ref', ref);
    return apiFetch<FileResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/file?${params.toString()}`,
      conn,
    );
  },

  renderMarkdown: (
    content: string,
    ctx?: { owner?: string; repo?: string; path?: string; ref?: string },
  ) =>
    apiFetch<RenderedMarkdown>('/render', null, {
      method: 'POST',
      body: JSON.stringify({ content, ...ctx }),
    }),

  compileLatex: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    payload: {
      path: string;
      ref?: string;
      content_override?: string;
      root_path?: string;
    },
  ) =>
    apiFetch<LatexCompileResult>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/latex/compile`,
      conn,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  diffRaw: (old_content: string, new_content: string, path?: string) =>
    apiFetch<DiffResult>('/diff', null, {
      method: 'POST',
      body: JSON.stringify({ old_content, new_content, path }),
    }),

  saveFile: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    payload: {
      path: string;
      content: string;
      sha?: string;
      base_branch: string;
      message: string;
      mode: 'pr' | 'direct';
      target_branch?: string;
      pr_title?: string;
      pr_body?: string;
      pr_draft?: boolean;
    },
  ) =>
    apiFetch<{
      mode: string;
      branch: string;
      commit: { file_sha: string; commit_sha: string; html_url: string };
      pr: GiteaPullRequest | null;
    }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/save`,
      conn,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  listPulls: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    state: 'open' | 'closed' | 'all' = 'open',
  ) =>
    apiFetch<{ pulls: GiteaPullRequest[] }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=${state}`,
      conn,
    ),

  getPullDetail: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    index: number,
  ) =>
    apiFetch<PullDetailResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${index}`,
      conn,
    ),

  getPullFileDiff: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    index: number,
    path: string,
    baseSha?: string,
    headSha?: string,
  ) => {
    const params = new URLSearchParams({ path });
    if (baseSha) params.set('base_sha', baseSha);
    if (headSha) params.set('head_sha', headSha);
    return apiFetch<PullDiffResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${index}/diff?${params.toString()}`,
      conn,
    );
  },

  annotatePull: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    index: number,
    payload: {
      path: string;
      line_start: number;
      line_end: number;
      quote: string;
      prefix?: string;
      suffix?: string;
      kind: string;
      body: string;
      commit_id?: string;
      on_old_line?: boolean;
    },
  ) =>
    apiFetch<{ delivery: string }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${index}/annotate`,
      conn,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  submitReview: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    index: number,
    payload: { event: 'APPROVED' | 'REQUEST_CHANGES' | 'COMMENT'; body: string; commit_id?: string },
  ) =>
    apiFetch<{ review: unknown }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${index}/review`,
      conn,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  mergePull: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    index: number,
    payload: { method: 'squash' | 'merge' | 'rebase'; message?: string; delete_branch?: boolean },
  ) =>
    apiFetch<{ merged: boolean }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${index}/merge`,
      conn,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  listIssues: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    state: 'open' | 'closed' | 'all' = 'open',
  ) =>
    apiFetch<{ issues: GiteaIssue[] }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=${state}`,
      conn,
    ),

  annotateIssue: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    payload: {
      path: string;
      line_start: number;
      line_end: number;
      quote: string;
      prefix?: string;
      suffix?: string;
      kind: string;
      body: string;
      standalone_issue?: boolean;
      issue_title?: string;
    },
  ) =>
    apiFetch<{ delivery: string; issue: GiteaIssue }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/annotate`,
      conn,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  annotateIssueBatch: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    payload: {
      path: string;
      ref?: string;
      title?: string;
      summary?: string;
      items: Array<{
        path: string;
        line_start: number;
        line_end: number;
        quote: string;
        prefix?: string;
        suffix?: string;
        body: string;
      }>;
    },
  ) =>
    apiFetch<{ delivery: string; issue: GiteaIssue; count: number }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/batch`,
      conn,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  annotatePullBatch: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    index: number,
    payload: {
      path: string;
      ref?: string;
      summary?: string;
      items: Array<{
        path: string;
        line_start: number;
        line_end: number;
        quote: string;
        prefix?: string;
        suffix?: string;
        body: string;
      }>;
    },
  ) =>
    apiFetch<{ delivery: string; count: number }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${index}/batch`,
      conn,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  postIssueComment: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    index: number,
    body: string,
  ) =>
    apiFetch<{ comment: unknown }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${index}/comments`,
      conn,
      { method: 'POST', body: JSON.stringify({ body }) },
    ),

  updateIssueState: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    index: number,
    state: 'open' | 'closed',
  ) =>
    apiFetch<{ issue: GiteaIssue }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${index}`,
      conn,
      { method: 'PATCH', body: JSON.stringify({ state }) },
    ),

  getAnnotations: (
    conn: GiteaConnection,
    owner: string,
    repo: string,
    opts: { path?: string; pr?: number; ref?: string },
  ) => {
    const params = new URLSearchParams();
    if (opts.path) params.set('path', opts.path);
    if (opts.pr) params.set('pr', String(opts.pr));
    if (opts.ref) params.set('ref', opts.ref);
    return apiFetch<AnnotationsResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/annotations?${params.toString()}`,
      conn,
    );
  },
};
