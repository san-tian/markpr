import React, { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  CircleDot,
  FileCode2,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  GitPullRequest,
  Globe,
  ListTree,
  RefreshCw,
  Search,
} from 'lucide-react';
import type {
  GiteaBranch,
  GiteaIssue,
  GiteaPullFile,
  GiteaPullRequest,
  GiteaRepo,
  TocEntry,
  TreeEntry,
} from '../types';

export type SidebarTab = 'files' | 'toc' | 'pulls' | 'issues';

interface Props {
  repos: GiteaRepo[];
  selectedRepo: GiteaRepo | null;
  onSelectRepo: (repo: GiteaRepo) => void;
  branches: GiteaBranch[];
  currentBranch: string;
  onSelectBranch: (branch: string) => void;
  tree: TreeEntry[];
  activeFilePath: string | null;
  onSelectFile: (path: string) => void;
  onNewFile: () => void;
  pulls: GiteaPullRequest[];
  activePr: GiteaPullRequest | null;
  activePrFiles: GiteaPullFile[];
  onSelectPr: (pr: GiteaPullRequest) => void;
  onSelectPrFile: (path: string) => void;
  onExitPr: () => void;
  issues: GiteaIssue[];
  onSelectIssue: (issue: GiteaIssue) => void;
  toc: TocEntry[];
  onJumpToToc: (entry: TocEntry) => void;
  activeTab: SidebarTab;
  onTabChange: (tab: SidebarTab) => void;
  onRefresh: () => void;
  loading: boolean;
}

interface TreeNode {
  name: string;
  path: string;
  isDir: boolean;
  children: TreeNode[];
}

function buildTree(entries: TreeEntry[]): TreeNode[] {
  const root: TreeNode[] = [];
  const map = new Map<string, TreeNode>();

  const ensureDir = (dirPath: string): TreeNode => {
    const existing = map.get(dirPath);
    if (existing) return existing;
    const parts = dirPath.split('/');
    const name = parts[parts.length - 1];
    const node: TreeNode = { name, path: dirPath, isDir: true, children: [] };
    map.set(dirPath, node);
    if (parts.length === 1) {
      root.push(node);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join('/'));
      parent.children.push(node);
    }
    return node;
  };

  for (const e of entries) {
    if (e.type === 'tree') {
      ensureDir(e.path);
    } else if (e.type === 'blob') {
      const parts = e.path.split('/');
      const name = parts[parts.length - 1];
      const node: TreeNode = { name, path: e.path, isDir: false, children: [] };
      if (parts.length === 1) {
        root.push(node);
      } else {
        const parent = ensureDir(parts.slice(0, -1).join('/'));
        parent.children.push(node);
      }
    }
  }

  const sortNodes = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      const aDoc = isMd(a.name) || isTex(a.name) || isHtml(a.name);
      const bDoc = isMd(b.name) || isTex(b.name) || isHtml(b.name);
      if (!a.isDir && aDoc !== bDoc) return aDoc ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    nodes.forEach((n) => sortNodes(n.children));
  };
  sortNodes(root);
  return root;
}

function isMd(path: string): boolean {
  return /\.(md|markdown|mdx|mkd)$/i.test(path);
}

function isTex(path: string): boolean {
  return /\.(tex|latex)$/i.test(path);
}

function isHtml(path: string): boolean {
  return /\.(html|htm)$/i.test(path);
}

export const Sidebar: React.FC<Props> = ({
  repos,
  selectedRepo,
  onSelectRepo,
  branches,
  currentBranch,
  onSelectBranch,
  tree,
  activeFilePath,
  onSelectFile,
  onNewFile,
  pulls,
  activePr,
  activePrFiles,
  onSelectPr,
  onSelectPrFile,
  onExitPr,
  issues,
  onSelectIssue,
  toc,
  onJumpToToc,
  activeTab,
  onTabChange,
  onRefresh,
  loading,
}) => {
  const [filter, setFilter] = useState('');
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});

  const filteredTree = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return buildTree(tree);
    return tree
      .filter((e) => e.type === 'blob' && e.path.toLowerCase().includes(q))
      .map((e) => ({ name: e.path, path: e.path, isDir: false, children: [] }));
  }, [tree, filter]);

  const toggleDir = (path: string) => {
    setCollapsedDirs((prev) => ({ ...prev, [path]: !prev[path] }));
  };

  const renderNodes = (nodes: TreeNode[], depth = 0): React.ReactNode => {
    return nodes.map((node) => {
      if (node.isDir) {
        const collapsed = !!collapsedDirs[node.path];
        return (
          <div key={node.path}>
            <button
              className="tree-row"
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() => toggleDir(node.path)}
              title={node.path}
            >
              {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              {collapsed ? <Folder size={14} /> : <FolderOpen size={14} />}
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{node.name}</span>
            </button>
            {!collapsed && renderNodes(node.children, depth + 1)}
          </div>
        );
      }
      const md = isMd(node.path);
      const tex = isTex(node.path);
      const html = isHtml(node.path);
      return (
        <button
          key={node.path}
          className={`tree-row ${md || tex || html ? 'is-md' : ''} ${activeFilePath === node.path ? 'active' : ''}`}
          style={{ paddingLeft: 24 + depth * 14 }}
          onClick={() => onSelectFile(node.path)}
          title={node.path}
        >
          {html ? (
            <Globe size={14} style={{ flexShrink: 0 }} />
          ) : md || tex ? (
            <FileText size={14} style={{ flexShrink: 0 }} />
          ) : (
            <FileCode2 size={14} style={{ flexShrink: 0, opacity: 0.6 }} />
          )}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', flex: 1 }}>{node.name}</span>
          {tex && <span className="tree-badge-tex">TeX</span>}
          {html && <span className="tree-badge-html">HTML</span>}
        </button>
      );
    });
  };

  return (
    <aside className="sidebar">
      {/* Repository Selector */}
      <div className="sidebar-section" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <select
            className="select-input"
            value={selectedRepo?.full_name ?? ''}
            onChange={(e) => {
              const found = repos.find((r) => r.full_name === e.target.value);
              if (found) onSelectRepo(found);
            }}
          >
            {repos.length === 0 && <option value="">暂无仓库</option>}
            {repos.map((r) => (
              <option key={r.id} value={r.full_name}>
                {r.full_name}{r.private ? ' [private]' : ''}
              </option>
            ))}
          </select>
          <button
            className="btn btn-icon"
            onClick={onRefresh}
            disabled={loading}
            title="刷新仓库数据"
          >
            <RefreshCw size={14} />
          </button>
        </div>

        {activeTab === 'files' && selectedRepo && (
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
              <GitBranch
                size={13}
                style={{
                  position: 'absolute',
                  left: 8,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--text-muted)',
                  pointerEvents: 'none',
                }}
              />
              <select
                className="select-input"
                style={{ paddingLeft: 26 }}
                value={currentBranch}
                onChange={(e) => onSelectBranch(e.target.value)}
              >
                {branches.map((b) => (
                  <option key={b.name} value={b.name}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
            <button className="btn btn-sm" onClick={onNewFile} title="新建 Markdown / LaTeX / HTML 文档">
              <FilePlus2 size={13} /> 新建
            </button>
          </div>
        )}
      </div>

      {/* Tabs */}
      <div className="sidebar-tabs">
        <button
          className={`sidebar-tab ${activeTab === 'files' ? 'active' : ''}`}
          onClick={() => onTabChange('files')}
        >
          <FileText size={13} /> 文档
        </button>
        <button
          className={`sidebar-tab ${activeTab === 'toc' ? 'active' : ''}`}
          onClick={() => onTabChange('toc')}
        >
          <ListTree size={13} /> 大纲
        </button>
        <button
          className={`sidebar-tab ${activeTab === 'pulls' ? 'active' : ''}`}
          onClick={() => onTabChange('pulls')}
        >
          <GitPullRequest size={13} /> PR
          {pulls.length > 0 && <span className="pill">{pulls.length}</span>}
        </button>
        <button
          className={`sidebar-tab ${activeTab === 'issues' ? 'active' : ''}`}
          onClick={() => onTabChange('issues')}
        >
          <CircleDot size={13} /> Issue
          {issues.length > 0 && <span className="pill">{issues.length}</span>}
        </button>
      </div>

      {/* Files Tab */}
      {activeTab === 'files' && (
        <>
          <div style={{ padding: '8px 8px 4px' }}>
            <div style={{ position: 'relative' }}>
              <Search
                size={13}
                style={{
                  position: 'absolute',
                  left: 9,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--text-muted)',
                }}
              />
              <input
                className="text-input"
                style={{ paddingLeft: 28 }}
                placeholder="筛选文档路径..."
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
          </div>
          <div className="sidebar-scroll">
            {filteredTree.length === 0 ? (
              <div style={{ padding: 16, fontSize: 12.5, color: 'var(--text-muted)', textAlign: 'center' }}>
                {loading ? '加载目录树...' : '当前目录为空，点击右上角「新建」创建第一篇文档'}
              </div>
            ) : (
              renderNodes(filteredTree)
            )}
          </div>
        </>
      )}

      {/* Outline / TOC Tab */}
      {activeTab === 'toc' && (
        <div className="sidebar-scroll">
          {toc.length === 0 ? (
            <div style={{ padding: '24px 12px', textAlign: 'center', fontSize: 12.5, color: 'var(--text-muted)' }}>
              当前文档没有标题大纲
            </div>
          ) : (
            toc.map((entry) => (
              <button
                key={`${entry.id}-${entry.line}`}
                className="toc-item"
                style={{ paddingLeft: 8 + Math.max(0, entry.level - 1) * 14 }}
                onClick={() => onJumpToToc(entry)}
                title={entry.text}
              >
                {entry.text}
              </button>
            ))
          )}
        </div>
      )}

      {/* Pull Requests Tab */}
      {activeTab === 'pulls' && (
        <div className="sidebar-scroll">
          {activePr && (
            <div
              style={{
                marginBottom: 12,
                padding: 10,
                borderRadius: 10,
                border: '1px solid var(--accent)',
                background: 'var(--accent-soft)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--accent)' }}>
                  审阅中 PR #{activePr.number}
                </span>
                <button className="btn btn-sm btn-ghost" onClick={onExitPr}>
                  退出 PR
                </button>
              </div>
              <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 8 }}>{activePr.title}</div>
              <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 6 }}>
                变更文件 ({activePrFiles.length})
              </div>
              {activePrFiles.map((f) => (
                <button
                  key={f.filename}
                  className={`tree-row is-md ${activeFilePath === f.filename ? 'active' : ''}`}
                  onClick={() => onSelectPrFile(f.filename)}
                  title={f.filename}
                >
                  <FileText size={13} style={{ flexShrink: 0 }} />
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {f.filename}
                  </span>
                  <span style={{ fontSize: 11, color: 'var(--add-text)' }}>+{f.additions}</span>
                  <span style={{ fontSize: 11, color: 'var(--del-text)' }}>-{f.deletions}</span>
                </button>
              ))}
            </div>
          )}

          {pulls.length === 0 ? (
            <div style={{ padding: 16, fontSize: 12.5, color: 'var(--text-muted)', textAlign: 'center' }}>
              暂无打开的 Pull Request。
              <br />
              编辑文档并提交为 PR 后会出现在这里。
            </div>
          ) : (
            pulls.map((pr) => (
              <button
                key={pr.id}
                className={`list-card ${activePr?.number === pr.number ? 'active' : ''}`}
                onClick={() => onSelectPr(pr)}
              >
                <div className="list-card-title">
                  #{pr.number} {pr.title}
                </div>
                <div className="list-card-meta">
                  <span>{pr.head.ref} → {pr.base.ref}</span>
                  <span>@{pr.user.login}</span>
                  {pr.comments > 0 && <span>{pr.comments} comments</span>}
                </div>
              </button>
            ))
          )}
        </div>
      )}

      {/* Issues Tab */}
      {activeTab === 'issues' && (
        <div className="sidebar-scroll">
          {issues.length === 0 ? (
            <div style={{ padding: 16, fontSize: 12.5, color: 'var(--text-muted)', textAlign: 'center' }}>
              暂无打开的 Issue。
              <br />
              阅读文档时划词可一键创建文档审阅 Issue。
            </div>
          ) : (
            issues.map((issue) => (
              <button
                key={issue.id}
                className="list-card"
                onClick={() => onSelectIssue(issue)}
              >
                <div className="list-card-title">
                  #{issue.number} {issue.title}
                </div>
                <div className="list-card-meta">
                  <span>@{issue.user.login}</span>
                  <span>{issue.comments} comments</span>
                  {issue.labels.map((l) => (
                    <span key={l.id} className="pill pill-accent">
                      {l.name}
                    </span>
                  ))}
                </div>
              </button>
            ))
          )}
        </div>
      )}
    </aside>
  );
};
