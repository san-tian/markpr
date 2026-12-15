import React, { useState } from 'react';
import { GitBranch, GitPullRequest, Loader2, X } from 'lucide-react';
import type { GiteaPullRequest } from '../types';

interface Props {
  filePath: string;
  baseBranch: string;
  activePr: GiteaPullRequest | null;
  onClose: () => void;
  onConfirm: (opts: {
    mode: 'pr' | 'direct';
    message: string;
    prTitle: string;
    prBody: string;
    prDraft: boolean;
  }) => Promise<void>;
}

export const CommitPrModal: React.FC<Props> = ({
  filePath,
  baseBranch,
  activePr,
  onClose,
  onConfirm,
}) => {
  const [mode, setMode] = useState<'pr' | 'direct'>('pr');
  const [message, setMessage] = useState(`docs: revise ${filePath}`);
  const [prTitle, setPrTitle] = useState(`docs: update ${filePath}`);
  const [prBody, setPrBody] = useState('');
  const [prDraft, setPrDraft] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      await onConfirm({ mode, message, prTitle, prBody, prDraft });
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
            <GitPullRequest size={16} /> 保存并提交到 Gitea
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
              {activePr ? `追加到 PR #${activePr.number}` : '新建分支并提交 PR（推荐）'}
            </button>
            <button
              type="button"
              className={`btn ${mode === 'direct' ? 'btn-primary' : ''}`}
              style={{ flex: 1 }}
              onClick={() => setMode('direct')}
            >
              <GitBranch size={14} /> 直接提交到 {activePr ? activePr.head.ref : baseBranch}
            </button>
          </div>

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
                  placeholder="说明本轮修改重点，便于自己复盘或让 Agent 承接..."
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
                标记为草稿 PR（自动加 WIP: 前缀）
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
            {saving ? '正在写入 Gitea...' : mode === 'pr' ? '提交并落到 PR' : '直接提交'}
          </button>
        </div>
      </form>
    </div>
  );
};
