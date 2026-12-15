import React, { useState } from 'react';
import { KeyRound, Link2, Loader2, X } from 'lucide-react';
import { api } from '../api';
import type { GiteaConnection, GiteaUser, ServerConfig } from '../types';

interface Props {
  initial: GiteaConnection;
  serverConfig: ServerConfig | null;
  canClose: boolean;
  onClose: () => void;
  onConnected: (conn: GiteaConnection, user: GiteaUser, giteaVersion: string) => void;
}

export const ConnectModal: React.FC<Props> = ({
  initial,
  serverConfig,
  canClose,
  onClose,
  onConnected,
}) => {
  const [url, setUrl] = useState(
    initial.url || serverConfig?.default_gitea_url || 'http://127.0.0.1:3000',
  );
  const [token, setToken] = useState(initial.token || '');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const allowCustomUrl = serverConfig?.allow_custom_url ?? true;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const conn: GiteaConnection = {
        url: url.trim().replace(/\/+$/, ''),
        token: token.trim(),
      };
      const res = await api.getMe(conn);
      onConnected(conn, res.user, res.gitea_version);
    } catch (err) {
      setError(err instanceof Error ? err.message : '连接 Gitea 失败');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <form className="modal-card" onSubmit={handleSubmit}>
        <div className="modal-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Link2 size={16} /> 连接 Gitea / Forgejo 实例
          </span>
          {canClose && (
            <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
              <X size={16} />
            </button>
          )}
        </div>
        <div className="modal-body">
          <div>
            <label className="field-label">Gitea 实例地址</label>
            <input
              className="text-input"
              type="url"
              required
              disabled={!allowCustomUrl}
              placeholder="https://git.example.com"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
            <div className="field-hint">
              支持私有 Gitea 或 Forgejo；所有编辑与批注直接写入对应仓库的 PR 与 Issue。
            </div>
          </div>

          <div>
            <label className="field-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <KeyRound size={13} /> Personal Access Token (PAT)
            </label>
            <input
              className="text-input"
              type="password"
              required={!serverConfig?.has_default_token}
              placeholder={
                serverConfig?.has_default_token
                  ? '已配置服务端默认 Token（留空或填个人 Token 覆盖）'
                  : '在 Gitea 右上角 设置 -> 应用 -> 生成令牌'
              }
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
            <div className="field-hint">
              需要 <code>write:repository</code>、<code>write:issue</code>（及 <code>read:user</code>）权限。Token 仅保存在当前浏览器 localStorage。
            </div>
          </div>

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
            {loading ? '验证连接中...' : '连接并进入工作台'}
          </button>
        </div>
      </form>
    </div>
  );
};
