import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { html as htmlLang } from '@codemirror/lang-html';
import { markdown } from '@codemirror/lang-markdown';
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { stex } from '@codemirror/legacy-modes/mode/stex';
import { searchKeymap } from '@codemirror/search';
import { EditorState } from '@codemirror/state';
import { EditorView, drawSelection, highlightActiveLine, keymap, lineNumbers } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import {
  AlertTriangle,
  CheckCircle2,
  Columns2,
  GitBranch,
  GitCompareArrows,
  GitPullRequest,
  Loader2,
  Play,
  RotateCcw,
  Square,
} from 'lucide-react';
import { api } from '../api';
import { hydrateRenderedMarkdown } from '../renderHydrate';
import type { GiteaConnection, LatexCompileResult } from '../types';
import { buildHtmlBaseHref, buildHtmlSrcDoc } from '../utils/htmlPreview';
import { PdfPreview } from './PdfPreview';

interface Props {
  value: string;
  originalValue: string;
  theme: 'light' | 'dark';
  language?: 'markdown' | 'latex' | 'html';
  jumpToLine: number | null;
  defaultBranch: string;
  activePrNumber?: number;
  imageContext?: { owner: string; repo: string; path: string; ref: string };
  latexContext?: {
    conn: GiteaConnection;
    owner: string;
    repo: string;
    path: string;
    ref: string;
    available: boolean;
  };
  onChange: (next: string) => void;
  onOpenCommitModal: (mode: 'pr' | 'direct') => void;
  onOpenDraftDiff: () => void;
  onDiscardDraft: () => void;
}

const editorialHighlight = HighlightStyle.define([
  { tag: tags.heading1, fontSize: '1.35em', fontWeight: '700' },
  { tag: tags.heading2, fontSize: '1.2em', fontWeight: '700' },
  { tag: tags.heading3, fontSize: '1.08em', fontWeight: '600' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through', opacity: '0.65' },
  { tag: tags.link, color: '#4f46e5', textDecoration: 'underline' },
  { tag: tags.monospace, fontFamily: 'var(--font-mono)', opacity: '0.9' },
  { tag: tags.quote, color: '#6b7280', fontStyle: 'italic' },
  { tag: tags.meta, color: '#8a847c' },
  // LaTeX / sTeX tokens
  { tag: tags.keyword, color: '#4f46e5', fontWeight: '600' },
  { tag: tags.tagName, color: '#0ea5e9', fontWeight: '600' },
  { tag: tags.atom, color: '#059669' },
  { tag: tags.number, color: '#d97706' },
  { tag: tags.string, color: '#047857' },
  { tag: tags.comment, color: '#8a847c', fontStyle: 'italic' },
  { tag: tags.bracket, color: '#64748b' },
]);

export const MarkdownEditor: React.FC<Props> = ({
  value,
  originalValue,
  theme,
  language = 'markdown',
  jumpToLine,
  defaultBranch,
  activePrNumber,
  imageContext,
  latexContext,
  onChange,
  onOpenCommitModal,
  onOpenDraftDiff,
  onDiscardDraft,
}) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onOpenCommitModal);
  const valueRef = useRef(value);

  const [splitPreview, setSplitPreview] = useState(true);
  const [previewHtml, setPreviewHtml] = useState('');
  const [debouncedHtmlDraft, setDebouncedHtmlDraft] = useState(value);

  // LaTeX live compile state
  const [compilingLatex, setCompilingLatex] = useState(false);
  const [latexResult, setLatexResult] = useState<LatexCompileResult | null>(null);
  const [latexErr, setLatexErr] = useState<string | null>(null);

  onChangeRef.current = onChange;
  onSaveRef.current = onOpenCommitModal;
  valueRef.current = value;

  const isDirty = value !== originalValue;
  const isLatex = language === 'latex';
  const isHtml = language === 'html';

  const compileDraftLatex = useCallback(async () => {
    if (!isLatex || !latexContext?.available) return;
    setCompilingLatex(true);
    setLatexErr(null);
    try {
      const res = await api.compileLatex(
        latexContext.conn,
        latexContext.owner,
        latexContext.repo,
        {
          path: latexContext.path,
          ref: latexContext.ref,
          content_override: valueRef.current,
        },
      );
      setLatexResult(res);
    } catch (err) {
      setLatexErr(err instanceof Error ? err.message : 'LaTeX 编译失败');
    } finally {
      setCompilingLatex(false);
    }
  }, [isLatex, latexContext]);

  const compileRef = useRef(compileDraftLatex);
  compileRef.current = compileDraftLatex;

  // Mount CodeMirror 6
  useEffect(() => {
    if (!hostRef.current) return;
    const cmTheme = EditorView.theme(
      {
        '&': {
          backgroundColor: 'var(--bg-surface)',
          color: 'var(--text-primary)',
          height: '100%',
        },
        '.cm-gutters': {
          backgroundColor: 'var(--bg-subtle)',
          color: 'var(--text-muted)',
          borderRight: '1px solid var(--border)',
        },
        '.cm-activeLine': {
          backgroundColor: theme === 'dark' ? 'rgba(129, 140, 248, 0.08)' : 'rgba(79, 70, 229, 0.05)',
        },
        '.cm-cursor': {
          borderLeftColor: 'var(--accent)',
        },
      },
      { dark: theme === 'dark' },
    );

    const langExt = isLatex
      ? StreamLanguage.define(stex)
      : isHtml
        ? htmlLang()
        : markdown({ codeLanguages: languages });

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        drawSelection(),
        highlightActiveLine(),
        history(),
        EditorView.lineWrapping,
        langExt,
        syntaxHighlighting(editorialHighlight),
        cmTheme,
        keymap.of([
          {
            key: 'Mod-s',
            run: () => {
              onSaveRef.current('pr');
              return true;
            },
          },
          {
            key: 'Mod-b',
            run: () => {
              if (isLatex) {
                void compileRef.current();
                return true;
              }
              return false;
            },
          },
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Re-create only on theme or language change; external value sync handled below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme, language]);

  // Keep CodeMirror synced when switching files or discarding drafts
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  // Jump to requested line from Reader selection or Outline
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jumpToLine) return;
    const lineNo = Math.min(Math.max(1, jumpToLine), view.state.doc.lines);
    const line = view.state.doc.line(lineNo);
    view.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
    });
    view.focus();
  }, [jumpToLine]);

  // Debounced live preview for Markdown via Rust renderer
  useEffect(() => {
    if (!splitPreview || isLatex || isHtml) return;
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.renderMarkdown(value, imageContext);
        setPreviewHtml(res.html);
      } catch {
        // Ignore transient render failure
      }
    }, 160);
    return () => window.clearTimeout(timer);
  }, [value, splitPreview, isLatex, isHtml, imageContext]);

  useEffect(() => {
    if (!splitPreview || isLatex || isHtml) return;
    void hydrateRenderedMarkdown(previewRef.current, theme);
  }, [previewHtml, theme, splitPreview, isLatex, isHtml]);

  // Debounced live preview for HTML draft in sandboxed iframe
  useEffect(() => {
    if (!splitPreview || !isHtml) return;
    const timer = window.setTimeout(() => {
      setDebouncedHtmlDraft(value);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [value, splitPreview, isHtml]);

  const htmlPreviewSrcDoc = useMemo(() => {
    if (!isHtml) return '';
    const baseHref = imageContext
      ? buildHtmlBaseHref(imageContext.owner, imageContext.repo, imageContext.ref, imageContext.path)
      : undefined;
    return buildHtmlSrcDoc(debouncedHtmlDraft, { baseHref, enableBridge: false });
  }, [isHtml, debouncedHtmlDraft, imageContext]);

  // Initial PDF compile when opening a LaTeX file in split edit mode
  useEffect(() => {
    if (isLatex && splitPreview && latexContext?.available) {
      void compileDraftLatex();
    }
  }, [isLatex, splitPreview, latexContext?.path, latexContext?.ref, latexContext?.available, compileDraftLatex]);

  const jumpEditorToLine = (lineNo: number) => {
    const view = viewRef.current;
    if (!view) return;
    const clamped = Math.min(Math.max(1, lineNo), view.state.doc.lines);
    const line = view.state.doc.line(clamped);
    view.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
    });
    view.focus();
  };

  return (
    <div className="editor-shell">
      <div className="editor-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ color: 'var(--text-secondary)' }}>
            {isLatex
              ? 'LaTeX 源码编辑（CodeMirror 6 · ⌘B 编译 PDF 预览）'
              : isHtml
                ? 'HTML 源码编辑（CodeMirror 6 · 实时沙箱预览）'
                : '原始文本保真编辑（CodeMirror 6 · 不重排未改行）'}
          </span>
          {isDirty ? (
            <span className="pill pill-warn">未提交草稿 · 已本地暂存</span>
          ) : (
            <span className="pill">与远端同步</span>
          )}
          {isLatex && latexResult?.ok && (
            <span className="pill pill-success">
              <CheckCircle2 size={11} /> {latexResult.page_count} 页
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {isLatex && latexContext?.available && (
            <button
              className="btn btn-sm btn-primary"
              onClick={() => void compileDraftLatex()}
              disabled={compilingLatex}
              title="编译当前编辑草稿并更新右侧 PDF 排版预览 (⌘B)"
            >
              {compilingLatex ? <Loader2 size={13} className="spin-icon" /> : <Play size={12} />}
              {compilingLatex ? '编译中...' : '编译预览 (⌘B)'}
            </button>
          )}
          <button
            className={`btn btn-sm ${splitPreview ? 'btn-primary' : ''}`}
            onClick={() => setSplitPreview((s) => !s)}
          >
            {splitPreview ? <Columns2 size={13} /> : <Square size={13} />}
            {splitPreview ? (isLatex ? 'PDF 双栏' : '双栏预览') : '纯源码'}
          </button>
          {isDirty && (
            <>
              <button className="btn btn-sm" onClick={onOpenDraftDiff}>
                <GitCompareArrows size={13} /> 预览改动 Diff
              </button>
              <button className="btn btn-sm btn-ghost" onClick={onDiscardDraft}>
                <RotateCcw size={13} /> 还原
              </button>
            </>
          )}
          <button
            className="btn btn-sm"
            onClick={() => onOpenCommitModal('direct')}
            disabled={!isDirty}
            title={`直接提交到 ${defaultBranch} 分支`}
          >
            <GitBranch size={13} /> 直接推到 {defaultBranch}
          </button>
          <button
            className="btn btn-sm btn-primary"
            onClick={() => onOpenCommitModal('pr')}
            disabled={!isDirty}
          >
            <GitPullRequest size={13} /> {activePrNumber ? `提交到 PR #${activePrNumber}` : '创建 PR (⌘S)'}
          </button>
        </div>
      </div>

      <div className="editor-split">
        <div className="editor-pane" ref={hostRef} />
        {splitPreview && !isLatex && !isHtml && (
          <div className="editor-preview-pane">
            <div className="doc-paper" style={{ padding: '28px 32px' }}>
              <div
                ref={previewRef}
                className="prose"
                dangerouslySetInnerHTML={{ __html: previewHtml }}
              />
            </div>
          </div>
        )}
        {splitPreview && isHtml && (
          <div className="editor-preview-pane html-editor-preview-pane">
            <iframe
              className="html-preview-frame is-full"
              title={imageContext?.path || 'HTML Preview'}
              srcDoc={htmlPreviewSrcDoc}
              sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals"
              referrerPolicy="no-referrer"
            />
          </div>
        )}
        {splitPreview && isLatex && (
          <div className="editor-preview-pane latex-editor-pdf-pane">
            {!latexContext?.available ? (
              <div className="pdf-status-card">
                服务端未配置 Tectonic LaTeX 编译器，暂无法实时编译 PDF。
              </div>
            ) : (
              <>
                {latexErr && <div className="pdf-status-card pdf-status-error">{latexErr}</div>}
                {latexResult && !latexResult.ok && (
                  <div className="latex-editor-errors">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, marginBottom: 6 }}>
                      <AlertTriangle size={14} /> 编译出错（{latexResult.errors.length}）
                    </div>
                    {latexResult.errors.map((e, i) => (
                      <div key={i} className="latex-diag-item is-error">
                        {e.line ? (
                          <button
                            className="latex-line-link"
                            onClick={() => jumpEditorToLine(e.line!)}
                          >
                            L{e.line}
                          </button>
                        ) : null}
                        <span>{e.message}</span>
                      </div>
                    ))}
                  </div>
                )}
                {compilingLatex && !latexResult && (
                  <div className="pdf-status-card">
                    <Loader2 size={18} className="spin-icon" />
                    <span>正在编译 LaTeX 草稿...</span>
                  </div>
                )}
                {latexResult?.ok && latexResult.pdf_url && (
                  <PdfPreview
                    pdfUrl={latexResult.pdf_url}
                    conn={latexContext.conn}
                    zoom="fit"
                  />
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
