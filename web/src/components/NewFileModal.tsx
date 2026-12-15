import React, { useState } from 'react';
import { FilePlus2, Loader2, X } from 'lucide-react';

interface Props {
  baseBranch: string;
  onClose: () => void;
  onCreate: (opts: {
    path: string;
    content: string;
    mode: 'pr' | 'direct';
  }) => Promise<void>;
}

export const NewFileModal: React.FC<Props> = ({ baseBranch, onClose, onCreate }) => {
  const [docType, setDocType] = useState<'md' | 'tex'>('md');
  const [path, setPath] = useState('plans/new-plan.md');
  const [title, setTitle] = useState('新文档标题');
  const [mode, setMode] = useState<'pr' | 'direct'>('pr');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function switchDocType(next: 'md' | 'tex') {
    setDocType(next);
    if (next === 'tex' && path.endsWith('.md')) {
      setPath(path.replace(/\.md$/i, '.tex'));
    } else if (next === 'md' && path.endsWith('.tex')) {
      setPath(path.replace(/\.tex$/i, '.md'));
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const cleanPath = path.trim().replace(/^\/+/, '');
    if (!cleanPath) {
      setError('请输入文件路径');
      return;
    }
    setCreating(true);
    try {
      const safeTitle = title.trim() || 'Untitled';
      const initialContent =
        docType === 'tex' || /\.tex$/i.test(cleanPath)
          ? `\\documentclass[10pt,twocolumn,letterpaper]{article}\n\\usepackage[margin=0.75in,columnsep=0.25in]{geometry}\n\\usepackage{amsmath,amssymb,graphicx,booktabs,hyperref}\n\n\\title{${safeTitle}}\n\\author{Anonymous}\n\\date{}\n\n\\begin{document}\n\\maketitle\n\n\\begin{abstract}\nAbstract text here.\n\\end{abstract}\n\n\\section{Introduction}\nStart writing your LaTeX paper here.\n\n\\end{document}\n`
          : `# ${safeTitle}\n\n## 目标\n\n在这里撰写文档内容（建议每句话独立成行，便于 Git Diff 精准审阅）。\n`;
      await onCreate({ path: cleanPath, content: initialContent, mode });
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建文档失败');
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <form className="modal-card" onSubmit={handleSubmit}>
        <div className="modal-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <FilePlus2 size={16} /> 新建文档（Markdown / LaTeX）
          </span>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className={`btn btn-sm ${docType === 'md' ? 'btn-primary' : ''}`}
              style={{ flex: 1 }}
              onClick={() => switchDocType('md')}
            >
              Markdown (.md)
            </button>
            <button
              type="button"
              className={`btn btn-sm ${docType === 'tex' ? 'btn-primary' : ''}`}
              style={{ flex: 1 }}
              onClick={() => switchDocType('tex')}
            >
              LaTeX 论文 (.tex)
            </button>
          </div>
          <div>
            <label className="field-label">文档路径</label>
            <input
              className="text-input"
              required
              placeholder="plans/vla-paper-outline.md"
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">文档标题</label>
            <input
              className="text-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className={`btn ${mode === 'pr' ? 'btn-primary' : ''}`}
              style={{ flex: 1 }}
              onClick={() => setMode('pr')}
            >
              以新 PR 创建（推荐）
            </button>
            <button
              type="button"
              className={`btn ${mode === 'direct' ? 'btn-primary' : ''}`}
              style={{ flex: 1 }}
              onClick={() => setMode('direct')}
            >
              直接创建在 {baseBranch}
            </button>
          </div>
          {error && (
            <div style={{ padding: '8px 12px', borderRadius: 8, background: 'var(--del-bg)', color: 'var(--del-text)', fontSize: 12.5 }}>
              {error}
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn" onClick={onClose} disabled={creating}>
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={creating}>
            {creating && <Loader2 size={14} />}
            {creating ? '创建中...' : '创建并开始编辑'}
          </button>
        </div>
      </form>
    </div>
  );
};
