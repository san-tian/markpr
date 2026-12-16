import React, { useEffect, useState } from 'react';
import { Keyboard, RotateCcw, X } from 'lucide-react';
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_META,
  eventToShortcut,
  formatShortcutLabel,
  type ShortcutAction,
  type ShortcutMap,
  type TreeExpandLevel,
} from '../utils/shortcuts';

interface Props {
  shortcuts: ShortcutMap;
  defaultTreeLevel: TreeExpandLevel;
  onChangeShortcuts: (next: ShortcutMap) => void;
  onChangeDefaultTreeLevel: (level: TreeExpandLevel) => void;
  onClose: () => void;
}

const LEVEL_OPTIONS: Array<{ value: TreeExpandLevel; label: string }> = [
  { value: 0, label: '收起' },
  { value: 1, label: '1 级' },
  { value: 2, label: '2 级' },
  { value: 3, label: '3 级' },
  { value: 4, label: '4 级' },
  { value: 'all', label: '全部' },
];

export const ShortcutsModal: React.FC<Props> = ({
  shortcuts,
  defaultTreeLevel,
  onChangeShortcuts,
  onChangeDefaultTreeLevel,
  onClose,
}) => {
  const [recording, setRecording] = useState<ShortcutAction | null>(null);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (recording) {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Escape') {
          setRecording(null);
          setConflictMsg(null);
          return;
        }
        if (e.key === 'Backspace' || e.key === 'Delete') {
          onChangeShortcuts({ ...shortcuts, [recording]: '' });
          setRecording(null);
          setConflictMsg(null);
          return;
        }
        const combo = eventToShortcut(e);
        if (!combo) return;

        // Clear duplicate binding on any other action so shortcuts stay unambiguous
        const next: ShortcutMap = { ...shortcuts };
        let replacedLabel: string | null = null;
        for (const meta of SHORTCUT_META) {
          if (meta.action !== recording && next[meta.action] === combo) {
            next[meta.action] = '';
            replacedLabel = meta.label;
          }
        }
        next[recording] = combo;
        onChangeShortcuts(next);
        setRecording(null);
        setConflictMsg(
          replacedLabel
            ? `已绑定「${formatShortcutLabel(combo)}」，原「${replacedLabel}」绑定已清空`
            : null,
        );
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [recording, shortcuts, onChangeShortcuts, onClose]);

  const treeItems = SHORTCUT_META.filter((m) => m.group === 'tree');
  const navItems = SHORTCUT_META.filter((m) => m.group === 'nav');

  const renderRow = (meta: (typeof SHORTCUT_META)[number]) => {
    const isRec = recording === meta.action;
    const bound = shortcuts[meta.action];
    return (
      <div key={meta.action} className="shortcut-row">
        <div className="shortcut-row-info">
          <div className="shortcut-row-label">{meta.label}</div>
          <div className="shortcut-row-desc">{meta.description}</div>
        </div>
        <button
          type="button"
          className={`shortcut-key-btn ${isRec ? 'is-recording' : ''} ${!bound ? 'is-empty' : ''}`}
          onClick={() => {
            setConflictMsg(null);
            setRecording(isRec ? null : meta.action);
          }}
          title="点击后按下新快捷键；按 Backspace 清空，按 Esc 取消"
        >
          {isRec ? '按下按键...' : formatShortcutLabel(bound)}
        </button>
      </div>
    );
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-card shortcuts-modal">
        <div className="modal-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Keyboard size={16} /> 快捷键与目录展开设置
          </span>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body shortcuts-modal-body">
          {/* Default expand level setting */}
          <div className="shortcut-default-box">
            <div className="shortcut-row-info">
              <div className="shortcut-row-label">默认目录展开层级</div>
              <div className="shortcut-row-desc">
                打开仓库或切换分支时的默认展开深度（推荐「收起」或「1 级」）
              </div>
            </div>
            <div className="segmented">
              {LEVEL_OPTIONS.map((opt) => (
                <button
                  key={String(opt.value)}
                  type="button"
                  className={defaultTreeLevel === opt.value ? 'active' : ''}
                  onClick={() => onChangeDefaultTreeLevel(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="shortcut-hint">
            点击任意按键标签后直接按下新快捷键（支持单键如 <code>1</code>、<code>2</code> 或组合键如{' '}
            <code>Alt+1</code>）；按 <code>Backspace</code> 可清空。在输入框或编辑器内打字时单键快捷键会自动暂停。
            目录行按住 <code>Alt</code> 点击可递归展开/收起整个子目录。
          </div>

          {conflictMsg && <div className="shortcut-notice">{conflictMsg}</div>}

          <div className="shortcut-section-title">左侧目录树</div>
          <div className="shortcut-list">{treeItems.map(renderRow)}</div>

          <div className="shortcut-section-title">导航与面板</div>
          <div className="shortcut-list">{navItems.map(renderRow)}</div>
        </div>

        <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              onChangeShortcuts({ ...DEFAULT_SHORTCUTS });
              onChangeDefaultTreeLevel(0);
              setRecording(null);
              setConflictMsg('已恢复默认快捷键与默认展开设置');
            }}
          >
            <RotateCcw size={13} /> 恢复默认
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
};
