export type TreeExpandLevel = 0 | 1 | 2 | 3 | 4 | 'all';

export type ShortcutAction =
  | 'collapseAll'
  | 'expand1'
  | 'expand2'
  | 'expand3'
  | 'expand4'
  | 'expandAll'
  | 'expandStep'
  | 'collapseStep'
  | 'revealActive'
  | 'focusSearch'
  | 'toggleLeft'
  | 'toggleRight'
  | 'openHelp';

export type ShortcutMap = Record<ShortcutAction, string>;

export interface ShortcutMeta {
  action: ShortcutAction;
  label: string;
  group: 'tree' | 'nav';
  description: string;
}

export const SHORTCUT_META: ShortcutMeta[] = [
  { action: 'collapseAll', label: '全部收起（仅根目录）', group: 'tree', description: '折叠所有目录，只显示顶层文件与文件夹' },
  { action: 'expand1', label: '展开至 1 级', group: 'tree', description: '展开顶层目录，收起更深子目录' },
  { action: 'expand2', label: '展开至 2 级', group: 'tree', description: '展开前 2 级目录' },
  { action: 'expand3', label: '展开至 3 级', group: 'tree', description: '展开前 3 级目录' },
  { action: 'expand4', label: '展开至 4 级', group: 'tree', description: '展开前 4 级目录' },
  { action: 'expandAll', label: '全部展开', group: 'tree', description: '展开所有层级的目录' },
  { action: 'expandStep', label: '逐级展开（+1 级）', group: 'tree', description: '在当前展开深度基础上多展开一级' },
  { action: 'collapseStep', label: '逐级收起（-1 级）', group: 'tree', description: '在当前展开深度基础上收起一级' },
  { action: 'revealActive', label: '定位当前文档', group: 'tree', description: '展开当前打开文档的父目录并滚动到可见位置' },
  { action: 'focusSearch', label: '搜索文档路径', group: 'nav', description: '聚焦左侧文档路径筛选输入框' },
  { action: 'toggleLeft', label: '切换左侧文档栏', group: 'nav', description: '折叠或展开左侧导航面板' },
  { action: 'toggleRight', label: '切换右侧批注栏', group: 'nav', description: '折叠或展开右侧批注暂存区' },
  { action: 'openHelp', label: '快捷键设置', group: 'nav', description: '打开快捷键说明与自定义设置弹窗' },
];

export const DEFAULT_SHORTCUTS: ShortcutMap = {
  collapseAll: '0',
  expand1: '1',
  expand2: '2',
  expand3: '3',
  expand4: '4',
  expandAll: '9',
  expandStep: '=',
  collapseStep: '-',
  revealActive: 'l',
  focusSearch: '/',
  toggleLeft: '[',
  toggleRight: ']',
  openHelp: '?',
};

const STORAGE_SHORTCUTS_KEY = 'markpr:shortcuts:v1';
const STORAGE_DEFAULT_LEVEL_KEY = 'markpr:treeDefaultLevel:v1';

export function loadShortcuts(): ShortcutMap {
  try {
    const raw = localStorage.getItem(STORAGE_SHORTCUTS_KEY);
    if (!raw) return { ...DEFAULT_SHORTCUTS };
    const parsed = JSON.parse(raw) as Partial<ShortcutMap>;
    const merged: ShortcutMap = { ...DEFAULT_SHORTCUTS };
    for (const meta of SHORTCUT_META) {
      const val = parsed[meta.action];
      if (typeof val === 'string') {
        merged[meta.action] = val;
      }
    }
    return merged;
  } catch {
    return { ...DEFAULT_SHORTCUTS };
  }
}

export function saveShortcuts(map: ShortcutMap): void {
  try {
    localStorage.setItem(STORAGE_SHORTCUTS_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

export function loadDefaultTreeLevel(): TreeExpandLevel {
  try {
    const raw = localStorage.getItem(STORAGE_DEFAULT_LEVEL_KEY);
    if (raw === 'all') return 'all';
    if (raw === '0' || raw === '1' || raw === '2' || raw === '3' || raw === '4') {
      return Number(raw) as TreeExpandLevel;
    }
  } catch {
    // ignore
  }
  // Default to collapsed root (level 0) so large repos stay tidy on load
  return 0;
}

export function saveDefaultTreeLevel(level: TreeExpandLevel): void {
  try {
    localStorage.setItem(STORAGE_DEFAULT_LEVEL_KEY, String(level));
  } catch {
    // ignore
  }
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  if (target.closest('.cm-editor, .cm-content, [contenteditable="true"]')) return true;
  return false;
}

const MODIFIER_ONLY_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'OS']);

/**
 * Convert a KeyboardEvent into a canonical shortcut string such as `1`, `Alt+2`, `Shift+E`, `/`, `?`.
 * Uses `e.code` for digits and letters when modifiers are held so macOS Option+Digit (`¡`, `™`, ...)
 * resolves reliably to `Alt+1`, `Alt+2`, etc.
 */
export function eventToShortcut(e: KeyboardEvent): string | null {
  if (e.isComposing || e.keyCode === 229) return null;
  if (MODIFIER_ONLY_KEYS.has(e.key)) return null;

  const mods: string[] = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.metaKey) mods.push('Meta');
  if (e.altKey) mods.push('Alt');

  let keyName = '';

  // Digits: use physical code when modifiers (like macOS Option) alter e.key
  if (/^Digit[0-9]$/.test(e.code) && (e.altKey || e.ctrlKey || e.metaKey || !e.shiftKey)) {
    keyName = e.code.slice(5);
    if (e.shiftKey) mods.push('Shift');
  } else if (/^Key[A-Z]$/.test(e.code)) {
    const ch = e.code.slice(3).toLowerCase();
    if (e.shiftKey) {
      mods.push('Shift');
      keyName = ch.toUpperCase();
    } else {
      keyName = ch;
    }
  } else {
    const raw = e.key;
    if (!raw || raw === 'Unidentified' || raw === 'Dead') return null;
    if (raw === ' ') {
      keyName = 'Space';
      if (e.shiftKey) mods.push('Shift');
    } else if (raw.length === 1) {
      // Shifted punctuation like `?`, `+`, `{` already encodes Shift in `e.key`
      keyName = raw;
    } else {
      keyName = raw;
      if (e.shiftKey) mods.push('Shift');
    }
  }

  return mods.length > 0 ? `${mods.join('+')}+${keyName}` : keyName;
}

/**
 * Check whether a KeyboardEvent matches a configured shortcut string.
 * Also supports `Alt+<digit>` as an ergonomic fallback when the action is bound to a bare digit
 * (unless that `Alt+<digit>` is explicitly bound to another action), and `+` when bound to `=`.
 */
export function matchShortcutAction(
  e: KeyboardEvent,
  shortcuts: ShortcutMap,
): ShortcutAction | null {
  const combo = eventToShortcut(e);
  if (!combo) return null;

  // Exact match first
  for (const meta of SHORTCUT_META) {
    const bound = shortcuts[meta.action];
    if (bound && bound === combo) {
      return meta.action;
    }
  }

  // Ergonomic fallbacks:
  // 1) Pressing `+` (Shift+=) triggers `=` when nothing is explicitly bound to `+`
  if (combo === '+') {
    for (const meta of SHORTCUT_META) {
      if (shortcuts[meta.action] === '=') {
        return meta.action;
      }
    }
  }
  // 2) Pressing `Alt+0..9` triggers bare `0..9` binding when nothing is bound to `Alt+<d>`
  if (/^Alt\+[0-9]$/.test(combo)) {
    const digit = combo.slice(4);
    for (const meta of SHORTCUT_META) {
      if (shortcuts[meta.action] === digit) {
        return meta.action;
      }
    }
  }

  return null;
}

export function formatShortcutLabel(combo: string): string {
  if (!combo) return '未设置';
  const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
  return combo
    .replace(/\bMeta\+/g, isMac ? '⌘' : 'Win+')
    .replace(/\bAlt\+/g, isMac ? '⌥' : 'Alt+')
    .replace(/\bCtrl\+/g, isMac ? '⌃' : 'Ctrl+')
    .replace(/\bShift\+/g, isMac ? '⇧' : 'Shift+');
}

export function formatLevelLabel(level: TreeExpandLevel): string {
  if (level === 'all') return '全部展开';
  if (level === 0) return '全部收起（仅根目录）';
  return `展开至 ${level} 级`;
}

export function dirDepth(dirPath: string): number {
  if (!dirPath) return 0;
  return dirPath.split('/').length - 1;
}

/**
 * Given all directory paths in the repo tree and a target expand level,
 * return the `collapsedDirs` map where `true` means collapsed.
 * - `level === 'all'` => all dirs expanded (`{}`)
 * - `level === 0` => all dirs collapsed (`depth >= 0`)
 * - `level === N` => dirs at `depth < N` expanded, `depth >= N` collapsed
 */
export function buildCollapsedMapForLevel(
  dirPaths: string[],
  level: TreeExpandLevel,
): Record<string, boolean> {
  if (level === 'all') return {};
  const collapsed: Record<string, boolean> = {};
  for (const p of dirPaths) {
    if (dirDepth(p) >= level) {
      collapsed[p] = true;
    }
  }
  return collapsed;
}

/**
 * Return all ancestor directory paths for a file path, e.g.
 * `"a/b/c.md"` => `["a", "a/b"]`.
 */
export function getAncestorDirs(filePath: string): string[] {
  const parts = filePath.replace(/^\/+/, '').split('/');
  if (parts.length <= 1) return [];
  const out: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    out.push(parts.slice(0, i).join('/'));
  }
  return out;
}
