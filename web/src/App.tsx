import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Check,
  CheckCircle2,
  Columns2,
  ExternalLink,
  Eye,
  FileDiff,
  GitMerge,
  GitPullRequest,
  Keyboard,
  Link2,
  MessageSquareWarning,
  Moon,
  PanelLeft,
  PanelRight,
  Pencil,
  RefreshCw,
  Save,
  Share2,
  Sun,
} from 'lucide-react';
import { api, detectProviderFromUrl, resolveProvider } from './api';
import { AnnotationRail, type RailTab } from './components/AnnotationRail';
import { CommitPrModal } from './components/CommitPrModal';
import { ConnectModal } from './components/ConnectModal';
import { DiffViewer } from './components/DiffViewer';
import { HtmlReader } from './components/HtmlReader';
import { LatexReader } from './components/LatexReader';
import { MarkdownEditor } from './components/MarkdownEditor';
import { MarkdownReader } from './components/MarkdownReader';
import { NewFileModal } from './components/NewFileModal';
import { RepoTabBar } from './components/RepoTabBar';
import { ShortcutsModal } from './components/ShortcutsModal';
import { Sidebar, type SidebarTab } from './components/Sidebar';
import { copyTextToClipboard } from './utils/clipboard';
import { isHtmlPath } from './utils/htmlPreview';
import {
  buildAbsoluteLocationUrl,
  buildLocationUrl,
  formatDocumentTitle,
  loadLastLocation,
  loadRepoLastLocation,
  parseLocationFromUrl,
  saveLastLocation,
  type CenterMode,
  type NavLocation,
} from './utils/navigation';
import {
  buildCollapsedMapForLevel,
  dirDepth,
  formatLevelLabel,
  formatShortcutLabel,
  getAncestorDirs,
  isEditableTarget,
  loadDefaultTreeLevel,
  loadShortcuts,
  matchShortcutAction,
  saveDefaultTreeLevel,
  saveShortcuts,
  type ShortcutMap,
  type TreeExpandLevel,
} from './utils/shortcuts';
import {
  connectionKey,
  createTabId,
  loadSavedTabs,
  saveTabs,
  type TabSessionSnapshot,
  type WorkspaceTab,
} from './utils/tabs';
import type {
  DiffResult,
  FileResponse,
  ForgeProvider,
  GiteaBranch,
  GiteaConnection,
  GiteaIssue,
  GiteaPullRequest,
  GiteaRepo,
  GiteaUser,
  PullDetailResponse,
  PullDiffResponse,
  SelectionDraft,
  ServerConfig,
  StagedAnnotation,
  TreeEntry,
  UnifiedAnnotation,
} from './types';

const STORAGE_CONN_KEY = 'markpr:connection:v1';
const STORAGE_THEME_KEY = 'markpr:theme:v1';
const STORAGE_REPO_KEY = 'markpr:lastRepo:v1';

function draftStorageKey(repoFull: string, ref: string, path: string): string {
  return `markpr:draft:${repoFull}:${ref}:${path}`;
}

function stagedStorageKey(repoFull: string, path: string): string {
  return `markpr:staged:${repoFull}:${path}`;
}

export default function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = localStorage.getItem(STORAGE_THEME_KEY);
    return saved === 'dark' ? 'dark' : 'light';
  });

  const [serverConfig, setServerConfig] = useState<ServerConfig | null>(null);
  const [conn, setConn] = useState<GiteaConnection>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_CONN_KEY);
      if (raw) return JSON.parse(raw) as GiteaConnection;
    } catch {
      // ignore
    }
    return { url: '', token: '' };
  });
  const [user, setUser] = useState<GiteaUser | null>(null);
  const [provider, setProvider] = useState<ForgeProvider>(() => resolveProvider(conn));
  const [giteaVersion, setGiteaVersion] = useState<string>('');
  const [showConnectModal, setShowConnectModal] = useState(false);
  const [connectModalOpts, setConnectModalOpts] = useState<{
    defaultProvider?: ForgeProvider;
    openInNewTab?: boolean;
  }>({});
  const providerLabel = provider === 'github' ? 'GitHub' : 'Gitea';

  // Multi-repository workspace tabs (supports multiple Gitea & GitHub repos simultaneously)
  const initialSavedTabs = useMemo(() => loadSavedTabs(), []);
  const [tabs, setTabs] = useState<WorkspaceTab[]>(initialSavedTabs.tabs);
  const [activeTabId, setActiveTabId] = useState<string | null>(initialSavedTabs.activeTabId);
  const [switchingTabId, setSwitchingTabId] = useState<string | null>(null);
  const [tabPickerTriggerNonce, setTabPickerTriggerNonce] = useState(0);
  const tabCacheRef = useRef<Map<string, TabSessionSnapshot>>(new Map());
  const activeCookieConnKeyRef = useRef<string>('');

  // Navigation state
  const [showLeft, setShowLeft] = useState(true);
  const [showRight, setShowRight] = useState(true);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('files');
  const [mode, setMode] = useState<CenterMode>('read');

  // Tree collapse/expand & customizable keyboard shortcuts
  const [shortcuts, setShortcuts] = useState<ShortcutMap>(() => loadShortcuts());
  const [defaultTreeLevel, setDefaultTreeLevel] = useState<TreeExpandLevel>(() =>
    loadDefaultTreeLevel(),
  );
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [activeTreeLevel, setActiveTreeLevel] = useState<TreeExpandLevel | null>(() =>
    loadDefaultTreeLevel(),
  );
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);
  const [revealNonce, setRevealNonce] = useState(0);
  const [focusSearchNonce, setFocusSearchNonce] = useState(0);
  const initializedTreeKeyRef = useRef<string>('');

  // Repo state
  const [repos, setRepos] = useState<GiteaRepo[]>([]);
  const [selectedRepo, setSelectedRepo] = useState<GiteaRepo | null>(null);
  const [branches, setBranches] = useState<GiteaBranch[]>([]);
  const [currentBranch, setCurrentBranch] = useState<string>('main');
  const [tree, setTree] = useState<TreeEntry[]>([]);
  const [treeContextKey, setTreeContextKey] = useState<string>('');
  const [pulls, setPulls] = useState<GiteaPullRequest[]>([]);
  const [issues, setIssues] = useState<GiteaIssue[]>([]);
  const [loadingRepo, setLoadingRepo] = useState(false);

  // Active PR state
  const [activePrDetail, setActivePrDetail] = useState<PullDetailResponse | null>(null);
  const [pullDiff, setPullDiff] = useState<PullDiffResponse | null>(null);
  const [roundBaseSha, setRoundBaseSha] = useState<string>('');
  const [prSplitPreview, setPrSplitPreview] = useState(false);
  const [refreshingPr, setRefreshingPr] = useState(false);
  const lastAutoSyncRef = useRef<number>(0);

  // Active document state
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [fileData, setFileData] = useState<FileResponse | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [navigating, setNavigating] = useState(false);
  const lastSyncedNavKeyRef = useRef<string>('');
  const applyingPopstateRef = useRef(false);
  const pendingRevealPathRef = useRef<string | null>(null);
  const navSeqRef = useRef(0);
  const [editorText, setEditorText] = useState<string>('');
  const [draftDiff, setDraftDiff] = useState<DiffResult | null>(null);
  const [jumpToLine, setJumpToLine] = useState<number | null>(null);
  const [focusedLine, setFocusedLine] = useState<number | null>(null);
  const [focusedHeading, setFocusedHeading] = useState<{
    id?: string;
    text: string;
    nonce: number;
  } | null>(null);

  // Annotations & Staging Area
  const [annotations, setAnnotations] = useState<UnifiedAnnotation[]>([]);
  const [agentPrompt, setAgentPrompt] = useState<string>('');
  const [stagedAnnotations, setStagedAnnotations] = useState<StagedAnnotation[]>([]);
  const [railTab, setRailTab] = useState<RailTab>('staging');

  // Modals & toast
  const [commitModalMode, setCommitModalMode] = useState<'pr' | 'direct' | null>(null);
  const [showNewFileModal, setShowNewFileModal] = useState(false);
  const [toast, setToast] = useState<{
    id: number;
    message: string;
    tone: 'info' | 'success' | 'error';
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const notify = useCallback((msg: string, tone: 'info' | 'success' | 'error' = 'info') => {
    if (toastTimerRef.current) {
      window.clearTimeout(toastTimerRef.current);
    }
    const id = Date.now();
    setToast({ id, message: msg, tone });
    toastTimerRef.current = window.setTimeout(() => {
      setToast((prev) => (prev && prev.id === id ? null : prev));
      toastTimerRef.current = null;
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(STORAGE_THEME_KEY, theme);
  }, [theme]);

  const expandAncestorsForPath = useCallback((path: string) => {
    const ancestors = getAncestorDirs(path);
    if (ancestors.length > 0) {
      setCollapsedDirs((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const anc of ancestors) {
          if (next[anc]) {
            delete next[anc];
            changed = true;
          }
        }
        if (changed) setActiveTreeLevel(null);
        return changed ? next : prev;
      });
    }
    setRevealNonce((n) => n + 1);
  }, []);

  const loadRepoData = useCallback(
    async (c: GiteaConnection, repo: GiteaRepo, preferredBranch?: string) => {
      setLoadingRepo(true);
      try {
        const owner = repo.owner.login;
        const name = repo.name;
        const targetBranch = preferredBranch || repo.default_branch || 'main';
        const [brRes, initialTreeRes, prRes, issRes] = await Promise.all([
          api.listBranches(c, owner, name),
          api.getTree(c, owner, name, targetBranch).catch(() => ({ ref: targetBranch, entries: [] })),
          api.listPulls(c, owner, name, 'open'),
          api.listIssues(c, owner, name, 'open'),
        ]);
        let treeRes = initialTreeRes;
        if (
          preferredBranch &&
          treeRes.entries.length === 0 &&
          brRes.branches.length > 0 &&
          !brRes.branches.some((b) => b.name === targetBranch)
        ) {
          const fallbackBranch = repo.default_branch || brRes.branches[0].name;
          treeRes = await api
            .getTree(c, owner, name, fallbackBranch)
            .catch(() => ({ ref: fallbackBranch, entries: [] }));
        }
        setBranches(brRes.branches);
        const resolvedBranch = treeRes.ref || targetBranch;
        setCurrentBranch(resolvedBranch);
        setTree(treeRes.entries);
        setTreeContextKey(`${repo.full_name}:${resolvedBranch}`);
        setPulls(prRes.pulls);
        setIssues(issRes.issues);
        return {
          resolvedBranch,
          entries: treeRes.entries,
          pulls: prRes.pulls,
          issues: issRes.issues,
        };
      } catch (err) {
        notify(err instanceof Error ? err.message : '加载仓库失败');
        return null;
      } finally {
        setLoadingRepo(false);
      }
    },
    [notify],
  );

  const loadAnnotations = useCallback(
    async (
      repo: GiteaRepo,
      path: string | null,
      prNum?: number,
      ref?: string,
      connOverride?: GiteaConnection,
    ) => {
      try {
        const res = await api.getAnnotations(connOverride ?? conn, repo.owner.login, repo.name, {
          path: path ?? undefined,
          pr: prNum,
          ref,
        });
        setAnnotations(res.annotations);
        setAgentPrompt(res.agent_prompt);
      } catch {
        setAnnotations([]);
        setAgentPrompt('');
      }
    },
    [conn],
  );

  const openFile = useCallback(
    async (
      repo: GiteaRepo,
      path: string,
      ref: string,
      prNumber?: number,
      opts?: { silent?: boolean; connOverride?: GiteaConnection; reveal?: boolean },
    ): Promise<boolean> => {
      setLoadingFile(true);
      try {
        const activeConn = opts?.connOverride ?? conn;
        const res = await api.getFile(activeConn, repo.owner.login, repo.name, path, ref);
        setActiveFilePath(path);
        setFileData(res);
        const savedDraft = localStorage.getItem(draftStorageKey(repo.full_name, ref, path));
        setEditorText(savedDraft ?? res.file.content);
        setDraftDiff(null);
        if (opts?.reveal) {
          expandAncestorsForPath(path);
        }
        await loadAnnotations(repo, path, prNumber, ref, activeConn);
        return true;
      } catch (err) {
        if (!opts?.silent) {
          notify(err instanceof Error ? err.message : '读取文件失败');
        }
        return false;
      } finally {
        setLoadingFile(false);
      }
    },
    [conn, expandAncestorsForPath, loadAnnotations, notify],
  );

  const openPrFile = useCallback(
    async (
      repo: GiteaRepo,
      prDetail: PullDetailResponse,
      path: string,
      customBaseSha?: string,
      preserveMode?: boolean,
      opts?: { silent?: boolean; connOverride?: GiteaConnection },
    ): Promise<boolean> => {
      setLoadingFile(true);
      try {
        const activeConn = opts?.connOverride ?? conn;
        const diffRes = await api.getPullFileDiff(
          activeConn,
          repo.owner.login,
          repo.name,
          prDetail.pr.number,
          path,
          customBaseSha || undefined,
        );
        setActiveFilePath(path);
        setPullDiff(diffRes);
        const fileUrlSeg = resolveProvider(activeConn) === 'github' ? 'blob' : 'src/branch';
        setFileData({
          file: {
            name: path.split('/').pop() || path,
            path,
            sha: diffRes.new_sha,
            size: diffRes.new_content.length,
            html_url: `${repo.html_url}/${fileUrlSeg}/${encodeURIComponent(diffRes.head_branch)}/${path}`,
            content: diffRes.new_content,
          },
          is_markdown: /\.(md|markdown|mdx|mkd)$/i.test(path),
          is_latex: diffRes.is_latex ?? /\.(tex|latex)$/i.test(path),
          is_html: diffRes.is_html ?? isHtmlPath(path),
          rendered: diffRes.rendered_new,
          latex_toc: diffRes.latex_toc ?? null,
          html_toc: diffRes.html_toc ?? null,
        });
        const savedDraft = localStorage.getItem(
          draftStorageKey(repo.full_name, diffRes.head_branch, path),
        );
        setEditorText(savedDraft ?? diffRes.new_content);
        if (!preserveMode) {
          setMode('diff');
        }
        await loadAnnotations(repo, path, prDetail.pr.number, diffRes.head_ref, activeConn);
        return true;
      } catch (err) {
        if (!opts?.silent) {
          notify(err instanceof Error ? err.message : '加载 PR 文件 Diff 失败');
        }
        return false;
      } finally {
        setLoadingFile(false);
      }
    },
    [conn, loadAnnotations, notify],
  );

  const restoreLocationInRepo = useCallback(
    async (
      c: GiteaConnection,
      repo: GiteaRepo,
      target: NavLocation | null,
      opts: { fromUrl: boolean; seq: number },
    ) => {
      pendingRevealPathRef.current = !target?.pr && target?.path ? target.path : null;
      const loaded = await loadRepoData(c, repo, target?.ref);
      if (!loaded || navSeqRef.current !== opts.seq) return;

      if (target?.pr) {
        try {
          const detail = await api.getPullDetail(c, repo.owner.login, repo.name, target.pr);
          if (navSeqRef.current !== opts.seq) return;
          const targetBase = target.base || '';
          const targetSplit = Boolean(target.split) && (target.mode ?? 'diff') === 'diff';
          setActivePrDetail(detail);
          setRoundBaseSha(targetBase);
          setPrSplitPreview(targetSplit);
          setSidebarTab('pulls');
          const fallbackPrPath =
            detail.files.find((f) => /\.(tex|latex|md|markdown|html|htm)$/i.test(f.filename))
              ?.filename ||
            detail.files.find((f) => !/\.(png|jpe?g|gif|webp|bmp|svg|pdf|zip)$/i.test(f.filename))
              ?.filename ||
            detail.files[0]?.filename;
          const targetPath = target.path || fallbackPrPath;
          if (targetPath) {
            let ok = await openPrFile(
              repo,
              detail,
              targetPath,
              targetBase || undefined,
              true,
              {
                silent: !opts.fromUrl || Boolean(target.path && target.path !== fallbackPrPath),
                connOverride: c,
              },
            );
            if (!ok && target.path && fallbackPrPath && fallbackPrPath !== target.path && navSeqRef.current === opts.seq) {
              ok = await openPrFile(
                repo,
                detail,
                fallbackPrPath,
                targetBase || undefined,
                true,
                { silent: !opts.fromUrl, connOverride: c },
              );
            }
            if (ok && navSeqRef.current === opts.seq) {
              const resolvedMode = target.mode ?? 'diff';
              setMode(resolvedMode);
              if (target.line) {
                if (resolvedMode === 'edit') {
                  setJumpToLine(target.line);
                } else {
                  setFocusedLine(target.line);
                }
              }
            }
          } else {
            setActiveFilePath(null);
            setFileData(null);
            setPullDiff(null);
            setMode(target.mode ?? 'diff');
            await loadAnnotations(repo, null, detail.pr.number, undefined, c);
          }
          return;
        } catch {
          if (navSeqRef.current !== opts.seq) return;
          if (opts.fromUrl) {
            notify(`无法恢复 PR #${target.pr}（可能已删除或无权访问）`);
          }
        }
      }

      setActivePrDetail(null);
      setPullDiff(null);
      setRoundBaseSha('');
      setPrSplitPreview(false);
      setSidebarTab('files');

      if (target?.path) {
        pendingRevealPathRef.current = target.path;
        const ok = await openFile(repo, target.path, loaded.resolvedBranch, undefined, {
          silent: !opts.fromUrl,
          connOverride: c,
          reveal: true,
        });
        if (navSeqRef.current !== opts.seq) return;
        if (ok) {
          const resolvedMode = target.mode === 'edit' ? 'edit' : 'read';
          setMode(resolvedMode);
          if (target.line) {
            if (resolvedMode === 'edit') {
              setJumpToLine(target.line);
            } else {
              setFocusedLine(target.line);
            }
          }
          return;
        }
        pendingRevealPathRef.current = null;
      }

      setActiveFilePath(null);
      setFileData(null);
      setDraftDiff(null);
      setAnnotations([]);
      setMode('read');
    },
    [loadRepoData, openPrFile, openFile, loadAnnotations, notify],
  );

  const ensureSessionCookie = useCallback(async (targetConn: GiteaConnection) => {
    const key = connectionKey(targetConn);
    if (activeCookieConnKeyRef.current === key) return null;
    const res = await api.getMe(targetConn);
    activeCookieConnKeyRef.current = key;
    return res;
  }, []);

  const clearWorkspaceContent = useCallback(() => {
    setBranches([]);
    setTree([]);
    setTreeContextKey('');
    setPulls([]);
    setIssues([]);
    setActivePrDetail(null);
    setPullDiff(null);
    setRoundBaseSha('');
    setPrSplitPreview(false);
    setActiveFilePath(null);
    setFileData(null);
    setEditorText('');
    setDraftDiff(null);
    setAnnotations([]);
    setAgentPrompt('');
    setMode('read');
    setSidebarTab('files');
  }, []);

  const captureCurrentTabSnapshot = useCallback((): TabSessionSnapshot => {
    const dirtyNow = !!fileData && editorText !== (fileData.file.content ?? '');
    return {
      repos,
      selectedRepo,
      branches,
      currentBranch,
      tree,
      treeContextKey,
      pulls,
      issues,
      activePrDetail,
      pullDiff,
      roundBaseSha,
      prSplitPreview,
      activeFilePath,
      fileData,
      editorText,
      draftDiff,
      annotations,
      agentPrompt,
      sidebarTab,
      mode,
      collapsedDirs,
      activeTreeLevel,
      isDirty: dirtyNow,
    };
  }, [
    repos,
    selectedRepo,
    branches,
    currentBranch,
    tree,
    treeContextKey,
    pulls,
    issues,
    activePrDetail,
    pullDiff,
    roundBaseSha,
    prSplitPreview,
    activeFilePath,
    fileData,
    editorText,
    draftDiff,
    annotations,
    agentPrompt,
    sidebarTab,
    mode,
    collapsedDirs,
    activeTreeLevel,
  ]);

  const applyTabSnapshot = useCallback(
    (tab: WorkspaceTab, snap: TabSessionSnapshot) => {
      initializedTreeKeyRef.current = snap.treeContextKey;
      setConn(tab.conn);
      setProvider(tab.provider);
      setGiteaVersion(tab.serverVersion);
      if (tab.userLogin) {
        setUser((prev) =>
          prev && prev.login === tab.userLogin
            ? prev
            : { id: 0, login: tab.userLogin, full_name: tab.userLogin, avatar_url: '' },
        );
      }
      setRepos(snap.repos);
      setSelectedRepo(snap.selectedRepo);
      setBranches(snap.branches);
      setCurrentBranch(snap.currentBranch);
      setTree(snap.tree);
      setTreeContextKey(snap.treeContextKey);
      setPulls(snap.pulls);
      setIssues(snap.issues);
      setActivePrDetail(snap.activePrDetail);
      setPullDiff(snap.pullDiff);
      setRoundBaseSha(snap.roundBaseSha);
      setPrSplitPreview(snap.prSplitPreview);
      setActiveFilePath(snap.activeFilePath);
      setFileData(snap.fileData);
      setEditorText(snap.editorText);
      setDraftDiff(snap.draftDiff);
      setAnnotations(snap.annotations);
      setAgentPrompt(snap.agentPrompt);
      setSidebarTab(snap.sidebarTab);
      setMode(snap.mode);
      setCollapsedDirs(snap.collapsedDirs);
      setActiveTreeLevel(snap.activeTreeLevel);
    },
    [],
  );

  const hydrateTabFromRemote = useCallback(
    async (
      tab: WorkspaceTab,
      opts: { seq: number; urlOverride?: NavLocation | null; fromUrl?: boolean; knownRepo?: GiteaRepo },
    ) => {
      const targetConn = tab.conn;
      setConn(targetConn);
      setProvider(tab.provider);
      setGiteaVersion(tab.serverVersion);

      const meRes = await ensureSessionCookie(targetConn).catch(() => null);
      if (navSeqRef.current !== opts.seq) return;
      if (meRes) {
        const resolvedProv = meRes.provider ?? tab.provider;
        setProvider(resolvedProv);
        setUser(meRes.user);
        setGiteaVersion(meRes.server_version || meRes.gitea_version);
      } else if (tab.userLogin) {
        setUser((prev) =>
          prev && prev.login === tab.userLogin
            ? prev
            : { id: 0, login: tab.userLogin, full_name: tab.userLogin, avatar_url: '' },
        );
      }

      let list: GiteaRepo[] = [];
      try {
        const repoRes = await api.listRepos(targetConn);
        list = repoRes.repos;
      } catch {
        list = opts.knownRepo ? [opts.knownRepo] : [];
      }
      if (navSeqRef.current !== opts.seq) return;

      let pick =
        opts.knownRepo ??
        list.find((r) => r.full_name.toLowerCase() === tab.repoFullName.toLowerCase());

      if (!pick && tab.repoFullName.includes('/')) {
        const [owner, name] = tab.repoFullName.split('/');
        try {
          const direct = await api.getRepo(targetConn, owner, name);
          if (navSeqRef.current !== opts.seq) return;
          pick = direct.repo;
        } catch {
          notify(`无法访问仓库 ${tab.repoFullName}`, 'error');
        }
      }

      if (pick && !list.some((r) => r.full_name.toLowerCase() === pick!.full_name.toLowerCase())) {
        list = [pick, ...list];
      }
      setRepos(list);
      if (!pick && list.length > 0) {
        pick = list[0];
      }
      if (!pick) {
        setSelectedRepo(null);
        clearWorkspaceContent();
        return;
      }

      setSelectedRepo(pick);
      clearWorkspaceContent();
      const targetLoc: NavLocation = opts.urlOverride
        ? { ...opts.urlOverride, repo: pick.full_name }
        : {
            repo: pick.full_name,
            ref: tab.prNumber ? undefined : tab.branch || pick.default_branch,
            path: tab.path || undefined,
            pr: tab.prNumber || undefined,
            mode: tab.mode,
            split: tab.split,
            base: tab.roundBaseSha,
          };
      await restoreLocationInRepo(targetConn, pick, targetLoc, {
        fromUrl: Boolean(opts.fromUrl),
        seq: opts.seq,
      });
    },
    [clearWorkspaceContent, ensureSessionCookie, notify, restoreLocationInRepo],
  );

  // Bootstrap once on mount: restore saved multi-repo tabs or auto-connect default instance
  useEffect(() => {
    let cancelled = false;
    const seq = ++navSeqRef.current;

    (async () => {
      try {
        const cfg = await api.getConfig();
        if (cancelled || navSeqRef.current !== seq) return;
        setServerConfig(cfg);

        const urlTarget =
          typeof window !== 'undefined'
            ? parseLocationFromUrl(
                window.location.pathname,
                window.location.search,
                window.location.hash,
              )
            : null;

        const savedState = loadSavedTabs();
        if (savedState.tabs.length > 0) {
          const urlMatchedTab = urlTarget
            ? savedState.tabs.find(
                (t) => t.repoFullName.toLowerCase() === urlTarget.repo.toLowerCase(),
              )
            : undefined;
          const initialTab =
            urlMatchedTab ??
            savedState.tabs.find((t) => t.id === savedState.activeTabId) ??
            savedState.tabs[0];

          try {
            const meRes = await api.getMe(initialTab.conn);
            if (cancelled || navSeqRef.current !== seq) return;
            activeCookieConnKeyRef.current = connectionKey(initialTab.conn);
            const resolvedProv = meRes.provider ?? initialTab.provider;
            const resolvedVer = meRes.server_version || meRes.gitea_version;

            setConn({ ...initialTab.conn, provider: resolvedProv });
            setProvider(resolvedProv);
            setUser(meRes.user);
            setGiteaVersion(resolvedVer);

            if (urlTarget && !urlMatchedTab && urlTarget.repo.includes('/')) {
              const [owner, name] = urlTarget.repo.split('/');
              try {
                const { repo } = await api.getRepo(initialTab.conn, owner, name);
                if (cancelled || navSeqRef.current !== seq) return;
                const extraTab: WorkspaceTab = {
                  id: createTabId(),
                  conn: { ...initialTab.conn, provider: resolvedProv },
                  provider: resolvedProv,
                  userLogin: meRes.user.login,
                  serverVersion: resolvedVer,
                  repoFullName: repo.full_name,
                  repoPrivate: repo.private,
                  branch: urlTarget.ref || repo.default_branch || 'main',
                  path: urlTarget.path ?? null,
                  prNumber: urlTarget.pr ?? null,
                  mode: urlTarget.mode ?? (urlTarget.pr ? 'diff' : 'read'),
                  split: urlTarget.split,
                  roundBaseSha: urlTarget.base,
                  sidebarTab: urlTarget.pr ? 'pulls' : 'files',
                };
                const nextTabs = [...savedState.tabs, extraTab];
                setTabs(nextTabs);
                setActiveTabId(extraTab.id);
                saveTabs(nextTabs, extraTab.id);
                setNavigating(true);
                await hydrateTabFromRemote(extraTab, {
                  seq,
                  urlOverride: urlTarget,
                  fromUrl: true,
                  knownRepo: repo,
                });
                if (!cancelled && navSeqRef.current === seq) {
                  setNavigating(false);
                  setHydrated(true);
                }
                return;
              } catch {
                // Fall through to opening initialTab if URL repo isn't accessible on this connection
              }
            }

            const updatedInitial: WorkspaceTab = {
              ...initialTab,
              provider: resolvedProv,
              userLogin: meRes.user.login,
              serverVersion: resolvedVer,
            };
            const syncedTabs = savedState.tabs.map((t) =>
              t.id === updatedInitial.id ? updatedInitial : t,
            );
            setTabs(syncedTabs);
            setActiveTabId(updatedInitial.id);
            saveTabs(syncedTabs, updatedInitial.id);
            setNavigating(true);
            await hydrateTabFromRemote(updatedInitial, {
              seq,
              urlOverride: urlMatchedTab ? urlTarget : null,
              fromUrl: Boolean(urlMatchedTab),
            });
            if (!cancelled && navSeqRef.current === seq) {
              setNavigating(false);
              setHydrated(true);
            }
            return;
          } catch {
            // Fall through to default auto-connect or connect modal if saved tab token expired
          }
        }

        const effectiveUrl = conn.url || cfg.default_gitea_url;
        const effectiveProvider = conn.provider ?? detectProviderFromUrl(effectiveUrl);
        const effectiveConn: GiteaConnection = {
          url: effectiveUrl,
          token: conn.token,
          provider: effectiveProvider,
        };
        const isDefaultGitea =
          effectiveProvider === 'gitea' &&
          Boolean(cfg.default_gitea_url) &&
          effectiveUrl.trim().replace(/\/+$/, '') ===
            cfg.default_gitea_url.trim().replace(/\/+$/, '');
        const isPublicGithub =
          effectiveProvider === 'github' &&
          /^https?:\/\/(www\.|api\.)?github\.com\/?$/i.test(effectiveUrl.trim());
        const hasFallbackToken =
          (isDefaultGitea && cfg.has_default_token) ||
          (isPublicGithub && Boolean(cfg.has_default_github_token));

        if (effectiveConn.url && (effectiveConn.token || hasFallbackToken)) {
          try {
            const res = await api.getMe(effectiveConn);
            if (cancelled || navSeqRef.current !== seq) return;
            activeCookieConnKeyRef.current = connectionKey(effectiveConn);
            const resolvedProv = res.provider ?? effectiveProvider;
            const resolvedVer = res.server_version || res.gitea_version;
            const finalConn: GiteaConnection = { ...effectiveConn, provider: resolvedProv };

            setConn(finalConn);
            setProvider(resolvedProv);
            setUser(res.user);
            setGiteaVersion(resolvedVer);

            const { repos: fetchedList } = await api.listRepos(finalConn);
            if (cancelled || navSeqRef.current !== seq) return;
            let list = fetchedList;
            const fallbackTarget = urlTarget ?? loadLastLocation();
            const desiredRepoFull = fallbackTarget?.repo || localStorage.getItem(STORAGE_REPO_KEY);

            let pick = desiredRepoFull
              ? list.find((r) => r.full_name.toLowerCase() === desiredRepoFull.toLowerCase())
              : undefined;

            if (!pick && urlTarget && urlTarget.repo.includes('/')) {
              const [owner, name] = urlTarget.repo.split('/');
              if (owner && name) {
                try {
                  const direct = await api.getRepo(finalConn, owner, name);
                  if (cancelled || navSeqRef.current !== seq) return;
                  pick = direct.repo;
                  if (
                    !list.some(
                      (r) => r.full_name.toLowerCase() === direct.repo.full_name.toLowerCase(),
                    )
                  ) {
                    list = [direct.repo, ...list];
                  }
                } catch {
                  notify(`无法访问 URL 指定的仓库 ${urlTarget.repo}`, 'error');
                }
              }
            }

            setRepos(list);
            if (!pick && list.length > 0) {
              pick = list[0];
            }

            if (pick) {
              let targetForRepo: NavLocation | null = null;
              let fromUrl = false;
              if (urlTarget && urlTarget.repo.toLowerCase() === pick.full_name.toLowerCase()) {
                targetForRepo = { ...urlTarget, repo: pick.full_name };
                fromUrl = true;
              } else if (
                fallbackTarget &&
                fallbackTarget.repo.toLowerCase() === pick.full_name.toLowerCase()
              ) {
                targetForRepo = { ...fallbackTarget, repo: pick.full_name };
              } else {
                const perRepo = loadRepoLastLocation(pick.full_name);
                if (perRepo) {
                  targetForRepo = { repo: pick.full_name, ...perRepo };
                }
              }

              const firstTab: WorkspaceTab = {
                id: createTabId(),
                conn: finalConn,
                provider: resolvedProv,
                userLogin: res.user.login,
                serverVersion: resolvedVer,
                repoFullName: pick.full_name,
                repoPrivate: pick.private,
                branch: targetForRepo?.ref || pick.default_branch || 'main',
                path: targetForRepo?.path ?? null,
                prNumber: targetForRepo?.pr ?? null,
                mode: targetForRepo?.mode ?? (targetForRepo?.pr ? 'diff' : 'read'),
                split: targetForRepo?.split,
                roundBaseSha: targetForRepo?.base,
                sidebarTab: targetForRepo?.pr ? 'pulls' : 'files',
              };
              setTabs([firstTab]);
              setActiveTabId(firstTab.id);
              saveTabs([firstTab], firstTab.id);
              setSelectedRepo(pick);
              setNavigating(true);
              await restoreLocationInRepo(finalConn, pick, targetForRepo, { fromUrl, seq });
            }
            if (!cancelled && navSeqRef.current === seq) {
              setNavigating(false);
              setHydrated(true);
            }
            return;
          } catch {
            // Fall through to connect modal
          }
        }
        setHydrated(true);
        setShowConnectModal(true);
      } catch {
        setHydrated(true);
        setShowConnectModal(true);
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep active tab metadata & localStorage persisted whenever active location changes
  useEffect(() => {
    if (!hydrated || navigating || !activeTabId || !selectedRepo) return;
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === activeTabId);
      if (idx < 0) return prev;
      const cur = prev[idx];
      const nextBranch = activePrDetail ? cur.branch : currentBranch || cur.branch;
      const nextPath = activeFilePath ?? null;
      const nextPr = activePrDetail ? activePrDetail.pr.number : null;
      const nextSplit = activePrDetail && mode === 'diff' && prSplitPreview ? true : undefined;
      const nextBase = activePrDetail && roundBaseSha ? roundBaseSha : undefined;

      if (
        cur.repoFullName === selectedRepo.full_name &&
        cur.repoPrivate === selectedRepo.private &&
        cur.branch === nextBranch &&
        cur.path === nextPath &&
        cur.prNumber === nextPr &&
        cur.mode === mode &&
        cur.split === nextSplit &&
        cur.roundBaseSha === nextBase &&
        cur.sidebarTab === sidebarTab &&
        cur.provider === provider
      ) {
        return prev;
      }

      const nextTabs = [...prev];
      nextTabs[idx] = {
        ...cur,
        conn,
        provider,
        userLogin: user?.login || cur.userLogin,
        serverVersion: giteaVersion || cur.serverVersion,
        repoFullName: selectedRepo.full_name,
        repoPrivate: selectedRepo.private,
        branch: nextBranch,
        path: nextPath,
        prNumber: nextPr,
        mode,
        split: nextSplit,
        roundBaseSha: nextBase,
        sidebarTab,
      };
      saveTabs(nextTabs, activeTabId);
      return nextTabs;
    });
  }, [
    hydrated,
    navigating,
    activeTabId,
    selectedRepo,
    currentBranch,
    activeFilePath,
    activePrDetail,
    mode,
    prSplitPreview,
    roundBaseSha,
    sidebarTab,
    conn,
    provider,
    user,
    giteaVersion,
  ]);

  const handleSelectTab = useCallback(
    async (tabId: string) => {
      if (tabId === activeTabId) return;
      const targetTab = tabs.find((t) => t.id === tabId);
      if (!targetTab) return;

      if (activeTabId) {
        tabCacheRef.current.set(activeTabId, captureCurrentTabSnapshot());
      }

      const seq = ++navSeqRef.current;
      setNavigating(true);
      setSwitchingTabId(tabId);
      setActiveTabId(tabId);
      saveTabs(tabs, tabId);
      lastSyncedNavKeyRef.current = '';

      try {
        const cached = tabCacheRef.current.get(tabId);
        if (cached) {
          // Ensure /api cookies match target tab's platform before images/assets render
          if (connectionKey(targetTab.conn) !== activeCookieConnKeyRef.current) {
            const meRes = await ensureSessionCookie(targetTab.conn).catch(() => null);
            if (navSeqRef.current !== seq) return;
            if (meRes) {
              setUser(meRes.user);
            }
          }
          applyTabSnapshot(targetTab, cached);
        } else {
          await hydrateTabFromRemote(targetTab, { seq });
        }
      } finally {
        if (navSeqRef.current === seq) {
          setSwitchingTabId(null);
          setNavigating(false);
        }
      }
    },
    [
      activeTabId,
      tabs,
      captureCurrentTabSnapshot,
      ensureSessionCookie,
      applyTabSnapshot,
      hydrateTabFromRemote,
    ],
  );

  const handleOpenRepoInNewTab = useCallback(
    async (opts: {
      conn: GiteaConnection;
      provider: ForgeProvider;
      userLogin: string;
      serverVersion: string;
      repo: GiteaRepo;
      initialLoc?: NavLocation | null;
    }) => {
      if (activeTabId) {
        tabCacheRef.current.set(activeTabId, captureCurrentTabSnapshot());
      }

      const perRepo = opts.initialLoc ?? loadRepoLastLocation(opts.repo.full_name);
      const newTab: WorkspaceTab = {
        id: createTabId(),
        conn: { ...opts.conn, provider: opts.provider },
        provider: opts.provider,
        userLogin: opts.userLogin,
        serverVersion: opts.serverVersion,
        repoFullName: opts.repo.full_name,
        repoPrivate: opts.repo.private,
        branch: perRepo?.ref || opts.repo.default_branch || 'main',
        path: perRepo?.path ?? null,
        prNumber: perRepo?.pr ?? null,
        mode: perRepo?.mode ?? (perRepo?.pr ? 'diff' : 'read'),
        split: perRepo?.split,
        roundBaseSha: perRepo?.base,
        sidebarTab: perRepo?.pr ? 'pulls' : 'files',
      };

      const nextTabs = [...tabs, newTab];
      setTabs(nextTabs);
      setActiveTabId(newTab.id);
      saveTabs(nextTabs, newTab.id);
      lastSyncedNavKeyRef.current = '';

      const seq = ++navSeqRef.current;
      setNavigating(true);
      setSwitchingTabId(newTab.id);
      try {
        await hydrateTabFromRemote(newTab, { seq, knownRepo: opts.repo });
      } finally {
        if (navSeqRef.current === seq) {
          setSwitchingTabId(null);
          setNavigating(false);
        }
      }
    },
    [activeTabId, tabs, captureCurrentTabSnapshot, hydrateTabFromRemote],
  );

  const handleCloseTab = useCallback(
    async (tabId: string) => {
      const idx = tabs.findIndex((t) => t.id === tabId);
      if (idx < 0) return;
      tabCacheRef.current.delete(tabId);
      const remaining = tabs.filter((t) => t.id !== tabId);

      if (tabId !== activeTabId) {
        setTabs(remaining);
        saveTabs(remaining, activeTabId);
        return;
      }

      if (remaining.length === 0) {
        setTabs([]);
        setActiveTabId(null);
        saveTabs([], null);
        setSelectedRepo(null);
        clearWorkspaceContent();
        if (typeof window !== 'undefined' && window.location.pathname !== '/') {
          window.history.replaceState(null, '', '/');
        }
        return;
      }

      const nextActive = remaining[Math.max(0, idx - 1)];
      setTabs(remaining);
      setActiveTabId(nextActive.id);
      saveTabs(remaining, nextActive.id);
      lastSyncedNavKeyRef.current = '';

      const seq = ++navSeqRef.current;
      setNavigating(true);
      setSwitchingTabId(nextActive.id);
      try {
        const cached = tabCacheRef.current.get(nextActive.id);
        if (cached) {
          if (connectionKey(nextActive.conn) !== activeCookieConnKeyRef.current) {
            const meRes = await ensureSessionCookie(nextActive.conn).catch(() => null);
            if (navSeqRef.current !== seq) return;
            if (meRes) setUser(meRes.user);
          }
          applyTabSnapshot(nextActive, cached);
        } else {
          await hydrateTabFromRemote(nextActive, { seq });
        }
      } finally {
        if (navSeqRef.current === seq) {
          setSwitchingTabId(null);
          setNavigating(false);
        }
      }
    },
    [
      tabs,
      activeTabId,
      clearWorkspaceContent,
      ensureSessionCookie,
      applyTabSnapshot,
      hydrateTabFromRemote,
    ],
  );

  const handleReorderTabs = useCallback(
    (fromId: string, toId: string) => {
      setTabs((prev) => {
        const fromIdx = prev.findIndex((t) => t.id === fromId);
        const toIdx = prev.findIndex((t) => t.id === toId);
        if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return prev;
        const next = [...prev];
        const [moved] = next.splice(fromIdx, 1);
        next.splice(toIdx, 0, moved);
        saveTabs(next, activeTabId);
        return next;
      });
    },
    [activeTabId],
  );

  // Keep browser URL (clean canonical path), document title, and localStorage synchronized
  useEffect(() => {
    if (!hydrated || navigating || !selectedRepo) return;

    const nextLoc: NavLocation = {
      repo: selectedRepo.full_name,
      ref: activePrDetail ? undefined : currentBranch || undefined,
      path: activeFilePath || undefined,
      pr: activePrDetail ? activePrDetail.pr.number : undefined,
      mode,
      split: activePrDetail && mode === 'diff' && prSplitPreview ? true : undefined,
      base: activePrDetail && roundBaseSha ? roundBaseSha : undefined,
    };

    saveLastLocation(nextLoc);
    localStorage.setItem(STORAGE_REPO_KEY, selectedRepo.full_name);
    document.title = formatDocumentTitle(nextLoc);

    const nextUrl = buildLocationUrl(nextLoc);
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    const navIdentity = `${nextLoc.repo}|${nextLoc.pr ?? ''}|${nextLoc.ref ?? ''}|${nextLoc.path ?? ''}|${nextLoc.mode ?? ''}|${nextLoc.split ? '1' : '0'}`;

    if (currentUrl !== nextUrl) {
      if (
        applyingPopstateRef.current ||
        !lastSyncedNavKeyRef.current ||
        lastSyncedNavKeyRef.current === navIdentity
      ) {
        window.history.replaceState(null, '', nextUrl);
      } else {
        window.history.pushState(null, '', nextUrl);
      }
    }
    lastSyncedNavKeyRef.current = navIdentity;
    applyingPopstateRef.current = false;
  }, [
    hydrated,
    navigating,
    selectedRepo,
    currentBranch,
    activeFilePath,
    activePrDetail,
    mode,
    prSplitPreview,
    roundBaseSha,
  ]);

  // Support browser Back / Forward navigation across visited files, branches, repos, and PR views
  useEffect(() => {
    if (!hydrated || !user || repos.length === 0) return;

    const onPopState = () => {
      const target = parseLocationFromUrl(
        window.location.pathname,
        window.location.search,
        window.location.hash,
      );
      if (!target) return;
      const targetRepo = repos.find(
        (r) => r.full_name.toLowerCase() === target.repo.toLowerCase(),
      );
      if (!targetRepo) return;

      const seq = ++navSeqRef.current;
      applyingPopstateRef.current = true;
      setNavigating(true);

      void (async () => {
        try {
          const sameRepo = selectedRepo?.full_name === targetRepo.full_name;
          if (!sameRepo) {
            setSelectedRepo(targetRepo);
            setTree([]);
            setTreeContextKey('');
            setActivePrDetail(null);
            setPullDiff(null);
            setRoundBaseSha('');
            setPrSplitPreview(false);
            setActiveFilePath(null);
            setFileData(null);
            setAnnotations([]);
            await restoreLocationInRepo(
              conn,
              targetRepo,
              { ...target, repo: targetRepo.full_name },
              { fromUrl: true, seq },
            );
            return;
          }

          if (target.pr) {
            const targetMode = target.mode ?? 'diff';
            const targetSplit = Boolean(target.split) && targetMode === 'diff';
            const targetBase = target.base || '';
            const samePrSameFileSameBase =
              activePrDetail?.pr.number === target.pr &&
              (!target.path || target.path === activeFilePath) &&
              targetBase === roundBaseSha;

            if (samePrSameFileSameBase) {
              setPrSplitPreview(targetSplit);
              setMode(targetMode);
              if (target.line) setFocusedLine(target.line);
              return;
            }

            await restoreLocationInRepo(
              conn,
              targetRepo,
              { ...target, repo: targetRepo.full_name },
              { fromUrl: true, seq },
            );
            return;
          }

          const desiredBranch = target.ref || currentBranch || targetRepo.default_branch || 'main';
          if (desiredBranch !== currentBranch || activePrDetail) {
            await restoreLocationInRepo(
              conn,
              targetRepo,
              { ...target, repo: targetRepo.full_name },
              { fromUrl: true, seq },
            );
            return;
          }

          if (target.path) {
            if (target.path === activeFilePath) {
              setMode(target.mode === 'edit' ? 'edit' : 'read');
              if (target.line) setFocusedLine(target.line);
              return;
            }
            const ok = await openFile(targetRepo, target.path, desiredBranch, undefined, {
              reveal: true,
            });
            if (ok && navSeqRef.current === seq) {
              setMode(target.mode === 'edit' ? 'edit' : 'read');
              if (target.line) setFocusedLine(target.line);
            }
          } else {
            setActiveFilePath(null);
            setFileData(null);
            setDraftDiff(null);
            setAnnotations([]);
            setMode('read');
          }
        } finally {
          if (navSeqRef.current === seq) {
            setNavigating(false);
          }
        }
      })();
    };

    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [
    hydrated,
    user,
    repos,
    selectedRepo,
    currentBranch,
    activePrDetail,
    activeFilePath,
    roundBaseSha,
    conn,
    restoreLocationInRepo,
    openFile,
  ]);

  const handleSelectRepo = async (repo: GiteaRepo) => {
    // If all tabs were closed, create a new tab automatically for the selected repo
    if (!activeTabId) {
      await handleOpenRepoInNewTab({
        conn,
        provider,
        userLogin: user?.login || '',
        serverVersion: giteaVersion,
        repo,
      });
      return;
    }
    const saved = loadRepoLastLocation(repo.full_name);
    const seq = ++navSeqRef.current;
    setNavigating(true);
    setSelectedRepo(repo);
    localStorage.setItem(STORAGE_REPO_KEY, repo.full_name);
    setTree([]);
    setTreeContextKey('');
    setActivePrDetail(null);
    setPullDiff(null);
    setActiveFilePath(null);
    setFileData(null);
    setDraftDiff(null);
    setAnnotations([]);
    try {
      await restoreLocationInRepo(
        conn,
        repo,
        saved ? { repo: repo.full_name, ...saved } : null,
        { fromUrl: false, seq },
      );
    } finally {
      if (navSeqRef.current === seq) {
        setNavigating(false);
      }
    }
  };

  const handleOpenRepoByName = async (fullName: string) => {
    const parts = fullName.split('/').map((s) => s.trim()).filter(Boolean);
    if (parts.length < 2) {
      notify('请输入 owner/repo 格式的仓库名', 'error');
      return;
    }
    const [owner, name] = parts;
    try {
      const { repo } = await api.getRepo(conn, owner, name);
      setRepos((prev) =>
        prev.some((r) => r.full_name.toLowerCase() === repo.full_name.toLowerCase())
          ? prev
          : [repo, ...prev],
      );
      await handleSelectRepo(repo);
      notify(`已打开仓库 ${repo.full_name}`, 'success');
    } catch (err) {
      notify(err instanceof Error ? err.message : `无法打开仓库 ${owner}/${name}`, 'error');
    }
  };

  const handleSelectBranch = async (branch: string) => {
    if (!selectedRepo) return;
    const seq = ++navSeqRef.current;
    setNavigating(true);
    setActivePrDetail(null);
    setPullDiff(null);
    setCurrentBranch(branch);
    try {
      const treeRes = await api.getTree(conn, selectedRepo.owner.login, selectedRepo.name, branch);
      if (navSeqRef.current !== seq) return;
      setTree(treeRes.entries);
      setTreeContextKey(`${selectedRepo.full_name}:${treeRes.ref || branch}`);
      if (activeFilePath) {
        const ok = await openFile(selectedRepo, activeFilePath, branch, undefined, { silent: true });
        if (!ok && navSeqRef.current === seq) {
          setActiveFilePath(null);
          setFileData(null);
          setAnnotations([]);
        }
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : '切换分支失败');
    } finally {
      if (navSeqRef.current === seq) {
        setNavigating(false);
      }
    }
  };

  const handleSelectPr = async (pr: GiteaPullRequest) => {
    if (!selectedRepo) return;
    const isSamePr = activePrDetail?.pr.number === pr.number;
    const seq = ++navSeqRef.current;
    setNavigating(true);
    try {
      const detail = await api.getPullDetail(
        conn,
        selectedRepo.owner.login,
        selectedRepo.name,
        pr.number,
      );
      if (navSeqRef.current !== seq) return;
      setActivePrDetail(detail);
      if (!isSamePr) {
        setRoundBaseSha('');
        setPrSplitPreview(false);
      }
      setSidebarTab('pulls');
      const targetPath =
        (isSamePr &&
          activeFilePath &&
          detail.files.some((f) => f.filename === activeFilePath) &&
          activeFilePath) ||
        detail.files.find((f) => /\.(tex|latex|md|markdown|html|htm)$/i.test(f.filename))?.filename ||
        detail.files.find((f) => !/\.(png|jpe?g|gif|webp|bmp|svg|pdf|zip)$/i.test(f.filename))
          ?.filename ||
        detail.files[0]?.filename;
      if (targetPath) {
        await openPrFile(
          selectedRepo,
          detail,
          targetPath,
          isSamePr ? roundBaseSha : undefined,
          isSamePr,
        );
      } else {
        await loadAnnotations(selectedRepo, null, pr.number);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : '加载 PR 详情失败');
    } finally {
      if (navSeqRef.current === seq) {
        setNavigating(false);
      }
    }
  };

  const refreshActivePr = useCallback(
    async (opts?: { silentIfUnchanged?: boolean }): Promise<boolean> => {
      if (!selectedRepo || !activePrDetail) return false;
      setRefreshingPr(true);
      try {
        const prevSha = activePrDetail.pr.head.sha;
        const prevCommits = activePrDetail.commits.length;
        const detail = await api.getPullDetail(
          conn,
          selectedRepo.owner.login,
          selectedRepo.name,
          activePrDetail.pr.number,
        );
        const changed =
          detail.pr.head.sha !== prevSha || detail.commits.length !== prevCommits;
        if (opts?.silentIfUnchanged && !changed) {
          return false;
        }
        const targetPath =
          (activeFilePath &&
            detail.files.some((f) => f.filename === activeFilePath) &&
            activeFilePath) ||
          detail.files.find((f) => /\.(tex|latex|md|markdown|html|htm)$/i.test(f.filename))?.filename ||
          detail.files[0]?.filename;
        if (targetPath) {
          await openPrFile(selectedRepo, detail, targetPath, roundBaseSha || undefined, true);
        }
        setActivePrDetail(detail);
        if (changed) {
          notify(`已同步 PR #${detail.pr.number} 最新提交与预览高亮`, 'success');
        } else if (!opts?.silentIfUnchanged) {
          notify(`PR #${detail.pr.number} 已是最新状态`, 'info');
        }
        return changed;
      } catch (err) {
        if (!opts?.silentIfUnchanged) {
          notify(err instanceof Error ? err.message : '刷新 PR 失败');
        }
        return false;
      } finally {
        setRefreshingPr(false);
      }
    },
    [selectedRepo, activePrDetail, conn, activeFilePath, roundBaseSha, openPrFile, notify],
  );

  // Automatically sync open PR diff, PDF, and highlights when returning to this browser tab
  useEffect(() => {
    if (!selectedRepo || !activePrDetail) return;
    const maybeSync = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastAutoSyncRef.current < 3000) return;
      lastAutoSyncRef.current = now;
      void refreshActivePr({ silentIfUnchanged: true });
    };
    window.addEventListener('focus', maybeSync);
    document.addEventListener('visibilitychange', maybeSync);
    return () => {
      window.removeEventListener('focus', maybeSync);
      document.removeEventListener('visibilitychange', maybeSync);
    };
  }, [selectedRepo, activePrDetail, refreshActivePr]);

  const handleSelectIssue = async (issue: GiteaIssue) => {
    if (!selectedRepo) return;
    // Check if this issue is `[Doc Review] path/to/doc.md`
    const match = issue.title.match(/^\[Doc Review\]\s+(.+)$/);
    if (match) {
      const docPath = match[1].trim();
      const seq = ++navSeqRef.current;
      setNavigating(true);
      setActivePrDetail(null);
      setPullDiff(null);
      setPrSplitPreview(false);
      setMode('read');
      try {
        const ok = await openFile(selectedRepo, docPath, currentBranch, undefined, {
          reveal: true,
        });
        if (ok && navSeqRef.current === seq) {
          notify(`已定位到文档审阅 Issue #${issue.number}`);
        }
      } finally {
        if (navSeqRef.current === seq) setNavigating(false);
      }
    } else {
      window.open(issue.html_url, '_blank', 'noopener,noreferrer');
    }
  };

  const handleNavigateRepoFile = useCallback(
    (targetPath: string) => {
      if (!selectedRepo) return;
      const clean = targetPath.replace(/^\/+/, '');
      if (!clean) return;
      if (activePrDetail && activePrDetail.files.some((f) => f.filename === clean)) {
        void openPrFile(selectedRepo, activePrDetail, clean, roundBaseSha || undefined, true);
        return;
      }
      const seq = ++navSeqRef.current;
      setNavigating(true);
      setActivePrDetail(null);
      setPullDiff(null);
      setPrSplitPreview(false);
      setMode('read');
      void openFile(selectedRepo, clean, currentBranch, undefined, { reveal: true }).finally(
        () => {
          if (navSeqRef.current === seq) setNavigating(false);
        },
      );
    },
    [selectedRepo, activePrDetail, openPrFile, roundBaseSha, openFile, currentBranch],
  );

  // All directory paths in current repo tree (including implicit parent dirs of blobs)
  const allDirPaths = useMemo(() => {
    const set = new Set<string>();
    for (const e of tree) {
      if (e.type === 'tree') {
        set.add(e.path);
      }
      for (const anc of getAncestorDirs(e.path)) {
        set.add(anc);
      }
    }
    return Array.from(set);
  }, [tree]);

  // Apply default tree expand level whenever switching repo/branch (bound atomically to treeContextKey)
  useEffect(() => {
    if (!treeContextKey) return;
    if (initializedTreeKeyRef.current === treeContextKey) return;
    initializedTreeKeyRef.current = treeContextKey;
    const nextCollapsed = buildCollapsedMapForLevel(allDirPaths, defaultTreeLevel);
    const revealPath = pendingRevealPathRef.current || activeFilePath;
    if (revealPath) {
      let expandedAny = false;
      for (const anc of getAncestorDirs(revealPath)) {
        if (nextCollapsed[anc]) {
          delete nextCollapsed[anc];
          expandedAny = true;
        }
      }
      pendingRevealPathRef.current = null;
      setCollapsedDirs(nextCollapsed);
      setActiveTreeLevel(expandedAny ? null : defaultTreeLevel);
      setRevealNonce((n) => n + 1);
      return;
    }
    setCollapsedDirs(nextCollapsed);
    setActiveTreeLevel(defaultTreeLevel);
  }, [treeContextKey, allDirPaths, defaultTreeLevel, activeFilePath]);

  const applyTreeLevel = useCallback(
    (level: TreeExpandLevel, opts?: { silent?: boolean }) => {
      setCollapsedDirs(buildCollapsedMapForLevel(allDirPaths, level));
      setActiveTreeLevel(level);
      if (!opts?.silent) {
        notify(`左侧目录：${formatLevelLabel(level)}`, 'info');
      }
    },
    [allDirPaths, notify],
  );

  const stepTreeLevel = useCallback(
    (delta: 1 | -1) => {
      const maxDirDepth = allDirPaths.reduce((m, p) => Math.max(m, dirDepth(p)), -1);
      if (maxDirDepth < 0) {
        notify('当前仓库没有可展开的子目录', 'info');
        return;
      }
      const maxExpandLevel = maxDirDepth + 1;
      let currentLevel: number;
      if (activeTreeLevel === 'all') {
        currentLevel = maxExpandLevel;
      } else if (typeof activeTreeLevel === 'number') {
        currentLevel = Math.min(activeTreeLevel, maxExpandLevel);
      } else {
        let maxOpenDepth = -1;
        for (const p of allDirPaths) {
          if (!collapsedDirs[p]) {
            maxOpenDepth = Math.max(maxOpenDepth, dirDepth(p));
          }
        }
        currentLevel = maxOpenDepth < 0 ? 0 : maxOpenDepth + 1;
      }

      const next = Math.max(0, Math.min(maxExpandLevel, currentLevel + delta));
      if (next >= maxExpandLevel) {
        applyTreeLevel('all');
      } else if (next === 0 || next === 1 || next === 2 || next === 3 || next === 4) {
        applyTreeLevel(next);
      } else {
        const map: Record<string, boolean> = {};
        for (const p of allDirPaths) {
          if (dirDepth(p) >= next) map[p] = true;
        }
        setCollapsedDirs(map);
        setActiveTreeLevel(null);
        notify(`左侧目录：展开至 ${next} 级`, 'info');
      }
    },
    [allDirPaths, activeTreeLevel, collapsedDirs, applyTreeLevel, notify],
  );

  const handleToggleDir = useCallback(
    (path: string, recursive: boolean) => {
      setActiveTreeLevel(null);
      setCollapsedDirs((prev) => {
        const nextCollapsed = !prev[path];
        const next = { ...prev, [path]: nextCollapsed };
        if (recursive) {
          const prefix = `${path}/`;
          for (const d of allDirPaths) {
            if (d.startsWith(prefix)) {
              next[d] = nextCollapsed;
            }
          }
        }
        return next;
      });
    },
    [allDirPaths],
  );

  const handleRevealActiveFile = useCallback(() => {
    if (!activeFilePath) return;
    setShowLeft(true);
    setSidebarTab('files');
    const ancestors = getAncestorDirs(activeFilePath);
    if (ancestors.length > 0) {
      setCollapsedDirs((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const anc of ancestors) {
          if (next[anc]) {
            delete next[anc];
            changed = true;
          }
        }
        if (changed) setActiveTreeLevel(null);
        return changed ? next : prev;
      });
    }
    setRevealNonce((n) => n + 1);
  }, [activeFilePath]);

  const handleFocusSearch = useCallback(() => {
    setShowLeft(true);
    setSidebarTab('files');
    window.setTimeout(() => setFocusSearchNonce((n) => n + 1), 20);
  }, []);

  const handleUpdateShortcuts = useCallback((next: ShortcutMap) => {
    setShortcuts(next);
    saveShortcuts(next);
  }, []);

  const handleUpdateDefaultTreeLevel = useCallback(
    (level: TreeExpandLevel) => {
      setDefaultTreeLevel(level);
      saveDefaultTreeLevel(level);
      applyTreeLevel(level, { silent: true });
    },
    [applyTreeLevel],
  );

  // Global keyboard shortcuts (disabled when typing in inputs/editor or while any modal is open)
  useEffect(() => {
    const anyModalOpen =
      showConnectModal || Boolean(commitModalMode) || showNewFileModal || showShortcutsModal;
    if (anyModalOpen) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      // Alt+1..9 switches directly between open repository tabs
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key >= '1' && e.key <= '9') {
        const targetTab = tabs[Number(e.key) - 1];
        if (targetTab) {
          e.preventDefault();
          void handleSelectTab(targetTab.id);
        }
        return;
      }
      const action = matchShortcutAction(e, shortcuts);
      if (!action) return;

      e.preventDefault();
      switch (action) {
        case 'collapseAll':
          setShowLeft(true);
          setSidebarTab('files');
          applyTreeLevel(0);
          break;
        case 'expand1':
          setShowLeft(true);
          setSidebarTab('files');
          applyTreeLevel(1);
          break;
        case 'expand2':
          setShowLeft(true);
          setSidebarTab('files');
          applyTreeLevel(2);
          break;
        case 'expand3':
          setShowLeft(true);
          setSidebarTab('files');
          applyTreeLevel(3);
          break;
        case 'expand4':
          setShowLeft(true);
          setSidebarTab('files');
          applyTreeLevel(4);
          break;
        case 'expandAll':
          setShowLeft(true);
          setSidebarTab('files');
          applyTreeLevel('all');
          break;
        case 'expandStep':
          setShowLeft(true);
          setSidebarTab('files');
          stepTreeLevel(1);
          break;
        case 'collapseStep':
          setShowLeft(true);
          setSidebarTab('files');
          stepTreeLevel(-1);
          break;
        case 'revealActive':
          handleRevealActiveFile();
          break;
        case 'focusSearch':
          handleFocusSearch();
          break;
        case 'toggleLeft':
          setShowLeft((s) => !s);
          break;
        case 'toggleRight':
          setShowRight((s) => !s);
          break;
        case 'openHelp':
          setShowShortcutsModal(true);
          break;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    showConnectModal,
    commitModalMode,
    showNewFileModal,
    showShortcutsModal,
    shortcuts,
    applyTreeLevel,
    stepTreeLevel,
    handleRevealActiveFile,
    handleFocusSearch,
    tabs,
    handleSelectTab,
  ]);

  const activeRef = activePrDetail ? activePrDetail.pr.head.ref : currentBranch;
  // Pin LaTeX PDF preview to the PR's exact head commit SHA so new commits always recompile
  // and stay strictly synchronized with `pullDiff.diff.preview_highlights`.
  const previewGitRef = activePrDetail ? activePrDetail.pr.head.sha : currentBranch;
  const originalContent = fileData?.file.content ?? '';
  const isDirty = !!fileData && editorText !== originalContent;

  const dirtyTabIds = useMemo(() => {
    const set = new Set<string>();
    tabCacheRef.current.forEach((snap, id) => {
      if (id !== activeTabId && snap.isDirty) set.add(id);
    });
    if (activeTabId && isDirty) set.add(activeTabId);
    return set;
  }, [activeTabId, isDirty, tabs]);

  const handleEditorChange = (next: string) => {
    setEditorText(next);
    if (selectedRepo && activeFilePath) {
      const key = draftStorageKey(selectedRepo.full_name, activeRef, activeFilePath);
      if (next === originalContent) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, next);
      }
    }
  };

  const handleOpenDraftDiff = async () => {
    if (!fileData) return;
    try {
      const res = await api.diffRaw(fileData.file.content, editorText, activeFilePath || undefined);
      setDraftDiff(res);
      setMode('diff');
    } catch (err) {
      notify(err instanceof Error ? err.message : '计算本地草稿 Diff 失败');
    }
  };

  const handleSaveCommit = async (opts: {
    mode: 'pr' | 'direct';
    directBranch: string;
    message: string;
    prTitle: string;
    prBody: string;
    prDraft: boolean;
  }) => {
    if (!selectedRepo || !activeFilePath || !fileData) return;
    const targetBranch =
      opts.mode === 'direct'
        ? opts.directBranch
        : activePrDetail
          ? activePrDetail.pr.head.ref
          : currentBranch;
    const res = await api.saveFile(conn, selectedRepo.owner.login, selectedRepo.name, {
      path: activeFilePath,
      content: editorText,
      sha: fileData.file.sha || undefined,
      base_branch: activePrDetail ? activePrDetail.pr.base.ref : currentBranch,
      target_branch: targetBranch,
      mode: opts.mode,
      message: opts.message,
      pr_title: opts.prTitle,
      pr_body: opts.prBody,
      pr_draft: opts.prDraft,
    });

    localStorage.removeItem(draftStorageKey(selectedRepo.full_name, activeRef, activeFilePath));
    setCommitModalMode(null);
    setDraftDiff(null);

    const nextBranch = opts.mode === 'direct' ? res.branch : currentBranch;
    await loadRepoData(conn, selectedRepo, nextBranch);

    if (res.pr) {
      notify(`已提交并落到 ${providerLabel} PR #${res.pr.number}`);
      await handleSelectPr(res.pr);
    } else {
      setActivePrDetail(null);
      setPullDiff(null);
      notify(`已直接推送到分支 ${res.branch}`);
      await openFile(selectedRepo, activeFilePath, res.branch);
      setMode('read');
    }
  };

  const handleCreateNewFile = async (opts: {
    path: string;
    content: string;
    mode: 'pr' | 'direct';
  }) => {
    if (!selectedRepo) return;
    const res = await api.saveFile(conn, selectedRepo.owner.login, selectedRepo.name, {
      path: opts.path,
      content: opts.content,
      base_branch: currentBranch,
      target_branch: currentBranch,
      mode: opts.mode,
      message: `docs: add ${opts.path}`,
      pr_title: `docs: add ${opts.path}`,
    });
    setShowNewFileModal(false);
    await loadRepoData(conn, selectedRepo, currentBranch);
    if (res.pr) {
      notify(`已创建文档并打开 PR #${res.pr.number}`);
      await handleSelectPr(res.pr);
      setMode('edit');
    } else {
      notify(`已创建文档 ${opts.path}`);
      await openFile(selectedRepo, opts.path, currentBranch);
      setMode('edit');
    }
  };

  // Persist and restore per-document staged annotations in localStorage
  useEffect(() => {
    if (!selectedRepo || !activeFilePath) {
      setStagedAnnotations([]);
      return;
    }
    try {
      const raw = localStorage.getItem(stagedStorageKey(selectedRepo.full_name, activeFilePath));
      setStagedAnnotations(raw ? (JSON.parse(raw) as StagedAnnotation[]) : []);
    } catch {
      setStagedAnnotations([]);
    }
  }, [selectedRepo, activeFilePath]);

  const persistStaged = useCallback(
    (next: StagedAnnotation[]) => {
      setStagedAnnotations(next);
      if (selectedRepo && activeFilePath) {
        const key = stagedStorageKey(selectedRepo.full_name, activeFilePath);
        if (next.length === 0) {
          localStorage.removeItem(key);
        } else {
          localStorage.setItem(key, JSON.stringify(next));
        }
      }
    },
    [selectedRepo, activeFilePath],
  );

  const handleStageAnnotation = (draft: SelectionDraft, body: string) => {
    if (!activeFilePath) return;
    const item: StagedAnnotation = {
      id: `stg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      path: activeFilePath,
      lineStart: draft.lineStart,
      lineEnd: draft.lineEnd,
      quote: draft.quote,
      prefix: draft.prefix,
      suffix: draft.suffix,
      body,
      createdAt: new Date().toISOString(),
      pdfHighlights: draft.pdfHighlights,
    };
    const next = [...stagedAnnotations, item].sort((a, b) => a.lineStart - b.lineStart);
    persistStaged(next);
    setShowRight(true);
    setRailTab('staging');
    notify(`已加入右侧暂存区（共 ${next.length} 条）`);
  };

  const handleCreateMergedIssue = async (title: string) => {
    if (!selectedRepo || !activeFilePath || stagedAnnotations.length === 0) return;
    const res = await api.annotateIssueBatch(
      conn,
      selectedRepo.owner.login,
      selectedRepo.name,
      {
        path: activeFilePath,
        ref: activeRef,
        title: title || undefined,
        items: stagedAnnotations.map((s) => ({
          path: s.path,
          line_start: s.lineStart,
          line_end: s.lineEnd,
          quote: s.quote,
          prefix: s.prefix,
          suffix: s.suffix,
          body: s.body,
        })),
      },
    );
    persistStaged([]);
    setRailTab('submitted');
    notify(`已合并创建 ${providerLabel} Issue #${res.issue.number}（含 ${res.count} 条批注）`);
    const issRes = await api.listIssues(conn, selectedRepo.owner.login, selectedRepo.name, 'open');
    setIssues(issRes.issues);
    await loadAnnotations(selectedRepo, activeFilePath, activePrDetail?.pr.number, activeRef);
  };

  const handleSubmitStagedToPr = async () => {
    if (!selectedRepo || !activePrDetail || !activeFilePath || stagedAnnotations.length === 0) return;
    const res = await api.annotatePullBatch(
      conn,
      selectedRepo.owner.login,
      selectedRepo.name,
      activePrDetail.pr.number,
      {
        path: activeFilePath,
        ref: activePrDetail.pr.head.ref,
        items: stagedAnnotations.map((s) => ({
          path: s.path,
          line_start: s.lineStart,
          line_end: s.lineEnd,
          quote: s.quote,
          prefix: s.prefix,
          suffix: s.suffix,
          body: s.body,
        })),
      },
    );
    persistStaged([]);
    setRailTab('submitted');
    notify(`已批量提交 ${res.count} 条批注到 PR #${activePrDetail.pr.number}`);
    await loadAnnotations(
      selectedRepo,
      activeFilePath,
      activePrDetail.pr.number,
      activePrDetail.pr.head.sha,
    );
  };

  const handleSubmitPrAnnotation = async (
    draft: SelectionDraft,
    body: string,
  ) => {
    if (!selectedRepo || !activePrDetail || !activeFilePath) return;
    const res = await api.annotatePull(
      conn,
      selectedRepo.owner.login,
      selectedRepo.name,
      activePrDetail.pr.number,
      {
        path: activeFilePath,
        line_start: draft.lineStart,
        line_end: draft.lineEnd,
        quote: draft.quote,
        prefix: draft.prefix,
        suffix: draft.suffix,
        kind: 'comment',
        body,
        commit_id: activePrDetail.pr.head.sha,
        on_old_line: draft.onOldLine,
      },
    );
    notify(
      res.delivery === 'pr_review_comment'
        ? `已落盘到 ${providerLabel} PR #${activePrDetail.pr.number} 行级 Review`
        : `该行不在 Diff 变更块内，已自动落盘为 PR #${activePrDetail.pr.number} 锚点评论`,
    );
    await loadAnnotations(
      selectedRepo,
      activeFilePath,
      activePrDetail.pr.number,
      activePrDetail.pr.head.sha,
    );
  };

  const handlePrVerdict = async (event: 'APPROVED' | 'REQUEST_CHANGES') => {
    if (!selectedRepo || !activePrDetail) return;
    const promptMsg =
      event === 'APPROVED'
        ? '可选：输入 Approve 评审总结'
        : '请输入 Request Changes 评审意见（说明需要修改的要点）';
    const body = window.prompt(promptMsg, event === 'APPROVED' ? 'LGTM' : '');
    if (body === null) return;
    try {
      await api.submitReview(
        conn,
        selectedRepo.owner.login,
        selectedRepo.name,
        activePrDetail.pr.number,
        { event, body, commit_id: activePrDetail.pr.head.sha },
      );
      notify(event === 'APPROVED' ? '已提交 Approved' : '已提交 Request Changes');
      await handleSelectPr(activePrDetail.pr);
    } catch (err) {
      notify(err instanceof Error ? err.message : '提交评审失败');
    }
  };

  const handleMergePr = async () => {
    if (!selectedRepo || !activePrDetail) return;
    if (!window.confirm(`确认将 PR #${activePrDetail.pr.number} 合并到 ${activePrDetail.pr.base.ref}？`)) {
      return;
    }
    try {
      await api.mergePull(
        conn,
        selectedRepo.owner.login,
        selectedRepo.name,
        activePrDetail.pr.number,
        { method: 'squash', delete_branch: false },
      );
      notify(`PR #${activePrDetail.pr.number} 已合并`);
      setActivePrDetail(null);
      setPullDiff(null);
      setMode('read');
      await loadRepoData(conn, selectedRepo, currentBranch);
    } catch (err) {
      notify(err instanceof Error ? err.message : '合并 PR 失败');
    }
  };

  const handleCopyCurrentUrl = async () => {
    if (!selectedRepo) return;
    const url = buildAbsoluteLocationUrl({
      repo: selectedRepo.full_name,
      ref: activePrDetail ? undefined : currentBranch || undefined,
      path: activeFilePath || undefined,
      pr: activePrDetail ? activePrDetail.pr.number : undefined,
      mode,
      split: activePrDetail && mode === 'diff' && prSplitPreview ? true : undefined,
      base: activePrDetail && roundBaseSha ? roundBaseSha : undefined,
    });
    const ok = await copyTextToClipboard(url);
    notify(ok ? '已复制当前页面直达链接' : '复制失败，请从地址栏手动复制', ok ? 'success' : 'error');
  };

  const handleCopyPrPreviewUrl = async () => {
    if (!selectedRepo || !activePrDetail) return;
    const url = buildAbsoluteLocationUrl({
      repo: selectedRepo.full_name,
      pr: activePrDetail.pr.number,
      path: activeFilePath || undefined,
      mode: 'read',
      base: roundBaseSha || undefined,
    });
    const ok = await copyTextToClipboard(url);
    notify(
      ok
        ? `已复制 PR #${activePrDetail.pr.number} 完整预览直达链接`
        : '复制失败，请从地址栏手动复制',
      ok ? 'success' : 'error',
    );
  };

  const activeDiffResult: DiffResult | null =
    draftDiff ?? pullDiff?.diff ?? null;
  const activePreviewHighlights =
    activePrDetail && !draftDiff ? pullDiff?.diff.preview_highlights : undefined;
  const activeDiffTitle = draftDiff
    ? `本地未提交草稿对比 · ${activeFilePath}`
    : activePrDetail && activeFilePath
      ? `PR #${activePrDetail.pr.number} · ${activeFilePath}`
      : 'Diff';

  return (
    <div className="app-shell">
      {/* Multi-Repository Workspace Tab Bar */}
      {user && (
        <RepoTabBar
          tabs={tabs}
          activeTabId={activeTabId}
          dirtyTabIds={dirtyTabIds}
          switchingTabId={switchingTabId}
          currentConn={conn}
          currentProvider={provider}
          currentRepos={repos}
          serverConfig={serverConfig}
          pickerTriggerNonce={tabPickerTriggerNonce}
          onSelectTab={(id) => void handleSelectTab(id)}
          onCloseTab={(id) => void handleCloseTab(id)}
          onReorderTabs={handleReorderTabs}
          onOpenRepoInNewTab={handleOpenRepoInNewTab}
          onRequestNewConnection={(targetProv) => {
            setConnectModalOpts({
              defaultProvider: targetProv,
              openInNewTab: tabs.length > 0,
            });
            setShowConnectModal(true);
          }}
        />
      )}

      {/* Top Bar */}
      <header className="topbar">
        <div className="topbar-left">
          <button
            className="btn btn-ghost btn-icon"
            onClick={() => setShowLeft((s) => !s)}
            title="切换左侧导航"
          >
            <PanelLeft size={16} />
          </button>
          <span className="brand">
            <span className="brand-dot" /> MarkPR
          </span>

          <div className="breadcrumb">
            {selectedRepo ? (
              <>
                <span>{selectedRepo.full_name}</span>
                {activeFilePath && (
                  <>
                    <span>/</span>
                    <strong>{activeFilePath}</strong>
                  </>
                )}
              </>
            ) : (
              <span>未选择仓库</span>
            )}
          </div>

          {activePrDetail ? (
            <span className="pill pill-accent">
              <GitPullRequest size={11} /> PR #{activePrDetail.pr.number}
            </span>
          ) : selectedRepo ? (
            <span className="pill">{currentBranch}</span>
          ) : null}

          {isDirty && <span className="pill pill-warn">未提交草稿</span>}
        </div>

        <div className="topbar-center">
          <div className="segmented">
            <button className={mode === 'read' ? 'active' : ''} onClick={() => setMode('read')}>
              <BookOpen size={13} /> 阅读批注
            </button>
            <button className={mode === 'edit' ? 'active' : ''} onClick={() => setMode('edit')}>
              <Pencil size={13} /> 编辑
            </button>
            <button
              className={mode === 'diff' ? 'active' : ''}
              onClick={() => {
                if (isDirty && !pullDiff) {
                  void handleOpenDraftDiff();
                } else {
                  setMode('diff');
                }
              }}
            >
              <FileDiff size={13} /> 审阅 Diff
            </button>
          </div>
        </div>

        <div className="topbar-right">
          {isDirty && (
            <button className="btn btn-primary btn-sm" onClick={() => setCommitModalMode('pr')}>
              <Save size={13} /> 保存 / 提交
            </button>
          )}
          {selectedRepo && (
            <button
              className="btn btn-sm btn-ghost"
              onClick={() => void handleCopyCurrentUrl()}
              title="复制当前页面直达 URL（支持直接打开对应文档或 PR 视图）"
            >
              <Share2 size={12} /> <span className="topbar-btn-label">复制链接</span>
            </button>
          )}
          {fileData?.file.html_url && (
            <a
              className="btn btn-sm btn-ghost"
              href={activePrDetail ? activePrDetail.pr.html_url : fileData.file.html_url}
              target="_blank"
              rel="noopener noreferrer"
              title={`在 ${providerLabel} 中打开`}
            >
              <span className="topbar-btn-label">{providerLabel}</span> <ExternalLink size={12} />
            </a>
          )}
          <button
            className="btn btn-sm"
            onClick={() => {
              setConnectModalOpts({});
              setShowConnectModal(true);
            }}
            title={user ? `已连接 ${conn.url} (${providerLabel} ${giteaVersion})` : '连接托管平台'}
          >
            <Link2 size={13} /> {user ? `${providerLabel} · @${user.login}` : '连接平台'}
          </button>
          <button
            className="btn btn-ghost btn-icon"
            onClick={() => setShowShortcutsModal(true)}
            title={`快捷键与目录展开设置 (${formatShortcutLabel(shortcuts.openHelp)})`}
          >
            <Keyboard size={15} />
          </button>
          <button
            className="btn btn-ghost btn-icon"
            onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
            title="切换深色/浅色主题"
          >
            {theme === 'light' ? <Moon size={15} /> : <Sun size={15} />}
          </button>
          <button
            className="btn btn-ghost btn-icon"
            onClick={() => setShowRight((s) => !s)}
            title="切换右侧批注暂存区"
          >
            <PanelRight size={16} />
          </button>
        </div>
      </header>

      {/* Main Workspace */}
      <div className="workspace-body">
        {showLeft && (
          <Sidebar
            repos={repos}
            selectedRepo={selectedRepo}
            onSelectRepo={(r) => void handleSelectRepo(r)}
            onOpenRepoByName={handleOpenRepoByName}
            onOpenNewTabPicker={() => setTabPickerTriggerNonce((n) => n + 1)}
            branches={branches}
            currentBranch={currentBranch}
            onSelectBranch={(b) => void handleSelectBranch(b)}
            tree={tree}
            activeFilePath={activeFilePath}
            onSelectFile={(p) => {
              if (!selectedRepo) return;
              const seq = ++navSeqRef.current;
              setNavigating(true);
              setActivePrDetail(null);
              setPullDiff(null);
              setPrSplitPreview(false);
              setMode('read');
              void openFile(selectedRepo, p, currentBranch).finally(() => {
                if (navSeqRef.current === seq) setNavigating(false);
              });
            }}
            onNewFile={() => setShowNewFileModal(true)}
            pulls={pulls}
            activePr={activePrDetail?.pr ?? null}
            activePrFiles={activePrDetail?.files ?? []}
            onSelectPr={(pr) => void handleSelectPr(pr)}
            onSelectPrFile={(p) => {
              if (!selectedRepo || !activePrDetail) return;
              void openPrFile(selectedRepo, activePrDetail, p, roundBaseSha, true);
            }}
            onExitPr={() => {
              const seq = ++navSeqRef.current;
              setNavigating(true);
              setActivePrDetail(null);
              setPullDiff(null);
              setPrSplitPreview(false);
              setMode('read');
              if (selectedRepo && activeFilePath) {
                void openFile(selectedRepo, activeFilePath, currentBranch, undefined, {
                  silent: true,
                  reveal: true,
                })
                  .then((ok) => {
                    if (!ok && navSeqRef.current === seq) {
                      setActiveFilePath(null);
                      setFileData(null);
                      setAnnotations([]);
                    }
                  })
                  .finally(() => {
                    if (navSeqRef.current === seq) setNavigating(false);
                  });
              } else {
                setNavigating(false);
              }
            }}
            issues={issues}
            onSelectIssue={(i) => void handleSelectIssue(i)}
            toc={
              fileData?.is_latex
                ? (fileData.latex_toc ?? [])
                : fileData?.is_html
                  ? (fileData.html_toc ?? [])
                  : (fileData?.rendered?.toc ?? [])
            }
            onJumpToToc={(entry) => {
              if (fileData?.is_latex || fileData?.is_html) {
                if (mode === 'edit') {
                  setJumpToLine(null);
                  window.setTimeout(() => setJumpToLine(entry.line), 10);
                } else {
                  if (mode !== 'read') setMode('read');
                  setFocusedLine(null);
                  window.setTimeout(() => setFocusedLine(entry.line), 20);
                  setFocusedHeading({ id: entry.id, text: entry.text, nonce: Date.now() });
                }
                return;
              }
              if (mode !== 'read') setMode('read');
              window.setTimeout(() => {
                const target = document.getElementById(entry.id);
                if (target) {
                  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
                } else {
                  setFocusedLine(null);
                  window.setTimeout(() => setFocusedLine(entry.line), 20);
                }
              }, 30);
            }}
            activeTab={sidebarTab}
            onTabChange={setSidebarTab}
            onRefresh={() => {
              if (!selectedRepo) return;
              void loadRepoData(conn, selectedRepo, currentBranch);
              if (activePrDetail) {
                void refreshActivePr();
              } else if (activeFilePath) {
                void openFile(selectedRepo, activeFilePath, currentBranch);
              }
            }}
            loading={loadingRepo}
            collapsedDirs={collapsedDirs}
            activeTreeLevel={activeTreeLevel}
            onToggleDir={handleToggleDir}
            onApplyTreeLevel={(lvl) => applyTreeLevel(lvl, { silent: true })}
            onRevealActiveFile={handleRevealActiveFile}
            revealNonce={revealNonce}
            focusSearchNonce={focusSearchNonce}
            shortcuts={shortcuts}
            onOpenShortcuts={() => setShowShortcutsModal(true)}
          />
        )}

        <main className="main-pane">
          {/* Active PR Action Banner (compact single-row bar) */}
          {activePrDetail && (
            <div className="pr-banner">
              <div
                className="pr-banner-left"
                title={`PR #${activePrDetail.pr.number}: ${activePrDetail.pr.title} (${activePrDetail.pr.head.ref} → ${activePrDetail.pr.base.ref} · ${activePrDetail.commits.length} commits)`}
              >
                <span className="pill pill-accent" style={{ flexShrink: 0 }}>
                  PR #{activePrDetail.pr.number}
                </span>
                <span className="pr-banner-title">{activePrDetail.pr.title}</span>
                <span className="pr-banner-meta">
                  {activePrDetail.commits.length} commits
                </span>
              </div>
              <div className="pr-banner-actions">
                <div className="segmented" title="切换 PR 审阅视图">
                  <button
                    className={mode === 'diff' && !prSplitPreview ? 'active' : ''}
                    onClick={() => {
                      setPrSplitPreview(false);
                      setMode('diff');
                    }}
                    title="仅看改动 Diff"
                  >
                    <FileDiff size={12} /> Diff
                  </button>
                  <button
                    className={mode === 'read' ? 'active' : ''}
                    onClick={() => {
                      setPrSplitPreview(false);
                      setMode('read');
                    }}
                    title="查看此 PR 修改后的完整渲染版 / 编译 PDF"
                  >
                    <Eye size={12} /> 完整预览
                  </button>
                  <button
                    className={mode === 'diff' && prSplitPreview ? 'active' : ''}
                    onClick={() => {
                      setPrSplitPreview(true);
                      setMode('diff');
                    }}
                    title="左侧看句内修订 Diff，右侧同步看改后完整预览"
                  >
                    <Columns2 size={12} /> 分屏
                  </button>
                </div>
                <button
                  className="btn btn-sm"
                  onClick={() => void handleCopyPrPreviewUrl()}
                  title="复制此 PR 完整预览直达链接（打开即进入 PR 完整预览）"
                >
                  <Share2 size={12} /> 预览链接
                </button>
                <button
                  className="btn btn-sm btn-icon"
                  onClick={() => void refreshActivePr()}
                  disabled={refreshingPr}
                  title="拉取此 PR 最新提交、Diff 与完整预览高亮"
                >
                  <RefreshCw size={12} className={refreshingPr ? 'spin-icon' : ''} />
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => void handlePrVerdict('REQUEST_CHANGES')}
                  title="Request Changes（提交修改意见）"
                >
                  <MessageSquareWarning size={12} /> 退回
                </button>
                <button
                  className="btn btn-sm btn-success"
                  onClick={() => void handlePrVerdict('APPROVED')}
                  title="Approve（通过评审）"
                >
                  <Check size={12} /> Approve
                </button>
                {activePrDetail.pr.state === 'open' && !activePrDetail.pr.merged && (
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={() => void handleMergePr()}
                    title="Merge PR（合并到目标分支）"
                  >
                    <GitMerge size={12} /> Merge
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Center Canvas */}
          {!fileData && mode !== 'diff' ? (
            loadingFile ? (
              <div className="empty-state">
                <RefreshCw size={28} strokeWidth={1.6} className="spin-icon" />
                <h2>正在加载文档…</h2>
                <p>正在恢复上次访问的仓库与文件内容。</p>
              </div>
            ) : (
            <div className="empty-state">
              <BookOpen size={40} strokeWidth={1.4} />
              <h2>欢迎使用 MarkPR</h2>
              <p>
                从左侧选择一篇 Markdown、LaTeX（.tex）或 HTML（.html）文档开始阅读、划词批注、查看实时排版或编辑；或者切换到 PR 标签页审阅 Agent 与协作者提交的改动。所有编辑与批注都原生落盘到你的 {providerLabel} 仓库。
              </p>
              {selectedRepo ? (
                <button className="btn btn-primary" onClick={() => setShowNewFileModal(true)}>
                  新建第一篇 Markdown / LaTeX / HTML 文档
                </button>
              ) : user ? (
                <button
                  className="btn btn-primary"
                  onClick={() => setTabPickerTriggerNonce((n) => n + 1)}
                >
                  打开一个 Gitea / GitHub 仓库标签页
                </button>
              ) : null}
            </div>
            )
          ) : mode === 'read' && fileData ? (
            pullDiff?.is_image && pullDiff.new_image_url ? (
              <div className="doc-scroll">
                <div className="image-diff-card is-new" style={{ maxWidth: 920, margin: '0 auto' }}>
                  <div className="image-diff-header">
                    <span className="pill pill-add">修改后完整图片 ({activeRef})</span>
                  </div>
                  <div className="image-diff-stage">
                    <img src={pullDiff.new_image_url} alt={activeFilePath || 'preview'} />
                  </div>
                </div>
              </div>
            ) : fileData.is_latex && selectedRepo && activeFilePath ? (
              <LatexReader
                conn={conn}
                owner={selectedRepo.owner.login}
                repo={selectedRepo.name}
                filePath={activeFilePath}
                gitRef={previewGitRef}
                rawContent={fileData.file.content}
                latexAvailable={Boolean(serverConfig?.latex_available)}
                annotations={annotations}
                stagedAnnotations={stagedAnnotations}
                diffHighlights={activePreviewHighlights}
                focusedLine={focusedLine}
                focusedHeading={focusedHeading}
                onJumpToEdit={(line) => {
                  setJumpToLine(line);
                  setMode('edit');
                }}
                onStageAnnotation={handleStageAnnotation}
                onNotify={notify}
                onBeforeRecompile={activePrDetail ? () => refreshActivePr() : undefined}
              />
            ) : fileData.is_html && selectedRepo && activeFilePath ? (
              <HtmlReader
                owner={selectedRepo.owner.login}
                repo={selectedRepo.name}
                filePath={activeFilePath}
                gitRef={previewGitRef}
                rawContent={fileData.file.content}
                annotations={annotations}
                stagedAnnotations={stagedAnnotations}
                focusedLine={focusedLine}
                focusedHeading={focusedHeading}
                onJumpToEdit={(line) => {
                  setJumpToLine(line);
                  setMode('edit');
                }}
                onStageAnnotation={handleStageAnnotation}
                onNavigateRepoFile={handleNavigateRepoFile}
                onNotify={notify}
              />
            ) : fileData.is_markdown && fileData.rendered ? (
              <MarkdownReader
                html={fileData.rendered.html}
                rawContent={fileData.file.content}
                theme={theme}
                annotations={annotations}
                stagedAnnotations={stagedAnnotations}
                diffHighlights={activePreviewHighlights}
                focusedLine={focusedLine}
                onJumpToEdit={(line) => {
                  setJumpToLine(line);
                  setMode('edit');
                }}
                onStageAnnotation={handleStageAnnotation}
              />
            ) : (
              <div className="doc-scroll">
                <article className="doc-paper">
                  <pre className="code-block" style={{ margin: 0 }}>
                    <code>{fileData.file.content}</code>
                  </pre>
                </article>
              </div>
            )
          ) : mode === 'edit' && fileData ? (
            <MarkdownEditor
              value={editorText}
              originalValue={fileData.file.content}
              theme={theme}
              language={fileData.is_latex ? 'latex' : fileData.is_html ? 'html' : 'markdown'}
              jumpToLine={jumpToLine}
              defaultBranch={selectedRepo?.default_branch || 'main'}
              activePrNumber={activePrDetail?.pr.number}
              imageContext={
                selectedRepo && activeFilePath
                  ? {
                      owner: selectedRepo.owner.login,
                      repo: selectedRepo.name,
                      path: activeFilePath,
                      ref: activeRef,
                    }
                  : undefined
              }
              latexContext={
                fileData.is_latex && selectedRepo && activeFilePath
                  ? {
                      conn,
                      owner: selectedRepo.owner.login,
                      repo: selectedRepo.name,
                      path: activeFilePath,
                      ref: activeRef,
                      available: Boolean(serverConfig?.latex_available),
                    }
                  : undefined
              }
              onChange={handleEditorChange}
              onOpenCommitModal={(m) => setCommitModalMode(m)}
              onOpenDraftDiff={() => void handleOpenDraftDiff()}
              onDiscardDraft={() => {
                if (!selectedRepo || !activeFilePath) return;
                localStorage.removeItem(
                  draftStorageKey(selectedRepo.full_name, activeRef, activeFilePath),
                );
                setEditorText(fileData.file.content);
                setDraftDiff(null);
                notify('已丢弃本地草稿');
              }}
            />
          ) : (
            <div className={activePrDetail && prSplitPreview && !draftDiff ? 'pr-split-workspace' : 'pr-single-workspace'}>
              <div className={activePrDetail && prSplitPreview && !draftDiff ? 'pr-split-diff-pane' : 'pr-single-pane'}>
                <DiffViewer
                  diff={activeDiffResult}
                  binaryMeta={
                    !draftDiff && pullDiff?.is_binary
                      ? {
                          isBinary: true,
                          isImage: Boolean(pullDiff.is_image),
                          oldImageUrl: pullDiff.old_image_url,
                          newImageUrl: pullDiff.new_image_url,
                        }
                      : undefined
                  }
                  htmlMeta={
                    fileData?.is_html && selectedRepo && activeFilePath
                      ? draftDiff
                        ? {
                            isHtml: true,
                            owner: selectedRepo.owner.login,
                            repo: selectedRepo.name,
                            path: activeFilePath,
                            oldContent: fileData.file.content,
                            newContent: editorText,
                            baseRef: activeRef,
                            headRef: activeRef,
                          }
                        : pullDiff && !pullDiff.is_binary
                          ? {
                              isHtml: true,
                              owner: selectedRepo.owner.login,
                              repo: selectedRepo.name,
                              path: activeFilePath,
                              oldContent: pullDiff.old_content,
                              newContent: pullDiff.new_content,
                              baseRef: pullDiff.base_ref,
                              headRef: pullDiff.head_ref,
                            }
                          : undefined
                      : undefined
                  }
                  titleLabel={activeDiffTitle}
                  theme={theme}
                  canAnnotatePr={!!activePrDetail && !draftDiff}
                  prCommits={activePrDetail?.commits}
                  lastReviewedCommit={activePrDetail?.last_reviewed_commit}
                  selectedBaseSha={roundBaseSha}
                  onChangeBaseSha={(sha) => {
                    setRoundBaseSha(sha);
                    if (selectedRepo && activePrDetail && activeFilePath) {
                      void openPrFile(selectedRepo, activePrDetail, activeFilePath, sha, true);
                    }
                  }}
                  onJumpToPreview={
                    activePrDetail && fileData && !pullDiff?.is_binary
                      ? (line, section) => {
                          if (!prSplitPreview) {
                            setMode('read');
                          }
                          setFocusedLine(null);
                          window.setTimeout(() => setFocusedLine(line), 40);
                          if (section) {
                            setFocusedHeading({ text: section, nonce: Date.now() });
                          }
                        }
                      : undefined
                  }
                  onAnnotatePr={handleSubmitPrAnnotation}
                  onStageAnnotation={handleStageAnnotation}
                />
              </div>

              {activePrDetail && prSplitPreview && !draftDiff && fileData && (
                <div className="pr-split-preview-pane">
                  {!fileData.is_latex && !fileData.is_html && (
                    <div className="pr-split-preview-bar">
                      <span className="pill pill-add">改后完整预览</span>
                      <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        分支 <code>{activePrDetail.pr.head.ref}</code>
                      </span>
                    </div>
                  )}
                  <div className="pr-split-preview-body">
                    {pullDiff?.is_image && pullDiff.new_image_url ? (
                      <div className="doc-scroll">
                        <div className="image-diff-card is-new" style={{ maxWidth: 820, margin: '0 auto' }}>
                          <div className="image-diff-stage">
                            <img src={pullDiff.new_image_url} alt={activeFilePath || 'preview'} />
                          </div>
                        </div>
                      </div>
                    ) : fileData.is_latex && selectedRepo && activeFilePath ? (
                      <LatexReader
                        conn={conn}
                        owner={selectedRepo.owner.login}
                        repo={selectedRepo.name}
                        filePath={activeFilePath}
                        gitRef={previewGitRef}
                        rawContent={fileData.file.content}
                        latexAvailable={Boolean(serverConfig?.latex_available)}
                        annotations={annotations}
                        stagedAnnotations={stagedAnnotations}
                        diffHighlights={activePreviewHighlights}
                        focusedLine={focusedLine}
                        focusedHeading={focusedHeading}
                        onJumpToEdit={(line) => {
                          setJumpToLine(line);
                          setMode('edit');
                        }}
                        onStageAnnotation={handleStageAnnotation}
                        onNotify={notify}
                        onBeforeRecompile={activePrDetail ? () => refreshActivePr() : undefined}
                      />
                    ) : fileData.is_html && selectedRepo && activeFilePath ? (
                      <HtmlReader
                        owner={selectedRepo.owner.login}
                        repo={selectedRepo.name}
                        filePath={activeFilePath}
                        gitRef={previewGitRef}
                        rawContent={fileData.file.content}
                        annotations={annotations}
                        stagedAnnotations={stagedAnnotations}
                        focusedLine={focusedLine}
                        focusedHeading={focusedHeading}
                        onJumpToEdit={(line) => {
                          setJumpToLine(line);
                          setMode('edit');
                        }}
                        onStageAnnotation={handleStageAnnotation}
                        onNavigateRepoFile={handleNavigateRepoFile}
                        onNotify={notify}
                      />
                    ) : fileData.is_markdown && fileData.rendered ? (
                      <MarkdownReader
                        html={fileData.rendered.html}
                        rawContent={fileData.file.content}
                        theme={theme}
                        annotations={annotations}
                        stagedAnnotations={stagedAnnotations}
                        diffHighlights={activePreviewHighlights}
                        focusedLine={focusedLine}
                        onJumpToEdit={(line) => {
                          setJumpToLine(line);
                          setMode('edit');
                        }}
                        onStageAnnotation={handleStageAnnotation}
                      />
                    ) : (
                      <div className="doc-scroll">
                        <article className="doc-paper">
                          <pre className="code-block" style={{ margin: 0 }}>
                            <code>{fileData.file.content}</code>
                          </pre>
                        </article>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </main>

        {showRight && (
          <AnnotationRail
            providerLabel={providerLabel}
            activeTab={railTab}
            onTabChange={setRailTab}
            repoFullName={selectedRepo?.full_name ?? ''}
            filePath={activeFilePath}
            activePrNumber={activePrDetail?.pr.number}
            stagedAnnotations={stagedAnnotations}
            onUpdateStaged={(id, nextBody) => {
              persistStaged(
                stagedAnnotations.map((s) => (s.id === id ? { ...s, body: nextBody } : s)),
              );
            }}
            onRemoveStaged={(id) => {
              persistStaged(stagedAnnotations.filter((s) => s.id !== id));
            }}
            onClearStaged={() => {
              persistStaged([]);
              notify('已清空暂存区');
            }}
            onCreateMergedIssue={handleCreateMergedIssue}
            onSubmitStagedToPr={activePrDetail ? handleSubmitStagedToPr : undefined}
            annotations={annotations}
            agentPrompt={agentPrompt}
            onFocusLine={(line) => {
              setFocusedLine(null);
              window.setTimeout(() => setFocusedLine(line), 20);
              if (mode !== 'read') setMode('read');
            }}
            onReplyThread={async (issueOrPr, body) => {
              if (!selectedRepo) return;
              await api.postIssueComment(
                conn,
                selectedRepo.owner.login,
                selectedRepo.name,
                issueOrPr,
                body,
              );
              notify(`已回复到 #${issueOrPr}`);
              await loadAnnotations(
                selectedRepo,
                activeFilePath,
                activePrDetail?.pr.number,
                activeRef,
              );
            }}
            onCloseIssue={async (issueNum) => {
              if (!selectedRepo) return;
              await api.updateIssueState(
                conn,
                selectedRepo.owner.login,
                selectedRepo.name,
                issueNum,
                'closed',
              );
              notify(`已关闭 Issue #${issueNum}`);
              const issRes = await api.listIssues(
                conn,
                selectedRepo.owner.login,
                selectedRepo.name,
                'open',
              );
              setIssues(issRes.issues);
              await loadAnnotations(
                selectedRepo,
                activeFilePath,
                activePrDetail?.pr.number,
                activeRef,
              );
            }}
            onNotify={notify}
          />
        )}
      </div>

      {/* Modals */}
      {showConnectModal && (
        <ConnectModal
          initial={conn}
          initialProviderOverride={connectModalOpts.defaultProvider}
          hasExistingTabs={tabs.length > 0}
          defaultOpenInNewTab={Boolean(connectModalOpts.openInNewTab)}
          serverConfig={serverConfig}
          canClose={!!user}
          onClose={() => {
            setShowConnectModal(false);
            setConnectModalOpts({});
          }}
          onConnected={(nextConn, nextUser, ver, nextProvider, openInNewTab) => {
            setShowConnectModal(false);
            setConnectModalOpts({});
            activeCookieConnKeyRef.current = connectionKey(nextConn);
            localStorage.setItem(STORAGE_CONN_KEY, JSON.stringify(nextConn));
            const label = nextProvider === 'github' ? 'GitHub' : 'Gitea';
            notify(`已连接到 ${label} (${ver}) · @${nextUser.login}`, 'success');

            void (async () => {
              try {
                const { repos: list } = await api.listRepos(nextConn);
                const firstRepo = list[0];

                if (openInNewTab || tabs.length === 0) {
                  if (firstRepo) {
                    await handleOpenRepoInNewTab({
                      conn: nextConn,
                      provider: nextProvider,
                      userLogin: nextUser.login,
                      serverVersion: ver,
                      repo: firstRepo,
                    });
                    setRepos(list);
                  } else {
                    setConn(nextConn);
                    setProvider(nextProvider);
                    setUser(nextUser);
                    setGiteaVersion(ver);
                    setRepos([]);
                    setSelectedRepo(null);
                    clearWorkspaceContent();
                  }
                  return;
                }

                // Replace active tab's connection & reload
                const seq = ++navSeqRef.current;
                setNavigating(true);
                setConn(nextConn);
                setProvider(nextProvider);
                setUser(nextUser);
                setGiteaVersion(ver);
                setRepos(list);
                lastSyncedNavKeyRef.current = '';

                const curTab = tabs.find((t) => t.id === activeTabId);
                const pick =
                  (curTab &&
                    list.find(
                      (r) => r.full_name.toLowerCase() === curTab.repoFullName.toLowerCase(),
                    )) ||
                  firstRepo;

                if (pick && curTab) {
                  tabCacheRef.current.delete(curTab.id);
                  const updatedTab: WorkspaceTab = {
                    ...curTab,
                    conn: nextConn,
                    provider: nextProvider,
                    userLogin: nextUser.login,
                    serverVersion: ver,
                    repoFullName: pick.full_name,
                    repoPrivate: pick.private,
                    branch: pick.default_branch || 'main',
                    path: null,
                    prNumber: null,
                    mode: 'read',
                    split: undefined,
                    roundBaseSha: undefined,
                    sidebarTab: 'files',
                  };
                  const nextTabs = tabs.map((t) => (t.id === curTab.id ? updatedTab : t));
                  setTabs(nextTabs);
                  saveTabs(nextTabs, curTab.id);
                  setSelectedRepo(pick);
                  clearWorkspaceContent();
                  if (typeof window !== 'undefined' && window.location.pathname !== '/') {
                    window.history.replaceState(null, '', '/');
                  }
                  const perRepo = loadRepoLastLocation(pick.full_name);
                  await restoreLocationInRepo(
                    nextConn,
                    pick,
                    perRepo ? { repo: pick.full_name, ...perRepo } : null,
                    { fromUrl: false, seq },
                  );
                } else {
                  setSelectedRepo(null);
                  clearWorkspaceContent();
                }
                if (navSeqRef.current === seq) {
                  setNavigating(false);
                }
              } catch (err) {
                notify(err instanceof Error ? err.message : '获取仓库列表失败', 'error');
                setNavigating(false);
              }
            })();
          }}
        />
      )}

      {commitModalMode && activeFilePath && (
        <CommitPrModal
          provider={provider}
          filePath={activeFilePath}
          defaultBranch={selectedRepo?.default_branch || currentBranch || 'main'}
          branches={branches}
          activePr={activePrDetail?.pr ?? null}
          initialMode={commitModalMode}
          onClose={() => setCommitModalMode(null)}
          onConfirm={handleSaveCommit}
        />
      )}

      {showNewFileModal && (
        <NewFileModal
          baseBranch={currentBranch}
          onClose={() => setShowNewFileModal(false)}
          onCreate={handleCreateNewFile}
        />
      )}

      {showShortcutsModal && (
        <ShortcutsModal
          shortcuts={shortcuts}
          defaultTreeLevel={defaultTreeLevel}
          onChangeShortcuts={handleUpdateShortcuts}
          onChangeDefaultTreeLevel={handleUpdateDefaultTreeLevel}
          onClose={() => setShowShortcutsModal(false)}
        />
      )}

      {toast && (
        <div
          key={toast.id}
          role="status"
          aria-live="polite"
          className={`toast toast-${toast.tone}`}
        >
          {toast.tone === 'success' && <CheckCircle2 size={15} />}
          {toast.tone === 'error' && <AlertCircle size={15} />}
          <span>{toast.message}</span>
        </div>
      )}
    </div>
  );
}
