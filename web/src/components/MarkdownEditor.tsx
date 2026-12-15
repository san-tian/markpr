import React, { useEffect, useRef, useState } from 'react';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { searchKeymap } from '@codemirror/search';
import { EditorState } from '@codemirror/state';
import { EditorView, drawSelection, highlightActiveLine, keymap, lineNumbers } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { Columns2, GitBranch, GitCompareArrows, GitPullRequest, RotateCcw, Square } from 'lucide-react';
import { api } from '../api';
import { hydrateRenderedMarkdown } from '../renderHydrate';

interface Props {
  value: string;
  originalValue: string;
  theme: 'light' | 'dark';
  jumpToLine: number | null;
  defaultBranch: string;
  activePrNumber?: number;
  imageContext?: { owner: string; repo: string; path: string; ref: string };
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
]);

export const MarkdownEditor: React.FC<Props> = ({
  value,
  originalValue,
  theme,
  jumpToLine,
  defaultBranch,
  activePrNumber,
  imageContext,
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

  const [splitPreview, setSplitPreview] = useState(true);
  const [previewHtml, setPreviewHtml] = useState('');

  onChangeRef.current = onChange;
  onSaveRef.current = onOpenCommitModal;

  const isDirty = value !== originalValue;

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

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        drawSelection(),
        highlightActiveLine(),
        history(),
        EditorView.lineWrapping,
        markdown({ codeLanguages: languages }),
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
    // Re-create only on theme change; external value sync handled below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme]);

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

  // Jump to requested line from Reader selection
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

  // Debounced live preview via Rust renderer
  useEffect(() => {
    if (!splitPreview) return;
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.renderMarkdown(value, imageContext);
        setPreviewHtml(res.html);
      } catch {
        // Ignore transient render failure
      }
    }, 160);
    return () => window.clearTimeout(timer);
  }, [value, splitPreview, imageContext]);

  useEffect(() => {
    if (!splitPreview) return;
    void hydrateRenderedMarkdown(previewRef.current, theme);
  }, [previewHtml, theme, splitPreview]);

  return (
    <div className="editor-shell">
      <div className="editor-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ color: 'var(--text-secondary)' }}>
            原始文本保真编辑（CodeMirror 6 · 不重排未改行）
          </span>
          {isDirty ? (
            <span className="pill pill-warn">未提交草稿 · 已本地暂存</span>
          ) : (
            <span className="pill">与远端同步</span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            className={`btn btn-sm ${splitPreview ? 'btn-primary' : ''}`}
            onClick={() => setSplitPreview((s) => !s)}
          >
            {splitPreview ? <Columns2 size={13} /> : <Square size={13} />}
            {splitPreview ? '双栏预览' : '纯源码'}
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
        {splitPreview && (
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
      </div>
    </div>
  );
};
