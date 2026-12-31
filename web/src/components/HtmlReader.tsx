import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Code2,
  Columns2,
  Download,
  ExternalLink,
  FileText,
  Globe,
  MessageSquarePlus,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  Shield,
  ShieldCheck,
  Smartphone,
  X,
} from 'lucide-react';
import type { SelectionDraft, StagedAnnotation, UnifiedAnnotation } from '../types';
import {
  buildHtmlBaseHref,
  buildHtmlPreviewUrl,
  buildHtmlSrcDoc,
  extractHtmlTitle,
  matchHtmlQuoteToLines,
} from '../utils/htmlPreview';
import { isEnterSubmit } from '../utils/keyboard';

type HtmlViewMode = 'preview' | 'split' | 'source';
type ViewportPreset = 'full' | 'doc' | 'mobile';

interface Props {
  owner: string;
  repo: string;
  filePath: string;
  gitRef: string;
  rawContent: string;
  annotations: UnifiedAnnotation[];
  stagedAnnotations: StagedAnnotation[];
  focusedLine: number | null;
  focusedHeading: { id?: string; text: string; nonce: number } | null;
  onJumpToEdit: (line: number) => void;
  onStageAnnotation: (draft: SelectionDraft, body: string) => void;
  onNavigateRepoFile?: (path: string) => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

const SANDBOX_INTERACTIVE =
  'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals';
const SANDBOX_STATIC = 'allow-popups allow-popups-to-escape-sandbox';

export const HtmlReader: React.FC<Props> = ({
  owner,
  repo,
  filePath,
  gitRef,
  rawContent,
  annotations,
  stagedAnnotations,
  focusedLine,
  focusedHeading,
  onJumpToEdit,
  onStageAnnotation,
  onNavigateRepoFile,
  onNotify,
}) => {
  const [viewMode, setViewMode] = useState<HtmlViewMode>('preview');
  const [allowScripts, setAllowScripts] = useState(true);
  const [viewport, setViewport] = useState<ViewportPreset>('full');
  const [reloadNonce, setReloadNonce] = useState(0);

  const channelToken = useMemo(
    () => `mkpr-html-${Math.random().toString(36).slice(2)}-${Date.now()}`,
    [],
  );

  const previewWrapRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const sourceScrollRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const [selection, setSelection] = useState<(SelectionDraft & { fromSource?: boolean }) | null>(
    null,
  );
  const [composing, setComposing] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const [commentBody, setCommentBody] = useState('');

  const lines = useMemo(() => rawContent.split('\n'), [rawContent]);
  const docTitle = useMemo(() => extractHtmlTitle(rawContent), [rawContent]);

  const baseHref = useMemo(
    () => buildHtmlBaseHref(owner, repo, gitRef, filePath),
    [owner, repo, gitRef, filePath],
  );

  const standaloneUrl = useMemo(
    () => buildHtmlPreviewUrl(owner, repo, gitRef, filePath),
    [owner, repo, gitRef, filePath],
  );

  const srcDoc = useMemo(
    () =>
      buildHtmlSrcDoc(rawContent, {
        baseHref,
        channelToken,
        docPath: filePath,
        enableBridge: allowScripts,
      }),
    [rawContent, baseHref, channelToken, filePath, allowScripts],
  );

  const remoteAnnotatedLines = useMemo(() => {
    const set = new Set<number>();
    for (const a of annotations) {
      if (!a.resolved && a.line_start > 0) {
        for (let l = a.line_start; l <= Math.max(a.line_start, a.line_end); l += 1) {
          set.add(l);
        }
      }
    }
    return set;
  }, [annotations]);

  const stagedAnnotatedLines = useMemo(() => {
    const set = new Set<number>();
    for (const s of stagedAnnotations) {
      for (let l = s.lineStart; l <= Math.max(s.lineStart, s.lineEnd); l += 1) {
        set.add(l);
      }
    }
    return set;
  }, [stagedAnnotations]);

  // Clear selection when switching document or mode
  useEffect(() => {
    setSelection(null);
    setComposing(false);
  }, [filePath, gitRef, viewMode, allowScripts]);

  // Listen for postMessage events from the sandboxed HTML preview iframe
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const iframeWin = iframeRef.current?.contentWindow;
      if (!iframeWin || ev.source !== iframeWin) return;
      const d = ev.data as Record<string, unknown> | null;
      if (!d || d.token !== channelToken) return;

      if (d.type === 'markpr:selection-clear') {
        if (!composing) setSelection(null);
        return;
      }

      if (d.type === 'markpr:navigate' && typeof d.path === 'string') {
        onNavigateRepoFile?.(d.path);
        return;
      }

      if (d.type === 'markpr:selection' && typeof d.quote === 'string') {
        const wrap = previewWrapRef.current;
        const iframe = iframeRef.current;
        const rect = d.rect as
          | { top: number; bottom: number; left: number; right: number; width: number; height: number }
          | undefined;
        if (!wrap || !iframe || !rect) return;

        const wrapRect = wrap.getBoundingClientRect();
        const iframeRect = iframe.getBoundingClientRect();
        const offsetX = iframeRect.left - wrapRect.left + wrap.scrollLeft;
        const offsetY = iframeRect.top - wrapRect.top + wrap.scrollTop;

        const top = offsetY + rect.top;
        const bottom = offsetY + rect.bottom;
        const left = offsetX + rect.left + rect.width / 2;
        const [lineStart, lineEnd] = matchHtmlQuoteToLines(rawContent, d.quote);

        setSelection({
          lineStart,
          lineEnd,
          quote: d.quote,
          prefix: typeof d.prefix === 'string' ? d.prefix : '',
          suffix: typeof d.suffix === 'string' ? d.suffix : '',
          fromSource: false,
          rect: { top, bottom, left, width: rect.width },
        });
        setComposing(false);
        setCommentBody('');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [channelToken, composing, onNavigateRepoFile, rawContent]);

  // Scroll source line (and matching quoted passage in iframe preview) into view when focusedLine changes
  useEffect(() => {
    if (!focusedLine) return;
    let timer: number | undefined;
    if (sourceScrollRef.current) {
      const row = sourceScrollRef.current.querySelector<HTMLElement>(
        `[data-html-line="${focusedLine}"]`,
      );
      if (row) {
        row.scrollIntoView({ behavior: 'smooth', block: 'center' });
        row.classList.add('flash-highlight');
        timer = window.setTimeout(() => row.classList.remove('flash-highlight'), 1800);
      }
    }
    if (viewMode !== 'source' && allowScripts) {
      const stagedHit = stagedAnnotations.find(
        (s) => focusedLine >= s.lineStart && focusedLine <= Math.max(s.lineStart, s.lineEnd),
      );
      const remoteHit = annotations.find(
        (a) =>
          !a.resolved &&
          a.line_start > 0 &&
          focusedLine >= a.line_start &&
          focusedLine <= Math.max(a.line_start, a.line_end),
      );
      const quote = stagedHit?.quote || remoteHit?.quote;
      if (quote) {
        iframeRef.current?.contentWindow?.postMessage(
          { type: 'markpr:scrollToText', token: channelToken, quote },
          '*',
        );
      }
    }
    return () => {
      if (timer) window.clearTimeout(timer);
    };
  }, [focusedLine, viewMode, allowScripts, stagedAnnotations, annotations, channelToken]);

  // Jump to heading inside the rendered HTML iframe when clicking Outline/TOC
  useEffect(() => {
    if (!focusedHeading || viewMode === 'source' || !allowScripts) return;
    iframeRef.current?.contentWindow?.postMessage(
      {
        type: 'markpr:scrollToHeading',
        token: channelToken,
        id: focusedHeading.id || '',
        text: focusedHeading.text,
      },
      '*',
    );
  }, [focusedHeading, viewMode, allowScripts, channelToken]);

  // Close floating popover on outside click
  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (popoverRef.current?.contains(e.target as Node)) return;
      if (sourceScrollRef.current?.contains(e.target as Node)) return;
      if (previewWrapRef.current?.contains(e.target as Node)) return;
      setSelection(null);
      setComposing(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    return () => window.removeEventListener('mousedown', onMouseDown);
  }, []);

  // Compute smart viewport-aware position for floating selection popover
  useLayoutEffect(() => {
    const activeScroller = selection?.fromSource
      ? sourceScrollRef.current
      : previewWrapRef.current;
    if (!selection || !activeScroller || !popoverRef.current) {
      setPopoverPos(null);
      return;
    }
    const popRect = popoverRef.current.getBoundingClientRect();
    const popW = popRect.width || (composing ? 360 : 210);
    const popH = popRect.height || (composing ? 180 : 40);
    const gap = 10;

    const visibleTop = activeScroller.scrollTop + 10;
    const visibleBottom = activeScroller.scrollTop + activeScroller.clientHeight - 10;
    const spaceAbove = selection.rect.top - visibleTop;
    const spaceBelow = visibleBottom - selection.rect.bottom;

    let top: number;
    if (composing) {
      top =
        spaceBelow >= popH + gap || spaceBelow >= spaceAbove
          ? selection.rect.bottom + gap
          : selection.rect.top - popH - gap;
    } else {
      top =
        spaceAbove >= popH + gap
          ? selection.rect.top - popH - gap
          : selection.rect.bottom + gap;
    }
    const maxTop = Math.max(visibleTop, visibleBottom - popH);
    top = Math.min(Math.max(top, visibleTop), maxTop);

    const visibleLeft = activeScroller.scrollLeft + 12;
    const idealLeft = selection.rect.left - popW / 2;
    const maxLeft = Math.max(
      visibleLeft,
      activeScroller.scrollLeft + activeScroller.clientWidth - popW - 12,
    );
    const left = Math.min(Math.max(idealLeft, visibleLeft), maxLeft);
    setPopoverPos({ top, left });
  }, [selection, composing]);

  function handleSourceMouseUp() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      if (!composing) setSelection(null);
      return;
    }
    const text = sel.toString().trim();
    if (text.length < 2) return;
    const scroller = sourceScrollRef.current;
    if (!scroller) return;
    if (!scroller.contains(sel.anchorNode) || !scroller.contains(sel.focusNode)) return;

    const findLine = (n: Node | null): number => {
      let cur: Node | null = n;
      while (cur && cur !== scroller) {
        if (cur instanceof HTMLElement && cur.hasAttribute('data-html-line')) {
          return Number(cur.getAttribute('data-html-line') || 1);
        }
        cur = cur.parentNode;
      }
      return 1;
    };
    const a = findLine(sel.anchorNode);
    const b = findLine(sel.focusNode);
    const lineStart = Math.min(a, b);
    const lineEnd = Math.max(a, b);

    const range = sel.getRangeAt(0);
    const sRect = scroller.getBoundingClientRect();
    const rawRects = Array.from(range.getClientRects()).filter(
      (r) => r.width > 0.5 && r.height > 0.5,
    );
    const fallbackRect = range.getBoundingClientRect();
    const clientRects = rawRects.length > 0 ? rawRects : [fallbackRect];

    const highlights = clientRects.map((r) => ({
      top: r.top - sRect.top + scroller.scrollTop,
      left: r.left - sRect.left + scroller.scrollLeft,
      width: r.width,
      height: r.height,
    }));
    const minTop = Math.min(...highlights.map((r) => r.top));
    const maxBottom = Math.max(...highlights.map((r) => r.top + r.height));
    const minLeft = Math.min(...highlights.map((r) => r.left));
    const maxRight = Math.max(...highlights.map((r) => r.left + r.width));

    setSelection({
      lineStart,
      lineEnd,
      quote: text.slice(0, 280),
      prefix: '',
      suffix: '',
      fromSource: true,
      highlights,
      rect: {
        top: minTop,
        bottom: maxBottom,
        left: (minLeft + maxRight) / 2,
        width: maxRight - minLeft,
      },
    });
    setComposing(false);
    setCommentBody('');
  }

  function handleAddToStaging() {
    if (!selection || !commentBody.trim()) return;
    onStageAnnotation(selection, commentBody.trim());
    setSelection(null);
    setComposing(false);
    setCommentBody('');
    window.getSelection()?.removeAllRanges();
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'markpr:clearSelection', token: channelToken },
      '*',
    );
  }

  function handleDownloadHtml() {
    const blob = new Blob([rawContent], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filePath.split('/').pop() || 'page.html';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    onNotify(`已开始下载 ${a.download}`, 'success');
  }

  const renderPopover = (forSource: boolean) => {
    if (!selection || Boolean(selection.fromSource) !== forSource) return null;
    return (
      <>
        {forSource && selection.highlights && selection.highlights.length > 0 && (
          <div className="selection-highlight-layer" aria-hidden="true">
            {selection.highlights.map((h, i) => (
              <div
                key={i}
                className="selection-highlight-rect"
                style={{ top: h.top, left: h.left, width: h.width, height: h.height }}
              />
            ))}
          </div>
        )}
        <div
          ref={popoverRef}
          className={`selection-popover ${composing ? 'is-composing' : ''}`}
          style={{
            top: popoverPos ? popoverPos.top : selection.rect.bottom + 10,
            left: popoverPos ? popoverPos.left : Math.max(12, selection.rect.left - 110),
            visibility: popoverPos ? 'visible' : 'hidden',
          }}
        >
          {!composing ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <button
                className="btn btn-sm btn-primary"
                onClick={() => setComposing(true)}
              >
                <MessageSquarePlus size={13} /> 添加批注
              </button>
              <button
                className="btn btn-sm btn-ghost"
                onClick={() => {
                  const ln = selection.lineStart;
                  setSelection(null);
                  onJumpToEdit(ln);
                }}
              >
                <Pencil size={13} /> 编辑 L{selection.lineStart}
              </button>
              <button
                className="btn btn-sm btn-ghost btn-icon"
                onClick={() => setSelection(null)}
                title="关闭"
              >
                <X size={13} />
              </button>
            </div>
          ) : (
            <div className="annotate-composer">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span className="pill pill-accent">
                  L{selection.lineStart}
                  {selection.lineEnd > selection.lineStart ? `–L${selection.lineEnd}` : ''}
                </span>
                <button
                  className="btn btn-sm btn-ghost btn-icon"
                  onClick={() => {
                    setComposing(false);
                    setSelection(null);
                  }}
                >
                  <X size={13} />
                </button>
              </div>
              <div className="annotation-quote">{selection.quote}</div>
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
                    if (commentBody.trim()) handleAddToStaging();
                  } else if (e.key === 'Escape') {
                    setComposing(false);
                    setSelection(null);
                  }
                }}
              />
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  先存入右侧暂存区，可统一复制或提交到 PR / Issue
                </span>
                <button
                  className="btn btn-sm btn-primary"
                  disabled={!commentBody.trim()}
                  onClick={handleAddToStaging}
                >
                  <Plus size={13} /> 加入暂存区
                </button>
              </div>
            </div>
          )}
        </div>
      </>
    );
  };

  return (
    <div className="html-shell">
      {/* Compact Single-Row HTML Reader Toolbar */}
      <div className="html-toolbar">
        <div className="latex-toolbar-group" style={{ minWidth: 0, overflow: 'hidden' }}>
          <span className="pill pill-html">
            <Globe size={11} /> HTML
          </span>
          {docTitle && (
            <span className="html-doc-title" title={docTitle}>
              {docTitle}
            </span>
          )}
          <button
            className={`btn btn-sm ${allowScripts ? '' : 'btn-primary'}`}
            onClick={() => setAllowScripts((v) => !v)}
            title={
              allowScripts
                ? '当前为沙箱交互模式（允许页面内脚本运行，与 MarkPR 凭证严格隔离）；点击切换为禁用脚本的静态安全模式'
                : '当前为安全静态模式（已禁用页面脚本）；点击切换为沙箱交互模式'
            }
          >
            {allowScripts ? <ShieldCheck size={12} /> : <Shield size={12} />}
            {allowScripts ? '沙箱交互' : '静态模式'}
          </button>
        </div>

        <div className="latex-toolbar-group">
          <div className="segmented">
            <button
              className={viewMode === 'preview' ? 'active' : ''}
              onClick={() => setViewMode('preview')}
              title="HTML 渲染预览"
            >
              <Globe size={12} /> 预览
            </button>
            <button
              className={viewMode === 'split' ? 'active' : ''}
              onClick={() => setViewMode('split')}
              title="源码 + 渲染双栏对照"
            >
              <Columns2 size={12} /> 分栏
            </button>
            <button
              className={viewMode === 'source' ? 'active' : ''}
              onClick={() => setViewMode('source')}
              title="查看 HTML 源码（含行号）"
            >
              <Code2 size={12} /> 源码
            </button>
          </div>

          {viewMode === 'preview' && (
            <div className="segmented" title="切换预览视口宽度">
              <button
                className={viewport === 'full' ? 'active' : ''}
                onClick={() => setViewport('full')}
                title="铺满画布"
              >
                <Monitor size={12} />
              </button>
              <button
                className={viewport === 'doc' ? 'active' : ''}
                onClick={() => setViewport('doc')}
                title="文档宽度 (960px)"
              >
                <FileText size={12} />
              </button>
              <button
                className={viewport === 'mobile' ? 'active' : ''}
                onClick={() => setViewport('mobile')}
                title="移动端宽度 (390px)"
              >
                <Smartphone size={12} />
              </button>
            </div>
          )}

          {viewMode !== 'source' && (
            <button
              className="btn btn-sm btn-icon"
              onClick={() => setReloadNonce((n) => n + 1)}
              title="重新加载 HTML 预览"
            >
              <RefreshCw size={12} />
            </button>
          )}
          <a
            className="btn btn-sm"
            href={standaloneUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="在新标签页以独立沙箱全屏打开此 HTML"
          >
            <ExternalLink size={12} /> 新标签页
          </a>
          <button
            className="btn btn-sm btn-icon"
            onClick={handleDownloadHtml}
            title="下载 HTML 文件"
          >
            <Download size={12} />
          </button>
        </div>
      </div>

      {/* Main Content Area */}
      <div className={`html-body ${viewMode === 'split' ? 'is-split' : ''}`}>
        {(viewMode === 'source' || viewMode === 'split') && (
          <div
            className="latex-source-scroll"
            ref={sourceScrollRef}
            onMouseUp={handleSourceMouseUp}
          >
            <div className="latex-source-paper">
              {lines.map((ln, idx) => {
                const lineNum = idx + 1;
                const hasRemote = remoteAnnotatedLines.has(lineNum);
                const hasStaged = stagedAnnotatedLines.has(lineNum);
                return (
                  <div
                    key={lineNum}
                    data-html-line={lineNum}
                    className={`latex-source-line ${hasRemote ? 'has-annotation' : ''} ${hasStaged ? 'has-staged-annotation' : ''}`}
                  >
                    <span
                      className="latex-source-ln"
                      title={`点击跳转到编辑器第 ${lineNum} 行`}
                      onClick={() => onJumpToEdit(lineNum)}
                    >
                      {lineNum}
                    </span>
                    <span className="latex-source-code">{ln || ' '}</span>
                  </div>
                );
              })}
            </div>
            {renderPopover(true)}
          </div>
        )}

        {(viewMode === 'preview' || viewMode === 'split') && (
          <div
            className={`html-preview-stage is-${viewMode === 'split' ? 'full' : viewport}`}
            ref={previewWrapRef}
          >
            <iframe
              key={`${filePath}:${gitRef}:${allowScripts ? 'js' : 'nojs'}:${reloadNonce}`}
              ref={iframeRef}
              className={`html-preview-frame is-${viewMode === 'split' ? 'full' : viewport}`}
              title={docTitle || filePath}
              srcDoc={srcDoc}
              sandbox={allowScripts ? SANDBOX_INTERACTIVE : SANDBOX_STATIC}
              referrerPolicy="no-referrer"
            />
            {renderPopover(false)}
          </div>
        )}
      </div>
    </div>
  );
};
