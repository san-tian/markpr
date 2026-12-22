import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Code2, Eye, FileDiff, Globe, MessageSquarePlus, Plus, Send, Sparkles } from 'lucide-react';
import { hydrateRenderedMarkdown } from '../renderHydrate';
import type { DiffResult, GiteaPullCommit, RichDiffBlock, SelectionDraft } from '../types';
import { buildHtmlBaseHref, buildHtmlSrcDoc } from '../utils/htmlPreview';
import { isEnterSubmit } from '../utils/keyboard';

interface Props {
  diff: DiffResult | null;
  binaryMeta?: {
    isBinary: boolean;
    isImage: boolean;
    oldImageUrl?: string | null;
    newImageUrl?: string | null;
  };
  htmlMeta?: {
    isHtml: boolean;
    owner: string;
    repo: string;
    path: string;
    oldContent: string;
    newContent: string;
    baseRef?: string;
    headRef?: string;
  };
  titleLabel: string;
  theme: 'light' | 'dark';
  canAnnotatePr: boolean;
  prCommits?: GiteaPullCommit[];
  lastReviewedCommit?: string | null;
  selectedBaseSha?: string;
  onChangeBaseSha?: (sha: string) => void;
  onJumpToPreview?: (line: number, section?: string | null) => void;
  onAnnotatePr: (draft: SelectionDraft, body: string) => Promise<void>;
  onStageAnnotation: (draft: SelectionDraft, body: string) => void;
}

export const DiffViewer: React.FC<Props> = ({
  diff,
  binaryMeta,
  htmlMeta,
  titleLabel,
  theme,
  canAnnotatePr,
  prCommits,
  lastReviewedCommit,
  selectedBaseSha,
  onChangeBaseSha,
  onJumpToPreview,
  onAnnotatePr,
  onStageAnnotation,
}) => {
  const isHtmlDiff = Boolean(htmlMeta?.isHtml);
  const [viewMode, setViewMode] = useState<'rendered' | 'source'>(isHtmlDiff ? 'source' : 'rendered');
  const [showUnchanged, setShowUnchanged] = useState(false);
  const [onlyChangedSentences, setOnlyChangedSentences] = useState(false);
  const richContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setViewMode(isHtmlDiff ? 'source' : 'rendered');
  }, [isHtmlDiff, htmlMeta?.path]);

  const oldHtmlSrcDoc = useMemo(() => {
    if (!isHtmlDiff || !htmlMeta || !htmlMeta.oldContent.trim()) return '';
    const baseHref = buildHtmlBaseHref(
      htmlMeta.owner,
      htmlMeta.repo,
      htmlMeta.baseRef || 'main',
      htmlMeta.path,
    );
    return buildHtmlSrcDoc(htmlMeta.oldContent, { baseHref, enableBridge: false });
  }, [isHtmlDiff, htmlMeta]);

  const newHtmlSrcDoc = useMemo(() => {
    if (!isHtmlDiff || !htmlMeta || !htmlMeta.newContent.trim()) return '';
    const baseHref = buildHtmlBaseHref(
      htmlMeta.owner,
      htmlMeta.repo,
      htmlMeta.headRef || 'main',
      htmlMeta.path,
    );
    return buildHtmlSrcDoc(htmlMeta.newContent, { baseHref, enableBridge: false });
  }, [isHtmlDiff, htmlMeta]);

  // Active inline comment composer for source diff or rich block
  const [activeCommentTarget, setActiveCommentTarget] = useState<{
    key: string;
    lineStart: number;
    lineEnd: number;
    quote: string;
    onOldLine?: boolean;
  } | null>(null);
  const [commentBody, setCommentBody] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (viewMode !== 'rendered' || isHtmlDiff) return;
    void hydrateRenderedMarkdown(richContainerRef.current, theme);
  }, [diff, viewMode, showUnchanged, theme, isHtmlDiff]);

  function stageInlineComment() {
    if (!activeCommentTarget || !commentBody.trim()) return;
    onStageAnnotation(
      {
        lineStart: activeCommentTarget.lineStart,
        lineEnd: activeCommentTarget.lineEnd,
        quote: activeCommentTarget.quote,
        prefix: '',
        suffix: '',
        rect: { top: 0, bottom: 0, left: 0, width: 0 },
        onOldLine: activeCommentTarget.onOldLine,
      },
      commentBody.trim(),
    );
    setActiveCommentTarget(null);
    setCommentBody('');
  }

  async function submitInlineComment() {
    if (!activeCommentTarget || !commentBody.trim()) return;
    setSubmitting(true);
    try {
      await onAnnotatePr(
        {
          lineStart: activeCommentTarget.lineStart,
          lineEnd: activeCommentTarget.lineEnd,
          quote: activeCommentTarget.quote,
          prefix: '',
          suffix: '',
          rect: { top: 0, bottom: 0, left: 0, width: 0 },
          onOldLine: activeCommentTarget.onOldLine,
        },
        commentBody.trim(),
      );
      setActiveCommentTarget(null);
      setCommentBody('');
    } finally {
      setSubmitting(false);
    }
  }

  function openBlockComment(block: RichDiffBlock) {
    const isOldOnly = block.new_line_start == null;
    const ls = block.new_line_start ?? block.old_line_start ?? 1;
    const le = block.new_line_end ?? block.old_line_end ?? ls;
    // Strip HTML tags for concise excerpt
    const tmp = document.createElement('div');
    tmp.innerHTML = block.html;
    const quote = (tmp.textContent || '').trim().slice(0, 200);
    setActiveCommentTarget({
      key: `rich-${block.id}`,
      lineStart: ls,
      lineEnd: le,
      quote,
      onOldLine: isOldOnly,
    });
    setCommentBody('');
  }

  if (!diff) {
    return (
      <div className="empty-state">
        <FileDiff size={36} strokeWidth={1.5} />
        <h2>暂无可对比的 Diff</h2>
        <p>打开一个 Pull Request 查看变更文件，或在编辑器中修改文档后点击「预览改动 Diff」。</p>
      </div>
    );
  }

  const changedBlockCount = diff.rich_blocks.filter((b) => b.status !== 'unchanged').length;
  const visibleRichBlocks = showUnchanged
    ? diff.rich_blocks
    : diff.rich_blocks.filter((b) => b.status !== 'unchanged');

  return (
    <div className="diff-shell">
      <div className="diff-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: 13 }}>{titleLabel}</strong>
          {binaryMeta?.isBinary ? (
            <span className="pill pill-accent">
              {binaryMeta.isImage ? '图片对比' : '二进制文件'}
            </span>
          ) : (
            <>
              {isHtmlDiff ? (
                <span className="pill pill-html">HTML 对比</span>
              ) : (
                <span className="pill pill-accent">{changedBlockCount} 处改动</span>
              )}
              <span className="pill pill-add">+{diff.stats.additions}</span>
              <span className="pill pill-del">-{diff.stats.deletions}</span>
            </>
          )}

          {prCommits && prCommits.length > 1 && onChangeBaseSha && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>对比基线：</span>
              <select
                className="select-input"
                style={{ width: 'auto', padding: '4px 8px', fontSize: 12 }}
                value={selectedBaseSha ?? ''}
                onChange={(e) => onChangeBaseSha(e.target.value)}
              >
                <option value="">全部改动 (PR Base ← HEAD)</option>
                {lastReviewedCommit && (
                  <option value={lastReviewedCommit}>
                    本轮增量 (上次 Review {lastReviewedCommit.slice(0, 7)} ← HEAD)
                  </option>
                )}
                {prCommits.slice(0, -1).map((c, idx) => (
                  <option key={c.sha} value={c.sha}>
                    自提交 #{idx + 1} ({c.sha.slice(0, 7)}) {c.commit.message.split('\n')[0].slice(0, 32)}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {!binaryMeta?.isBinary && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            {viewMode === 'rendered' && !isHtmlDiff && (
              <>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--text-secondary)', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={onlyChangedSentences}
                    onChange={(e) => setOnlyChangedSentences(e.target.checked)}
                  />
                  仅看改动句
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--text-secondary)', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={showUnchanged}
                    onChange={(e) => setShowUnchanged(e.target.checked)}
                  />
                  显示未改段落
                </label>
              </>
            )}
            <div className="segmented">
              <button
                className={viewMode === 'rendered' ? 'active' : ''}
                onClick={() => setViewMode('rendered')}
              >
                {isHtmlDiff ? (
                  <>
                    <Globe size={13} /> 渲染对比
                  </>
                ) : (
                  <>
                    <Sparkles size={13} /> 句内修订 Diff
                  </>
                )}
              </button>
              <button
                className={viewMode === 'source' ? 'active' : ''}
                onClick={() => setViewMode('source')}
              >
                <Code2 size={13} /> 经典 Git Diff
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="doc-scroll">
        {binaryMeta?.isBinary ? (
          binaryMeta.isImage ? (
            <div className="image-diff-grid">
              <div className="image-diff-card is-old">
                <div className="image-diff-header">
                  <span className="pill pill-del">修改前 (Base)</span>
                </div>
                <div className="image-diff-stage">
                  {binaryMeta.oldImageUrl ? (
                    <img src={binaryMeta.oldImageUrl} alt="修改前图片" />
                  ) : (
                    <span className="image-diff-empty">此前不存在（新增图片）</span>
                  )}
                </div>
              </div>
              <div className="image-diff-card is-new">
                <div className="image-diff-header">
                  <span className="pill pill-add">修改后 (PR HEAD)</span>
                </div>
                <div className="image-diff-stage">
                  {binaryMeta.newImageUrl ? (
                    <img src={binaryMeta.newImageUrl} alt="修改后图片" />
                  ) : (
                    <span className="image-diff-empty">图片已被删除</span>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="empty-state" style={{ height: 'auto' }}>
              <FileDiff size={34} strokeWidth={1.5} />
              <h2>二进制文件已更新</h2>
              <p>该文件为非文本二进制资源，不显示源码逐行 Diff。</p>
            </div>
          )
        ) : diff.stats.additions === 0 && diff.stats.deletions === 0 && changedBlockCount === 0 ? (
          <div className="empty-state" style={{ height: 'auto' }}>
            <h2>当前对比范围没有差异</h2>
            <p>两个版本的内容完全一致。</p>
          </div>
        ) : viewMode === 'rendered' && isHtmlDiff ? (
          <div className="html-diff-grid">
            <div className="html-diff-card is-old">
              <div className="image-diff-header">
                <span className="pill pill-del">修改前 (Base)</span>
              </div>
              <div className="html-diff-stage">
                {oldHtmlSrcDoc ? (
                  <iframe
                    className="html-diff-frame"
                    title="修改前 HTML"
                    srcDoc={oldHtmlSrcDoc}
                    sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <span className="image-diff-empty">此前不存在（新增 HTML 文件）</span>
                )}
              </div>
            </div>
            <div className="html-diff-card is-new">
              <div className="image-diff-header">
                <span className="pill pill-add">修改后 (HEAD)</span>
              </div>
              <div className="html-diff-stage">
                {newHtmlSrcDoc ? (
                  <iframe
                    className="html-diff-frame"
                    title="修改后 HTML"
                    srcDoc={newHtmlSrcDoc}
                    sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <span className="image-diff-empty">HTML 文件已被删除</span>
                )}
              </div>
            </div>
          </div>
        ) : viewMode === 'rendered' ? (
          <article className="doc-paper">
            <div
              ref={richContainerRef}
              className={`prose ${onlyChangedSentences ? 'only-changed-sentences' : ''}`}
            >
              {visibleRichBlocks.map((block) => {
                const ls = block.new_line_start ?? block.old_line_start;
                const le = block.new_line_end ?? block.old_line_end ?? ls;
                const statusLabel =
                  block.status === 'modified'
                    ? '修改'
                    : block.status === 'added'
                      ? '新增'
                      : block.status === 'removed'
                        ? '删除'
                        : null;
                return (
                <div key={block.id} className={`rich-diff-block status-${block.status}`}>
                  {block.status !== 'unchanged' && (
                    <div className="rich-diff-meta">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        {statusLabel && (
                          <span
                            className={`pill ${
                              block.status === 'added'
                                ? 'pill-add'
                                : block.status === 'removed'
                                  ? 'pill-del'
                                  : 'pill-accent'
                            }`}
                          >
                            {statusLabel}
                          </span>
                        )}
                        {block.section && (
                          <span className="rich-diff-section">{block.section}</span>
                        )}
                        {ls != null && (
                          <span className="pill" style={{ fontFamily: 'var(--font-mono)' }}>
                            L{ls}
                            {le && le > ls ? `–L${le}` : ''}
                          </span>
                        )}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        {onJumpToPreview && ls != null && (
                          <button
                            className="btn btn-sm btn-ghost"
                            onClick={() => onJumpToPreview(ls, block.section)}
                            title="在修改后的完整预览中定位此处"
                          >
                            <Eye size={12} /> 定位完整版
                          </button>
                        )}
                        {canAnnotatePr && (
                          <button
                            className="btn btn-sm"
                            onClick={() => openBlockComment(block)}
                            title="在此段落落一条 Gitea PR Review 批注"
                          >
                            <MessageSquarePlus size={12} /> 批注
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  {block.status === 'unchanged' && canAnnotatePr && (
                    <button
                      className="btn btn-sm block-annotate-btn"
                      onClick={() => openBlockComment(block)}
                      title="在此段落落一条 Gitea PR Review 批注"
                    >
                      <MessageSquarePlus size={12} /> 批注
                    </button>
                  )}
                  <div dangerouslySetInnerHTML={{ __html: block.html }} />
                  {activeCommentTarget?.key === `rich-${block.id}` && (
                    <div className="inline-diff-composer" style={{ marginTop: 10, borderRadius: 8 }}>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
                        提交 PR Review 批注到{' '}
                        <strong>
                          L{activeCommentTarget.lineStart}
                          {activeCommentTarget.lineEnd > activeCommentTarget.lineStart
                            ? `–L${activeCommentTarget.lineEnd}`
                            : ''}
                        </strong>
                      </div>
                      <textarea
                        className="textarea-input"
                        rows={3}
                        autoFocus
                        placeholder="写下你的审阅意见（Enter 直接发 PR，Shift+Enter 换行）..."
                        value={commentBody}
                        onChange={(e) => setCommentBody(e.target.value)}
                        onKeyDown={(e) => {
                          if (isEnterSubmit(e)) {
                            e.preventDefault();
                            if (!submitting && commentBody.trim()) void submitInlineComment();
                          } else if (e.key === 'Escape' && !submitting) {
                            setActiveCommentTarget(null);
                          }
                        }}
                      />
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
                        <button
                          className="btn btn-sm"
                          onClick={() => setActiveCommentTarget(null)}
                          disabled={submitting}
                        >
                          取消
                        </button>
                        <button
                          className="btn btn-sm"
                          onClick={stageInlineComment}
                          disabled={submitting || !commentBody.trim()}
                        >
                          <Plus size={12} /> 加入暂存区
                        </button>
                        <button
                          className="btn btn-sm btn-primary"
                          onClick={() => void submitInlineComment()}
                          disabled={submitting || !commentBody.trim()}
                        >
                          <Send size={12} /> {submitting ? '提交中...' : '直接发 PR'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
                );
              })}
            </div>
          </article>
        ) : (
          <div className="source-diff-card">
            {diff.hunks.map((hunk, hIdx) => (
              <div key={hIdx}>
                <div className="diff-hunk-header">{hunk.header}</div>
                {hunk.lines.map((line, lIdx) => {
                  const rowKey = `src-${hIdx}-${lIdx}`;
                  const lineText = line.spans.map((s) => s.text).join('');
                  const isDel = line.kind === 'delete';
                  const targetLine = isDel ? line.old_line ?? 1 : line.new_line ?? 1;
                  return (
                    <React.Fragment key={rowKey}>
                      <div className={`diff-line-row ${line.kind}`}>
                        <div className="diff-gutter">{line.old_line ?? ''}</div>
                        <div className="diff-gutter">{line.new_line ?? ''}</div>
                        <div className="diff-action-gutter">
                          {canAnnotatePr && (
                            <button
                              className="diff-plus-btn"
                              title={`在第 ${targetLine} 行添加 PR 批注`}
                              onClick={() => {
                                setActiveCommentTarget({
                                  key: rowKey,
                                  lineStart: targetLine,
                                  lineEnd: targetLine,
                                  quote: lineText.trim().slice(0, 200),
                                  onOldLine: isDel,
                                });
                                setCommentBody('');
                              }}
                            >
                              +
                            </button>
                          )}
                        </div>
                        <div className="diff-code-cell">
                          <span style={{ display: 'inline-block', width: 14, opacity: 0.65 }}>
                            {line.kind === 'insert' ? '+' : line.kind === 'delete' ? '-' : ' '}
                          </span>
                          {line.spans.map((sp, sIdx) => (
                            <span
                              key={sIdx}
                              className={
                                sp.emphasized
                                  ? line.kind === 'insert'
                                    ? 'diff-emph-insert'
                                    : line.kind === 'delete'
                                      ? 'diff-emph-delete'
                                      : ''
                                  : ''
                              }
                            >
                              {sp.text}
                            </span>
                          ))}
                        </div>
                      </div>

                      {activeCommentTarget?.key === rowKey && (
                        <div className="inline-diff-composer">
                          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
                            在第 <strong>L{targetLine}</strong> 行提交 Gitea PR 行级评论
                          </div>
                          <textarea
                            className="textarea-input"
                            rows={3}
                            autoFocus
                            placeholder="输入批注或修改要求（Enter 直接发 PR，Shift+Enter 换行）..."
                            value={commentBody}
                            onChange={(e) => setCommentBody(e.target.value)}
                            onKeyDown={(e) => {
                              if (isEnterSubmit(e)) {
                                e.preventDefault();
                                if (!submitting && commentBody.trim()) void submitInlineComment();
                              } else if (e.key === 'Escape' && !submitting) {
                                setActiveCommentTarget(null);
                              }
                            }}
                          />
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
                            <button
                              className="btn btn-sm"
                              onClick={() => setActiveCommentTarget(null)}
                              disabled={submitting}
                            >
                              取消
                            </button>
                            <button
                              className="btn btn-sm"
                              onClick={stageInlineComment}
                              disabled={submitting || !commentBody.trim()}
                            >
                              <Plus size={12} /> 加入暂存区
                            </button>
                            <button
                              className="btn btn-sm btn-primary"
                              onClick={() => void submitInlineComment()}
                              disabled={submitting || !commentBody.trim()}
                            >
                              <Send size={12} /> {submitting ? '提交中...' : '直接发 PR'}
                            </button>
                          </div>
                        </div>
                      )}
                    </React.Fragment>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
