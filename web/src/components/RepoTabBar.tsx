import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  GitBranch,
  Link2,
  Loader2,
  Lock,
  Plus,
  Search,
  X,
} from 'lucide-react';
import { api } from '../api';
import type {
  ForgeProvider,
  GiteaConnection,
  GiteaRepo,
  ServerConfig,
} from '../types';
import {
  getTabDisplayParts,
  loadSavedProfile,
  parseRepoInput,
  type WorkspaceTab,
} from '../utils/tabs';

interface Props {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  dirtyTabIds: Set<string>;
  switchingTabId: string | null;
  currentConn: GiteaConnection;
  currentProvider: ForgeProvider;
  currentRepos: GiteaRepo[];
  serverConfig: ServerConfig | null;
  pickerTriggerNonce?: number;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onReorderTabs: (fromId: string, toId: string) => void;
  onOpenRepoInNewTab: (opts: {
    conn: GiteaConnection;
    provider: ForgeProvider;
    userLogin: string;
    serverVersion: string;
    repo: GiteaRepo;
  }) => Promise<void>;
  onRequestNewConnection: (provider?: ForgeProvider) => void;
}

interface ProviderRepoCache {
  conn: GiteaConnection;
  userLogin: string;
  serverVersion: string;
  repos: GiteaRepo[];
}

export const RepoTabBar: React.FC<Props> = ({
  tabs,
  activeTabId,
  dirtyTabIds,
  switchingTabId,
  currentConn,
  currentProvider,
  currentRepos,
  serverConfig,
  pickerTriggerNonce,
  onSelectTab,
  onCloseTab,
  onReorderTabs,
  onOpenRepoInNewTab,
  onRequestNewConnection,
}) => {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerProvider, setPickerProvider] = useState<ForgeProvider>(currentProvider);
  const [query, setQuery] = useState('');
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [openingCustom, setOpeningCustom] = useState(false);
  const [providerCache, setProviderCache] = useState<Partial<Record<ForgeProvider, ProviderRepoCache>>>({});
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  const popoverRef = useRef<HTMLDivElement>(null);
  const addBtnRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const tabsScrollRef = useRef<HTMLDivElement>(null);

  const allowCustomUrl = serverConfig?.allow_custom_url ?? true;

  // Keep active tab scrolled into view
  useEffect(() => {
    if (!activeTabId || !tabsScrollRef.current) return;
    const el = tabsScrollRef.current.querySelector<HTMLElement>('.repo-tab.active');
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }
  }, [activeTabId, tabs.length]);

  // Allow external trigger (e.g. Sidebar "+" button) to open the New Tab picker
  useEffect(() => {
    if (pickerTriggerNonce && pickerTriggerNonce > 0) {
      setPickerProvider(currentProvider);
      setQuery('');
      setPickerError(null);
      setPickerOpen(true);
    }
  }, [pickerTriggerNonce, currentProvider]);

  // Close popover on outside click or Escape
  useEffect(() => {
    if (!pickerOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        popoverRef.current &&
        !popoverRef.current.contains(target) &&
        addBtnRef.current &&
        !addBtnRef.current.contains(target)
      ) {
        setPickerOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPickerOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [pickerOpen]);

  useEffect(() => {
    if (pickerOpen) {
      window.setTimeout(() => searchInputRef.current?.focus(), 20);
    }
  }, [pickerOpen, pickerProvider]);

  // Resolve connection for a given provider tab in the picker
  const resolveConnForProvider = (prov: ForgeProvider): GiteaConnection | null => {
    if (prov === currentProvider && currentConn.url) {
      return { ...currentConn, provider: prov };
    }
    // Check if an existing open tab uses this provider
    const existingTab = tabs.find((t) => t.provider === prov);
    if (existingTab) {
      return { ...existingTab.conn, provider: prov };
    }
    const saved = loadSavedProfile(prov);
    if (prov === 'github') {
      const url = saved.url || 'https://github.com';
      const token = saved.token || '';
      if (!token && !serverConfig?.has_default_github_token) return null;
      return { url, token, provider: 'github' };
    }
    const url = saved.url || serverConfig?.default_gitea_url || '';
    const token = saved.token || '';
    if (!url) return null;
    if (!token && !serverConfig?.has_default_token) return null;
    return { url, token, provider: 'gitea' };
  };

  // Load repos for the chosen provider inside the picker
  useEffect(() => {
    if (!pickerOpen) return;
    let cancelled = false;
    setPickerError(null);

    const activeTab = tabs.find((t) => t.id === activeTabId);
    if (pickerProvider === currentProvider && currentRepos.length > 0) {
      setProviderCache((prev) => ({
        ...prev,
        [pickerProvider]: {
          conn: { ...currentConn, provider: pickerProvider },
          userLogin: activeTab?.userLogin || '',
          serverVersion: activeTab?.serverVersion || '',
          repos: currentRepos,
        },
      }));
      return;
    }

    const targetConn = resolveConnForProvider(pickerProvider);
    if (!targetConn) {
      setLoadingRepos(false);
      return;
    }

    setLoadingRepos(true);
    (async () => {
      try {
        // Only call listRepos here so peeking at another platform in the "+" popover
        // never mutates the active tab's /api session cookies until a tab is actually opened.
        const repoRes = await api.listRepos(targetConn);
        if (cancelled) return;
        const existingTab = tabs.find((t) => t.provider === pickerProvider);
        setProviderCache((prev) => ({
          ...prev,
          [pickerProvider]: {
            conn: { ...targetConn, provider: pickerProvider },
            userLogin: existingTab?.userLogin || '',
            serverVersion: existingTab?.serverVersion || '',
            repos: repoRes.repos,
          },
        }));
      } catch (err) {
        if (!cancelled) {
          setPickerError(
            err instanceof Error
              ? err.message
              : `无法加载 ${pickerProvider === 'github' ? 'GitHub' : 'Gitea'} 仓库列表`,
          );
        }
      } finally {
        if (!cancelled) setLoadingRepos(false);
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickerOpen, pickerProvider]);

  const activeCache = providerCache[pickerProvider];
  const hasSavedConnForPicker = Boolean(resolveConnForProvider(pickerProvider));

  const filteredRepos = useMemo(() => {
    const list = activeCache?.repos ?? (pickerProvider === currentProvider ? currentRepos : []);
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (r) =>
        r.full_name.toLowerCase().includes(q) ||
        (r.description || '').toLowerCase().includes(q),
    );
  }, [activeCache, currentRepos, pickerProvider, currentProvider, query]);

  const parsedCustom = useMemo(() => parseRepoInput(query), [query]);

  const openPickedRepo = async (repo: GiteaRepo) => {
    const targetConn = activeCache?.conn ?? resolveConnForProvider(pickerProvider);
    if (!targetConn) {
      setPickerOpen(false);
      onRequestNewConnection(pickerProvider);
      return;
    }
    const activeTab = tabs.find((t) => t.id === activeTabId);
    const userLogin =
      activeCache?.userLogin ||
      (pickerProvider === currentProvider ? activeTab?.userLogin || '' : '');
    const serverVersion =
      activeCache?.serverVersion ||
      (pickerProvider === currentProvider ? activeTab?.serverVersion || '' : '');

    setPickerOpen(false);
    setQuery('');
    await onOpenRepoInNewTab({
      conn: targetConn,
      provider: pickerProvider,
      userLogin,
      serverVersion,
      repo,
    });
  };

  const handleOpenCustomSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!parsedCustom) return;
    const effectiveProv = parsedCustom.detectedProvider ?? pickerProvider;
    const targetConn = resolveConnForProvider(effectiveProv);
    if (!targetConn) {
      setPickerOpen(false);
      onRequestNewConnection(effectiveProv);
      return;
    }
    const [owner, name] = parsedCustom.fullName.split('/');
    setOpeningCustom(true);
    setPickerError(null);
    try {
      const { repo } = await api.getRepo(targetConn, owner, name);
      const existingTab = tabs.find((t) => t.provider === effectiveProv);
      setPickerOpen(false);
      setQuery('');
      await onOpenRepoInNewTab({
        conn: { ...targetConn, provider: effectiveProv },
        provider: effectiveProv,
        userLogin: existingTab?.userLogin || '',
        serverVersion: existingTab?.serverVersion || '',
        repo,
      });
    } catch (err) {
      setPickerError(
        err instanceof Error ? err.message : `无法访问仓库 ${parsedCustom.fullName}`,
      );
    } finally {
      setOpeningCustom(false);
    }
  };

  return (
    <div
      className="repo-tabbar"
      onDoubleClick={(e) => {
        if (e.target === e.currentTarget) {
          setPickerProvider(currentProvider);
          setQuery('');
          setPickerOpen(true);
        }
      }}
    >
      <div className="repo-tabs-scroll" ref={tabsScrollRef} role="tablist" aria-label="已打开的仓库标签页">
        {tabs.map((tab, idx) => {
          const isActive = tab.id === activeTabId;
          const isDirty = dirtyTabIds.has(tab.id);
          const isSwitching = switchingTabId === tab.id;
          const { repoLabel, contextLabel, tooltip } = getTabDisplayParts(tab, tabs);

          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={isActive}
              draggable
              className={`repo-tab ${isActive ? 'active' : ''} ${
                draggingId === tab.id ? 'dragging' : ''
              } ${dragOverId === tab.id && draggingId !== tab.id ? 'drag-over' : ''}`}
              title={`${tooltip}${idx < 9 ? ` (Alt+${idx + 1})` : ''}`}
              onClick={() => onSelectTab(tab.id)}
              onMouseDown={(e) => {
                // Middle-click closes tab just like a browser
                if (e.button === 1) {
                  e.preventDefault();
                  onCloseTab(tab.id);
                }
              }}
              onDragStart={(e) => {
                setDraggingId(tab.id);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', tab.id);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dragOverId !== tab.id) setDragOverId(tab.id);
              }}
              onDragLeave={() => {
                if (dragOverId === tab.id) setDragOverId(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                const from = draggingId || e.dataTransfer.getData('text/plain');
                setDraggingId(null);
                setDragOverId(null);
                if (from && from !== tab.id) {
                  onReorderTabs(from, tab.id);
                }
              }}
              onDragEnd={() => {
                setDraggingId(null);
                setDragOverId(null);
              }}
            >
              <span
                className={`repo-tab-provider ${tab.provider === 'github' ? 'is-github' : 'is-gitea'}`}
                title={tab.provider === 'github' ? 'GitHub' : 'Gitea / Forgejo'}
              >
                {tab.provider === 'github' ? 'GH' : 'GT'}
              </span>

              <span className="repo-tab-name">{repoLabel}</span>

              {contextLabel && (
                <span
                  className={`repo-tab-ctx ${tab.prNumber ? 'is-pr' : ''}`}
                >
                  {contextLabel}
                </span>
              )}

              {isSwitching ? (
                <Loader2 size={11} className="spin" style={{ flexShrink: 0, color: 'var(--accent)' }} />
              ) : isDirty ? (
                <span className="repo-tab-dirty" title="有未保存的本地编辑" />
              ) : null}

              <button
                type="button"
                className="repo-tab-close"
                title="关闭标签页"
                aria-label={`关闭 ${tab.repoFullName}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(tab.id);
                }}
              >
                <X size={11} />
              </button>
            </div>
          );
        })}

        <div className="repo-tab-add-wrap">
          <button
            ref={addBtnRef}
            type="button"
            className={`repo-tab-add ${pickerOpen ? 'active' : ''}`}
            title="新建仓库标签页（可同时打开多个 Gitea / GitHub 仓库）"
            onClick={() => {
              if (!pickerOpen) {
                setPickerProvider(currentProvider);
                setQuery('');
                setPickerError(null);
              }
              setPickerOpen((o) => !o);
            }}
          >
            <Plus size={14} />
            {tabs.length <= 1 && <span className="repo-tab-add-label">打开仓库</span>}
          </button>
        </div>
      </div>

      {pickerOpen && (
        <div className="new-tab-popover" ref={popoverRef}>
          <div className="new-tab-popover-header">
            <span style={{ fontSize: 12.5, fontWeight: 600 }}>在新标签页打开仓库</span>
            {allowCustomUrl && (
              <div className="new-tab-provider-tabs">
                <button
                  type="button"
                  className={`new-tab-provider-btn ${pickerProvider === 'gitea' ? 'active' : ''}`}
                  onClick={() => setPickerProvider('gitea')}
                >
                  <GitBranch size={11} /> Gitea
                </button>
                <button
                  type="button"
                  className={`new-tab-provider-btn ${pickerProvider === 'github' ? 'active' : ''}`}
                  onClick={() => setPickerProvider('github')}
                >
                  <Link2 size={11} /> GitHub
                </button>
              </div>
            )}
          </div>

          <form className="new-tab-search-form" onSubmit={handleOpenCustomSubmit}>
            <Search size={13} className="new-tab-search-icon" />
            <input
              ref={searchInputRef}
              className="new-tab-search-input"
              placeholder={
                pickerProvider === 'github'
                  ? '筛选仓库，或输入 owner/repo / 粘贴 GitHub 链接...'
                  : '筛选仓库，或输入 owner/repo...'
              }
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {parsedCustom && (
              <button
                type="submit"
                className="btn btn-sm btn-primary"
                disabled={openingCustom}
                title={`直接打开 ${parsedCustom.fullName}`}
              >
                {openingCustom ? <Loader2 size={12} className="spin" /> : <ArrowRight size={12} />}
                打开
              </button>
            )}
          </form>

          {pickerError && <div className="new-tab-error">{pickerError}</div>}

          <div className="new-tab-repo-list">
            {!hasSavedConnForPicker ? (
              <div className="new-tab-empty">
                <p>
                  尚未配置 {pickerProvider === 'github' ? 'GitHub' : 'Gitea'} 凭据。
                </p>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    setPickerOpen(false);
                    onRequestNewConnection(pickerProvider);
                  }}
                >
                  <Link2 size={12} /> 立即连接 {pickerProvider === 'github' ? 'GitHub' : 'Gitea'}
                </button>
              </div>
            ) : loadingRepos && filteredRepos.length === 0 ? (
              <div className="new-tab-empty">
                <Loader2 size={15} className="spin" /> 正在加载仓库列表…
              </div>
            ) : filteredRepos.length === 0 ? (
              <div className="new-tab-empty">
                {parsedCustom
                  ? `按回车直接打开 ${parsedCustom.fullName}`
                  : '没有匹配的仓库；可直接输入 owner/repo 打开'}
              </div>
            ) : (
              filteredRepos.slice(0, 60).map((repo) => {
                const existingTab = tabs.find(
                  (t) =>
                    t.provider === pickerProvider &&
                    t.repoFullName.toLowerCase() === repo.full_name.toLowerCase(),
                );
                return (
                  <div key={repo.id} className="new-tab-repo-row">
                    <button
                      type="button"
                      className="new-tab-repo-main"
                      onClick={() => void openPickedRepo(repo)}
                    >
                      <div className="new-tab-repo-title">
                        <span className="new-tab-repo-name">{repo.full_name}</span>
                        {repo.private && (
                          <Lock size={11} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                        )}
                      </div>
                      {repo.description && (
                        <div className="new-tab-repo-desc">{repo.description}</div>
                      )}
                    </button>
                    {existingTab && (
                      <button
                        type="button"
                        className="new-tab-repo-jump"
                        title="此仓库已打开，点击直接切换到已有标签页"
                        onClick={() => {
                          setPickerOpen(false);
                          onSelectTab(existingTab.id);
                        }}
                      >
                        已打开
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>

          <div className="new-tab-popover-footer">
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              style={{ width: '100%', justifyContent: 'center' }}
              onClick={() => {
                setPickerOpen(false);
                onRequestNewConnection(pickerProvider);
              }}
            >
              <Link2 size={12} /> 连接其他 Gitea / GitHub 实例（新标签页）…
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
