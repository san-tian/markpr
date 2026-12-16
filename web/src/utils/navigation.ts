export type CenterMode = 'read' | 'edit' | 'diff';

export interface NavLocation {
  repo: string;
  ref?: string;
  path?: string;
  pr?: number;
  mode?: CenterMode;
  split?: boolean;
  base?: string;
  line?: number;
}

export const STORAGE_LAST_NAV_KEY = 'markpr:lastLocation:v1';
export const STORAGE_REPO_NAV_KEY = 'markpr:repoLocations:v1';
const MAX_REPO_LOCATIONS = 60;
const RESERVED_ROOT_SEGMENTS = new Set(['api', 'assets']);

interface StoredRepoLocation {
  ref?: string;
  path?: string;
  pr?: number;
  mode?: CenterMode;
  split?: boolean;
  base?: string;
  updatedAt?: number;
}

function safeDecode(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function normalizeMode(raw: unknown): CenterMode | undefined {
  return raw === 'read' || raw === 'edit' || raw === 'diff' ? raw : undefined;
}

function normalizePr(raw: unknown): number | undefined {
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function normalizePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.replace(/^\/+/, '').trim();
  return clean || undefined;
}

function normalizeRef(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim();
  return clean || undefined;
}

function normalizeBase(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim();
  return clean || undefined;
}

function normalizeBool(raw: unknown): boolean {
  if (raw === true) return true;
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    return v === '1' || v === 'true' || v === 'yes';
  }
  return false;
}

function parseLineHash(hash: string): number | undefined {
  const match = hash.trim().match(/^#?L(\d+)(?:-L?\d+)?$/i);
  if (!match) return undefined;
  const n = Number(match[1]);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function applyViewParam(
  view: string | null,
  fallbackMode?: CenterMode,
  fallbackSplit?: boolean,
): { mode?: CenterMode; split?: boolean } {
  const v = (view || '').trim().toLowerCase();
  if (v === 'preview' || v === 'read') return { mode: 'read', split: false };
  if (v === 'split') return { mode: 'diff', split: true };
  if (v === 'diff') return { mode: 'diff', split: false };
  if (v === 'edit') return { mode: 'edit', split: false };
  return { mode: fallbackMode, split: fallbackSplit };
}

function encodePathSegments(path: string): string {
  return path
    .replace(/^\/+/, '')
    .split('/')
    .filter((s) => s.length > 0)
    .map((s) => encodeURIComponent(s))
    .join('/');
}

/**
 * Parse a MarkPR location from clean path URLs OR legacy query-string URLs.
 *
 * Supported path formats:
 * - `/{owner}/{repo}`
 * - `/{owner}/{repo}/blob/{ref}/{path...}`
 * - `/{owner}/{repo}/src/branch/{ref}/{path...}` (Gitea URL parity)
 * - `/{owner}/{repo}/src/commit/{sha}/{path...}` (Gitea URL parity)
 * - `/{owner}/{repo}/file/{path...}?ref={branch}` (branches containing `/`)
 * - `/{owner}/{repo}/pulls/{pr}` | `/pr/{pr}`
 * - `/{owner}/{repo}/pulls/{pr}/{diff|preview|split|edit}[/{path...}]`
 *
 * Legacy query format (fully backward compatible):
 * - `/?repo={owner}/{repo}&pr={pr}&path={path}&mode={mode}&split=1&base={sha}`
 */
export function parseLocationFromUrl(
  pathname: string,
  search = '',
  hash = '',
): NavLocation | null {
  const params = new URLSearchParams(search);
  const line = parseLineHash(hash);

  const rawSegs = pathname
    .split('/')
    .filter((s) => s.length > 0)
    .map(safeDecode);

  if (rawSegs.length >= 2 && !RESERVED_ROOT_SEGMENTS.has(rawSegs[0].toLowerCase())) {
    const owner = rawSegs[0].trim();
    const repoName = rawSegs[1].trim();
    if (owner && repoName) {
      const repo = `${owner}/${repoName}`;
      const rest = rawSegs.slice(2);
      const qPath = normalizePath(params.get('path') ?? params.get('file'));
      const qMode = normalizeMode(params.get('mode'));
      const qSplit = normalizeBool(params.get('split'));
      const qBase = normalizeBase(params.get('base'));
      const qView = params.get('view');

      // 1) PR routes: /{owner}/{repo}/pulls/{pr}[/{sub}[/{path...}]]
      if ((rest[0] === 'pulls' || rest[0] === 'pr') && rest.length >= 2) {
        const pr = normalizePr(rest[1]);
        if (pr) {
          const sub = (rest[2] || '').toLowerCase();
          let mode: CenterMode | undefined;
          let split = false;
          let pathFromSegs: string | undefined;

          if (sub === 'preview' || sub === 'read') {
            mode = 'read';
            split = false;
            pathFromSegs = normalizePath(rest.slice(3).join('/'));
          } else if (sub === 'split') {
            mode = 'diff';
            split = true;
            pathFromSegs = normalizePath(rest.slice(3).join('/'));
          } else if (sub === 'diff' || sub === 'files') {
            mode = 'diff';
            split = false;
            pathFromSegs = normalizePath(rest.slice(3).join('/'));
          } else if (sub === 'edit') {
            mode = 'edit';
            split = false;
            pathFromSegs = normalizePath(rest.slice(3).join('/'));
          } else {
            const resolved = applyViewParam(qView, qMode, qSplit);
            mode = resolved.mode;
            split = Boolean(resolved.split);
          }

          return {
            repo,
            pr,
            path: pathFromSegs ?? qPath,
            mode,
            split: split || undefined,
            base: qBase,
            line,
          };
        }
      }

      // 2) File routes:
      //    /{owner}/{repo}/blob/{ref}/{path...}
      //    /{owner}/{repo}/src/branch/{ref}/{path...}
      //    /{owner}/{repo}/src/commit/{sha}/{path...}
      if (rest[0] === 'blob' && rest.length >= 3) {
        const ref = normalizeRef(rest[1]);
        const path = normalizePath(rest.slice(2).join('/'));
        return {
          repo,
          ref,
          path,
          mode: qMode === 'edit' ? 'edit' : 'read',
          line,
        };
      }
      if (
        rest[0] === 'src' &&
        (rest[1] === 'branch' || rest[1] === 'commit' || rest[1] === 'tag') &&
        rest.length >= 4
      ) {
        const ref = normalizeRef(rest[2]);
        const path = normalizePath(rest.slice(3).join('/'));
        return {
          repo,
          ref,
          path,
          mode: qMode === 'edit' ? 'edit' : 'read',
          line,
        };
      }

      // 3) Slash-branch-safe file route: /{owner}/{repo}/file/{path...}?ref={branch}
      if (rest[0] === 'file' && rest.length >= 2) {
        const path = normalizePath(rest.slice(1).join('/'));
        const ref = normalizeRef(params.get('ref'));
        return {
          repo,
          ref,
          path,
          mode: qMode === 'edit' ? 'edit' : 'read',
          line,
        };
      }

      // 4) Repo root: /{owner}/{repo} (still accepts optional query params)
      if (rest.length === 0) {
        const pr = normalizePr(params.get('pr'));
        const resolved = applyViewParam(qView, qMode, qSplit);
        return {
          repo,
          pr,
          ref: pr ? undefined : normalizeRef(params.get('ref')),
          path: qPath,
          mode: resolved.mode,
          split: pr && resolved.split ? true : undefined,
          base: pr ? qBase : undefined,
          line,
        };
      }
    }
  }

  return parseLocationFromSearch(search, hash);
}

export function parseLocationFromSearch(search: string, hash = ''): NavLocation | null {
  const params = new URLSearchParams(search);
  const repo = (params.get('repo') || '').trim();
  if (!repo || !repo.includes('/')) return null;

  const pr = normalizePr(params.get('pr'));
  const ref = pr ? undefined : normalizeRef(params.get('ref'));
  const path = normalizePath(params.get('path') ?? params.get('file'));
  const qMode = normalizeMode(params.get('mode'));
  const qSplit = normalizeBool(params.get('split'));
  const resolved = applyViewParam(params.get('view'), qMode, qSplit);
  const base = pr ? normalizeBase(params.get('base')) : undefined;
  const line = parseLineHash(hash);

  return {
    repo,
    ref,
    path,
    pr,
    mode: resolved.mode,
    split: pr && resolved.split ? true : undefined,
    base,
    line,
  };
}

/**
 * Build a clean, shareable canonical path URL for the given MarkPR location.
 */
export function buildLocationUrl(loc: NavLocation): string {
  const [ownerRaw = '', nameRaw = ''] = loc.repo.split('/');
  const owner = ownerRaw.trim();
  const repoName = nameRaw.trim();
  if (!owner || !repoName) return '/';

  const repoPrefix = `/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;
  const params = new URLSearchParams();
  let pathname = repoPrefix;

  if (loc.pr && loc.pr > 0) {
    const sub =
      loc.mode === 'read'
        ? 'preview'
        : loc.mode === 'edit'
          ? 'edit'
          : loc.split
            ? 'split'
            : 'diff';

    if (loc.path) {
      pathname = `${repoPrefix}/pulls/${loc.pr}/${sub}/${encodePathSegments(loc.path)}`;
    } else if (sub === 'diff') {
      pathname = `${repoPrefix}/pulls/${loc.pr}`;
    } else {
      pathname = `${repoPrefix}/pulls/${loc.pr}/${sub}`;
    }

    if (loc.base) {
      params.set('base', loc.base);
    }
  } else if (loc.path) {
    const ref = loc.ref?.trim() || 'main';
    if (ref.includes('/')) {
      pathname = `${repoPrefix}/file/${encodePathSegments(loc.path)}`;
      params.set('ref', ref);
    } else {
      pathname = `${repoPrefix}/blob/${encodeURIComponent(ref)}/${encodePathSegments(loc.path)}`;
    }
    if (loc.mode === 'edit') {
      params.set('mode', 'edit');
    }
  } else if (loc.ref) {
    params.set('ref', loc.ref);
  }

  const qs = params.toString();
  const hash = loc.line && loc.line > 0 ? `#L${loc.line}` : '';
  return `${pathname}${qs ? `?${qs}` : ''}${hash}`;
}

export function buildAbsoluteLocationUrl(loc: NavLocation): string {
  const rel = buildLocationUrl(loc);
  if (typeof window === 'undefined') return rel;
  return `${window.location.origin}${rel}`;
}

export function loadLastLocation(): NavLocation | null {
  try {
    const raw = localStorage.getItem(STORAGE_LAST_NAV_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<NavLocation> | null;
    if (!parsed || typeof parsed.repo !== 'string' || !parsed.repo.includes('/')) {
      return null;
    }
    const pr = normalizePr(parsed.pr);
    return {
      repo: parsed.repo.trim(),
      ref: pr ? undefined : normalizeRef(parsed.ref),
      path: normalizePath(parsed.path),
      pr,
      mode: normalizeMode(parsed.mode),
      split: pr && parsed.split ? true : undefined,
      base: pr ? normalizeBase(parsed.base) : undefined,
    };
  } catch {
    return null;
  }
}

function readRepoLocationMap(): Record<string, StoredRepoLocation> {
  try {
    const raw = localStorage.getItem(STORAGE_REPO_NAV_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, StoredRepoLocation>) : {};
  } catch {
    return {};
  }
}

export function loadRepoLastLocation(repoFull: string): Omit<NavLocation, 'repo'> | null {
  const map = readRepoLocationMap();
  const entry = map[repoFull];
  if (!entry) return null;
  const pr = normalizePr(entry.pr);
  return {
    ref: pr ? undefined : normalizeRef(entry.ref),
    path: normalizePath(entry.path),
    pr,
    mode: normalizeMode(entry.mode),
    split: pr && entry.split ? true : undefined,
    base: pr ? normalizeBase(entry.base) : undefined,
  };
}

export function saveLastLocation(loc: NavLocation): void {
  try {
    const normalized: NavLocation = {
      repo: loc.repo,
      ref: loc.pr ? undefined : loc.ref,
      path: loc.path,
      pr: loc.pr,
      mode: loc.mode,
      split: loc.pr && loc.split ? true : undefined,
      base: loc.pr ? loc.base : undefined,
    };
    localStorage.setItem(STORAGE_LAST_NAV_KEY, JSON.stringify(normalized));

    const map = readRepoLocationMap();
    map[loc.repo] = {
      ref: normalized.ref,
      path: normalized.path,
      pr: normalized.pr,
      mode: normalized.mode,
      split: normalized.split,
      base: normalized.base,
      updatedAt: Date.now(),
    };
    const keys = Object.keys(map);
    if (keys.length > MAX_REPO_LOCATIONS) {
      keys
        .sort((a, b) => (map[a].updatedAt ?? 0) - (map[b].updatedAt ?? 0))
        .slice(0, keys.length - MAX_REPO_LOCATIONS)
        .forEach((k) => {
          delete map[k];
        });
    }
    localStorage.setItem(STORAGE_REPO_NAV_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private-mode failures
  }
}

export function formatDocumentTitle(loc: NavLocation | null): string {
  if (!loc || !loc.repo) return 'MarkPR — Gitea Document Studio';
  const baseName = loc.path ? loc.path.split('/').pop() || loc.path : '';
  if (loc.pr) {
    const viewLabel = loc.mode === 'read' ? '预览' : loc.split ? '分屏' : 'Diff';
    return baseName
      ? `PR #${loc.pr} (${viewLabel}) · ${baseName} — MarkPR`
      : `PR #${loc.pr} (${viewLabel}) · ${loc.repo} — MarkPR`;
  }
  if (baseName) {
    return `${baseName} · ${loc.repo} — MarkPR`;
  }
  return `${loc.repo} — MarkPR`;
}
