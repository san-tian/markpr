import React, { useState } from 'react';
import {
  Bot,
  Check,
  CheckCircle2,
  ExternalLink,
  ListTree,
  MessageSquare,
  Reply,
  Send,
} from 'lucide-react';
import type { TocEntry, UnifiedAnnotation } from '../types';

interface Props {
  annotations: UnifiedAnnotation[];
  agentPrompt: string;
  toc: TocEntry[];
  onFocusLine: (line: number) => void;
  onReplyThread: (issueOrPr: number, body: string) => Promise<void>;
  onCloseIssue: (issueNumber: number) => Promise<void>;
  onCopyPrompt: () => void;
}

export const AnnotationRail: React.FC<Props> = ({
  annotations,
  agentPrompt,
  toc,
  onFocusLine,
  onReplyThread,
  onCloseIssue,
  onCopyPrompt,
}) => {
  const [tab, setTab] = useState<'annotations' | 'toc'>('annotations');
  const [showResolved, setShowResolved] = useState(false);
  const [replyingId, setReplyingId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [copied, setCopied] = useState(false);

  const unresolvedCount = annotations.filter((a) => !a.resolved).length;
  const visible = showResolved ? annotations : annotations.filter((a) => !a.resolved);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(agentPrompt);
      setCopied(true);
      onCopyPrompt();
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      onCopyPrompt();
    }
  }

  async function handleSendReply(item: UnifiedAnnotation) {
    if (!replyText.trim()) return;
    setSending(true);
    try {
      const prefix =
        item.line_start > 0 ? `> Re L${item.line_start} (@${item.author})\n\n` : '';
      await onReplyThread(item.issue_or_pr, `${prefix}${replyText.trim()}`);
      setReplyingId(null);
      setReplyText('');
    } finally {
      setSending(false);
    }
  }

  return (
    <aside className="right-rail">
      <div className="sidebar-tabs">
        <button
          className={`sidebar-tab ${tab === 'annotations' ? 'active' : ''}`}
          onClick={() => setTab('annotations')}
        >
          <MessageSquare size={13} /> 批注
          {unresolvedCount > 0 && <span className="pill pill-accent">{unresolvedCount}</span>}
        </button>
        <button
          className={`sidebar-tab ${tab === 'toc' ? 'active' : ''}`}
          onClick={() => setTab('toc')}
        >
          <ListTree size={13} /> 大纲
          {toc.length > 0 && <span className="pill">{toc.length}</span>}
        </button>
      </div>

      {tab === 'annotations' ? (
        <>
          <div
            style={{
              padding: '10px 12px',
              borderBottom: '1px solid var(--border)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 6,
            }}
          >
            <button
              className="btn btn-sm btn-primary"
              style={{ flex: 1 }}
              disabled={unresolvedCount === 0}
              onClick={() => void handleCopy()}
              title="将当前全部未解决批注复制为结构化指令，直接发给 Agent 自动修改"
            >
              {copied ? <Check size={13} /> : <Bot size={13} />}
              {copied ? '已复制 Agent 指令' : `复制 Agent 指令 (${unresolvedCount})`}
            </button>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 11.5,
                color: 'var(--text-muted)',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={showResolved}
                onChange={(e) => setShowResolved(e.target.checked)}
              />
              已解决
            </label>
          </div>

          <div className="rail-scroll">
            {visible.length === 0 ? (
              <div style={{ padding: '28px 12px', textAlign: 'center', fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.7 }}>
                暂无未解决批注。
                <br />
                在左侧阅读文档时<strong>划选任意段落</strong>，即可直接落批注到 Gitea PR 或 Issue。
              </div>
            ) : (
              visible.map((item) => (
                <div
                  key={item.id}
                  className={`annotation-card ${item.resolved ? 'resolved' : ''}`}
                  onClick={() => {
                    if (item.line_start > 0) onFocusLine(item.line_start);
                  }}
                >
                  <div className="annotation-header">
                    <span className="annotation-author">@{item.author}</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      {item.line_start > 0 && (
                        <span className="pill">
                          L{item.line_start}
                          {item.line_end > item.line_start ? `-${item.line_end}` : ''}
                        </span>
                      )}
                      <span className="pill pill-accent">
                        {item.source.startsWith('pr') ? `PR #${item.issue_or_pr}` : `Issue #${item.issue_or_pr}`}
                      </span>
                    </div>
                  </div>

                  {item.quote && <div className="annotation-quote">{item.quote}</div>}
                  <div className="annotation-body">{item.body}</div>

                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      marginTop: 8,
                      paddingTop: 6,
                      borderTop: '1px solid var(--border)',
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        className="btn btn-sm btn-ghost"
                        onClick={() => {
                          setReplyingId(replyingId === item.id ? null : item.id);
                          setReplyText('');
                        }}
                      >
                        <Reply size={12} /> 回复
                      </button>
                      {item.source === 'issue' && !item.resolved && (
                        <button
                          className="btn btn-sm btn-ghost"
                          onClick={() => void onCloseIssue(item.issue_or_pr)}
                          title="关闭此文档审阅 Issue"
                        >
                          <CheckCircle2 size={12} /> 解决
                        </button>
                      )}
                    </div>
                    {item.html_url && (
                      <a
                        href={item.html_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11.5 }}
                      >
                        Gitea <ExternalLink size={11} />
                      </a>
                    )}
                  </div>

                  {replyingId === item.id && (
                    <div
                      style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <textarea
                        className="textarea-input"
                        rows={2}
                        autoFocus
                        placeholder="回复这条批注（写入 Gitea）..."
                        value={replyText}
                        onChange={(e) => setReplyText(e.target.value)}
                      />
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                        <button
                          className="btn btn-sm"
                          onClick={() => setReplyingId(null)}
                          disabled={sending}
                        >
                          取消
                        </button>
                        <button
                          className="btn btn-sm btn-primary"
                          disabled={sending || !replyText.trim()}
                          onClick={() => void handleSendReply(item)}
                        >
                          <Send size={11} /> 发送
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </>
      ) : (
        <div className="rail-scroll">
          {toc.length === 0 ? (
            <div style={{ padding: '24px 12px', textAlign: 'center', fontSize: 12.5, color: 'var(--text-muted)' }}>
              当前文档没有标题大纲
            </div>
          ) : (
            toc.map((entry) => (
              <button
                key={`${entry.id}-${entry.line}`}
                className="toc-item"
                style={{ paddingLeft: 8 + Math.max(0, entry.level - 1) * 14 }}
                onClick={() => {
                  const target = document.getElementById(entry.id);
                  if (target) {
                    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  } else {
                    onFocusLine(entry.line);
                  }
                }}
              >
                {entry.text}
              </button>
            ))
          )}
        </div>
      )}
    </aside>
  );
};
