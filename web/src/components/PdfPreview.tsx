import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { buildAuthHeaders } from '../api';
import type { GiteaConnection, PdfHighlightRect, PreviewHighlight, StagedAnnotation } from '../types';
import {
  findPdfDiffHighlights,
  findTextLayerFallbackRects,
  pageTextMatchesHighlights,
  parseQuotePage,
  type PdfPageTextItem,
} from '../utils/highlights';

let pdfjsPromise: Promise<typeof import('pdfjs-dist')> | null = null;

async function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist').then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
      return mod;
    });
  }
  return pdfjsPromise;
}

interface PdfPageProps {
  doc: PDFDocumentProxy;
  pageNumber: number;
  totalPages: number;
  scale: number;
  dpr: number;
  defaultSize: { width: number; height: number };
  initiallyVisible?: boolean;
  hasChanges?: boolean;
  hasFigureChanges?: boolean;
  changedOrder?: { index: number; total: number };
  stagedAnnotations?: StagedAnnotation[];
  diffHighlights?: PreviewHighlight[];
}

const MAX_CANVAS_DIM = 4096;

const PdfPageView: React.FC<PdfPageProps> = ({
  doc,
  pageNumber,
  totalPages,
  scale,
  dpr,
  defaultSize,
  initiallyVisible,
  hasChanges,
  hasFigureChanges,
  changedOrder,
  stagedAnnotations,
  diffHighlights,
}) => {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [isNearViewport, setIsNearViewport] = useState(
    initiallyVisible !== undefined ? initiallyVisible : pageNumber <= 3,
  );
  const [textLayerNonce, setTextLayerNonce] = useState(0);
  const [dims, setDims] = useState<{ width: number; height: number }>({
    width: Math.max(1, Math.round(defaultSize.width * scale)),
    height: Math.max(1, Math.round(defaultSize.height * scale)),
  });

  useEffect(() => {
    if (initiallyVisible) {
      setIsNearViewport(true);
    }
  }, [initiallyVisible]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (entry) {
          setIsNearViewport(entry.isIntersecting);
        }
      },
      { rootMargin: '1400px 0px' },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    setDims({
      width: Math.max(1, Math.round(defaultSize.width * scale)),
      height: Math.max(1, Math.round(defaultSize.height * scale)),
    });
  }, [defaultSize.width, defaultSize.height, scale]);

  useEffect(() => {
    if (!isNearViewport) {
      // Release off-screen HiDPI bitmap memory while preserving wrapper dimensions
      const canvas = canvasRef.current;
      if (canvas && (canvas.width > 0 || canvas.height > 0)) {
        canvas.width = 0;
        canvas.height = 0;
      }
      if (textLayerRef.current && textLayerRef.current.childElementCount > 0) {
        textLayerRef.current.innerHTML = '';
      }
      return;
    }
    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null;
    let textLayerInstance: { cancel: () => void } | null = null;
    let pageRef: PDFPageProxy | null = null;

    (async () => {
      try {
        const pdfjs = await loadPdfJs();
        const page = await doc.getPage(pageNumber);
        if (cancelled) return;
        pageRef = page;

        const viewport = page.getViewport({ scale });
        const cssWidth = Math.max(1, Math.round(viewport.width));
        const cssHeight = Math.max(1, Math.round(viewport.height));
        setDims({ width: cssWidth, height: cssHeight });

        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) return;

        // Supersample at >= 2.5x even on 1x monitors (up to 3.0x on Retina) and
        // pass the official pdf.js `transform` matrix so glyph caches and embedded
        // figures render at full backing resolution without subpixel blur.
        const targetScale = Math.min(Math.max(dpr * 1.5, 2.5), 3.0);
        const maxScale = Math.min(MAX_CANVAS_DIM / cssWidth, MAX_CANVAS_DIM / cssHeight);
        const outputScale = Math.max(1, Math.min(targetScale, maxScale));

        const pixelWidth = Math.max(1, Math.round(cssWidth * outputScale));
        const pixelHeight = Math.max(1, Math.round(cssHeight * outputScale));
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
        canvas.style.width = `${cssWidth}px`;
        canvas.style.height = `${cssHeight}px`;

        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';

        const scaleX = pixelWidth / viewport.width;
        const scaleY = pixelHeight / viewport.height;
        const transform =
          scaleX !== 1 || scaleY !== 1 ? [scaleX, 0, 0, scaleY, 0, 0] : undefined;

        renderTask = page.render({ canvasContext: ctx, viewport, canvas, transform });
        await renderTask.promise;
        if (cancelled) return;

        const textHost = textLayerRef.current;
        if (textHost) {
          textHost.innerHTML = '';
          textHost.style.width = `${cssWidth}px`;
          textHost.style.height = `${cssHeight}px`;
          textHost.style.setProperty('--total-scale-factor', String(viewport.scale));
          const textContent = await page.getTextContent();
          if (cancelled) return;
          const tl = new pdfjs.TextLayer({
            textContentSource: textContent,
            container: textHost,
            viewport,
          });
          textLayerInstance = tl;
          await tl.render();
          if (!cancelled) setTextLayerNonce((n) => n + 1);
        }
      } catch {
        // Ignore cancellation errors on fast zoom/doc switch
      }
    })();

    return () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch {
        // ignore
      }
      try {
        textLayerInstance?.cancel();
      } catch {
        // ignore
      }
      if (pageRef) {
        try {
          pageRef.cleanup();
        } catch {
          // ignore
        }
      }
    };
  }, [doc, pageNumber, scale, dpr, isNearViewport]);

  const pageHighlights = useMemo(() => {
    if (!stagedAnnotations || stagedAnnotations.length === 0) return [];
    const results: Array<{ id: string; rect: PdfHighlightRect }> = [];
    const textHost = textLayerRef.current;
    const wrapEl = wrapRef.current;
    const wrapRect =
      textLayerNonce > 0 && textHost && wrapEl ? wrapEl.getBoundingClientRect() : null;

    for (const item of stagedAnnotations) {
      if (item.pdfHighlights && item.pdfHighlights.length > 0) {
        for (const r of item.pdfHighlights) {
          if (r.page === pageNumber) {
            results.push({ id: item.id, rect: r });
          }
        }
      } else if (textHost && wrapRect && wrapRect.width > 0) {
        const quotedPage = parseQuotePage(item.quote);
        if (quotedPage === null || quotedPage === pageNumber) {
          const fallback = findTextLayerFallbackRects(textHost, wrapRect, pageNumber, item.quote);
          for (const r of fallback) {
            results.push({ id: item.id, rect: r });
          }
        }
      }
    }
    return results;
  }, [stagedAnnotations, pageNumber, textLayerNonce]);

  const diffPageHighlights = useMemo(() => {
    if (!diffHighlights || diffHighlights.length === 0 || textLayerNonce === 0) return [];
    const textHost = textLayerRef.current;
    const wrapEl = wrapRef.current;
    if (!textHost || !wrapEl) return [];
    const wrapRect = wrapEl.getBoundingClientRect();
    if (wrapRect.width <= 0 || wrapRect.height <= 0) return [];
    return findPdfDiffHighlights(textHost, wrapRect, pageNumber, diffHighlights);
  }, [diffHighlights, pageNumber, textLayerNonce]);

  return (
    <div className="pdf-page-block" data-pdf-page={pageNumber}>
      <div className="pdf-page-label">
        <span>
          Page {pageNumber} / {totalPages}
        </span>
        {changedOrder ? (
          <span className="pdf-page-changed-badge">
            改动页 {changedOrder.index}/{changedOrder.total}
          </span>
        ) : hasChanges ? (
          <span className="pdf-page-changed-badge">有改动</span>
        ) : null}
        {hasFigureChanges && (
          <span className="pdf-page-figure-badge" title="此页包含在当前 PR 中更新的图表">
            含改图
          </span>
        )}
      </div>
      <div
        ref={wrapRef}
        className="pdf-page-canvas-wrap"
        style={{ width: dims.width, height: dims.height }}
      >
        <canvas
          ref={canvasRef}
          className="pdf-page-canvas"
          style={{ width: dims.width, height: dims.height }}
        />
        {diffPageHighlights.length > 0 && (
          <div className="pdf-diff-layer" aria-hidden="true">
            {diffPageHighlights.map((h, idx) => (
              <div
                key={`diff-${h.id}-${idx}`}
                className={`pdf-diff-rect is-${h.kind}${h.isFigure ? ' is-figure' : ''}`}
                data-diff-hl-id={h.id}
                data-diff-line={h.lineStart}
                data-diff-line-end={h.lineEnd}
                style={{
                  left: `${h.rect.left * 100}%`,
                  top: `${h.rect.top * 100}%`,
                  width: `${h.rect.width * 100}%`,
                  height: `${h.rect.height * 100}%`,
                }}
              />
            ))}
          </div>
        )}
        {pageHighlights.length > 0 && (
          <div className="pdf-staged-layer" aria-hidden="true">
            {pageHighlights.map((h, idx) => (
              <div
                key={`${h.id}-${idx}`}
                className="pdf-staged-rect"
                data-staged-id={h.id}
                style={{
                  left: `${h.rect.left * 100}%`,
                  top: `${h.rect.top * 100}%`,
                  width: `${h.rect.width * 100}%`,
                  height: `${h.rect.height * 100}%`,
                }}
              />
            ))}
          </div>
        )}
        <div ref={textLayerRef} className="textLayer" />
      </div>
    </div>
  );
};

interface Props {
  pdfUrl: string | null;
  conn: GiteaConnection;
  zoom: number | 'fit';
  stagedAnnotations?: StagedAnnotation[];
  diffHighlights?: PreviewHighlight[];
  showDiffHighlights?: boolean;
  onlyChangedPages?: boolean;
  jumpToPage?: number | { page: number; nonce: number } | null;
  jumpToHeading?: { text: string; nonce: number } | null;
  onNumPages?: (n: number) => void;
  onCurrentPageChange?: (p: number) => void;
  onEffectiveScaleChange?: (scale: number) => void;
  onChangedPagesChange?: (pages: number[], scanning: boolean, figurePages?: number[]) => void;
  onExitChangedOnly?: () => void;
  onContainerRef?: (el: HTMLDivElement | null) => void;
  onMouseUp?: () => void;
}

export const PdfPreview: React.FC<Props> = ({
  pdfUrl,
  conn,
  zoom,
  stagedAnnotations,
  diffHighlights,
  showDiffHighlights = true,
  onlyChangedPages = false,
  jumpToPage,
  jumpToHeading,
  onNumPages,
  onCurrentPageChange,
  onEffectiveScaleChange,
  onChangedPagesChange,
  onExitChangedOnly,
  onContainerRef,
  onMouseUp,
}) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const pageTextCacheRef = useRef<
    Map<number, { items: PdfPageTextItem[]; width: number; height: number }>
  >(new Map());
  const lastVisiblePageRef = useRef<number>(1);
  const pendingScrollPageRef = useRef<number | null>(null);
  const onChangedPagesChangeRef = useRef(onChangedPagesChange);
  onChangedPagesChangeRef.current = onChangedPagesChange;
  const onExitChangedOnlyRef = useRef(onExitChangedOnly);
  onExitChangedOnlyRef.current = onExitChangedOnly;

  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [changedPages, setChangedPages] = useState<number[]>([]);
  const [figureChangedPages, setFigureChangedPages] = useState<number[]>([]);
  const [scanningChangedPages, setScanningChangedPages] = useState(false);
  const [baseSize, setBaseSize] = useState<{ width: number; height: number }>({
    width: 612,
    height: 792,
  });
  const [availableWidth, setAvailableWidth] = useState(640);
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onContainerRef?.(hostRef.current);
  }, [onContainerRef]);

  // Track devicePixelRatio changes (monitor switch / browser zoom)
  useEffect(() => {
    const syncDpr = () => setDpr(window.devicePixelRatio || 1);
    window.addEventListener('resize', syncDpr);
    const mq = window.matchMedia?.(`(resolution: ${dpr}dppx)`);
    mq?.addEventListener?.('change', syncDpr);
    return () => {
      window.removeEventListener('resize', syncDpr);
      mq?.removeEventListener?.('change', syncDpr);
    };
  }, [dpr]);

  // Measure scroll viewport inner width (not hostRef, which expands to max-content when zoomed)
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const viewport = el.parentElement ?? el;
    const update = () => {
      const vcs = window.getComputedStyle(viewport);
      const hcs = window.getComputedStyle(el);
      const padX =
        (parseFloat(vcs.paddingLeft) || 0) +
        (parseFloat(vcs.paddingRight) || 0) +
        (parseFloat(hcs.paddingLeft) || 0) +
        (parseFloat(hcs.paddingRight) || 0);
      const inner = Math.floor(viewport.clientWidth - padX - 8);
      if (inner > 120) {
        setAvailableWidth((prev) => (Math.abs(prev - inner) >= 2 ? inner : prev));
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(viewport);
    return () => ro.disconnect();
  }, []);

  // Load PDF document whenever pdfUrl changes
  useEffect(() => {
    pageTextCacheRef.current.clear();
    if (!pdfUrl) {
      setDoc(null);
      setNumPages(0);
      setChangedPages([]);
      setFigureChangedPages([]);
      setScanningChangedPages(false);
      return;
    }
    let cancelled = false;
    let loadingTaskRef: { destroy: () => Promise<void> } | null = null;
    setLoading(true);
    setError(null);

    (async () => {
      try {
        const headers = buildAuthHeaders(conn);
        const res = await fetch(pdfUrl, { headers });
        if (!res.ok) {
          throw new Error(`加载 PDF 失败 (HTTP ${res.status})`);
        }
        const buf = await res.arrayBuffer();
        if (cancelled) return;

        const pdfjs = await loadPdfJs();
        const loadingTask = pdfjs.getDocument({ data: new Uint8Array(buf) });
        loadingTaskRef = loadingTask;
        const pdfDoc = await loadingTask.promise;
        if (cancelled) {
          await loadingTask.destroy();
          return;
        }
        const page1 = await pdfDoc.getPage(1);
        const vp = page1.getViewport({ scale: 1 });
        if (cancelled) return;

        setBaseSize({ width: vp.width, height: vp.height });
        setNumPages(pdfDoc.numPages);
        setDoc(pdfDoc);
        onNumPages?.(pdfDoc.numPages);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'PDF 渲染失败');
          setDoc(null);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      if (loadingTaskRef) {
        void loadingTaskRef.destroy();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfUrl, conn.url, conn.token]);

  // Scan all PDF pages' text content once to identify pages containing PR diff highlights
  useEffect(() => {
    if (!doc || !diffHighlights || diffHighlights.length === 0) {
      setChangedPages([]);
      setFigureChangedPages([]);
      setScanningChangedPages(false);
      onChangedPagesChangeRef.current?.([], false, []);
      return;
    }
    let cancelled = false;
    setScanningChangedPages(true);
    onChangedPagesChangeRef.current?.([], true, []);
    const figureOnlyHighlights = diffHighlights.filter((h) => h.is_figure);

    (async () => {
      const matched: number[] = [];
      const figMatched: number[] = [];
      for (let p = 1; p <= doc.numPages; p += 1) {
        if (cancelled) return;
        let cached = pageTextCacheRef.current.get(p);
        if (!cached) {
          const page = await doc.getPage(p);
          if (cancelled) return;
          const vp = page.getViewport({ scale: 1 });
          const tc = await page.getTextContent();
          if (cancelled) return;
          const items: PdfPageTextItem[] = [];
          for (const it of tc.items) {
            if (!('str' in it) || !it.str) continue;
            let cssLeft: number | undefined;
            let cssBottom: number | undefined;
            if (Array.isArray(it.transform) && it.transform.length >= 6) {
              const pt = vp.convertToViewportPoint(it.transform[4], it.transform[5]);
              if (typeof pt?.[0] === 'number' && Number.isFinite(pt[0])) {
                cssLeft = pt[0];
              }
              if (typeof pt?.[1] === 'number' && Number.isFinite(pt[1])) {
                cssBottom = pt[1];
              }
            }
            items.push({ str: it.str, cssLeft, cssBottom });
          }
          cached = { items, width: vp.width, height: vp.height };
          pageTextCacheRef.current.set(p, cached);
        }
        if (pageTextMatchesHighlights(cached.items, cached.height, diffHighlights, cached.width)) {
          matched.push(p);
        }
        if (
          figureOnlyHighlights.length > 0 &&
          pageTextMatchesHighlights(
            cached.items,
            cached.height,
            figureOnlyHighlights,
            cached.width,
          )
        ) {
          figMatched.push(p);
        }
      }
      if (!cancelled) {
        setChangedPages(matched);
        setFigureChangedPages(figMatched);
        setScanningChangedPages(false);
        onChangedPagesChangeRef.current?.(matched, false, figMatched);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [doc, diffHighlights]);

  const changedPageSet = useMemo(() => new Set(changedPages), [changedPages]);
  const figureChangedPageSet = useMemo(
    () => new Set(figureChangedPages),
    [figureChangedPages],
  );
  const filteringChangedOnly =
    Boolean(onlyChangedPages) && Boolean(diffHighlights && diffHighlights.length > 0);

  const visiblePages = useMemo(() => {
    if (!doc || numPages === 0) return [];
    if (filteringChangedOnly) {
      return scanningChangedPages ? [] : changedPages;
    }
    return Array.from({ length: numPages }, (_, i) => i + 1);
  }, [doc, numPages, filteringChangedOnly, scanningChangedPages, changedPages]);

  const visiblePagesKey = visiblePages.join(',');
  const prevFilteringRef = useRef(filteringChangedOnly);

  // Smoothly align scroll position when toggling "only changed pages" or fulfilling pending jumps
  useEffect(() => {
    const prevFiltering = prevFilteringRef.current;
    prevFilteringRef.current = filteringChangedOnly;

    if (!hostRef.current) return;

    if (pendingScrollPageRef.current !== null) {
      const target = pendingScrollPageRef.current;
      const el = hostRef.current.querySelector<HTMLElement>(`[data-pdf-page="${target}"]`);
      if (el) {
        pendingScrollPageRef.current = null;
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        lastVisiblePageRef.current = target;
        onCurrentPageChange?.(target);
        return;
      }
    }

    if (filteringChangedOnly && !prevFiltering) {
      const scroller = hostRef.current.parentElement;
      if (scroller) scroller.scrollTop = 0;
      if (visiblePages.length > 0) {
        lastVisiblePageRef.current = visiblePages[0];
        onCurrentPageChange?.(visiblePages[0]);
      }
    } else if (!filteringChangedOnly && prevFiltering && visiblePages.length > 0) {
      const keepPage = lastVisiblePageRef.current;
      const el = hostRef.current.querySelector<HTMLElement>(`[data-pdf-page="${keepPage}"]`);
      el?.scrollIntoView({ behavior: 'auto', block: 'start' });
    } else if (
      filteringChangedOnly &&
      visiblePages.length > 0 &&
      !visiblePages.includes(lastVisiblePageRef.current)
    ) {
      const scroller = hostRef.current.parentElement;
      if (scroller) scroller.scrollTop = 0;
      lastVisiblePageRef.current = visiblePages[0];
      onCurrentPageChange?.(visiblePages[0]);
    }
  }, [filteringChangedOnly, visiblePagesKey, visiblePages, onCurrentPageChange]);

  // Scroll to requested page number
  useEffect(() => {
    const targetPage =
      typeof jumpToPage === 'number'
        ? jumpToPage
        : jumpToPage && typeof jumpToPage === 'object'
          ? jumpToPage.page
          : null;
    if (!targetPage || !hostRef.current) return;
    if (filteringChangedOnly && !changedPageSet.has(targetPage)) {
      pendingScrollPageRef.current = targetPage;
      onExitChangedOnlyRef.current?.();
      return;
    }
    const pageEl = hostRef.current.querySelector<HTMLElement>(
      `[data-pdf-page="${targetPage}"]`,
    );
    if (pageEl) {
      pageEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      lastVisiblePageRef.current = targetPage;
      onCurrentPageChange?.(targetPage);
    }
  }, [jumpToPage, filteringChangedOnly, changedPageSet, onCurrentPageChange]);

  // Jump to page containing a clicked Outline section heading
  useEffect(() => {
    if (!jumpToHeading || !doc || !hostRef.current) return;
    const needle = jumpToHeading.text.toLowerCase().replace(/\s+/g, ' ').trim();
    if (!needle) return;
    let cancelled = false;

    (async () => {
      for (let p = 1; p <= doc.numPages; p += 1) {
        if (cancelled) return;
        const cached = pageTextCacheRef.current.get(p);
        let joined: string;
        if (cached) {
          joined = cached.items
            .map((it) => it.str)
            .join(' ')
            .toLowerCase()
            .replace(/\s+/g, ' ');
        } else {
          const page = await doc.getPage(p);
          const tc = await page.getTextContent();
          joined = tc.items
            .map((it) => ('str' in it ? it.str : ''))
            .join(' ')
            .toLowerCase()
            .replace(/\s+/g, ' ');
        }
        if (joined.includes(needle)) {
          if (filteringChangedOnly && !changedPageSet.has(p)) {
            pendingScrollPageRef.current = p;
            onExitChangedOnlyRef.current?.();
            return;
          }
          const pageEl = hostRef.current?.querySelector<HTMLElement>(
            `[data-pdf-page="${p}"]`,
          );
          if (pageEl) {
            pageEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
            lastVisiblePageRef.current = p;
            onCurrentPageChange?.(p);
          }
          return;
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [jumpToHeading, doc, filteringChangedOnly, changedPageSet, onCurrentPageChange]);

  // Track visible page while scrolling
  useEffect(() => {
    const el = hostRef.current;
    if (!el || !onCurrentPageChange || visiblePages.length === 0) return;
    const blocks = Array.from(el.querySelectorAll<HTMLElement>('[data-pdf-page]'));
    if (blocks.length === 0) return;
    const obs = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio);
        if (visible[0]) {
          const p = Number(visible[0].target.getAttribute('data-pdf-page') || 1);
          if (p > 0) {
            lastVisiblePageRef.current = p;
            onCurrentPageChange(p);
          }
        }
      },
      { threshold: [0.15, 0.4, 0.7] },
    );
    blocks.forEach((b) => obs.observe(b));
    return () => obs.disconnect();
  }, [visiblePagesKey, visiblePages.length, onCurrentPageChange]);

  const effectiveScale =
    zoom === 'fit'
      ? Math.max(0.35, Math.min(2.2, availableWidth / Math.max(baseSize.width, 300)))
      : zoom;

  useEffect(() => {
    onEffectiveScaleChange?.(effectiveScale);
  }, [effectiveScale, onEffectiveScaleChange]);

  const activeDiffHighlights = showDiffHighlights ? diffHighlights : undefined;

  return (
    <div ref={hostRef} className="pdf-pages-host" onMouseUp={onMouseUp}>
      {loading && (
        <div className="pdf-status-card">
          <Loader2 size={18} className="spin-icon" />
          <span>正在渲染 PDF 页面...</span>
        </div>
      )}
      {error && !loading && (
        <div className="pdf-status-card pdf-status-error">{error}</div>
      )}
      {doc && !error && filteringChangedOnly && scanningChangedPages && (
        <div className="pdf-status-card">
          <Loader2 size={16} className="spin-icon" />
          <span>正在扫描包含 PR 改动的页面...</span>
        </div>
      )}
      {doc && !error && filteringChangedOnly && !scanningChangedPages && visiblePages.length === 0 && (
        <div className="pdf-status-card pdf-changed-empty">
          <span>未在 PDF 正文中匹配到改动页（可能仅包含删除、注释或源码格式调整）</span>
          {onExitChangedOnly && (
            <button className="btn btn-sm btn-primary" onClick={onExitChangedOnly}>
              显示全部 {numPages} 页
            </button>
          )}
        </div>
      )}
      {doc &&
        !error &&
        visiblePages.map((pageNum, idx) => (
          <PdfPageView
            key={`${pdfUrl}-${pageNum}`}
            doc={doc}
            pageNumber={pageNum}
            totalPages={numPages}
            scale={effectiveScale}
            dpr={dpr}
            defaultSize={baseSize}
            initiallyVisible={idx < 3}
            hasChanges={changedPageSet.has(pageNum)}
            hasFigureChanges={figureChangedPageSet.has(pageNum)}
            changedOrder={
              filteringChangedOnly
                ? { index: idx + 1, total: visiblePages.length }
                : undefined
            }
            stagedAnnotations={stagedAnnotations}
            diffHighlights={activeDiffHighlights}
          />
        ))}
    </div>
  );
};
