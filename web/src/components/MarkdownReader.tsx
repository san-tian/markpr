import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CircleDot, GitPullRequest, Pencil, Send, X } from 'lucide-react';
import { hydrateRenderedMarkdown } from '../renderHydrate';
import type { SelectionDraft, UnifiedAnnotation } from '../types';

interface Props {
  html: string;
  rawContent: string;
  theme: 'light' | 'dark';
  hasActivePr: boolean;
  activePrNumber?: number;
  annotations: UnifiedAnnotation[];
  focusedLine: number | null;
  onJumpToEdit: (line: number) => void;
  onSubmitPrAnnotation: (draft: SelectionDraft, body: string) => Promise<void>;
  onSubmitIssueAnnotation: (
    draft: SelectionDraft,
    body: string,
    standalone: boolean,
  ) => Promise<void>;
}

export const MarkdownReader: React.FC<Props> = ({
  html,
  rawContent,
  theme,
  hasActivePr,
  activePrNumber,
  annotations,
  focusedLine,
  onJumpToEdit,
  onSubmitPrAnnotation,
  onSubmitIssueAnnotation,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<SelectionDraft | null>(null);
  const [composerTarget, setComposerTarget] = useState<'pr' | 'issue' | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const [commentBody, setCommentBody] = useState('');
  const [standaloneIssue, setStandaloneIssue] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Hydrate KaTeX & Mermaid whenever HTML or theme changes
  useEffect(() => {
    void hydrateRenderedMarkdown(containerRef.current, theme);
  }, [html, theme]);

  // Mark blocks that have unresolved annotations
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const blocks = el.querySelectorAll<HTMLElement>('[data-line-start]');
    const unresolved = annotations.filter((a) => !a.resolved && a.line_start > 0);
    blocks.forEach((b) => {
      const ls = Number(b.getAttribute('data-line-start') || 0);
      const le = Number(b.getAttribute('data-line-end') || ls);
      const hit = unresolved.some((a) => a.line_start <= le && a.line_end >= ls);
      b.classList.toggle('has-annotation', hit);
    });
  }, [annotations, html]);

  // Scroll and flash focused line when clicking an annotation card
  useEffect(() => {
    if (!focusedLine || !containerRef.current) return;
    const blocks = Array.from(
      containerRef.current.querySelectorAll<HTMLElement>('[data-line-start]'),
    );
    let target = blocks.find((b) => {
      const ls = Number(b.getAttribute('data-line-start') || 0);
      const le = Number(b.getAttribute('data-line-end') || ls);
      return focusedLine >= ls && focusedLine <= le;
    });
    if (!target && blocks.length > 0) {
      target = blocks.reduce((best, cur) => {
        const bDist = Math.abs(Number(best.getAttribute('data-line-start') || 0) - focusedLine);
        const cDist = Math.abs(Number(cur.getAttribute('data-line-start') || 0) - focusedLine);
        return cDist < bDist ? cur : best;
      });
    }
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      target.classList.add('flash-highlight');
      const timer = window.setTimeout(() => target?.classList.remove('flash-highlight'), 1800);
      return () => window.clearTimeout(timer);
    }
  }, [focusedLine]);

  // Close popover when clicking outside
  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (popoverRef.current?.contains(e.target as Node)) return;
      if (containerRef.current?.contains(e.target as Node)) return;
      setSelection(null);
      setComposerTarget(null);
    };
    window.addEventListener('mousedown', onMouseDown);
    return () => window.removeEventListener('mousedown', onMouseDown);
  }, []);

  // Compute smart viewport-aware position anchored right next to the selected text
  useLayoutEffect(() => {
    if (!selection || !scrollRef.current || !popoverRef.current) {
      setPopoverPos(null);
      return;
    }
    const scroller = scrollRef.current;
    const popRect = popoverRef.current.getBoundingClientRect();
    const popW = popRect.width || (composerTarget ? 370 : 230);
    const popH = popRect.height || (composerTarget ? 210 : 42);
    const gap = 10;

    const visibleTop = scroller.scrollTop + 10;
    const visibleBottom = scroller.scrollTop + scroller.clientHeight - 10;
    const spaceAbove = selection.rect.top - visibleTop;
    const spaceBelow = visibleBottom - selection.rect.bottom;

    let top: number;
    if (composerTarget) {
      // When typing a comment, prefer placing right below the selected text so the excerpt stays visible
      if (spaceBelow >= popH + gap || spaceBelow >= spaceAbove) {
        top = selection.rect.bottom + gap;
      } else {
        top = selection.rect.top - popH - gap;
      }
    } else {
      // Compact action pill: prefer directly above the selection, flip below if near top
      if (spaceAbove >= popH + gap) {
        top = selection.rect.top - popH - gap;
      } else {
        top = selection.rect.bottom + gap;
      }
    }

    const maxTop = Math.max(visibleTop, visibleBottom - popH);
    top = Math.min(Math.max(top, visibleTop), maxTop);

    const idealLeft = selection.rect.left - popW / 2;
    const maxLeft = Math.max(12, scroller.clientWidth - popW - 12);
    const left = Math.min(Math.max(idealLeft, 12), maxLeft);

    setPopoverPos({ top, left });
  }, [selection, composerTarget]);

  function findLineRange(node: Node | null): [number, number] {
    let cur: Node | null = node;
    while (cur && cur !== containerRef.current) {
      if (cur instanceof HTMLElement && cur.hasAttribute('data-line-start')) {
        const ls = Number(cur.getAttribute('data-line-start') || 1);
        const le = Number(cur.getAttribute('data-line-end') || ls);
        return [ls, le];
      }
      cur = cur.parentNode;
    }
    return [1, 1];
  }

  function handleMouseUp() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      if (!composerTarget) setSelection(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text || text.length < 2) return;
    if (
      !containerRef.current ||
      !containerRef.current.contains(sel.anchorNode) ||
      !containerRef.current.contains(sel.focusNode)
    ) {
      return;
    }

    const scroller = scrollRef.current;
    if (!scroller) return;

    const range = sel.getRangeAt(0);
    const sRect = scroller.getBoundingClientRect();
    const rawRects = Array.from(range.getClientRects()).filter(
      (r) => r.width > 0.5 && r.height > 0.5,
    );
    const fallbackRect = range.getBoundingClientRect();
    if (rawRects.length === 0 && fallbackRect.width === 0 && fallbackRect.height === 0) return;

    const clientRects = rawRects.length > 0 ? rawRects : [fallbackRect];
    const highlights = clientRects.map((r) => ({
      top: r.top - sRect.top + scroller.scrollTop,
      left: r.left - sRect.left + scroller.scrollLeft,
      width: r.width,
      height: r.height,
    }));

    const anchorTop = Math.min(...highlights.map((h) => h.top));
    const anchorBottom = Math.max(...highlights.map((h) => h.top + h.height));
    const focusLine = highlights[highlights.length - 1];
    const anchorCenterX = focusLine.left + focusLine.width / 2;

    const [s1, e1] = findLineRange(range.startContainer);
    const [s2, e2] = findLineRange(range.endContainer);
    const lineStart = Math.min(s1, s2);
    const lineEnd = Math.max(e1, e2);

    // Extract nearby context from raw source for robust re-anchoring
    let prefix = '';
    let suffix = '';
    const idx = rawContent.indexOf(text);
    if (idx >= 0) {
      prefix = rawContent.slice(Math.max(0, idx - 32), idx);
      suffix = rawContent.slice(idx + text.length, idx + text.length + 32);
    }

    setSelection({
      lineStart,
      lineEnd,
      quote: text.slice(0, 360),
      prefix,
      suffix,
      rect: {
        top: anchorTop,
        bottom: anchorBottom,
        left: anchorCenterX,
        width: focusLine.width,
      },
      highlights,
    });
    setComposerTarget(null);
    setCommentBody('');
  }

  async function handleSend() {
    if (!selection || !composerTarget || !commentBody.trim()) return;
    setSubmitting(true);
    try {
      if (composerTarget === 'pr') {
        await onSubmitPrAnnotation(selection, commentBody.trim());
      } else {
        await onSubmitIssueAnnotation(selection, commentBody.trim(), standaloneIssue);
      }
      setSelection(null);
      setComposerTarget(null);
      setCommentBody('');
      window.getSelection()?.removeAllRanges();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="doc-scroll" ref={scrollRef}>
      <article className="doc-paper">
        <div
          ref={containerRef}
          className="prose"
          onMouseUp={handleMouseUp}
          dangerouslySetInnerHTML={{ __html: html }}
        />
      </article>

      {selection?.highlights?.map((h, i) => (
        <div
          key={i}
          className="selection-highlight-rect"
          style={{
            top: h.top,
            left: h.left,
            width: h.width,
            height: h.height,
          }}
        />
      ))}

      {selection && (
        <div
          ref={popoverRef}
          className={`selection-popover ${composerTarget ? 'is-composing' : ''}`}
          style={{
            top: popoverPos ? popoverPos.top : selection.rect.bottom + 10,
            left: popoverPos ? popoverPos.left : Math.max(12, selection.rect.left - 120),
            visibility: popoverPos ? 'visible' : 'hidden',
          }}
        >
          <div className="selection-actions">
            {hasActivePr && (
              <button
                className={`btn btn-sm ${composerTarget === 'pr' ? 'btn-primary' : ''}`}
                onClick={() => setComposerTarget('pr')}
              >
                <GitPullRequest size={13} /> 批注到 PR #{activePrNumber}
              </button>
            )}
            <button
              className={`btn btn-sm ${composerTarget === 'issue' ? 'btn-primary' : ''}`}
              onClick={() => setComposerTarget('issue')}
            >
              <CircleDot size={13} /> 批注到 Issue
            </button>
            <button
              className="btn btn-sm btn-ghost"
              onClick={() => {
                onJumpToEdit(selection.lineStart);
                setSelection(null);
              }}
              title="跳转到编辑器修改此段"
            >
              <Pencil size={13} /> 编辑
            </button>
            <button
              className="btn btn-sm btn-ghost btn-icon"
              onClick={() => {
                setSelection(null);
                setComposerTarget(null);
              }}
            >
              <X size={13} />
            </button>
          </div>

          {composerTarget && (
            <div className="selection-composer">
              <div className="selection-quote">
                <strong>
                  L{selection.lineStart}
                  {selection.lineEnd > selection.lineStart ? `–L${selection.lineEnd}` : ''}
                </strong>{' '}
                {selection.quote}
              </div>

              <textarea
                className="textarea-input"
                rows={3}
                autoFocus
                placeholder="输入评论或修改意见（Ctrl/Cmd + Enter 提交）..."
                value={commentBody}
                onChange={(e) => setCommentBody(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
              />

              {composerTarget === 'issue' && (
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)' }}>
                  <input
                    type="checkbox"
                    checked={standaloneIssue}
                    onChange={(e) => setStandaloneIssue(e.target.checked)}
                  />
                  新建独立 Issue（不勾选则汇总到本文档的 [Doc Review] Issue）
                </label>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                <button
                  className="btn btn-sm"
                  onClick={() => setComposerTarget(null)}
                  disabled={submitting}
                >
                  取消
                </button>
                <button
                  className="btn btn-sm btn-primary"
                  onClick={() => void handleSend()}
                  disabled={submitting || !commentBody.trim()}
                >
                  <Send size={12} /> {submitting ? '提交中...' : '落盘到 Gitea'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
