import type { PdfHighlightRect, StagedAnnotation } from '../types';

/**
 * Strip optional `[P.3] ` prefix from PDF quotes and collapse whitespace.
 */
export function cleanQuoteText(quote: string): string {
  return quote.replace(/^\[P\.\d+\]\s*/i, '').replace(/\s+/g, ' ').trim();
}

/**
 * Extract page number from `[P.3] ...` quote prefix if present.
 */
export function parseQuotePage(quote: string): number | null {
  const m = quote.match(/^\[P\.(\d+)\]/i);
  return m ? Number(m[1]) : null;
}

/**
 * Merge adjacent horizontal highlight rects on the same page and visual line
 * so multi-span selections appear as smooth, continuous highlighter strokes.
 */
export function mergeNormalizedPdfRects(rects: PdfHighlightRect[]): PdfHighlightRect[] {
  if (rects.length <= 1) return rects;
  const sorted = [...rects].sort((a, b) => {
    if (a.page !== b.page) return a.page - b.page;
    if (Math.abs(a.top - b.top) > Math.max(a.height, b.height) * 0.45) {
      return a.top - b.top;
    }
    return a.left - b.left;
  });

  const merged: PdfHighlightRect[] = [];
  for (const r of sorted) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.page === r.page &&
      Math.abs(prev.top - r.top) <= Math.max(prev.height, r.height) * 0.45 &&
      r.left <= prev.left + prev.width + 0.012
    ) {
      const right = Math.max(prev.left + prev.width, r.left + r.width);
      const bottom = Math.max(prev.top + prev.height, r.top + r.height);
      prev.left = Math.min(prev.left, r.left);
      prev.top = Math.min(prev.top, r.top);
      prev.width = right - prev.left;
      prev.height = bottom - prev.top;
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

interface IndexedChar {
  node: Text;
  offset: number;
}

/**
 * Collect visible text nodes within `root` (skipping KaTeX/SVG/script/style/mark),
 * building a whitespace-normalized lowercase string plus character-to-(Text, offset) map.
 */
function indexTextNodes(root: HTMLElement): { norm: string; map: IndexedChar[] } {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest('script, style, svg, .katex, .mermaid-block, mark.staged-inline-mark')) {
        return NodeFilter.FILTER_REJECT;
      }
      if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let norm = '';
  const map: IndexedChar[] = [];
  let lastWasSpace = true;

  let cur: Node | null;
  while ((cur = walker.nextNode())) {
    const textNode = cur as Text;
    const raw = textNode.nodeValue || '';
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (/\s/.test(ch)) {
        if (!lastWasSpace) {
          norm += ' ';
          map.push({ node: textNode, offset: i });
          lastWasSpace = true;
        }
      } else {
        norm += ch.toLowerCase();
        map.push({ node: textNode, offset: i });
        lastWasSpace = false;
      }
    }
    // Insert a virtual space boundary between sibling spans if needed (e.g. pdf.js textLayer spans)
    if (!lastWasSpace && root.classList.contains('textLayer')) {
      norm += ' ';
      map.push({ node: textNode, offset: Math.max(0, raw.length - 1) });
      lastWasSpace = true;
    }
  }
  return { norm: norm.trimEnd(), map };
}

/**
 * Fallback highlighter for PDF pages when a staged annotation has no stored `pdfHighlights`
 * (e.g., created from LaTeX source or saved prior to normalized rect persistence).
 */
export function findTextLayerFallbackRects(
  textLayer: HTMLElement,
  wrapRect: DOMRect,
  pageNumber: number,
  quote: string,
): PdfHighlightRect[] {
  if (wrapRect.width <= 0 || wrapRect.height <= 0) return [];
  const needle = cleanQuoteText(quote).toLowerCase();
  if (needle.length < 3) return [];

  const { norm, map } = indexTextNodes(textLayer);
  if (!norm) return [];

  // Try full quote, or first 60 chars if truncated/wrapped across column
  let idx = norm.indexOf(needle);
  let matchLen = needle.length;
  if (idx < 0 && needle.length > 48) {
    const shortNeedle = needle.slice(0, 48).trim();
    idx = norm.indexOf(shortNeedle);
    matchLen = shortNeedle.length;
  }
  if (idx < 0) return [];

  const startEntry = map[idx];
  const endEntry = map[Math.min(map.length - 1, idx + matchLen - 1)];
  if (!startEntry || !endEntry) return [];

  try {
    const range = document.createRange();
    range.setStart(startEntry.node, startEntry.offset);
    range.setEnd(
      endEntry.node,
      Math.min(endEntry.node.nodeValue?.length ?? 0, endEntry.offset + 1),
    );
    const clientRects = Array.from(range.getClientRects()).filter(
      (r) => r.width > 0.5 && r.height > 0.5,
    );
    const normalized: PdfHighlightRect[] = clientRects.map((r) => ({
      page: pageNumber,
      left: Math.max(0, (r.left - wrapRect.left) / wrapRect.width),
      top: Math.max(0, (r.top - wrapRect.top) / wrapRect.height),
      width: Math.min(1, r.width / wrapRect.width),
      height: Math.min(1, r.height / wrapRect.height),
    }));
    return mergeNormalizedPdfRects(normalized);
  } catch {
    return [];
  }
}

/**
 * Unwrap all `<mark class="staged-inline-mark">` inside `container` cleanly.
 */
export function clearInlineStagedMarks(container: HTMLElement): void {
  const marks = Array.from(container.querySelectorAll('mark.staged-inline-mark'));
  const touchedParents = new Set<Node>();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    touchedParents.add(parent);
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
  }
  touchedParents.forEach((p) => {
    if (p instanceof HTMLElement) p.normalize();
  });
}

/**
 * Highlight exact quoted passages for staged annotations inside rendered Markdown blocks.
 */
export function applyInlineStagedMarks(
  container: HTMLElement,
  stagedAnnotations: StagedAnnotation[],
): void {
  clearInlineStagedMarks(container);
  if (stagedAnnotations.length === 0) return;

  const blocks = Array.from(container.querySelectorAll<HTMLElement>('[data-line-start]'));

  stagedAnnotations.forEach((item, idx) => {
    const needle = cleanQuoteText(item.quote).toLowerCase();
    if (needle.length < 2) return;

    const candidateBlocks = blocks.filter((b) => {
      const ls = Number(b.getAttribute('data-line-start') || 0);
      const le = Number(b.getAttribute('data-line-end') || ls);
      return item.lineStart <= le && item.lineEnd >= ls;
    });

    const searchRoots = candidateBlocks.length > 0 ? candidateBlocks : [container];
    for (const root of searchRoots) {
      const { norm, map } = indexTextNodes(root);
      if (!norm) continue;

      let pos = norm.indexOf(needle);
      let len = needle.length;
      if (pos < 0 && needle.length > 48) {
        const prefix = needle.slice(0, 48).trim();
        pos = norm.indexOf(prefix);
        len = prefix.length;
      }
      if (pos < 0) continue;

      // Group matched characters by Text node and wrap each slice in a <mark>
      const slices = new Map<Text, { start: number; end: number }>();
      const last = Math.min(map.length - 1, pos + len - 1);
      for (let i = pos; i <= last; i += 1) {
        const entry = map[i];
        const prev = slices.get(entry.node);
        if (!prev) {
          slices.set(entry.node, { start: entry.offset, end: entry.offset + 1 });
        } else {
          prev.start = Math.min(prev.start, entry.offset);
          prev.end = Math.max(prev.end, entry.offset + 1);
        }
      }

      const tooltip = `暂存批注 #${idx + 1}：${item.body}`;
      slices.forEach(({ start, end }, textNode) => {
        if (!textNode.parentNode || !textNode.nodeValue) return;
        const clampedStart = Math.max(0, Math.min(start, textNode.nodeValue.length));
        const clampedEnd = Math.max(clampedStart, Math.min(end, textNode.nodeValue.length));
        if (clampedEnd <= clampedStart) return;

        let targetNode = textNode;
        if (clampedStart > 0) {
          targetNode = targetNode.splitText(clampedStart);
        }
        const sliceLen = clampedEnd - clampedStart;
        if (sliceLen < (targetNode.nodeValue?.length ?? 0)) {
          targetNode.splitText(sliceLen);
        }
        const mark = document.createElement('mark');
        mark.className = 'staged-inline-mark';
        mark.setAttribute('data-staged-id', item.id);
        mark.title = tooltip;
        targetNode.parentNode?.insertBefore(mark, targetNode);
        mark.appendChild(targetNode);
      });
      break;
    }
  });
}
