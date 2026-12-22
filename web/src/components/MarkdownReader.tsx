import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Highlighter, MessageSquarePlus, Pencil, Plus, X } from 'lucide-react';
import { hydrateRenderedMarkdown } from '../renderHydrate';
import type { PreviewHighlight, SelectionDraft, StagedAnnotation, UnifiedAnnotation } from '../types';
import {
  applyInlineDiffMarks,
  applyInlineStagedMarks,
  clearInlineDiffMarks,
  clearInlineStagedMarks,
} from '../utils/highlights';
import { isEnterSubmit } from '../utils/keyboard';

interface Props {
  html: string;
  rawContent: string;
  theme: 'light' | 'dark';
  annotations: UnifiedAnnotation[];
  stagedAnnotations: StagedAnnotation[];
  diffHighlights?: PreviewHighlight[];
  focusedLine: number | null;
  onJumpToEdit: (line: number) => void;
  onStageAnnotation: (draft: SelectionDraft, body: string) => void;
}

export const MarkdownReader: React.FC<Props> = ({
  html,
  rawContent,
  theme,
  annotations,
  stagedAnnotations,
  diffHighlights,
  focusedLine,
  onJumpToEdit,
  onStageAnnotation,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<SelectionDraft | null>(null);
  const [composing, setComposing] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const [commentBody, setCommentBody] = useState('');
  const [showDiffHighlights, setShowDiffHighlights] = useState(true);

  const [hydratedNonce, setHydratedNonce] = useState(0);

  // Hydrate KaTeX & Mermaid whenever HTML or theme changes
  useEffect(() => {
    let cancelled = false;
    void hydrateRenderedMarkdown(containerRef.current, theme).then(() => {
      if (!cancelled) setHydratedNonce((n) => n + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [html, theme]);

  // Mark blocks and inline quoted passages for unresolved remote & staged annotations
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const blocks = el.querySelectorAll<HTMLElement>('[data-line-start]');
    const remoteRanges = annotations
      .filter((a) => !a.resolved && a.line_start > 0)
      .map((a) => ({ s: a.line_start, e: a.line_end }));
    const stagedRanges = stagedAnnotations.map((a) => ({ s: a.lineStart, e: a.lineEnd }));
    const activeDiffHighlights = showDiffHighlights && diffHighlights ? diffHighlights : [];

    blocks.forEach((b) => {
      const ls = Number(b.getAttribute('data-line-start') || 0);
      const le = Number(b.getAttribute('data-line-end') || ls);
      const hitRemote = remoteRanges.some((r) => r.s <= le && r.e >= ls);
      const hitStaged = stagedRanges.some((r) => r.s <= le && r.e >= ls);
      const hitDiffAdded = activeDiffHighlights.some(
        (h) => h.kind === 'added' && h.new_line_start <= le && h.new_line_end >= ls,
      );
      const hitDiffModified = activeDiffHighlights.some(
        (h) => h.kind !== 'added' && h.new_line_start <= le && h.new_line_end >= ls,
      );
      b.classList.toggle('has-annotation', hitRemote);
      b.classList.toggle('has-staged-annotation', hitStaged);
      b.classList.toggle('has-diff-added', hitDiffAdded);
      b.classList.toggle('has-diff-modified', !hitDiffAdded && hitDiffModified);
    });

    // Apply diff highlights first so staged annotation highlights can nest cleanly inside them
    applyInlineDiffMarks(el, activeDiffHighlights);
    applyInlineStagedMarks(el, stagedAnnotations);

    const changedFigurePaths = activeDiffHighlights
      .filter((h) => h.is_figure && h.asset_path)
      .map((h) =>
        (h.asset_path || '')
          .split('/')
          .map((seg) => encodeURIComponent(seg))
          .join('/'),
      );
    const imgs = el.querySelectorAll<HTMLImageElement>('img');
    imgs.forEach((img) => {
      const src = img.getAttribute('src') || '';
      const matched = changedFigurePaths.some((p) => p && src.includes(`/raw/${p}`));
      img.classList.toggle('is-diff-figure-changed', matched);
      if (matched) {
        img.title = '此图在当前 PR 中已更新';
      }
    });

    return () => {
      clearInlineStagedMarks(el);
      clearInlineDiffMarks(el);
      imgs.forEach((img) => img.classList.remove('is-diff-figure-changed'));
    };
  }, [annotations, stagedAnnotations, diffHighlights, showDiffHighlights, html, hydratedNonce]);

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
      setComposing(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    return () => window.removeEventListener('mousedown', onMouseDown);
  }, []);

  // Compute smart viewport-aware position anchored tightly to the selected text
  useLayoutEffect(() => {
    if (!selection || !scrollRef.current || !popoverRef.current) {
      setPopoverPos(null);
      return;
    }
    const scroller = scrollRef.current;
    const popRect = popoverRef.current.getBoundingClientRect();
    const popW = popRect.width || (composing ? 360 : 190);
    const popH = popRect.height || (composing ? 180 : 40);
    const gap = 10;

    const visibleTop = scroller.scrollTop + 10;
    const visibleBottom = scroller.scrollTop + scroller.clientHeight - 10;
    const spaceAbove = selection.rect.top - visibleTop;
    const spaceBelow = visibleBottom - selection.rect.bottom;

    let top: number;
    if (composing) {
      if (spaceBelow >= popH + gap || spaceBelow >= spaceAbove) {
        top = selection.rect.bottom + gap;
      } else {
        top = selection.rect.top - popH - gap;
      }
    } else {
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
  }, [selection, composing]);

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
      if (!composing) setSelection(null);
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
    setComposing(false);
    setCommentBody('');
  }

  function handleStage() {
    if (!selection || !commentBody.trim()) return;
    onStageAnnotation(selection, commentBody.trim());
    setSelection(null);
    setComposing(false);
    setCommentBody('');
    window.getSelection()?.removeAllRanges();
  }

  return (
    <div className="doc-scroll" ref={scrollRef}>
      {diffHighlights && diffHighlights.length > 0 && (
        <div className="md-diff-hl-bar">
          <div className="diff-hl-controls">
            <button
              className={`btn btn-sm ${showDiffHighlights ? 'btn-diff-hl-active' : 'btn-ghost'}`}
              onClick={() => setShowDiffHighlights((v) => !v)}
              title="在改后完整预览中高亮 PR 新增与修改的句子"
            >
              <Highlighter size={12} /> 改动高亮 ({diffHighlights.length})
            </button>
            {showDiffHighlights && (
              <span className="diff-hl-legend">
                <span className="diff-hl-dot is-added" />新增
                <span className="diff-hl-dot is-modified" />修改
              </span>
            )}
          </div>
        </div>
      )}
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
          className={`selection-popover ${composing ? 'is-composing' : ''}`}
          style={{
            top: popoverPos ? popoverPos.top : selection.rect.bottom + 10,
            left: popoverPos ? popoverPos.left : Math.max(12, selection.rect.left - 100),
            visibility: popoverPos ? 'visible' : 'hidden',
          }}
        >
          <div className="selection-actions">
            <button
              className={`btn btn-sm ${composing ? 'btn-primary' : ''}`}
              onClick={() => setComposing(true)}
            >
              <MessageSquarePlus size={13} /> 添加批注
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
                setComposing(false);
              }}
            >
              <X size={13} />
            </button>
          </div>

          {composing && (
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
                placeholder="输入批注内容（Enter 加入暂存区，Shift+Enter 换行）..."
                value={commentBody}
                onChange={(e) => setCommentBody(e.target.value)}
                onKeyDown={(e) => {
                  if (isEnterSubmit(e)) {
                    e.preventDefault();
                    if (commentBody.trim()) handleStage();
                  } else if (e.key === 'Escape') {
                    setSelection(null);
                    setComposing(false);
                  }
                }}
              />

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                <button
                  className="btn btn-sm"
                  onClick={() => {
                    setSelection(null);
                    setComposing(false);
                  }}
                >
                  取消
                </button>
                <button
                  className="btn btn-sm btn-primary"
                  onClick={handleStage}
                  disabled={!commentBody.trim()}
                >
                  <Plus size={13} /> 加入暂存区
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
