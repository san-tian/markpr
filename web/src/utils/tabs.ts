import { resolveProvider } from '../api';
import type { SidebarTab } from '../components/Sidebar';
import type {
  DiffResult,
  FileResponse,
  ForgeProvider,
  GiteaBranch,
  GiteaConnection,
  GiteaIssue,
  GiteaPullRequest,
  GiteaRepo,
  PullDetailResponse,
  PullDiffResponse,
  TreeEntry,
  UnifiedAnnotation,
} from '../types';
import type { CenterMode } from './navigation';
import type { TreeExpandLevel } from './shortcuts';

export interface WorkspaceTab {
  id: string;
  conn: GiteaConnection;
  provider: ForgeProvider;
  userLogin: string;
  serverVersion: string;
  repoFullName: string;
  repoPrivate?: boolean;
  branch: string;
  path: string | null;
  prNumber: number | null;
  mode: CenterMode;
  split?: boolean;
  roundBaseSha?: string;
  sidebarTab: SidebarTab;
}

export interface TabSessionSnapshot {
  repos: GiteaRepo[];
  selectedRepo: GiteaRepo | null;
  branches: GiteaBranch[];
  currentBranch: string;
  tree: TreeEntry[];
  treeContextKey: string;
  pulls: GiteaPullRequest[];
  issues: GiteaIssue[];
  activePrDetail: PullDetailResponse | null;
  pullDiff: PullDiffResponse | null;
  roundBaseSha: string;
  prSplitPreview: boolean;
  activeFilePath: string | null;
  fileData: FileResponse | null;
  editorText: string;
  draftDiff: DiffResult | null;
  annotations: UnifiedAnnotation[];
  agentPrompt: string;
  sidebarTab: SidebarTab;
  mode: CenterMode;
  collapsedDirs: Record<string, boolean>;
  activeTreeLevel: TreeExpandLevel | null;
  isDirty: boolean;
}

const STORAGE_TABS_KEY = 'markpr:tabs:v1';
const PROFILE_KEY_PREFIX = 'markpr:connection:profile:';
const MAX_TABS = 24;

export function createTabId(): string {
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function normalizeConnUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function connectionKey(conn: GiteaConnection): string {
  const prov = resolveProvider(conn);
  const url = normalizeConnUrl(conn.url || '');
  // Hash/length tag rather than raw token to compare auth identity safely
  const tokSig = conn.token ? `${conn.token.length}:${conn.token.slice(0, 4)}:${conn.token.slice(-4)}` : 'default';
  return `${prov}|${url}|${tokSig}`;
}

export function loadSavedProfile(provider: ForgeProvider): { url?: string; token?: string } {
  try {
    const raw = localStorage.getItem(`${PROFILE_KEY_PREFIX}${provider}:v1`);
    if (raw) return JSON.parse(raw) as { url?: string; token?: string };
  } catch {
    // ignore
  }
  return {};
}

export function saveProfile(provider: ForgeProvider, url: string, token: string): void {
  try {
    localStorage.setItem(`${PROFILE_KEY_PREFIX}${provider}:v1`, JSON.stringify({ url, token }));
  } catch {
    // ignore
  }
}

export function loadSavedTabs(): { tabs: WorkspaceTab[]; activeTabId: string | null } {
  try {
    const raw = localStorage.getItem(STORAGE_TABS_KEY);
    if (!raw) return { tabs: [], activeTabId: null };
    const parsed = JSON.parse(raw) as {
      tabs?: WorkspaceTab[];
      activeTabId?: string | null;
    };
    const valid = Array.isArray(parsed.tabs)
      ? parsed.tabs
          .filter(
            (t): t is WorkspaceTab =>
              Boolean(t) &&
              typeof t.id === 'string' &&
              typeof t.repoFullName === 'string' &&
              t.repoFullName.includes('/') &&
              Boolean(t.conn) &&
              typeof t.conn.url === 'string',
          )
          .slice(0, MAX_TABS)
          .map((t) => ({
            ...t,
            provider: t.provider === 'github' ? ('github' as ForgeProvider) : resolveProvider(t.conn),
            branch: t.branch || 'main',
            path: t.path ?? null,
            prNumber: typeof t.prNumber === 'number' && t.prNumber > 0 ? t.prNumber : null,
            mode: (t.mode === 'edit' || t.mode === 'diff' ? t.mode : 'read') as CenterMode,
            sidebarTab: (t.sidebarTab || 'files') as SidebarTab,
          }))
      : [];
    const activeTabId =
      parsed.activeTabId && valid.some((t) => t.id === parsed.activeTabId)
        ? parsed.activeTabId
        : (valid[0]?.id ?? null);
    return { tabs: valid, activeTabId };
  } catch {
    return { tabs: [], activeTabId: null };
  }
}

export function saveTabs(tabs: WorkspaceTab[], activeTabId: string | null): void {
  try {
    const trimmed = tabs.slice(0, MAX_TABS);
    localStorage.setItem(
      STORAGE_TABS_KEY,
      JSON.stringify({ tabs: trimmed, activeTabId }),
    );
  } catch {
    // ignore storage quota errors
  }
}

export function parseRepoInput(raw: string): {
  fullName: string;
  detectedProvider?: ForgeProvider;
  detectedOrigin?: string;
} | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Accept full GitHub / Gitea URLs as well as plain owner/repo
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const segs = u.pathname
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean);
      if (segs.length >= 2) {
        const owner = segs[0];
        const repo = segs[1].replace(/\.git$/i, '');
        const host = u.hostname.toLowerCase();
        const isGh = host === 'github.com' || host === 'www.github.com';
        return {
          fullName: `${owner}/${repo}`,
          detectedProvider: isGh ? 'github' : undefined,
          detectedOrigin: u.origin,
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  const clean = trimmed.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  const parts = clean.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  return { fullName: `${parts[0]}/${parts[1]}` };
}

export function getTabDisplayParts(
  tab: WorkspaceTab,
  allTabs: WorkspaceTab[],
): {
  repoLabel: string;
  contextLabel: string | null;
  tooltip: string;
} {
  const [, shortName = tab.repoFullName] = tab.repoFullName.split('/');
  // Disambiguate with owner/repo if another open tab shares the same repo short name under a different owner
  const duplicateShortName = allTabs.some(
    (other) =>
      other.id !== tab.id &&
      other.repoFullName.toLowerCase() !== tab.repoFullName.toLowerCase() &&
      (other.repoFullName.split('/')[1] || '').toLowerCase() === shortName.toLowerCase(),
  );
  const repoLabel = duplicateShortName ? tab.repoFullName : shortName;

  let contextLabel: string | null = null;
  if (tab.prNumber) {
    contextLabel = `PR #${tab.prNumber}`;
  } else if (tab.path) {
    contextLabel = tab.path.split('/').pop() || tab.path;
  } else if (tab.branch && tab.branch !== 'main' && tab.branch !== 'master') {
    contextLabel = tab.branch;
  }

  const providerName = tab.provider === 'github' ? 'GitHub' : 'Gitea';
  const locPart = tab.prNumber
    ? ` · PR #${tab.prNumber}${tab.path ? ` (${tab.path})` : ''}`
    : tab.path
      ? ` / ${tab.path} (${tab.branch})`
      : ` (${tab.branch})`;
  const tooltip = `[${providerName}] ${tab.repoFullName}${locPart}\n点击切换 · 中键关闭 · 拖动排序`;

  return { repoLabel, contextLabel, tooltip };
}
