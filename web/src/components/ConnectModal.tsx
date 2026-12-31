import React, { useState } from 'react';
import { GitBranch, KeyRound, Link2, Loader2, X } from 'lucide-react';
import { api, resolveProvider } from '../api';
import type { ForgeProvider, GiteaConnection, GiteaUser, ServerConfig } from '../types';
import { loadSavedProfile, saveProfile } from '../utils/tabs';

interface Props {
  initial: GiteaConnection;
  initialProviderOverride?: ForgeProvider;
  hasExistingTabs?: boolean;
  defaultOpenInNewTab?: boolean;
  serverConfig: ServerConfig | null;
  canClose: boolean;
  onClose: () => void;
  onConnected: (
    conn: GiteaConnection,
    user: GiteaUser,
    serverVersion: string,
    provider: ForgeProvider,
    openInNewTab: boolean,
  ) => void;
}

export const ConnectModal: React.FC<Props> = ({
  initial,
  initialProviderOverride,
  hasExistingTabs = false,
  defaultOpenInNewTab = false,
  serverConfig,
  canClose,
  onClose,
  onConnected,
}) => {
  const currentInitialProvider = resolveProvider(initial);
  const initialProvider = initialProviderOverride ?? currentInitialProvider;
  const defaultGiteaUrl = serverConfig?.default_gitea_url || 'http://127.0.0.1:3000';
  const savedGitea = loadSavedProfile('gitea');
  const savedGithub = loadSavedProfile('github');

  const [provider, setProvider] = useState<ForgeProvider>(initialProvider);
  const [openInNewTab, setOpenInNewTab] = useState<boolean>(
    hasExistingTabs && (defaultOpenInNewTab || initialProvider !== currentInitialProvider),
  );
  const [giteaUrl, setGiteaUrl] = useState(
    currentInitialProvider === 'gitea' && initial.url
      ? initial.url
      : savedGitea.url || defaultGiteaUrl,
  );
  const [giteaToken, setGiteaToken] = useState(
    currentInitialProvider === 'gitea' ? initial.token || '' : savedGitea.token || '',
  );
  const [githubUrl, setGithubUrl] = useState(
    currentInitialProvider === 'github' && initial.url
      ? initial.url
      : savedGithub.url || 'https://github.com',
  );
  const [githubToken, setGithubToken] = useState(
    currentInitialProvider === 'github' ? initial.token || '' : savedGithub.token || '',
  );

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const allowCustomUrl = serverConfig?.allow_custom_url ?? true;
  const isGitHub = provider === 'github';
  const url = isGitHub ? githubUrl : giteaUrl;
  const token = isGitHub ? githubToken : giteaToken;
  const setUrl = isGitHub ? setGithubUrl : setGiteaUrl;
  const setToken = isGitHub ? setGithubToken : setGiteaToken;

  const isDefaultGiteaUrl =
    !isGitHub &&
    Boolean(serverConfig?.default_gitea_url) &&
    url.trim().replace(/\/+$/, '') ===
      (serverConfig?.default_gitea_url || '').trim().replace(/\/+$/, '');
  const isPublicGithubUrl =
    isGitHub &&
    /^https?:\/\/(www\.|api\.)?github\.com\/?$/i.test(url.trim());
  const canUseDefaultToken =
    (isDefaultGiteaUrl && Boolean(serverConfig?.has_default_token)) ||
    (isPublicGithubUrl && Boolean(serverConfig?.has_default_github_token));

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const cleanUrl = url.trim().replace(/\/+$/, '');
      const cleanToken = token.trim();
      const conn: GiteaConnection = {
        url: cleanUrl,
        token: cleanToken,
        provider,
      };
      const res = await api.getMe(conn);
      const resolvedProvider: ForgeProvider = res.provider ?? provider;
      saveProfile(resolvedProvider, cleanUrl, cleanToken);
      onConnected(
        { ...conn, provider: resolvedProvider },
        res.user,
        res.server_version || res.gitea_version,
        resolvedProvider,
        hasExistingTabs && openInNewTab,
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : `连接 ${isGitHub ? 'GitHub' : 'Gitea'} 失败`,
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <form className="modal-card" onSubmit={handleSubmit}>
        <div className="modal-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Link2 size={16} /> 连接代码托管平台
          </span>
          {canClose && (
            <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
              <X size={16} />
            </button>
          )}
        </div>
        <div className="modal-body">
          {allowCustomUrl && (
            <div>
              <label className="field-label">平台类型</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className={`btn ${!isGitHub ? 'btn-primary' : ''}`}
                  style={{ flex: 1 }}
                  onClick={() => {
                    setProvider('gitea');
                    if (hasExistingTabs && currentInitialProvider !== 'gitea') {
                      setOpenInNewTab(true);
                    }
                    setError(null);
                  }}
                >
                  <GitBranch size={14} /> Gitea / Forgejo
                </button>
                <button
                  type="button"
                  className={`btn ${isGitHub ? 'btn-primary' : ''}`}
                  style={{ flex: 1 }}
                  onClick={() => {
                    setProvider('github');
                    if (hasExistingTabs && currentInitialProvider !== 'github') {
                      setOpenInNewTab(true);
                    }
                    setError(null);
                  }}
                >
                  <Link2 size={14} /> GitHub
                </button>
              </div>
            </div>
          )}

          <div>
            <label className="field-label">
              {isGitHub ? 'GitHub 地址' : 'Gitea 实例地址'}
            </label>
            <input
              className="text-input"
              type="url"
              required
              disabled={!allowCustomUrl}
              placeholder={isGitHub ? 'https://github.com' : 'https://git.example.com'}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
            <div className="field-hint">
              {isGitHub
                ? '默认填写 https://github.com（也支持 GitHub Enterprise Server 地址）；所有编辑与批注直接写入对应 GitHub 仓库的分支、PR 与 Issue。'
                : '支持私有 Gitea 或 Forgejo；所有编辑与批注直接写入对应仓库的 PR 与 Issue。'}
            </div>
          </div>

          <div>
            <label className="field-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <KeyRound size={13} /> Personal Access Token (PAT)
            </label>
            <input
              className="text-input"
              type="password"
              required={!canUseDefaultToken}
              placeholder={
                canUseDefaultToken
                  ? '已配置服务端默认 Token（留空或填个人 Token 覆盖）'
                  : isGitHub
                    ? 'ghp_... 或 github_pat_...（Settings → Developer settings → PAT）'
                    : '在 Gitea 右上角 设置 -> 应用 -> 生成令牌'
              }
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
            <div className="field-hint">
              {isGitHub ? (
                <>
                  支持 Classic PAT（勾选 <code>repo</code>）或 Fine-grained PAT（开启{' '}
                  <code>Contents</code>、<code>Pull requests</code>、<code>Issues</code>{' '}
                  读写权限）。Token 仅保存在当前浏览器 localStorage，两个平台的凭据分开记忆，随时一键切换。
                </>
              ) : (
                <>
                  需要 <code>write:repository</code>、<code>write:issue</code>（及{' '}
                  <code>read:user</code>）权限。Token 仅保存在当前浏览器 localStorage。
                </>
              )}
            </div>
          </div>

          {hasExistingTabs && (
            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 12.5,
                color: 'var(--text-secondary)',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={openInNewTab}
                onChange={(e) => setOpenInNewTab(e.target.checked)}
              />
              在新标签页中打开（保留当前已打开的仓库标签页）
            </label>
          )}

          {error && (
            <div
              style={{
                padding: '9px 12px',
                borderRadius: 8,
                background: 'var(--del-bg)',
                color: 'var(--del-text)',
                fontSize: 12.5,
              }}
            >
              {error}
            </div>
          )}
        </div>
        <div className="modal-footer">
          {canClose && (
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
          )}
          <button type="submit" className="btn btn-primary" disabled={loading}>
            {loading && <Loader2 size={14} className="spin" />}
            {loading
              ? '验证连接中...'
              : hasExistingTabs && openInNewTab
                ? `在新标签页连接 ${isGitHub ? 'GitHub' : 'Gitea'}`
                : `连接 ${isGitHub ? 'GitHub' : 'Gitea'} 并进入工作台`}
          </button>
        </div>
      </form>
    </div>
  );
};
