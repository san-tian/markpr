import React, { useEffect, useState } from 'react';
import {
  Bot,
  Check,
  CheckCircle2,
  CircleDot,
  Copy,
  ExternalLink,
  GitPullRequest,
  Inbox,
  ListTree,
  Loader2,
  MessageSquare,
  Pencil,
  Reply,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import type { StagedAnnotation, TocEntry, UnifiedAnnotation } from '../types';

export type RailTab = 'staging' | 'submitted' | 'toc';

interface Props {
  activeTab: RailTab;
  onTabChange: (tab: RailTab) => void;
  repoFullName: string;
  filePath: string | null;
  activePrNumber?: number;
  stagedAnnotations: StagedAnnotation[];
  onUpdateStaged: (id: string, nextBody: string) => void;
  onRemoveStaged: (id: string) => void;
  onClearStaged: () => void;
  onCreateMergedIssue: (title: string) => Promise<void>;
  onSubmitStagedToPr?: () => Promise<void>;
  annotations: UnifiedAnnotation[];
  agentPrompt: string;
  toc: TocEntry[];
  onFocusLine: (line: number) => void;
  onReplyThread: (issueOrPr: number, body: string) => Promise<void>;
  onCloseIssue: (issueNumber: number) => Promise<void>;
  onNotify: (msg: string) => void;
}

export function formatStagedAsText(
  repoFullName: string,
  filePath: string | null,
  items: StagedAnnotation[],
): string {
  if (items.length === 0) return '';
  const header = `Review comments for \`${repoFullName}\`${filePath ? ` (${filePath})` : ''} — ${items.length} item${items.length === 1 ? '' : 's'}:\n\n`;
  const lines = items.map((item, idx) => {
    const loc =
      item.lineEnd > item.lineStart
        ? `${item.path}:L${item.lineStart}-L${item.lineEnd}`
        : `${item.path}:L${item.lineStart}`;
    const excerpt = item.quote.trim()
      ? `   - Quote: \`${item.quote.replace(/\s+/g, ' ').trim()}\`\n`
      : '';
    return `${idx + 1}. **[${loc}]**\n${excerpt}   - Comment: ${item.body.replace(/\n/g, '\n     ')}`;
  });
  return `${header}${lines.join('\n\n')}`;
}

export const AnnotationRail: React.FC<Props> = ({
  activeTab,
  onTabChange,
  repoFullName,
  filePath,
  activePrNumber,
  stagedAnnotations,
  onUpdateStaged,
  onRemoveStaged,
  onClearStaged,
  onCreateMergedIssue,
  onSubmitStagedToPr,
  annotations,
  agentPrompt,
  toc,
  onFocusLine,
  onReplyThread,
  onCloseIssue,
  onNotify,
}) => {
  const [showResolved, setShowResolved] = useState(false);
  const [replyingId, setReplyingId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [copiedStaged, setCopiedStaged] = useState(false);
  const [copiedRemote, setCopiedRemote] = useState(false);

  // Staging actions state
  const [showIssueForm, setShowIssueForm] = useState(false);
  const [issueTitle, setIssueTitle] = useState('');
  const [submittingBatch, setSubmittingBatch] = useState(false);
  const [editingStagedId, setEditingStagedId] = useState<string | null>(null);
  const [editingStagedBody, setEditingStagedBody] = useState('');

  useEffect(() => {
    if (filePath) {
      setIssueTitle(
        `[Doc Review] ${filePath} (${stagedAnnotations.length} comments)`,
      );
    }
  }, [filePath, stagedAnnotations.length]);

  const unresolvedCount = annotations.filter((a) => !a.resolved).length;
  const visibleRemote = showResolved ? annotations : annotations.filter((a) => !a.resolved);

  async function handleCopyStaged() {
    if (stagedAnnotations.length === 0) return;
    const text = formatStagedAsText(repoFullName, filePath, stagedAnnotations);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedStaged(true);
      onNotify(`已复制 ${stagedAnnotations.length} 条暂存批注为文本`);
      window.setTimeout(() => setCopiedStaged(false), 1800);
    } catch {
      onNotify('复制失败，请检查浏览器剪贴板权限');
    }
  }

  async function handleConfirmMergedIssue() {
    if (stagedAnnotations.length === 0) return;
    setSubmittingBatch(true);
    try {
      await onCreateMergedIssue(issueTitle.trim());
      setShowIssueForm(false);
    } finally {
      setSubmittingBatch(false);
    }
  }

  async function handleConfirmPrBatch() {
    if (!onSubmitStagedToPr || stagedAnnotations.length === 0) return;
    setSubmittingBatch(true);
    try {
      await onSubmitStagedToPr();
    } finally {
      setSubmittingBatch(false);
    }
  }

  async function handleCopyRemote() {
    try {
      await navigator.clipboard.writeText(agentPrompt);
      setCopiedRemote(true);
      onNotify('已复制 Gitea 未解决批注为 Agent 指令');
      window.setTimeout(() => setCopiedRemote(false), 1800);
    } catch {
      onNotify('复制失败，请检查浏览器剪贴板权限');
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
          className={`sidebar-tab ${activeTab === 'staging' ? 'active' : ''}`}
          onClick={() => onTabChange('staging')}
        >
          <Inbox size={13} /> 暂存区
          {stagedAnnotations.length > 0 && (
            <span className="pill pill-accent">{stagedAnnotations.length}</span>
          )}
        </button>
        <button
          className={`sidebar-tab ${activeTab === 'submitted' ? 'active' : ''}`}
          onClick={() => onTabChange('submitted')}
        >
          <MessageSquare size={13} /> 已提交
          {unresolvedCount > 0 && <span className="pill">{unresolvedCount}</span>}
        </button>
        <button
          className={`sidebar-tab ${activeTab === 'toc' ? 'active' : ''}`}
          onClick={() => onTabChange('toc')}
        >
          <ListTree size={13} /> 大纲
        </button>
      </div>

      {/* TAB 1: Staging Area */}
      {activeTab === 'staging' && (
        <>
          <div
            style={{
              padding: '10px 12px',
              borderBottom: '1px solid var(--border)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                className="btn btn-sm"
                style={{ flex: 1 }}
                disabled={stagedAnnotations.length === 0}
                onClick={() => void handleCopyStaged()}
                title="把本次暂存的所有批注复制为干净的结构化文本"
              >
                {copiedStaged ? <Check size={13} /> : <Copy size={13} />}
                {copiedStaged ? '已复制' : '复制文本'}
              </button>
              <button
                className="btn btn-sm btn-danger"
                disabled={stagedAnnotations.length === 0}
                onClick={() => {
                  if (
                    stagedAnnotations.length <= 1 ||
                    window.confirm(`确定清空暂存区里的全部 ${stagedAnnotations.length} 条批注？`)
                  ) {
                    onClearStaged();
                    setShowIssueForm(false);
                  }
                }}
                title="清空本次暂存的全部批注"
              >
                <Trash2 size={13} /> 清空
              </button>
            </div>

            <div style={{ display: 'flex', gap: 6 }}>
              <button
                className="btn btn-sm btn-primary"
                style={{ flex: 1 }}
                disabled={stagedAnnotations.length === 0 || submittingBatch}
                onClick={() => setShowIssueForm((v) => !v)}
              >
                <CircleDot size={13} /> 创建合并 Issue
              </button>
              {activePrNumber && onSubmitStagedToPr && (
                <button
                  className="btn btn-sm"
                  disabled={stagedAnnotations.length === 0 || submittingBatch}
                  onClick={() => void handleConfirmPrBatch()}
                  title={`将全部暂存批注合并发到 PR #${activePrNumber}`}
                >
                  <GitPullRequest size={13} /> 发到 PR #{activePrNumber}
                </button>
              )}
            </div>

            {showIssueForm && stagedAnnotations.length > 0 && (
              <div
                style={{
                  padding: 8,
                  borderRadius: 8,
                  background: 'var(--bg-subtle)',
                  border: '1px solid var(--border)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <label className="field-label" style={{ marginBottom: 0 }}>
                  合并 Issue 标题
                </label>
                <input
                  className="text-input"
                  value={issueTitle}
                  onChange={(e) => setIssueTitle(e.target.value)}
                  placeholder="[Doc Review] 论文修改汇总"
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                  <button
                    className="btn btn-sm"
                    onClick={() => setShowIssueForm(false)}
                    disabled={submittingBatch}
                  >
                    取消
                  </button>
                  <button
                    className="btn btn-sm btn-primary"
                    disabled={submittingBatch}
                    onClick={() => void handleConfirmMergedIssue()}
                  >
                    {submittingBatch ? <Loader2 size={12} /> : <Send size={12} />}
                    {submittingBatch ? '创建中...' : `确认创建 (${stagedAnnotations.length} 条)`}
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="rail-scroll">
            {stagedAnnotations.length === 0 ? (
              <div
                style={{
                  padding: '28px 12px',
                  textAlign: 'center',
                  fontSize: 12.5,
                  color: 'var(--text-muted)',
                  lineHeight: 1.7,
                }}
              >
                暂存区为空。
                <br />
                在左侧划选文字并点击<strong>「添加批注」</strong>，所有批注会先暂存在这里，支持统一<strong>复制为文本</strong>或<strong>创建一个合并 Issue</strong>。
              </div>
            ) : (
              stagedAnnotations.map((item, idx) => (
                <div
                  key={item.id}
                  className="annotation-card"
                  onClick={() => {
                    if (item.lineStart > 0) onFocusLine(item.lineStart);
                  }}
                >
                  <div className="annotation-header">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      <span className="pill pill-accent">#{idx + 1}</span>
                      <span className="pill">
                        L{item.lineStart}
                        {item.lineEnd > item.lineStart ? `–L${item.lineEnd}` : ''}
                      </span>
                    </div>
                    <div
                      style={{ display: 'flex', gap: 2 }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        className="btn btn-sm btn-ghost btn-icon"
                        title="修改这条批注"
                        onClick={() => {
                          setEditingStagedId(item.id);
                          setEditingStagedBody(item.body);
                        }}
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        className="btn btn-sm btn-ghost btn-icon"
                        title="移除这条批注"
                        onClick={() => onRemoveStaged(item.id)}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  </div>

                  {item.quote && <div className="annotation-quote">{item.quote}</div>}

                  {editingStagedId === item.id ? (
                    <div
                      style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <textarea
                        className="textarea-input"
                        rows={3}
                        autoFocus
                        value={editingStagedBody}
                        onChange={(e) => setEditingStagedBody(e.target.value)}
                      />
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                        <button
                          className="btn btn-sm"
                          onClick={() => setEditingStagedId(null)}
                        >
                          取消
                        </button>
                        <button
                          className="btn btn-sm btn-primary"
                          disabled={!editingStagedBody.trim()}
                          onClick={() => {
                            onUpdateStaged(item.id, editingStagedBody.trim());
                            setEditingStagedId(null);
                          }}
                        >
                          保存
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="annotation-body">{item.body}</div>
                  )}
                </div>
              ))
            )}
          </div>
        </>
      )}

      {/* TAB 2: Submitted Gitea PR/Issue Annotations */}
      {activeTab === 'submitted' && (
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
              onClick={() => void handleCopyRemote()}
              title="将 Gitea 上未解决的批注复制为 Agent 指令"
            >
              {copiedRemote ? <Check size={13} /> : <Bot size={13} />}
              {copiedRemote ? '已复制 Agent 指令' : `复制 Agent 指令 (${unresolvedCount})`}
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
            {visibleRemote.length === 0 ? (
              <div
                style={{
                  padding: '28px 12px',
                  textAlign: 'center',
                  fontSize: 12.5,
                  color: 'var(--text-muted)',
                  lineHeight: 1.7,
                }}
              >
                Gitea 暂无未解决批注。
                <br />
                在<strong>「暂存区」</strong>攒好批注后点击「创建合并 Issue」即可一键提交。
              </div>
            ) : (
              visibleRemote.map((item) => (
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
                        {item.source.startsWith('pr')
                          ? `PR #${item.issue_or_pr}`
                          : `Issue #${item.issue_or_pr}`}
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
      )}

      {/* TAB 3: Outline TOC */}
      {activeTab === 'toc' && (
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
