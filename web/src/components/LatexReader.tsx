import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Columns2,
  Download,
  FileText,
  Hand,
  Highlighter,
  Loader2,
  Maximize2,
  MessageSquarePlus,
  Pencil,
  Plus,
  RefreshCw,
  Terminal,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api } from '../api';
import { mergeNormalizedPdfRects, parseQuotePage } from '../utils/highlights';
import { isEnterSubmit } from '../utils/keyboard';
import type {
  GiteaConnection,
  LatexCompileResult,
  PdfHighlightRect,
  PreviewHighlight,
  SelectionDraft,
  StagedAnnotation,
  UnifiedAnnotation,
} from '../types';
import { PdfPreview } from './PdfPreview';

type LatexViewMode = 'pdf' | 'split' | 'source';

interface Props {
  conn: GiteaConnection;
  owner: string;
  repo: string;
  filePath: string;
  gitRef: string;
  rawContent: string;
  latexAvailable: boolean;
  annotations: UnifiedAnnotation[];
  stagedAnnotations: StagedAnnotation[];
  diffHighlights?: PreviewHighlight[];
  focusedLine: number | null;
  focusedHeading: { text: string; nonce: number } | null;
  onJumpToEdit: (line: number) => void;
  onStageAnnotation: (draft: SelectionDraft, body: string) => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
  onBeforeRecompile?: () => Promise<boolean>;
}

function normalizeForMatch(s: string): string {
  return s
    .replace(/-\s+/g, '')
    .replace(/\\[a-zA-Z]+\*?(?:\[[^\]]*\])?\{([^}]*)\}/g, '$1')
    .replace(/\\[a-zA-Z]+\*?/g, ' ')
    .replace(/[{}$~`^_]/g, ' ')
    .replace(/[^a-zA-Z0-9\u4e00-\u9fff]+/g, ' ')
    .toLowerCase()
    .trim();
}

function matchPdfQuoteToTexLines(rawTex: string, quote: string): [number, number] {
  const lines = rawTex.split('\n');
  const normQuote = normalizeForMatch(quote);
  if (normQuote.length < 4) return [1, 1];

  const probe = normQuote.slice(0, 80);
  const tokens = normQuote.split(' ').filter((w) => w.length >= 3);

  let bestLine = 1;
  let bestScore = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('%')) continue;
    const normLine = normalizeForMatch(trimmed);
    if (!normLine) continue;

    if (normLine.includes(probe)) {
      return [i + 1, i + 1];
    }

    // Also check a 2-line window for wrapped sentences
    const nextNorm = i + 1 < lines.length ? normalizeForMatch(lines[i + 1]) : '';
    const pair = `${normLine} ${nextNorm}`.trim();
    if (pair.includes(probe)) {
      return [i + 1, Math.min(lines.length, i + 2)];
    }

    if (tokens.length > 0) {
      let hits = 0;
      for (const tok of tokens.slice(0, 14)) {
        if (pair.includes(tok)) hits += 1;
      }
      const score = hits / Math.min(tokens.length, 14);
      if (score > bestScore) {
        bestScore = score;
        bestLine = i + 1;
      }
    }
  }

  return bestScore >= 0.35 ? [bestLine, bestLine] : [1, 1];
}

export const LatexReader: React.FC<Props> = ({
  conn,
  owner,
  repo,
  filePath,
  gitRef,
  rawContent,
  latexAvailable,
  annotations,
  stagedAnnotations,
  diffHighlights,
  focusedLine,
  focusedHeading,
  onJumpToEdit,
  onStageAnnotation,
  onNotify,
  onBeforeRecompile,
}) => {
  const [viewMode, setViewMode] = useState<LatexViewMode>('pdf');
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const renderedScaleRef = useRef<number>(1.0);
  const [panMode, setPanMode] = useState(false);
  const [spacePressed, setSpacePressed] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const panDragRef = useRef<{
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    moved: boolean;
  } | null>(null);
  const justPannedRef = useRef(false);
  const [compiling, setCompiling] = useState(false);
  const [compileResult, setCompileResult] = useState<LatexCompileResult | null>(null);
  const [compileError, setCompileError] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [showLog, setShowLog] = useState(false);
  const [showDiffHighlights, setShowDiffHighlights] = useState(true);
  const [onlyChangedPages, setOnlyChangedPages] = useState(false);
  const [changedPages, setChangedPages] = useState<number[]>([]);
  const [figureChangedPages, setFigureChangedPages] = useState<number[]>([]);
  const [scanningChangedPages, setScanningChangedPages] = useState(false);
  const [jumpToPageReq, setJumpToPageReq] = useState<{ page: number; nonce: number } | null>(null);

  const hasDiffHighlights = Boolean(diffHighlights && diffHighlights.length > 0);
  const figureHighlightCount = useMemo(
    () => (diffHighlights ?? []).filter((h) => h.is_figure).length,
    [diffHighlights],
  );

  useEffect(() => {
    if (!hasDiffHighlights) {
      setOnlyChangedPages(false);
      setChangedPages([]);
      setFigureChangedPages([]);
      setScanningChangedPages(false);
    }
  }, [hasDiffHighlights]);

  const handleChangedPagesChange = useCallback(
    (pages: number[], scanning: boolean, figPages?: number[]) => {
      setChangedPages(pages);
      setFigureChangedPages(figPages ?? []);
      setScanningChangedPages(scanning);
    },
    [],
  );

  const handleExitChangedOnly = useCallback(() => {
    setOnlyChangedPages(false);
  }, []);

  // Floating selection annotation state
  const pdfScrollRef = useRef<HTMLDivElement>(null);
  const pdfHostRef = useRef<HTMLDivElement | null>(null);
  const sourceScrollRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<(SelectionDraft & { page?: number; fromSource?: boolean }) | null>(null);
  const [composing, setComposing] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const [commentBody, setCommentBody] = useState('');

  const lines = useMemo(() => rawContent.split('\n'), [rawContent]);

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

  const diffLineKinds = useMemo(() => {
    const map = new Map<number, 'added' | 'modified'>();
    if (!showDiffHighlights || !diffHighlights || diffHighlights.length === 0) return map;
    for (const h of diffHighlights) {
      const kind: 'added' | 'modified' = h.kind === 'added' ? 'added' : 'modified';
      for (let l = h.new_line_start; l <= Math.max(h.new_line_start, h.new_line_end); l += 1) {
        if (!map.has(l) || kind === 'added') {
          map.set(l, kind);
        }
      }
    }
    return map;
  }, [diffHighlights, showDiffHighlights]);

  const runCompile = useCallback(async () => {
    if (!latexAvailable) return;
    setCompiling(true);
    setCompileError(null);
    try {
      const res = await api.compileLatex(conn, owner, repo, {
        path: filePath,
        ref: gitRef,
      });
      setCompileResult(res);
      if (res.ok) {
        setNumPages(res.page_count);
      } else {
        setShowLog(true);
      }
    } catch (err) {
      setCompileError(err instanceof Error ? err.message : 'LaTeX 编译失败');
    } finally {
      setCompiling(false);
    }
  }, [conn, owner, repo, filePath, gitRef, latexAvailable]);

  useEffect(() => {
    setCompileResult(null);
    setCompileError(null);
    setCurrentPage(1);
    setNumPages(0);
    setShowLog(false);
    if (latexAvailable) {
      void runCompile();
    } else {
      setViewMode('source');
    }
  }, [runCompile, latexAvailable]);

  // Scroll source line (and matching PDF page/highlight) into view when focusedLine changes
  useEffect(() => {
    if (!focusedLine) return;
    let timer: number | undefined;

    if (sourceScrollRef.current) {
      const row = sourceScrollRef.current.querySelector<HTMLElement>(
        `[data-tex-line="${focusedLine}"]`,
      );
      if (row) {
        row.scrollIntoView({ behavior: 'smooth', block: 'center' });
        row.classList.add('flash-highlight');
        timer = window.setTimeout(() => row.classList.remove('flash-highlight'), 1800);
      }
    }

    if (pdfHostRef.current && viewMode !== 'source') {
      const matched = stagedAnnotations.find(
        (s) => focusedLine >= s.lineStart && focusedLine <= Math.max(s.lineStart, s.lineEnd),
      );
      if (matched) {
        const targetRect = pdfHostRef.current.querySelector<HTMLElement>(
          `.pdf-staged-rect[data-staged-id="${matched.id}"]`,
        );
        if (targetRect) {
          targetRect.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
          targetRect.classList.add('is-flashing');
          const t2 = window.setTimeout(() => targetRect.classList.remove('is-flashing'), 1800);
          return () => {
            if (timer) window.clearTimeout(timer);
            window.clearTimeout(t2);
          };
        }
        const targetPage =
          matched.pdfHighlights?.[0]?.page ?? parseQuotePage(matched.quote);
        if (targetPage) {
          const pageEl = pdfHostRef.current.querySelector<HTMLElement>(
            `[data-pdf-page="${targetPage}"]`,
          );
          if (pageEl) {
            pageEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          } else {
            setJumpToPageReq({ page: targetPage, nonce: Date.now() });
          }
        }
      } else {
        // Also jump straight to the matching PR diff highlight rect on the PDF page
        const diffRects = Array.from(
          pdfHostRef.current.querySelectorAll<HTMLElement>('.pdf-diff-rect'),
        );
        const diffHit = diffRects.find((el) => {
          const ls = Number(el.getAttribute('data-diff-line') || 0);
          const le = Number(el.getAttribute('data-diff-line-end') || ls);
          return focusedLine >= ls && focusedLine <= le;
        });
        if (diffHit) {
          diffHit.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
          const sameLine = diffRects.filter(
            (el) => el.getAttribute('data-diff-line') === diffHit.getAttribute('data-diff-line'),
          );
          sameLine.forEach((el) => el.classList.add('is-flashing'));
          const t2 = window.setTimeout(
            () => sameLine.forEach((el) => el.classList.remove('is-flashing')),
            1800,
          );
          return () => {
            if (timer) window.clearTimeout(timer);
            window.clearTimeout(t2);
          };
        }
      }
    }

    return () => {
      if (timer) window.clearTimeout(timer);
    };
  }, [focusedLine, viewMode, stagedAnnotations]);

  // Close floating popover on outside click
  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (popoverRef.current?.contains(e.target as Node)) return;
      if (pdfHostRef.current?.contains(e.target as Node)) return;
      if (sourceScrollRef.current?.contains(e.target as Node)) return;
      setSelection(null);
      setComposing(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    return () => window.removeEventListener('mousedown', onMouseDown);
  }, []);

  // Compute smart viewport-aware position for floating popover
  useLayoutEffect(() => {
    const activeScroller = selection?.fromSource ? sourceScrollRef.current : pdfScrollRef.current;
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

  // Hold Space for temporary hand-pan cursor on the PDF pane
  useEffect(() => {
    if (viewMode === 'source') return;
    const isTypingTarget = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !e.repeat && !composing && !isTypingTarget(e.target)) {
        e.preventDefault();
        setSpacePressed(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpacePressed(false);
    };
    const onBlur = () => setSpacePressed(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [viewMode, composing]);

  // Global mousemove/mouseup listeners while actively dragging the PDF viewport
  useEffect(() => {
    if (!isPanning) return;
    const onMouseMove = (e: MouseEvent) => {
      const drag = panDragRef.current;
      const scroller = pdfScrollRef.current;
      if (!drag || !scroller) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
        drag.moved = true;
      }
      scroller.scrollLeft = drag.scrollLeft - dx;
      scroller.scrollTop = drag.scrollTop - dy;
    };
    const endPan = () => {
      if (panDragRef.current?.moved) {
        justPannedRef.current = true;
        window.setTimeout(() => {
          justPannedRef.current = false;
        }, 120);
      }
      panDragRef.current = null;
      setIsPanning(false);
    };
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', endPan);
    window.addEventListener('blur', endPan);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', endPan);
      window.removeEventListener('blur', endPan);
    };
  }, [isPanning]);

  function handlePdfScrollMouseDown(e: React.MouseEvent<HTMLDivElement>) {
    const scroller = pdfScrollRef.current;
    if (!scroller) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('.selection-popover, button, input, textarea, a')) return;

    const isMiddleButton = e.button === 1;
    const isLeftButton = e.button === 0;
    const onEmptyCanvas = isLeftButton && !target?.closest('.pdf-page-canvas-wrap');
    const shouldPan = isMiddleButton || (isLeftButton && (panMode || spacePressed)) || onEmptyCanvas;
    if (!shouldPan) return;

    e.preventDefault();
    panDragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: scroller.scrollLeft,
      scrollTop: scroller.scrollTop,
      moved: false,
    };
    setIsPanning(true);
  }

  function handlePdfMouseUp() {
    if (panMode || spacePressed || isPanning || justPannedRef.current) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      if (!composing) setSelection(null);
      return;
    }
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (text.length < 2) return;
    if (!pdfHostRef.current || !pdfScrollRef.current) return;
    if (!pdfHostRef.current.contains(sel.anchorNode) || !pdfHostRef.current.contains(sel.focusNode)) {
      return;
    }

    // Determine which PDF page the selection is on
    let cur: Node | null = sel.anchorNode;
    let pageNum = currentPage;
    while (cur && cur !== pdfHostRef.current) {
      if (cur instanceof HTMLElement && cur.hasAttribute('data-pdf-page')) {
        pageNum = Number(cur.getAttribute('data-pdf-page') || currentPage);
        break;
      }
      cur = cur.parentNode;
    }

    const scroller = pdfScrollRef.current;
    const range = sel.getRangeAt(0);
    const sRect = scroller.getBoundingClientRect();
    const rawRects = Array.from(range.getClientRects()).filter((r) => r.width > 0.5 && r.height > 0.5);
    const fallbackRect = range.getBoundingClientRect();
    const clientRects = rawRects.length > 0 ? rawRects : [fallbackRect];

    const highlights = clientRects.map((r) => ({
      top: r.top - sRect.top + scroller.scrollTop,
      left: r.left - sRect.left + scroller.scrollLeft,
      width: r.width,
      height: r.height,
    }));

    // Compute scale-independent normalized [0..1] page rects so staged highlights stay crisp at any zoom
    const pageWraps = Array.from(
      pdfHostRef.current.querySelectorAll<HTMLElement>('[data-pdf-page]'),
    )
      .map((block) => {
        const wrap = block.querySelector<HTMLElement>('.pdf-page-canvas-wrap');
        const page = Number(block.getAttribute('data-pdf-page') || 0);
        return wrap && page > 0 ? { page, rect: wrap.getBoundingClientRect() } : null;
      })
      .filter(
        (x): x is { page: number; rect: DOMRect } =>
          x !== null && x.rect.width > 0 && x.rect.height > 0,
      );

    const rawPdfRects: PdfHighlightRect[] = [];
    for (const r of clientRects) {
      const cy = (r.top + r.bottom) / 2;
      const cx = (r.left + r.right) / 2;
      const pw =
        pageWraps.find(
          (p) =>
            cy >= p.rect.top - 4 &&
            cy <= p.rect.bottom + 4 &&
            cx >= p.rect.left - 4 &&
            cx <= p.rect.right + 4,
        ) ?? pageWraps.find((p) => p.page === pageNum);
      if (pw) {
        rawPdfRects.push({
          page: pw.page,
          left: Math.max(0, (r.left - pw.rect.left) / pw.rect.width),
          top: Math.max(0, (r.top - pw.rect.top) / pw.rect.height),
          width: Math.min(1, r.width / pw.rect.width),
          height: Math.min(1, r.height / pw.rect.height),
        });
      }
    }
    const pdfHighlights = mergeNormalizedPdfRects(rawPdfRects);

    const minTop = Math.min(...highlights.map((r) => r.top));
    const maxBottom = Math.max(...highlights.map((r) => r.top + r.height));
    const minLeft = Math.min(...highlights.map((r) => r.left));
    const maxRight = Math.max(...highlights.map((r) => r.left + r.width));

    const [lineStart, lineEnd] = matchPdfQuoteToTexLines(rawContent, text);
    const quoteWithPage = `[P.${pageNum}] ${text.slice(0, 260)}`;

    setSelection({
      lineStart,
      lineEnd,
      quote: quoteWithPage,
      prefix: '',
      suffix: '',
      page: pageNum,
      fromSource: false,
      highlights,
      pdfHighlights,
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
        if (cur instanceof HTMLElement && cur.hasAttribute('data-tex-line')) {
          return Number(cur.getAttribute('data-tex-line') || 1);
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
    const rawRects = Array.from(range.getClientRects()).filter((r) => r.width > 0.5 && r.height > 0.5);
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
  }

  async function handleDownloadPdf() {
    if (!compileResult?.pdf_url) return;
    try {
      const headers: Record<string, string> = {};
      if (conn.url) headers['X-Gitea-Url'] = conn.url;
      if (conn.token) headers['X-Gitea-Token'] = conn.token;
      const res = await fetch(compileResult.pdf_url, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stem = (filePath.split('/').pop() || 'paper').replace(/\.tex$/i, '');
      a.href = url;
      a.download = `${stem}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      onNotify(`已开始下载 ${stem}.pdf`, 'success');
    } catch (err) {
      onNotify(err instanceof Error ? `下载失败: ${err.message}` : '下载 PDF 失败', 'error');
    }
  }

  const totalPages = numPages || compileResult?.page_count || 0;
  const warnCount = compileResult?.warnings.length ?? 0;
  const errCount = compileResult?.errors.length ?? 0;

  const renderPopover = (forSource: boolean) => {
    if (!selection || Boolean(selection.fromSource) !== forSource) return null;
    return (
      <>
        {selection.highlights && selection.highlights.length > 0 && (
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
          className="selection-popover"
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
                onClick={() => {
                  setComposing(true);
                  window.getSelection()?.removeAllRanges();
                }}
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
                  {selection.page ? `P.${selection.page} · ` : ''}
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
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  先存入右侧暂存区，可统一复制或合并建 Issue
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
    <div className="latex-shell">
      {/* Compact Single-Row LaTeX Reader Toolbar */}
      <div className="latex-toolbar">
        <div className="latex-toolbar-group">
          {compiling ? (
            <span className="pill" style={{ gap: 4 }}>
              <Loader2 size={11} className="spin-icon" /> 编译中...
            </span>
          ) : compileResult?.ok ? (
            <span
              className="pill pill-success"
              title={`LaTeX 已编译 · 共 ${totalPages} 页 · ${
                compileResult.cached
                  ? '缓存命中'
                  : `${(compileResult.compile_ms / 1000).toFixed(1)}s`
              }`}
            >
              <CheckCircle2 size={11} />
              {totalPages > 0 && viewMode !== 'source'
                ? `${currentPage}/${totalPages} 页`
                : `${totalPages} 页`}
            </span>
          ) : compileResult && !compileResult.ok ? (
            <span className="pill pill-error">
              <AlertTriangle size={11} /> 出错 ({errCount})
            </span>
          ) : !latexAvailable ? (
            <span className="pill pill-warn">无编译器</span>
          ) : (
            <span className="pill pill-accent">LaTeX</span>
          )}

          {hasDiffHighlights && (
            <button
              className={`btn btn-sm ${showDiffHighlights ? 'btn-diff-hl-active' : 'btn-ghost'}`}
              onClick={() => setShowDiffHighlights((v) => !v)}
              title={`切换 PR 改动高亮（绿=新增，蓝=修改${
                figureHighlightCount > 0 ? `，紫=改图 ${figureHighlightCount} 张` : ''
              }）`}
            >
              <Highlighter size={12} /> 高亮 {diffHighlights!.length}
              {showDiffHighlights && (
                <span className="diff-hl-inline-dots" aria-hidden="true">
                  <span className="diff-hl-dot is-added" />
                  <span className="diff-hl-dot is-modified" />
                  {figureHighlightCount > 0 && <span className="diff-hl-dot is-figure" />}
                </span>
              )}
            </button>
          )}

          {hasDiffHighlights && viewMode !== 'source' && (
            <label
              className={`latex-changed-only-toggle ${onlyChangedPages ? 'is-active' : ''}`}
              title={
                scanningChangedPages
                  ? '正在扫描包含 PR 改动的页面...'
                  : changedPages.length > 0
                    ? `仅显示包含 PR 改动（含正文与图表）的页面（第 ${changedPages.join(', ')} 页${
                        figureChangedPages.length > 0
                          ? `；含改图页：第 ${figureChangedPages.join(', ')} 页`
                          : ''
                      }）`
                    : '仅显示有变化的页面'
              }
            >
              <input
                type="checkbox"
                checked={onlyChangedPages}
                onChange={(e) => setOnlyChangedPages(e.target.checked)}
              />
              <span>仅看改动页</span>
              {scanningChangedPages ? (
                <Loader2 size={11} className="spin-icon" />
              ) : changedPages.length > 0 ? (
                <span className="latex-changed-count">{changedPages.length}</span>
              ) : null}
            </label>
          )}
        </div>

        <div className="latex-toolbar-group">
          <div className="segmented">
            <button
              className={viewMode === 'pdf' ? 'active' : ''}
              onClick={() => setViewMode('pdf')}
              disabled={!latexAvailable}
              title="PDF 排版预览"
            >
              <FileText size={12} /> PDF
            </button>
            <button
              className={viewMode === 'split' ? 'active' : ''}
              onClick={() => setViewMode('split')}
              disabled={!latexAvailable}
              title="源码与 PDF 双栏对照"
            >
              <Columns2 size={12} /> 对照
            </button>
            <button
              className={viewMode === 'source' ? 'active' : ''}
              onClick={() => setViewMode('source')}
              title="查看 LaTeX 源码"
            >
              <Code2 size={12} /> 源码
            </button>
          </div>

          {viewMode !== 'source' && compileResult?.ok && (
            <div className="latex-toolbar-zoom">
              <button
                className="btn btn-sm btn-ghost btn-icon"
                title="缩小"
                onClick={() =>
                  setZoom((z) => {
                    const base = z === 'fit' ? renderedScaleRef.current : z;
                    return Math.max(0.4, Number((base - 0.15).toFixed(2)));
                  })
                }
              >
                <ZoomOut size={13} />
              </button>
              <button
                className={`btn btn-sm ${zoom === 'fit' ? 'btn-primary' : 'btn-ghost'}`}
                title="适应窗口宽度"
                onClick={() => setZoom('fit')}
                style={{ minWidth: 46, padding: '3px 6px' }}
              >
                {zoom === 'fit' ? (
                  <>
                    <Maximize2 size={11} /> 适宽
                  </>
                ) : (
                  `${Math.round(zoom * 100)}%`
                )}
              </button>
              <button
                className="btn btn-sm btn-ghost btn-icon"
                title="放大"
                onClick={() =>
                  setZoom((z) => {
                    const base = z === 'fit' ? renderedScaleRef.current : z;
                    return Math.min(2.5, Number((base + 0.15).toFixed(2)));
                  })
                }
              >
                <ZoomIn size={13} />
              </button>
              <button
                className={`btn btn-sm btn-icon ${panMode ? 'btn-primary' : 'btn-ghost'}`}
                title="抓手拖动查看（也可随时按住空格键或鼠标中键拖动）"
                onClick={() => {
                  setPanMode((v) => !v);
                  setSelection(null);
                  setComposing(false);
                }}
              >
                <Hand size={13} />
              </button>
            </div>
          )}

          {compileResult && (
            <button
              className={`btn btn-sm ${showLog ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => setShowLog((s) => !s)}
              title="查看编译日志与排版警告"
            >
              <Terminal size={12} />
              {errCount > 0 ? (
                <span className="pill pill-error" style={{ padding: '0 4px' }}>
                  {errCount}
                </span>
              ) : warnCount > 0 ? (
                <span className="pill pill-warn" style={{ padding: '0 4px' }}>
                  {warnCount}
                </span>
              ) : null}
            </button>
          )}

          {latexAvailable && (
            <button
              className="btn btn-sm btn-ghost btn-icon"
              onClick={() => {
                void (async () => {
                  const refChanged = onBeforeRecompile ? await onBeforeRecompile() : false;
                  if (!refChanged) {
                    await runCompile();
                  }
                })();
              }}
              disabled={compiling}
              title="同步最新提交并重新编译 LaTeX"
            >
              <RefreshCw size={12} className={compiling ? 'spin-icon' : ''} />
            </button>
          )}

          {compileResult?.ok && compileResult.pdf_url && (
            <button
              className="btn btn-sm btn-primary btn-icon"
              onClick={() => void handleDownloadPdf()}
              title="下载编译好的 PDF"
            >
              <Download size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Diagnostics / Compile Log Drawer */}
      {showLog && compileResult && (
        <div className="latex-log-drawer">
          <div className="latex-log-header">
            <strong>
              编译诊断 · 入口 <code>{compileResult.root_path}</code>
            </strong>
            <button
              className="btn btn-sm btn-ghost btn-icon"
              onClick={() => setShowLog(false)}
            >
              <X size={13} />
            </button>
          </div>
          {compileResult.errors.length > 0 && (
            <div className="latex-diag-list">
              {compileResult.errors.map((d, idx) => (
                <div key={`err-${idx}`} className="latex-diag-item is-error">
                  <AlertTriangle size={13} />
                  <span>
                    {d.file ? <code>{d.file}</code> : null}
                    {d.line ? (
                      <button
                        className="latex-line-link"
                        onClick={() => onJumpToEdit(d.line!)}
                      >
                        L{d.line}
                      </button>
                    ) : null}{' '}
                    {d.message}
                  </span>
                </div>
              ))}
            </div>
          )}
          {compileResult.warnings.length > 0 && (
            <div className="latex-diag-list">
              {compileResult.warnings.slice(0, 25).map((d, idx) => (
                <div key={`warn-${idx}`} className="latex-diag-item is-warn">
                  <AlertTriangle size={12} />
                  <span>
                    {d.file ? <code>{d.file}</code> : null}
                    {d.line ? (
                      <button
                        className="latex-line-link"
                        onClick={() => onJumpToEdit(d.line!)}
                      >
                        L{d.line}
                      </button>
                    ) : null}{' '}
                    {d.message}
                  </span>
                </div>
              ))}
            </div>
          )}
          {compileResult.errors.length === 0 && compileResult.warnings.length === 0 && (
            <div style={{ fontSize: 12, color: 'var(--add-text)', padding: '4px 0' }}>
              零错误、零警告，编译干净通过。
            </div>
          )}
          {compileResult.log && (
            <details style={{ marginTop: 6 }}>
              <summary style={{ fontSize: 11.5, color: 'var(--text-muted)', cursor: 'pointer' }}>
                展开原始 Tectonic 输出
              </summary>
              <pre className="latex-raw-log">{compileResult.log}</pre>
            </details>
          )}
        </div>
      )}

      {/* Main Content Area */}
      <div className={`latex-body ${viewMode === 'split' ? 'is-split' : ''}`}>
        {(viewMode === 'source' || viewMode === 'split') && (
          <div
            ref={sourceScrollRef}
            className="latex-source-scroll"
            onMouseUp={handleSourceMouseUp}
          >
            <div className="latex-source-paper">
              {lines.map((lineText, idx) => {
                const ln = idx + 1;
                const hasRemote = remoteAnnotatedLines.has(ln);
                const hasStaged = stagedAnnotatedLines.has(ln);
                const diffKind = diffLineKinds.get(ln);
                return (
                  <div
                    key={ln}
                    data-tex-line={ln}
                    className={`latex-source-line ${hasRemote ? 'has-annotation' : ''} ${hasStaged ? 'has-staged-annotation' : ''} ${diffKind ? `is-diff-${diffKind}` : ''}`}
                  >
                    <span
                      className="latex-source-ln"
                      onClick={() => onJumpToEdit(ln)}
                      title="点击跳转到编辑模式该行"
                    >
                      {ln}
                    </span>
                    <span className="latex-source-code">{lineText || ' '}</span>
                  </div>
                );
              })}
            </div>
            {renderPopover(true)}
          </div>
        )}

        {(viewMode === 'pdf' || viewMode === 'split') && (
          <div
            ref={pdfScrollRef}
            className={`latex-pdf-scroll ${panMode || spacePressed ? 'is-pan-mode' : ''} ${isPanning ? 'is-panning' : ''}`}
            onMouseDown={handlePdfScrollMouseDown}
          >
            {compileError && (
              <div className="pdf-status-card pdf-status-error">{compileError}</div>
            )}
            {compiling && !compileResult && (
              <div className="pdf-status-card">
                <Loader2 size={20} className="spin-icon" />
                <span>首次编译 LaTeX + BibTeX，请稍候 2–5 秒...</span>
              </div>
            )}
            {compileResult && !compileResult.ok && !compiling && (
              <div className="pdf-status-card pdf-status-error">
                LaTeX 编译未通过，请查看上方诊断日志定位报错行。
              </div>
            )}
            {compileResult?.ok && compileResult.pdf_url && (
              <PdfPreview
                pdfUrl={compileResult.pdf_url}
                conn={conn}
                zoom={zoom}
                stagedAnnotations={stagedAnnotations}
                diffHighlights={diffHighlights}
                showDiffHighlights={showDiffHighlights}
                onlyChangedPages={onlyChangedPages}
                jumpToPage={jumpToPageReq}
                jumpToHeading={focusedHeading}
                onNumPages={setNumPages}
                onCurrentPageChange={setCurrentPage}
                onChangedPagesChange={handleChangedPagesChange}
                onExitChangedOnly={handleExitChangedOnly}
                onEffectiveScaleChange={(s) => {
                  renderedScaleRef.current = s;
                }}
                onContainerRef={(el) => {
                  pdfHostRef.current = el;
                }}
                onMouseUp={handlePdfMouseUp}
              />
            )}
            {renderPopover(false)}
          </div>
        )}
      </div>
    </div>
  );
};
