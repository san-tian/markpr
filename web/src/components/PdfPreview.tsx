import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { GiteaConnection, PdfHighlightRect, PreviewHighlight, StagedAnnotation } from '../types';
import {
  findPdfDiffHighlights,
  findTextLayerFallbackRects,
  parseQuotePage,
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
  stagedAnnotations,
  diffHighlights,
}) => {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [isNearViewport, setIsNearViewport] = useState(pageNumber <= 3);
  const [textLayerNonce, setTextLayerNonce] = useState(0);
  const [dims, setDims] = useState<{ width: number; height: number }>({
    width: Math.max(1, Math.round(defaultSize.width * scale)),
    height: Math.max(1, Math.round(defaultSize.height * scale)),
  });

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
        Page {pageNumber} / {totalPages}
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
                className={`pdf-diff-rect is-${h.kind}`}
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
  jumpToPage?: number | null;
  jumpToHeading?: { text: string; nonce: number } | null;
  onNumPages?: (n: number) => void;
  onCurrentPageChange?: (p: number) => void;
  onEffectiveScaleChange?: (scale: number) => void;
  onContainerRef?: (el: HTMLDivElement | null) => void;
  onMouseUp?: () => void;
}

export const PdfPreview: React.FC<Props> = ({
  pdfUrl,
  conn,
  zoom,
  stagedAnnotations,
  diffHighlights,
  jumpToPage,
  jumpToHeading,
  onNumPages,
  onCurrentPageChange,
  onEffectiveScaleChange,
  onContainerRef,
  onMouseUp,
}) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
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
    if (!pdfUrl) {
      setDoc(null);
      setNumPages(0);
      return;
    }
    let cancelled = false;
    let loadingTaskRef: { destroy: () => Promise<void> } | null = null;
    setLoading(true);
    setError(null);

    (async () => {
      try {
        const headers: Record<string, string> = {};
        if (conn.url) headers['X-Gitea-Url'] = conn.url;
        if (conn.token) headers['X-Gitea-Token'] = conn.token;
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

  // Scroll to requested page number
  useEffect(() => {
    if (!jumpToPage || !hostRef.current) return;
    const pageEl = hostRef.current.querySelector<HTMLElement>(
      `[data-pdf-page="${jumpToPage}"]`,
    );
    if (pageEl) {
      pageEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [jumpToPage]);

  // Jump to page containing a clicked Outline section heading
  useEffect(() => {
    if (!jumpToHeading || !doc || !hostRef.current) return;
    const needle = jumpToHeading.text.toLowerCase().replace(/\s+/g, ' ').trim();
    if (!needle) return;
    let cancelled = false;

    (async () => {
      for (let p = 1; p <= doc.numPages; p += 1) {
        if (cancelled) return;
        const page = await doc.getPage(p);
        const tc = await page.getTextContent();
        const joined = tc.items
          .map((it) => ('str' in it ? it.str : ''))
          .join(' ')
          .toLowerCase()
          .replace(/\s+/g, ' ');
        if (joined.includes(needle)) {
          const pageEl = hostRef.current?.querySelector<HTMLElement>(
            `[data-pdf-page="${p}"]`,
          );
          if (pageEl) {
            pageEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
            onCurrentPageChange?.(p);
          }
          return;
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [jumpToHeading, doc, onCurrentPageChange]);

  // Track visible page while scrolling
  useEffect(() => {
    const el = hostRef.current;
    if (!el || !onCurrentPageChange || numPages === 0) return;
    const blocks = Array.from(el.querySelectorAll<HTMLElement>('[data-pdf-page]'));
    if (blocks.length === 0) return;
    const obs = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio);
        if (visible[0]) {
          const p = Number(visible[0].target.getAttribute('data-pdf-page') || 1);
          if (p > 0) onCurrentPageChange(p);
        }
      },
      { threshold: [0.15, 0.4, 0.7] },
    );
    blocks.forEach((b) => obs.observe(b));
    return () => obs.disconnect();
  }, [numPages, onCurrentPageChange]);

  const effectiveScale =
    zoom === 'fit'
      ? Math.max(0.35, Math.min(2.2, availableWidth / Math.max(baseSize.width, 300)))
      : zoom;

  useEffect(() => {
    onEffectiveScaleChange?.(effectiveScale);
  }, [effectiveScale, onEffectiveScaleChange]);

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
      {doc &&
        !error &&
        Array.from({ length: numPages }, (_, i) => i + 1).map((pageNum) => (
          <PdfPageView
            key={`${pdfUrl}-${pageNum}`}
            doc={doc}
            pageNumber={pageNum}
            totalPages={numPages}
            scale={effectiveScale}
            dpr={dpr}
            defaultSize={baseSize}
            stagedAnnotations={stagedAnnotations}
            diffHighlights={diffHighlights}
          />
        ))}
    </div>
  );
};
