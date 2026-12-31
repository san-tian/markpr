import React, { useState } from 'react';
import { GitBranch, GitPullRequest, Loader2, X } from 'lucide-react';
import type { ForgeProvider, GiteaBranch, GiteaPullRequest } from '../types';

interface Props {
  provider: ForgeProvider;
  filePath: string;
  defaultBranch: string;
  branches: GiteaBranch[];
  activePr: GiteaPullRequest | null;
  initialMode: 'pr' | 'direct';
  onClose: () => void;
  onConfirm: (opts: {
    mode: 'pr' | 'direct';
    directBranch: string;
    message: string;
    prTitle: string;
    prBody: string;
    prDraft: boolean;
  }) => Promise<void>;
}

export const CommitPrModal: React.FC<Props> = ({
  provider,
  filePath,
  defaultBranch,
  branches,
  activePr,
  initialMode,
  onClose,
  onConfirm,
}) => {
  const [mode, setMode] = useState<'pr' | 'direct'>(initialMode);
  const [directBranch, setDirectBranch] = useState<string>(defaultBranch || 'main');
  const [message, setMessage] = useState(`docs: revise ${filePath}`);
  const [prTitle, setPrTitle] = useState(`docs: update ${filePath}`);
  const [prBody, setPrBody] = useState('');
  const [prDraft, setPrDraft] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const providerLabel = provider === 'github' ? 'GitHub' : 'Gitea';

  const branchOptions = branches.some((b) => b.name === directBranch)
    ? branches.map((b) => b.name)
    : [directBranch, ...branches.map((b) => b.name)];

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      await onConfirm({ mode, directBranch, message, prTitle, prBody, prDraft });
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <form className="modal-card" onSubmit={handleSubmit}>
        <div className="modal-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            {mode === 'pr' ? <GitPullRequest size={16} /> : <GitBranch size={16} />}
            保存并提交到 {providerLabel}
          </span>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
            目标文件：<code>{filePath}</code>
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className={`btn ${mode === 'pr' ? 'btn-primary' : ''}`}
              style={{ flex: 1 }}
              onClick={() => setMode('pr')}
            >
              <GitPullRequest size={14} />
              {activePr ? `追加到 PR #${activePr.number}` : '创建 PR'}
            </button>
            <button
              type="button"
              className={`btn ${mode === 'direct' ? 'btn-primary' : ''}`}
              style={{ flex: 1 }}
              onClick={() => setMode('direct')}
            >
              <GitBranch size={14} /> 直接推到 {directBranch}
            </button>
          </div>

          {mode === 'direct' && (
            <div>
              <label className="field-label">目标分支</label>
              <select
                className="select-input"
                value={directBranch}
                onChange={(e) => setDirectBranch(e.target.value)}
              >
                {branchOptions.map((name) => (
                  <option key={name} value={name}>
                    {name}{name === defaultBranch ? ' (默认主分支)' : ''}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="field-label">Commit Message</label>
            <input
              className="text-input"
              required
              value={message}
              onChange={(e) => setMessage(e.target.value)}
            />
          </div>

          {mode === 'pr' && !activePr && (
            <>
              <div>
                <label className="field-label">Pull Request 标题</label>
                <input
                  className="text-input"
                  required
                  value={prTitle}
                  onChange={(e) => setPrTitle(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label">Pull Request 说明（可选）</label>
                <textarea
                  className="textarea-input"
                  rows={3}
                  placeholder="说明本轮修改重点，便于复盘或让 Agent 承接..."
                  value={prBody}
                  onChange={(e) => setPrBody(e.target.value)}
                />
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--text-secondary)' }}>
                <input
                  type="checkbox"
                  checked={prDraft}
                  onChange={(e) => setPrDraft(e.target.checked)}
                />
                {provider === 'github'
                  ? '标记为 Draft Pull Request（草稿 PR）'
                  : '标记为草稿 PR（自动加 WIP: 前缀）'}
              </label>
            </>
          )}

          {error && (
            <div style={{ padding: '8px 12px', borderRadius: 8, background: 'var(--del-bg)', color: 'var(--del-text)', fontSize: 12.5 }}>
              {error}
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving && <Loader2 size={14} />}
            {saving
              ? `正在写入 ${providerLabel}...`
              : mode === 'pr'
                ? activePr
                  ? `提交到 PR #${activePr.number}`
                  : '新建分支并创建 PR'
                : `直接推到 ${directBranch}`}
          </button>
        </div>
      </form>
    </div>
  );
};
