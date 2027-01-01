import type { PdfHighlightRect, PreviewHighlight, StagedAnnotation } from '../types';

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

// ── PR Preview Diff Highlights (PDF TextLayer & Markdown DOM) ─────────────

const PDF_LIGATURES: Record<string, string> = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'ft',
  '\uFB06': 'st',
};

const ALNUM_RE = /[\p{L}\p{N}]/u;

/**
 * Expand PDF ligatures and keep only lowercase Unicode letters & digits.
 * This naturally ignores soft line-wrap hyphens, whitespace, and punctuation differences
 * between LaTeX/Markdown source and compiled PDF `.textLayer`.
 */
export function normalizeAlnumString(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const expanded = PDF_LIGATURES[ch] ?? ch;
    for (let j = 0; j < expanded.length; j += 1) {
      const c = expanded[j];
      if (ALNUM_RE.test(c)) {
        out += c.toLowerCase();
      }
    }
  }
  return out;
}

interface AlnumCharEntry {
  node: Text;
  nodeIndex: number;
  startOffset: number;
  endOffset: number;
}

interface AlnumIndex {
  norm: string;
  map: AlnumCharEntry[];
  nodes: Text[];
}

/**
 * Identify indices of margin line-number tokens (e.g. `001`..`999` emitted by `lineno.sty`
 * in ACL / NeurIPS / ICML / CVPR review templates) so they never pollute sentence matching
 * or receive bogus highlight boxes in page margins.
 */
function detectMarginLineNumberIndices(
  entries: Array<{ index: number; text: string; leftRatio?: number }>,
): Set<number> {
  const skipped = new Set<number>();
  const marginCols = new Map<number, Array<{ index: number; num: number }>>();

  for (const e of entries) {
    const trimmed = e.text.trim();
    if (!/^\d{1,4}$/.test(trimmed)) continue;
    if (e.leftRatio === undefined || !Number.isFinite(e.leftRatio)) continue;

    // Extreme outer margins (< 8.5% or > 91% of page width): always margin line numbers
    // (e.g. ACL review places left-column numbers around 2% and right-column numbers around 96%).
    if (e.leftRatio < 0.085 || e.leftRatio > 0.91) {
      skipped.add(e.index);
      continue;
    }

    // Wider margin band (< 14% or > 86%): group by ~2% x-column bins to catch single-column
    // templates (e.g. NeurIPS/ICLR lineno or modulolinenumbers[5]) without touching body digits.
    if (e.leftRatio < 0.14 || e.leftRatio > 0.86) {
      const bucket = Math.round(e.leftRatio * 50);
      const list = marginCols.get(bucket);
      const item = { index: e.index, num: Number(trimmed) };
      if (list) list.push(item);
      else marginCols.set(bucket, [item]);
    }
  }

  for (const list of marginCols.values()) {
    if (list.length < 4) continue;
    let sequentialPairs = 0;
    for (let i = 1; i < list.length; i += 1) {
      const delta = list[i].num - list[i - 1].num;
      if (delta === 1 || delta === 5 || delta === 10) {
        sequentialPairs += 1;
      }
    }
    if (sequentialPairs >= 3 && sequentialPairs >= Math.floor((list.length - 1) * 0.6)) {
      for (const item of list) {
        skipped.add(item.index);
      }
    }
  }

  return skipped;
}

function indexAlnumTextNodes(
  root: HTMLElement,
  skipDiffMarks = false,
  pdfWrapRect?: DOMRect,
): AlnumIndex {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const skipSelector = skipDiffMarks
        ? 'script, style, svg, .katex, .mermaid-block, mark.diff-inline-mark'
        : 'script, style, svg, .katex, .mermaid-block';
      if (parent.closest(skipSelector)) {
        return NodeFilter.FILTER_REJECT;
      }
      if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const rawNodes: Text[] = [];
  let cur: Node | null;
  while ((cur = walker.nextNode())) {
    rawNodes.push(cur as Text);
  }

  let skippedIndices: Set<number> | null = null;
  if (pdfWrapRect && pdfWrapRect.width > 0) {
    const marginCandidates: Array<{ index: number; text: string; leftRatio?: number }> = [];
    for (let idx = 0; idx < rawNodes.length; idx += 1) {
      const text = rawNodes[idx].nodeValue || '';
      if (!/^\s*\d{1,4}\s*$/.test(text)) continue;
      const rect = rawNodes[idx].parentElement?.getBoundingClientRect();
      if (!rect || rect.width <= 0) continue;
      const leftRatio = (rect.left - pdfWrapRect.left) / pdfWrapRect.width;
      marginCandidates.push({ index: idx, text, leftRatio });
    }
    if (marginCandidates.length > 0) {
      skippedIndices = detectMarginLineNumberIndices(marginCandidates);
    }
  }

  let norm = '';
  const map: AlnumCharEntry[] = [];
  const nodes: Text[] = [];

  for (let idx = 0; idx < rawNodes.length; idx += 1) {
    if (skippedIndices?.has(idx)) continue;
    const textNode = rawNodes[idx];
    const raw = textNode.nodeValue || '';
    const nodeIndex = nodes.length;
    nodes.push(textNode);

    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      const expanded = PDF_LIGATURES[ch] ?? ch;
      for (let j = 0; j < expanded.length; j += 1) {
        const c = expanded[j];
        if (ALNUM_RE.test(c)) {
          norm += c.toLowerCase();
          map.push({
            node: textNode,
            nodeIndex,
            startOffset: i,
            endOffset: i + 1,
          });
        }
      }
    }
  }

  return { norm, map, nodes };
}

interface MatchedSpan {
  startIdx: number;
  endIdx: number;
  allowDynamicTail: boolean;
  allowDynamicHead: boolean;
}

function computePdfBodyStartIdx(map: AlnumCharEntry[], wrapRect: DOMRect): number {
  const headerCutoff = wrapRect.top + wrapRect.height * 0.082;
  const checked = new Map<Text, boolean>();

  for (let i = 0; i < map.length; i += 1) {
    const node = map[i].node;
    let isBody = checked.get(node);
    if (isBody === undefined) {
      const raw = (node.nodeValue || '').trim();
      if (!raw || /^\d+$/.test(raw)) {
        isBody = false;
      } else {
        const rect = node.parentElement?.getBoundingClientRect();
        isBody = !rect || rect.bottom > headerCutoff;
      }
      checked.set(node, isBody);
    }
    if (isBody) return i;
  }
  return 0;
}

function matchAnchoredSpan(
  norm: string,
  hl: PreviewHighlight,
  allowCrossPageFallback: boolean,
  bodyStartIdx = 0,
): MatchedSpan | null {
  const normAnchors = hl.anchors
    .map(normalizeAlnumString)
    .filter((a) => a.length >= 2);
  if (normAnchors.length === 0 || !norm) return null;

  const totalLen = normAnchors.reduce((acc, a) => acc + a.length, 0);
  const first = normAnchors[0];
  const candidates: Array<{ start: number; end: number }> = [];

  let searchFrom = 0;
  let attempts = 0;
  while (searchFrom < norm.length && attempts < 140) {
    const pos = norm.indexOf(first, searchFrom);
    if (pos < 0) break;
    attempts += 1;
    searchFrom = pos + 1;

    let cursor = pos + first.length;
    let matchedAll = true;
    for (let k = 1; k < normAnchors.length; k += 1) {
      const nextA = normAnchors[k];
      const found = norm.indexOf(nextA, cursor);
      if (found < 0 || found - cursor > 280) {
        matchedAll = false;
        break;
      }
      cursor = found + nextA.length;
    }

    if (matchedAll) {
      candidates.push({ start: pos, end: cursor - 1 });
    }
  }

  const normBefore = hl.context_before ? normalizeAlnumString(hl.context_before) : '';
  const normAfter = hl.context_after ? normalizeAlnumString(hl.context_after) : '';
  const beforeProbe = normBefore.length >= 8 ? normBefore.slice(-Math.min(16, normBefore.length)) : '';
  const afterProbe = normAfter.length >= 8 ? normAfter.slice(0, Math.min(16, normAfter.length)) : '';

  const scoreCandidate = (cand: { start: number; end: number }): number => {
    let score = 0;
    if (beforeProbe) {
      const win = norm.slice(Math.max(0, cand.start - 100), cand.start);
      if (win.includes(beforeProbe) || (beforeProbe.length > 10 && win.includes(beforeProbe.slice(-10)))) {
        score += 2;
      }
    }
    if (afterProbe) {
      const win = norm.slice(cand.end + 1, Math.min(norm.length, cand.end + 110));
      if (win.includes(afterProbe) || (afterProbe.length > 10 && win.includes(afterProbe.slice(0, 10)))) {
        score += 2;
      }
    }
    return score;
  };

  if (candidates.length > 0) {
    const scored = candidates.map((c) => ({ ...c, score: scoreCandidate(c) }));
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.end - a.start - (b.end - b.start);
    });
    const best = scored[0];
    // For short titles/sentences (< 32 alnum chars) with known context, require context match
    // so e.g. Contribution heading "End-to-End Evaluation" never false-matches Section 5 heading.
    // Relax only for unique figure-caption matches where inline math in sentence 2 may shift context.
    if (
      totalLen < 32 &&
      (beforeProbe || afterProbe) &&
      best.score === 0 &&
      !(hl.is_figure && scored.length === 1 && totalLen >= 16)
    ) {
      return null;
    }
    return {
      startIdx: best.start,
      endIdx: best.end,
      allowDynamicTail: hl.ends_with_dynamic,
      allowDynamicHead: hl.starts_with_dynamic,
    };
  }

  // Cross-page sentence split fallback for long PDF sentences wrapping across page boundaries
  // Handles both single-anchor and multi-anchor sentences (containing inline math / citations / refs)
  if (allowCrossPageFallback && totalLen >= 34) {
    // Case 1: Sentence starts near the bottom of this page and continues onto the next page
    const tailWindow = Math.max(totalLen + 260, 420);
    const tailStart = Math.max(0, norm.length - tailWindow);

    // Case 1A: Prefix of anchor sequence starts in the bottom tail and runs to the page break
    if (first.length >= 6) {
      let searchPos = tailStart;
      let tries = 0;
      let bestPrefix: { start: number; end: number; chars: number } | null = null;
      while (searchPos < norm.length && tries < 20) {
        const pos = norm.indexOf(first, searchPos);
        if (pos < 0) break;
        tries += 1;
        searchPos = pos + 1;

        let cursor = pos + first.length;
        let matchedChars = first.length;
        let splitInsideAnchor = false;

        for (let k = 1; k < normAnchors.length; k += 1) {
          const nextA = normAnchors[k];
          const found = norm.indexOf(nextA, cursor);
          if (found >= 0 && found - cursor <= 280) {
            cursor = found + nextA.length;
            matchedChars += nextA.length;
            continue;
          }
          // Check if `nextA` itself splits right across the bottom of the page
          const minPrefix = matchedChars >= 24 ? 6 : 12;
          if (nextA.length >= minPrefix) {
            const pProbe = nextA.slice(0, minPrefix);
            const pFound = norm.indexOf(pProbe, cursor);
            if (pFound >= 0 && pFound - cursor <= 140) {
              let pLen = pProbe.length;
              while (
                pFound + pLen < norm.length &&
                pLen < nextA.length &&
                norm[pFound + pLen] === nextA[pLen]
              ) {
                pLen += 1;
              }
              if (pLen >= minPrefix && pFound + pLen >= norm.length - 12) {
                cursor = pFound + pLen;
                matchedChars += pLen;
                splitInsideAnchor = true;
              }
            }
          }
          break;
        }

        const distToEnd = norm.length - cursor;
        const maxDist = splitInsideAnchor ? 12 : 32;
        if (matchedChars >= 24 && distToEnd <= maxDist) {
          if (!bestPrefix || matchedChars > bestPrefix.chars) {
            bestPrefix = { start: pos, end: cursor - 1, chars: matchedChars };
          }
        }
      }

      if (bestPrefix) {
        return {
          startIdx: bestPrefix.start,
          endIdx: bestPrefix.end,
          allowDynamicTail: false,
          allowDynamicHead: hl.starts_with_dynamic,
        };
      }
    }

    // Case 1B: First anchor itself splits across the page break
    if (first.length >= 24) {
      const probe = first.slice(0, 20);
      const rel = norm.indexOf(probe, Math.max(0, norm.length - first.length - 40));
      if (rel >= 0) {
        let len = probe.length;
        while (
          rel + len < norm.length &&
          len < first.length &&
          norm[rel + len] === first[len]
        ) {
          len += 1;
        }
        if (len >= 20 && rel + len >= norm.length - 12) {
          return {
            startIdx: rel,
            endIdx: rel + len - 1,
            allowDynamicTail: false,
            allowDynamicHead: hl.starts_with_dynamic,
          };
        }
      }
    }

    // Case 2: Sentence finishes at the very start of this page's body text
    // (immediately after margin line numbers, running header, and any top-of-page Figure/Table float)
    const last = normAnchors[normAnchors.length - 1];
    const windowStart = Math.max(0, bodyStartIdx);
    const hasTopFloat = /^(figure|table)\d/.test(norm.slice(windowStart, windowStart + 20));
    const maxStartOffset = hasTopFloat ? 1400 : 10;
    const minCharsForTopFloat = hasTopFloat ? 24 : 20;
    const windowEnd = Math.min(norm.length, windowStart + maxStartOffset + totalLen + 220);

    // Case 2A: Suffix of anchor sequence ending with full `last` anchor at top of body text
    if (last.length >= 6 && windowEnd > windowStart) {
      const headSlice = norm.slice(windowStart, windowEnd);
      let scanFrom = 0;
      let tries = 0;
      let bestSuffix: { start: number; end: number; chars: number } | null = null;

      while (scanFrom < headSlice.length && tries < 16) {
        const relLast = headSlice.indexOf(last, scanFrom);
        if (relLast < 0) break;
        tries += 1;
        scanFrom = relLast + 1;

        let startIdx = windowStart + relLast;
        const endIdx = startIdx + last.length - 1;
        let matchedChars = last.length;

        for (let k = normAnchors.length - 2; k >= 0; k -= 1) {
          const prevA = normAnchors[k];
          const searchLo = Math.max(windowStart, startIdx - 280 - prevA.length);
          const chunk = norm.slice(searchLo, startIdx);
          const relPrev = chunk.lastIndexOf(prevA);
          if (relPrev >= 0 && startIdx - (searchLo + relPrev + prevA.length) <= 280) {
            startIdx = searchLo + relPrev;
            matchedChars += prevA.length;
            continue;
          }
          // Check if `prevA` itself split across the page break so its suffix precedes `startIdx`
          const minSuffix = matchedChars >= 16 ? 8 : 14;
          if (prevA.length >= minSuffix && startIdx > windowStart) {
            const probeLen = Math.min(16, prevA.length);
            const sProbe = prevA.slice(-probeLen);
            const beforeChunk = norm.slice(windowStart, startIdx);
            const relEnd = beforeChunk.lastIndexOf(sProbe);
            if (relEnd >= 0 && beforeChunk.length - (relEnd + probeLen) <= 80) {
              let sIdx = windowStart + relEnd;
              let aCur = prevA.length - probeLen - 1;
              while (sIdx > windowStart && aCur >= 0 && norm[sIdx - 1] === prevA[aCur]) {
                sIdx -= 1;
                aCur -= 1;
              }
              const sLen = windowStart + relEnd + probeLen - sIdx;
              if (sLen >= minSuffix && sIdx <= windowStart + maxStartOffset) {
                startIdx = sIdx;
                matchedChars += sLen;
              }
            }
          }
          break;
        }

        if (matchedChars >= minCharsForTopFloat && startIdx <= windowStart + maxStartOffset) {
          if (!bestSuffix || matchedChars > bestSuffix.chars) {
            bestSuffix = { start: startIdx, end: endIdx, chars: matchedChars };
          }
        }
      }

      if (bestSuffix) {
        return {
          startIdx: bestSuffix.start,
          endIdx: bestSuffix.end,
          allowDynamicTail: hl.ends_with_dynamic,
          allowDynamicHead: false,
        };
      }
    }

    // Case 2B: Last anchor itself splits across the page break
    if (last.length >= 24) {
      const probe = last.slice(-20);
      const head = norm.slice(windowStart, Math.min(norm.length, windowStart + maxStartOffset + last.length + 32));
      const relPos = head.indexOf(probe);
      if (relPos >= 0) {
        const pos = windowStart + relPos;
        const endIdx = pos + probe.length - 1;
        let startIdx = pos;
        let anchorCur = last.length - probe.length - 1;
        while (startIdx > windowStart && anchorCur >= 0 && norm[startIdx - 1] === last[anchorCur]) {
          startIdx -= 1;
          anchorCur -= 1;
        }
        const matchedLen = endIdx - startIdx + 1;
        if (matchedLen >= minCharsForTopFloat && startIdx <= windowStart + maxStartOffset) {
          return {
            startIdx,
            endIdx,
            allowDynamicTail: hl.ends_with_dynamic,
            allowDynamicHead: false,
          };
        }
      }
    }
  }

  return null;
}

/**
 * Extend the end point of a DOM match cleanly over trailing punctuation (`.`, `)`, `%`, etc.),
 * or—when `endsWithDynamic` is true—across a trailing citation/ref/math span up to the sentence period.
 */
function extendEndPosition(
  nodes: Text[],
  endEntry: AlnumCharEntry,
  endsWithDynamic: boolean,
): { node: Text; offset: number } {
  let nodeIdx = endEntry.nodeIndex;
  let offset = endEntry.endOffset;
  let bestNode = endEntry.node;
  let bestOffset = endEntry.endOffset;

  const isPunctTrail = (ch: string) => /[.)\]%”’"'?!。？！]/.test(ch);

  if (!endsWithDynamic) {
    let steps = 0;
    while (nodeIdx < nodes.length && steps < 4) {
      const raw = nodes[nodeIdx].nodeValue || '';
      if (offset >= raw.length) {
        nodeIdx += 1;
        offset = 0;
        continue;
      }
      const ch = raw[offset];
      if (isPunctTrail(ch)) {
        offset += 1;
        bestNode = nodes[nodeIdx];
        bestOffset = offset;
        steps += 1;
      } else {
        break;
      }
    }
    return { node: bestNode, offset: bestOffset };
  }

  // Scan forward up to 72 chars across dynamic tail like `(§3.1–§3.3).`, `(T ≥ L).`, `(π0.5).`
  let scanned = '';
  let steps = 0;
  while (nodeIdx < nodes.length && steps < 72) {
    const raw = nodes[nodeIdx].nodeValue || '';
    if (offset >= raw.length) {
      nodeIdx += 1;
      offset = 0;
      if (scanned.length > 0 && !scanned.endsWith(' ')) scanned += ' ';
      continue;
    }
    const ch = raw[offset];
    scanned += ch;
    offset += 1;
    steps += 1;

    if (/[。？！]/.test(ch)) {
      bestNode = nodes[nodeIdx];
      bestOffset = offset;
      break;
    }
    if (ch === '.' || ch === '?' || ch === '!') {
      const nextCh =
        offset < raw.length
          ? raw[offset]
          : nodeIdx + 1 < nodes.length
            ? (nodes[nodeIdx + 1].nodeValue || '')[0] || ''
            : '';
      // Skip decimal numbers (e.g. `0.5`, `3.1`) and `et al.`
      const isDecimal = /\d/.test(nextCh);
      const isEtAl = /\bet al\.$/i.test(scanned);
      if (!isDecimal && !isEtAl) {
        bestNode = nodes[nodeIdx];
        bestOffset = offset;
        // Consume immediate closing quote/paren if present
        if (offset < raw.length && /[”’"')\]%]/.test(raw[offset])) {
          bestOffset = offset + 1;
        }
        break;
      }
    }
  }
  return { node: bestNode, offset: bestOffset };
}

export interface PdfDiffHighlightItem {
  id: number;
  kind: 'added' | 'modified';
  isFigure: boolean;
  assetPath?: string | null;
  lineStart: number;
  lineEnd: number;
  text: string;
  rect: PdfHighlightRect;
}

export interface PdfPageTextItem {
  str: string;
  cssLeft?: number;
  cssBottom?: number;
}

/**
 * Determine whether a PDF page's extracted text content matches any PR `PreviewHighlight`.
 * Mirrors `findPdfDiffHighlights` normalization, margin line-number filtering, and header cutoff
 * without requiring canvas or `.textLayer` rendering, allowing instant changed-page filtering.
 */
export function pageTextMatchesHighlights(
  items: PdfPageTextItem[],
  pageHeight: number,
  highlights: PreviewHighlight[],
  pageWidth = 0,
): boolean {
  if (items.length === 0 || highlights.length === 0) return false;

  let skippedIndices: Set<number> | null = null;
  if (pageWidth > 0) {
    const marginCandidates: Array<{ index: number; text: string; leftRatio?: number }> = [];
    for (let idx = 0; idx < items.length; idx += 1) {
      const it = items[idx];
      if (!it.str || !/^\s*\d{1,4}\s*$/.test(it.str)) continue;
      if (it.cssLeft === undefined || !Number.isFinite(it.cssLeft)) continue;
      marginCandidates.push({ index: idx, text: it.str, leftRatio: it.cssLeft / pageWidth });
    }
    if (marginCandidates.length > 0) {
      skippedIndices = detectMarginLineNumberIndices(marginCandidates);
    }
  }

  const headerCutoff = pageHeight > 0 ? pageHeight * 0.082 : 0;
  let norm = '';
  let bodyStartIdx: number | null = null;

  for (let idx = 0; idx < items.length; idx += 1) {
    if (skippedIndices?.has(idx)) continue;
    const item = items[idx];
    if (!item.str) continue;
    const chunk = normalizeAlnumString(item.str);
    if (!chunk) continue;

    if (bodyStartIdx === null) {
      const trimmed = item.str.trim();
      const isPureDigits = /^\d+$/.test(trimmed);
      const belowHeader =
        headerCutoff <= 0 || item.cssBottom === undefined || item.cssBottom > headerCutoff;
      if (!isPureDigits && belowHeader) {
        bodyStartIdx = norm.length;
      }
    }

    norm += chunk;
  }

  if (!norm) return false;
  const effectiveBodyStart = bodyStartIdx ?? 0;

  for (const hl of highlights) {
    if (matchAnchoredSpan(norm, hl, true, effectiveBodyStart)) {
      return true;
    }
  }
  return false;
}

/**
 * Locate added & modified sentences from `PreviewHighlight[]` on a rendered PDF page's `.textLayer`.
 */
export function findPdfDiffHighlights(
  textLayer: HTMLElement,
  wrapRect: DOMRect,
  pageNumber: number,
  highlights: PreviewHighlight[],
): PdfDiffHighlightItem[] {
  if (wrapRect.width <= 0 || wrapRect.height <= 0 || highlights.length === 0) return [];
  const { norm, map, nodes } = indexAlnumTextNodes(textLayer, false, wrapRect);
  if (!norm || map.length === 0) return [];
  const bodyStartIdx = computePdfBodyStartIdx(map, wrapRect);

  const results: PdfDiffHighlightItem[] = [];

  for (const hl of highlights) {
    const matched = matchAnchoredSpan(norm, hl, true, bodyStartIdx);
    if (!matched) continue;

    const startEntry = map[matched.startIdx];
    const endEntry = map[Math.min(map.length - 1, matched.endIdx)];
    if (!startEntry || !endEntry) continue;

    const endPos = extendEndPosition(nodes, endEntry, matched.allowDynamicTail);
    let startOffset = startEntry.startOffset;
    if (
      startOffset > 0 &&
      /[([“"‘'§]/.test((startEntry.node.nodeValue || '')[startOffset - 1] || '')
    ) {
      startOffset -= 1;
    }

    const endNodeIdx = nodes.indexOf(endPos.node);
    if (endNodeIdx < startEntry.nodeIndex) continue;

    try {
      // Collect client rects per non-skipped text node so skipped margin line-number spans
      // sitting in the DOM between lines never receive highlight boxes.
      const range = document.createRange();
      const clientRects: DOMRect[] = [];
      for (let ni = startEntry.nodeIndex; ni <= endNodeIdx; ni += 1) {
        const node = nodes[ni];
        const rawLen = node.nodeValue?.length ?? 0;
        if (rawLen === 0) continue;
        const s = ni === startEntry.nodeIndex ? startOffset : 0;
        const e = ni === endNodeIdx ? Math.min(rawLen, endPos.offset) : rawLen;
        if (e <= s) continue;
        range.setStart(node, s);
        range.setEnd(node, e);
        for (const r of Array.from(range.getClientRects())) {
          if (r.width > 1 && r.height > 1 && r.height < wrapRect.height * 0.25) {
            clientRects.push(r);
          }
        }
      }

      const normalized: PdfHighlightRect[] = clientRects.map((r) => ({
        page: pageNumber,
        left: Math.max(0, (r.left - wrapRect.left) / wrapRect.width),
        top: Math.max(0, (r.top - wrapRect.top) / wrapRect.height),
        width: Math.min(1, r.width / wrapRect.width),
        height: Math.min(1, r.height / wrapRect.height),
      }));
      const merged = mergeNormalizedPdfRects(normalized);
      const kind: 'added' | 'modified' = hl.kind === 'added' ? 'added' : 'modified';

      for (const rect of merged) {
        results.push({
          id: hl.id,
          kind,
          isFigure: Boolean(hl.is_figure),
          assetPath: hl.asset_path ?? null,
          lineStart: hl.new_line_start,
          lineEnd: hl.new_line_end,
          text: hl.text,
          rect,
        });
      }
    } catch {
      // Skip malformed ranges
    }
  }

  return results;
}

/**
 * Remove all `<mark class="diff-inline-mark">` inside `container` cleanly.
 */
export function clearInlineDiffMarks(container: HTMLElement): void {
  const marks = Array.from(container.querySelectorAll('mark.diff-inline-mark'));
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
 * Highlight added & modified sentences inside rendered Markdown blocks in PR full preview.
 */
export function applyInlineDiffMarks(
  container: HTMLElement,
  highlights: PreviewHighlight[],
): void {
  clearInlineDiffMarks(container);
  if (highlights.length === 0) return;

  const blocks = Array.from(container.querySelectorAll<HTMLElement>('[data-line-start]'));

  for (const hl of highlights) {
    const candidateBlocks = blocks.filter((b) => {
      const ls = Number(b.getAttribute('data-line-start') || 0);
      const le = Number(b.getAttribute('data-line-end') || ls);
      return hl.new_line_start <= le && hl.new_line_end >= ls;
    });
    const searchRoots = candidateBlocks.length > 0 ? candidateBlocks : [container];

    for (const root of searchRoots) {
      const { norm, map, nodes } = indexAlnumTextNodes(root, true);
      if (!norm || map.length === 0) continue;

      const matched = matchAnchoredSpan(norm, hl, false);
      if (!matched) continue;

      const startEntry = map[matched.startIdx];
      const endEntry = map[Math.min(map.length - 1, matched.endIdx)];
      if (!startEntry || !endEntry) continue;
      const endPos = extendEndPosition(nodes, endEntry, matched.allowDynamicTail);
      let startOffset = startEntry.startOffset;
      if (
        startOffset > 0 &&
        /[([“"‘'§]/.test((startEntry.node.nodeValue || '')[startOffset - 1] || '')
      ) {
        startOffset -= 1;
      }

      // Collect per-Text-node slice ranges spanning [startEntry .. endPos]
      const slices: Array<{ node: Text; start: number; end: number }> = [];
      for (let ni = startEntry.nodeIndex; ni <= nodes.indexOf(endPos.node); ni += 1) {
        const node = nodes[ni];
        const rawLen = node.nodeValue?.length ?? 0;
        if (rawLen === 0) continue;
        const s = ni === startEntry.nodeIndex ? startOffset : 0;
        const e = node === endPos.node ? Math.min(rawLen, endPos.offset) : rawLen;
        if (e > s) {
          slices.push({ node, start: s, end: e });
        }
      }

      const kind = hl.kind === 'added' ? 'added' : 'modified';
      const label = kind === 'added' ? '新增句子' : '修改句子';
      const tooltip = `${label} · L${hl.new_line_start}`;

      for (const { node, start, end } of slices) {
        if (!node.parentNode || !node.nodeValue) continue;
        const clampedStart = Math.max(0, Math.min(start, node.nodeValue.length));
        const clampedEnd = Math.max(clampedStart, Math.min(end, node.nodeValue.length));
        if (clampedEnd <= clampedStart) continue;

        let targetNode = node;
        if (clampedStart > 0) {
          targetNode = targetNode.splitText(clampedStart);
        }
        const sliceLen = clampedEnd - clampedStart;
        if (sliceLen < (targetNode.nodeValue?.length ?? 0)) {
          targetNode.splitText(sliceLen);
        }
        const mark = document.createElement('mark');
        mark.className = `diff-inline-mark is-${kind}`;
        mark.setAttribute('data-diff-hl-id', String(hl.id));
        mark.setAttribute('data-diff-line', String(hl.new_line_start));
        mark.title = tooltip;
        targetNode.parentNode?.insertBefore(mark, targetNode);
        mark.appendChild(targetNode);
      }
      break;
    }
  }
}
